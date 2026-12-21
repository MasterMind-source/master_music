const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { answer, invokeTool } = require("./fixtures/model-response.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const runtime = path.resolve(__dirname, "../build/runtime");

async function fixture(t, legacy = false) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const root = await tempDirectory("mixer-");
  if (legacy) {
    await fs.mkdir(path.join(root, "projects/song"), { recursive: true });
    await fs.writeFile(path.join(root, "desktop-project-ref"), "projects/song");
    await fs.copyFile(path.resolve(__dirname, "../../examples/knock-fate-showcase/project/project.mproj.json"),
      path.join(root, "projects/song/project.mproj.json"));
  }
  const task = await openTask(root, runtime, process.execPath);
  t.after(async () => {
    await task.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const project = path.join(root, await fs.readFile(path.join(root, "desktop-project-ref"), "utf8"), "project.mproj.json");
  const disk = async () => JSON.parse(await fs.readFile(project, "utf8"));
  return { root, task, disk, project };
}

test("mixer preserves FX chains, full wet default returns and sends across edits, locks and history", async t => {
  const { task, disk, root } = await fixture(t);
  const { addedTrack: id, revision } = await task.add("keys", "gm.piano");
  const change = async edit => task.mixerEdit(edit, (await task.summary()).revision);
  await task.sendLevel(id, "reverb", -9, revision);
  await change({ target: "return", id: "reverb", gain_db: -4 });
  await change({ target: "return", id: "reverb", effect: { effect_id: "reverb", parameters: { damping: 0.7 } } });
  const state = await task.summary();
  assert.equal(state.mix_buses.returns[1].bus_id, "delay");
  assert.deepEqual(state.mix_buses.returns[0].effects[0].parameters, { blend: 1, damping: 0.7 });
  assert.equal(state.mix_buses.sends[0].gain_db, -9);
  assert.deepEqual((await disk()).mix_buses, state.mix_buses);
  const lock = await task.lockScope({ target: id, start_bar: 0, end_bar: 512, reason: "混音锁" });
  const locks = async () => JSON.parse(await fs.readFile(path.join(root, "music_invariants.json"))).locked_scopes;
  assert.equal((await locks())[0].scope_id, lock.scope_id);
  await assert.rejects(change({ target: "return", id: "reverb", gain_db: -5 }), /locked_scope/);
  await assert.rejects(task.edit("master", "undo", [], state.revision), /locked_scope/);
  await task.unlockScope(lock.scope_id);
  assert.deepEqual(await locks(), []);
  await task.edit("master", "undo", [], state.revision);
  assert.equal((await disk()).mix_buses.returns[0].effects[0].parameters.damping, undefined);
  const slot = (effect_id, parameters) => change({ target: "track", id, effect: { effect_id, parameters } });
  await slot("eq", { band2_q: 2, high_freq: 9200 });
  await slot("compressor", { ratio: 3 });
  await slot("saturation", { drive_db: 7 });
  await slot("eq", { band2_gain: -1 });
  await change({ target: "master", id: "master", effect: { effect_id: "ms_width", parameters: { width: 1.2 } } });
  await change({ target: "master", id: "master", gain_db: -4 });
  const result = await task.summary();
  assert.equal(result.master.mix.gain_db, -4);
  assert.equal(result.master.effects[0].parameters.width, 1.2);
  assert.deepEqual(result.tracks[0].effects.map(e => e.effect_id), ["eq", "compressor", "saturation"]);
  assert.equal(result.tracks[0].effects[0].parameters.band2_q, 2);
  assert.equal(result.tracks[0].effects[0].parameters.band2_gain, -1);
  assert.deepEqual(result.tracks[0].effects, (await disk()).tracks[0].effects);
});

test("legacy 1.0 reopens and accepts base EQ without migration or modern buses", async t => {
  const { task, disk } = await fixture(t, true);
  const state = await task.summary();
  assert.equal(state.schema_version, "1.0");
  await task.mixerEdit({ target: "master", id: "master", effect: { effect_id: "eq",
    parameters: { band3_gain: 1.5 } } }, state.revision);
  const saved = await disk();
  assert.equal(saved.schema_version, "1.0");
  assert.equal(saved.mix_buses, undefined);
  assert.equal(saved.master.effects[0].parameters.band3_gain, 1.5);
  const edited = await task.summary();
  await task.edit("master", "undo", [], edited.revision);
  assert.deepEqual((await task.summary()).master, state.master);
});

test("dedicated mix worker rejects non-mix tools and nested writes, gates true peak, binds A/B to the live head", async t => {
  const { task, disk, root } = await fixture(t);
  const audio = path.join(root, "peak.wav");
  await fs.writeFile(audio, require("./fixtures/reference-audio.cjs").referenceChords());
  const { tracks, revision } = await task.addAudio("peak");
  const track_id = tracks[0].track_id;
  await task.importAudio(track_id, audio, 0, revision);
  const reference = await task.readReference(audio);
  const initial = await task.summary(), original = await disk();
  const tmp = await fs.realpath(require("node:os").tmpdir());
  const hash = data => require("node:crypto").createHash("sha256").update(data).digest("hex");
  const prefix = "master-mix-" + hash(root).slice(0, 24) + "-";
  const directories = (await fs.readdir(tmp)).filter(name => name.startsWith(prefix));
  assert.equal(directories.length, 1);
  const directory = path.join(tmp, directories[0]);
  if (process.platform !== "win32") assert.equal((await fs.stat(directory)).mode & 0o077, 0);
  const files = async () => (await fs.readdir(directory)).filter(f => f.endsWith(".wav"));
  const memory = path.join(root, "music_invariants.json");
  const invariants = await fs.readFile(memory);
  const history = () => fs.readFile(path.join(root, "desktop-chat.json")).catch(e => { if (e.code !== "ENOENT") throw e; });
  const frozen = await history();
  let requests, steps;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const next = steps[requests.length];
    requests.push(body);
    if (next) invokeTool(res, "step-" + requests.length, ...next);
    else answer(res, "完成");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const config = { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", modelId: "mix-test" };
  const media = new (require("../dist/media.js").PreviewMedia)();
  t.after(() => media.clear());
  const run = (...calls) => {
    requests = [];
    steps = calls;
    return task.optimizeMix(config, "$clean-mixing-spatial 低频收紧、声像更自然", initial.revision, AbortSignal.timeout(60000),
      (a, b) => media.issueMix(a, b, "song"), { targetTrackIds: [track_id], referenceTrack: reference.reference_id });
  };
  const gain = ["music_mix", { action: "update", track_id, volume_db: -9 }];
  for (const [tool, params] of [
    ["music_arrange", { action: "edit_midi", track_id }],
    ["music_sound", { action: "bind", track_id, preset_id: "gm.piano" }],
    ["music_project", { action: "set_timeline", bpm: 81 }],
  ]) {
    await assert.rejects(run(gain, [tool, params]), /mix_tool_forbidden/);
    await assert.rejects(run(["music_batch", { steps: [{ op: "music_mix", ...gain[1] },
      { tool: "music_batch", arguments: { steps: [{ name: tool, args: params }] } }] }]), /mix_tool_forbidden/);
    assert.deepEqual(await task.summary(), initial);
  }
  await assert.rejects(run(["music_mix", { action: "update", track_id,
    automation: [{ parameter: "cc", controller: 64, points: [] }] }]), /mix_tool_forbidden/);
  await assert.rejects(run(["music_batch", { steps: [{ op: "music_mix", tool: "music_sound", ...gain[1] }] }]), /mix_tool_forbidden/);
  const discarded = await run(gain);
  assert.match(JSON.stringify(requests[0].messages), /target_track_ids/);
  assert.match(JSON.stringify(requests[0].messages), /reference_audio/);
  assert.ok((await files()).length);
  const bars = await task.previewMix(discarded, { start_bar: 0, end_bar: 1 });
  assert.equal(bars.tail_samples, 0);
  assert.equal(bars.end_samples, 96000);
  await task.discardMix(bars);
  assert.equal(media.status(discarded.after_audio, "song"), "preview_expired");
  assert.deepEqual(await files(), []);
  assert.deepEqual(await disk(), original);
  assert.equal((await fs.readdir(root)).some(f => f.startsWith(".applied-mix-")), false);
  const hot = await run(["music_mix", { action: "mix_composite", master: { gain_db: 6 },
    tracks: [{ track_id, mix: { gain_db: 6 } }] }]);
  assert.equal(hot.state, "ACTIVE");
  assert.ok(hot.after.true_peak_dbtp >= -0.3);
  await assert.rejects(task.applyMix(hot), /true_peak_rejected/);
  assert.deepEqual(await disk(), original);
  assert.deepEqual(await task.summary(), initial);
  assert.deepEqual(await files(), []);
  assert.equal(task.getSyncState().diskReopenRequired, false);
  assert.ok(!(await fs.readdir(root)).includes(".pending-project-group.json"));
  const invalid = ["music_mix", { action: "mix_composite", master: { gain_db: 12 } }];
  await assert.rejects(run(invalid, invalid, invalid), /candidate_retry_exhausted/);
  assert.deepEqual(await disk(), original);
  const draft = await run(["music_skill", { action: "load", skill_id: "clean-mixing-spatial" }],
    invalid, ["music_batch", { session_id: "model", steps: [{ op: "music_inspect", view: "summary" },
      { op: "music_mix", track_id, session_id: "also-wrong", gain_db: -9 }] }]);
  assert.match(JSON.stringify(requests[2].messages.at(-1)), /field_path.*master.*gain_db/);
  assert.deepEqual(requests[0].tools.map(t => t.function.name).sort(), ["music_batch","music_inspect","music_mix","music_skill"]);
  assert.match(JSON.stringify(requests[0].messages), /从听到的问题决定是否调整/);
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /从听到的问题决定是否调整/);
  assert.equal(draft.state, "ACTIVE");
  assert.deepEqual(await disk(), original);
  const publish = (a, b) => media.issueMix(a, b, "song");
  assert.equal(hash(Buffer.from(await media.fetch(new Request(draft.after_audio)).arrayBuffer())), draft.audio_digest);
  assert.deepEqual(task.getSyncState().pendingMix, { txn_id: draft.txn_id, candidate_revision: draft.candidate_revision,
    audio_digest: draft.audio_digest });
  for (const patch of [{ txn_id: "forged" }, { candidate_revision: 999 }, { audio_digest: "bad" }])
    await assert.rejects(task.previewMix({ ...draft, ...patch }), /stale_mix_preview/);
  await assert.rejects(task.previewMix(draft, { start_beat: 2, end_beat: 2 }), /invalid_range/);
  await assert.rejects(task.previewMix(draft, { start_beat: 0, end_beat: 1, path: "outside" }), /invalid_range/);
  const replay = await task.previewMix(draft, undefined, publish);
  assert.equal(replay.audio_digest, draft.audio_digest);
  const baselineWav = Buffer.from(await media.fetch(new Request(replay.before_audio)).arrayBuffer());
  const loop = await task.previewMix(draft, { start_beat: 1, end_beat: 2 }, publish);
  assert.equal(loop.tail_samples, 0);
  assert.ok(loop.start_samples > 0);
  assert.ok(loop.loop);
  const responseA = media.fetch(new Request(loop.before_audio, { headers: { Origin: "null" } }));
  assert.equal(responseA.headers.get("access-control-allow-origin"), "null");
  const sliceA = Buffer.from(await responseA.arrayBuffer());
  const stride = baselineWav.readUInt16LE(32);
  assert.deepEqual(sliceA.subarray(44), baselineWav.subarray(44 + stride * loop.start_samples, 44 + stride * loop.end_samples));
  assert.equal(sliceA.length, (await media.fetch(new Request(loop.after_audio)).arrayBuffer()).byteLength);
  assert.deepEqual(loop.alignment, draft.alignment);
  await assert.rejects(task.applyMix(draft), /stale_mix_preview/);
  const mix = await task.applyMix(loop, publish);
  assert.ok(mix.group_id);
  assert.equal(mix.state, "COMMITTED");
  assert.deepEqual(await files(), []);
  assert.deepEqual(await history(), frozen);
  assert.deepEqual(await fs.readFile(memory), invariants);
  const operation = (await task.summary()).commit_identity.operation_id;
  const event = JSON.parse(await fs.readFile(path.join(root, ".applied-mix-" + operation + ".json")));
  assert.equal(event.operation_id, operation);
  assert.equal(event.after.true_peak_dbtp, draft.after.true_peak_dbtp);
  assert.equal(event.before.integrated_lufs, draft.before.integrated_lufs);
  assert.match(JSON.stringify(event.summary), /-9 dB/);
  assert.equal(mix.before.render_tail_mode, "natural_tail");
  assert.equal(mix.after.render_tail_mode, "natural_tail");
  assert.ok(mix.after.true_peak_dbtp < -0.3);
  assert.ok(mix.after.integrated_lufs < mix.before.integrated_lufs);
  assert.deepEqual(mix.alignment, { enabled: true, target_lufs: mix.after.integrated_lufs,
    before_gain_db: mix.after.integrated_lufs - mix.before.integrated_lufs, after_gain_db: 0 });
  assert.notEqual(mix.before_audio, mix.after_audio);
  const wav = async url => Buffer.from(await media.fetch(new Request(url)).arrayBuffer());
  const before = await wav(mix.before_audio), after = await wav(mix.after_audio);
  assert.equal(before.toString("ascii", 0, 4), "RIFF");
  assert.equal(after.toString("ascii", 0, 4), "RIFF");
  assert.notDeepEqual(before, after);
  assert.deepEqual((await fs.readdir(root, { recursive: true })).filter(s => /mix-meter-|mix-preview-/.test(s)), []);
  assert.equal(media.status(mix.before_audio, "other"), "preview_expired");
  media.issue(after, "song");
  assert.equal(media.status(mix.before_audio, "song"), "ready");
  media.issue(after, "song");
  assert.equal(media.status(mix.before_audio, "song"), "preview_expired");
  assert.equal(media.status(mix.after_audio, "song"), "ready");
  assert.deepEqual(await media.monoCheck(mix.before_audio, "song"), { status: "preview_expired" });
  media.issue(after, "song");
  assert.equal(media.status(mix.after_audio, "song"), "preview_expired");
  const signed = task.resignMix(publish);
  assert.deepEqual(await wav(signed.before_audio), before);
  assert.deepEqual(await wav(signed.after_audio), after);
  const now = Date.now;
  try {
    Date.now = () => now() + 3_600_001;
    assert.equal(media.status(signed.before_audio, "song"), "preview_expired");
    assert.equal(media.status(signed.after_audio, "song"), "preview_expired");
  } finally { Date.now = now; }
  assert.deepEqual(await wav(task.resignMix(publish).before_audio), before);
  assert.equal((await task.summary()).edit_history.undo_group_id, mix.group_id);
  await assert.rejects(task.edit("", "undo", [], mix.revision, "a".repeat(64)), /history_group_mismatch/);
  const back = await task.edit("", "undo", [], mix.revision, mix.group_id);
  assert.equal((await task.summary()).edit_history.redo_group_id, mix.group_id);
  await assert.rejects(task.edit("", "redo", [], mix.revision, mix.group_id), /stale_expected_revision/);
  const again = await task.edit("", "redo", [], back.revision, mix.group_id);
  assert.ok(again.revision > back.revision);
  const edited = await task.gain(track_id, -7, again.revision);
  await assert.rejects(task.edit("", "undo", [], edited.revision, mix.group_id), /history_group_mismatch/);
  const refreshed = await task.refreshMix(edited.revision, publish);
  assert.deepEqual(await wav(refreshed.before_audio), before);
  assert.deepEqual(refreshed.before, mix.before);
  assert.notDeepEqual(await wav(refreshed.after_audio), after);
  assert.ok(refreshed.after.integrated_lufs > mix.after.integrated_lufs);
  requests = [];
  steps = [];
  await task.chat("聊聊上次的混音", config, () => {});
  assert.match(JSON.stringify(requests[0].messages), /applied_mix/);
  assert.ok(JSON.stringify(requests[0].messages).includes(event.operation_id));
  assert.doesNotMatch(String(await history()), /applied_mix|低频收紧/);
  assert.doesNotMatch(String(await fs.readFile(memory)), /applied_mix|低频收紧/);
  requests = [];
  await task.chat("继续聊", config, () => {});
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /applied_mix/);
  await task.close();
  await assert.rejects(fs.stat(directory), { code: "ENOENT" });
  const abandoned = await fs.mkdtemp(path.join(tmp, prefix + "99999999-"));
  await fs.writeFile(path.join(abandoned, "leftover.wav"), "obsolete");
  const { openTask } = await import("../build/runtime/session.mjs");
  const reopened = await openTask(root, runtime, process.execPath);
  try { await assert.rejects(fs.stat(abandoned), { code: "ENOENT" }); }
  finally { await reopened.close(); }
});

test("mix preflight cancels before staging, keeps roles and memory private, and publishes only measured changes", async t => {
  const { task, root } = await fixture(t);
  const { createSkillStore, openTask } = await import("../build/runtime/session.mjs");
  const previous = process.env.MASTER_MUSIC_SKILLS_DIR;
  const user = path.join(root, "user-skills");
  process.env.MASTER_MUSIC_SKILLS_DIR = user;
  t.after(() => {
    if (previous === undefined) delete process.env.MASTER_MUSIC_SKILLS_DIR;
    else process.env.MASTER_MUSIC_SKILLS_DIR = previous;
  });
  const skill = "clean-mixing-spatial";
  const store = createSkillStore(path.join(runtime, "skills"), root, user);
  const audio = path.join(root, "drums.wav");
  await fs.writeFile(audio, require("./fixtures/reference-audio.cjs").referenceChords());
  const { tracks, revision } = await task.addAudio("drums");
  const track_id = tracks[0].track_id;
  await task.importAudio(track_id, audio, 0, revision);
  await task.sendLevel(track_id, "reverb", -12, (await task.summary()).revision);
  await task.mixerEdit({ target: "master", id: "master", effect: { effect_id: "limiter" } }, (await task.summary()).revision);
  let source = await task.summary();
  const memory = path.join(root, "music_invariants.json");
  const read = async () => [(await fs.stat(memory, { bigint: true })).mtimeNs, await fs.readFile(memory, "utf8")];
  const clean = async () => {
    assert.deepEqual(await fs.readdir(path.join(root, ".tmp_stem_audit")), []);
    assert.deepEqual(await fs.readdir(path.join(root, ".tmp/export-cancel")), []);
    assert.deepEqual((await fs.readdir(root, { recursive: true })).filter(file =>
      /mix-meter-|pending-project-group/.test(file)), []);
  };
  let requests = [], steps = [], reply = "为了留出瞬态空间，降低鼓组输入增益。";
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    const next = steps.shift();
    if (next) invokeTool(res, "op-" + requests.length, ...next);
    else answer(res, reply);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const config = { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    modelId: "mix-test", ptc: true, skills: [{ name: skill, body: "legacy-secret" }] };
  const run = (calls = [], signal = AbortSignal.timeout(60000)) => {
    requests = [];
    steps = calls;
    return task.optimizeMix(config, "请保留鼓组瞬态", source.revision, signal);
  };
  const prompt = () => JSON.stringify(requests[0].messages);
  const initial = await read();
  const cancel = new AbortController();
  const folder = path.join(root, ".tmp_stem_audit");
  await fs.mkdir(folder, { recursive: true });
  const watcher = require("node:fs").watch(folder, (_, file) => {
    if (file?.startsWith("audit-")) cancel.abort(Error("stop_audit"));
  });
  try {
    await assert.rejects(run([], cancel.signal), /stop_audit/);
  } finally { watcher.close(); }
  await clean();
  await assert.rejects(run([], AbortSignal.timeout(1)), { name: "TimeoutError" });
  assert.equal(requests.length, 0);
  await clean();
  assert.deepEqual(await read(), initial);

  const bad = { op: "music_mix", action: "mix_composite",
    master: { effects: [{ effect_id: "compressor", parameters: { blend: 1.1 } }] } };
  await assert.rejects(run([["music_batch", { steps: [{ op: "music_batch", steps: [bad] }] }]]),
    /steps\[0\]\.steps\[0\] effect_parameter_range master\.effects\.0\.parameters\.blend/);
  assert.deepEqual(await read(), initial);
  const lock = await task.lockScope({ target: track_id, start_bar: 0, end_bar: 512, reason: "LOCK_PRIVATE" });
  const locked = await read();
  for (const patch of [
    { master: { gain_db: -9 } },
    { returns: [{ bus_id: "reverb", effects: [], gain_db: -9 }] },
    { tracks: [{ track_id, mix: { input_trim_db: -1 } }] },
  ]) {
    await assert.rejects(run([["music_mix", { action: "mix_composite", ...patch }]]), error => {
      assert.match(error.message, /locked_scope/);
      if (patch.returns) assert.deepEqual(error.details,
        { conflict_kind: "shared_return", bus_id: "reverb", locked_track_ids: [track_id] });
      return true;
    });
    assert.equal(requests.length, 1, "locked edits must not retry automatically");
    assert.deepEqual(await read(), locked);
  }
  const noop = await run();
  assert.ok(noop.no_op);
  assert.equal(noop.group_id, undefined);
  assert.equal(noop.revision, source.revision);
  assert.equal(noop.reason_source, "host");
  assert.deepEqual(noop.changes, []);
  assert.deepEqual(noop.touched_track_ids, []);
  assert.deepEqual(noop.locked_track_ids, [track_id]);
  assert.match(noop.limitations.join(" "), /锁轨.*单轨鼓组/);
  assert.deepEqual(await read(), locked);
  assert.match(prompt(), /locked_track_ids/);
  assert.match(prompt(), /protected_routes/);
  assert.doesNotMatch(prompt(), /LOCK_PRIVATE|repair_pending|legacy-secret/);
  await task.unlockScope(lock.scope_id);
  const unlocked = await read();
  store.setMode(skill, "off");
  await run();
  assert.doesNotMatch(prompt(), /先理清增益分级|legacy-secret|\$clean-mixing-spatial/);
  store.setMode(skill, "auto");
  const external = path.join(user, skill, "SKILL.md");
  await fs.mkdir(path.dirname(external), { recursive: true });
  await fs.writeFile(external, (await fs.readFile(path.join(runtime, "skills", skill, "SKILL.md"), "utf8")) + "\nEXTERNAL_SECRET");
  assert.equal(store.get(skill).source, "user");
  await run();
  assert.doesNotMatch(prompt(), /先理清增益分级|EXTERNAL_SECRET|legacy-secret|\$clean-mixing-spatial/);
  await fs.rm(path.dirname(external), { recursive: true });
  assert.deepEqual(await read(), unlocked);

  const result = await task.applyMix(await run([["music_inspect", { view: "summary" }], ["music_mix", { action: "mix_composite",
    tracks: [{ track_id, mix: { input_trim_db: -2, gain_db: -5, pan: 0.2 },
      effects: [{ effect_id: "compressor", parameters: { blend: 0.5 } }] }],
    sends: [{ track_id, bus_id: "reverb", gain_db: -15 }],
    returns: [{ bus_id: "reverb", effects: [{ effect_id: "reverb", parameters: { blend: 1, damping: 0.5 } }],
      gain_db: -4, pan: -0.1 }],
    master: { gain_db: -4, effects: [{ effect_id: "limiter", parameters: { drive_db: 1 } }] },
  }]]));
  assert.deepEqual(await read(), unlocked);
  assert.match(prompt(), /先理清增益分级/);
  for (const key of ["stem_audit", "zero_tail", "spectrum_bands_dbfs", "spectral_tilt_db", "gr_stats", "locked_track_ids",
    "input_trim_db", "请保留鼓组瞬态", "phase_correlation", "crest_factor_db", "omitted_count"]) assert.ok(prompt().includes(key), key);
  assert.doesNotMatch(prompt(), /target_relative_rms_db|balance_option|suggested_mix_deltas|policy_id|repair_pending|legacy-secret/);
  assert.equal(task.getSyncState().revision, result.revision);
  assert.equal(task.getSyncState().resumePoint.revision, result.revision);
  assert.deepEqual(result.touched_track_ids, [track_id]);
  assert.equal(result.reason, reply);
  assert.equal(result.reason_source, "model");
  assert.deepEqual(result.limitations, ["单轨鼓组只能整体调整，无法单独处理其中的鼓件。"]);
  const changed = (target, field) => result.changes.find(c => c.target === target && c.field === field);
  assert.equal(changed("track", "input_trim_db").after, -2);
  assert.equal(changed("track", "effects").after[0].parameters.blend, 0.5);
  assert.equal(changed("track", "sends").before[0].gain_db, -12);
  assert.equal(changed("track", "sends").after[0].gain_db, -15);
  assert.equal(changed("return", "volume_db").after, -4);
  assert.equal(changed("return", "effects").after[0].parameters.damping, 0.5);
  assert.equal(changed("master", "volume_db").after, -4);
  assert.equal(changed("master", "effects").after[0].parameters.drive_db, 1);
  assert.equal(result.before.render_tail_mode, "natural_tail");
  assert.equal(result.after.render_tail_mode, "natural_tail");
  assert.ok(result.before.gr_stats.some(r => r.effect_id === "limiter"));
  assert.ok(result.after.gr_stats.some(r => r.effect_id === "compressor"));
  await clean();
  source = await task.summary();
  reply = "  ";
  const fallback = await task.applyMix(await run([["music_mix", { action: "update", track_id, input_trim_db: -3 }]]));
  assert.equal(fallback.reason_source, "host");
  assert.match(fallback.reason, /输入增益/);
  await task.close();
  const reopened = await openTask(root, runtime, process.execPath);
  try {
    assert.equal((await reopened.summary()).tracks[0].mix.input_trim_db, -3);
  } finally { await reopened.close(); }
});

test("mix publication freezes on receipt failure without rewriting invariants and reopens from the confirmed identity", async t => {
  const { task, root } = await fixture(t);
  const audio = path.join(root, "audio.wav");
  await fs.writeFile(audio, require("./fixtures/reference-audio.cjs").referenceChords());
  const { tracks, revision } = await task.addAudio("keys");
  const track_id = tracks[0].track_id;
  await task.importAudio(track_id, audio, 0, revision);
  const state = await task.summary();
  const memory = path.join(root, "music_invariants.json");
  const original = await fs.readFile(memory, "utf8");
  const modified = (await fs.stat(memory, { bigint: true })).mtimeNs;
  let calls = 0;
  const server = createServer(async (req, res) => {
    for await (const _ of req) { /* consume request */ }
    if (calls++ === 0) invokeTool(res, "gain", "music_mix", { action: "update", track_id, volume_db: -8 });
    else answer(res, "降低推子，让出空间。");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const receipt = path.join(root, ".mix-commit.json");
  await fs.mkdir(receipt);
  const config = { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    modelId: "mix-recovery" };
  await assert.rejects(task.applyMix(await task.optimizeMix(config, "调整电平", state.revision, AbortSignal.timeout(60000))), /recovery_required/);
  assert.equal(task.getSyncState().diskReopenRequired, true);
  await assert.rejects(task.beginCandidate(), /recovery_required/);
  await assert.rejects(task.lockScope({ target: "all", start_bar: 0, end_bar: 4, reason: "frozen" }), /recovery_required/);
  assert.equal(await fs.readFile(memory, "utf8"), original);
  assert.equal((await fs.stat(memory, { bigint: true })).mtimeNs, modified);
  await fs.rmdir(receipt);
  const restored = await task.reopen();
  assert.equal(restored.tracks[0].mix.volume_db, -8);
  assert.equal(task.getSyncState().diskReopenRequired, false);
  assert.equal(calls, 2);
  assert.equal(JSON.parse(await fs.readFile(receipt, "utf8")).group_id, restored.commit_identity.group_id);
  await assert.rejects(fs.stat(path.join(root, ".pending-project-group.json")), { code: "ENOENT" });
});

test("indexed FX edits enforce post-fader limiters and remove a compressor and its key in one history step", async t => {
  const { task, disk } = await fixture(t);
  const { addedTrack: id } = await task.add("bass", "gm.piano");
  const { addedTrack: source_id } = await task.add("kick", "gm.piano");
  const channel = { target: "track", id };
  const bus = { target: "return", id: "reverb" };
  const change = async (patch, target = channel) => task.mixerEdit({ ...target, ...patch }, (await task.summary()).revision);
  const add = (effect_id, parameters) => change({ action: "add", effect: { effect_id, parameters } });
  const chain = async () => (await task.summary()).tracks.find(t => t.track_id === id).effects;
  const ids = async () => (await chain()).map(f => f.effect_id);
  await change({ action: "trim", input_trim_db: 24 });
  assert.equal((await task.summary()).tracks[0].mix.input_trim_db, 24);
  await change({ action: "trim", input_trim_db: -24 });
  await change({ action: "pan", pan: -0.5 }, bus);
  await change({ action: "mute", mute: true }, bus);
  const ret = (await disk()).mix_buses.returns[0];
  assert.equal(ret.pan, -0.5);
  assert.equal(ret.mute, true);
  assert.equal(ret.effects[0].parameters.blend, 1);
  await add("limiter");
  const chorus = { rate_hz: 1.5, depth_ms: 8, feedback: 0.3, width: 0.6, blend: 0.45 };
  await add("chorus", chorus);
  await add("delay", { hp_hz: 120, lp_hz: 9100 });
  await add("compressor", { blend: 0.25 });
  await change({ action: "parameters", index: 1, parameters: { lp_freq: 7500, feedback: 0.35 } });
  await change({ action: "parameters", index: 2, parameters: { blend: 0.75 } });
  await change({ action: "move", index: 1, direction: "up" });
  assert.deepEqual(await ids(), ["delay", "chorus", "compressor", "limiter"]);
  await change({ action: "move", index: 0, direction: "down" });
  await change({ action: "bypass", index: 0, bypassed: true });
  const fx = await chain();
  assert.equal(fx[0].bypassed, true);
  for (const [k, v] of Object.entries(chorus)) assert.equal(fx[0].parameters[k], v);
  assert.equal(fx[1].parameters.hp_freq, 120);
  assert.equal(fx[1].parameters.lp_freq, 7500);
  assert.equal(fx[2].parameters.blend, 0.75);
  await change({ action: "bypass", index: 0, bypassed: false });
  assert.equal((await chain())[0].bypassed, false);
  await change({ action: "add", effect: { effect_id: "compressor" } }, bus);
  await change({ action: "sidechain", source_id }, bus);
  await change({ action: "sidechain", source_id });
  await change({ action: "sidechain", source_id: null });
  await change({ action: "sidechain", source_id });
  const state = await task.summary();
  const routes = [{ target_id: bus.id, source_id }, { target_id: id, source_id }];
  assert.deepEqual(state.mix_buses.sidechains, routes);
  for (const edit of [
    { action: "trim", input_trim_db: 24.01 }, { action: "trim", input_trim_db: NaN },
    { action: "move", index: 3, direction: "up" }, { action: "move", index: 2, direction: "down" },
    { action: "add", index: 1, effect: { effect_id: "limiter" } },
    { action: "add", index: 4, effect: { effect_id: "eq" } },
    { action: "parameters", index: 2, parameters: { blend: 1.01 } },
    { action: "parameters", index: 1, parameters: { hp_hz: -1 } },
    { action: "parameters", index: 0, parameters: { depth_ms: 11 } },
    { action: "parameters", index: 0, parameters: { bad: 0 } },
    { action: "sidechain", source_id: id }, { action: "sidechain", source_id: "unknown" },
    { action: "remove", index: 9 }, { action: "remove", index: 0, gain_db: 2 },
  ]) await assert.rejects(change(edit));
  for (const target of [bus, { target: "master", id: "master" }])
    await assert.rejects(change({ action: "trim", input_trim_db: 1 }, target));
  await assert.rejects(change({ action: "pan", pan: 2 }, bus));
  await assert.rejects(change({ action: "mute", mute: 1 }, bus));
  assert.deepEqual(await task.summary(), state);
  await change({ action: "remove", index: 2 });
  const saved = await task.summary();
  assert.equal(saved.revision, state.revision + 2); // one desktop_edit and one save
  assert.deepEqual(await ids(), ["chorus", "delay", "limiter"]);
  assert.deepEqual((await disk()).mix_buses.sidechains, [routes[0]]);
  await task.edit(id, "undo", [], saved.revision);
  assert.deepEqual((await task.summary()).mix_buses.sidechains, routes);
  assert.deepEqual(await ids(), ["chorus", "delay", "compressor", "limiter"]);
});

test("mono of the current render averages both channels without touching project, revision or undo history", async t => {
  const { task, project, root } = await fixture(t);
  const wav = path.join(root, "input.wav");
  await fs.writeFile(wav, require("./fixtures/reference-audio.cjs").referenceChords());
  const { tracks, revision } = await task.addAudio("source");
  await task.importAudio(tracks[0].track_id, wav, 0, revision);
  await task.pan(tracks[0].track_id, -0.75, (await task.summary()).revision);
  const media = new (require("../dist/media.js").PreviewMedia)();
  t.after(() => media.clear());
  const { bytes } = await task.renderPreview(0, 1);
  const url = media.issue(bytes, "song");
  const snapshot = async () => [await fs.readFile(project), (await fs.stat(project, { bigint: true })).mtimeNs, await task.summary()];
  const original = await snapshot();
  const stereo = Buffer.from(bytes);
  const result = await media.monoCheck(url, "song");
  assert.equal(result.status, "ready");
  const mono = Buffer.from(await media.fetch(new Request(result.url)).arrayBuffer());
  assert.equal(mono.readUInt16LE(22), 1);
  assert.equal(mono.readUInt32LE(40), (stereo.length - 44) / 2);
  assert.equal(mono.length, 44 + (stereo.length - 44) / 2);
  let different = false;
  for (let i = 44, j = 44; i < stereo.length; i += 8, j += 4) {
    const left = stereo.readFloatLE(i), right = stereo.readFloatLE(i + 4);
    if (left !== right) different = true;
    assert.equal(mono.readFloatLE(j), Math.fround((left + right) * 0.5));
  }
  assert.ok(different);
  assert.deepEqual(stereo, Buffer.from(bytes));
  assert.deepEqual(await snapshot(), original);
});

test("file-backed PCM16 mono crosses block boundaries, removes scratch files and observes the one-hour expiry", async t => {
  const { PreviewFile } = require("../dist/preview-file.js");
  const { PreviewMedia } = require("../dist/media.js");
  const media = new PreviewMedia();
  const dir = await tempDirectory("mono-test-");
  t.after(async () => {
    media.clear();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const wav = require("./fixtures/reference-audio.cjs").referenceChords();
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(22050 * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeInt16LE(27000, 44);
  wav.writeInt16LE(-27000, 46);
  const pathName = path.join(dir, "pcm.wav");
  await fs.writeFile(pathName, wav);
  const source = new PreviewFile(await fs.open(pathName, "r"), wav.length);
  const url = media.issue(source, "song");
  source.release();
  const scratch = async () => (await fs.readdir(path.dirname(dir))).filter(n => n.startsWith("music-mono-"));
  const files = await scratch();
  assert.deepEqual(await media.monoCheck(url, "other"), { status: "preview_expired" });
  const { url: mono } = await media.monoCheck(url, "song");
  assert.deepEqual(await scratch(), files);
  const output = Buffer.from(await media.fetch(new Request(mono)).arrayBuffer());
  assert.equal(output.readInt16LE(44), 0);
  for (let i = 44, j = 44; i < wav.length; i += 4, j += 2) {
    assert.equal(output.readInt16LE(j), Math.round((wav.readInt16LE(i) + wav.readInt16LE(i + 2)) / 2) || 0);
  }
  await assert.rejects(media.monoCheck(mono, "song"), /invalid_preview_wav/);
  const future = Date.now() + 3600000;
  t.mock.method(Date, "now", () => future);
  assert.equal(media.status(url, "song"), "preview_expired");
  assert.deepEqual(await media.monoCheck(mono, "song"), { status: "preview_expired" });
  assert.equal(media.fetch(new Request(mono)).status, 404);
});

test("channel strips receive offline stem loudness and per-slot GR without changing the mix", async t => {
  const { task, root, disk } = await fixture(t);
  const wav = path.join(root, "meter.wav");
  await fs.writeFile(wav, require("./fixtures/reference-audio.cjs").referenceChords());
  const { tracks, revision } = await task.addAudio("meter");
  const id = tracks[0].track_id;
  await task.importAudio(id, wav, 0, revision);
  for (const threshold of [-25, -18]) {
    await task.mixerEdit({ target: "track", id, action: "add",
      effect: { effect_id: "compressor", parameters: { threshold, blend: 0.65 } } }, (await task.summary()).revision);
  }
  const before = await task.summary(), saved = await disk();
  for (const target of [id, undefined]) {
    const { meter, revision } = await task.renderPreview(0, 1, target);
    assert.equal(revision, before.revision);
    assert.ok(Number.isFinite(meter?.integrated_lufs));
    assert.ok(Number.isFinite(meter?.true_peak_dbtp));
    const stats = meter.gr_stats.filter(row => row.node_id === id && row.effect_id === "compressor");
    assert.deepEqual(stats.map(row => row.slot), [0, 1]);
    assert.ok(stats.every(row => Number.isFinite(row.avg_gr_db) && row.peak_gr_db >= row.avg_gr_db));
  }
  assert.deepEqual(await task.summary(), before);
  assert.deepEqual(await disk(), saved);
});

test("chat exposes measured headroom and final WAV, MP3, FLAC and AAC are independently metered", async t => {
  const { root, task, disk } = await fixture(t);
  const file = path.join(root, "signal.wav");
  await fs.writeFile(file, require("./fixtures/reference-audio.cjs").referenceChords());
  const { tracks, revision } = await task.addAudio("voice");
  const track_id = tracks[0].track_id;
  await task.importAudio(track_id, file, 0, revision);
  const { addedTrack: piano } = await task.add("钢琴", "gm.piano");
  await task.appendNote(piano, 62, 0, 1, 72, (await task.summary()).revision);
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    if (requests.length === 1) invokeTool(res, "hot", "music_mix", { action: "mix_composite",
      master: { gain_db: 6 }, tracks: [{ track_id, mix: { gain_db: 6 } }] });
    else answer(res, "已调整。");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const config = { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", modelId: "mix-test" };
  const deltas = [];
  const reply = await task.chat("调整音轨和主输出的增益", config, s => deltas.push(s));
  assert.match(reply, /真峰值.*dBTP.*未自动衰减/);
  assert.equal(deltas.join(""), reply);
  assert.match(JSON.stringify(requests[1].messages), /suggested_master_trim_db/);
  const outcome = JSON.parse(await fs.readFile(path.join(root, "desktop-chat.json"))).lastTurnOutcome;
  assert.equal(outcome.true_peak_warning, "master_clipping");
  const before = await disk();
  const unchanged = await task.summary();
  assert.equal(unchanged.tracks.at(-1).note_count, 1);
  assert.equal(before.master.gain_db, 6);
  for (const trim of [-121, 1, NaN, Infinity, "0"])
    await assert.rejects(task.exportFiles("wav", root, 0, 5, undefined, undefined, undefined, undefined, undefined,
      undefined, trim), /invalid_master_trim_db/);
  const { TruePeakMeter } = await import("../../music_integration/packages/core/true-peak.ts");
  assert.ok(Math.abs(outcome.suggested_master_trim_db + 0.4 + outcome.true_peak_dbtp) < 1e-6);
  const published = async () => (await fs.readdir(root)).filter(name => /^(Master Music|\.master-export-)/.test(name)).sort();
  for (const format of ["wav", "mp3", "flac", "m4a"]) {
    const prior = await published();
    await assert.rejects(task.exportFiles(format, root, 0, 5), error => {
      assert.equal(error.code, "true_peak_rejected");
      assert.equal(error.details.reason, "true_peak_exceeded");
      assert.ok(error.details.true_peak_dbtp >= -0.3);
      if (format === "wav") assert.ok(Math.abs(error.details.true_peak_dbtp - outcome.true_peak_dbtp) < 1e-6);
      return true;
    });
    assert.deepEqual(await published(), prior);
    const safe = await task.exportFiles(format, root, 0, 5, undefined, undefined, undefined, undefined, undefined,
      undefined, outcome.suggested_master_trim_db);
    assert.ok(safe.master_trim_db <= outcome.suggested_master_trim_db);
    const manifest = JSON.parse(await fs.readFile(path.join(root, safe.folder, "manifest.json"), "utf8"));
    assert.deepEqual(manifest.peak_gate, safe.peak_gate);
    assert.ok(manifest.peak_gate.true_peak_dbtp < -0.3);
    assert.equal(manifest.files[0].true_peak_dbtp, safe.true_peak_dbtp);
    assert.equal(safe.true_peak_warning, undefined);
    const copy = require("node:child_process").execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-i",
      path.join(root, safe.folder, "混音." + format), "-map", "0:a:0", "-f", "f32le", "-"], { maxBuffer: 8 * 1024 * 1024 });
    const checked = new TruePeakMeter(48000);
    for (let i = 0; i < copy.length; i += 8) checked.add(copy.readFloatLE(i), copy.readFloatLE(i + 4));
    assert.equal(safe.true_peak_dbtp, checked.finish().true_peak_dbtp);
    assert.ok(safe.true_peak_dbtp < -0.3);
    t.diagnostic(format + " " + outcome.true_peak_dbtp.toFixed(4) + " → " + safe.true_peak_dbtp.toFixed(4) + " dBTP");
  }
  assert.deepEqual(await disk(), before);
  assert.deepEqual(await task.summary(), unchanged);
});
