import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { openTask } from "../build/runtime/session.mjs";

const [, , binary, output] = process.argv;
assert.ok(binary && output, "Usage: node benchmark-daw-handoff.mjs <REAPER binary> <new output directory>");
const run = promisify(execFile);
const out = path.resolve(output);
const resources = path.resolve(import.meta.dirname, "../build/runtime");
const script = path.join(import.meta.dirname, "inspect-daw-handoff.lua");
const score = JSON.parse(await readFile(path.resolve(import.meta.dirname,
  "../../examples/knock-fate-showcase/project/project.mproj.json"), "utf8"));
// Upgrade only this fixture copy using the bundled GM identity. Keep the
// original notes, controllers and names for the independent host comparison.
const gm = JSON.parse(await readFile(path.join(resources, "tide-letter.mproj.json"), "utf8")).tracks[0].sound_binding;
score.schema_version = "2.0";
for (const track of score.tracks) {
  assert.equal(track.sound_binding.sound_id, gm.sound_id);
  track.sound_binding = { ...gm, ...track.sound_binding };
}
score.mix_buses = {
  returns: [{ bus_id: "room", effects: [{ effect_id: "reverb", parameters: { blend: 1 } }] }],
  sends: score.tracks.slice(0, 2).map(t => ({ track_id: t.track_id, bus_id: "room", gain_db: -12 })),
};
const scratch = await mkdtemp(path.join(tmpdir(), "music-daw-"));
const mapped = {
  ...score.timeline,
  tempo_map: [{ beat: 0, bpm: 120 }, { beat: 8, bpm: 108 }, { beat: 12, bpm: 96 }, { beat: 15, bpm: 144 }],
  meter_map: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 12, numerator: 3, denominator: 4 }],
};
const from = 8;
const quantize = beat => Math.round(beat * 480);
const ordered = events => events.map(event => event.join(",")).sort();

async function exportFixture(name, timeline) {
  const project = path.join(scratch, name);
  const job = path.join(out, name);
  await mkdir(job);
  const fresh = await openTask(project, resources, process.execPath);
  await fresh.close();
  const ref = await readFile(path.join(project, "desktop-project-ref"), "utf8");
  await writeFile(path.join(project, ref, "project.mproj.json"), JSON.stringify({ ...score, timeline }));
  const task = await openTask(project, resources, process.execPath);
  try {
    const before = await task.summary();
    const started = performance.now();
    const { folder, count } = await task.exportFiles("daw", job, 2, 5);
    const exportMs = Math.round(performance.now() - started);
    assert.deepEqual(await task.summary(), before);
    assert.equal(count, score.tracks.length + 3);
    const bundle = path.join(job, folder);
    const manifest = JSON.parse(await readFile(path.join(bundle, "交接清单.json"), "utf8"));
    assert.deepEqual(manifest.returns.map(r => r.bus_id), ["room"]);
    assert.match(manifest.returns[0].filename, /^Return-01\.wav$/);
    assert.ok(manifest.returns[0].tail_samples > 0);
    assert.ok(manifest.stems.some(s => s.padding_samples > 0));
    return { job, bundle, manifest, exportMs };
  } finally {
    await task.close();
  }
}

async function readHost(data, name, end) {
  const { job, bundle, manifest } = data;
  const profile = path.join(scratch, `profile-${name}`);
  await mkdir(profile);
  const config = path.join(profile, "reaper.ini");
  await writeFile(config, "[reaper]\nverchk=0\naudioclose=1\nmidiimport=3\n");
  const probe = name === "mapped" ? [0, 4.001, 7.001, end - from] : [0, end - from];
  await writeFile(path.join(job, "timeline-probes.txt"), probe.join("\n") + "\n");
  await writeFile(path.join(job, "stems.txt"), [...manifest.stems, ...manifest.returns].map(stem => path.join(bundle, stem.filename)).join("\n") + "\n");
  const started = performance.now();
  await run("xvfb-run", ["-a", "-s", "-screen 0 1280x900x24", "bash", "-c", `
    set -e
    "$@" > "$MASTER_MUSIC_REAPER_JOB/host.log" 2>&1 &
    pid=$!
    trap 'kill "$pid" 2>/dev/null || true' EXIT
    popup=$(timeout 15s xdotool search --sync --onlyvisible --name '^MIDI File Import$')
    xdotool key --window "$popup" Return
    wait "$pid"
  `, "reaper-handoff", path.resolve(binary), "-newinst", "-cfgfile", config, "-nosplash", "-new",
  path.join(bundle, manifest.midi), script], {
    env: { ...process.env, MASTER_MUSIC_REAPER_JOB: job }, timeout: 25000,
  });
  return { importMs: Math.round(performance.now() - started),
    rows: (await readFile(path.join(job, "import.tsv"), "utf8")).trim().split("\n").map(line => line.split("\t")) };
}

function verifyHandoff(data, host, end, name) {
  const { manifest } = data;
  const rows = kind => host.rows.filter(row => row[0] === kind).map(row => row.slice(1));
  const grid = rows("grid").map(row => row.map(Number));
  const signatures = name === "mapped" ? [[4, 4, 108], [3, 4, 96], [3, 4, 144], [3, 4, 144]] : [[4, 4, 120], [4, 4, 120]];
  for (const [i, [, , numerator, denominator, bpm]] of grid.entries()) {
    assert.deepEqual([numerator, denominator, Math.round(bpm * 100) / 100], signatures[i]);
  }
  const frames = manifest.source_range.end_samples - manifest.source_range.start_samples;
  const clockErrorFrames = Math.abs(grid.at(-1)[1] * manifest.sample_rate - frames);
  assert.ok(clockErrorFrames <= 1, `MIDI timeline differs from stems by ${clockErrorFrames} frames`);
  assert.equal(manifest.origin_samples, 0);
  const tracks = rows("track");
  const names = new Map(tracks);
  const stems = rows("stem");
  const outputs = [...manifest.stems, ...manifest.returns];
  assert.equal(stems.length, outputs.length);
  const padded = frames + Math.max(...outputs.map(s => s.tail_samples));
  for (const [index, file, rate, position, length, offset, speed] of stems) {
    const expected = outputs.find(stem => stem.filename === path.basename(file));
    assert.ok(expected, file);
    assert.equal(names.get(index), path.parse(expected.filename).name);
    assert.deepEqual([Number(rate), Number(position), Number(offset), Number(speed)], [manifest.sample_rate, 0, 0, 1]);
    assert.equal(expected.start_samples, manifest.source_range.start_samples);
    assert.equal(frames + expected.tail_samples + expected.padding_samples, padded);
    assert.equal(expected.frames, padded);
    assert.equal(Math.round(Number(length) * manifest.sample_rate), padded);
  }
  let noteCount = 0, ccCount = 0, maxNoteErrorTicks = 0;
  for (const track of score.tracks) {
    const id = tracks.find(([, name]) => name === track.name)?.[0];
    assert.ok(id, track.name);
    const clipNotes = (track.clips ?? []).flatMap(clip => {
      assert.deepEqual([clip.start, clip.source_offset, clip.cc.length], [0, 0, 0]);
      assert.ok(clip.notes.every(note => note.start >= 0 && note.start + note.length <= clip.length));
      return clip.notes;
    });
    const expected = [...track.notes, ...clipNotes].filter(note => note.start < end && note.start + note.length > from)
      .map(note => [note.pitch, quantize(Math.max(note.start, from) - from),
        quantize(Math.min(note.start + note.length, end) - from), note.velocity]);
    const actual = rows("note").filter(([index]) => index === id)
      .map(([, pitch, on, off, velocity]) => [Number(pitch), quantize(Number(on)), quantize(Number(off)), Number(velocity)]);
    const inOrder = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3];
    actual.sort(inOrder);
    expected.sort(inOrder);
    assert.deepEqual(actual.map(([pitch, , , velocity]) => [pitch, velocity]),
      expected.map(([pitch, , , velocity]) => [pitch, velocity]), track.name);
    for (const [i, [, on, off]] of actual.entries()) {
      const error = Math.max(Math.abs(on - expected[i][1]), Math.abs(off - expected[i][2]));
      assert.ok(error <= 1, `${track.name} differs by ${error} MIDI ticks`);
      maxNoteErrorTicks = Math.max(maxNoteErrorTicks, error);
    }
    noteCount += actual.length;
    const expression = track.cc.filter(cc => cc.controller === 11);
    const usable = expression.filter(cc => from <= cc.beat && cc.beat < end);
    const expectedCc = usable.map(cc => [quantize(cc.beat - from), cc.value]);
    const carried = expression.findLast(cc => cc.beat < from);
    if (carried && !usable.some(cc => cc.beat === from)) expectedCc.push([0, carried.value]);
    const actualCc = rows("cc11").filter(([index]) => index === id).map(([, beat, value]) => [quantize(Number(beat)), Number(value)]);
    assert.deepEqual(ordered(actualCc), ordered(expectedCc), track.name + " CC11");
    ccCount += actualCc.length;
  }
  return { scenario: name, host: rows("host")[0][0], export_ms: data.exportMs, import_and_verify_ms: host.importMs,
    midi_tracks: score.tracks.length, stems: manifest.stems.length, returns: manifest.returns.length, padded, notes: noteCount, cc11: ccCount, frames, sample_rate: manifest.sample_rate,
    clock_error_frames: clockErrorFrames, max_note_error_ticks: maxNoteErrorTicks, grid, bundle: path.relative(out, data.bundle) };
}

try {
  await mkdir(out, { mode: 0o700 });
  const results = [];
  for (const [name, timeline, end] of [["original", score.timeline, 20], ["mapped", mapped, 18]]) {
    const fixture = await exportFixture(name, timeline);
    const host = await readHost(fixture, name, end);
    const checked = verifyHandoff(fixture, host, end, name);
    results.push(checked);
    console.log(JSON.stringify(checked));
  }
  await writeFile(path.join(out, "metrics.json"), JSON.stringify(results, null, 2) + "\n");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
