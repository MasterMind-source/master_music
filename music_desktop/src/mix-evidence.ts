import { isDeepStrictEqual } from "node:util";
import { mixerReturns, type MixReturn, type MasterReading, type MixCategory, type MixChange, type PeakGate, type ReferenceReading, type Summary } from "./desktop-types.ts";

type Row = Record<string, any>;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter(r => r && typeof r === "object") : [];
const auditBytes = 6144;
const sendSource = (edge: { track_id: string; source_id?: string }) => edge.track_id ?? edge.source_id;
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

// Reserve every channel and the master profile before spending bytes on details.
// The compact rows are independent of the optional, richer stem observations.
export function objectiveAudit(audit: Row, tracks: Summary["tracks"] = [], lockedIds: string[] = [],
  buses: Summary["mix_buses"] = audit.mix_buses) {
  if (!audit.master_audio?.ebu_r128 || !tail(audit.render_tail_mode) || !Array.isArray(audit.stems))
    throw Error("stem_audit_unavailable");
  const locked = new Set(lockedIds);
  const stems = rows(audit.stems).filter(s => typeof s.track_id === "string" && Buffer.byteLength(s.track_id) <= 128);
  const measured = new Map(stems.map(s => [s.track_id, s]));
  const channels: Row[] = tracks.length ? tracks : stems.filter(s => s.kind !== "return" && s.kind !== "group");
  const names = new Map(channels.map(t => [t.track_id, t.name]));
  const sends = (id: string) => (buses?.sends ?? []).filter(s => sendSource(s) === id).map(s => s.bus_id);
  const peak = (s?: Row) => s && Number.isFinite(s.peak_dbfs) ? s.peak_dbfs : null;
  const summary = channels.map(t => {
    const stem = measured.get(t.track_id);
    return { track_id: t.track_id, peak_dbfs: peak(stem), locked: locked.has(t.track_id) || t.locked === true,
      output_bus: t.output_bus ?? stem?.output_bus ?? null, sends: sends(t.track_id) };
  });
  const groups = (buses?.groups ?? []).map(g => ({ bus_id: g.bus_id, mute: !!g.mute, gain_db: g.gain_db ?? 0 }));
  const returns = [...new Set([...(buses?.returns ?? []).map(r => r.bus_id),
    ...(buses?.sends ?? []).map(s => s.bus_id), ...stems.filter(s => s.kind === "return").map(s => s.track_id)])].map(bus_id => ({
    bus_id, mute: buses?.returns?.find(r => r.bus_id === bus_id)?.mute ?? !!measured.get(bus_id)?.muted,
    peak_dbfs: peak(measured.get(bus_id)), sends: sends(bus_id),
  }));
  const low = rows(audit.low_frequency_pairs), mid = rows(audit.mid_masking_hotspots);
  const sections = rows(audit.section_loudness?.sections);
  const result: Row = {
    render_tail_mode: tail(audit.render_tail_mode),
    master_audio: { ebu_r128: signalMetrics(audit.master_audio).ebu_r128 },
    ...numbers(audit, ["true_peak_dbtp", "suggested_master_trim_db"]),
    ...(audit.true_peak_warning === "master_clipping" && { true_peak_warning: audit.true_peak_warning }),
    true_peak_location: audit.true_peak_location && numbers(audit.true_peak_location, ["bar", "beat"]),
    tracks: summary, groups, returns,
    section_loudness: { sections: [], ...numbers(audit.section_loudness ?? {}, ["peak_contrast_lu"]),
      omitted_count: sections.length },
    low_frequency_pairs: [], mid_masking_hotspots: [], omitted_pair_count: low.length + mid.length,
    stems: [], omitted_count: audit.stems.length,
  };
  const fits = () => size(result) <= auditBytes;
  // Keep space for up to twelve short-term windows, even with long identifiers.
  const routeBudget = auditBytes - 12 * 112;
  // Dense routes repeat the same return IDs. Index the bus tables and share
  // column names instead of dropping the last tracks or their lock state.
  if (size(result) > routeBudget) {
    const group = (id: string) => groups.findIndex(g => g.bus_id === id);
    const send = (id: string) => returns.findIndex(r => r.bus_id === id);
    result.track_columns = ["track_id", "peak_dbfs", "locked", "group_index", "return_indexes"];
    result.tracks = summary.map(t => [t.track_id, t.peak_dbfs, t.locked, t.output_bus == null ? null : group(t.output_bus),
      t.sends.map(send)]);
    if (size(result) > routeBudget) {
      result.group_columns = ["group_index", "mute", "gain_db"];
      result.groups = groups.map((g, i) => [i, g.mute, g.gain_db]);
      result.return_columns = ["return_index", "mute", "peak_dbfs", "return_indexes"];
      result.returns = returns.map((r, i) => [i, r.mute, r.peak_dbfs, r.sends.map(send)]);
    }
    if (size(result) > routeBudget) {
      // The ordered project snapshot is authoritative even for long UUIDs.
      result.track_columns[0] = "track_index";
      result.tracks.forEach((row: unknown[], i: number) => { row[0] = i; });
    }
    if (size(result) > routeBudget) {
      // Keep all routes and round only the displayed per-track sample peaks.
      result.tracks.forEach((row: Row) => {
        if (row[1] !== null) row[1] = Number(row[1].toFixed(3));
      });
    }
  }
  if (!fits()) throw Error("mix_routes_too_large");
  function enrich(target: Row, extra: Row) {
    const original = { ...target };
    Object.assign(target, extra);
    if (fits()) return;
    for (const key of Object.keys(extra)) delete target[key];
    Object.assign(target, original);
  }
  function add(list: Row[], item: Row, counter: string, owner = result) {
    list.push(item);
    owner[counter]--;
    if (!fits()) {
      list.pop();
      owner[counter]++;
    }
  }
  const profile: Row[] = sections.map(s => ({
    section_id: typeof s.section_id === "string" ? s.section_id : undefined,
    ...numbers(s, ["window_seconds", "min_lufs", "max_lufs", "contrast_lu"]),
  }));
  if (size(result) + size(profile) <= auditBytes) {
    result.section_loudness.sections = profile;
    result.section_loudness.omitted_count = 0;
  } else {
    enrich(result.section_loudness, { columns: ["section_index", "min_lufs", "max_lufs", "window_seconds"] });
    if (result.section_loudness.columns) profile.forEach((s, i) =>
      add(result.section_loudness.sections, [i, s.min_lufs, s.max_lufs, s.window_seconds],
        "omitted_count", result.section_loudness));
  }
  enrich(result.master_audio, signalMetrics(audit.master_audio));
  enrich(result, reductions(audit, 4));
  const vocalCleanup = [];
  for (const track of tracks) {
    const effects = (track.effects ?? []).filter(fx => fx.effect_id === "noise_reduction" || fx.effect_id === "deesser");
    if (!effects.length) continue;
    vocalCleanup.push({ track_id: track.track_id, effects: effects.map(fx => ({ effect_id: fx.effect_id,
      active: !fx.bypassed && (fx.parameters?.enable ?? 1) >= 0.5 })) });
  }
  if (vocalCleanup.length) {
    result.vocal_cleanup = [];
    result.omitted_vocal_cleanup_count = vocalCleanup.length;
    for (const row of vocalCleanup) add(result.vocal_cleanup, row, "omitted_vocal_cleanup_count");
    if (!result.vocal_cleanup.length) {
      delete result.vocal_cleanup;
      delete result.omitted_vocal_cleanup_count;
    }
  }
  function pair(input: Row, list: Row[]) {
    if (!Array.isArray(input.track_ids) || input.track_ids.length !== 2 ||
        !input.track_ids.every((id: unknown) => typeof id === "string")) return;
    add(list, { track_ids: input.track_ids, ...numbers(input,
      ["start_seconds", "end_seconds", "start_hz", "end_hz", "weaker_band_rms_dbfs"]) }, "omitted_pair_count");
  }
  if (low.length) pair(low[0], result.low_frequency_pairs);
  if (mid.length) pair(mid[0], result.mid_masking_hotspots);
  const activeReturn = (stem: Row) => Number(stem.kind === "return" && !stem.muted);
  for (const stem of stems.sort((a, b) => activeReturn(b) - activeReturn(a))) {
    const name = names.get(stem.track_id) ?? stem.track_name ?? stem.name;
    const detail = {
      track_id: stem.track_id,
      kind: ["midi", "audio", "return"].includes(stem.kind) ? stem.kind : undefined,
      ...signalMetrics(stem), ...reductions(stem, 2),
    };
    add(result.stems, detail, "omitted_count");
    if (result.stems.at(-1) === detail && typeof name === "string") enrich(detail, { track_name: name });
  }
  for (const row of low.slice(1)) pair(row, result.low_frequency_pairs);
  for (const row of mid.slice(1)) pair(row, result.mid_masking_hotspots);
  return result;
}

export function mixerSnapshot(state: Summary) {
  const buses = state.mix_buses;
  if (!state.master || !Array.isArray(state.master.effects) || !Array.isArray(state.tracks) ||
      state.tracks.some(t => !Array.isArray(t.effects)) ||
      [...mixerReturns(state), ...(buses?.groups ?? [])].some(r => !Array.isArray(r.effects)))
    throw Error("incomplete_mixer_snapshot");
  const byBus = (a: { bus_id: string }, b: { bus_id: string }) => a.bus_id < b.bus_id ? -1 : a.bus_id > b.bus_id ? 1 : 0;
  const routes = (id: string) => ({
    sends: (buses?.sends ?? []).filter(s => sendSource(s) === id).sort(byBus),
    send_automation: (buses?.send_automation ?? []).filter(s => s.source_id === id).sort(byBus),
  });
  const tracks = state.tracks.map(t => ({
    id: t.track_id, input_trim_db: t.mix.input_trim_db ?? null, volume_db: t.mix.volume_db,
    pan: t.mix.pan ?? 0, mute: t.mix.mute, solo: t.mix.solo, effects: t.effects!,
    output_bus: t.output_bus ?? null, ...routes(t.track_id),
    automation: (t.automation ?? []).filter(a => a.parameter === "gain_db" || a.parameter === "pan"),
  }));
  const bus = (r: MixReturn) => ({
    id: r.bus_id, volume_db: r.gain_db ?? 0, pan: r.pan ?? 0, mute: r.mute ?? false, effects: r.effects,
  });
  const returns = mixerReturns(state).map(r => ({ ...bus(r), ...routes(r.bus_id) }));
  const groups = (buses?.groups ?? []).map(bus);
  const master = { id: "master", volume_db: state.master.mix.gain_db, pan: state.master.mix.pan ?? 0,
    mute: state.master.mix.mute ?? false, solo: state.master.mix.solo ?? false, effects: state.master.effects,
    gain_automation: buses?.master?.gain_automation ?? [] };
  const routing = { id: "routing", sidechains: [...(buses?.sidechains ?? [])].sort((a, b) =>
    a.target_id === b.target_id ? (a.target_slot ?? -1) - (b.target_slot ?? -1) : a.target_id < b.target_id ? -1 : 1), dsp: buses?.dsp };
  return structuredClone({ tracks, groups, returns, master, routing });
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
        if (field === "id" || isDeepStrictEqual(a[field], b[field])) continue;
        const change: MixChange = { target, id, field: field as MixChange["field"],
          before: a[field] ?? null, after: b[field] ?? null };
        if (field === "effects") {
          // Preserve the full before/after chains and identify every changed raw slot.
          change.node_id = target === "group" || target === "return" ? target + ":" + id : id;
          change.slots = Array.from({ length: Math.max(a.effects.length, b.effects.length) }, (_, i) => i)
            .filter(i => !isDeepStrictEqual(a.effects[i], b.effects[i]));
        }
        changes.push(change);
      }
    }
  }
  compare("track", before.tracks, after.tracks);
  compare("group", before.groups, after.groups);
  compare("return", before.returns, after.returns);
  compare("master", [before.master], [after.master]);
  compare("routing", [before.routing], [after.routing]);
  return { changes, touched_track_ids: [...new Set(changes.filter(c => c.target === "track").map(c => c.id))] };
}

// Use the complete graph, including Return-to-Return sends that do not
// belong to any track row. Ordinary summing into Master is not a sidechain.
function protectedRoutes(state: Summary, locked: string[]) {
  if (!locked.length) return;
  const sends = (state.mix_buses?.sends ?? []).map(s => ({ ...s, track_id: sendSource(s) }));
  const keys = state.mix_buses?.sidechains ?? [];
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
  const groups = (state.mix_buses?.groups ?? []).flatMap(({ bus_id }) => {
    const members = state.tracks.filter(t => t.output_bus === bus_id && protectedIds.has(t.track_id));
    return members.length ? [{ bus_id, protected_track_ids: members.map(t => t.track_id) }] : [];
  });
  const routes = {
    master: true, ...(groups.length && { groups }),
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
    ...(groups.length && { groups: groups.map(g => ({
      bus_id: g.bus_id, protected_node_indexes: g.protected_track_ids.map(index),
    })) }),
    returns: routes.returns.map(bus => ({
      bus_id: bus.bus_id, locked_node_indexes: bus.locked_track_ids.map(index),
      source_node_indexes: bus.sources.map(index),
    })),
    sidechain_node_indexes: routes.sidechains.map(k => [index(k.source_id), index(k.target_id),
      ...(k.target_slot !== undefined ? [k.target_slot] : [])]),
  };
}

export function mixContext(state: Summary, snapshot: Mixer, locked_track_ids: string[], reference?: ReferenceReading, facts?: Row, targetTrackIds?: string[]) {
  const profile = reference?.bundle?.validity === "valid" ? reference.bundle.fact_profile : reference?.preview?.fact_profile;
  const reference_audio = profile?.schema_version === 1 ? Object.fromEntries(
    Object.entries(profile.stems).map(([key, value]) => [key, signalMetrics(value)])) :
    facts ? { mix: numbers(facts, ["peak_dbfs", "rms_dbfs", "approx_lufs_estimate", "crest_factor_db",
      "dynamic_range_db", "stereo_width", "stereo_balance_db", "spectral_centroid_hz"]) } : undefined;
  const compact = <T extends { effects: unknown[] }>(row: T) => ({
    ...row, effects: row.effects.slice(0, 4), effect_count: row.effects.length,
  });
  const channels = snapshot.tracks.map(({ id, automation, sends, send_automation, ...t }, i) => {
    const source = state.tracks[i];
    return { ...compact(t), input_trim_db: t.input_trim_db ?? 0, track_id: id, kind: source.kind,
      name: String(source.name ?? id).slice(0, 96),
      role: source.role || source.role_hint, sends: sends.slice(0, 8), send_count: sends.length,
      send_automation: send_automation.map(a => a.bus_id), automation: automation.map(a => a.parameter) };
  });
  // Keep selected strips visible even when the prompt budget drops later tracks.
  if (targetTrackIds) {
    const selected = new Set(targetTrackIds);
    channels.sort((a, b) => Number(selected.has(b.track_id)) - Number(selected.has(a.track_id)));
  }
  const { gain_automation, ...master } = snapshot.master;
  const drums = channels.filter(t => t.role === "drums" || t.role === "rhythm");
  const limitations = [
    ...(locked_track_ids.length ? ["已跳过锁轨及其受保护的关联通路，不能调整共享返回或主输出以绕过锁定。"] : []),
    ...(drums.length === 1 ? ["单轨鼓组只能整体调整，无法单独处理其中的鼓件。"] : []),
  ];
  const result = {
    revision: state.revision, schema_version: state.schema_version, mix_v022_fx_v1: state.mix_v022_fx_v1,
    mix_v025_bus_auto_v1: state.mix_v025_bus_auto_v1, vocal_fx_v1: state.schema_version === "2.0" && state.vocal_fx_v1 === true,
    ...(targetTrackIds && { target_track_ids: targetTrackIds }),
    locked_track_ids, protected_routes: protectedRoutes(state, locked_track_ids), limitations, reference_audio, track_count: channels.length, tracks: channels,
    groups: snapshot.groups.map(({ id, ...bus }) => ({ bus_id: id, ...compact(bus) })),
    returns: snapshot.returns.map(({ id, send_automation, ...bus }) => ({ bus_id: id, ...compact(bus),
      send_automation: send_automation.map(a => a.bus_id) })),
    master: { ...compact(master), gain_automation_count: gain_automation.length },
    sidechains: snapshot.routing.sidechains.slice(0, 16), sidechain_count: snapshot.routing.sidechains.length,
    omitted_channels: 0,
  };
  while (size(result) > 16384) {
    if (!result.tracks.pop() && !result.returns.pop() && !result.groups.pop()) throw Error("mix_context_too_large");
    result.omitted_channels++;
  }
  return result;
}

export function mixReason(changes: MixChange[], noOp: boolean, model: string) {
  if (noOp) return { reason: "本次未修改混音。", reason_source: "host" as const };
  if (model.trim()) return { reason: model.trim().slice(0, 500), reason_source: "model" as const };
  const names = { track: "音轨", group: "分组", return: "返回", master: "主输出", routing: "路由" };
  const fields = { input_trim_db: "输入增益", volume_db: "音量", pan: "声像", mute: "静音", solo: "独奏",
    output_bus: "主输出路由", send_automation: "发送自动化", gain_automation: "增益自动化",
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

export function mixCategories(changes: MixChange[], before: MasterReading,
  after: MasterReading, names: Record<string, string> = {}, peakGate?: PeakGate) {
  const categories: MixCategory[] = [
    { title: "音量与声像", items: [] }, { title: "音色与动态", items: [] },
    { title: "空间与自动化", items: [] }, { title: "母带与安全余量", items: [] },
  ];
  const effects: Record<string, string> = { eq: "均衡器 EQ", compressor: "压缩器", limiter: "限幅器",
    saturation: "饱和", reverb: "混响", delay: "延迟", chorus: "合唱", ms_width: "立体声宽度",
    noise_reduction: "降噪", deesser: "去齿音" };
  const modes: Record<string, string> = { room: "房间", plate: "板式", hall: "大厅" };
  const label: Record<string, string> = { volume_db: "音量", input_trim_db: "输入增益", pan: "声像", mute: "静音",
    solo: "独奏", output_bus: "输出至", sends: "发送", automation: "轨道自动化", send_automation: "发送自动化",
    gain_automation: "增益自动化", sidechains: "侧链", dsp: "处理配置" };
  const parameters: Record<string, string> = {
    enable: "启用", hp_freq: "高通 Hz", lp_freq: "低通 Hz", master_gain: "输出 dB", threshold: "阈值 dB",
    ratio: "压缩比", attack: "起动 ms", release: "释放 ms", makeup: "补偿 dB", detector_hpf_hz: "检测高通 Hz",
    blend: "湿声比例", drive_db: "驱动 dB", tone_db: "音色 dB", output_db: "输出 dB", room_size: "空间大小",
    damping: "阻尼", pre_delay_ms: "预延迟 ms", time_ms: "延迟 ms", feedback: "反馈", ping_pong: "乒乓延迟",
    rate_hz: "速率 Hz", depth_ms: "深度 ms", width: "宽度", mono_below_hz: "低频单声道 Hz",
    ceiling_db: "上限 dB", release_ms: "释放 ms",
    reduction_db: "降噪量 dB", sensitivity: "灵敏度", smoothing: "平滑度", mix: "湿声比例",
    frequency_hz: "中心频率 Hz", threshold_db: "阈值 dB", max_reduction_db: "最大衰减 dB",
  };
  function parameter(key: string) {
    const band = /^(low|band[1-4]|high)_(gain|freq|q|type|enable)$/.exec(key);
    if (!band) return parameters[key] ?? key;
    const part = band[1] === "low" ? "低频" : band[1] === "high" ? "高频" : "频段" + band[1].at(-1);
    return part + ({ gain: "增益 dB", freq: "频率 Hz", q: "Q", type: "类型", enable: "启用" } as Record<string,string>)[band[2]];
  }
  const fx = (e?: Row) => {
    if (!e) return "无";
    const params = Object.entries(e.parameters ?? {}).map(([key, value]) => parameter(key) + " " + value);
    const profile = e.effect_id === "noise_reduction" && e.profile_id ? "已选底噪样本" : undefined;
    return [effects[e.effect_id] ?? e.effect_id, modes[e.spatial_mode], e.bypassed && "旁通", profile, ...params].filter(Boolean).join(" ");
  };
  const format = (key: string, value: unknown): string => {
    if (typeof value === "boolean") return value ? "开" : "关";
    if (key === "output_bus") return String(value ?? "母带");
    if (key.endsWith("_db")) return (value ?? 0) + " dB";
    if (key === "pan" && typeof value === "number") return value ? (value < 0 ? "左" : "右") + Math.round(Math.abs(value)*100) + "%" : "居中";
    if (Array.isArray(value)) {
      if (key === "gain_automation") return value.length + " 个点";
      return value.map(v => key === "sidechains" ? v.source_id + " → " + v.target_id +
          (v.target_slot == null ? "" : " 槽位 " + (v.target_slot + 1)) :
        key === "sends" ? v.bus_id + " " + v.gain_db + " dB" :
        (v.bus_id ?? (v.parameter === "gain_db" ? "音量" : label[v.parameter] ?? v.parameter)) + " " + (v.points?.length ?? 0) + " 个点").join("、") || "无";
    }
    return String(value ?? "默认");
  };
  for (const c of changes) {
    const node = c.target === "master" ? "母带" : c.target === "routing" ? "路由" :
      ({ track: "音轨", group: "分组", return: "返回" })[c.target] + "「" + (names[c.id] ?? c.id) + "」";
    const add = (i: number, line: string) => categories[i].items.push(node + " " + line);
    const field = c.field;
    if (field === "bus") {
      const bus = (c.after ?? c.before) as Row;
      add(c.target === "return" ? 2 : 0, (c.after ? "新增" : "移除") + "，音量 " + bus.volume_db + " dB");
      bus.effects?.forEach((e: Row, index: number) => add(["reverb","delay","chorus"].includes(e.effect_id) ? 2 : 1,
        "槽位 " + (index + 1) + (c.after ? " 新增 " : " 移除 ") + fx(e)));
    } else if (field === "effects") {
      const a = rows(c.before), b = rows(c.after);
      for (const i of c.slots ?? Array.from({ length: Math.max(a.length, b.length) }, (_, i) => i)) {
        const space = ["reverb", "delay", "chorus"].includes((b[i] ?? a[i]).effect_id);
        add(c.target === "master" ? 3 : space ? 2 : 1, "槽位 " + (i + 1) + " " + fx(a[i]) + " → " + fx(b[i]));
      }
    } else {
      const category = field.endsWith("automation") || field === "sends" ? 2 : c.target === "master" ? 3 :
        field === "sidechains" || field === "dsp" ? 1 : c.target === "return" ? 2 : 0;
      const a = format(field, c.before), b = format(field, c.after);
      add(category, label[field] + (a === b ? "已调整" : " " + a + " → " + b));
    }
  }
  const meter = (v: number | null, unit: string) => v != null && Number.isFinite(v) ? v.toFixed(2) + " " + unit : "暂无读数";
  categories[3].items.push("综合响度 " + meter(before.integrated_lufs, "LUFS") + " → " + meter(after.integrated_lufs, "LUFS"),
    "真峰值 " + meter(before.true_peak_dbtp, "dBTP") + " → " + meter(after.true_peak_dbtp, "dBTP"),
    "距 −0.3 dBTP 安全线的余量 " + meter(after.true_peak_dbtp == null ? null : -0.3 - after.true_peak_dbtp, "dB"));
  const verifiedPeak = peakGate?.true_peak_dbtp;
  if (peakGate?.reason === "passed" && !peakGate.tail_truncated && !peakGate.non_finite &&
      verifiedPeak != null && Number.isFinite(verifiedPeak) && verifiedPeak < peakGate.limit_dbtp) {
    categories[3].items.push(`采纳前已检查完整自然尾音，真峰值 ${verifiedPeak} dBTP，低于 ${peakGate.limit_dbtp} dBTP。`);
  } else if (after.render_tail_mode === "truncated_tail") {
    categories[3].items.push("本次试听的尾音未完整渲染。");
  }
  return categories;
}
