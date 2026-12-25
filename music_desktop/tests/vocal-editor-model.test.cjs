"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { buildSync } = require("esbuild");
const {
  scaleSettings, snapMidi, buildScalePatch, buildPitchDragPatch, buildNotePatch,
  buildSplitPatch, buildMergePatch, buildResetPatch, buildEdgeWarpPatch, mapWarpFrame,
  frameToX, xToFrame, midiToY, yToMidi, noteBounds, hitTestNote,
  createVocalEditorController, reduceVocalEditor, vocalEditFingerprint,
} = require("../src/vocal-editor-model.ts");

const sampleRate = 48000, hop = 240, total = sampleRate * 90;
const digest = "a".repeat(64);
const target = { track_id: "track", region_id: "region" };
const metadata = { source_sha256: digest, sample_rate: sampleRate, total_frames: total,
  hop_samples: hop, algorithm_version: 1, vocal_edit: null };
const spec = { base_sample_rate: sampleRate, algorithm_version: 1, strength: 0.8,
  stability: 0, vibrato_preserve: 1 };
const range = { start_frame: 1000, end_frame: 2000 };
const note = { ...range, center_midi: 60.25, center_hz: 265, drift_cents: 8, vibrato_depth_cents: 9,
  vibrato_rate_hz: 5, voiced_ratio: 1, rms_db: -12 };
const layout = { startFrame: 500, pixelsPerFrame: 0.1, highMidi: 72, rowHeight: 16, scrollLeft: 30, scrollTop: 20 };
const begin = { type: "beginDrag", hit: { note, part: "body" } };
const move = dy => ({ type: "moveDrag", dx: 0, dy, layout });
const patch = body => ({ region_id: "region", patch: body });
const anchor = (src_frame, dst_frame = src_frame) => ({ src_frame, dst_frame });
const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, actual + " != " + expected);

function page(input, overrides = {}) {
  return { ...metadata, start_frame: input.start_frame, end_frame: input.end_frame,
    notes: [], pitch_frames: [], has_more_notes: false, next_note_start_frame: null, ...overrides };
}

function preview(input, wav_base64 = "audio") {
  const { start_frame, end_frame } = input;
  return { sample_rate: sampleRate, start_frame, end_frame, frames: end_frame - start_frame, wav_base64 };
}

function props(overrides = {}) {
  return {
    taskId: "task", trackId: target.track_id, revision: 3, timeline: { sample_rate: 44100 },
    region: { region_id: target.region_id, source: "recording", source_frames: total,
      source_sample_rate: sampleRate, content_sha256: digest, offset_samples: 0, position_samples: 0,
      length_samples: 44100 * 90 },
    onAnalyze: async () => metadata,
    onQueryWindow: async input => page(input),
    onDryPreview: async input => preview(input),
    onCommitPatch: async () => ({ ...target, revision: 4, vocal_edit: null }),
    onCancelAnalysis() {}, onClose() {}, ...overrides,
  };
}

function deferredCalls() {
  const calls = [];
  const request = (input, context, signal) => {
    const call = { ...Promise.withResolvers(), input, context, signal };
    calls.push(call);
    return call.promise;
  };
  return { calls, request };
}

test("candidate reason accompanies read-only controls and live vocal edits offer the backing shortcut", () => {
  const { outputFiles: [bundle] } = buildSync({
    entryPoints: [join(__dirname, "../src/vocal-editor.tsx")],
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react"],
  });
  const react = {
    useState(initial) {
      const value = typeof initial === "function" ? initial() : initial;
      return [value === 0 ? hop : value, () => {}]; // Show controls after analysis.
    },
    useRef: current => ({ current }), useMemo: compute => compute(),
    useSyncExternalStore() {}, useEffect() {}, useLayoutEffect() {},
  };
  const ui = {};
  new Function("module", "require", "document", "getComputedStyle", "cancelAnimationFrame", bundle.text)(
    ui, name => name === "react" ? react : require(name), {},
    () => ({ getPropertyValue: () => "" }), () => {},
  );
  function find(node, id) {
    if (node?.props?.["data-testid"] === id) return node;
    for (const child of [node?.props?.children].flat()) {
      if (!child?.props) continue;
      const match = find(child, id);
      if (match) return match;
    }
  }
  const actions = [];
  function render(candidateKey) {
    const editor = ui.exports.VocalEditor(props({
      candidateKey, timeline: { sample_rate: 44100, bpm: 120, numerator: 4, denominator: 4 },
      onClose: () => actions.push("close"), onAuditionInArranger: () => actions.push("backing"),
    }));
    return editor.type(editor.props);
  }
  const candidate = render("candidate");
  const reason = find(candidate, "vocal-editor-read-only");
  assert.equal(reason.props.role, "status");
  assert.match(reason.props.children.trim(), /候选只读.*采纳或放弃/);
  assert.equal(find(candidate, "vocal-editor-reset-all").props.disabled, true);
  assert.equal(find(candidate, "vocal-editor-audition-in-arranger"), undefined);

  const live = render(undefined);
  assert.equal(find(live, "vocal-editor-read-only"), undefined);
  assert.equal(find(live, "vocal-editor-reset-all").props.disabled, false);
  const backing = find(live, "vocal-editor-audition-in-arranger");
  assert.match(backing.props.children, /返回后按空格播放/);
  backing.props.onClick();
  assert.deepEqual(actions, ["close", "backing"]);
});

test("scale settings, downward ties, transposition and 80% center correction in all five modes", () => {
  assert.deepEqual(scaleSettings(), { scale_root: 0, scale_mode: "chromatic", strength: 0.8,
    stability: 0, vibrato_preserve: 1 });
  for (const [scale_mode, center, nearest] of [
    ["chromatic", 60.5, 60], ["major", 63.3, 64], ["minor", 63.3, 63],
    ["pentatonic_major", 65.4, 64], ["pentatonic_minor", 61.6, 63],
  ]) {
    for (let scale_root = 0; scale_root < 12; scale_root++) {
      const options = { scale_mode, scale_root };
      closeTo(snapMidi(center + scale_root, options), center + scale_root + (nearest - center) * 0.8);
      closeTo(snapMidi(center + scale_root, { ...options, strength: 1 }), nearest + scale_root);
      closeTo(snapMidi(center + scale_root, { ...options, strength: 0 }), center + scale_root);
    }
  }
  assert.deepEqual(buildScalePatch("region", { scale_root: 14, scale_mode: "minor", strength: 2,
    stability: -1, vibrato_preserve: 0.3 }), patch({ op: "set", scale_root: 11, scale_mode: "minor",
    strength: 1, stability: 0, vibrato_preserve: 0.3 }));
});

test("canvas conversions use scrolled CSS pixels and only body/edge hits, including after warp", () => {
  assert.equal(frameToX(1000, layout), 20);
  assert.equal(xToFrame(frameToX(1234, layout), layout), 1234);
  assert.equal(midiToY(72, layout), -12);
  assert.equal(yToMidi(midiToY(60.25, layout), layout), 60.25);
  const edit = { ...spec, warp_anchors: [anchor(0), anchor(1000, 1250), anchor(total)],
    note_overrides: [{ ...range, pitch_shift_cents: 100 }] };
  const box = noteBounds(note, layout, edit);
  closeTo(yToMidi(box.y, layout), 61.05);
  assert.equal(box.left, 45);
  for (const [x, part] of [[46, "left"], [50, "left"], [70, "body"], [box.right - 1, "right"]])
    assert.deepEqual(hitTestNote([note], x, box.y + 7, layout, edit), { note, part });
  assert.equal(hitTestNote([note], 70, box.y + 9, layout, edit), undefined);
  assert.equal(hitTestNote([note], box.right, box.y, layout, edit), undefined);
});

test("pitch moves replay from immutable base, dry preview matches a single pointer-up set", async () => {
  const commits = [], previews = [];
  const controller = createVocalEditorController(props({
    onDryPreview: async input => { previews.push(input); return preview(input); },
    onCommitPatch: async (input, context) => {
      commits.push({ input, context });
      return { ...target, revision: 4, vocal_edit: previews[0].vocal_edit };
    },
  }));
  await controller.analyze();
  const initial = controller.state;
  controller.dispatch(begin);
  controller.dispatch(move(-10));
  const moved = controller.dispatch(move(-24));
  assert.ok(initial.context.gestureSeq < moved.context.gestureSeq);
  assert.equal(initial.drag, undefined);
  assert.equal(moved.edit, null);
  const update = { ...range, pitch_shift_cents: 150 };
  const transient = { ...spec, note_overrides: [update] };
  assert.deepEqual(moved.drag.overlay.preview, transient);
  assert.equal(reduceVocalEditor(moved, move(0)).drag.overlay, undefined);
  await controller.dryPreview(800, 2200);
  assert.deepEqual(previews, [{ ...target, start_frame: 800, end_frame: 2200, vocal_edit: transient }]);
  assert.equal(commits.length, 0);
  const first = controller.endDrag();
  assert.equal(await controller.endDrag(), undefined);
  assert.equal((await first).revision, 4);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].context.revision, 3);
  assert.deepEqual(commits[0].input, patch({ op: "set", note_overrides: [update] }));
  assert.equal(controller.state.drag, undefined);
  assert.deepEqual(controller.state.edit, transient);
  assert.equal(controller.state.context.revision, 4);
});

test("warp intersects both neighbors, keeps endpoints and supports immovable integer intervals", () => {
  const anchors = [anchor(0), anchor(100, 175), anchor(220, 300), anchor(500)];
  const warp = (src, dst) => buildEdgeWarpPatch("region", 500, src, dst, anchors).patch.warp_anchors;
  for (let src = 0; src <= 500; src++) {
    for (const dst of [-1000, 5000]) {
      const result = warp(src, dst);
      assert.deepEqual(result[0], anchor(0));
      assert.deepEqual(result.at(-1), anchor(500));
      for (let i = 1; i < result.length; i++) {
        const x = result[i].src_frame - result[i - 1].src_frame;
        const y = result[i].dst_frame - result[i - 1].dst_frame;
        assert.ok(x > 0 && y > 0 && y / x >= 0.25 && y / x <= 4);
      }
    }
  }
  assert.equal(warp(101, 500)[2].dst_frame, 179);
  assert.equal(warp(219, 0)[2].dst_frame, 296);
  assert.deepEqual(warp(100, 150), [anchor(0), anchor(100, 150), anchor(220, 300), anchor(500)]);
  assert.equal(anchors[1].dst_frame, 175);
  closeTo(mapWarpFrame(mapWarpFrame(125, anchors), anchors, true), 125);
  const tight = [anchor(0), anchor(4, 1), anchor(10)];
  assert.deepEqual(buildEdgeWarpPatch("region", 10, 2, 5, tight), patch({ op: "warp", warp_anchors: tight }));
  assert.throws(() => warp(2, NaN), /invalid_vocal_warp/);
  assert.throws(() => buildEdgeWarpPatch("region", 10, 1, 1, [anchor(0), anchor(2, 9), anchor(10)]));
});

test("edge drag previews destination motion and cancel removes all transient edits", async () => {
  const model = createVocalEditorController(props());
  model.dispatch({ type: "beginDrag", hit: { note, part: "right" } });
  const { overlay } = model.dispatch({ ...move(-32), dx: 20 }).drag;
  assert.equal(overlay.input.patch.op, "warp");
  assert.equal(mapWarpFrame(1000, overlay.preview.warp_anchors), 1000);
  assert.equal(mapWarpFrame(2000, overlay.preview.warp_anchors), 2200);
  assert.deepEqual(overlay.input.patch.warp_anchors, overlay.preview.warp_anchors);
  model.cancelPending();
  assert.equal(await model.endDrag(), undefined);
  assert.equal(model.state.edit, null);
});

test("source ranges never leak bubble fields; parameter changes preserve other overrides", () => {
  const old = { ...range, pitch_shift_cents: 25, target_midi: 61, strength: 0.3, gain_db: 1 };
  const edit = { ...spec, note_overrides: [old] };
  const values = { drift_scale: 0.6, vibrato_scale: 1.8, gain_db: -6, bypass: true };
  assert.deepEqual(buildNotePatch("region", note, values, edit),
    patch({ op: "set", note_overrides: [{ ...old, ...values }] }));
  assert.deepEqual(buildPitchDragPatch("region", note, 14, edit),
    patch({ op: "set", note_overrides: [{ ...old, pitch_shift_cents: 1200 }] }));
  assert.equal(old.gain_db, 1);
  assert.deepEqual(buildSplitPatch("region", note, 1501), patch({ op: "split", split_frames: [1501] }));
  assert.throws(() => buildSplitPatch("region", note, 2000), /invalid_vocal_split/);
  const right = { ...note, start_frame: 2100, end_frame: 3000 };
  const merged = { start_frame: 1000, end_frame: 3000 };
  assert.deepEqual(buildMergePatch("region", [right, note]), patch({ op: "merge", merge_ranges: [merged] }));
  assert.throws(() => buildMergePatch("region", [note]), /invalid_vocal_merge/);
  assert.deepEqual(buildResetPatch("region", note), patch({ op: "reset", scope: "note_range", note_range: range }));
  assert.deepEqual(buildResetPatch("region"), patch({ op: "reset", scope: "all" }));
  const second = { start_frame: 2100, end_frame: 3000, gain_db: -2 };
  const multiple = { ...spec, note_overrides: [old, second] };
  assert.deepEqual(buildPitchDragPatch("region", merged, 1, multiple).patch.note_overrides, [
    { ...old, pitch_shift_cents: 125 }, { start_frame: 2000, end_frame: 2100, pitch_shift_cents: 100 },
    { ...second, pitch_shift_cents: 100 },
  ]);
  assert.deepEqual(buildResetPatch("region", merged, multiple).patch.note_ranges,
    [range, { start_frame: 2100, end_frame: 3000 }]);
});

test("partial resets and preview edits leave both neighboring fragments intact", () => {
  const old = { start_frame: 900, end_frame: 2200, gain_db: 3 };
  const edit = { ...spec, note_overrides: [old] };
  const before = { ...old, end_frame: 1000 }, after = { ...old, start_frame: 2000 };
  const removal = [{ start_frame: 900, end_frame: 2200 }];
  assert.deepEqual(buildResetPatch("region", note, edit), patch({
    op: "set", remove_note_overrides: removal, note_overrides: [before, after],
  }));
  const p = props();
  const model = createVocalEditorController({ ...p, region: { ...p.region, vocal_edit: edit } });
  model.dispatch(begin);
  const { preview, input } = model.dispatch(move(16)).drag.overlay;
  const expected = [before, { ...range, gain_db: 3, pitch_shift_cents: -100 }, after];
  assert.deepEqual(preview.note_overrides, expected);
  assert.deepEqual(input, patch({ op: "set", remove_note_overrides: removal, note_overrides: expected }));
  assert.deepEqual(model.state.edit, edit);
});

test("hop-aligned lookahead pages follow the note cursor, deduplicate seams and evict old pages", async () => {
  const requests = [];
  const size = 1024 * hop;
  const seam = { ...note, start_frame: size - hop, end_frame: size + hop };
  const dense = Array.from({ length: 65 }, (_, i) => ({ ...note, start_frame: i * hop, end_frame: (i + 1) * hop }));
  const model = createVocalEditorController(props({ onQueryWindow: async input => {
    requests.push(input);
    const { start_frame: start, end_frame: end, include_pitch_frames: pitch } = input;
    assert.ok(input.max_notes <= 64 && input.max_pitch_frames <= 4096);
    assert.ok(start >= 0 && start < end && end <= total);
    assert.ok(end - start <= input.max_pitch_frames * hop);
    const notes = [...dense, seam].filter(n => n.start_frame < end && start < n.end_frame);
    return page(input, {
      notes: notes.slice(0, 64), has_more_notes: notes.length > 64,
      next_note_start_frame: notes[64]?.start_frame ?? null,
      pitch_frames: pitch ? Array.from({ length: Math.ceil((end - start) / hop) },
        (_, i) => ({ start_frame: start + i * hop, f0_hz: 280 })) : [],
    });
  } }));
  await model.analyze();
  const window = await model.queryWindow(1, size - 1);
  assert.deepEqual(requests.map(r => [r.start_frame, r.include_pitch_frames]), [[0, true], [64 * hop, false], [size, true]]);
  assert.deepEqual(window.notes, [...dense, seam]);
  assert.equal(window.pitch_frames.length, 2048);
  assert.ok(window.pitch_frames.every((f, i) => f.start_frame === i * hop));
  await model.queryWindow(size - 10, size + 20);
  assert.equal(requests.length, 3);
  await model.queryWindow(size * 2, size * 10 - hop * 40);
  assert.equal(requests.length, 11);
  await model.queryWindow(0, 100);
  assert.equal(requests.length, 13);
  await model.queryWindow(total - 12, total);
  assert.equal(requests.at(-1).end_frame, total);
});

test("cache invalidates immediately by revision, edit fingerprint or source digest", async () => {
  let reads = 0, source = metadata;
  const p = props({
    onAnalyze: async () => source,
    onQueryWindow: async input => page(input, { ...source, notes: [{ ...note, center_midi: ++reads }] }),
  });
  const model = createVocalEditorController(p);
  const center = async () => (await model.queryWindow(0, 5000)).notes[0].center_midi;
  await model.analyze();
  assert.equal(await center(), 1);
  model.sync({ ...p, revision: 4 });
  assert.equal(await center(), 2);
  source = { ...metadata, vocal_edit: spec };
  const edited = { ...p, revision: 4, region: { ...p.region, vocal_edit: spec } };
  model.sync(edited);
  assert.equal(await center(), 3);
  const reordered = Object.fromEntries(Object.entries(spec).reverse());
  assert.equal(vocalEditFingerprint(reordered), vocalEditFingerprint(spec));
  model.sync({ ...edited, region: { ...edited.region, vocal_edit: reordered } });
  assert.equal(await center(), 3);
  source = { ...source, source_sha256: "b".repeat(64) };
  model.sync({ ...edited, region: { ...edited.region, content_sha256: source.source_sha256 } });
  await assert.rejects(model.queryWindow(0, 5000), /vocal_analysis_required/);
  await model.analyze();
  assert.equal(await center(), 4);
});

test("immutable context and independent query/preview order discard late results even when IPC ignores abort", async () => {
  const q = deferredCalls(), p = deferredCalls();
  const model = createVocalEditorController(props({ onQueryWindow: q.request, onDryPreview: p.request }));
  await model.analyze();
  const q1 = model.queryWindow(0, 4000), p1 = model.dryPreview(0, 100);
  const q2 = model.queryWindow(1, 4001), p2 = model.dryPreview(100, 200);
  const ctx = q.calls[0].context;
  assert.deepEqual(ctx, { taskId: "task", trackId: "track", regionId: "region", revision: 3,
    sourceSha256: digest, sampleRate, totalFrames: total, gestureSeq: model.state.context.gestureSeq });
  assert.ok(Object.isFrozen(ctx));
  assert.throws(() => { ctx.revision = 40; }, TypeError);
  assert.ok(q.calls[0].signal.aborted && p.calls[0].signal.aborted);
  assert.ok(!q.calls[1].signal.aborted && !p.calls[1].signal.aborted);
  q.calls[1].resolve(page(q.calls[1].input, { notes: [note] }));
  p.calls[1].resolve(preview(p.calls[1].input, "new"));
  assert.deepEqual((await q2).notes, [note]);
  assert.equal((await p2).wav_base64, "new");
  q.calls[0].resolve(page(q.calls[0].input));
  p.calls[0].resolve(preview(p.calls[0].input, "old"));
  assert.equal(await q1, undefined);
  assert.equal(await p1, undefined);
  assert.deepEqual((await model.queryWindow(0, 4000)).notes, [note]);
  assert.equal(q.calls.length, 2);
});

test("a new gesture, undo, and A-B-A region changes invalidate pending analysis, preview and commit", async () => {
  const analysis = deferredCalls(), previewJob = deferredCalls(), commit = deferredCalls();
  const cancellations = [];
  const p = props({ onAnalyze: analysis.request, onDryPreview: previewJob.request,
    onCommitPatch: commit.request, onCancelAnalysis: c => cancellations.push(c) });
  const model = createVocalEditorController(p);
  const old = model.analyze();
  model.sync({ ...p, trackId: "other", region: { ...p.region, region_id: "other" } });
  model.sync(p);
  analysis.calls[0].resolve(metadata);
  assert.equal(await old, undefined);
  assert.ok(analysis.calls[0].signal.aborted);
  assert.equal(cancellations[0].trackId, "track");
  const live = model.analyze();
  analysis.calls[1].resolve(metadata);
  assert.equal(await live, metadata);
  model.dispatch(begin);
  model.dispatch(move(-16));
  const audition = model.dryPreview();
  model.dispatch(move(-32));
  assert.ok(previewJob.calls[0].signal.aborted);
  previewJob.calls[0].reject(Error("late failure"));
  assert.equal(await audition, undefined);
  const releasing = model.endDrag();
  assert.equal(commit.calls[0].input.patch.note_overrides[0].pitch_shift_cents, 200);
  model.sync({ ...p, revision: 5 });
  commit.calls[0].resolve({ ...target, revision: 4, vocal_edit: spec });
  assert.equal(await releasing, undefined);
  assert.ok(commit.calls[0].signal.aborted);
  assert.equal(model.state.context.revision, 5);
  assert.equal(model.state.edit, null);
  const snapshots = [analysis.calls[0], analysis.calls[1], previewJob.calls[0], commit.calls[0], model.state];
  for (let i = 1; i < snapshots.length; i++)
    assert.ok(snapshots[i].context.gestureSeq > snapshots[i - 1].context.gestureSeq);
});

test("a digest or edit change during a query invalidates its pending page before it can publish", async () => {
  const q = deferredCalls();
  const p = props({ onQueryWindow: q.request });
  const editor = createVocalEditorController(p);
  await editor.analyze();
  const first = editor.queryWindow(0, 3000);
  editor.sync({ ...p, region: { ...p.region, vocal_edit: spec } });
  assert.ok(q.calls[0].signal.aborted);
  q.calls[0].resolve(page(q.calls[0].input, { notes: [note] }));
  assert.equal(await first, undefined);
  const second = editor.queryWindow(0, 3000);
  editor.sync({ ...p, region: { ...p.region, vocal_edit: spec, content_sha256: "b".repeat(64) } });
  assert.ok(q.calls[1].signal.aborted);
  q.calls[1].resolve(page(q.calls[1].input, { vocal_edit: spec, notes: [note] }));
  assert.equal(await second, undefined);
  assert.equal(editor.state.context.sourceSha256, "b".repeat(64));
});

test("unified cancellation stops continuation pages and both reads; close is idempotent", async () => {
  const q = deferredCalls(), p = deferredCalls();
  let closed = 0, cancelled = 0;
  const model = createVocalEditorController(props({ onQueryWindow: q.request, onDryPreview: p.request,
    onCancelAnalysis: async () => { cancelled++; }, onClose: () => { closed++; } }));
  await model.analyze();
  const query = model.queryWindow(0, total), audio = model.dryPreview();
  model.cancelPending();
  assert.ok(q.calls[0].signal.aborted && p.calls[0].signal.aborted);
  assert.equal(cancelled, 1);
  q.calls[0].resolve(page(q.calls[0].input, { has_more_notes: true, next_note_start_frame: 100 }));
  p.calls[0].resolve(preview(p.calls[0].input));
  assert.deepEqual(await Promise.all([query, audio]), [undefined, undefined]);
  assert.equal(q.calls.length, 1);
  const last = model.queryWindow(0, 800);
  model.close();
  model.close();
  assert.equal(cancelled, 2);
  assert.equal(closed, 1);
  q.calls[1].reject(Error("render_cancelled"));
  assert.equal(await last, undefined);
  assert.equal(await model.analyze(), undefined);
});

test("missing native metadata binds only through analysis; wrong digest, stale edits and stuck cursors never cache", async () => {
  const p = props();
  const replies = [{ source_sha256: "other" }, { vocal_edit: spec },
    { has_more_notes: true, next_note_start_frame: 0 }, { notes: [note] }];
  const editor = createVocalEditorController({ ...p, region: { region_id: "region", source: "recording" },
    onQueryWindow: async input => page(input, replies.shift()) });
  await editor.analyze();
  assert.equal(editor.state.context.sourceSha256, digest);
  assert.equal(editor.state.context.sampleRate, sampleRate);
  assert.equal(editor.state.context.totalFrames, total);
  assert.equal(await editor.queryWindow(0, 2000), undefined);
  assert.equal(await editor.queryWindow(0, 2000), undefined);
  await assert.rejects(editor.queryWindow(0, 2000), /invalid_vocal_query/);
  assert.deepEqual((await editor.queryWindow(0, 2000)).notes, [note]);
});

test("A/B uses identical native frames even with a warped overlay and independent playhead", async () => {
  const requests = [];
  const editor = createVocalEditorController(props({ playhead: { move: () => assert.fail("unexpected seek") },
    onDryPreview: async input => { requests.push(input); return preview(input); } }));
  await editor.analyze();
  editor.dispatch({ type: "seek", frame: 1789 });
  editor.dispatch({ type: "beginDrag", hit: { note, part: "left" } });
  editor.dispatch({ ...move(0), dx: 25 });
  await editor.dryPreview();
  assert.equal(editor.dispatch({ type: "toggleAB" }).abBypass, true);
  await editor.dryPreview();
  assert.equal(editor.dispatch({ type: "toggleAB" }).abBypass, false);
  await editor.dryPreview();
  assert.equal(editor.state.auditionFrame, 1789);
  assert.ok(requests[0].vocal_edit.warp_anchors);
  assert.deepEqual(requests[1], { ...target, start_frame: 1789, end_frame: 1789 + sampleRate, bypass_edit: true });
  assert.deepEqual(requests[2], requests[0]);
  await editor.dryPreview(0, total);
  assert.equal(requests[3].end_frame, sampleRate * 8);
});
