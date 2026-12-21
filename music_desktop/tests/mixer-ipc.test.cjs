const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readdir, rm } = require("node:fs/promises");
const Module = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const tempDirectory = require("./fixtures/temp-directory.cjs");

test("preload routes mixer edits, track locks and read-only preview checks through the trusted task", async t => {
  const profile = await tempDirectory("mixer-ipc-");
  const handlers = new Map(), events = [];
  const ui = path.resolve(__dirname, "../dist/ui/index.html");
  const senderFrame = { url: pathToFileURL(ui).href };
  const sender = { mainFrame: senderFrame, send: channel => events.push(channel) };
  let desktop, installProjects, fetchMedia, shutdown;
  t.after(async () => {
    await shutdown?.();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  });
  const fixture = path.join(profile, "signal.wav");
  let directoryPicks = 0;
  const electron = {
    dialog: { showOpenDialog: async (_, { properties }) => {
      if (properties.includes("openFile")) return { filePaths: [fixture] };
      directoryPicks++;
      return { filePaths: [profile] };
    } },
    app: { getPath: () => profile, isPackaged: false },
    protocol: { handle: (_, handler) => { fetchMedia = handler; } },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    contextBridge: { exposeInMainWorld: (_, api) => { desktop = api; } },
    ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)({ sender, senderFrame }, ...args) },
  };
  const original = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === "electron" ? electron : original.call(this, id, ...args);
    };
    ({ installProjects } = require("../dist/project-ipc.js"));
    require("../dist/preload.js");
  } finally {
    Module._load = original;
  }
  shutdown = installProjects(() => ({ isDestroyed: () => false, webContents: sender }), ui);
  const task = randomUUID();
  const { addedTrack: id, revision } = await desktop.add(task, "keys", "gm.piano");
  const trim = { target: "track", id, action: "trim", input_trim_db: -2 };
  await assert.rejects(desktop.mixerEdit(task, { ...trim, target: "master", id: "master" }, revision), /无效的调音台参数/);
  const lock = await desktop.lockScope(task, { target: id, start_bar: 0, end_bar: 512, reason: "混音锁" });
  await assert.rejects(desktop.mixerEdit(task, trim, revision), /locked_scope/);
  await desktop.unlockScope(task, lock.scope_id);
  await desktop.mixerEdit(task, trim, revision);
  const state = await desktop.summary(task);
  assert.equal(state.tracks[0].mix.input_trim_db, -2);
  const { url } = await desktop.renderUrl(task, 0, 1);
  events.length = 0;
  assert.equal(await desktop.previewStatus(task, url), "ready");
  assert.equal(await desktop.previewStatus(randomUUID(), url), "preview_expired");
  assert.deepEqual(await desktop.monoCheck(task, "file:///private.wav"), { status: "preview_expired" });
  const mono = await desktop.monoCheck(task, url);
  assert.equal(mono.status, "ready");
  const wav = Buffer.from(await fetchMedia(new Request(mono.url)).arrayBuffer());
  assert.equal(wav.readUInt16LE(22), 1);
  assert.deepEqual(await desktop.summary(task), state);
  assert.ok(!events.includes("tracks-changed"));

  await assert.rejects(desktop.optimizeMix(task, undefined, "", state.revision, { transaction: "txn_commit" }), /无效的混音请求/);
  const forged = { txn_id: "other", candidate_revision: 0, audio_digest: "a".repeat(64) };
  for (const action of ["previewMix", "applyMix", "discardMix"])
    await assert.rejects(desktop[action](task, forged), /stale_mix_preview/);
  await assert.rejects(desktop.resignMix(task), /mix_preview_unavailable/);
  await assert.rejects(desktop.refreshMix(task, -1), /stale_expected_revision/);
  await assert.rejects(desktop.exportFiles(task, "mp3", 0, 1, undefined, randomUUID(), undefined, undefined, 2),
    /invalid_master_trim_db/);
  assert.deepEqual(await desktop.summary(task), state);
  assert.ok(!events.includes("tracks-changed"));
  await t.test("over-limit export publishes nothing and a trimmed retry asks for its own destination", async () => {
    await require("node:fs/promises").writeFile(fixture, require("./fixtures/reference-audio.cjs").referenceChords());
    const added = await desktop.addAudio(task, "signal");
    const track = added.tracks.at(-1).track_id;
    const sample = await desktop.importAudio(task, track, 0, added.revision);
    await desktop.mixerEdit(task, { target: "track", id: track, gain_db: 6 }, sample.revision);
    const head = await desktop.summary(task);
    const exportWav = db => desktop.exportFiles(task, "wav", 0, 1, [track], randomUUID(), undefined, undefined, db);
    await assert.rejects(exportWav(), /MM-MIX-TRUE-PEAK.*本次导出未发布文件/);
    assert.equal(directoryPicks, 1);
    assert.deepEqual((await readdir(profile)).filter(name => /^(Master Music|\.master-export-)/.test(name)), []);
    const safe = await exportWav(-6);
    assert.equal(directoryPicks, 2);
    assert.ok(safe.true_peak_dbtp < -0.3);
    assert.deepEqual((await readdir(path.join(profile, safe.folder))).sort(), ["manifest.json", "混音.wav"]);
    assert.deepEqual(await desktop.summary(task), head);
  });
  const details = { conflict_kind: "shared_return", locked_track_ids: [id], bus_id: "room" };
  electron.ipcRenderer.invoke = async () => ({ error_code: "locked_scope", details });
  await assert.rejects(desktop.optimizeMix(task, undefined, "", state.revision), { code: "locked_scope", details });
});
