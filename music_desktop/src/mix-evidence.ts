import { isDeepStrictEqual } from "node:util";
import { mixerReturns, type MixChange, type ReferenceReading, type Summary } from "./desktop-types.ts";

type Row = Record<string, any>;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(r => r && typeof r === "object") : [];
const bands = ["sub", "low", "low_mid", "mid", "presence", "air"];
function numbers(source: Row, keys: string[]) {
  return Object.fromEntries(keys.filter(k => source[k] === null || Number.isFinite(source[k])).map(k => [k, source[k]]));
}
function tail(value: unknown) {
  if (value === "zero_tail" || value === "engine_default") return value;
}
function signalMetrics(source: Row) {
  return {
    ...numbers(source, ["integrated_lufs", "active_lufs", "peak_dbfs", "rms_dbfs", "crest_factor_db",
      "spectral_tilt_db", "spectral_centroid_hz", "phase_correlation", "stereo_width"]),
    spectrum_bands_dbfs: source.spectrum_bands_dbfs && numbers(source.spectrum_bands_dbfs, bands),
    spectrum_bands: source.spectrum_bands && numbers(source.spectrum_bands, bands),
    render_tail_mode: tail(source.render_tail_mode),
    ebu_r128: source.ebu_r128 == null ? source.ebu_r128 :
      numbers(source.ebu_r128, ["integrated_lufs", "true_peak_dbtp", "lra_lu", "rms_dbfs"]),
  };
}
function reductions(source: Row, limit: number) {
  const all = rows(source.gr_stats);
  if (!all.length) return {};
  const gr_stats = all.filter(r => typeof r.node_id === "string" && Buffer.byteLength(r.node_id) <= 128 &&
    (r.effect_id === "compressor" || r.effect_id === "limiter") && Number.isSafeInteger(r.slot))
    .slice(0, limit).map(r => ({ node_id: r.node_id, effect_id: r.effect_id, slot: r.slot,
      ...numbers(r, ["peak_gr_db", "avg_gr_db"]) }));
  return { gr_stats, gr_omitted_count: all.length - gr_stats.length };
}

// Count whole stems separately from omitted hotspot pairs and processor instances.
// Test the serialized object including its counters before admitting each row.
export function objectiveAudit(audit: Row, tracks: Summary["tracks"] = []) {
  if (!audit.master_audio?.ebu_r128 || !tail(audit.render_tail_mode) || !Array.isArray(audit.stems))
    throw Error("stem_audit_unavailable");
  const names = new Map(tracks.map(t => [t.track_id, t.name]));
  const low = rows(audit.low_frequency_pairs), mid = rows(audit.mid_masking_hotspots);
  const result = {
    render_tail_mode: tail(audit.render_tail_mode), master_audio: signalMetrics(audit.master_audio),
    ...reductions(audit, 4), low_frequency_pairs: [] as Row[], mid_masking_hotspots: [] as Row[],
    omitted_pair_count: low.length + mid.length, stems: [] as Row[], omitted_count: audit.stems.length,
  };
  function add(list: Row[], item: Row, counter: "omitted_count" | "omitted_pair_count") {
    list.push(item);
    result[counter]--;
    if (size(result) > 6144) {
      list.pop();
      result[counter]++;
    }
  }
  if (size(result) > 6144) throw Error("invalid_audit_metrics");
  function pair(input: Row, list: Row[]) {
    if (!Array.isArray(input.track_ids) || input.track_ids.length !== 2 ||
        !input.track_ids.every((id: unknown) => typeof id === "string")) return;
    add(list, { track_ids: input.track_ids, ...numbers(input,
      ["start_seconds", "end_seconds", "start_hz", "end_hz", "weaker_band_rms_dbfs"]) }, "omitted_pair_count");
  }
  // Retain the strongest pair in each band before filling the remaining space with stems.
  if (low.length) pair(low[0], result.low_frequency_pairs);
  if (mid.length) pair(mid[0], result.mid_masking_hotspots);
  const activeReturn = (stem: Row) => Number(stem.kind === "return" && !stem.muted);
  for (const stem of rows(audit.stems).sort((a, b) => activeReturn(b) - activeReturn(a))) {
    if (typeof stem.track_id !== "string") continue;
    const name = names.get(stem.track_id) ?? stem.track_name ?? stem.name;
    add(result.stems, {
      track_id: stem.track_id, track_name: typeof name === "string" ? name : undefined,
      kind: ["midi", "audio", "return"].includes(stem.kind) ? stem.kind : undefined,
      ...signalMetrics(stem), ...reductions(stem, 2),
    }, "omitted_count");
  }
  for (const row of low.slice(1)) pair(row, result.low_frequency_pairs);
  for (const row of mid.slice(1)) pair(row, result.mid_masking_hotspots);
  return result;
}

export function mixerSnapshot(state: Summary) {
  if (!state.master || !Array.isArray(state.master.effects) || !Array.isArray(state.tracks) ||
      state.tracks.some(t => !Array.isArray(t.effects)) || mixerReturns(state).some(r => !Array.isArray(r.effects)))
    throw Error("incomplete_mixer_snapshot");
  const buses = state.mix_buses;
  const tracks = state.tracks.map(t => ({
    id: t.track_id, input_trim_db: t.mix.input_trim_db ?? null, volume_db: t.mix.volume_db,
    pan: t.mix.pan ?? 0, mute: t.mix.mute, solo: t.mix.solo, effects: t.effects!,
    sends: (buses?.sends ?? []).filter(s => s.track_id === t.track_id),
    automation: (t.automation ?? []).filter(a => a.parameter === "gain_db" || a.parameter === "pan"),
  }));
  const returns = mixerReturns(state).map(r => ({
    id: r.bus_id, volume_db: r.gain_db ?? 0, pan: r.pan ?? 0, mute: r.mute ?? false, effects: r.effects,
  }));
  const master = { id: "master", volume_db: state.master.mix.gain_db, pan: state.master.mix.pan ?? 0,
    mute: state.master.mix.mute ?? false, solo: state.master.mix.solo ?? false, effects: state.master.effects };
  const routing = { id: "routing", sidechains: buses?.sidechains ?? [], dsp: buses?.dsp };
  return structuredClone({ tracks, returns, master, routing });
}
type Mixer = ReturnType<typeof mixerSnapshot>;

export function mixChanges(before: Mixer, after: Mixer) {
  const changes: MixChange[] = [];
  function compare(target: MixChange["target"], previous: Row[], current: Row[]) {
    const left = new Map(previous.map(row => [row.id, row]));
    const right = new Map(current.map(row => [row.id, row]));
    for (const id of new Set([...left.keys(), ...right.keys()])) {
      const a = left.get(id), b = right.get(id);
      if (!a || !b) {
        changes.push({ target, id, field: "bus", before: a ?? null, after: b ?? null });
        continue;
      }
      for (const field of Object.keys(a)) {
        if (field !== "id" && !isDeepStrictEqual(a[field], b[field]))
          changes.push({ target, id, field: field as MixChange["field"], before: a[field] ?? null, after: b[field] ?? null });
      }
    }
  }
  compare("track", before.tracks, after.tracks);
  compare("return", before.returns, after.returns);
  compare("master", [before.master], [after.master]);
  compare("routing", [before.routing], [after.routing]);
  return { changes, touched_track_ids: [...new Set(changes.filter(c => c.target === "track").map(c => c.id))] };
}

// Use the complete graph, including Return-to-Return sends that do not
// belong to any track row. Ordinary summing into Master is not a sidechain.
function protectedRoutes(state: Summary, locked: string[]) {
  if (!locked.length) return;
  const sends = state.mix_buses?.sends ?? [], keys = state.mix_buses?.sidechains ?? [];
  const owners = new Map<string, Set<string>>(locked.map(id => [id, new Set([id])]));
  for (let changed = true; changed;) {
    changed = false;
    for (const { track_id, bus_id } of sends) {
      const sources = owners.get(track_id);
      if (!sources) continue;
      const bus = owners.get(bus_id) ?? new Set<string>();
      const count = bus.size;
      for (const id of sources) bus.add(id);
      owners.set(bus_id, bus);
      if (count !== bus.size) changed = true;
    }
  }
  const protectedIds = new Set([...owners.keys(), "master"]);
  for (let count = -1; count !== protectedIds.size;) {
    count = protectedIds.size;
    for (const { source_id, target_id } of keys) if (protectedIds.has(target_id)) protectedIds.add(source_id);
    for (const { track_id, bus_id } of sends) if (protectedIds.has(bus_id)) protectedIds.add(track_id);
  }
  const routes = {
    master: true,
    returns: mixerReturns(state).filter(bus => protectedIds.has(bus.bus_id)).map(({ bus_id }) => ({
      bus_id, locked_track_ids: [...(owners.get(bus_id) ?? [])],
      sources: sends.filter(s => s.bus_id === bus_id).map(s => s.track_id),
    })),
    sidechains: keys.filter(k => protectedIds.has(k.target_id)),
  };
  // Dense fan-out repeats the same UUIDs hundreds of times. Keep every edge
  // by referring to a single ordered list of IDs when the graph dominates.
  if (size(routes) + size(locked) <= 12_288) return routes;
  const node_ids = [...protectedIds];
  const index = (id: string) => node_ids.indexOf(id);
  return {
    master: true, node_ids,
    returns: routes.returns.map(bus => ({
      bus_id: bus.bus_id, locked_node_indexes: bus.locked_track_ids.map(index),
      source_node_indexes: bus.sources.map(index),
    })),
    sidechain_node_indexes: routes.sidechains.map(k => [index(k.source_id), index(k.target_id)]),
  };
}

export function mixContext(state: Summary, snapshot: Mixer, locked_track_ids: string[], reference?: ReferenceReading, facts?: Row) {
  const profile = reference?.bundle?.validity === "valid" ? reference.bundle.fact_profile : reference?.preview?.fact_profile;
  const reference_audio = profile?.schema_version === 1 ? Object.fromEntries(
    Object.entries(profile.stems).map(([key, value]) => [key, signalMetrics(value)])) :
    facts ? { mix: numbers(facts, ["peak_dbfs", "rms_dbfs", "approx_lufs_estimate", "crest_factor_db",
      "dynamic_range_db", "stereo_width", "stereo_balance_db", "spectral_centroid_hz"]) } : undefined;
  const compact = <T extends { effects: unknown[] }>(row: T) => ({
    ...row, effects: row.effects.slice(0, 4), effect_count: row.effects.length,
  });
  const channels = snapshot.tracks.map(({ id, automation, sends, ...t }, i) => {
    const source = state.tracks[i];
    return { ...compact(t), input_trim_db: t.input_trim_db ?? 0, track_id: id, kind: source.kind,
      name: String(source.name ?? id).slice(0, 96),
      role: source.role || source.role_hint, sends: sends.slice(0, 8), send_count: sends.length,
      automation: automation.map(a => a.parameter) };
  });
  const drums = channels.filter(t => t.role === "drums" || t.role === "rhythm");
  const limitations = [
    ...(locked_track_ids.length ? ["已跳过锁轨及其受保护的关联通路，不能调整共享返回或主输出以绕过锁定。"] : []),
    ...(drums.length === 1 ? ["单轨鼓组只能整体调整，无法单独处理其中的鼓件。"] : []),
  ];
  const result = {
    revision: state.revision, schema_version: state.schema_version, mix_v022_fx_v1: state.mix_v022_fx_v1,
    locked_track_ids, protected_routes: protectedRoutes(state, locked_track_ids), limitations, reference_audio, track_count: channels.length, tracks: channels,
    returns: snapshot.returns.map(({ id, ...bus }) => ({ bus_id: id, ...compact(bus) })), master: compact(snapshot.master),
    sidechains: snapshot.routing.sidechains.slice(0, 16), sidechain_count: snapshot.routing.sidechains.length,
    omitted_channels: 0,
  };
  while (size(result) > 16384) {
    if (!result.tracks.pop() && !result.returns.pop()) throw Error("mix_context_too_large");
    result.omitted_channels++;
  }
  return result;
}

export function mixReason(changes: MixChange[], noOp: boolean, model: string) {
  if (noOp) return { reason: "本次未修改混音。", reason_source: "host" as const };
  if (model.trim()) return { reason: model.trim().slice(0, 500), reason_source: "model" as const };
  const names = { track: "音轨", return: "返回", master: "主输出", routing: "路由" };
  const fields = { input_trim_db: "输入增益", volume_db: "音量", pan: "声像", mute: "静音", solo: "独奏",
    effects: "效果链", sends: "发送", automation: "自动化", bus: "总线", sidechains: "侧链", dsp: "处理配置" };
  const items = changes.slice(0, 5).map(c => names[c.target] + " " + c.id + " 的" + fields[c.field]);
  return { reason: items.length ? "调整了" + items.join("、") + (changes.length > 5 ? "等。" : "。") :
    "已提交工程，未检测到调音台参数差异。", reason_source: "host" as const };
}

export function mixAlignment(before: number | null, after?: number | null): import("./desktop-types").MixAlignment {
  if (before == null || after == null || !Number.isFinite(before) || !Number.isFinite(after))
    return { enabled: false, target_lufs: null, before_gain_db: 0, after_gain_db: 0 };
  const target = Math.min(before, after);
  return { enabled: true, target_lufs: target, before_gain_db: target - before, after_gain_db: target - after };
}
