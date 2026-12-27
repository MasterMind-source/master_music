const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { execFileSync } = childProcess;
const { mkdir, mkdtemp, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");

const substituteEncoder = require("./fixtures/encoder.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const resources = path.resolve(__dirname, "../build/runtime");
async function temp(t, prefix, close) {
  const scratch = path.resolve(__dirname, "../../.tmp");
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(path.join(scratch, prefix));
  t.after(async () => {
    try {
      await close();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    }
  });
  return root;
}

async function setup(t) {
  let task;
  const root = await temp(t, "backend-exports-", () => task?.close());
  const { openTask } = await import("../build/runtime/session.mjs");
  task = await openTask(root, resources, process.execPath);
  return { root, task };
}
async function content(root, result, name) {
  return readFile(path.join(root, result.folder, name));
}
async function assertClean(root) {
  const ref = await readFile(path.join(root, "desktop-project-ref"), "utf8");
  assert.deepEqual(await readdir(path.join(root, ref, ".tmp")), []);
  assert.deepEqual(await readdir(path.join(root, ".tmp", "export-cancel")), []);
}

test("desktop exports ordered subsets and keeps concurrent jobs, project and audition cache separate", async t => {
  const { root, task } = await setup(t);
  const { addedTrack: lead } = await task.add("Lead", "gm.piano");
  const { addedTrack: bass } = await task.add("Bass", "gm.acoustic_bass");
  const audio = (await task.addAudio("Audio")).tracks.at(-1).track_id;
  await task.appendNote(lead, 60, 0, 1, 72, (await task.summary()).revision);
  await task.appendNote(bass, 36, 0, 1, 80, (await task.summary()).revision);
  await task.mix(bass, "solo", true, (await task.summary()).revision);
  const before = await task.summary();
  const preview = await task.render(0, 1);
  const [silent, audible, stems, daw, midi] = await Promise.all([
    task.exportFiles("wav", root, 0, 1, [lead]),
    task.exportFiles("wav", root, 0, 1, [bass]),
    task.exportFiles("stems", root, 0, 1, [bass, lead]),
    task.exportFiles("daw", root, 0, 1, [lead]),
    task.exportFiles("midi", root, 1, 2, [lead]),
  ]);
  assert.equal(new Set([silent, audible, stems, daw, midi].map(r => r.folder)).size, 5);
  assert.deepEqual(silent.mix, { effectiveTrackCount: 0, nonSilent: false });
  assert.deepEqual(audible.mix, { effectiveTrackCount: 1, nonSilent: true });
  const quiet = await content(root, silent, "混音.wav");
  assert.equal(quiet.readUInt32LE(40), 96000 * 8);
  assert.ok(quiet.subarray(44).every(byte => byte === 0));
  assert.deepEqual(await content(root, audible, "混音.wav"), Buffer.from(preview));
  assert.deepEqual((await readdir(path.join(root, stems.folder))).sort(), ["01 Lead.wav", "02 Bass.wav", "manifest.json"]);
  assert.ok((await content(root, stems, "01 Lead.wav")).subarray(44).some(byte => byte !== 0));
  const manifest = JSON.parse(await content(root, daw, "交接清单.json"));
  assert.match(manifest.note, /非线性 Master/);
  assert.deepEqual(manifest, {
    note: manifest.note, returns: [],
    schema_version: 1, midi: "工程.mid", sample_rate: 48000, origin_samples: 0,
    source_range: { start_bar: 0, end_bar: 1, start_samples: 0, end_samples: 96000, revision: before.revision },
    stems: [{ filename: "01 Lead.wav", track_id: lead, track_name: "Lead", start_samples: 0, frames: 96000, tail_samples: 0, padding_samples: 0 }],
  });
  const selectedMidi = await content(root, midi, "工程.mid");
  assert.equal(selectedMidi.readUInt16BE(10), 2);
  assert.ok(selectedMidi.includes(Buffer.from([0x90, 60, 72])));
  assert.ok(!selectedMidi.includes(Buffer.from([0x90, 36, 80])));
  await assert.rejects(task.exportFiles("midi", root, 0, 1, [audio]), /export_no_midi_tracks/);
  await assert.rejects(task.exportFiles("wav", root, 0, 1, [lead, lead]), /invalid_track_ids/);
  assert.deepEqual(await task.summary(), before);
  assert.equal(await task.render(0, 1), preview);
  await assertClean(root);
});

test("VocalDelivery names every engine true-peak rejection form through IPC", async t => {
  const Module = require("node:module");
  const { EventEmitter } = require("node:events");
  const { pathToFileURL } = require("node:url");
  const { randomUUID } = require("node:crypto");
  const root = await tempDirectory("vocal-delivery-ipc-");
  let shutdown;
  t.after(async () => {
    try { await shutdown?.(); }
    finally { await tempDirectory.remove(root); }
  });
  const out = path.join(root, "delivery");
  await mkdir(out);
  const ui = path.join(resources, "index.html");
  const sender = Object.assign(new EventEmitter(), { mainFrame: { url: pathToFileURL(ui).href }, send() {} });
  const handlers = new Map();
  const electron = {
    app: { getPath: () => root }, protocol: { handle() {} },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [out] }) },
  };
  const load = Module._load;
  try {
    Module._load = function (name, ...args) {
      return name === "electron" ? electron : load.call(this, name, ...args);
    };
    const { installProjects } = require("../dist/project-ipc.js");
    shutdown = installProjects(() => ({ webContents: sender, isDestroyed: () => false }), ui);
  } finally {
    Module._load = load;
  }
  const id = randomUUID();
  const call = (op, ...args) => handlers.get("desktop-project")({ sender, senderFrame: sender.mainFrame }, id, op, ...args);
  const added = await call("addAudio", "Vox");
  const vocalId = added.tracks.at(-1).track_id;
  const wav = path.join(root, "silence.wav");
  const { monoWaveHeader } = require("../dist/native-audio.js");
  await writeFile(wav, Buffer.concat([monoWaveHeader(48000, 480), Buffer.alloc(480 * 2)]));
  const imported = await call("importSample", vocalId, 0, added.revision, [wav]);
  await call("mixerEdit", { target: "master", id: "master",
    effect: { effect_id: "delay", parameters: { time_ms: 125, blend: 0.5, feedback: 0 } } }, imported.revision);

  for (const form of ["master", "instrumental", "vocal_dry", "vocal_wet"]) {
    await assert.rejects(call("exportVocalBundle", { deliverables: [form], vocalTrackIds: [vocalId], tailSeconds: 0 }), error => {
      assert.match(error.message, /^MM-MIX-TRUE-PEAK/);
      assert.ok(error.message.includes(`未通过检查的交付文件为 ${form}.wav。`), error.message);
      assert.match(error.message, /未能完整检查歌曲的自然尾音.*本次导出未发布文件/);
      return true;
    });
  }
  assert.deepEqual(await readdir(out), []);
});

test("VocalDelivery selects audio only, marks changed manifests and composes native dialog slots", async () => {
  const { buildSync } = require("esbuild");
  const { renderToStaticMarkup } = require("react-dom/server");
  const src = path.resolve(__dirname, "../src");
  const { outputFiles: [bundle] } = buildSync({
    stdin: { contents: 'export { VocalDelivery } from "./arranger"; export { ExportModal } from "./export-modal";', resolveDir: src },
    write: false, bundle: true, platform: "node", format: "cjs", jsx: "automatic", packages: "external",
  });
  // Stub hook state and refs so the renderer interactions can run without a desktop display.
  let hooks, index, effects;
  const document = { body: {}, activeElement: null };
  const react = {
    ...require("react"),
    useState(initial) {
      const slot = hooks[index++] ??= { value: initial };
      return [slot.value, next => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
    },
    useRef(initial) { return hooks[index++] ??= { current: initial }; },
    useEffect(effect, deps) { react.useLayoutEffect(effect, deps); },
    useLayoutEffect(effect, deps) {
      const slot = hooks[index++] ??= {};
      if (!slot.deps || deps.some((dep, i) => !Object.is(dep, slot.deps[i]))) {
        slot.deps = deps;
        effects.push(() => { slot.cleanup?.(); slot.cleanup = effect(); });
      }
    },
  };
  const ui = {};
  new Function("module", "require", "document", bundle.text)(ui, name => {
    if (name === "react") return react;
    if (name === "react-dom") return { ...require(name), createPortal: (child, target) => {
      assert.equal(target, document.body);
      return child;
    } };
    return require(name);
  }, document);
  function mount(component) {
    const slots = [];
    return {
      render(props) {
        hooks = slots;
        index = 0;
        effects = [];
        return component(props);
      },
      layout() { for (const effect of effects) effect(); },
      unmount() { for (const slot of slots) slot.cleanup?.(); },
    };
  }
  function find(node, predicate) {
    if (!node?.props) return undefined;
    if (predicate(node)) return node;
    return [node.props.children].flat(Infinity).map(child => find(child, predicate)).find(Boolean);
  }
  const byId = (tree, id) => find(tree, node => node.props["data-testid"] === `vocal-export-${id}`);
  const instrument = { kind: "midi", track_id: "midi-vox", name: "Vox", role: "vocal" };
  const keys = { kind: "instrument", track_id: "midi-lead", name: "主唱" };
  const backing = { kind: "audio", track_id: "backing", name: "Backing" };
  const voice = { kind: "audio", track_id: "voice", name: "Take 1", role_hint: "lead_vocal" };
  const requests = [];
  const result = { outDir: "/delivery", manifestPath: "/delivery/manifest.json", files: [], nonlinearSumCaveat: "自然混音" };
  let nextResult = result;
  const delivery = mount(ui.exports.VocalDelivery);
  const props = { open: true, revision: 4, tracks: [instrument, keys, backing, voice], children: slots => slots,
    submit: async request => { requests.push(request); return nextResult; }, cancel: async () => {} };
  function render() {
    const view = delivery.render(props);
    delivery.layout();
    return view;
  }
  const panel = () => render().alternateActions;
  const mark = () => /data-historical="(true|false)"/.exec(renderToStaticMarkup(panel()))?.[1];
  const change = (id, target) => byId(panel(), id).props.onChange({ target });
  render().headerActions.props.onClick();
  assert.match(renderToStaticMarkup(panel()), /匹配 1 条人声音频轨。已自动选择 1 条音频轨/);
  assert.doesNotMatch(renderToStaticMarkup(panel()), /midi-vox|midi-lead|已回退/);
  props.tracks = [instrument, keys, backing, { ...voice, role_hint: undefined }];
  assert.match(renderToStaticMarkup(panel()), /匹配 0 条人声音频轨。已回退到全部 2 条音频轨/);
  props.tracks = [instrument, keys];
  assert.match(renderToStaticMarkup(panel()), /匹配 0 条人声音频轨。当前工程没有音频轨/);
  props.tracks = [instrument, keys, backing, voice];

  byId(panel(), "submit").props.onClick();
  await Promise.resolve();
  assert.deepEqual(requests[0].vocalTrackIds, ["voice"]);
  assert.equal(mark(), "false");
  change("deliverable-vocal_wet", { checked: true });
  assert.equal(mark(), "true");
  change("deliverable-vocal_wet", { checked: false });
  change("trim", { value: "-2.5" });
  assert.equal(mark(), "true");
  change("trim", { value: "" });
  change("tail", { value: "12" });
  assert.equal(mark(), "true");
  change("tail", { value: "" });
  const backingInput = find(panel(), node => node.props["data-track-id"] === "backing");
  backingInput.props.onChange({ target: { checked: true } });
  assert.equal(mark(), "true");
  assert.match(renderToStaticMarkup(panel()), /已手动选择 2 条音频轨.*历史交付清单/);
  find(panel(), node => node.props["data-track-id"] === "backing").props.onChange({ target: { checked: false } });
  assert.equal(mark(), "false");

  props.open = false;
  render();
  props.open = true;
  props.revision++;
  assert.equal(render().alternateActions, undefined);
  render().headerActions.props.onClick();
  assert.equal(mark(), "true");
  nextResult = null;
  byId(panel(), "submit").props.onClick();
  await Promise.resolve();
  assert.equal(mark(), "true");
  assert.match(renderToStaticMarkup(panel()), /导出已取消/);
  nextResult = { ...result, manifestPath: "/new-delivery/manifest.json" };
  change("trim", { value: "-2.5" });
  change("tail", { value: "12" });
  byId(panel(), "submit").props.onClick();
  await Promise.resolve();
  assert.deepEqual(requests.at(-1), { deliverables: ["master"], vocalTrackIds: ["voice"], masterTrimDb: -2.5, tailSeconds: 12 });
  assert.equal(mark(), "false");
  assert.match(renderToStaticMarkup(panel()), /\/new-delivery\/manifest\.json/);

  const vocalSource = (await readFile(path.join(src, "arranger.tsx"), "utf8")).split("function VocalDeliveryManifest")[1].split("export function Arranger")[0];
  const modalSource = await readFile(path.join(src, "export-modal.tsx"), "utf8");
  assert.doesNotMatch(vocalSource, /\b(?:document|createPortal)\b|\.(?:closest|parentElement|querySelector)\b/);
  assert.doesNotMatch(modalSource, /\.(?:getElementById|querySelector(?:All)?|closest|parentElement)\b/);
  const modal = mount(ui.exports.ExportModal);
  let closed = 0, prevented = 0, shown = 0, nativeClosed = 0;
  const modalProps = { tracks: [], initialTracks: null, missing: [], close: () => closed++, ...render() };
  const dialog = modal.render(modalProps);
  dialog.props.ref.current = { showModal: () => shown++, close: () => nativeClosed++, contains: () => false };
  modal.layout();
  assert.equal(dialog.type, "dialog");
  assert.equal(shown, 1);
  assert.equal(dialog.props["aria-labelledby"], "export-title");
  assert.ok(find(dialog, node => node.props["aria-label"] === "关闭导出").props.autoFocus);
  assert.equal(byId(dialog, "toggle").props["aria-controls"], byId(dialog, "panel").props.id);
  assert.equal(find(dialog, node => node.props["aria-label"] === "导出范围"), undefined);
  const escape = { preventDefault() { prevented++; } };
  dialog.props.onCancel(escape);
  modal.render({ ...modalProps, exporting: true }).props.onCancel(escape);
  assert.equal(prevented, 2);
  assert.equal(closed, 1);
  modal.unmount();
  assert.equal(nativeClosed, 1);
});

test("portable MP3 uses the selected mix at 48 kHz stereo 320 kbps, then removes its temporary WAV", async t => {
  const { root, task } = await setup(t);
  const { nativeAudioFFmpeg, probeExportEncoder } = require("../dist/native-audio.js");
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    if (!execFileSync(nativeAudioFFmpeg(resources), ["-nostdin", "-hide_banner", "-threads", "1", "-filter_threads", "1", "-encoders"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .includes("libmp3lame")) return t.skip("libmp3lame unavailable");
  } catch {
    return t.skip("ffprobe or FFmpeg unavailable");
  }
  await probeExportEncoder(nativeAudioFFmpeg(resources), "mp3", new AbortController().signal);
  const { addedTrack: lead } = await task.add("Lead", "gm.piano");
  await task.appendNote(lead, 60, 0, 1, 72, (await task.summary()).revision);
  const out = await task.exportFiles("mp3", root, 0, 1, [lead]);
  const directory = path.join(root, out.folder);
  assert.deepEqual((await readdir(directory)).sort(), ["manifest.json", "混音.mp3"]);
  const result = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json",
    path.join(directory, "混音.mp3")], { encoding: "utf8" }));
  const { codec_name, sample_rate, channels, bit_rate } = result.streams[0];
  assert.deepEqual({ codec_name, sample_rate, channels, bit_rate },
    { codec_name: "mp3", sample_rate: "48000", channels: 2, bit_rate: "320000" });
  await assertClean(root);

  const abort = new AbortController();
  const pending = task.exportFiles("wav", root, 0, 200, [lead], abort.signal);
  const rejected = assert.rejects(pending, { code: "export_cancelled" });
  const ref = await readFile(path.join(root, "desktop-project-ref"), "utf8");
  const temp = path.join(root, ref, ".tmp");
  for (let i = 0; i < 200 && !(await readdir(temp)).length; i++) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.ok((await readdir(temp)).length);
  abort.abort();
  await rejected;
  await assertClean(root);
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith("Master Music")), [out.folder]);
});

test("MP3 separates missing encoder, unavailable binary, disk full, permissions and cancellation", async t => {
  const { root } = await setup(t);
  const { probeExportEncoder, encodeExportAudio } = require("../dist/native-audio.js");
  const helper = path.join(root, "ffmpeg-fixture");
  const signal = new AbortController().signal;
  await assert.rejects(probeExportEncoder(path.join(root, "missing"), "mp3", signal), { code: "export_ffmpeg_unavailable" });
  let program = "console.log(' A..... aac')";
  substituteEncoder(t, helper, () => program);
  await assert.rejects(probeExportEncoder(helper, "mp3", signal), { code: "export_libmp3lame_unavailable" });
  for (const [message, code] of [["No space left on device", "export_disk_full"], ["Permission denied", "export_permission_denied"]]) {
    program = "console.error(" + JSON.stringify(message) + "); process.exitCode = 1";
    await assert.rejects(encodeExportAudio(helper, "input.wav", "output.mp3", signal, "mp3", 48000, "", {}),
      error => error.code === code && !/WAV/.test(error.message));
  }
  program = "setTimeout(() => {}, 20000)";
  const abort = new AbortController();
  const cancelled = encodeExportAudio(helper, "input.wav", "output.mp3", abort.signal, "mp3", 48000, "", {});
  abort.abort();
  await assert.rejects(cancelled, { code: "export_cancelled" });
});

test("MP3 removes the rendered WAV and a partial encode after a write failure", async t => {
  const { root, task } = await setup(t);
  const { nativeAudioFFmpeg } = require("../dist/native-audio.js");
  substituteEncoder(t, nativeAudioFFmpeg(resources), () => `
    if (process.argv.includes("-encoders")) console.log(" A..... libmp3lame");
    else {
      require("node:fs").writeFileSync(process.argv.at(-1), "partial");
      console.error("No space left on device");
      process.exitCode = 1;
    }
  `);
  const { addedTrack: lead } = await task.add("Lead", "gm.piano");
  await assert.rejects(task.exportFiles("mp3", root, 0, 1, [lead]), { code: "export_disk_full" });
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith("Master Music")), []);
  await assertClean(root);
});

test("project result counts all tracks and ends on the exact half-open meter boundary", async () => {
  const { summarizeProjectResult } = await import("../build/runtime/session.mjs");
  const { beatSeconds } = await import("../src/transport.ts");
  const timeline = { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000,
    meter_map: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 4, numerator: 3, denominator: 4 }],
    tempo_map: [{ beat: 0, bpm: 120, curve: "linear" }, { beat: 8, bpm: 80 }] };
  const empty = { revision: 17, timeline, tracks: [] };
  assert.equal(summarizeProjectResult(empty).barCount, 0);
  const tracks = Array.from({ length: 129 }, () => ({ kind: "midi" }));
  tracks.push({ kind: "midi", clip_end_beat: 7 });
  const midi = summarizeProjectResult({ ...empty, tracks });
  assert.deepEqual(midi, { revision: 17, trackCount: 130, barCount: 2, bpm: 120, numerator: 4, denominator: 4 });
  const end = Math.round(beatSeconds(timeline, 10) * timeline.sample_rate);
  tracks.push({ kind: "audio", sample_range: { start: 0, end } });
  assert.equal(summarizeProjectResult({ ...empty, tracks }).barCount, 3);
  tracks.at(-1).sample_range.end++;
  assert.equal(summarizeProjectResult({ ...empty, tracks }).barCount, 4);
});

test("chat snapshots require a confirmed matching revision after a timeout and omit later unknown writes", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const workerExits = [];
  const root = await temp(t, "chat-result-", () => Promise.all(workerExits));
  const worker = path.join(root, "pi-worker.mjs");
  const { fork } = childProcess;
  // The chat turn can settle before the worker releases its pi-home working directory.
  const trackedFork = t.mock.method(childProcess, "fork", (modulePath, ...args) => {
    const child = fork(modulePath, ...args);
    if (modulePath === worker && child.pid !== undefined) {
      workerExits.push(new Promise(resolve => child.once("exit", resolve)));
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    trackedFork.mock.restore();
    syncBuiltinESMExports();
  });
  await writeFile(worker, `
    const args = name => ({ action: "create_track", kind: "audio", name });
    let scenario;
    process.once("disconnect", () => process.exit(0));
    process.on("message", message => {
      if (message.type === "prompt") {
        scenario = message.text;
        process.send({ type: "tool", id: "confirmed", name: "music_arrange", params: args("First") });
      }
      if (message.type === "tool-result") {
        if (scenario === "unknown" && message.id === "confirmed")
          process.send({ type: "tool", id: "uncertain", name: "music_arrange", params: args("Second") });
        else process.send({ type: "failure", text: "", failure: {
          code: "model_idle_timeout", message: "fixture timeout", retryable: false
        } });
      }
    });
  `);
  const projectResult = { revision: 5, trackCount: 130, barCount: 4, bpm: 120, numerator: 4, denominator: 4 };
  for (const scenario of ["match", "unmatched", "unknown"]) {
    // createDesktopChat is the standalone harness here, so its history is
    // relative to this directory rather than a workspace manifest.
    const dir = path.join(root, scenario);
    await mkdir(dir);
    const requested = [];
    const chat = await createDesktopChat(dir, root, process.execPath,
      async (_tool, args) => args.name === "First" ? { status: "succeeded", revision: 5 } :
        { status: "uncertain", error_code: "write_outcome_uncertain", retryable: false },
      async () => ({ revision: 4, session_id: "fixture-session" }),
      async () => ({ invariants: "", lockedScopes: [] }), undefined, undefined, undefined, undefined, undefined,
      async (revision, sessionId) => {
        requested.push([revision, sessionId]);
        return scenario === "unmatched" ? { ...projectResult, revision: 6 } : projectResult;
      });
    try {
      await assert.rejects(chat.prompt(scenario, { baseUrl: "http://127.0.0.1:1", modelId: "fixture" }, () => {}),
        { code: "model_idle_timeout" });
      const history = JSON.parse(await readFile(path.join(dir, "desktop-chat.json"), "utf8"));
      assert.equal(history.lastTurnOutcome.confirmedRevision, 5);
      assert.deepEqual(requested, scenario === "unknown" ? [] : [[5, "fixture-session"]]);
      assert.deepEqual(history.lastTurnOutcome.activity.projectResult, scenario === "match" ? projectResult : undefined);
    } finally {
      await chat.close();
    }
  }
  assert.equal(workerExits.length, 3);
});

test("decoded intersample peaks override a quiet source and a broken decode publishes nothing", async t => {
  const { root, task } = await setup(t);
  const { nativeAudioFFmpeg } = require("../dist/native-audio.js");
  let broken = false;
  substituteEncoder(t, nativeAudioFFmpeg(resources), args => {
    if (args.includes("-encoders")) return 'console.log(" A..... libmp3lame")';
    if (!args.includes("pipe:1")) return 'require("node:fs").writeFileSync(process.argv.at(-1), "encoded")';
    assert.ok(args[args.indexOf("-i") + 1].endsWith("混音.mp3"));
    assert.ok(args.includes("pcm_f32le"));
    if (broken) return "process.stdout.write(Buffer.alloc(3))";
    return `
      const frames = Buffer.alloc(96000 * 8); // Full bar at 120 BPM, so the peak is tested before publication.
      for (let i = 0; i < 4; i++) frames.writeFloatLE(0.9, 6 * 8 + i * 4);
      process.stdout.write(frames.subarray(0, 51));
      setTimeout(() => process.stdout.write(frames.subarray(51)), 10);
    `;
  });
  await task.addAudio("silence");
  const before = await task.summary();
  await assert.rejects(task.exportFiles("mp3", root, 0, 1), error => {
    assert.equal(error.code, "true_peak_rejected");
    assert.equal(error.details.reason, "true_peak_exceeded");
    assert.ok(error.details.true_peak_dbtp > 1);
    return true;
  });
  broken = true;
  await assert.rejects(task.exportFiles("mp3", root, 0, 1), { code: "export_meter_failed" });
  assert.deepEqual((await readdir(root)).filter(name => /^(Master Music|\.master-export-)/.test(name)), []);
  assert.deepEqual(await task.summary(), before);
  await assertClean(root);
});
