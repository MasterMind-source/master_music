const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { mkdir, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const { createServer } = require("node:http");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { promisify } = require("node:util");
const { answer, invokeTool, wireText } = require("./fixtures/model-response.cjs");
const { referenceChords } = require("./fixtures/reference-audio.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");

const resources = path.resolve(__dirname, "../build/runtime");
const rawBlocked = { code: "raw_recording_outbound_blocked" };

async function runWindow(t, scenario) {
  const profile = await tempDirectory(scenario + "-");
  t.after(() => rm(profile, { recursive: true, force: true, maxRetries: 3 }));
  const taskId = randomUUID();
  if (scenario === "vocal-capture") {
    const media = path.join(profile, "tasks", taskId, "media");
    const staging = path.join(media, ".vocal-capture");
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, "startup-orphan.part"), "interrupted capture");
    await writeFile(path.join(staging, "766f6361" + randomUUID().slice(8) + ".wav"), "interrupted discard");
    await writeFile(path.join(media, "startup-orphan.part"), "interrupted publish");
  }
  const electron = require("electron");
  const virtual = process.platform === "linux" && !process.env.DISPLAY;
  await promisify(execFile)(virtual ? "xvfb-run" : electron, [
    ...(virtual ? ["-a", "-s", "-screen 0 1600x1000x24", electron] : []),
    ...(process.platform === "linux" ? ["--ozone-platform=x11"] : []),
    path.join(__dirname, "fixtures/window.cjs"),
  ], {
    timeout: 300_000,
    env: {
      ...process.env,
      DESKTOP_TEST_SCENARIO: scenario,
      DESKTOP_TEST_PROFILE: profile,
      DESKTOP_TEST_VOCAL_TASK: taskId,
      MASTER_MUSIC_SKILLS_DIR: path.join(profile, "skills"),
    },
  });
}

test("Electron grants mic once, bounds recording IPC, cleans staging, and commits only the selected take",
  t => runWindow(t, "vocal-capture"));

test("packaged vocal AudioWorklet loads from the workbench document with zero CSP violations",
  t => runWindow(t, "vocal-worklet"));

test("mid-bar backing accepts a time fragment while keeping the preview token exact", t => {
  const { PreviewMedia } = require("../dist/media.js");
  const media = new PreviewMedia();
  t.after(() => media.clear());
  const { url } = media.issueRecording(referenceChords(), randomUUID(), "backing");
  const cue = url + "#t=0.250000";
  assert.equal(media.fetch(new Request(cue)).status, 200);
  assert.equal(media.fetch(new Request(cue, { headers: { Range: "bytes=0-43" } })).status, 206);
  assert.equal(media.fetch(new Request(url + "?x=1#t=0.250000")).status, 404);
  assert.equal(media.fetch(new Request(url + "/extra#t=0.250000")).status, 404);
});

async function recordingFixture(t, latencySamples = 0) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const parent = await tempDirectory("vocal-outbound-");
  const root = path.join(parent, randomUUID());
  let task;
  t.after(async () => {
    try {
      await task?.close();
    } finally {
      await rm(parent, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const original = referenceChords();
  const wav = Buffer.concat([
    original.subarray(0, 36),
    Buffer.from("JUNK\x08\x00\x00\x00MMVOCAL1", "ascii"),
    original.subarray(36),
  ]);
  wav.writeUInt32LE(wav.length - 8, 4);
  const renamed = path.join(parent, "ordinary-name.wav");
  await writeFile(renamed, wav);
  task = await openTask(root, resources, process.execPath);
  const before = await task.addAudio("Privacy fixture");
  const trackId = before.tracks.at(-1).track_id;
  const fileName = "766f6361" + randomUUID().slice(8) + ".wav";
  const staged = path.join(await task.recordingDirectory(), fileName);
  await writeFile(staged, wav, { flag: "wx" });
  const committed = await task.commitRecording({
    trackId, expectedRevision: before.revision, startBeat: 0, latencySamples,
    takeId: randomUUID(), stagedToken: randomUUID(),
  }, fileName, {
    sha256: createHash("sha256").update(wav).digest("hex"),
    frames: wav.readUInt32LE(56) / wav.readUInt16LE(32), sampleRate: wav.readUInt32LE(24),
  }, new AbortController().signal);
  const mediaRef = "media/" + fileName;
  return { task, root, renamed, wav, mediaRef, trackId, before, committed };
}

test("bar-zero latency trims the resampled region in one undoable import and keeps the WAV intact", async t => {
  const { task, root, wav, mediaRef, trackId, before, committed } = await recordingFixture(t, 2400);
  const after = await task.summary();
  assert.equal(after.revision, before.revision + 1);
  assert.equal(committed.revision, after.revision);
  assert.equal(after.edit_history.undo, trackId);
  const [region] = after.tracks.find(track => track.track_id === trackId).audio_regions;
  assert.equal(region.position_samples, 0);
  assert.equal(region.offset_samples, 2400);
  assert.equal(region.length_samples, 10 * after.timeline.sample_rate - 2400);
  const file = path.join(root, mediaRef);
  assert.deepEqual(await readFile(file), wav);
  await task.edit(trackId, "undo", [], after.revision);
  assert.deepEqual((await task.summary()).tracks, before.tracks);
  assert.deepEqual(await readFile(file), wav);
});

async function agentModel(t, toolInput) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks)));
      if (requests.length === 1) invokeTool(res, "recording-import", "music_arrange", toolInput);
      else answer(res, "已结束检查");
    } catch (error) {
      res.destroy(error);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return {
    requests,
    config: {
      protocol: "openai-completions", modelId: "test", apiKey: "fixture-token", ptc: false,
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    },
  };
}

test("raw recording stays local through the encoder, backend listening, chat, Agent, PTC and MCP",
  { timeout: 180_000 }, async t => {
    const { blockRawRecording, checkOutboundAudioFile, encodeNativeAudio } = require("../dist/native-audio.js");
    const { task, root, renamed, wav, mediaRef, trackId } = await recordingFixture(t);
    await task.saveProject();
    const signal = AbortSignal.timeout(60_000);
    const range = { start: 0, end: 1 };
    assert.doesNotThrow(() => blockRawRecording(referenceChords()));
    assert.throws(() => blockRawRecording(wav), rawBlocked);
    await assert.rejects(checkOutboundAudioFile(renamed), rawBlocked);
    await assert.rejects(
      encodeNativeAudio(path.join(root, "unused-ffmpeg"), renamed, "audio/wav", range, signal), rawBlocked,
    );
    await assert.rejects(task.reference(renamed), rawBlocked);
    const before = await task.summary();
    for (const source of [{ kind: "render" }, { kind: "stem", trackId }]) {
      await assert.rejects(task.listeningAudioSource({
        ...source, revision: before.revision, startBar: 0, endBar: 1,
      }, range, signal), rawBlocked);
    }

    const importAudio = { action: "import_audio", media_ref: mediaRef, track_id: trackId, position_samples: 48000 };
    const model = await agentModel(t, importAudio);
    for (const text of [
      mediaRef,
      ".vocal-capture/take.wav",
      `master-media://preview/${randomUUID()}`,
      `data:audio/wav;base64,${wav.subarray(0, 60).toString("base64")}`,
      wav.subarray(0, 60).toString("base64"),
    ]) {
      await assert.rejects(task.chat(text, model.config, () => {}), rawBlocked);
    }
    assert.equal(model.requests.length, 0);
    assert.equal(await task.chat("检查当前人声音轨。", model.config, () => {},
      undefined, undefined, { signal, turnId: randomUUID() }), "已结束检查");
    const reply = model.requests.flatMap(request => request.messages)
      .find(message => message.role === "tool" && message.tool_call_id === "recording-import");
    assert.ok(reply, "the Agent received a recording import rejection");
    assert.match(wireText(reply), /\brecording_forbidden\b/);

    for (const [tool, args] of [
      ["music_arrange", importAudio],
      ["music_batch", { steps: [{ op: "music_arrange", ...importAudio }] }],
      ["music_program", { code: `return call("music_arrange", ${JSON.stringify(importAudio)})` }],
    ]) {
      const { txn_id } = await task.beginCandidate();
      const inspected = await task.candidateCall(txn_id, "music_inspect", { view: "summary" }, signal);
      assert.ok(inspected.tracks.some(track => track.track_id === trackId));
      // The MCP executor classifies a thrown write rejection as uncertain.
      await assert.rejects(task.candidateCall(txn_id, tool, args, signal),
        /\b(?:recording_forbidden|write_outcome_uncertain)\b/);
      await assert.rejects(task.commitCandidate(txn_id), /invalid_txn_id/);
      const after = await task.summary();
      assert.equal(after.revision, before.revision);
      assert.deepEqual(after.tracks, before.tracks);
    }
    assert.deepEqual((await readdir(path.join(root, "media"))).sort(), [".vocal-capture", path.basename(mediaRef)]);
  });

test("telemetry projects recording failures to the closed diagnostic vocabulary", async t => {
  const { Telemetry } = require("../dist/telemetry.js");
  const bodies = [];
  const telemetry = new Telemetry({
    appVersion: "0.3.0",
    env: { MASTER_MUSIC_TELEMETRY_ENDPOINT: "http://127.0.0.1:9080/v1/events" },
    batchDelayMs: 5,
    request: async (_, { body }) => {
      bodies.push(body);
      return new Response(null, { status: 204 });
    },
  });
  t.after(() => telemetry.dispose());
  telemetry.setEnabled(true);
  const capture = telemetry.capture();
  const takeId = randomUUID();
  const source = `media/766f6361${takeId.slice(8)}.wav`;
  const previewUrl = `master-media://preview/${takeId}`;
  const pcm = Buffer.from([0, 0, 32, 0, 0, 96]).toString("base64");
  const fields = { takeId, source, previewUrl, pcm, modelFamily: previewUrl, stopReason: source };
  capture({ eventType: "error_code", unifiedErrorCode: "MM-UI-UNKNOWN", ...fields });
  capture({ eventType: "error_code", unifiedErrorCode: `MM-${takeId}`, ...fields });
  capture({ eventType: "error_code", unifiedErrorCode: rawBlocked.code, ...fields });
  capture({ eventType: previewUrl, unifiedErrorCode: "MM-UI-UNKNOWN" });
  await delay(30);
  assert.equal(bodies.length, 1);
  const { schemaVersion, events } = JSON.parse(bodies[0]);
  assert.equal(schemaVersion, 1);
  assert.deepEqual(events.map(event => [event.eventType, event.unifiedErrorCode]), [
    ["app_session", undefined], ["error_code", "MM-UI-UNKNOWN"],
    ["error_code", undefined], ["error_code", undefined],
  ]);
  for (const event of events.slice(1)) {
    assert.equal(event.modelFamily, "other");
    const { eventId, occurredAt, appVersion, platform, arch, modelFamily, eventType, unifiedErrorCode, ...extra } = event;
    assert.deepEqual(extra, {});
  }
  for (const value of [...Object.values(fields), rawBlocked.code]) assert.ok(!bodies[0].includes(value));
});
