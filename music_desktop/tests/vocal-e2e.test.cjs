const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const { createRequire, syncBuiltinESMExports } = require("node:module");
const path = require("node:path");
const test = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { answer, fault, invokeTool, wireText } = require("./fixtures/model-response.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");

const runtime = path.resolve(__dirname, "../build/runtime");
const rate = 48_000;
const sourceFrames = 120_000;
const peakLimit = -0.3;
const forms = ["master", "instrumental", "vocal_dry", "vocal_wet"];
const toolNames = [
  "music_project", "music_inspect", "music_sound", "music_style", "music_arrange", "music_revise",
  "music_mix", "music_audition_render", "music_analyze", "music_batch",
];
const rawBlocked = { code: "raw_recording_outbound_blocked" };
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const binding = ({ txn_id, candidate_revision }) => ({ txn_id, candidate_revision });
const readJson = async file => JSON.parse(await fs.readFile(file, "utf8"));

function monoWav(frames, sample, marker = Buffer.alloc(0)) {
  const wav = Buffer.alloc(44 + marker.length + frames * 2);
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
  marker.copy(wav, 36);
  wav.write("data", 36 + marker.length);
  wav.writeUInt32LE(frames * 2, 40 + marker.length);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(sample(i) * 32767), 44 + marker.length + i * 2);
  return wav;
}

const tone = (hz, frame) => Math.sin(2 * Math.PI * hz * frame / rate);

function synthesizeVocal(marker) {
  let seed = 12345;
  return monoWav(sourceFrames, frame => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    const room = 0.004 * seed / 0x80000000;
    if (frame >= 114_000) return room + 0.22 * tone(6800, frame);
    // A room-tone lead-in followed by two voiced notes.
    const [start, end, hz] = frame < 80_000 ? [40_800, 74_400, 224] : [83_000, 113_000, 262];
    const attackRelease = Math.max(0, Math.min(1, (frame - start) / 960, (end - frame) / 960));
    return room + attackRelease * (0.57 * tone(hz, frame) + 0.08 * tone(2 * hz, frame));
  }, marker);
}

function floatWav(wav, frames, channels) {
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wav.readUInt16LE(20), 3);
  assert.equal(wav.readUInt16LE(22), channels);
  assert.equal(wav.readUInt32LE(24), rate);
  assert.equal(wav.readUInt16LE(34), 32);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), frames * channels * 4);
  assert.equal(wav.length, 44 + frames * channels * 4);
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  return wav.subarray(44);
}

async function runtimeResources(parent) {
  const engine = process.platform === "win32" ? "music-engine.exe" : "music-engine";
  const binary = path.resolve(process.env.HME_BINARY ?? path.join(runtime, engine));
  if (binary === path.join(runtime, engine)) return { resources: runtime, binary };
  // openTask locates its engine beside the packaged worker and MCP scripts.
  const resources = path.join(parent, "runtime");
  await fs.mkdir(resources);
  await Promise.all([
    fs.copyFile(binary, path.join(resources, engine)),
    ...["mcp.mjs", "pi-worker.mjs", "skills"].map(name =>
      fs.cp(path.join(runtime, name), path.join(resources, name), { recursive: true })),
  ]);
  return { resources, binary: path.join(resources, engine) };
}

async function assertMcpV2(parent, resources, binary) {
  const integrationRequire = createRequire(path.resolve(__dirname, "../../music_integration/package.json"));
  const { Client } = integrationRequire("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = integrationRequire("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "vocal-e2e", version: "1.0.0" });
  const workspace = path.join(parent, "mcp-list");
  await fs.mkdir(workspace);
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(resources, "mcp.mjs")],
      env: { WORKSPACE: workspace, HME_BINARY: binary, HME_ENGINE_KIND: "lite",
        HME_AUDIO_BACKEND: "dummy", MUSIC_MCP_TOOL_PROFILE: "v2" },
    }));
    const { tools, nextCursor } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), toolNames);
    assert.equal(nextCursor, undefined);
    const direct = await client.callTool({ name: "music_revise", arguments: {
      action: "vocal_patch", track_id: "synthetic-track", region_id: "synthetic-region",
      operation_id: randomUUID(), expected_revision: 0, expected_source_sha256: "0".repeat(64),
      patch: { op: "set", strength: 0.5 },
    } });
    assert.equal(direct.isError, true);
    assert.equal(direct.structuredContent.error_code, "candidate_operation_forbidden");
  } finally {
    await client.close();
  }
}

async function localModel(t) {
  const requests = [];
  let plan = [], turnRequests = [], failure;
  const reply = "已完成检查。";
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push(body);
      const request = JSON.parse(body);
      if (!request.tools?.length) return answer(res, reply);
      const step = plan[turnRequests.length];
      turnRequests.push(request);
      if (!step) return answer(res, reply);
      const result = index => {
        const message = request.messages.find(row => row.role === "tool" && row.tool_call_id === plan[index].id);
        assert.ok(message, `missing result for ${plan[index].name}`);
        const body = JSON.parse(wireText(message));
        assert.equal(body.status, "succeeded", wireText(message));
        return body;
      };
      invokeTool(res, step.id, step.name, step.input(result));
    } catch (error) {
      failure ??= error;
      fault(res, 400, { message: "Invalid fixture request" });
    }
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    requests, reply,
    config: { protocol: "openai-completions", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      modelId: "vocal-e2e", ptc: false },
    async run(steps, work) {
      plan = steps.map(([name, input]) => ({ id: randomUUID(), name, input }));
      turnRequests = [];
      failure = undefined;
      let result;
      try {
        result = await work();
      } finally {
        if (failure) throw failure;
      }
      assert.equal(turnRequests.length, steps.length + 1, "one tool call per step followed by a final answer");
      return result;
    },
  };
}

function assertPeak(peak) {
  assert.ok(Number.isFinite(peak) && peak < peakLimit, `expected headroom below ${peakLimit} dBTP, got ${peak}`);
}

function peakRejection(error, describeError) {
  assert.equal(error.code, "true_peak_rejected");
  assert.equal(error.details.reason, "true_peak_exceeded");
  assert.equal(error.details.limit_dbtp, peakLimit);
  assert.ok(Number.isFinite(error.details.true_peak_dbtp) && error.details.true_peak_dbtp >= peakLimit);
  assert.equal(describeError(error).code, "MM-MIX-TRUE-PEAK");
  return true;
}

function rms(pcm, start, end) {
  let energy = 0;
  for (let i = start; i < end; i++) energy += pcm.readFloatLE(i * 8) ** 2;
  return Math.sqrt(energy / (end - start));
}

test("offline vocal production from controlled take through four-form delivery", { timeout: 120_000 }, async t => {
  const { openTask } = await import("../build/runtime/session.mjs");
  const { TruePeakMeter } = await import("../../music_integration/packages/core/true-peak.ts");
  const { PreviewMedia } = require("../dist/media.js");
  const { Telemetry } = require("../dist/telemetry.js");
  const { describeError } = require("../dist/error-codes.js");
  const { vocalMarker, vocalFilePrefix, blockRawRecording, checkOutboundAudioFile } = require("../dist/native-audio.js");
  const parent = await tempDirectory("vocal-e2e-");
  const root = path.join(parent, "task");
  const media = new PreviewMedia();
  const telemetryBodies = [];
  const telemetry = new Telemetry({
    appVersion: "0.3.0", env: { MASTER_MUSIC_TELEMETRY_ENDPOINT: "http://127.0.0.1:9080/v1/events" },
    batchDelayMs: 1,
    request: async (_, { body }) => {
      telemetryBodies.push(body);
      return new Response(null, { status: 204 });
    },
  });
  let task;
  t.after(async () => {
    telemetry.dispose();
    media.clear();
    try { await task?.close(); }
    finally { await fs.rm(parent, { recursive: true, force: true, maxRetries: 3 }); }
  });

  const { resources, binary } = await runtimeResources(parent);
  await assertMcpV2(parent, resources, binary);
  const model = await localModel(t);
  telemetry.setEnabled(true);
  task = await openTask(root, resources, process.execPath, undefined, undefined, undefined, undefined,
    undefined, undefined, () => telemetry.capture());
  const projectRef = await fs.readFile(path.join(root, "desktop-project-ref"), "utf8");
  const projectFile = path.join(root, projectRef, "project.mproj.json");
  const snapshot = async () => ({ summary: await task.summary(), disk: await fs.readFile(projectFile),
    versions: await task.listVersions() });

  // Import accompaniment and commit a controlled take through the backend used by commitTake.
  const initial = await task.setTimeline(120, 4, 4, (await task.summary()).revision);
  assert.equal(initial.schema_version, "2.0");
  assert.equal(initial.timeline.sample_rate, rate);
  const backingFile = path.join(parent, "synthetic-backing.wav");
  await fs.writeFile(backingFile, monoWav(rate, frame => frame < rate / 2 ? 0.15 * tone(330, frame) : 0));
  const { track_id: backingId } = await task.importAudio(null, backingFile, 0, initial.revision, t.signal);
  const added = await task.addAudio("Synthetic vocal");
  const { track_id } = added.tracks.at(-1);
  const wav = synthesizeVocal(vocalMarker);
  const sourceDigest = sha256(wav);
  const takeName = vocalFilePrefix + randomUUID().slice(8) + ".wav";
  const staging = await task.recordingDirectory();
  await fs.writeFile(path.join(staging, takeName), wav, { flag: "wx" });
  const take = await task.commitRecording({
    trackId: track_id, expectedRevision: added.revision, startBeat: 0, latencySamples: 0,
    takeId: randomUUID(), stagedToken: randomUUID(),
  }, takeName, { sha256: sourceDigest, frames: sourceFrames, sampleRate: rate }, t.signal);
  const { region_id } = take;
  const target = { track_id, region_id };
  const mediaRef = `media/${takeName}`;
  const mediaFile = path.join(root, mediaRef);
  const assertImmutable = async () => assert.deepEqual(await fs.readFile(mediaFile), wav);
  assert.deepEqual(await fs.readdir(staging), []);
  assert.equal(take.revision, added.revision + 1);
  await assertImmutable();

  const region = summary => summary.tracks.find(track => track.track_id === track_id)
    .audio_regions.find(item => item.region_id === region_id);
  const original = region(await task.summary());
  assert.equal(original.length_samples, sourceFrames);
  const envelope = { gain_db: -2, fade_in_samples: 480, fade_out_samples: 480 };
  const crop = { start_sample: 1200, length_samples: sourceFrames - 2400, source_offset_samples: 1200 };
  const edited = await task.edit(track_id, "apply", [
    { op: "audio_crop", region_id, ...crop },
    { op: "audio_envelope", region_id, ...envelope },
  ], take.revision);
  const trimmed = region(await task.summary());
  assert.equal(trimmed.source, original.source);
  assert.equal(trimmed.position_samples, crop.start_sample);
  assert.equal(trimmed.length_samples, crop.length_samples);
  assert.equal(trimmed.offset_samples, crop.source_offset_samples);
  for (const key of Object.keys(envelope)) assert.equal(trimmed[key], envelope[key]);
  const undone = await task.edit(track_id, "undo", [], edited.revision);
  assert.deepEqual(region(await task.summary()), original);
  await assertImmutable();
  const redone = await task.edit(track_id, "redo", [], undone.revision);
  assert.deepEqual(region(await task.summary()), trimmed);
  await assertImmutable();

  // Analyze the native source, then audition a manual pitch/drift and warp edit.
  const analysis = await task.vocalAnalyze(target, t.signal);
  assert.equal(analysis.source_sha256, sourceDigest);
  assert.equal(analysis.sample_rate, rate);
  assert.equal(analysis.total_frames, sourceFrames);
  assert.ok(analysis.note_count >= 2);
  const { notes, pitch_frames } = await task.vocalQuery({ ...target, end_frame: sourceFrames }, t.signal);
  const first = notes.find(note => note.start_frame < rate && note.end_frame > rate);
  assert.ok(first && Math.abs(first.center_hz - 224) < 5);
  assert.ok(pitch_frames.some(frame => Number.isFinite(frame.f0_hz) && Math.abs(frame.f0_hz - 224) < 5));
  const noteRange = ({ start_frame, end_frame }) => ({ start_frame, end_frame });
  const manual = { ...noteRange(first), pitch_shift_cents: 120, drift_scale: 0.5 };
  const set = await task.edit(track_id, "vocal_patch", { region_id, patch: {
    op: "set", strength: 0, note_overrides: [manual],
  } }, redone.revision);
  const anchors = [
    { src_frame: 0, dst_frame: 0 }, { src_frame: rate, dst_frame: rate + 1200 },
    { src_frame: sourceFrames, dst_frame: sourceFrames },
  ];
  await task.edit(track_id, "vocal_patch", { region_id, patch: { op: "warp", warp_anchors: anchors } }, set.revision);
  const beforeManualPreview = await snapshot();
  const manualEdit = region(beforeManualPreview.summary).vocal_edit;
  assert.deepEqual(manualEdit.warp_anchors, anchors);
  assert.equal(manualEdit.note_overrides[0].pitch_shift_cents, manual.pitch_shift_cents);
  assert.equal(manualEdit.note_overrides[0].drift_scale, manual.drift_scale);
  const mediaId = randomUUID();
  const publishVocal = audio => {
    const url = media.issue(audio, mediaId, undefined, false, true);
    return { url, revoke: () => media.revoke(url, mediaId) };
  };
  const window = { start_samples: rate, end_samples: rate + 9600, track_ids: [track_id] };
  const preview = (candidate, bypass_vocal_edit = false) =>
    task.previewVocal({ ...binding(candidate), ...window, bypass_vocal_edit }, publishVocal, t.signal);

  const manualCandidate = await task.beginCandidate();
  try {
    // A candidate-only gain change makes the correctly bound preview audibly different from live.
    const staged = await task.candidateCall(manualCandidate.txn_id, "music_mix", {
      action: "mix_composite", tracks: [{ track_id, mix: { gain_db: -9 } }],
    }, t.signal);
    const bound = binding({ ...staged, txn_id: manualCandidate.txn_id });
    assert.equal(staged.staged, true);
    assert.equal(bound.candidate_revision, 1);
    const wet = await preview(bound);
    const bypass = await preview(bound, true);
    assert.equal(wet.state, "ACTIVE");
    assert.equal(wet.candidate_revision, bound.candidate_revision);
    assert.notEqual(wet.audio_digest, bypass.audio_digest);
    for (const result of [wet, bypass]) {
      const response = await media.fetch(new Request(result.url));
      assert.equal(response.status, 200);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(sha256(bytes), result.audio_digest);
      floatWav(bytes, window.end_samples - window.start_samples, 2);
    }
    await assert.rejects(preview({ ...bound, candidate_revision: 0 }), /stale_candidate_revision/);
    assert.equal((await preview(bound)).audio_digest, wet.audio_digest, "preview error leaves the candidate ACTIVE");

    const { start_samples: start_frame, end_samples: end_frame } = window;
    const local = { ...target, ...bound, start_frame, end_frame };
    const dry = await task.vocalDryPreview({ ...local, bypass_edit: true });
    const processed = await task.vocalDryPreview(local);
    const dryWav = Buffer.from(dry.wav_base64, "base64");
    const dryPcm = floatWav(dryWav, end_frame - start_frame, 1);
    assert.equal(sha256(dryWav), dry.content_sha256);
    assert.equal(dryPcm.readFloatLE(0), wav.readInt16LE(44 + vocalMarker.length + 2 * start_frame) / 32768);
    assert.notEqual(processed.content_sha256, dry.content_sha256);
    await assert.rejects(task.vocalDryPreview({ ...local, candidate_revision: 0, bypass_edit: true }),
      /stale_candidate_revision/);
    assert.equal((await preview(bound)).state, "ACTIVE");

    // Compare both sides over a window with audible accompaniment.
    const mixWindow = { ...bound, start_samples: 0, end_samples: rate / 2 };
    const mixWet = await task.previewVocal({ ...mixWindow, bypass_vocal_edit: false }, publishVocal, t.signal);
    const mixDry = await task.previewVocal({ ...mixWindow, bypass_vocal_edit: true }, publishVocal, t.signal);
    for (const [mix, bypass_vocal_edit] of [[mixWet, false], [mixDry, true]]) {
      assert.deepEqual([mix.start_samples, mix.end_samples, mix.bypass_vocal_edit], [0, rate / 2, bypass_vocal_edit]);
      const solo = await task.previewVocal({ ...mixWindow, track_ids: [track_id], bypass_vocal_edit }, publishVocal, t.signal);
      assert.notEqual(mix.audio_digest, solo.audio_digest);
    }
    assert.equal(mixWet.preview_generation, mixDry.preview_generation);
    assert.deepEqual(await snapshot(), beforeManualPreview);
  } finally {
    await task.abortCandidate(manualCandidate.txn_id);
  }

  // Run real Agent turns against a scripted loopback model. A hot take patch
  // and a safe one go through the same Accept path and full-project peak gate.
  const beforeRetune = await snapshot();
  async function proposeRetune(gain_db) {
    let revisedRange;
    const pitch_shift_cents = -35;
    const turnId = randomUUID();
    const steps = [
      ["music_analyze", () => ({ mode: "vocal_notes", ...target, max_notes: 64 })],
      ["music_revise", result => {
        const page = result(0);
        assert.equal(page.mode, "vocal_notes");
        assert.equal(page.revision, beforeRetune.summary.revision);
        assert.equal(page.source_sha256, sourceDigest);
        assert.equal(page.sample_rate, rate);
        assert.ok(page.notes.length >= 2 && page.notes.length <= 64);
        for (const key of ["path", "source_path", "source", "pitch_frames", "wav_base64"]) {
          assert.equal(Object.hasOwn(page, key), false, key);
        }
        for (const note of page.notes) assert.deepEqual(Object.keys(note).sort(), [
          "center_hz", "center_midi", "drift_cents", "end_frame", "rms_db", "start_frame",
          "vibrato_depth_cents", "vibrato_rate_hz", "voiced_ratio",
        ]);
        const note = page.notes.find(note => note.start_frame < rate && note.end_frame > rate);
        assert.ok(note, "the first synthetic note is visible to the model");
        revisedRange = noteRange(note);
        return { action: "vocal_patch", ...target, operation_id: randomUUID(), expected_revision: page.revision,
          expected_source_sha256: page.source_sha256, patch: { op: "set",
            note_overrides: [{ ...revisedRange, pitch_shift_cents, gain_db }] } };
      }],
      ["music_audition_render", result => {
        const patch = result(1);
        assert.equal(patch.staged, true);
        assert.equal(patch.candidate_revision, 1);
        return { action: "preview_vocal", ...window, operation_id: randomUUID() };
      }],
    ];
    assert.equal(await model.run(steps, () => task.chat("请检查并修正人声音准。", model.config, () => {},
      undefined, undefined, { turnId, vocalTask: "vocal-retune", signal: t.signal })), model.reply);
    const { vocalCandidate: card } = task.getSyncState();
    assert.equal(card?.state, "pending");
    assert.equal(card.turnId, turnId);
    assert.equal(card.baseRevision, beforeRetune.summary.revision);
    assert.equal(card.candidate_revision, 1);
    assert.deepEqual(card.receipts[0].changed_note_ranges, [revisedRange]);
    assert.deepEqual(await snapshot(), beforeRetune, "the model cannot publish a retune");
    return binding(card);
  }

  const hotRetune = await proposeRetune(12);
  await assert.rejects(task.applyVocalCandidate(hotRetune), error => peakRejection(error, describeError));
  assert.equal(task.getSyncState().vocalCandidate.state, "rejected");
  assert.deepEqual(await snapshot(), beforeRetune);
  const safeRetune = await proposeRetune(0);
  const acceptedRetune = await task.applyVocalCandidate(safeRetune);
  const tuned = await task.summary();
  assert.equal(tuned.revision, acceptedRetune.revision);
  assert.equal(tuned.revision, beforeRetune.summary.revision + 1);
  assert.equal(tuned.commit_identity.group_id, safeRetune.txn_id);
  assert.equal(tuned.commit_identity.peak_gate.reason, "passed");
  assertPeak(tuned.commit_identity.peak_gate.true_peak_dbtp);
  assert.ok(region(tuned).vocal_edit.note_overrides.some(note => note.pitch_shift_cents === -35));
  await assertImmutable();

  // Learn from the trimmed clip's quiet lead-in and preserve a pre-insert reference.
  const profileWindow = { start_sample: 1200, end_sample: 25_200 };
  const profile = await task.learnNoiseProfile({ ...target, ...profileWindow, expected_revision: tuned.revision });
  assert.equal(profile.profile.source_sha256, sourceDigest);
  assert.equal(profile.profile.start_frame, crop.source_offset_samples + profileWindow.start_sample);
  assert.equal(profile.profile.frame_count, profileWindow.end_sample - profileWindow.start_sample);
  assert.equal(profile.profile.bins.length, 128);
  assert.ok(profile.profile.bins.every(bin => Number.isFinite(bin) && bin > 0));

  const exportRequest = { deliverables: forms, vocalTrackIds: [track_id] };
  const reference = await task.renderPreview(0, 2, track_id, t.signal);
  assert.ok(reference.bytes instanceof Uint8Array, "the short unprocessed stem is available in memory");
  const dryReference = floatWav(Buffer.from(reference.bytes), 4 * rate, 2);
  const beforeMix = await snapshot();
  const publishMix = (before, after) => media.issueMix(before, after, mediaId);
  const composite = input => ["music_mix", () => ({ action: "mix_composite", ...input })];
  const optimize = (...steps) => model.run(steps, () =>
    task.optimizeMix(model.config, "请清理人声并平衡音量。", beforeMix.summary.revision, t.signal, publishMix));
  await assert.rejects(optimize(["music_batch", () => ({ steps: [
    { op: "music_mix", action: "mix_composite", master: { gain_db: -3 } },
    { op: "music_arrange", action: "desktop_edit", edit_action: "audio_envelope", ...target, gain_db: -9 },
  ] })]), /mix_tool_forbidden/);
  assert.deepEqual(await snapshot(), beforeMix);
  assert.equal(task.getSyncState().pendingMix, undefined);

  const hotMix = await optimize(composite({
    master: { gain_db: 6 }, tracks: [{ track_id, mix: { gain_db: 6 } }],
  }));
  assert.equal(hotMix.state, "ACTIVE");
  await assert.rejects(preview(hotMix), /candidate_operation_forbidden/);
  await assert.rejects(task.applyMix(hotMix, publishMix), error => peakRejection(error, describeError));
  assert.equal(task.getSyncState().pendingMix, undefined);
  assert.deepEqual(await snapshot(), beforeMix, "failed mix acceptance preserves the project and history");

  const effects = [
    { effect_id: "noise_reduction", profile_id: profile.profile_id, parameters: { reduction_db: 24 } },
    { effect_id: "deesser", parameters: { frequency_hz: 6800, threshold_db: -36, max_reduction_db: 18 } },
    { effect_id: "delay", parameters: { time_ms: 125, blend: 0.5, feedback: 0 } },
  ];
  const safeMix = await optimize(composite({ tracks: [{ track_id, effects, mix: { gain_db: -12 } }] }));
  assert.equal(safeMix.state, "ACTIVE");
  assert.deepEqual(await snapshot(), beforeMix);
  const mixed = await task.applyMix(safeMix, publishMix);
  assert.equal(mixed.state, "COMMITTED");
  assert.equal(mixed.peak_gate.reason, "passed");
  assertPeak(mixed.peak_gate.true_peak_dbtp);
  const afterMix = await snapshot();
  const savedTrack = JSON.parse(afterMix.disk).tracks.find(track => track.track_id === track_id);
  assert.equal(savedTrack.mix.gain_db, -12);
  assert.deepEqual(savedTrack.effects.map(effect => effect.effect_id), effects.map(effect => effect.effect_id));
  assert.equal(savedTrack.effects[0].profile_id, profile.profile_id);
  assert.equal(afterMix.summary.tracks.find(track => track.track_id === backingId).kind, "audio");

  // The same committed take is denied as bytes, as a renamed file, as a
  // listening source, and when pasted into chat. Observe no outbound request.
  const renamed = path.join(parent, "renamed-synthetic.wav");
  await fs.writeFile(renamed, wav);
  assert.throws(() => blockRawRecording(wav), rawBlocked);
  await assert.rejects(checkOutboundAudioFile(renamed), rawBlocked);
  await assert.rejects(task.reference(renamed), rawBlocked);
  const modelRequests = model.requests.length;
  for (const source of [{ kind: "render" }, { kind: "stem", trackId: track_id }]) {
    await assert.rejects(task.listeningAudioSource({
      ...source, revision: afterMix.summary.revision, startBar: 0, endBar: 1,
    }, { start: 0, end: 1 }, t.signal), rawBlocked);
  }
  const signature = wav.subarray(0, 60).toString("base64");
  for (const text of [mediaFile, `data:audio/wav;base64,${signature}`, signature])
    await assert.rejects(task.chat(text, model.config, () => {}), rawBlocked);
  assert.equal(model.requests.length, modelRequests);
  for (const request of model.requests) {
    assert.ok(!request.includes(takeName));
    assert.ok(!request.includes(signature));
    assert.doesNotMatch(request, /data:audio\/|"type"\s*:\s*"input_audio"/);
  }

  // Feed actual recording data through otherwise valid diagnostic events.
  // Both the real turn metrics and the hostile sample must be scalar metadata.
  telemetry.capture()({
    eventType: "error_code", unifiedErrorCode: "MM-MIX-TRUE-PEAK", modelFamily: mediaFile,
    stopReason: renamed, source: mediaRef, path: mediaFile, audio: wav, pcm: signature, outputBytes: wav,
  });
  for (let i = 0; i < 100 && !telemetryBodies.some(body => body.includes("MM-MIX-TRUE-PEAK")); i++)
    await delay(10, undefined, { signal: t.signal });
  const events = telemetryBodies.flatMap(body => {
    const batch = JSON.parse(body);
    assert.equal(batch.schemaVersion, 1);
    for (const secret of [takeName, signature, path.basename(renamed), vocalMarker.toString("hex")])
      assert.ok(!body.includes(secret));
    return batch.events;
  });
  assert.ok(events.some(event => event.eventType === "turn_outcome" && event.stopReason === "stop"));
  const diagnostic = events.find(event => event.unifiedErrorCode === "MM-MIX-TRUE-PEAK");
  assert.ok(diagnostic, "diagnostic batch was emitted");
  const { eventId, occurredAt, platform, arch, ...fields } = diagnostic;
  assert.match(eventId, /^[0-9a-f-]{36}$/);
  assert.ok(Number.isFinite(Date.parse(occurredAt)));
  assert.equal(platform, process.platform);
  assert.ok(["arm64", "x64", "other"].includes(arch));
  assert.deepEqual(fields, { eventType: "error_code", appVersion: "0.3.0", modelFamily: "other",
    unifiedErrorCode: "MM-MIX-TRUE-PEAK" });
  const metadataKeys = new Set(["eventId", "eventType", "occurredAt", "appVersion", "platform", "arch", "modelFamily",
    "unifiedErrorCode", "stopReason", "continued", "workflowKind", "durationMs", "effectiveMaxTokens",
    "outputTokens", "reasoningTokens", "outputBytes", "toolArgBytes", "ptcSourceBytes"]);
  for (const event of events) {
    for (const [key, value] of Object.entries(event)) {
      assert.ok(metadataKeys.has(key), key);
      assert.ok(["string", "number", "boolean"].includes(typeof value), key);
    }
  }

  assert.equal(typeof task.exportVocalBundle, "function", "desktop session runtime must include vocal bundle export");
  assert.equal(afterMix.summary.vocalExportV1, true, "engine runtime must support four-form delivery");
  const destination = path.join(parent, "delivery");
  const expectedFiles = ["manifest.json", ...forms.map(form => form + ".wav")].sort();
  await fs.mkdir(destination);
  const { lstat } = fs;
  const occupied = [];
  let collision;
  // Simulate another publisher winning after the preflight saw ENOENT.
  // The native rename must reject even an empty directory at commit time.
  const populate = t.mock.method(fs, "lstat", async (file, ...rest) => {
    if (typeof file === "string" && path.dirname(file) === destination &&
        path.basename(file).startsWith("Master Music 人声交付-")) {
      const staged = (await fs.readdir(destination)).filter(name => name.startsWith(".master-vocal-export-"));
      assert.equal(staged.length, 1);
      assert.deepEqual((await fs.readdir(path.join(destination, staged[0]))).sort(), expectedFiles);
      if (collision) {
        try { return await lstat(file, ...rest); }
        catch (error) {
          assert.equal(error.code, "ENOENT");
          await fs.mkdir(file);
          if (collision === "populated") await fs.writeFile(path.join(file, "sentinel.txt"), "existing");
          occupied.push({ file, ino: (await lstat(file, { bigint: true })).ino });
          throw error;
        }
      }
    }
    return lstat(file, ...rest);
  });
  syncBuiltinESMExports();
  let delivery;
  try {
    delivery = await task.exportVocalBundle(exportRequest, destination, t.signal);
    for (collision of ["empty", "populated"]) {
      await assert.rejects(task.exportVocalBundle(exportRequest, destination, t.signal), /destination_exists/);
      const { file, ino } = occupied.at(-1);
      assert.equal((await lstat(file, { bigint: true })).ino, ino);
      assert.deepEqual(await fs.readdir(file), collision === "empty" ? [] : ["sentinel.txt"]);
      if (collision === "populated") assert.equal(await fs.readFile(path.join(file, "sentinel.txt"), "utf8"), "existing");
    }
    assert.deepEqual((await fs.readdir(destination)).sort(),
      [path.basename(delivery.outDir), ...occupied.map(({ file }) => path.basename(file))].sort(),
      "no partial export or staging directory");
  } finally {
    populate.mock.restore();
    syncBuiltinESMExports();
  }

  assert.equal(delivery.manifestPath, path.join(delivery.outDir, "manifest.json"));
  assert.deepEqual((await fs.readdir(delivery.outDir)).sort(), expectedFiles);
  const manifest = await readJson(delivery.manifestPath);
  assert.deepEqual(delivery.deliverables, forms);
  assert.deepEqual(manifest.deliverables, forms);
  assert.deepEqual(delivery.vocalTrackIds, [track_id]);
  assert.deepEqual(manifest.vocal_track_ids, [track_id]);
  assert.equal(manifest.limit_dbtp, peakLimit);
  assert.equal(delivery.nonlinearSumCaveat, manifest.nonlinear_sum_caveat);
  assert.match(delivery.nonlinearSumCaveat, /vocal_wet \+ instrumental/);
  assert.deepEqual(Object.keys(delivery.routingPolicy).sort(),
    ["groups", "master", "returns", "sidechainDetectors", "solo", "vocalDry"]);
  assert.equal(delivery.routingPolicy.vocalDry, manifest.routing_policy.vocal_dry);
  assert.match(delivery.routingPolicy.vocalDry, /Bypass .*inserts/);
  assert.equal(manifest.sample_rate, rate);
  assert.equal(manifest.channels, 2);
  assert.ok(Number.isSafeInteger(manifest.common_pdc_samples) && manifest.common_pdc_samples > 0);
  assert.ok(Number.isSafeInteger(manifest.natural_tail_samples) && manifest.natural_tail_samples > 0);
  assert.equal(manifest.total_frames, manifest.content_samples + manifest.natural_tail_samples);
  assert.deepEqual(manifest.files.map(file => file.deliverable), forms);
  const pcm = {};
  for (const [index, file] of manifest.files.entries()) {
    assert.equal(file.filename, file.deliverable + ".wav");
    assert.equal(file.frames, manifest.total_frames);
    assert.equal(file.sample_rate, rate);
    assert.equal(file.channels, 2);
    const bytes = await fs.readFile(path.join(delivery.outDir, file.filename));
    assert.equal(bytes.length, file.bytes);
    assert.equal(sha256(bytes), file.sha256);
    const samples = floatWav(bytes, file.frames, 2);
    const meter = new TruePeakMeter(rate);
    for (let offset = 0; offset < samples.length; offset += 8) {
      const left = samples.readFloatLE(offset), right = samples.readFloatLE(offset + 4);
      assert.ok(Number.isFinite(left) && Number.isFinite(right), file.deliverable);
      meter.add(left, right);
    }
    assertPeak(meter.finish().true_peak_dbtp);
    assertPeak(file.true_peak_dbtp);
    assert.equal(delivery.files[index].truePeakDbtp, file.true_peak_dbtp);
    pcm[file.deliverable] = samples;
  }
  const contentBytes = manifest.content_samples * 8;
  assert.equal(manifest.content_samples, crop.start_sample + crop.length_samples);
  let dryDifference = 0;
  for (let offset = 0; offset < contentBytes; offset += 4) {
    dryDifference = Math.max(dryDifference,
      Math.abs(pcm.vocal_dry.readFloatLE(offset) - dryReference.readFloatLE(offset)));
  }
  assert.ok(dryDifference < 1e-7, "dry tap bypasses the cleanup, fader and delay");
  for (let offset = contentBytes; offset < pcm.vocal_dry.length; offset += 4)
    assert.ok(pcm.vocal_dry.readFloatLE(offset) === 0, "dry tap is silent throughout the common tail");
  assert.ok(rms(pcm.vocal_wet, rate, rate + 9600) > 0.01);
  assert.ok(rms(pcm.vocal_dry, rate, rate + 9600) > 2 * rms(pcm.vocal_wet, rate, rate + 9600));
  assert.ok(rms(pcm.vocal_wet, manifest.content_samples, manifest.total_frames) > 0.001, "wet form retains the delay tail");
  assert.ok(rms(pcm.instrumental, 1000, 20_000) > 0.05, "backing is present");
  for (let offset = rate * 8; offset < pcm.instrumental.length; offset += 4)
    assert.ok(pcm.instrumental.readFloatLE(offset) === 0, "vocal-only time is silent in instrumental");
  assert.ok(rms(pcm.master, rate, rate + 9600) > 0.01, "master contains the vocal");
  assert.deepEqual(await snapshot(), afterMix);
  await assertImmutable();
});
