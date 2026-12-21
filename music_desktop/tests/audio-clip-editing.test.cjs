const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { copyFile, mkdir, readFile, readdir, rm, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");
const { referenceChords } = require("./fixtures/reference-audio.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const resources = path.resolve(__dirname, "../build/runtime");

async function fixture(t, legacy = false) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const root = await tempDirectory("audio-clip-editing-");
  const source = path.join(root, "take.wav");
  const open = () => openTask(root, resources, process.execPath);
  let task;
  t.after(async () => {
    try {
      await task?.close();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  if (legacy) {
    await mkdir(path.join(root, "projects/song"), { recursive: true });
    await writeFile(path.join(root, "desktop-project-ref"), "projects/song");
    await copyFile(path.resolve(__dirname, "../../examples/knock-fate-showcase/project/project.mproj.json"),
      path.join(root, "projects/song/project.mproj.json"));
  }
  await writeFile(source, referenceChords());
  task = await open();
  return {
    root, source, task,
    async reopen() {
      await task.saveProject();
      await task.close();
      task = undefined;
      task = await open();
      return task;
    },
  };
}

function regions(summary, trackId) {
  return summary.tracks.find(track => track.track_id === trackId).audio_regions;
}

test("undoing audio import restores track order and keeps the original media for redo", async t => {
  const { root, source, task } = await fixture(t);
  const first = await task.add("Keys", "gm.piano");
  const second = await task.add("Bass", "gm.electric_bass_finger");
  await task.edit(second.addedTrack, "apply", [{ op: "track_reorder", index: 0 }], second.revision);
  const before = await task.summary();
  assert.deepEqual(before.tracks.map(track => track.track_id), [second.addedTrack, first.addedTrack]);
  assert.equal(before.schema_version, "2.0");
  assert.equal(before.audio_stream_v1, true);
  assert.equal(before.audio_envelope_v1, true);

  const item = await task.importSample(null, source, 0, before.revision);
  const imported = await task.summary();
  assert.equal(item.revision, before.revision + 1);
  assert.equal(imported.revision, item.revision);
  assert.equal(item.undo_track_id, item.track_id);
  assert.equal(imported.edit_history.undo, item.undo_track_id);
  assert.deepEqual(item.history_groups, {
    undo_group_ids: imported.edit_history.undo_group_ids,
    redo_group_ids: [],
  });
  assert.ok(Array.isArray(item.history_groups.undo_group_ids));
  assert.deepEqual(imported.tracks.map(track => track.track_id), [second.addedTrack, first.addedTrack, item.track_id]);
  const importedRegions = regions(imported, item.track_id);
  assert.equal(importedRegions.length, 1);
  for (const field of ["region_id", "position_samples", "length_samples", "offset_samples", "source"]) {
    assert.equal(importedRegions[0][field], item[field], field);
  }
  assert.equal(item.position_samples, 0);
  assert.equal(item.offset_samples, 0);
  assert.equal(item.length_samples, 10 * before.timeline.sample_rate);
  assert.match(item.source, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.wav$/);
  const media = path.join(root, "media", item.source);
  const bytes = await readFile(source);
  assert.deepEqual(await readFile(media), bytes);

  const undone = await task.edit(item.undo_track_id, "undo", [], item.revision);
  const afterUndo = await task.summary();
  assert.deepEqual(afterUndo.tracks, before.tracks);
  assert.equal(afterUndo.edit_history.redo, item.undo_track_id);
  assert.deepEqual(await readFile(media), bytes);

  const redone = await task.edit(item.undo_track_id, "redo", [], undone.revision);
  const afterRedo = await task.summary();
  assert.equal(afterRedo.revision, redone.revision);
  assert.deepEqual(afterRedo.tracks, imported.tracks);
  assert.deepEqual(await readdir(path.join(root, "media")), [item.source]);
  assert.deepEqual(await readFile(media), bytes);
});

test("clip gain and fades undo and redo together and survive save and reopen", async t => {
  const { source, task, reopen } = await fixture(t);
  const before = await task.summary();
  const item = await task.importSample(null, source, 0, before.revision);
  const { track_id, region_id } = item;
  const original = regions(await task.summary(), track_id);
  const envelope = { gain_db: -6.5, fade_in_samples: 1200, fade_out_samples: 2400 };
  const expected = [{ ...original[0], ...envelope }];

  const edited = await task.edit(track_id, "audio_envelope", { region_id, ...envelope }, item.revision);
  assert.equal(edited.revision, item.revision + 1);
  assert.deepEqual(regions(await task.summary(), track_id), expected);
  const undone = await task.edit(track_id, "undo", [], edited.revision);
  assert.deepEqual(regions(await task.summary(), track_id), original);
  await task.edit(track_id, "redo", [], undone.revision);
  assert.deepEqual(regions(await task.summary(), track_id), expected);

  const reopened = await reopen();
  assert.deepEqual(regions(await reopened.summary(), track_id), expected);
});

test("dual-end trim and offset-only slip preserve the clip source across undo and reopen", async t => {
  const { root, source, task, reopen } = await fixture(t);
  const item = await task.importSample(null, source, 2, (await task.summary()).revision);
  const { track_id, region_id } = item;
  const afterImport = await task.summary();
  const original = regions(afterImport, track_id);
  const samplesPerBeat = afterImport.timeline.sample_rate * 60 / afterImport.timeline.bpm;
  const start = item.position_samples + 1200;
  const length = item.length_samples - 1200 - 3600;
  const offset = 1800;
  const envelope = { gain_db: -3, fade_in_samples: 600, fade_out_samples: 900 };
  const trimmed = [{
    ...original[0], ...envelope, position_samples: start, length_samples: length, offset_samples: offset,
    start_beat: start / samplesPerBeat, end_beat: (start + length) / samplesPerBeat,
    max_length_samples: item.length_samples - offset,
  }];
  const trim = await task.edit(track_id, "apply", [
    { op: "audio_crop", region_id, start_sample: start, length_samples: length, source_offset_samples: offset },
    { op: "audio_envelope", region_id, ...envelope },
  ], item.revision);
  assert.equal(trim.revision, item.revision + 1);
  assert.deepEqual(regions(await task.summary(), track_id), trimmed);

  const slipped = [{ ...trimmed[0], offset_samples: 2400, max_length_samples: item.length_samples - 2400 }];
  const slip = await task.edit(track_id, "apply", [
    { op: "audio_crop", region_id, source_offset_samples: 2400 },
  ], trim.revision);
  assert.deepEqual(regions(await task.summary(), track_id), slipped);
  const undoSlip = await task.edit(track_id, "undo", [], slip.revision);
  assert.deepEqual(regions(await task.summary(), track_id), trimmed);
  const undoTrim = await task.edit(track_id, "undo", [], undoSlip.revision);
  assert.deepEqual(regions(await task.summary(), track_id), original);
  const redoTrim = await task.edit(track_id, "redo", [], undoTrim.revision);
  assert.deepEqual(regions(await task.summary(), track_id), trimmed);
  await task.edit(track_id, "redo", [], redoTrim.revision);
  const reopened = await reopen();
  assert.deepEqual(regions(await reopened.summary(), track_id), slipped);
  assert.deepEqual(await readFile(path.join(root, "media", item.source)), await readFile(source));
});

test("crossfade commits both sides of the overlap in one undoable gesture and persists", async t => {
  const { source, task, reopen } = await fixture(t);
  const left = await task.importSample(null, source, 0, (await task.summary()).revision);
  const overlap = 2400;
  const copied = await task.edit(left.track_id, "apply", [{
    op: "audio_copy", region_id: left.region_id, position_samples: left.length_samples - overlap,
  }], left.revision);
  const right = copied.steps[0];
  assert.notEqual(right.region_id, left.region_id);
  const setup = await task.edit(left.track_id, "apply", [
    { op: "audio_envelope", region_id: left.region_id, gain_db: -3, fade_in_samples: 600, fade_out_samples: 100 },
    { op: "audio_envelope", region_id: right.region_id, gain_db: -4, fade_in_samples: 200, fade_out_samples: 800 },
  ], copied.revision);
  const original = regions(await task.summary(), left.track_id);
  assert.deepEqual(original.map(region => region.region_id), [left.region_id, right.region_id]);
  assert.equal(original[0].position_samples + original[0].length_samples - original[1].position_samples, overlap);
  const expected = [{ ...original[0], fade_out_samples: overlap }, { ...original[1], fade_in_samples: overlap }];

  const edited = await task.edit(left.track_id, "audio_envelope", {
    crossfade: { left_region_id: left.region_id, right_region_id: right.region_id },
  }, setup.revision);
  assert.equal(edited.revision, setup.revision + 1);
  assert.deepEqual(regions(await task.summary(), left.track_id), expected);
  const undone = await task.edit(left.track_id, "undo", [], edited.revision);
  assert.deepEqual(regions(await task.summary(), left.track_id), original);
  await task.edit(left.track_id, "redo", [], undone.revision);
  assert.deepEqual(regions(await task.summary(), left.track_id), expected);

  const reopened = await reopen();
  assert.deepEqual(regions(await reopened.summary(), left.track_id), expected);
});

test("schema 1.0 rejects clip envelopes without changing history, the project, or its media", async t => {
  const { root, source, task, reopen } = await fixture(t, true);
  const item = await task.importSample(null, source, 0, (await task.summary()).revision);
  const before = await task.summary();
  assert.equal(before.schema_version, "1.0");
  const ref = await readFile(path.join(root, "desktop-project-ref"), "utf8");
  const project = path.join(root, ref, "project.mproj.json");
  const saved = await readFile(project);
  await assert.rejects(task.edit(item.track_id, "audio_envelope", {
    region_id: item.region_id, gain_db: -6, fade_in_samples: 1200,
  }, before.revision), /audio_envelope_requires_schema_2/);
  assert.deepEqual(await task.summary(), before);
  assert.deepEqual(await readFile(project), saved);

  const reopened = await reopen();
  const after = await reopened.summary();
  assert.equal(after.schema_version, "1.0");
  assert.deepEqual(after.tracks, before.tracks);
  assert.deepEqual(await readFile(path.join(root, "media", item.source)), await readFile(source));
});

test("Electron window IPC imports, edits and reopens an undoable audio clip", async () => {
  const profile = await tempDirectory("audio-clip-window-");
  const electron = require("electron");
  const virtual = process.platform === "linux" && !process.env.DISPLAY;
  try {
    await promisify(execFile)(virtual ? "xvfb-run" : electron, [
      ...(virtual ? ["-a", "-s", "-screen 0 1600x1000x24", electron] : []),
      ...(process.platform === "linux" ? ["--ozone-platform=x11"] : []),
      path.join(__dirname, "fixtures/window.cjs"),
    ], {
      timeout: 300000,
      env: { ...process.env, DESKTOP_TEST_SCENARIO: "audio-clip-editing", DESKTOP_TEST_PROFILE: profile,
        MASTER_MUSIC_SKILLS_DIR: path.join(profile, "skills") },
    });
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});
