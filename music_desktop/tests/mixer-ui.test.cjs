const test = require("node:test");
const assert = require("node:assert/strict");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { buildSync } = require("esbuild");
const { mixerPatch } = require("../dist/mixer-edit.js");

const { outputFiles } = buildSync({
  stdin: { contents: 'export * from "./mixer"; export * from "./mix-optimization"; export * from "./safe-export"',
    resolveDir: require("node:path").resolve(__dirname, "../src") },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react"],
});
const ui = {};
new Function("module", "require", outputFiles[0].text)(ui, require);
const { Mixer, MixFacts, MixPreview, matchGain, SafeExport, safeCopy, verifiedCopy } = ui.exports;
const render = (component, props) => renderToStaticMarkup(createElement(component, props));
const state = {
  revision: 3, schema_version: "2.0", mix_v025_bus_auto_v1: true, mix_v022_fx_v1: true,
  timeline: { sample_rate: 48000, bpm: 120, numerator: 4, denominator: 4 },
  tracks: [{ name: "钢琴", track_id: "p", kind: "midi", mix: { volume_db: -3 },
    effects: [{effect_id:"eq"}, {effect_id:"compressor"}, {effect_id:"eq"}] }],
  master: { mix: { gain_db: -2 }, effects: [] },
};
const groups = [{ bus_id: "keys", effects: [] }, { bus_id: "band", effects: [] }];
const mixer = { state, busy: false, optimization: { card: () => null, trigger: () => null },
  trackLock: () => "锁", presetLabel: () => "琴", songEnd: 24, chorus: { name: "副歌", start_bar: 1, end_bar: 3 } };

test("compact mixer only opens the selected inspector and hides empty subgroups", () => {
  const compact = render(Mixer, mixer);
  assert.match(compact, /mixer-strip-track-p/);
  for (const text of ["钢琴 增益", "钢琴 声像", "钢琴 静音", "钢琴 独奏", "锁", "钢琴 混响发送"])
    assert.ok(compact.includes(text));
  assert.doesNotMatch(compact, /mixer-subgroups|mixer-inspector|Trim|压缩器|延迟发送|输出至/);
  const detail = render(Mixer, { ...mixer, state: { ...state, mix_buses: { groups } }, focus: "p" });
  for (const text of ["mixer-subgroups", "mixer-inspector", "Trim", "EQ · 槽 3", "压缩器", "output-bus", "chorus-space", "ending-fade"])
    assert.ok(detail.includes(text), text);
  assert.doesNotMatch(detail, /mixer-strip-group-/);
  assert.match(render(Mixer, { ...mixer, focus: "reverb" }), /高通 Hz.*低通 Hz/);
});

test("group patches preserve peers, return filters and reverb mode preserve other slots", () => {
  const patch = edit => mixerPatch({ ...state, mix_buses: { groups } }, edit);
  assert.deepEqual(patch({ target: "group", id: "keys", action: "pan", pan: -0.3 }).groups,
    [{ ...groups[0], pan: -0.3 }, groups[1]]);
  assert.deepEqual(patch({ target: "track", id: "p", action: "output", output_bus: "keys" }),
    { tracks: [{ track_id: "p", output_bus: "keys" }] });
  assert.throws(() => patch({ target: "group", id: "keys", action: "output", output_bus: "band" }));
  const edit = { target: "return", id: "reverb" };
  const { returns } = patch({ ...edit, effect: { effect_id: "eq", parameters: { hp_freq: 150 } } });
  const fx = mixerPatch({ ...state, mix_buses: { returns } },
    { ...edit, action: "parameters", index: 0, parameters: {}, spatial_mode: "room" }).returns[0].effects;
  assert.equal(fx[0].spatial_mode, "room");
  assert.equal(fx[0].parameters.blend, 1);
  assert.equal(fx[1].parameters.hp_freq, 150);
});

test("space and fade actions create absolute curves, preserve unrelated sends and clear independently", () => {
  const edit = { target: "track", id: "p", action: "space", bus_id: "reverb", range: [4, 12] };
  const other = { source_id: "p", bus_id: "delay", points: [{ beat: 0, value: -12 }] };
  const sends = [{ track_id: "p", bus_id: "delay", gain_db: -10 }];
  const patch = mixerPatch({ ...state, mix_buses: { sends, send_automation: [other] } }, edit);
  assert.deepEqual(patch.sends, [...sends, { track_id: "p", bus_id: "reverb", gain_db: -120 }]);
  assert.deepEqual(patch.send_automation[1].points, [{ beat: 4, value: -14, curve: "step" }, { beat: 12, value: -120 }]);
  const active = { ...state, mix_buses: patch };
  assert.throws(() => mixerPatch(active, edit));
  assert.deepEqual(mixerPatch(active, { ...edit, range: null }), { send_automation: [other] });
  assert.throws(() => mixerPatch(state, { ...edit, range: [5, 4] }));
  const fade = { target: "master", id: "master", action: "fade", range: [16, 24] };
  assert.deepEqual(mixerPatch(state, fade).master.gain_automation, [{ beat: 16, value: -2 }, { beat: 24, value: -120 }]);
  assert.deepEqual(mixerPatch(state, { ...fade, range: null }), { master: { gain_automation: [] } });
});

test("preview only attenuates, handles missing LUFS and renders the four human categories", async () => {
  const { mixAlignment, mixCategories } = await import("../src/mix-evidence.ts");
  const before = { integrated_lufs: -18, true_peak_dbtp: -4 }, after = { integrated_lufs: -12, true_peak_dbtp: -2 };
  const changes = [{ target: "track", id: "p", field: "volume_db", before: -6, after: -2 }];
  const result = { before, after, changes, state: "ACTIVE", before_audio: "a", after_audio: "b",
    alignment: mixAlignment(-18, -12), categories: mixCategories(changes, before, after, {p:"钢琴"}),
    limitations: [], locked_track_ids: [] };
  assert.equal(matchGain(result, "before", true), 1);
  assert.equal(matchGain(result, "after", true), 10 ** (-6 / 20));
  assert.equal(matchGain(result, "after", false), 1);
  assert.equal(matchGain({ ...result, before: { integrated_lufs: null } }, "after", true), 1);
  const facts = render(MixFacts, { result });
  assert.match(facts, /音量与声像.*钢琴.*音色与动态.*空间与自动化.*母带与安全余量/);
  assert.doesNotMatch(facts, /volume_db|checkbox/);
  const controls = render(MixPreview, { result, expired: [], range: [3, 8], aligned: true });
  assert.match(controls, /原版 A.*候选 B.*mix-mono.*mix-loop-range.*3–8 小节/);
});

test("safe export offers only the measured copy, forwards exact trim and requires strict remeasurement", () => {
  const result = { true_peak_warning: "master_clipping", suggested_master_trim_db: -1.637, true_peak_dbtp: 1.237 };
  assert.equal(safeCopy({}, 7, "wav", [2, 4]), undefined);
  const copy = safeCopy(result, 7, "flac", [2, 4], ["p"]);
  assert.match(render(SafeExport, { copy }), /峰值偏高.*safe-export-confirm/);
  let request;
  const banner = SafeExport({ copy, confirm: value => { request = value; } });
  banner.props.children.find(c => c.props["data-testid"] === "safe-export-confirm").props.onClick();
  assert.deepEqual(request, { revision: 7, format: "flac", range: [2, 4], trackIds: ["p"], trim: -1.637, peak: 1.237 });
  assert.throws(() => verifiedCopy({ master_trim_db: -2, true_peak_dbtp: -0.3 }));
  assert.match(verifiedCopy({ master_trim_db: -2, true_peak_dbtp: -0.55, folder: "副本" }), /复测 -0.550 dBTP/);
});
