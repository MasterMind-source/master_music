const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { rm, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { buildSync } = require("esbuild");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const {
  buildMergePatch, buildNotePatch, buildResetPatch, buildSplitPatch,
  createVocalEditorController, hitTestNote, mapWarpFrame, noteBounds, vocalEditFingerprint,
} = require("../src/vocal-editor-model.ts");

const resources = path.resolve(__dirname, "../build/runtime");
const sampleRate = 48000;
const totalFrames = 24000;
const layout = {
  startFrame: 0, pixelsPerFrame: 0.05, highMidi: 84, rowHeight: 16, scrollLeft: 0, scrollTop: 0,
};

function vocalWave() {
  const wav = Buffer.alloc(44 + 2 * totalFrames);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(2 * sampleRate, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(2 * totalFrames, 40);
  for (let frame = 0; frame < totalFrames; frame++) {
    const phase = 2 * Math.PI * 220 * frame / sampleRate;
    wav.writeInt16LE(Math.round(10000 * Math.sin(phase) + 2500 * Math.sin(2 * phase)), 44 + 2 * frame);
  }
  return wav;
}

async function fixture(t) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const root = await tempDirectory("vocal-editor-");
  const source = path.join(root, "voice.wav");
  const wav = vocalWave();
  const open = () => openTask(root, resources, process.execPath);
  let task, editor;
  t.after(async () => {
    try {
      editor?.close();
      await task?.close();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  await writeFile(source, wav);
  task = await open();
  const { track_id: trackId, region_id: regionId } =
    await task.importSample(null, source, 0, (await task.summary()).revision);
  const region = summary => summary.tracks.find(track => track.track_id === trackId)
    .audio_regions.find(item => item.region_id === regionId);
  const commits = [], previews = [];
  const summary = await task.summary();
  const props = {
    taskId: path.basename(root), trackId, region: region(summary),
    revision: summary.revision, timeline: summary.timeline,
    onAnalyze: (input, _context, signal) => task.vocalAnalyze(input, signal),
    onQueryWindow: (input, _context, signal) => task.vocalQuery(input, signal),
    onDryPreview(input) {
      previews.push(input);
      return task.vocalDryPreview(input);
    },
    onCommitPatch(input, context) {
      const { revision, trackId } = context;
      commits.push({ input, revision });
      return task.edit(trackId, "vocal_patch", input, revision);
    },
    onCancelAnalysis() {},
    onClose() {},
  };
  editor = createVocalEditorController(props);
  const analysis = await editor.analyze();
  assert.equal(analysis.total_frames, totalFrames);
  assert.equal(analysis.sample_rate, sampleRate);
  return {
    task, wav, editor, props, region, regionId, commits, previews,
    async reopen() {
      editor.close();
      await task.saveProject();
      await task.close();
      task = undefined;
      task = await open();
      return task;
    },
  };
}

const noteRange = ({ start_frame, end_frame }) => ({ start_frame, end_frame });
const midpoint = note => Math.floor((note.start_frame + note.end_frame) / 2);
const noteWindow = editor => editor.queryWindow(0, totalFrames);

async function onlyNote(editor) {
  const { notes } = await noteWindow(editor);
  assert.equal(notes.length, 1, "the sustained vocal fixture should have one note");
  return notes[0];
}

function beginDrag(editor, note, part) {
  const { left, right, y } = noteBounds(note, layout, editor.state.edit);
  const x = part === "right" ? right - 1 : (left + right) / 2;
  const hit = hitTestNote([note], x, y, layout, editor.state.edit);
  assert.equal(hit?.part, part);
  editor.dispatch({ type: "beginDrag", hit });
}

function previewWave(result, start_frame, end_frame) {
  assert.deepEqual([result.start_frame, result.end_frame], [start_frame, end_frame]);
  assert.equal(result.sample_rate, sampleRate);
  assert.equal(result.channels, 1);
  assert.equal(result.frames, end_frame - start_frame);
  const wav = Buffer.from(result.wav_base64, "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt16LE(20), 3);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.length, 44 + 4 * result.frames);
  return wav;
}

test("pitch drag auditions a transient TD-PSOLA edit, commits once, and plays same-frame A/B", async t => {
  const { task, editor, region, regionId, commits, previews, wav } = await fixture(t);
  const note = await onlyNote(editor);
  const before = await task.summary();
  const start = 2400, end = 4800;
  editor.dispatch({ type: "seek", frame: start });
  beginDrag(editor, note, "body");
  editor.dispatch({ type: "moveDrag", dx: 0, dy: -layout.rowHeight, layout });
  editor.dispatch({ type: "moveDrag", dx: 0, dy: -4 * layout.rowHeight, layout });

  const override = { ...noteRange(note), pitch_shift_cents: 400 };
  const transient = previewWave(await editor.dryPreview(undefined, end), start, end);
  assert.deepEqual(previews[0].vocal_edit?.note_overrides, [override]);
  assert.equal(editor.state.edit, null);
  assert.equal(commits.length, 0);
  assert.deepEqual(await task.summary(), before);

  const release = editor.endDrag();
  assert.equal(await editor.endDrag(), undefined);
  const committed = await release;
  assert.deepEqual(commits, [{
    input: { region_id: regionId, patch: { op: "set", note_overrides: [override] } },
    revision: before.revision,
  }]);
  const after = await task.summary();
  assert.equal(after.revision, before.revision + 1);
  const [persisted] = region(after).vocal_edit.note_overrides;
  assert.equal(region(after).vocal_edit.note_overrides.length, 1);
  assert.deepEqual({ ...noteRange(persisted), pitch_shift_cents: persisted.pitch_shift_cents }, override);
  assert.deepEqual(editor.state.edit, region(after).vocal_edit);
  assert.equal(committed.revision, after.revision);
  assert.equal(editor.state.drag, undefined);

  assert.equal(editor.state.abBypass, false);
  const retuned = previewWave(await editor.dryPreview(undefined, end), start, end);
  assert.equal(editor.dispatch({ type: "toggleAB" }).abBypass, true);
  const original = previewWave(await editor.dryPreview(undefined, end), start, end);
  // The controller omits bypass_edit for the backend's default retuned path.
  assert.deepEqual(previews.slice(1).map(({ start_frame, end_frame, bypass_edit }) =>
    [start_frame, end_frame, bypass_edit ?? false]), [[start, end, false], [start, end, true]]);
  assert.equal(editor.state.auditionFrame, start);
  assert.ok(!transient.equals(original), "the transient pitch edit should change the audio");
  assert.ok(!retuned.equals(original), "retuned and original previews should differ");
  for (let frame = start; frame < end; frame++) {
    assert.equal(original.readFloatLE(44 + 4 * (frame - start)), wav.readInt16LE(44 + 2 * frame) / 32768);
  }
  assert.deepEqual(await task.summary(), after);
});

test("dragging a note edge pins its opposite edge and persists monotonic warp anchors on reopen", async t => {
  const { task, editor, region, regionId, commits, reopen } = await fixture(t);
  const initial = await onlyNote(editor);
  // Split the sustained note so the dragged edge is interior to the source.
  const edge = midpoint(initial);
  assert.ok(await editor.commitPatch(buildSplitPatch(regionId, initial, edge)));
  const { notes: [note] } = await noteWindow(editor);
  assert.equal(note.end_frame, edge);
  beginDrag(editor, note, "right");
  const deltaFrames = 600;
  editor.dispatch({ type: "moveDrag", dx: deltaFrames * layout.pixelsPerFrame, dy: 0, layout });
  assert.ok(await editor.endDrag());
  assert.deepEqual(commits.map(({ input }) => input.patch.op), ["split", "warp"]);

  const edit = region(await task.summary()).vocal_edit;
  const { warp_anchors: anchors } = edit;
  assert.deepEqual(anchors[0], { src_frame: 0, dst_frame: 0 });
  assert.deepEqual(anchors.at(-1), { src_frame: totalFrames, dst_frame: totalFrames });
  assert.ok(anchors.some(({ src_frame, dst_frame }) => src_frame === edge && dst_frame === edge + deltaFrames));
  for (let i = 1; i < anchors.length; i++) {
    assert.ok(anchors[i].src_frame > anchors[i - 1].src_frame, "source frames must strictly increase");
    assert.ok(anchors[i].dst_frame > anchors[i - 1].dst_frame, "destination frames must strictly increase");
  }
  assert.equal(mapWarpFrame(note.start_frame, anchors), note.start_frame);
  const reopened = await reopen();
  assert.deepEqual(region(await reopened.summary()).vocal_edit, edit);
});

test("split and merge change note bubbles, and note reset preserves neighboring parameters", async t => {
  const { task, editor, region, regionId } = await fixture(t);
  const initial = await onlyNote(editor);
  const firstSplit = midpoint(initial);
  assert.ok(await editor.commitPatch(buildSplitPatch(regionId, initial, firstSplit)));
  const { notes: [, latter] } = await noteWindow(editor);
  const secondSplit = midpoint(latter);
  assert.ok(await editor.commitPatch(buildSplitPatch(regionId, latter, secondSplit)));
  const { notes } = await noteWindow(editor);
  assert.deepEqual(notes.map(noteRange), [
    { start_frame: initial.start_frame, end_frame: firstSplit },
    { start_frame: firstSplit, end_frame: secondSplit },
    { start_frame: secondSplit, end_frame: initial.end_frame },
  ]);

  const [left, middle, right] = notes;
  const params = { drift_scale: 0.5, vibrato_scale: 0.75, gain_db: -3 };
  assert.ok(await editor.commitPatch(buildNotePatch(regionId, left, params, editor.state.edit)));
  assert.ok(await editor.commitPatch(buildNotePatch(regionId, right, { gain_db: 2 }, editor.state.edit)));
  const overrides = region(await task.summary()).vocal_edit.note_overrides;
  assert.deepEqual(overrides.map(({ start_frame, end_frame, drift_scale, vibrato_scale, gain_db }) =>
    ({ start_frame, end_frame, drift_scale, vibrato_scale, gain_db })), [
    { ...noteRange(left), ...params }, { ...noteRange(right), drift_scale: 1, vibrato_scale: 1, gain_db: 2 },
  ]);

  assert.ok(await editor.commitPatch(buildMergePatch(regionId, [left, middle])));
  const { notes: merged } = await noteWindow(editor);
  assert.deepEqual(merged.map(noteRange), [
    { start_frame: left.start_frame, end_frame: middle.end_frame }, noteRange(right),
  ]);
  assert.deepEqual(editor.state.edit.split_frames, [secondSplit]);
  assert.deepEqual(editor.state.edit.note_overrides, overrides);

  assert.ok(await editor.commitPatch(buildResetPatch(regionId, merged[0], editor.state.edit)));
  const reset = region(await task.summary()).vocal_edit;
  assert.deepEqual(reset.note_overrides, [overrides[1]]);
  assert.deepEqual(reset.split_frames, [secondSplit]);
  assert.deepEqual((await noteWindow(editor)).notes.map(noteRange), merged.map(noteRange));

  assert.ok(await editor.commitPatch(buildResetPatch(regionId)));
  assert.equal(region(await task.summary()).vocal_edit ?? null, null);
  assert.equal(editor.state.edit, null);
  assert.deepEqual(noteRange(await onlyNote(editor)), noteRange(initial));
});

function holdFirstReply(read) {
  const { promise, resolve: release } = Promise.withResolvers();
  let first;
  return {
    release,
    get first() { return first; },
    async request(input, context, signal) {
      const reply = read(input, context, signal);
      if (first) return reply;
      first = { reply, context, signal };
      const result = await reply;
      // Model a bridge that delivers an already-computed reply after abort.
      await promise;
      return result;
    },
  };
}

test("gestureSeq and revision sync discard late real preview and query replies", async t => {
  const { task, editor, props, region, regionId } = await fixture(t);
  const query = holdFirstReply(props.onQueryWindow);
  const preview = holdFirstReply(props.onDryPreview);
  t.after(() => { query.release(); preview.release(); });
  const heldProps = { ...props, onQueryWindow: query.request, onDryPreview: preview.request };
  editor.sync(heldProps);

  const oldPreview = editor.dryPreview(2400, 4800);
  const oldAudio = await preview.first.reply;
  editor.dispatch({ type: "seek", frame: 4917 });
  const newerGesture = structuredClone(editor.state);
  assert.ok(newerGesture.context.gestureSeq > preview.first.context.gestureSeq);
  assert.ok(preview.first.signal.aborted);
  const liveAudio = await editor.dryPreview(undefined, 7317);
  assert.equal(liveAudio.start_frame, 4917);
  assert.notEqual(liveAudio.content_sha256, oldAudio.content_sha256);
  preview.release();
  assert.equal(await oldPreview, undefined);
  assert.deepEqual(editor.state, newerGesture);

  const oldQuery = noteWindow(editor);
  const { notes: [note] } = await query.first.reply;
  const split = midpoint(note);
  const input = buildSplitPatch(regionId, note, split);
  await task.edit(props.trackId, "vocal_patch", input, query.first.context.revision);
  const summary = await task.summary();
  editor.sync({ ...heldProps, revision: summary.revision, region: region(summary) });
  const newerRevision = structuredClone(editor.state);
  assert.ok(newerRevision.context.gestureSeq > query.first.context.gestureSeq);
  assert.ok(newerRevision.context.revision > query.first.context.revision);
  assert.ok(query.first.signal.aborted);
  const liveNotes = [
    { start_frame: note.start_frame, end_frame: split },
    { start_frame: split, end_frame: note.end_frame },
  ];
  assert.deepEqual((await noteWindow(editor)).notes.map(noteRange), liveNotes);
  query.release();
  assert.equal(await oldQuery, undefined);
  assert.deepEqual(editor.state, newerRevision);
  assert.deepEqual((await noteWindow(editor)).notes.map(noteRange), liveNotes);
});

test("backend undo and redo sync the editor revision, edit and fingerprint", async t => {
  const { task, editor, props, region, regionId } = await fixture(t);
  const note = await onlyNote(editor);
  const original = vocalEditFingerprint(editor.state.edit);
  const receipt = await editor.commitPatch(buildNotePatch(regionId, note, { gain_db: -3 }, editor.state.edit));
  const edited = region(await task.summary()).vocal_edit;
  const fingerprint = vocalEditFingerprint(editor.state.edit);
  assert.notEqual(fingerprint, original);
  assert.equal(fingerprint, vocalEditFingerprint(edited));

  const undo = await task.edit(props.trackId, "undo", [], receipt.revision);
  const undone = await task.summary();
  assert.equal(region(undone).vocal_edit ?? null, null);
  editor.sync({ ...props, revision: undone.revision, region: region(undone) });
  assert.equal(editor.state.context.revision, undo.revision);
  assert.equal(editor.state.edit, null);
  assert.equal(vocalEditFingerprint(editor.state.edit), original);

  const redo = await task.edit(props.trackId, "redo", [], undo.revision);
  const redone = await task.summary();
  assert.deepEqual(region(redone).vocal_edit, edited);
  editor.sync({ ...props, revision: redone.revision, region: region(redone) });
  assert.equal(editor.state.context.revision, redo.revision);
  assert.deepEqual(editor.state.edit, edited);
  assert.equal(vocalEditFingerprint(editor.state.edit), fingerprint);
});

// Drive the component's pointer handlers with a loaded note and a movable canvas.
// The window fixture positions each event relative to the latest canvas bounds.
const { outputFiles: [editorBundle] } = buildSync({
  entryPoints: [path.join(__dirname, "../src/vocal-editor.tsx")],
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react"],
});

function pointerFixture(part) {
  const note = { start_frame: 4800, end_frame: 19200, center_midi: 72 };
  const view = { ...layout, rowHeight: 15, pixelsPerFrame: 130 / sampleRate };
  const box = noteBounds(note, view);
  const rect = { left: 80, top: 100 };
  const canvas = { getBoundingClientRect: () => rect, style: {}, focus() {}, setPointerCapture() {} };
  const x = part === "left" ? box.left + 1 : part === "right" ? box.right - 1 : (box.left + box.right) / 2;
  const startClientX = rect.left + 44 + x, startClientY = rect.top + 36 + box.y;
  const previews = [], commits = [];
  const react = {
    useState(initial) {
      let value = typeof initial === "function" ? initial() : initial;
      if (value === 0) value = 240; // Nonzero analysis hop.
      if (value?.pitch_frames) value = { notes: [note], pitch_frames: [] };
      if (value?.dpr) value = { width: 800, height: 400, dpr: 1 };
      return [value, () => {}];
    },
    useRef: current => ({ current }), useMemo: compute => compute(),
    useSyncExternalStore() {}, useEffect() {}, useLayoutEffect() {},
  };
  class AudioContext { async resume() {} }
  const ui = {};
  new Function("module", "require", "document", "getComputedStyle", "AudioContext", "cancelAnimationFrame",
    editorBundle.text)(ui, name => name === "react" ? react : require(name), {},
    () => ({ getPropertyValue: () => "" }), AudioContext, () => {});
  const tree = ui.exports.VocalEditor({
    taskId: "task", trackId: "track", revision: 1,
    timeline: { sample_rate: sampleRate, bpm: 120, numerator: 4, denominator: 4 },
    region: { region_id: "region", source_sample_rate: sampleRate, source_frames: totalFrames,
      position_samples: 0, offset_samples: 0, length_samples: totalFrames },
    onDryPreview(input, _context, signal) {
      previews.push(input);
      return new Promise(resolve => signal.addEventListener("abort", () => resolve(input)));
    },
    async onCommitPatch({ patch }) {
      commits.push(patch);
      return { track_id: "track", region_id: "region", revision: 2, vocal_edit: null };
    },
  });
  function findCanvas(node) {
    if (typeof node?.type === "function") return findCanvas(node.type(node.props));
    if (node?.props?.["data-testid"] === "vocal-editor-canvas") return node.props;
    for (const child of [node?.props?.children].flat()) {
      if (!child?.props) continue;
      const result = findCanvas(child);
      if (result) return result;
    }
  }
  const handlers = findCanvas(tree);
  function pointer(type, dx = 0, dy = 0) {
    handlers[type]({ currentTarget: canvas, pointerId: 1, button: 0,
      clientX: startClientX + dx, clientY: startClientY + dy });
  }
  pointer("onPointerDown");
  rect.top += 36;
  if (part !== "body") rect.left += 10;
  return { pointer, commits, previews, note, view };
}

test("a 36px canvas shift leaves a stationary click unchanged and a one-row drag at +100 cents", async () => {
  const click = pointerFixture("body");
  click.pointer("onPointerMove");
  click.pointer("onPointerUp");
  assert.deepEqual(click.commits, []);

  const { pointer, commits, previews, view } = pointerFixture("body");
  pointer("onPointerMove", 0, -view.rowHeight);
  await delay(0);
  assert.equal(previews[0]?.vocal_edit?.note_overrides[0].pitch_shift_cents, 100);
  pointer("onPointerUp", 0, -view.rowHeight);
  assert.deepEqual(commits.map(patch => patch.note_overrides[0].pitch_shift_cents), [100]);
});

test("both Timing Warp edges audition transient anchors before a single release patch", async () => {
  for (const part of ["left", "right"]) {
    const { pointer, commits, previews, note, view } = pointerFixture(part);
    const edge = part === "left" ? note.start_frame : note.end_frame;
    pointer("onPointerMove", 6);
    await delay(0);
    assert.deepEqual(commits, []);
    const anchors = previews[0]?.vocal_edit?.warp_anchors;
    assert.ok(anchors, `${part} edge should audition the transient warp before release`);
    assert.equal(mapWarpFrame(edge, anchors), edge + Math.round(6 / view.pixelsPerFrame));
    pointer("onPointerUp", 6);
    assert.deepEqual(commits, [{ op: "warp", warp_anchors: anchors }]);
  }
});

async function runWindowFixture(scenario, entry = path.join(__dirname, "fixtures/window.cjs")) {
  const electron = require("electron");
  const profile = await tempDirectory("vocal-editor-window-");
  const virtual = process.platform === "linux" && !process.env.DISPLAY;
  try {
    return await promisify(execFile)(virtual ? "xvfb-run" : electron, [
      ...(virtual ? ["-a", "-s", "-screen 0 1600x1000x24", electron] : []),
      ...(process.platform === "linux" ? ["--ozone-platform=x11"] : []),
      entry,
    ], {
      timeout: 300000,
      env: { ...process.env, DESKTOP_TEST_SCENARIO: scenario, DESKTOP_TEST_PROFILE: profile,
        MASTER_MUSIC_SKILLS_DIR: path.join(profile, "skills") },
    });
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

test("Electron window opens, edits, auditions and closes the vocal editor", {
  skip: process.env.MUSIC_SKIP_ELECTRON === undefined ? false : "MUSIC_SKIP_ELECTRON is set",
}, async () => {
  // execFile rejects a nonzero exit. The fixture prints this result only after its assertions pass.
  const { stdout } = await runWindowFixture("vocal-editor");
  assert.match(stdout, /^\s*\{.*"scenario"\s*:\s*"vocal-editor".*\}\s*$/m);
});

test("Electron window shows the candidate reason and the live backing playback hint", {
  skip: process.env.MUSIC_SKIP_ELECTRON === undefined ? false : "MUSIC_SKIP_ELECTRON is set",
}, async t => {
  const directory = await tempDirectory("vocal-editor-copy-");
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  buildSync({
    stdin: {
      resolveDir: path.join(__dirname, "../src"),
      contents: `
        import { createRoot } from "react-dom/client";
        import { flushSync } from "react-dom";
        import { VocalEditor } from "./vocal-editor";
        const props = {
          taskId: "task", trackId: "vocal", revision: 1,
          timeline: { sample_rate: 48000, bpm: 120, numerator: 4, denominator: 4 },
          region: { region_id: "clip", source_sample_rate: 48000, source_frames: 48000,
            position_samples: 0, offset_samples: 0, length_samples: 48000 },
          onAnalyze: () => new Promise(() => {}), onAuditionInArranger() {},
        };
        flushSync(() => createRoot(document.getElementById("root")).render(<>
          <div id="candidate"><VocalEditor {...props} candidateKey="pending" /></div>
          <div id="live"><VocalEditor {...props} /></div>
        </>));`,
      loader: "tsx",
    },
    bundle: true, jsx: "automatic", outfile: path.join(directory, "renderer.js"),
  });
  const entry = path.join(directory, "main.cjs");
  await Promise.all([
    writeFile(path.join(directory, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="renderer.js"></script>'),
    writeFile(entry, `
      const assert = require("node:assert/strict");
      const { app, BrowserWindow } = require("electron");
      app.disableHardwareAcceleration();
      app.setPath("userData", process.env.DESKTOP_TEST_PROFILE);
      app.whenReady().then(async () => {
        const window = new BrowserWindow({ show: false });
        await window.loadFile(require("node:path").join(__dirname, "index.html"));
        const [reason, candidateBacking, liveReason, liveBacking] = await window.webContents.executeJavaScript(\`
          ["#candidate [data-testid=vocal-editor-read-only]", "#candidate [data-testid=vocal-editor-audition-in-arranger]",
            "#live [data-testid=vocal-editor-read-only]", "#live [data-testid=vocal-editor-audition-in-arranger]"]
            .map(selector => document.querySelector(selector)?.innerText.trim() ?? null)
        \`);
        assert.match(reason, /候选只读.*采纳或放弃/);
        assert.equal(candidateBacking, null);
        assert.equal(liveReason, null);
        assert.match(liveBacking, /返回后按空格播放/);
      }).then(() => app.exit(0), error => { console.error(error); app.exit(1); });`),
  ]);
  await runWindowFixture("vocal-editor-copy", entry);
});

test("Electron comparison card switches same-window A/B between solo and backing context", {
  skip: process.env.MUSIC_SKIP_ELECTRON === undefined ? false : "MUSIC_SKIP_ELECTRON is set",
}, async () => {
  await runWindowFixture("vocal-comparison");
});
