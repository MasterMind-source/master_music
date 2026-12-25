const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const Module = require("node:module");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const { answer, invokeTool } = require("./fixtures/model-response.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");

const runtime = path.resolve(__dirname, "../build/runtime");
const rate = 48000;
const frames = rate;
const window = { start_sample: 9600, end_sample: 28800 };
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

function vocalWav(frames = rate) {
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) {
    const phase = 2 * Math.PI * 220 * i / rate;
    const envelope = Math.min(1, i / 960, (frames - i) / 960);
    const voice = 9000 * Math.sin(phase) + 2400 * Math.sin(2 * phase) + 1100 * Math.sin(3 * phase);
    wav.writeInt16LE(Math.round(envelope * voice), 44 + i * 2);
  }
  return wav;
}

async function fixture(t) {
  const profile = await tempDirectory("vocal-preview-isolation-");
  const source = path.join(profile, "voice.wav");
  const projectIpc = path.join(__dirname, "../dist/project-ipc.js");
  const ui = path.join(__dirname, "../dist/ui/index.html");
  const senderFrame = { url: pathToFileURL(ui).href };
  const sender = { mainFrame: senderFrame, send() {} };
  const handlers = new Map();
  const id = randomUUID();
  let shutdown, fetchMedia;

  // Candidate writes are host-only. Capture the real task opened by IPC so the
  // test can stage edits while preview and cancellation still enter through IPC.
  const session = pathToFileURL(path.join(runtime, "session.mjs")).href;
  const projectIpcUrl = pathToFileURL(projectIpc).href;
  const observedSession = "data:text/javascript," + encodeURIComponent(`
    export * from ${JSON.stringify(session)};
    import { openTask as open } from ${JSON.stringify(session)};
    export let task;
    export async function openTask(...args) { return task = await open(...args); }
    // ${id}
  `);
  const hooks = Module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === session && context.parentURL === projectIpcUrl)
        return { url: observedSession, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  t.after(async () => {
    try { await shutdown?.(); }
    finally {
      hooks.deregister();
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  const electron = {
    app: { getPath: () => profile, isPackaged: false },
    protocol: { handle: (scheme, handler) => {
      assert.equal(scheme, "master-media");
      fetchMedia = handler;
    } },
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
  };
  const load = Module._load;
  let installProjects;
  try {
    Module._load = function (name, ...args) {
      return name === "electron" ? electron : load.call(this, name, ...args);
    };
    // installProjects closes over the Electron stub for this test's profile.
    delete require.cache[require.resolve(projectIpc)];
    ({ installProjects } = require(projectIpc));
  } finally {
    Module._load = load;
  }
  shutdown = installProjects(() => ({ webContents: sender, isDestroyed: () => false }), ui);
  const invoke = (op, ...args) => handlers.get("desktop-project")({ sender, senderFrame }, id, op, ...args);
  await fs.writeFile(source, vocalWav());
  const { revision } = await invoke("summary");
  const { track_id, region_id } = await invoke("importSample", null, 0, revision);
  const { task } = await import(observedSession);
  assert.ok(task, "capture the task acquired by the trusted IPC handler");
  return {
    task, invoke, target: { track_id, region_id },
    request(candidate, bypass_vocal_edit = false) {
      const { txn_id, candidate_revision } = candidate;
      return { txn_id, candidate_revision, track_ids: [track_id], ...window, bypass_vocal_edit };
    },
    fetch(url, method = "GET") {
      assert.match(url, /^master-media:\/\/preview\/[0-9a-f-]{36}$/);
      return fetchMedia(new Request(url, { method }));
    },
  };
}

async function preview(f, request) {
  const result = await f.invoke("previewVocal", request);
  assert.equal(result.state, "ACTIVE");
  assert.equal(result.preview_kind, "vocal");
  assert.equal(result.txn_id, request.txn_id);
  assert.equal(result.candidate_revision, request.candidate_revision);
  assert.equal(result.bypass_vocal_edit, request.bypass_vocal_edit);
  assert.equal(result.sample_rate, rate);
  assert.equal(result.start_samples, request.start_sample);
  assert.equal(result.end_samples, request.end_sample);
  assert.equal(result.content_samples, request.end_sample - request.start_sample);
  assert.equal(result.tail_samples, 0);
  assert.ok(Number.isSafeInteger(result.preview_generation) && result.preview_generation > 0);
  assert.match(result.preview_digest, /^[0-9a-f]{64}$/);
  return result;
}

async function readPreview(f, result) {
  const response = await f.fetch(result.url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "audio/wav");
  const wav = Buffer.from(await response.arrayBuffer());
  assert.equal(sha256(wav), result.audio_digest);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wav.readUInt16LE(20), 3);
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(24), rate);
  assert.equal(wav.readUInt16LE(34), 32);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), result.content_samples * 8);
  assert.equal(wav.length, 44 + result.content_samples * 8);
  return wav.subarray(44);
}

async function assertMediaStatus(f, status, ...urls) {
  for (const url of urls) assert.equal((await f.fetch(url, "HEAD")).status, status, url);
}

async function interruptPreview(t, start, interrupt) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { lstat } = fs;
  let held = false;
  const mock = t.mock.method(fs, "lstat", async (file, ...args) => {
    const info = await lstat(file, ...args);
    if (!held && typeof file === "string" && path.basename(file).startsWith("preview-vocal-")) {
      // The real renderer has replied and the artifact exists. Hold the
      // backend before it reads the WAV and signs a media URL.
      held = true;
      entered.resolve();
      await release.promise;
    }
    return info;
  });
  Module.syncBuiltinESMExports();
  let pending, followup;
  try {
    pending = start();
    await Promise.race([entered.promise, pending.then(() => assert.fail("preview published before the test gate"))]);
    followup = interrupt();
  } finally {
    release.resolve();
    mock.mock.restore();
    Module.syncBuiltinESMExports();
  }
  const [, result] = await Promise.all([assert.rejects(pending, /MM-VOCAL-CANCELLED/), followup]);
  return result;
}

test("same-window WORLD and dry candidate auditions preserve the live project and recover from failures",
  { timeout: 120_000 }, async t => {
    const f = await fixture(t);
    const { task, target } = f;
    const unedited = await task.summary();
    assert.equal(unedited.vocal_preview_v1, true);
    assert.equal(unedited.world_vocal_v1, true);
    const originalCandidate = await task.beginCandidate();
    const original = await readPreview(f, await preview(f, f.request(originalCandidate)));
    await task.abortCandidate(originalCandidate.txn_id);

    // Manual vocal patches are seeded before staging. The candidate's later
    // mix adjustment must affect its audition without changing the live head.
    await task.edit(target.track_id, "vocal_patch", { region_id: target.region_id, patch: {
      op: "set", strength: 0,
      note_overrides: [{ start_frame: 0, end_frame: frames, pitch_shift_cents: 400 }],
    } }, unedited.revision);
    const before = await task.summary();
    const candidate = await task.beginCandidate();
    assert.equal(candidate.state, "ACTIVE");
    assert.equal(candidate.candidate_revision, 0);

    const request = f.request(candidate);
    const wet = await preview(f, request);
    const dry = await preview(f, f.request(candidate, true));
    assert.equal(wet.preview_generation, dry.preview_generation);
    assert.notEqual(wet.url, dry.url);
    assert.notEqual(wet.audio_digest, dry.audio_digest);
    assert.notEqual(wet.preview_digest, dry.preview_digest);
    assert.notDeepEqual(await readPreview(f, wet), original);
    assert.deepEqual(await readPreview(f, dry), original);

    await assert.rejects(f.invoke("previewVocal", { ...request, end_sample: rate * 3600 + 1 }), /invalid_range/);
    await assert.rejects(f.invoke("previewVocal", { ...request, candidate_revision: 1 }), /stale_candidate_revision/);
    await assertMediaStatus(f, 200, wet.url, dry.url);
    const retry = await preview(f, request);
    assert.equal(retry.candidate_revision, candidate.candidate_revision);
    assert.equal(retry.preview_generation, wet.preview_generation);
    await readPreview(f, retry);

    const mutation = await interruptPreview(t, () => f.invoke("previewVocal", request), () =>
      task.candidateCall(candidate.txn_id, "music_mix", { action: "mix_composite", master: { gain_db: -6 } }));
    assert.equal(mutation.staged, true);
    assert.equal(mutation.candidate_revision, candidate.candidate_revision + 1);
    // Check before signing another URL so registry eviction cannot explain the 404s.
    await assertMediaStatus(f, 404, dry.url, retry.url);
    await assert.rejects(f.invoke("previewVocal", request), /stale_candidate_revision/);
    const next = await preview(f, f.request({ ...candidate, candidate_revision: mutation.candidate_revision }, true));
    assert.ok(next.preview_generation > retry.preview_generation);
    assert.notDeepEqual(await readPreview(f, next), original);
    assert.deepEqual(await task.summary(), before);
    await task.abortCandidate(candidate.txn_id);
    await assertMediaStatus(f, 404, next.url);
  });

test("native vocal cancellation releases the serial adapter before the next ping",
  { timeout: 30_000 }, async t => {
    const fromIntegration = Module.createRequire(path.resolve(__dirname, "../../music_integration/package.json"));
    const { tsImport } = fromIntegration("tsx/esm/api");
    const { EngineAdapter } = await tsImport("../../music_integration/packages/core/engine-adapter.ts", pathToFileURL(__filename).href);
    const workspace = await tempDirectory("vocal-native-cancel-");
    const binary = path.join(runtime, process.platform === "win32" ? "music-engine.exe" : "music-engine");
    const adapter = new EngineAdapter({ binary, workspace, engineKind: "lite" });
    t.after(async () => {
      try { await adapter.close(); }
      finally { await fs.rm(workspace, { recursive: true, force: true, maxRetries: 3 }); }
    });
    await adapter.start();
    const source = path.join(workspace, "long.wav");
    await fs.writeFile(source, vocalWav(90 * rate));
    await adapter.call("create", { path: path.join(workspace, "project") });
    const { track_id, region_id } = await adapter.call("audio_import", { path: source, track_name: "Voice" });
    const child = adapter.proc;
    const replies = new Map();
    adapter.rl.on("line", line => {
      const reply = JSON.parse(line);
      replies.set(reply.request_id, reply);
    });
    // Observe actual JSONL writes and replies. A caller-only rejection must
    // fail even if a later request would eventually succeed.
    const write = t.mock.method(child.stdin, "write");
    for (const method of ["vocalAnalyze", "vocalQuery"]) {
      const controller = new AbortController();
      const pending = adapter[method]({ track_id, region_id }, undefined, controller.signal);
      const rejected = assert.rejects(pending, error => error.code === "render_cancelled");
      await new Promise(resolve => setTimeout(resolve, 60));
      const request = JSON.parse(write.mock.calls.at(-1).arguments[0]);
      assert.equal(request.op, method === "vocalAnalyze" ? "vocal_analyze" : "vocal_query");
      assert.equal(adapter.inflight.has(request.request_id), true);
      const marker = path.join(adapter.vocalCancelDir, request.export_job_id);
      const start = performance.now();
      controller.abort();
      await rejected;
      assert.equal(replies.get(request.request_id)?.error_code, "render_cancelled");
      assert.equal(adapter.inflight.size, 0);
      await assert.rejects(fs.access(marker), { code: "ENOENT" });
      assert.equal((await adapter.raw("ping")).status, "succeeded");
      assert.equal(adapter.proc, child);
      assert.ok(performance.now() - start < 1500, "cancel and ping must not wait for the 90 s analysis");
    }
  });

test("IPC cancels candidate analysis and late preview audio without changing the session or candidate",
  { timeout: 120_000 }, async t => {
    const f = await fixture(t);
    const { task } = f;
    const before = await task.summary();
    const candidate = await task.beginCandidate();
    const { txn_id, candidate_revision } = candidate;
    const target = { ...f.target, txn_id, candidate_revision };
    const started = Promise.withResolvers();
    const { vocalAnalyze } = task;
    const analysisMock = t.mock.method(task, "vocalAnalyze", (request, signal) => {
      const pending = vocalAnalyze(request, signal);
      started.resolve(signal);
      return pending;
    });
    const pending = f.invoke("vocalAnalyze", target);
    const signal = await Promise.race([started.promise, pending.then(() => assert.fail("analysis did not enter the backend"))]);
    assert.ok(signal instanceof AbortSignal);
    const cancelled = assert.rejects(pending, error => {
      assert.match(error.message, /MM-VOCAL-CANCELLED/);
      assert.equal(error.cause?.message, "render_cancelled");
      return true;
    });
    await f.invoke("cancelVocalAnalysis");
    await cancelled;
    assert.equal(signal.aborted, true);
    analysisMock.mock.restore();
    const analysis = await f.invoke("vocalAnalyze", target);
    assert.equal(analysis.sample_rate, rate);
    assert.equal(analysis.candidate_revision, candidate_revision);

    const request = f.request(candidate);
    const prior = await preview(f, request);
    await interruptPreview(t, () => f.invoke("previewVocal", request), () => f.invoke("cancelVocalPreview"));
    const publish = t.mock.fn();
    await assert.rejects(task.previewVocal(request, publish, AbortSignal.abort()), /render_cancelled/);
    assert.equal(publish.mock.callCount(), 0);
    const retry = await preview(f, request);
    assert.equal(retry.preview_generation, prior.preview_generation);
    await readPreview(f, retry);
    await assertMediaStatus(f, 200, prior.url);
    assert.deepEqual(await task.summary(), before);
    await task.abortCandidate(txn_id);
  });

async function mixModel(t) {
  let proposed = false;
  const server = createServer((req, res) => {
    req.once("end", () => {
      if (proposed) {
        answer(res, "已调整主输出。");
      } else {
        proposed = true;
        invokeTool(res, "master-gain", "music_mix", { action: "mix_composite", master: { gain_db: -3 } });
      }
    });
    req.resume();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  return { protocol: "openai-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, modelId: "vocal-isolation-test" };
}

test("previewMix accepts a mix-only draft and its media slots stay independent of vocal auditions",
  { timeout: 120_000 }, async t => {
    const f = await fixture(t);
    const { task } = f;
    const { revision } = await task.summary();
    const mix = await task.optimizeMix(await mixModel(t), "将主输出降低 3 dB", revision, t.signal);
    assert.equal(mix.state, "ACTIVE");
    await assert.rejects(f.invoke("previewVocal", f.request(mix)), /candidate_operation_forbidden/);
    const mixed = await f.invoke("previewMix", mix);
    assert.equal(mixed.state, "ACTIVE");
    await assertMediaStatus(f, 200, mixed.before_audio, mixed.after_audio);
    const committed = await f.invoke("applyMix", mixed);
    assert.equal(committed.state, "COMMITTED");

    const candidate = await task.beginCandidate();
    const wet = await preview(f, f.request(candidate));
    const dry = await preview(f, f.request(candidate, true));
    await assert.rejects(f.invoke("previewMix", wet), /stale_mix_preview/);
    await assertMediaStatus(f, 200, committed.before_audio, committed.after_audio, wet.url, dry.url);

    const renewed = await f.invoke("resignMix");
    assert.equal(new Set([renewed.before_audio, renewed.after_audio, wet.url, dry.url]).size, 4);
    await assertMediaStatus(f, 404, committed.before_audio, committed.after_audio);
    await assertMediaStatus(f, 200, renewed.before_audio, renewed.after_audio, wet.url, dry.url);
    await task.abortCandidate(candidate.txn_id);
    await assertMediaStatus(f, 404, wet.url, dry.url);
    await assertMediaStatus(f, 200, renewed.before_audio, renewed.after_audio);
  });

test("vocal errors map to MM-VOCAL codes and synthesis guidance explicitly rules out silent dry fallback", async () => {
  const { describeError } = await import("../src/error-codes.ts");
  for (const [rawCode, code] of [
    ["vocal_analysis_timeout", "MM-VOCAL-TIMEOUT"],
    ["vocal_preview_timeout", "MM-VOCAL-TIMEOUT"],
    ["vocal_synth_failed", "MM-VOCAL-SYNTH"],
    ["vocal_cache_rebuild_failed", "MM-VOCAL-SYNTH"],
    ["render_cancelled", "MM-VOCAL-CANCELLED"],
  ]) {
    const guidance = describeError({ code: rawCode });
    assert.equal(guidance.rawCode, rawCode);
    assert.equal(guidance.code, code, rawCode);
    if (code === "MM-VOCAL-SYNTH") assert.match(guidance.summary, /没有用原声替代修音结果/);
  }
});

test("the runtime manifest includes and hashes WORLD-LICENSE.txt", async () => {
  const name = "WORLD-LICENSE.txt";
  const manifest = JSON.parse(await fs.readFile(path.join(runtime, "runtime-manifest.json"), "utf8"));
  const license = await fs.readFile(path.join(runtime, name));
  assert.ok(license.length > 0);
  assert.deepEqual(manifest.assets.filter(asset => asset.name === name), [
    { name, bytes: license.length, sha256: sha256(license) },
  ]);
});
