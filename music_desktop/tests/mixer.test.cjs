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
  return { root, task, disk };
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
  const initial = await task.summary(), original = await disk();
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
  const run = (...calls) => {
    requests = [];
    steps = calls;
    return task.optimizeMix(config, "$clean-mixing-spatial 低频收紧、声像更自然", initial.revision, AbortSignal.timeout(20000));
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
  await assert.rejects(run(["music_mix", { action: "mix_composite", master: { gain_db: 6 },
    tracks: [{ track_id, mix: { gain_db: 6 } }] }]), /true_peak_rejected/);
  assert.deepEqual(await disk(), original);
  assert.deepEqual(await task.summary(), initial);
  assert.equal(task.getSyncState().diskReopenRequired, false);
  assert.ok(!(await fs.readdir(root)).includes(".pending-project-group.json"));
  const mix = await run(["music_skill", { action: "load", skill_id: "clean-mixing-spatial" }],
    ["music_batch", { steps: [{ op: "music_inspect", view: "summary" }, { op: "music_mix", ...gain[1] }] }]);
  assert.deepEqual(requests[0].tools.map(t => t.function.name).sort(), ["music_batch","music_inspect","music_mix","music_skill"]);
  assert.match(JSON.stringify(requests[0].messages), /从听到的问题决定是否调整/);
  assert.match(JSON.stringify(requests[1].messages.at(-1)), /从听到的问题决定是否调整/);
  assert.ok(mix.group_id);
  assert.ok(mix.after.true_peak_dbtp < -0.3);
  assert.ok(mix.after.integrated_lufs < mix.before.integrated_lufs);
  assert.equal((await task.summary()).edit_history.undo_group_id, mix.group_id);
  await assert.rejects(task.edit("", "undo", [], mix.revision, "a".repeat(64)), /history_group_mismatch/);
  const back = await task.edit("", "undo", [], mix.revision, mix.group_id);
  assert.equal((await task.summary()).edit_history.redo_group_id, mix.group_id);
  await assert.rejects(task.edit("", "redo", [], mix.revision, mix.group_id), /stale_expected_revision/);
  const again = await task.edit("", "redo", [], back.revision, mix.group_id);
  assert.ok(again.revision > back.revision);
  const edited = await task.gain(track_id, -7, again.revision);
  await assert.rejects(task.edit("", "undo", [], edited.revision, mix.group_id), /history_group_mismatch/);
});
