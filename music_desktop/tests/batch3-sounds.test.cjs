const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { tmpdir } = require("node:os");
const { join, resolve, delimiter } = require("node:path");
const fs = require("node:fs/promises");
const resources = resolve(__dirname, "../build/runtime");
const engine = join(resources, process.platform === "win32" ? "music-engine.exe" : "music-engine");

async function temp(t) {
  const root = await fs.mkdtemp(join(tmpdir(), "batch3-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test("resources bundle matches the pinned SF2 and license even when a forged file has a valid header and size", async t => {
  const { isSoundFont, verifyBundledSoundFont } = await import("../../scripts/soundfont.mjs");
  const root = await temp(t);
  const font = join(resources, "FluidR3_GM.sf2"), license = join(resources, "FluidR3.txt");
  verifyBundledSoundFont(font, license);
  const fake = join(root, "other.sf2"), wrong = join(root, "other.txt");
  const header = Buffer.alloc(12);
  header.write("RIFF");
  header.writeUInt32LE(148398306 - 8, 4);
  header.write("sfbk", 8);
  await fs.writeFile(fake, header);
  await fs.truncate(fake, 148398306);
  await fs.writeFile(wrong, "Another font");
  assert.equal(isSoundFont(fake), false);
  assert.throws(() => verifyBundledSoundFont(fake, license), /SHA-256/);
  assert.throws(() => verifyBundledSoundFont(font, wrong), /license/);
});

function wave() {
  const b = Buffer.alloc(44 + 9600);
  b.write("RIFF"); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(48000, 24); b.writeUInt32LE(96000, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write("data", 36); b.writeUInt32LE(9600, 40);
  for (let i = 0; i < 4800; i++) b.writeInt16LE(Math.round(10000 * Math.sin(i / 16)), 44 + i * 2);
  return b;
}

test("shared import, rename, missing dependency, explicit relink and fork after source deletion", async t => {
  const { openTask } = await import("../build/runtime/session.mjs");
  const base = await fs.mkdtemp(join(tmpdir(), "batch3-")), original = join(base, "source"), other = join(base, "other");
  let task;
  t.after(async () => {
    try { await task?.close(); }
    finally { await fs.rm(base, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const font = join(base, "bell.sfz"), sample = join(base, "bell.wav");
  await fs.writeFile(sample, wave());
  await fs.writeFile(font, "<region> key=60 sample=bell.wav unsupported_test=5");
  task = await openTask(original, resources, process.execPath);
  const id = await task.importSound(font);
  const kit = await task.importSound(sample);
  const duplicates = (await task.sounds()).filter(row => row.name === "bell");
  assert.deepEqual(duplicates.map(row => row.id), [id, kit]);
  assert.equal(duplicates[0].opcodeReport.ignored.unsupported_test, 1);
  assert.equal(duplicates[1].format, "wavkit");
  await task.close();
  task = await openTask(other, resources, process.execPath);
  const preset = (await task.presets()).find(p => p.soundId === id);
  assert.ok(preset);
  const added = await task.add("Bell", preset.id);
  assert.equal(added.bindError, undefined);
  assert.equal(added.schema_version, "2.0");
  await task.appendNote(added.addedTrack, 60, 0, 1, 100, added.revision);
  const before = await task.renderPreview(0, 1);
  await task.renameSound(id, "Clock");
  const changed = (await task.sounds()).find(row => row.id === id);
  assert.deepEqual(changed.aliases, ["bell"]);
  assert.equal(changed.name, "Clock");
  assert.equal((await task.summary()).tracks[0].sound_binding.display_name, "bell");
  assert.notEqual((await task.renderPreview(0, 1)).bytes, before.bytes);
  const registry = join(base, ".sound-library", "sound_registry.json");
  const data = JSON.parse(await fs.readFile(registry, "utf8"));
  await fs.rm(data.sounds.find(r => r.sound_id === id).internal_path);
  assert.equal((await task.summary()).tracks[0].missing_dependency, true);
  await assert.rejects(task.renderPreview(0, 1), /missing_dependency/);
  const revision = (await task.summary()).revision;
  await assert.rejects(task.listeningAudioSource({ kind: "master", startBar: 0, endBar: 1, revision },
    { start: 0, end: 1 }, new AbortController().signal), /missing_dependency/);
  await assert.rejects(task.exportFiles("wav", base, 0, 1), /missing_dependency/);
  await task.relinkSound(id, font);
  assert.deepEqual((await task.renderPreview(0, 1)).bytes, before.bytes);
  await task.saveProject();
  await task.close();
  task = null;
  const project = join(other, await fs.readFile(join(other, "desktop-project-ref"), "utf8"));
  const fork = join(base, "fork"), staging = join(base, ".fork-stage"), ref = "projects/forked";
  await fs.mkdir(join(staging, "projects"), { recursive: true });
  await promisify(execFile)(engine, ["copy-project", project, join(staging, ref), other], {
    env: { ...process.env, HME_USER_SOUND_REGISTRY: registry, HME_SOUND_REGISTRY: join(other, "sound_registry.json"),
      HME_ALLOWED_SOUND_DIRS: [other, join(staging, "projects"), resources, join(base, ".sound-library")].join(delimiter) },
  });
  await fs.writeFile(join(staging, "desktop-project-ref"), ref);
  await fs.rename(staging, fork);
  for (const name of ["other", "source", ".sound-library", "bell.wav", "bell.sfz"])
    await fs.rm(join(base, name), { recursive: true, force: true });
  task = await openTask(fork, resources, process.execPath);
  assert.deepEqual((await task.renderPreview(0, 1)).bytes, before.bytes);
  assert.ok((await task.preview(preset.id)).length > 44);
});

test("same-task import aborts ACTIVE and a different task's import prevents commit", async t => {
  const { openTask } = await import("../build/runtime/session.mjs");
  const base = await temp(t);
  const sample = join(base, "hit.wav");
  await fs.writeFile(sample, wave());
  const task = await openTask(join(base, "primary"), resources, process.execPath);
  try {
    const first = await task.beginCandidate();
    await task.importSound(sample);
    await assert.rejects(task.candidateCall(first.txn_id, "music_inspect", {}), /invalid_txn_id/);
    const before = await task.summary();
    const next = await task.beginCandidate();
    await task.candidateCall(next.txn_id, "music_mix", { action: "mix_composite", master: { gain_db: -3 } });
    const other = await openTask(join(base, "other"), resources, process.execPath);
    try {
      await other.importSound(sample);
    } finally {
      await other.close();
    }
    await assert.rejects(task.commitCandidate(next.txn_id), /sound_catalog_drift/);
    const after = await task.summary();
    assert.equal(after.engine_revision, before.engine_revision);
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.edit_history, before.edit_history);
    assert.equal(task.getSyncState().diskReopenRequired, false);
  } finally {
    await task.close();
  }
});
