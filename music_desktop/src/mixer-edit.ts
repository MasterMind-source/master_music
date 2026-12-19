import { mixerReturns, type InsertEffect, type MixerEdit, type Summary } from "./desktop-types.js";

const unit = [0, 1] as const;
const filters = { hp_freq: [0, 2000], lp_freq: [0, 20000] } as const;
const ranges: Record<string, Record<string, readonly [number, number]>> = {
  eq: { ...filters, master_gain: [-20, 20] },
  compressor: { attack: [0.1, 100], release: [1, 2000], ratio: [1, 20], threshold: [-60, 0],
    makeup: [0, 30], detector_hpf_hz: [0, 2000], blend: unit },
  reverb: { damping: unit, pre_delay_ms: [0, 100], blend: unit, room_size: [0.5, 1] },
  delay: { ...filters, time_ms: [1, 2000], feedback: [0, 0.92], ping_pong: unit, blend: unit },
  chorus: { rate_hz: [0.05, 5], depth_ms: [0.1, 10], feedback: [0, 0.6], width: unit, blend: unit },
  saturation: { drive_db: [0, 12], tone_db: [-6, 6], output_db: [-24, 12], blend: unit },
  ms_width: { width: [0, 2], mono_below_hz: [0, 500] },
  limiter: { drive_db: [0, 18], ceiling_db: [-12, 0], release_ms: [5, 500] },
};
for (const band of ["low", "band1", "band2", "band3", "band4", "high"]) {
  ranges.eq[band + "_gain"] = [-20, 20];
  ranges.eq[band + "_type"] = [0, 6];
  ranges.eq[band + "_freq"] = [20, 20000];
  ranges.eq[band + "_q"] = [0.1, 20];
}

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const identifier = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 128 &&
  v.trim() === v && !/[\x00-\x1f\x7f]/u.test(v);
const within = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const index = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
const numeric = (v: unknown): v is Record<string, number> => record(v) && Object.values(v).every(Number.isFinite);

export function isMixerEdit(v: unknown): v is MixerEdit {
  if (!record(v) || !identifier(v.id) || !["master", "track", "return"].some(t => v.target === t) ||
      (v.target === "master" && v.id !== "master")) return false;
  const only = (...keys: string[]) => Object.keys(v).every(k => ["target", "id", "action", ...keys].includes(k));
  switch (v.action) {
    case "trim": return only("input_trim_db") && v.target === "track" && within(v.input_trim_db, -24, 24);
    case "pan": return only("pan") && v.target === "return" && within(v.pan, -1, 1);
    case "mute": return only("mute") && v.target === "return" && typeof v.mute === "boolean";
    case "sidechain": return only("source_id") && (v.source_id === null ||
      (identifier(v.source_id) && v.source_id !== v.id && v.source_id !== "master"));
    case "remove": return only("index") && index(v.index);
    case "move": return only("index", "direction") && index(v.index) && (v.direction === "up" || v.direction === "down");
    case "bypass": return only("index", "bypassed") && index(v.index) && typeof v.bypassed === "boolean";
    case "parameters": return only("index", "parameters") && index(v.index) && numeric(v.parameters) &&
      Object.keys(v.parameters).length > 0;
    case undefined:
    case "add": {
      if (v.action === undefined && "gain_db" in v) return only("gain_db") && within(v.gain_db, -120, 6);
      const fx = v.effect;
      return (v.action === "add" ? only("effect", "index") && (v.index === undefined || index(v.index)) : only("effect")) &&
        record(fx) && Object.keys(fx).every(k => ["effect_id", "parameters", "bypassed", "spatial_mode"].includes(k)) &&
        typeof fx.effect_id === "string" && Object.hasOwn(ranges, fx.effect_id) &&
        (fx.spatial_mode === undefined || fx.effect_id === "reverb" && ["plate", "room", "hall"].some(v => v === fx.spatial_mode)) &&
        (fx.bypassed === undefined || typeof fx.bypassed === "boolean") &&
        (fx.parameters === undefined || numeric(fx.parameters));
    }
    default: return false;
  }
}

function mergeEffect(base: InsertEffect, patch: Partial<InsertEffect>) {
  const id = base.effect_id;
  const parameters = { ...base.parameters };
  const changes = patch.parameters ?? {};
  for (const [name, value] of Object.entries(changes)) {
    const key = id === "delay" ? name.replace(/^(hp|lp)_hz$/, "$1_freq") : name;
    const range = key === "enable" ? unit : Object.hasOwn(ranges[id], key) && ranges[id][key];
    if (!range || !within(value, ...range) || (key.endsWith("_type") && !Number.isInteger(value)) ||
        (key !== name && Object.hasOwn(changes, key))) throw Error("effect_parameter_invalid");
    parameters[key] = value;
  }
  if (patch.bypassed === false && changes.enable === undefined && (parameters.enable ?? 1) < 0.5) parameters.enable = 1;
  return { ...base, ...(patch.spatial_mode && { spatial_mode: patch.spatial_mode }), parameters, bypassed: patch.bypassed ?? base.bypassed ?? false };
}

export function mixerPatch(state: Summary, edit: MixerEdit) {
  if (!isMixerEdit(edit)) throw Error("无效的调音台参数");
  const returns = mixerReturns(state);
  const target = edit.target === "master" ? state.master : edit.target === "return"
    ? returns.find(bus => bus.bus_id === edit.id) : state.tracks.find(t => t.track_id === edit.id);
  if (!target) throw Error("混音通道不可用");
  const channel = (change: { effects?: InsertEffect[]; gain_db?: number; input_trim_db?: number; pan?: number; mute?: boolean }) =>
    edit.target === "master" ? { master: change }
    : edit.target === "return" ? { returns: returns.map(bus => bus === target ? { ...bus, ...change } : bus) }
    : { tracks: [{ track_id: edit.id, ...(change.effects ? { effects: change.effects } : { mix: change }) }] };
  if ("gain_db" in edit) return channel({ gain_db: edit.gain_db });
  if (edit.action === "trim") return channel({ input_trim_db: edit.input_trim_db });
  if (edit.action === "pan") return channel({ pan: edit.pan });
  if (edit.action === "mute") return channel({ mute: edit.mute });

  if (!target.effects) throw Error("未读取到完整效果链，请刷新工程");
  const chain = [...target.effects];
  const routes = state.mix_buses?.sidechains ?? [];
  const others = routes.filter(r => r.target_id !== edit.id);
  if (edit.action === "sidechain") {
    if (!chain.some(f => f.effect_id === "compressor")) throw Error("sidechain_requires_compressor");
    if (edit.source_id !== null) {
      if (!state.tracks.some(t => t.track_id === edit.source_id) && !returns.some(r => r.bus_id === edit.source_id))
        throw Error("invalid_sidechain");
      others.push({ source_id: edit.source_id, target_id: edit.id });
    }
    return { sidechains: others };
  }
  const limiter = (f: InsertEffect) => f.effect_id === "limiter";
  // Keep instance identity through moves, edited copies and limiter ordering.
  const original = new Map(chain.map((fx, i) => [fx, i]));
  const replace = (i: number, fx: InsertEffect) => { original.set(fx, i); chain[i] = fx; };
  if ("effect" in edit) {
    const found = chain.findIndex(f => f.effect_id === edit.effect.effect_id);
    if (edit.action === undefined && found >= 0) replace(found, mergeEffect(chain[found], edit.effect));
    else {
      const first = chain.findIndex(limiter);
      const end = first < 0 ? chain.length : first;
      const at = edit.action === "add" && edit.index !== undefined ? edit.index : limiter(edit.effect) ? chain.length : end;
      if (limiter(edit.effect) ? at !== chain.length : at > end) throw Error("invalid_insert_index");
      chain.splice(at, 0, mergeEffect({ effect_id: edit.effect.effect_id }, edit.effect));
    }
  } else {
    const i = edit.index, fx = chain[i];
    if (!fx) throw Error("invalid_effect_index");
    switch (edit.action) {
      case "remove":
        chain.splice(i, 1);
        break;
      case "move": {
        const j = i + (edit.direction === "up" ? -1 : 1);
        if (!chain[j] || limiter(fx) || limiter(chain[j])) throw Error("invalid_effect_move");
        [chain[i], chain[j]] = [chain[j], fx];
        break;
      }
      case "bypass": replace(i, mergeEffect(fx, { bypassed: edit.bypassed })); break;
      case "parameters": replace(i, mergeEffect(fx, { parameters: edit.parameters })); break;
    }
  }
  // Old projects may store output limiters between inserts. Preserve order within each stage.
  const effects = [...chain.filter(f => !limiter(f)), ...chain.filter(limiter)];
  const sidechains = routes.flatMap(edge => {
    if (edge.target_id !== edit.id) return [edge];
    if (edge.target_slot === undefined) return effects.some(f => f.effect_id === "compressor") ? [edge] : [];
    const target_slot = effects.findIndex(f => original.get(f) === edge.target_slot);
    return target_slot < 0 ? [] : [{ ...edge, target_slot }];
  });
  const bound = routes.some(edge => edge.target_id === edit.id && edge.target_slot !== undefined);
  return { ...channel({ effects }), ...((bound || sidechains.length !== routes.length) && { sidechains }) };
}
