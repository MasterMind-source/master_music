const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const { execFileSync } = childProcess;
const { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const path = require("node:path");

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

async function setup(t, ffmpegScript) {
  let task;
  const root = await temp(t, "backend-exports-", () => task?.close());
  const { openTask } = await import("../build/runtime/session.mjs");
  let runtime = resources;
  if (ffmpegScript) {
    runtime = path.join(root, "runtime");
    await mkdir(path.join(runtime, "decoders"), { recursive: true });
    for (const entry of await readdir(resources)) {
      if (entry !== "decoders") await symlink(path.join(resources, entry), path.join(runtime, entry));
    }
    await writeFile(path.join(runtime, "decoders", "ffmpeg"), "#!/bin/sh\n" + ffmpegScript, { mode: 0o700 });
  }
  task = await openTask(root, runtime, process.execPath);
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
  assert.deepEqual((await readdir(path.join(root, stems.folder))).sort(), ["01 Lead.wav", "02 Bass.wav"]);
  assert.ok((await content(root, stems, "01 Lead.wav")).subarray(44).some(byte => byte !== 0));
  assert.deepEqual(JSON.parse(await content(root, daw, "交接清单.json")), {
    schema_version: 1, midi: "工程.mid", sample_rate: 48000, origin_samples: 0,
    source_range: { start_bar: 0, end_bar: 1, start_samples: 0, end_samples: 96000, revision: before.revision },
    stems: [{ filename: "01 Lead.wav", track_id: lead, track_name: "Lead" }],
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

test("portable MP3 uses the selected mix at 48 kHz stereo 320 kbps, then removes its temporary WAV", async t => {
  const { root, task } = await setup(t);
  const { nativeAudioFFmpeg, probeMp3Encoder } = require("../dist/native-audio.js");
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    if (!execFileSync(nativeAudioFFmpeg(resources), ["-encoders"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .includes("libmp3lame")) return t.skip("libmp3lame unavailable");
  } catch {
    return t.skip("ffprobe or FFmpeg unavailable");
  }
  await probeMp3Encoder(nativeAudioFFmpeg(resources), new AbortController().signal);
  const { addedTrack: lead } = await task.add("Lead", "gm.piano");
  await task.appendNote(lead, 60, 0, 1, 72, (await task.summary()).revision);
  const out = await task.exportFiles("mp3", root, 0, 1, [lead]);
  const directory = path.join(root, out.folder);
  assert.deepEqual(await readdir(directory), ["混音.mp3"]);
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

test("MP3 separates missing encoder, unavailable binary, disk full, permissions and cancellation", {
  skip: process.platform === "win32",
}, async t => {
  const { root } = await setup(t);
  const { probeMp3Encoder, encodeExportMp3 } = require("../dist/native-audio.js");
  const helper = path.join(root, "ffmpeg-fixture");
  const signal = new AbortController().signal;
  const mock = code => writeFile(helper, "#!/bin/sh\n" + code, { mode: 0o700 });
  await assert.rejects(probeMp3Encoder(path.join(root, "missing"), signal), { code: "export_ffmpeg_unavailable" });
  await mock("echo ' A..... aac'");
  await assert.rejects(probeMp3Encoder(helper, signal), { code: "export_libmp3lame_unavailable" });
  for (const [message, code] of [["No space left on device", "export_disk_full"], ["Permission denied", "export_permission_denied"]]) {
    await mock("echo '" + message + "' >&2; exit 1");
    await assert.rejects(encodeExportMp3(helper, "input.wav", "output.mp3", signal),
      error => error.code === code && !/WAV/.test(error.message));
  }
  await mock("exec sleep 20");
  const abort = new AbortController();
  const cancelled = encodeExportMp3(helper, "input.wav", "output.mp3", abort.signal);
  abort.abort();
  await assert.rejects(cancelled, { code: "export_cancelled" });
});

test("MP3 removes the rendered WAV and a partial encode after a write failure", { skip: process.platform === "win32" }, async t => {
  const { root, task } = await setup(t, `
    for arg do
      if [ "$arg" = "-encoders" ]; then echo ' A..... libmp3lame'; exit 0; fi
    done
    printf partial > "$arg"
    echo 'No space left on device' >&2
    exit 1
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
