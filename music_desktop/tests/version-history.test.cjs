const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { answer, invokeTool, wireText } = require("./fixtures/model-response.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const runtime = path.resolve(__dirname, "../build/runtime");
const json = async file => JSON.parse(await fs.readFile(file, "utf8"));

async function fixture(t) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const base = await tempDirectory("music-history-");
  const root = path.join(base, randomUUID());
  const open = () => openTask(root, runtime, process.execPath);
  let task = await open();
  t.after(async () => {
    await task.close();
    await fs.rm(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const dir = path.join(root, await fs.readFile(path.join(root, "desktop-project-ref"), "utf8"));
  const disk = path.join(dir, "project.mproj.json");
  const metadata = path.join(root, "checkpoints", (await json(disk)).session_id);
  const record = id => path.join(metadata, id + ".json");
  const native = async id => path.join(dir, ".checkpoint-" + (await json(record(id))).native_snapshot + ".json");
  const { addedTrack: track, revision } = await task.add("钢琴", "gm.piano");
  await task.appendNote(track, 60, 0, 3, 78, revision);
  return { root, dir, disk, metadata, record, native, task, track, async reopen() {
    await task.close();
    return task = await open();
  } };
}

async function model(t, steps) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    requests.push(JSON.parse(Buffer.concat(parts)));
    const next = steps.shift();
    if (next) invokeTool(res, "edit-" + requests.length, ...next);
    else answer(res, "已完成。");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { requests, config: { protocol: "openai-completions", baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    modelId: "history-local", configGeneration: 1 } };
}

test("all versions survive restart, pagination, a broken index line, bad metadata and a broken native snapshot", async t => {
  const f = await fixture(t);
  const ids = [];
  for (let i = 0; i < 33; i++) ids.push((await f.task.checkpoints("save", "快照 " + i)).checkpoint_id);
  const task = await f.reopen();
  const first = await task.listVersions();
  assert.equal(first.total, 33);
  assert.equal(first.items.length, 30);
  assert.equal(first.hasMore, true);
  assert.ok(first.items.every(item => item.valid && !item.missingAssets.length));
  const next = await task.listVersions({ offset: 30, limit: 5 });
  assert.equal(next.hasMore, false);
  assert.deepEqual(new Set([...first.items, ...next.items].map(v => v.id)), new Set(ids));
  await assert.rejects(task.listVersions({ offset: -1 }));
  const index = path.join(f.metadata, "version-index");
  const lines = (await fs.readFile(index, "utf8")).split("\n");
  lines[0] = "{";
  await fs.writeFile(index, lines.join("\n"));
  await fs.writeFile(f.record(ids[1]), "{");
  await fs.writeFile(await f.native(ids[2]), "{}");
  await fs.writeFile(f.record(ids[3]), JSON.stringify({ ...await json(f.record(ids[3])), created_at: 42 }));
  const rows = await task.listVersions({ limit: 50 });
  assert.equal(rows.items.length, 33);
  assert.deepEqual(new Set(rows.items.filter(v => !v.valid && v.reason).map(v => v.id)), new Set(ids.slice(1, 4)));
  const before = await fs.readFile(f.disk);
  for (const id of ids.slice(1, 4)) {
    await assert.rejects(task.restoreVersion(id, (await task.summary()).revision), /损坏/);
    await assert.rejects(task.auditionVersion(id), /损坏/);
  }
  assert.deepEqual(await fs.readFile(f.disk), before);
  assert.equal((await task.listVersions()).total, 33);
});

test("isolated audition renders historical notes, reuses audio, bounds only audio and leaves the live writer unchanged", async t => {
  const { task, disk, track, root } = await fixture(t);
  const save = async label => (await task.checkpoints("save", label)).checkpoint_id;
  const old = await save("原音");
  await task.gain(track, -35, (await task.summary()).revision);
  const current = await save("轻声");
  const state = await task.summary();
  const file = await fs.readFile(disk);
  const memory = await fs.readFile(path.join(root, "music_invariants.json"));
  const first = await task.auditionVersion(old);
  const second = await task.auditionVersion(old);
  assert.equal(first.path, second.path);
  assert.equal(first.version.id, old);
  assert.equal(Buffer.from(first.bytes).toString("ascii", 0, 4), "RIFF");
  const quiet = await task.auditionVersion(current);
  const peak = audio => {
    const b = Buffer.from(audio);
    let max = 0;
    for (let i = 44; i < b.length; i += 4) max = Math.max(max, Math.abs(b.readFloatLE(i)));
    return max;
  };
  assert.ok(peak(first.bytes) > peak(quiet.bytes) * 5);
  for (let i = 0; i < 5; i++) await task.auditionVersion(await save("额外 " + i));
  await assert.rejects(fs.stat(first.path), { code: "ENOENT" });
  assert.ok((await fs.readdir(path.dirname(first.path))).every(name => name.endsWith(".wav")));
  assert.equal((await task.listVersions()).total, 7);
  assert.deepEqual(await task.summary(), state);
  assert.deepEqual(await fs.readFile(disk), file);
  assert.deepEqual(await fs.readFile(path.join(root, "music_invariants.json")), memory);
});

test("restore guards revisions, candidates and protection failure, then restores the exact arrangement and memory", async t => {
  const f = await fixture(t);
  const { task, root, disk } = f;
  const { checkpoint_id: id } = await task.checkpoints("save", "初稿");
  const before = await task.summary();
  await task.setTimeline(82, 3, 4, before.revision);
  const live = await task.summary();
  const file = await fs.readFile(disk);
  await assert.rejects(task.restoreVersion(id, before.revision), /stale_expected_revision/);
  const { txn_id } = await task.beginCandidate();
  await assert.rejects(task.restoreVersion(id, live.revision), /采纳/);
  await assert.rejects(task.checkpoints("restore", id), /采纳/);
  assert.equal((await task.abortCandidate(txn_id)).state, "ABORTED");
  const write = fs.writeFile;
  const fault = t.mock.method(fs, "writeFile", async (file, ...args) => {
    if (String(file).includes(".checkpoint-")) throw Error("ENOSPC");
    return write(file, ...args);
  });
  await assert.rejects(task.restoreVersion(id, live.revision), /备份失败/);
  fault.mock.restore();
  assert.deepEqual(await fs.readFile(disk), file);
  const result = await task.restoreVersion(id, live.revision);
  assert.deepEqual(result.project.timeline, before.timeline);
  assert.ok(result.project.revision > live.revision);
  const backup = (await task.listVersions()).items.find(r => r.id === result.protectionVersionId);
  assert.equal(backup.kind, "protection");
  assert.deepEqual(await fs.readFile(await f.native(backup.id)), file);
  const memory = await json(path.join(root, "music_invariants.json"));
  assert.equal(memory.bpm, before.timeline.bpm);
  assert.equal(memory.revision, result.project.revision);
  assert.equal(memory.active_checkpoint_id, id);
  assert.equal(memory.key_unspecified, true);
  assert.equal(task.getSyncState().pendingManualEdits.length, 1);
  const reopened = await f.reopen();
  const restored = await reopened.restoreVersion(backup.id, (await reopened.summary()).revision);
  assert.deepEqual(restored.project.timeline, live.timeline);
});

test("version history preserves manual edits and restore refreshes the live snapshot with stable replay", async t => {
  const { task, track, root } = await fixture(t);
  const { requests, config } = await model(t, [["music_mix", { action: "update", track_id: track, volume_db: -9 }]]);
  const turnId = randomUUID();
  const send = () => task.chat("把钢琴音量调到 -9 dB", config, () => {}, undefined, undefined, { turnId });
  const before = await task.summary();
  await send();
  await send();
  const { items } = await task.listVersions();
  assert.deepEqual(items.map(v => v.kind), ["chat", "manual-edit"]);
  assert.equal(items[0].turnId, turnId);
  assert.equal(items[0].revision, (await task.summary()).revision);
  assert.equal(items[1].revision, before.revision);
  const ask = () => task.chat("现在工程里有什么？", config, () => {});
  await ask();
  const system = requests.at(-1).messages[0];
  const isSnapshot = text => text.startsWith("工程快照（来自编辑器）");
  const priorSnapshots = requests.at(-1).messages.map(wireText).filter(isSnapshot);
  const history = path.join(root, "threads", task.getSyncState().threadId, "desktop-chat.json");
  const prefix = await fs.readFile(history);
  const { project } = await task.restoreVersion(items[1].id, items[0].revision);
  assert.deepEqual(await fs.readFile(history), prefix);
  assert.equal(project.tracks[0].mix.volume_db, before.tracks[0].mix.volume_db);
  await ask();
  assert.deepEqual(requests.at(-1).messages[0], system);
  const messages = requests.at(-1).messages.map(wireText);
  const snapshots = messages.filter(isSnapshot);
  assert.deepEqual(snapshots.slice(0, -1), priorSnapshots);
  assert.equal(JSON.parse(snapshots.at(-1).split("\n")[1]).revision, project.revision);
  assert.ok(messages.at(-1).includes(items[1].id));
  assert.equal((await task.listVersions()).total, 4);
});

test("slash restyle preserves manual edits and archives the confirmed full project", async t => {
  const { task, disk, native } = await fixture(t);
  const { addedTrack: lead } = await task.add("Lead", "gm.flute");
  const { addedTrack: bass, revision } = await task.add("Bass", "gm.electric_bass_finger");
  await task.appendNote(lead, 72, 0, 1, 88, revision);
  const before = await fs.readFile(disk);
  const manualRevision = (await task.summary()).revision;
  await task.command("/tracks");
  assert.equal((await task.listVersions()).total, 0);

  const { styleRequestFor } = require("../src/workspace-task.ts");
  const request = styleRequestFor("/restyle jazz_swing " + JSON.stringify({
    skeleton_confirmed: true,
    source_skeleton: { key: "C", sections: [{ section_id: "A", start_bar: 0, end_bar: 2, chords: ["C", "G7"] }] },
  }));
  const preview = await task.styleCommand(request, t.signal);
  assert.equal(preview.phase, "confirm");
  assert.deepEqual(await fs.readFile(disk), before);
  assert.equal((await task.listVersions()).total, 0);
  const result = await task.styleCommand({ action: "confirm", token: preview.token }, t.signal);
  assert.match(result.message, /原位重编曲完成/);
  const after = await fs.readFile(disk);
  assert.ok(JSON.parse(after).tracks.find(track => track.track_id === bass).notes.length > 0);
  const full = (await task.listVersions()).items.filter(item => item.kind !== "partial");
  assert.deepEqual(full.map(item => item.kind), ["chat", "protection"]);
  assert.equal(full[1].id, result.protectionId);
  assert.ok(full.every(item => item.valid));
  assert.equal(full[1].revision, manualRevision);
  assert.equal(full[0].revision, (await task.summary()).revision);
  assert.ok(full[0].revision > manualRevision);
  assert.deepEqual(await fs.readFile(await native(full[1].id)), before);
  assert.deepEqual(await fs.readFile(await native(full[0].id)), after);
});

test("active standalone mixer survives rejected rollback, adoption and listen commits archive in the project queue", async t => {
  const { task, track } = await fixture(t);
  const { checkpoint_id } = await task.checkpoints("save", "初稿");
  const steps = [["music_mix", { action: "update", track_id: track, volume_db: -10 }]];
  const { config } = await model(t, steps);
  const { revision } = await task.summary();
  const mix = await task.optimizeMix(config, "降低电平", revision, AbortSignal.timeout(60000));
  assert.equal(mix.state, "ACTIVE");
  await assert.rejects(task.restoreVersion(checkpoint_id, revision), /采纳/);
  assert.equal((await task.listVersions()).total, 1);
  const adopted = await task.applyMix(mix);
  assert.equal(adopted.state, "COMMITTED");
  const run = randomUUID();
  steps.push(["music_mix", { action: "update", track_id: track, volume_db: -14 }]);
  const audio = { status: () => ({ verified: true, endpointKey: "local" }),
    diagnose: async () => [[{ track_id: track, start_bar: 0, end_bar: 1, category: "too_loud" }]] };
  const listened = await task.listenRefine(audio, config, { targetEndpoint: "local", revision: adopted.revision,
    rounds: 1, note: "降低电平", consent: true }, true, run, AbortSignal.timeout(60000), () => {}, async () => 1);
  const { items } = await task.listVersions();
  assert.deepEqual(items.map(v => v.kind), ["listen", "mix", "manual"]);
  assert.equal(items[0].revision, listened.revision);
  assert.equal(items[1].revision, adopted.revision);
});

test("missing audio, invalid sound bindings and changed audio fail before protection and live mutation", async t => {
  const { task, root, track, disk, native, record } = await fixture(t);
  const input = path.join(root, "tone.wav");
  await fs.writeFile(input, require("./fixtures/reference-audio.cjs").referenceChords());
  await task.importSample(null, input, 0, (await task.summary()).revision);
  const { checkpoint_id: id } = await task.checkpoints("save", "采样");
  const song = await json(await native(id));
  const source = song.tracks[1].audio_regions[0].source_path;
  const original = await fs.readFile(source);
  const revision = (await task.summary()).revision;
  const before = await fs.readFile(disk);
  await fs.rm(source);
  assert.match((await task.listVersions()).items[0].missingAssets.join(), /音频素材/);
  await assert.rejects(task.restoreVersion(id, revision), /音频素材/);
  await assert.rejects(task.auditionVersion(id), /音频素材/);
  await fs.writeFile(source, "invalid audio");
  await assert.rejects(task.restoreVersion(id, revision), /音频素材/);
  await fs.writeFile(source, original);
  // A full legacy native checkpoint has no desktop hash or memory.
  const legacy = await json(record(id));
  delete legacy.version;
  await fs.writeFile(record(id), JSON.stringify(legacy));
  song.tracks.find(item => item.track_id === track).sound_binding.preset_id = "gm.missing";
  await fs.writeFile(await native(id), JSON.stringify(song));
  assert.match((await task.listVersions()).items[0].missingAssets.join(), /SoundFont/);
  await assert.rejects(task.restoreVersion(id, revision), /SoundFont/);
  assert.deepEqual(await fs.readFile(disk), before);
  assert.equal((await task.listVersions()).total, 1);
});

test("explicit key and roles follow the checkpoint across sessions, while live locks still fence rollback", async t => {
  const f = await fixture(t);
  const { MusicInvariantsMemory } = await import("../../music_agent_core/packages/music-domain/src/music-memory.ts");
  const file = path.join(f.root, "music_invariants.json");
  const memory = await MusicInvariantsMemory.loadFromFile(file);
  memory.updateTimeline({ key: "D", mode: "minor" });
  memory.registerTrackRole(f.track, "lead");
  await memory.saveToFile(file);
  const first = await f.reopen();
  const { checkpoint_id } = await first.checkpoints("save", "D 小调");
  memory.updateTimeline({ key: "G", mode: "major" });
  await memory.saveToFile(file);
  const task = await f.reopen();
  assert.equal(task.getSyncState().invariants.key, "G");
  const { revision } = await task.summary();
  const lock = await task.lockScope({ target: f.track, start_bar: 0, end_bar: 1, reason: "保留" });
  await assert.rejects(task.restoreVersion(checkpoint_id, revision), /锁定/);
  assert.equal(task.getSyncState().invariants.lockedScopes[0].scope_id, lock.scope_id);
  await task.unlockScope(lock.scope_id);
  await task.restoreVersion(checkpoint_id, revision);
  const saved = await json(file);
  assert.equal(saved.key, "D");
  assert.equal(saved.mode, "minor");
  assert.equal(saved.track_roles[f.track], "lead");
  assert.equal(saved.audit_revision, undefined);
  assert.equal(saved.calibration_evidence, undefined);
});
