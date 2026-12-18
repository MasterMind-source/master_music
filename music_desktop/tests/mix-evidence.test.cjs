const test = require("node:test");
const assert = require("node:assert/strict");

test("objective audit admits only physical fields at every depth and counts omitted UTF-8 rows exactly", async () => {
  const { objectiveAudit } = await import("../src/mix-evidence.ts");
  const unsafe = { target_relative_rms_db: -2, score: 5, policy_id: "bad", balance_option: {},
    suggested_mix_deltas: [{}], suggested_volume_delta_db: 3, max_safe_boost_db: 1, status: "under_target" };
  const spectrum = { sub: 1, low: 2, low_mid: 3, mid: 4, presence: 5, air: 6 };
  const metric = { ...unsafe, render_tail_mode: "zero_tail", crest_factor_db: 6, phase_correlation: 0.9,
    stereo_width: 0.5, spectral_tilt_db: -3, spectrum_bands_dbfs: { ...spectrum, ...unsafe },
    spectrum_bands: { ...spectrum, ...unsafe }, ebu_r128: { ...unsafe, integrated_lufs: -18, lra_lu: 3, true_peak_dbtp: -1 } };
  const gr = { node_id: "master", effect_id: "limiter", slot: 2, peak_gr_db: 2, avg_gr_db: 1 };
  const pair = { track_ids: ["轨1", "轨2"], start_hz: 120, weaker_band_rms_dbfs: -36 };
  const audit = { ...unsafe, master_audio: metric, render_tail_mode: "zero_tail", gr_stats: [{ ...gr, ...unsafe }],
    low_frequency_pairs: [{ ...pair, ...unsafe }], mid_masking_hotspots: [{ ...pair, ...unsafe }],
    stems: Array.from({ length: 64 }, (_, i) => ({ ...metric, gr_stats: [{ ...gr, ...unsafe }],
      track_id: "轨" + i, track_name: "电钢琴🎹伴奏".repeat(24) })) };
  const result = objectiveAudit(audit);
  const json = JSON.stringify(result);
  assert.equal(json, JSON.stringify(objectiveAudit(audit)));
  assert.ok(Buffer.byteLength(json, "utf8") <= 6144);
  assert.ok(result.stems.length && result.omitted_count > 0);
  assert.equal(result.omitted_count, 64 - result.stems.length);
  assert.equal(result.omitted_pair_count, 0);
  assert.deepEqual(result.low_frequency_pairs, [pair]);
  assert.deepEqual(result.mid_masking_hotspots, [pair]);
  assert.deepEqual(result.gr_stats, [gr]);
  assert.deepEqual(result.stems[0].gr_stats, [gr]);
  assert.equal(result.stems[0].track_name, audit.stems[0].track_name);
  for (const value of [result.master_audio, result.stems[0]]) {
    assert.equal(value.render_tail_mode, "zero_tail");
    assert.equal(value.crest_factor_db, 6);
    assert.deepEqual(value.spectrum_bands_dbfs, spectrum);
    assert.deepEqual(value.spectrum_bands, spectrum);
    assert.equal(value.spectral_tilt_db, -3);
    assert.equal(value.phase_correlation, 0.9);
    assert.equal(value.stereo_width, 0.5);
    assert.deepEqual(value.ebu_r128, { integrated_lufs: -18, lra_lu: 3, true_peak_dbtp: -1 });
  }
  for (const key of Object.keys(unsafe)) assert.ok(!json.includes(key), key);
  const huge = objectiveAudit({ ...audit, stems: [{ track_id: "轨".repeat(8000) }],
    gr_stats: Array(50).fill(gr), mid_masking_hotspots: [{ track_ids: ["a", "轨".repeat(8000)] }] });
  assert.equal(huge.omitted_count, 1);
  assert.equal(huge.omitted_pair_count, 1);
  assert.equal(huge.gr_omitted_count, 46);
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) <= 6144);
  assert.throws(() => objectiveAudit({}), /stem_audit_unavailable/);
});

test("complete mixer diff is independent of prompt truncation, preserved roles and reference paths", async () => {
  const { mixerSnapshot, mixChanges, mixContext, mixReason } = await import("../src/mix-evidence.ts");
  const state = { schema_version: "2.0", revision: 7, tracks: Array.from({ length: 64 }, (_, i) => ({
    track_id: "t" + i, name: "鼓组".repeat(65), role_hint: i === 1 ? "drums" : "bass", effects: [],
    mix: { volume_db: -3, pan: 0, mute: false, solo: false } })),
    mix_buses: { returns: [{ bus_id: "room", effects: [] }] }, master: { mix: { gain_db: 0 }, effects: [] } };
  const before = mixerSnapshot(state);
  const context = mixContext(state, before, ["t3"], { bundle: { validity: "valid", fact_profile: { schema_version: 1,
    stems: { mix: { stereo_width: 0.3, path: "private.wav", suggested_mix_deltas: [] } } } } });
  assert.equal(context.limitations.length, 2);
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 16384 && context.omitted_channels > 0);
  assert.ok(!JSON.stringify(context).includes("private.wav"));
  assert.equal(context.reference_audio.mix.stereo_width, 0.3);
  const explicit = structuredClone(state);
  explicit.tracks[63].mix.input_trim_db = 0;
  assert.deepEqual(mixChanges(before, mixerSnapshot(explicit)).changes,
    [{ target: "track", id: "t63", field: "input_trim_db", before: null, after: 0 }]);
  const next = structuredClone(state);
  Object.assign(next.tracks[63].mix, { input_trim_db: -2, volume_db: -6, pan: 0.2, mute: true, solo: true });
  next.tracks[63].effects.push({ effect_id: "compressor" });
  next.tracks[63].automation = [{ parameter: "pan", points: [{ beat: 2, value: 0.3 }] }];
  next.mix_buses.sends = [{ track_id: "t63", bus_id: "room", gain_db: -6 }];
  Object.assign(next.mix_buses.returns[0], { gain_db: -3, pan: 0.3, mute: true, effects: [{ effect_id: "delay" }] });
  next.mix_buses.sidechains = [{ source_id: "t1", target_id: "t63" }];
  next.master.effects.push({ effect_id: "limiter" });
  next.master.mix.gain_db = -1;
  const { changes, touched_track_ids } = mixChanges(before, mixerSnapshot(next));
  assert.deepEqual(touched_track_ids, ["t63"]);
  const fields = target => changes.filter(c => c.target === target).map(c => c.field);
  assert.deepEqual(fields("track"), ["input_trim_db", "volume_db", "pan", "mute", "solo", "effects", "sends", "automation"]);
  assert.deepEqual(fields("return"), ["volume_db", "pan", "mute", "effects"]);
  assert.deepEqual(fields("master"), ["volume_db", "effects"]);
  assert.deepEqual(fields("routing"), ["sidechains"]);
  assert.deepEqual(mixChanges(before, mixerSnapshot(state)), { changes: [], touched_track_ids: [] });
  assert.equal(mixReason(changes, false, "  ").reason_source, "host");
  assert.match(mixReason(changes, false, "").reason, /t63.*输入增益/);
  assert.equal(mixReason([], true, "改了音量").reason_source, "host");
});

test("mix alignment attenuates only the louder preview and rejects missing or non-finite LUFS", async () => {
  const { mixAlignment } = await import("../src/mix-evidence.ts");
  assert.deepEqual(mixAlignment(-18, -14.5),
    { enabled: true, target_lufs: -18, before_gain_db: 0, after_gain_db: -3.5 });
  assert.deepEqual(mixAlignment(-16, -16),
    { enabled: true, target_lufs: -16, before_gain_db: 0, after_gain_db: 0 });
  for (const bad of [null, undefined, NaN, Infinity, -Infinity]) {
    for (const result of [mixAlignment(bad, -12), mixAlignment(-12, bad)])
      assert.deepEqual(result, { enabled: false, target_lufs: null, before_gain_db: 0, after_gain_db: 0 });
  }
});

test("locked routes survive a truncated 64-track console independently of the objective audit", async () => {
  const { mixerSnapshot, mixContext, objectiveAudit } = await import("../src/mix-evidence.ts");
  const state = { schema_version: "2.0", revision: 8, master: { mix: { gain_db: 0 }, effects: [] },
    tracks: Array.from({ length: 64 }, (_, i) => ({ track_id: "t" + i, name: "副歌和声".repeat(20), effects: [],
      mix: { volume_db: -4, pan: 0, mute: false, solo: false } })),
    mix_buses: {
      returns: ["room", "hall", "unused"].map(bus_id => ({ bus_id, effects: [] })),
      sends: [["room","hall"],["t3","hall"],["t63","room"]].map(([track_id,bus_id]) => ({track_id,bus_id,gain_db:-12})),
      sidechains: [{source_id:"t8",target_id:"master"},{source_id:"t9",target_id:"t63"}],
    } };
  const audit = { master_audio: { ebu_r128: {} }, render_tail_mode: "zero_tail", stems: state.tracks };
  const before = JSON.stringify(objectiveAudit(audit, state.tracks));
  const mix = mixContext(state, mixerSnapshot(state), ["t63"]);
  assert.ok(!mix.tracks.some(t => t.track_id === "t63"));
  assert.deepEqual(mix.protected_routes, { master:true, returns:[
    {bus_id:"room",locked_track_ids:["t63"],sources:["t63"]},
    {bus_id:"hall",locked_track_ids:["t63"],sources:["room","t3"]},
  ], sidechains:state.mix_buses.sidechains });
  assert.ok(JSON.stringify(mix).indexOf('"protected_routes"') < JSON.stringify(mix).indexOf('"tracks"'));
  assert.ok(Buffer.byteLength(JSON.stringify(mix)) <= 16384);
  assert.ok(Buffer.byteLength(before) <= 6144 && Buffer.byteLength(before) > 5600);
  assert.equal(JSON.stringify(objectiveAudit(audit, state.tracks)), before);

  const ids = state.tracks.map(t => t.track_id = require("node:crypto").randomUUID());
  const returns = Array.from({ length: 8 }, (_, n) => ({ bus_id: "room" + n, effects: [] }));
  state.mix_buses = { returns, sends: returns.flatMap(({bus_id}) => ids.map(track_id => ({track_id,bus_id,gain_db:-9}))) };
  const dense = mixContext(state, mixerSnapshot(state), ids);
  assert.ok(Buffer.byteLength(JSON.stringify(dense)) <= 16384);
  const routes = dense.protected_routes;
  assert.equal(routes.returns.length, 8);
  for (const bus of routes.returns) {
    assert.deepEqual(bus.locked_node_indexes.map(i => routes.node_ids[i]), ids);
    assert.deepEqual(bus.source_node_indexes.map(i => routes.node_ids[i]), ids);
  }
});

test("lock guidance distinguishes all six conflict kinds, with a safe fallback", async () => {
  const { lockGuidance } = await import("../src/lock-guidance.ts");
  for (const [conflict_kind, text] of Object.entries({global_freeze:"冻结",global:"全局",track:"人声",
      master:"主输出",shared_return:"共享混响",sidechain:"侧链"})) {
    const guide = lockGuidance({conflict_kind, bus_id:"reverb",locked_track_ids:["v"]},
      { schema_version:"2.0", tracks:[{track_id:"v",name:"人声"}] });
    assert.ok(guide.reason.includes(text) && guide.suggestion.includes(text));
    assert.doesNotMatch(guide.suggestion, /解锁|重试/);
  }
  assert.deepEqual(lockGuidance({}), lockGuidance());
  assert.match(lockGuidance().reason, /锁定/);
});

test("32 long Chinese names cannot push active Returns out of the 6144-byte audit", async () => {
  const { objectiveAudit } = await import("../src/mix-evidence.ts");
  const tracks = Array.from({ length: 32 }, (_, i) => ({ track_id: "t" + i, name: "交响乐队伴奏声部".repeat(40) + i }));
  const stems = [...tracks.map(({ track_id }) => ({ track_id, kind: "midi" })),
    { track_id: "mute", kind: "return", muted: true },
    { track_id: "reverb", kind: "return" }, { track_id: "delay", kind: "return", muted: false }];
  const result = objectiveAudit({ render_tail_mode: "zero_tail", master_audio: { ebu_r128: {} }, stems }, tracks);
  assert.deepEqual(result.stems.slice(0, 2).map(s => s.track_id), ["reverb", "delay"]);
  assert.equal(result.omitted_count, stems.length - result.stems.length);
  assert.ok(result.omitted_count > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 6144);
  assert.equal(stems[0].track_id, "t0");
});
