import { mixerReturns, type InsertEffect, type LearnNoiseProfileRequest, type MixerEdit, type Summary } from "./desktop-types.ts";

// Each tuple contains the inclusive minimum, inclusive maximum and engine default.
export const VOCAL_FX_PARAM_SPECS = {
  noise_reduction: {
    reduction_db: [0, 24, 12], sensitivity: [0.5, 2, 1], smoothing: [0, 1, 0.5], mix: [0, 1, 1],
  },
  deesser: {
    frequency_hz: [4000, 10000, 6800], threshold_db: [-48, 0, -24],
    max_reduction_db: [0, 24, 8], ratio: [1.5, 12, 4], mix: [0, 1, 1],
  },
} as const;
type VocalEffectId = keyof typeof VOCAL_FX_PARAM_SPECS;
const vocalEffectIds = Object.keys(VOCAL_FX_PARAM_SPECS) as VocalEffectId[];
export const isVocalEffect = (id: string): id is VocalEffectId => Object.hasOwn(VOCAL_FX_PARAM_SPECS, id);
export const vocalFxAvailable = (state: Summary) => state.schema_version === "2.0" && state.vocal_fx_v1 === true;

export function vocalEffectDefaults(id: VocalEffectId): Record<string, number> {
  return Object.fromEntries(Object.entries(VOCAL_FX_PARAM_SPECS[id]).map(([key, [, , value]]) => [key, value]));
}

const unit = [0, 1] as const;
const filters = { hp_freq: [0, 2000], lp_freq: [0, 20000] } as const;
export const EFFECT_PARAM_RANGES: Record<string, Record<string, readonly [number, number]>> = {
  ...Object.fromEntries(vocalEffectIds.map(id => [id,
    Object.fromEntries(Object.entries(VOCAL_FX_PARAM_SPECS[id]).map(([key, [min, max]]) => [key, [min, max] as const])),
  ])),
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
  EFFECT_PARAM_RANGES.eq[band + "_gain"] = [-20, 20];
  EFFECT_PARAM_RANGES.eq[band + "_type"] = [0, 6];
  EFFECT_PARAM_RANGES.eq[band + "_freq"] = [20, 20000];
  EFFECT_PARAM_RANGES.eq[band + "_q"] = [0.1, 20];
}

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const identifier = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 128 &&
  v.trim() === v && !/[\x00-\x1f\x7f]/u.test(v);
const within = (v: unknown, lo: number, hi: number) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const index = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
const numeric = (v: unknown): v is Record<string, number> => record(v) && Object.values(v).every(Number.isFinite);
const isNoiseProfileId = (v: unknown): v is string =>
  typeof v === "string" && v.length >= 1 && v.length <= 64 && !/[^A-Za-z0-9_-]/u.test(v);
const validProfilePatch = (v: unknown) => v === undefined || v === null || isNoiseProfileId(v);

export function isLearnNoiseProfileRequest(v: unknown): v is LearnNoiseProfileRequest {
  return record(v) && Object.keys(v).every(key => [
    "track_id", "region_id", "start_sample", "end_sample", "expected_revision", "profile_id", "operation_id",
  ].includes(key)) &&
    [v.track_id, v.region_id].every(id => typeof id === "string" && /\S/u.test(id)) &&
    index(v.start_sample) && index(v.end_sample) && Number(v.start_sample) < Number(v.end_sample) &&
    index(v.expected_revision) && (v.profile_id === undefined || isNoiseProfileId(v.profile_id)) &&
    (v.operation_id === undefined || typeof v.operation_id === "string" && v.operation_id.length > 0);
}

function validParameter(id: string, key: string, value: number) {
  const ranges = EFFECT_PARAM_RANGES[id];
  const range = key === "enable" && !isVocalEffect(id) ? unit : ranges && Object.hasOwn(ranges, key) && ranges[key];
  return !!range && within(value, ...range) && (!key.endsWith("_type") || Number.isInteger(value));
}

export function isMixerEdit(v: unknown): v is MixerEdit {
  if (!record(v) || !identifier(v.id) || !["master", "track", "return", "group"].some(t => v.target === t) ||
      (v.target === "master" && v.id !== "master")) return false;
  const only = (...keys: string[]) => Object.keys(v).every(k => ["target", "id", "action", ...keys].includes(k));
  const bus = v.target === "return" || v.target === "group";
  const validRange = v.range === null || (Array.isArray(v.range) && v.range.length === 2 &&
    v.range.every(Number.isFinite) && v.range[0] >= 0 && v.range[1] > v.range[0]);
  switch (v.action) {
    case "output": return only("output_bus") && v.target === "track" && (v.output_bus === null || identifier(v.output_bus));
    case "space": return only("bus_id", "range") && identifier(v.bus_id) && validRange &&
      (v.target === "track" || v.target === "return" && v.range === null);
    case "fade": return only("range") && v.target === "master" && validRange;
    case "trim": return only("input_trim_db") && v.target === "track" && within(v.input_trim_db, -24, 24);
    case "pan": return only("pan") && bus && within(v.pan, -1, 1);
    case "mute": return only("mute") && bus && typeof v.mute === "boolean";
    case "sidechain": return v.target !== "group" && only("source_id") && (v.source_id === null ||
      (identifier(v.source_id) && v.source_id !== v.id && v.source_id !== "master"));
    case "remove": return only("index") && index(v.index);
    case "move": return only("index", "direction") && index(v.index) && (v.direction === "up" || v.direction === "down");
    case "bypass": return only("index", "bypassed") && index(v.index) && typeof v.bypassed === "boolean";
    case "parameters": return only("index", "parameters", "spatial_mode", "profile_id") &&
      index(v.index) && numeric(v.parameters) && validProfilePatch(v.profile_id) &&
      (v.spatial_mode === undefined ? Object.keys(v.parameters).length > 0 || v.profile_id !== undefined :
        ["plate", "room", "hall"].some(mode => mode === v.spatial_mode));
    case undefined:
    case "add": {
      if (v.action === undefined && "gain_db" in v) return only("gain_db") && within(v.gain_db, -120, 6);
      const fx = v.effect;
      if (!record(fx) || typeof fx.effect_id !== "string") return false;
      const id = fx.effect_id;
      return (v.action === "add" ? only("effect", "index") && (v.index === undefined || index(v.index)) : only("effect")) &&
        Object.keys(fx).every(k => ["effect_id", "parameters", "bypassed", "spatial_mode", "profile_id"].includes(k)) &&
        Object.hasOwn(EFFECT_PARAM_RANGES, id) &&
        (fx.profile_id === undefined || id === "noise_reduction" && validProfilePatch(fx.profile_id)) &&
        (fx.spatial_mode === undefined || id === "reverb" && ["plate", "room", "hall"].some(v => v === fx.spatial_mode)) &&
        (fx.bypassed === undefined || typeof fx.bypassed === "boolean") &&
        (fx.parameters === undefined || numeric(fx.parameters) && (!isVocalEffect(id) ||
          Object.entries(fx.parameters).every(([key, value]) => validParameter(id, key, value))));
    }
    default: return false;
  }
}

function mergeEffect(base: InsertEffect, patch: Partial<InsertEffect>) {
  const id = base.effect_id;
  if (patch.profile_id !== undefined && id !== "noise_reduction") throw Error("effect_parameter_invalid");
  const parameters = { ...base.parameters };
  const changes = patch.parameters ?? {};
  for (const [name, value] of Object.entries(changes)) {
    const key = id === "delay" ? name.replace(/^(hp|lp)_hz$/, "$1_freq") : name;
    if (!validParameter(id, key, value) ||
        (key !== name && Object.hasOwn(changes, key))) throw Error("effect_parameter_invalid");
    parameters[key] = value;
  }
  if (patch.bypassed === false && changes.enable === undefined && (parameters.enable ?? 1) < 0.5) parameters.enable = 1;
  return { ...base, ...(patch.spatial_mode && { spatial_mode: patch.spatial_mode }),
    ...(patch.profile_id !== undefined && { profile_id: patch.profile_id }),
    parameters, bypassed: patch.bypassed ?? base.bypassed ?? false };
}

export function mixerPatch(state: Summary, edit: MixerEdit) {
  if (!isMixerEdit(edit)) throw Error("无效的调音台参数");
  const returns = mixerReturns(state);
  const groups = state.mix_buses?.groups ?? [];
  if ((edit.target === "group" || ["output", "space", "fade"].includes(edit.action ?? "") ||
      ("spatial_mode" in edit && edit.spatial_mode) || ("effect" in edit && edit.effect.spatial_mode)) &&
      !(state.schema_version === "2.0" && state.mix_v025_bus_auto_v1)) throw Error("mix_v025_bus_auto_v1_required");
  const target = edit.target === "group" ? groups.find(g => g.bus_id === edit.id) :
    edit.target === "master" ? state.master : edit.target === "return"
    ? returns.find(bus => bus.bus_id === edit.id) : state.tracks.find(t => t.track_id === edit.id);
  if (!target) throw Error("混音通道不可用");
  const channel = (change: { effects?: InsertEffect[]; gain_db?: number; input_trim_db?: number; pan?: number; mute?: boolean }) =>
    edit.target === "master" ? { master: change }
    : edit.target === "group" ? { groups: groups.map(bus => bus === target ? { ...bus, ...change } : bus) }
    : edit.target === "return" ? { returns: returns.map(bus => bus === target ? { ...bus, ...change } : bus) }
    : { tracks: [{ track_id: edit.id, ...(change.effects ? { effects: change.effects } : { mix: change }) }] };
  if (edit.action === "output") {
    if (edit.output_bus !== null && !groups.some(g => g.bus_id === edit.output_bus)) throw Error("invalid_output_bus");
    return { tracks: [{ track_id: edit.id, output_bus: edit.output_bus }] };
  }
  if (edit.action === "fade") {
    if (edit.range && state.mix_buses?.master?.gain_automation?.length) throw Error("请先移除已有母带自动化");
    return { master: { gain_automation: edit.range ? [
      { beat: edit.range[0], value: state.master!.mix.gain_db },
      { beat: edit.range[1], value: -120 },
    ] : [] } };
  }
  if (edit.action === "space") {
    const { id: source_id, bus_id, range } = edit;
    const curves = state.mix_buses?.send_automation ?? [];
    const send_automation = curves.filter(c => c.source_id !== source_id || c.bus_id !== bus_id);
    if (!range) return { send_automation };
    if (curves.length !== send_automation.length) throw Error("请先移除已有发送自动化");
    if (!returns.some(r => r.bus_id === bus_id)) throw Error("invalid_send");
    const sends = state.mix_buses?.sends ?? [];
    const send = sends.find(s => s.track_id === source_id && s.bus_id === bus_id);
    const base = send?.gain_db ?? -120;
    const lift = base <= -120 ? -14 : Math.min(6, base + 4);
    if (base === lift) throw Error("发送已达上限");
    send_automation.push({ source_id, bus_id, points: [
      { beat: range[0], value: lift, curve: "step" }, { beat: range[1], value: base },
    ] });
    return { send_automation, ...(!send && { sends: [...sends, { track_id: source_id, bus_id, gain_db: base }] }) };
  }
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
    const effectId = edit.effect.effect_id;
    const vocal = isVocalEffect(effectId);
    if (vocal && !vocalFxAvailable(state)) throw Error("vocal_fx_v1_required");
    const found = chain.findIndex(f => f.effect_id === effectId);
    if (edit.action === undefined && found >= 0) replace(found, mergeEffect(chain[found], edit.effect));
    else {
      if (vocal && found >= 0) throw Error("effect_exists");
      const first = chain.findIndex(limiter);
      const end = first < 0 ? chain.length : first;
      const at = edit.action === "add" && edit.index !== undefined ? edit.index : limiter(edit.effect) ? chain.length : end;
      if (limiter(edit.effect) ? at !== chain.length : at > end) throw Error("invalid_insert_index");
      chain.splice(at, 0, mergeEffect({
        effect_id: effectId, ...(vocal && { parameters: vocalEffectDefaults(effectId) }),
      }, edit.effect));
    }
  } else {
    const i = edit.index, fx = chain[i];
    if (!fx) throw Error("invalid_effect_index");
    if (isVocalEffect(fx.effect_id) && !vocalFxAvailable(state))
      throw Error("vocal_fx_v1_required");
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
      case "parameters":
        if (edit.spatial_mode && fx.effect_id !== "reverb") throw Error("effect_parameter_invalid");
        replace(i, mergeEffect(fx, { parameters: edit.parameters, spatial_mode: edit.spatial_mode, profile_id: edit.profile_id }));
        break;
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
