const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");
const { answer, invokeTool, listenModel, wireText } = require("./fixtures/model-response.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");

const runtime = path.resolve(__dirname, "../build/runtime");
const limit = -0.3;
const rate = 48000;
const contentFrames = rate * 4;
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const readJson = async file => JSON.parse(await fs.readFile(file, "utf8"));
const mix = args => ["music_mix", { action: "mix_composite", ...args }];
const metered = (call, input) => [...call, { prompt_tokens: input, completion_tokens: 5 }];

function vocalWav() {
  const wav = Buffer.alloc(44 + contentFrames * 2);
  wav.write("RIFF");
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
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let frame = 0; frame < contentFrames; frame++) {
    const time = frame / rate;
    const phase = 2 * Math.PI * 220 * time;
    const swell = Math.max(0, 1 - Math.abs(time - 3.8) / 0.1);
    const sample = (0.12 + 0.74 * swell) * Math.sin(phase) + 0.03 * Math.sin(3 * phase);
    wav.writeInt16LE(Math.round(sample * 32767), 44 + frame * 2);
  }
  return wav;
}

async function diskSnapshot(directory, projectLock) {
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  // The native session holds a mandatory lock on this sidecar on Windows.
  const snapshotEntries = entries.filter(entry => !entry.isFile() || path.join(entry.parentPath, entry.name) !== projectLock);
  return Object.fromEntries(await Promise.all(snapshotEntries.map(async entry => {
    const file = path.join(entry.parentPath, entry.name);
    const value = entry.isDirectory() ? null : entry.isSymbolicLink() ? await fs.readlink(file) : hash(await fs.readFile(file));
    return [path.relative(directory, file), value];
  })));
}

function measureFloatWav(wav, TruePeakMeter) {
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt16LE(20), 3);
  assert.equal(wav.readUInt16LE(32), 8);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  const meter = new TruePeakMeter(wav.readUInt32LE(24));
  for (let offset = 44; offset < wav.length; offset += 8) {
    meter.add(wav.readFloatLE(offset), wav.readFloatLE(offset + 4));
  }
  return meter.finish();
}

async function model(t) {
  let calls, requests;
  const baseUrl = await listenModel(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    const call = calls[requests.length];
    requests.push(request);
    if (typeof call === "function") call(res);
    else if (call) invokeTool(res, `call-${requests.length}`, ...call);
    else answer(res, "已核对音量平衡。");
  });
  return {
    config: { protocol: "openai-completions", baseUrl, modelId: "vocal-mix-test" },
    plan(steps) { calls = steps; requests = []; },
    get requests() { return requests; },
    receipt(index) {
      return JSON.parse(wireText(requests.at(-1).messages.find(m => m.tool_call_id === `call-${index + 1}`)));
    },
    systemPrompt() {
      assert.ok(requests.length, "the mix worker must reach the local model");
      const message = requests[0].messages.find(row => row.role === "system");
      assert.ok(message);
      return wireText(message);
    },
  };
}

function passedPeak(gate) {
  assert.deepEqual(gate, {
    reason: "passed", limit_dbtp: limit, true_peak_dbtp: gate?.true_peak_dbtp,
    tail_truncated: false, non_finite: false,
  });
  assert.ok(Number.isFinite(gate.true_peak_dbtp) && gate.true_peak_dbtp < limit);
}

function editableProject({ revision, commit_identity, ...project }) {
  return project;
}

test("vocal and backing mix previews, rejects before publish, publishes a safe export and undoes as a group",
  { timeout: 180_000 }, async t => {
  const { openTask } = await import("../build/runtime/session.mjs");
  const { describeError } = await import("../src/error-codes.ts");
  const { VOCAL_MIX_GUIDANCE } = await import("../../music_agent_core/packages/music-domain/src/composition-guidance.ts");
  const { TruePeakMeter } = await import("../../music_integration/packages/core/true-peak.ts");
  const { PreviewMedia } = require("../dist/media.js");
  const parent = await tempDirectory("vocal-mix-workflow-");
  const root = path.join(parent, "task");
  const destination = path.join(parent, "export");
  const media = new PreviewMedia();
  let task;
  t.after(async () => {
    media.clear();
    try { await task?.close(); }
    finally { await fs.rm(parent, { recursive: true, force: true, maxRetries: 3 }); }
  });
  await fs.mkdir(destination);
  await fs.writeFile(path.join(destination, "existing.txt"), "Keep this export directory entry intact.\n");
  task = await openTask(root, runtime, process.execPath);
  const ref = await fs.readFile(path.join(root, "desktop-project-ref"), "utf8");
  const projectDir = path.join(root, ref);
  const project = path.join(projectDir, "project.mproj.json");
  const projectLock = path.join(path.dirname(projectDir), `.${path.basename(projectDir)}.headless_engine.lock`);
  const exportCancelDir = path.join(root, ".tmp", "export-cancel");
  await fs.mkdir(exportCancelDir, { recursive: true, mode: 0o700 });
  const previewParent = await fs.realpath(tmpdir());
  const previewPrefix = `master-mix-${hash(root).slice(0, 24)}-`;
  const previewNames = (await fs.readdir(previewParent)).filter(name => name.startsWith(previewPrefix));
  assert.equal(previewNames.length, 1);
  const previewDir = path.join(previewParent, previewNames[0]);
  const mock = await model(t);
  const publish = (a, b) => media.issueMix(a, b, "vocal-mix-test");
  async function optimize(note, ...calls) {
    const { revision } = await task.summary();
    mock.plan(calls);
    return task.optimizeMix(mock.config, note, revision, AbortSignal.timeout(60_000), publish);
  }
  async function snapshot() {
    return {
      live: await task.summary(), history: await task.listVersions(), disk: await diskSnapshot(root, projectLock),
      target: await diskSnapshot(destination),
    };
  }
  async function assertUntouched(before) {
    assert.deepEqual(await fs.readdir(previewDir), []);
    assert.equal(task.getSyncState().pendingMix, undefined);
    assert.equal(task.getSyncState().diskReopenRequired, false);
    const after = await snapshot();
    assert.deepEqual(after.live, before.live, "live project and undo/redo cursor");
    assert.deepEqual(after.target, before.target, "export destination");
    assert.deepEqual(after.history, before.history, "version history");
    assert.deepEqual(after.disk, before.disk, "task files and staging directories");
  }
  function rejectedPeak(candidate) {
    return error => {
      assert.equal(error.code, "true_peak_rejected");
      assert.equal(error.details.reason, "true_peak_exceeded");
      assert.equal(error.details.limit_dbtp, limit);
      assert.equal(error.details.tail_truncated, false);
      assert.equal(error.details.non_finite, false);
      assert.ok(Number.isFinite(error.details.true_peak_dbtp) && error.details.true_peak_dbtp >= limit);
      const guidance = describeError(error);
      assert.equal(guidance.code, "MM-MIX-TRUE-PEAK");
      assert.match(guidance.summary, /实测真峰值.*-0\.3 dBTP.*当前工程和撤销记录已保留/);
      if (candidate) {
        assert.equal(error.details.candidate_state, "ABORTED");
        assert.match(guidance.summary, /混音已丢弃/);
      }
      return true;
    };
  }
  const wav = async url => Buffer.from(await media.fetch(new Request(url)).arrayBuffer());

  await task.setTimeline(120, 4, 4, (await task.summary()).revision);
  const { addedTrack: backing, revision } = await task.add("Keys", "gm.piano");
  await task.appendNote(backing, 60, 0, 1, 72, revision);
  assert.equal((await optimize("平衡音量")).state, "UNCHANGED");
  assert.ok(!mock.systemPrompt().includes(VOCAL_MIX_GUIDANCE));

  const source = path.join(parent, "take.wav");
  await fs.writeFile(source, vocalWav());
  const { track_id: vocal } = await task.importSample(null, source, 0, (await task.summary()).revision);
  // A fully wet tap moves the last loud syllable past the four-second content end.
  await task.mixerEdit({ target: "master", id: "master", effect: {
    effect_id: "delay", parameters: { time_ms: 1000, blend: 1, feedback: 0 },
  } }, (await task.summary()).revision);
  const baseline = await snapshot();
  await assert.rejects(optimize("平衡音量", mix({ master: { gain_db: -3 } }), ["music_batch", { steps: [
    { op: "music_mix", action: "mix_composite", master: { gain_db: -4 } },
    { op: "music_arrange", action: "edit_midi", track_id: backing,
      notes: [{ pitch: 72, start: 0, length: 1, velocity: 72 }] },
  ] }]), /mix_tool_forbidden/);
  assert.ok(mock.systemPrompt().includes(VOCAL_MIX_GUIDANCE), "an audio track adds guidance to a neutral request");
  await assertUntouched(baseline);

  await t.test("mixOnly returns missing clips scope to the model and accepts a corrected read and mix", async () => {
    const draft = await optimize("检查片段后平衡音量", ["music_inspect", { view: "clips" }],
      ["music_inspect", { view: "clips", track_id: backing }], mix({ master: { gain_db: -3 } }));
    const failed = mock.receipt(0);
    assert.equal(failed.error_code, "track_id_required");
    assert.equal(failed.retryable, true);
    assert.deepEqual(failed.details.field_path, ["track_id"]);
    assert.equal(failed.details.pre_write_validation, true);
    assert.equal(failed.details.retries_remaining, 2);
    assert.equal(mock.receipt(1).status, "succeeded");
    assert.equal(mock.receipt(2).staged, true);
    assert.equal(draft.state, "ACTIVE");
    await task.discardMix(draft);
    await assertUntouched(baseline);
  });

  await t.test("budget closeout keeps the backend no-op check and rejects absent candidates or metered overruns", async () => {
    const result = await optimize("保持原有音量",
      metered(mix({ master: { gain_db: -4 } }), 100),
      metered(mix({ master: { gain_db: 0 } }), 179_900));
    assert.equal(mock.requests.length, 2);
    assert.equal(result.state, "UNCHANGED");
    assert.equal(result.no_op, true);
    assert.deepEqual(result.changes, []);
    assert.equal(result.reason_source, "host");
    await assertUntouched(baseline);

    await assert.rejects(optimize("检查混音", metered(["music_inspect", { view: "summary" }], 180_000)),
      /input_tokens_exceeded/);
    assert.equal(mock.requests.length, 1);
    await assertUntouched(baseline);

    await assert.rejects(optimize("调整音量", metered(mix({ master: { gain_db: -4 } }), 100),
      res => answer(res, "已完成混音。", { prompt_tokens: 179_901, completion_tokens: 5 })),
    /input_tokens_exceeded/);
    assert.equal(mock.requests.length, 2);
    await assertUntouched(baseline);

    // A cache hit permits far more than 180k total input. Both dimensions may
    // settle exactly at their respective caps while the candidate stays valid.
    const atBothCaps = { prompt_tokens: 2_000_000, completion_tokens: 5,
      prompt_tokens_details: { cached_tokens: 1_820_000, cache_write_tokens: 35_000 } };
    const capped = await optimize("保持原有音量",
      [...mix({ master: { gain_db: 0 } }), atBothCaps]);
    assert.equal(mock.requests.length, 1);
    assert.equal(capped.state, "UNCHANGED");
    await assertUntouched(baseline);

    await assert.rejects(optimize("调整音量", metered(mix({ master: { gain_db: -4 } }), 100),
      res => answer(res, "已完成混音。", { ...atBothCaps, prompt_tokens: 1_999_901,
        prompt_tokens_details: { cached_tokens: 1_900_000 } })), /input_tokens_exceeded/);
    assert.equal(mock.requests.length, 2);
    await assertUntouched(baseline);
  });

  await t.test("mix closeout allows a preflight correction for tracks but text cannot clear the failed write", async () => {
    const tracks = [{ track_id: backing, mix: { gain_db: -3 },
      automation: [{ parameter: "gain_db", points: [{ beat: 0, value: -4 }] }] }];
    const invalid = ["music_mix", { action: "update", tracks }];
    await assert.rejects(optimize("平衡音量", invalid), /invalid_mix_composite tracks/);
    assert.equal(mock.receipt(0).retryable, true);
    assert.deepEqual(mock.receipt(0).details.field_path, ["tracks"]);
    await assertUntouched(baseline);

    // Match the live model window so only the cumulative input reminder applies.
    const inspect = ["music_inspect", { view: "routing" }];
    mock.plan([metered(inspect, 95_000), metered(inspect, 30_000), metered(invalid, 19_000),
      metered(mix({ tracks }), 10_000)]);
    const draft = await task.optimizeMix({ ...mock.config, contextWindow: 128_000 }, "平衡音量",
      (await task.summary()).revision, t.signal, publish);
    assert.equal(draft.state, "ACTIVE");
    assert.equal(mock.receipt(2).details.pre_write_validation, true);
    assert.match(mock.requests[3].messages.map(wireText).join("\n"), /接近上限.*pre_write_validation.*纠正一次.*action=mix_composite/);
    assert.equal(mock.receipt(3).staged, true);
    await task.discardMix(draft);
    await assertUntouched(baseline);
  });

  await t.test("effect query preflight keeps the two-attempt correction quota for writes", async () => {
    const query = slot => ["music_mix", { action: "effect_query", node_id: "master", slot }];
    const invalidWrite = ["music_batch", { steps: [
      { op: "music_mix", action: "effect_query", node_id: "master", slot: 999 },
      { op: "music_mix", action: "mix_composite", master: { gain_db: -3 } },
    ] }];
    const invalidRead = query(999);
    const validRead = ["music_inspect", { view: "routing" }];
    const draft = await optimize("平衡音量", invalidRead, query(998), query(997),
      mix({ master: { gain_db: -3 } }), invalidRead, query(0));
    assert.equal(draft.state, "ACTIVE");
    const insert = mock.receipt(5);
    assert.equal(insert.node_id, "master");
    assert.equal(insert.slot, 0);
    assert.equal(insert.effect.effect_id, "delay");
    assert.equal(insert.candidate_revision, draft.candidate_revision);
    for (const index of [0, 1, 2, 4]) {
      const { error_code, details } = mock.receipt(index);
      assert.equal(error_code, "invalid_effect_slot");
      assert.deepEqual(details.field_path, ["slot"]);
      assert.equal(details.retries_remaining, 2);
    }
    await task.discardMix(draft);
    await assertUntouched(baseline);

    await assert.rejects(optimize("平衡音量", invalidWrite, invalidRead, validRead), /steps\[0\].*invalid_effect_slot.*slot/);
    assert.deepEqual(mock.receipt(0).details.field_path, ["steps", 0, "slot"]);
    assert.equal(mock.receipt(1).details.retries_remaining, 1);
    assert.ok(mock.receipt(2).routing);
    await assertUntouched(baseline);

    const corrected = await optimize("平衡音量", invalidWrite, invalidRead, invalidWrite, invalidRead,
      mix({ master: { gain_db: -3 } }));
    assert.equal(corrected.state, "ACTIVE");
    assert.equal(mock.receipt(3).details.retries_remaining, 0);
    await task.discardMix(corrected);
    await assertUntouched(baseline);
  });

  const hot = await optimize("检查人声和伴奏", metered(mix({ master: { gain_db: 6 } }), 180_000));
  assert.equal(mock.requests.length, 1);
  assert.equal(hot.state, "ACTIVE");
  assert.equal(hot.no_op, false);
  assert.equal(hot.reason_source, "host");
  assert.ok(hot.changes.some(change => change.target === "master" && change.field === "volume_db"));
  assert.equal(hot.after.render_tail_mode, "natural_tail");
  assert.ok(hot.tail_samples > 0);
  const full = measureFloatWav(await wav(hot.after_audio), TruePeakMeter);
  assert.ok(full.true_peak_dbtp >= limit);
  assert.ok(full.sample >= hot.end_samples, "the overload must occur in the natural tail");
  const loop = await task.previewMix(hot, { start_bar: 0, end_bar: 2 }, publish);
  assert.equal(loop.tail_samples, 0);
  assert.ok(measureFloatWav(await wav(loop.after_audio), TruePeakMeter).true_peak_dbtp < limit);
  assert.deepEqual(await snapshot(), baseline);
  await t.test("rejecting candidate accept preserves the live project, disk and version history", async () => {
    await assert.rejects(task.applyMix(loop, publish), rejectedPeak(true));
    await assertUntouched(baseline);
  });

  const staged = [], publications = [];
  const { copyFile, rename } = fs;
  t.mock.method(fs, "copyFile", async (from, to, ...args) => {
    await copyFile(from, to, ...args);
    const parent = path.dirname(to);
    const staging = path.dirname(parent);
    if (path.dirname(staging) === destination && path.basename(staging).startsWith(".master-export-")) {
      staged.push({ parent, staging, peak: measureFloatWav(await fs.readFile(to), TruePeakMeter).true_peak_dbtp });
    }
  });
  t.mock.method(fs, "rename", async (from, to) => {
    if (path.dirname(to) === destination) {
      publications.push({ from, to, files: (await fs.readdir(from)).sort() });
      await assert.rejects(fs.stat(to), { code: "ENOENT" });
    }
    return rename(from, to);
  });
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();

  const masterGain = async gain_db => task.mixerEdit({ target: "master", id: "master", gain_db }, (await task.summary()).revision);
  await masterGain(6);
  const hotLive = await snapshot();
  // Only the first bar is requested. The full-song gate still sees the late overload.
  await assert.rejects(task.exportFiles("wav", destination, 0, 1), rejectedPeak(false));
  assert.equal(staged.length, 1);
  assert.ok(staged[0].peak < limit, "the staged selection itself passes the gate");
  assert.deepEqual(publications, []);
  await assertUntouched(hotLive);
  await assert.rejects(fs.stat(staged[0].staging), { code: "ENOENT" });
  assert.deepEqual(await fs.readdir(path.join(root, ref, ".tmp")), []);
  assert.deepEqual(await fs.readdir(exportCancelDir), []);

  await masterGain(0);
  const beforeAccept = await task.summary();
  const original = await readJson(project);
  const safe = await optimize("平衡人声和伴奏", metered(["music_batch", { steps: [{ op: "music_mix",
    action: "mix_composite", master: { gain_db: -6 }, tracks: [
    { track_id: vocal, mix: { gain_db: -4 } }, { track_id: backing, mix: { gain_db: -3 } },
  ] }] }], 180_000));
  assert.equal(mock.requests.length, 1);
  assert.equal(safe.state, "ACTIVE");
  assert.equal(safe.reason_source, "host");
  assert.deepEqual(await task.summary(), beforeAccept);
  const accepted = await task.applyMix(safe, publish);
  assert.equal(accepted.state, "COMMITTED");
  passedPeak(accepted.peak_gate);
  const mixed = await task.summary();
  assert.equal(mixed.edit_history.undo_group_id, accepted.group_id);
  assert.deepEqual(mixed.commit_identity.peak_gate, accepted.peak_gate);
  const saved = await readJson(project);
  assert.equal(saved.master.gain_db, -6);
  assert.equal(saved.tracks.find(track => track.track_id === vocal).mix.gain_db, -4);
  assert.equal(saved.tracks.find(track => track.track_id === backing).mix.gain_db, -3);

  const exported = await task.exportFiles("wav", destination, 0, 2);
  passedPeak(exported.peak_gate);
  assert.equal(exported.count, 2);
  assert.equal(exported.manifest, "manifest.json");
  const folder = path.join(destination, exported.folder);
  const files = ["manifest.json", "混音.wav"];
  assert.equal(staged.length, 2);
  assert.deepEqual(publications, [{ from: staged[1].parent, to: folder, files }]);
  await assert.rejects(fs.stat(staged[1].staging), { code: "ENOENT" });
  assert.deepEqual((await fs.readdir(destination)).sort(), ["existing.txt", exported.folder].sort());
  assert.deepEqual((await fs.readdir(folder)).sort(), files);
  const manifest = await readJson(path.join(folder, exported.manifest));
  assert.equal(manifest.revision, accepted.revision);
  assert.equal(manifest.render_tail_mode, "natural_tail");
  assert.deepEqual(manifest.peak_gate, exported.peak_gate);
  assert.ok(Math.abs(manifest.full_true_peak_dbtp - accepted.peak_gate.true_peak_dbtp) < 0.01);
  const [file] = manifest.files;
  assert.equal(manifest.files.length, 1);
  assert.equal(file.filename, "混音.wav");
  assert.ok(file.tail_samples > 0);
  assert.equal(file.source_frames, contentFrames + file.tail_samples);
  const delivered = await fs.readFile(path.join(folder, file.filename));
  assert.equal(delivered.length, 44 + file.source_frames * 8);
  const deliveredPeak = measureFloatWav(delivered, TruePeakMeter);
  assert.equal(deliveredPeak.true_peak_dbtp, file.true_peak_dbtp);
  assert.ok(deliveredPeak.true_peak_dbtp < limit && deliveredPeak.sample >= contentFrames);
  assert.deepEqual(await task.summary(), mixed);

  const undone = await task.edit("", "undo", [], accepted.revision, accepted.group_id);
  const restored = await task.summary();
  assert.equal(restored.revision, undone.revision);
  assert.deepEqual(undone.history_groups, {
    undo_group_ids: beforeAccept.edit_history.undo_group_ids,
    redo_group_ids: [accepted.group_id],
  });
  assert.equal(restored.edit_history.redo_group_id, accepted.group_id);
  assert.deepEqual(restored.tracks, beforeAccept.tracks);
  assert.deepEqual(restored.master, beforeAccept.master);
  assert.deepEqual(restored.mix_buses, beforeAccept.mix_buses);
  assert.deepEqual(editableProject(await readJson(project)), editableProject(original));
});

test("mix refinement compacts receipts and prompts to wrap up before projected input crosses 80%",
  { timeout: 30_000 }, async t => {
  const { refineWithAgent } = await import("../src/chat-service.ts");
  const root = await tempDirectory("mix-receipt-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const mock = await model(t);
  const effects = [{ effect_id: "eq" }, { effect_id: "comp" }];
  const points = Array.from({ length: 8192 }, (_, beat) => ({ beat, value: -5, curve: "linear" }));
  const routing = { track_outputs: [{ track_id: "voice", destination: "vocals" }] };
  const envelope = { status: "succeeded", revision: 7, engine_revision: 16, candidate_revision: 3 };
  const write = { op: "music_mix", action: "mix_composite", master: { effects },
    groups: [{ bus_id: "vocals", effects: [] }] };
  const slot = { op: "music_mix", action: "effect_query", node_id: "master", slot: 1 };
  const failure = { error_code: "invalid_effect_slot", details: { field_path: ["steps", 0, "slot"],
    validation_details: [{ node_id: "master", valid_slots: [{ slot: 1, effect_id: "compressor" }] }] } };
  const summary = { ...envelope, routing,
    tracks: [{ track_id: "voice", output_bus: "vocals", effects,
      notes: Array.from({ length: 8000 }, () => ({ pitch: 64 })),
      automation: [{ parameter: "gain_db", points }] }],
    mix_buses: { send_automation: [{ source_id: "voice", bus_id: "room", points }],
      sidechains: [{ source_id: "voice", target_id: "master", target_slot: 1 }] } };
  const batch = { ...envelope, completed_step_indexes: [0, 1], failed_step_indexes: [2], steps: [
    { index: 0, response: { ...envelope, master: { mix: { gain_db: 0 }, gain_automation: points } } },
    { index: 1, response: { ...envelope, node_id: "master", slot: 1,
      effect: { effect_id: "compressor", parameters: { ratio: 3 } } } },
    { index: 2, response: failure },
  ] };
  const usage = prompt_tokens => ({ prompt_tokens, completion_tokens: 5 });
  mock.plan([
    ["music_inspect", { view: "summary" }, usage(100_000)],
    ["music_batch", { steps: [write, slot, { ...slot, slot: 999 }] }, usage(40_000)],
    ["music_inspect", { view: "routing" }, usage(10_000)],
  ]);
  // The scripted first packet alone reports 100k input. Use a window that
  // can hold it so this exercises the independent cumulative 180k limit.
  const config = { ...mock.config, contextWindow: 200_000 };
  const configure = invoke => refineWithAgent(root, runtime, process.execPath, config, { revision: 7 },
    { invariants: "", lockedScopes: [] }, "平衡混音", t.signal, invoke, "平衡混音", true);
  const receipts = [summary, batch, { ...envelope, routing }];
  const original = structuredClone(receipts);
  let called = 0;
  assert.equal(await configure(async () => receipts[called++]), "已核对音量平衡。");
  assert.equal(called, 3);
  assert.deepEqual(receipts, original, "compaction only affects model egress");
  const inspected = mock.receipt(0), mixed = mock.receipt(1);
  assert.deepEqual(inspected.routing, routing);
  assert.deepEqual(inspected.mix_buses.sidechains, summary.mix_buses.sidechains);
  assert.deepEqual(inspected.mix_buses.send_automation[0], {
    source_id: "voice", bus_id: "room", point_count: 8192, points: [points[0], points.at(-1)],
  });
  assert.equal(inspected.tracks[0].output_bus, "vocals");
  assert.equal(inspected.tracks[0].automation[0].point_count, 8192);
  assert.equal(inspected.tracks[0].notes, undefined);
  assert.deepEqual(mixed.failed_step_indexes, [2]);
  assert.equal(mixed.steps[0].response.master.gain_automation_point_count, 8192);
  assert.equal(mixed.steps[0].response.candidate_revision, 3);
  assert.deepEqual(mixed.steps[0].response.effect_slots, [
    { node_id: "master", slots: [{ slot: 0, effect_id: "eq" }, { slot: 1, effect_id: "compressor" }] },
    { node_id: "group:vocals", slots: [] },
  ]);
  assert.deepEqual(mixed.steps[1].response, batch.steps[1].response);
  assert.deepEqual(mixed.steps[2].response, failure);
  assert.ok(Buffer.byteLength(JSON.stringify([inspected, mixed])) < 4096);
  for (const [index, request] of mock.requests.entries()) {
    const reminders = request.messages.filter(message => /按下一次请求估算.*混音输入预算接近上限/.test(wireText(message)));
    assert.equal(reminders.length, index >= 2 ? 1 : 0);
    for (const reminder of reminders) {
      assert.match(wireText(reminder), /候选混音.*验峰.*采纳/);
      assert.doesNotMatch(wireText(reminder), /保存/);
    }
  }
  mock.plan([["music_inspect", { view: "summary" }, usage(180_001)]]);
  await assert.rejects(configure(async () => assert.fail("over-budget tool reached candidate")), /input_tokens_exceeded/);
  assert.equal(mock.requests.length, 1);
});

test("mix budget closeout rejects unconfirmed receipts, failed writes and cancellation", async t => {
  const { refineWithAgent } = await import("../src/chat-service.ts");
  const root = await tempDirectory("mix-budget-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const mock = await model(t);
  const write = mix({ master: { gain_db: -4 } });
  const confirmed = { status: "succeeded", candidate_revision: 1, staged: true };
  const run = (invoke, signal = t.signal) => refineWithAgent(root, runtime, process.execPath, mock.config,
    { revision: 7 }, { invariants: "", lockedScopes: [] }, "平衡混音", signal, invoke, "平衡混音", true);

  mock.plan([metered(write, 180_000)]);
  await assert.rejects(run(async () => ({ ...confirmed, staged: false })), /input_tokens_exceeded/);
  assert.equal(mock.requests.length, 1);

  mock.plan([metered(write, 100), metered(write, 179_900)]);
  let calls = 0;
  await assert.rejects(run(async () => ++calls === 1 ? confirmed : { error_code: "invalid_effect_slot" }),
    /input_tokens_exceeded/);
  assert.equal(calls, 2);
  assert.equal(mock.requests.length, 2);

  mock.plan([metered(write, 180_000)]);
  await assert.rejects(run(async () => { throw Error("candidate_step_failed"); }), /candidate_step_failed/);
  assert.equal(mock.requests.length, 1);

  mock.plan([metered(write, 100), metered(["music_skill", {}], 179_900)]);
  await assert.rejects(run(async () => confirmed), /mix_tool_forbidden/);
  assert.equal(mock.requests.length, 2);

  const cancel = new AbortController();
  mock.plan([metered(write, 180_000)]);
  await assert.rejects(run(async () => {
    cancel.abort(Error("cancelled_fixture"));
    return confirmed;
  }, cancel.signal), /cancelled_fixture/);
  assert.equal(mock.requests.length, 1);
});

test("non-mix refinement keeps the Scheme B cache discount and enforces both limits", async t => {
  const { refineWithAgent } = await import("../src/chat-service.ts");
  const root = await tempDirectory("refine-budget-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const mock = await model(t);
  const run = () => refineWithAgent(root, runtime, process.execPath, mock.config, { revision: 7 },
    { invariants: "", lockedScopes: [] }, "核对工程", t.signal, assert.fail);
  for (const [raw, hit, allowed] of [[2_000_000, 1_820_000, true], [2_000_001, 1_900_000, false], [300_000, 119_999, false]]) {
    mock.plan([res => answer(res, "已核对。", { prompt_tokens: raw, completion_tokens: 3,
      prompt_tokens_details: { cached_tokens: hit } })]);
    if (allowed) await run();
    else await assert.rejects(run(), /input_tokens_exceeded/);
    assert.equal(mock.requests.length, 1);
  }
});

test("native mixOnly transactions reject notes, pitch and non-mix edits in a nested batch", { timeout: 30_000 }, async t => {
  const root = await tempDirectory("native-vocal-mix-");
  const binary = path.join(runtime, process.platform === "win32" ? "music-engine.exe" : "music-engine");
  const task_id = randomUUID(), session_generation = randomUUID();
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "ignore"], signal: t.signal,
    env: { ...process.env, MUSIC_TASK_ID: task_id, MUSIC_SESSION_GENERATION: session_generation } });
  const closed = new Promise(resolve => child.once("close", resolve));
  let transportError;
  for (const stream of [child, child.stdin]) stream.on("error", error => { transportError = error.code; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const responses = lines[Symbol.asyncIterator]();
  t.after(async () => {
    lines.close();
    child.stdin.destroy();
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    let deadline;
    try {
      await Promise.race([closed, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(Error("Native mix engine failed to close")), 2000).unref();
      })]);
    } finally {
      clearTimeout(deadline);
      child.unref();
      await tempDirectory.remove(root);
    }
  });
  async function request(op, fields = {}) {
    const request_id = randomUUID();
    child.stdin.write(JSON.stringify({ op, request_id, operation_id: request_id, ...fields }) + "\n");
    const line = await responses.next();
    assert.ok(!line.done, `${op}: engine closed its JSONL stream (${transportError ?? "EOF"})`);
    const result = JSON.parse(line.value);
    assert.equal(result.request_id, request_id);
    return result;
  }
  async function call(op, fields) {
    const response = await request(op, fields);
    assert.equal(response.status, "succeeded", `${op}: ${response.error_code}`);
    return response.result;
  }
  const project = path.join(root, "project");
  await call("create", { path: project, schema_version: "2.0", sample_rate: rate });
  const before = await call("session_summary");
  const disk = await fs.readFile(path.join(project, "project.mproj.json"));
  const binding = { task_id, session_generation, expected_revision: before.revision, project_revision: before.revision };
  for (const forbidden of [
    { op: "midi_edit", notes: [{ pitch: 72, start: 0, length: 1, velocity: 72 }] },
    { op: "mix_set", track_id: "master", pitch_bend: [{ beat: 0, value: 8192 }] },
    { op: "timeline_set", bpm: 90 },
  ]) {
    const { txn_id, state } = await call("txn_begin", { ...binding, mix_only: true });
    assert.equal(state, "ACTIVE");
    const response = await request("batch", { txn_id, candidate_revision: 0, steps: [
      { op: "mix_set", track_id: "master", gain_db: -3 }, { op: "batch", steps: [forbidden] },
    ] });
    assert.equal(response.error_code, "candidate_operation_forbidden", forbidden.op);
    const commit = await request("txn_commit", { ...binding, txn_id, candidate_revision: 0 });
    assert.equal(commit.error_code, "invalid_txn_id");
    assert.deepEqual(await call("session_summary"), before);
    assert.deepEqual(await fs.readFile(path.join(project, "project.mproj.json")), disk);
  }
});

test("vocal intent selects dynamic guidance and the 20 official skill files match the reviewed release", async () => {
  const { VOCAL_MIX_GUIDANCE, vocalMixGuidanceFor } = await import("../../music_agent_core/packages/music-domain/src/composition-guidance.ts");
  const { skillReleases, verifiedSkills } = await import("../scripts/skill-resources.mjs");
  const guidance = "\n\n" + VOCAL_MIX_GUIDANCE;
  for (const text of ["平衡钢琴和贝斯", "只写纯 MIDI 弦乐，不要人声", "无人声", "不带人声", "纯伴奏", "纯 MIDI",
    "no vocal", "without vocals", "instrumental only"])
    assert.equal(vocalMixGuidanceFor(text, [{ kind: "midi", name: "Keys" }]), "", text);
  for (const text of ["给主唱去齿音", "帮我混这份音频", "混一下音频", "mix this audio", "音频混音", "不要人声，混一下音频"])
    assert.equal(vocalMixGuidanceFor(text), guidance, text);
  for (const track of [{ kind: "audio" }, { kind: "midi", name: "Lead Vocal" }])
    assert.equal(vocalMixGuidanceFor("不要人声", [track]), guidance);
  const pins = skillReleases["0.2.5"];
  assert.equal(hash(JSON.stringify(pins, Object.keys(pins).sort())),
    "8d30528ae2f818f31ffe4a075ce43b43cda88c357c7e4d46c74b264135136bac");
  const directory = path.resolve(__dirname, "../../music_agent_core/skills");
  assert.equal((await verifiedSkills(directory, "0.2.5")).size, 20);
});
