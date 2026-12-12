import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { openTask } from "../build/runtime/session.mjs";

const run = promisify(execFile);
const resources = path.resolve(import.meta.dirname, "../build/runtime");
const sourceUrl = "https://commons.wikimedia.org/wiki/File:Bach_Cello_Suite_1_Prelude_(BWV_1007)_Played_by_Chris.ogg";
const sha256 = "1e50d9e513c37725e8d8f378787a87330b040505ec679f9e919b01f2f4eae25f";
const segments = [
  { score_bar: 1, onsets: [0.86, 4.09, 7.35, 10.58, 14.11], range: { start: 0.8, end: 14.18 },
    bpm: 72.45, chords: ["Gmaj7", "Cmaj7", "Gmaj7", "Gmaj7"], project_bar: 0 },
  { score_bar: 23, onsets: [80.48, 83.81, 87.42, 90.8, 94.73], range: { start: 80.41, end: 94.8 },
    bpm: 67.37, chords: ["D7", "D7", "D7", "N"], project_bar: 5 },
];

const [source, output] = process.argv.slice(2);
assert.ok(source && output, "Usage: node benchmark-reference-segments.mjs <original Commons OGG> <new output directory>");
assert.equal(createHash("sha256").update(await readFile(source)).digest("hex"), sha256, "Wrong reference recording");
const out = path.resolve(output);
await mkdir(out, { mode: 0o700 });
const scratch = await mkdtemp(path.join(out, ".runs-"));
const ms = since => Math.round(performance.now() - since);

async function checkSegment(task, original, bass, segment, cello) {
  const start = segment.project_bar;
  const count = segment.chords.filter(chord => chord !== "N").length;
  const end = start + count;
  await task.setTimeline(segment.bpm, 4, 4, (await task.summary()).revision);
  const before = await task.summary();
  const celloBefore = (await task.regions(cello)).regions;
  const bassBefore = (await task.clips(bass)).clips;

  const started = performance.now();
  const active = await task.readReferenceRange(original.reference_id, segment.range);
  const readMs = ms(started);
  assert.equal(active.reference_id, original.reference_id);
  const calibrate = performance.now();
  const draft = await task.extractReference(active.reading_key, {
    bpm: segment.bpm, meter: "4/4", downbeat_seconds: segment.onsets[0],
  });
  const calibrationMs = ms(calibrate);
  assert.equal(draft.calibration_revision, 1);
  assert.equal(draft.fixed_grid, true);
  assert.deepEqual(draft.first_bars.map(bar => bar.chord), segment.chords);
  const sourceBoundaries = [...draft.first_bars.map(bar => bar.start_seconds), draft.first_bars.at(-1).end_seconds];
  const maxError = Math.max(...sourceBoundaries.map((second, index) => Math.abs(second - segment.onsets[index])));
  const bundle = await task.saveReference(draft.preview_id, true);
  const reference = { bundle_id: bundle, start_bar: 0, calibration_revision: draft.calibration_revision };
  if (count < segment.chords.length) {
    await assert.rejects(task.previewBass(bass, start, start + segment.chords.length, [], before.revision, reference),
      /bass_preview_reference_bars_unavailable/);
  }
  const rendering = performance.now();
  const preview = await task.previewBass(bass, start, end, [], before.revision, reference);
  const candidateMs = ms(rendering);
  const totalMs = ms(started);
  const report = preview.report.reference_harmony;
  assert.deepEqual(report.chords, segment.chords.slice(0, count));
  assert.deepEqual(report.source_range_seconds, { start: sourceBoundaries[0], end: sourceBoundaries[count] });
  assert.equal(report.source_sha256, sha256);
  assert.notDeepEqual(preview.original, preview.candidate);
  assert.equal(preview.original.byteLength, preview.candidate.byteLength);
  assert.deepEqual(await task.summary(), before);
  assert.deepEqual((await task.clips(bass)).clips, bassBefore);
  const applied = await task.applyBassPreview(preview.report.candidate_id);
  assert.equal(applied.revision, before.revision + 1);
  const after = await task.summary();
  assert.deepEqual(after.timeline, before.timeline);
  assert.deepEqual(after.tracks.filter(track => track.track_id !== bass), before.tracks.filter(track => track.track_id !== bass));
  assert.deepEqual((await task.regions(cello)).regions, celloBefore);
  const [changed] = (await task.clips(bass)).clips;
  const outside = note => note.start < start * 4 || note.start >= end * 4;
  assert.deepEqual(changed.notes.filter(outside), bassBefore[0].notes.filter(outside));
  assert.deepEqual(changed.cc, bassBefore[0].cc);
  assert.deepEqual(await task.render(start, end), preview.candidate);
  await task.edit(bass, "undo", [], applied.revision);
  assert.deepEqual((await task.clips(bass)).clips, bassBefore);
  assert.deepEqual(await task.render(start, end), preview.original);
  return {
    score_bar: segment.score_bar, analyzed_range_seconds: active.range, source_boundaries: sourceBoundaries,
    max_boundary_error_seconds: Number(maxError.toFixed(4)), chords: segment.chords, confidence: draft.confidence,
    bundle_id: bundle, candidate_source_range_seconds: report.source_range_seconds,
    read_ms: readMs, calibration_and_extract_ms: calibrationMs, candidate_ms: candidateMs, segment_to_candidate_ms: totalMs,
    confirmed_exact_apply_and_undo: true,
  };
}

try {
  const excerpts = [];
  for (const segment of segments) {
    const start = segment.onsets[0];
    const excerpt = path.join(scratch, `Bach cello ${segment.score_bar}.wav`);
    await run("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", path.resolve(source),
      "-af", `atrim=start=${start}:end=${segment.onsets.at(-1)},asetpts=PTS-STARTPTS`, "-map_metadata", "-1", "-c:a", "pcm_s24le", excerpt]);
    excerpts.push(excerpt);
  }
  const samples = [];
  for (let index = 1; index <= 3; index += 1) {
    const task = await openTask(path.join(scratch, String(index)), resources, process.execPath);
    try {
      const bass = (await task.add("原声贝斯", "gm.acoustic_bass")).addedTrack;
      await task.edit(bass, "apply", [
        { op: "clip_create", start: 0, length: 36 },
        { op: "clip_notes", clip_id: "@created",
          notes: Array.from({ length: 9 }, (_, i) => ({ pitch: 36, start: i * 4, length: 3, velocity: 64, channel: 0 })),
          cc: [{ beat: 2, controller: 11, value: 95, channel: 0 }] },
      ], (await task.summary()).revision);
      await task.gain(bass, -7, (await task.summary()).revision);
      const cellos = [];
      for (const [i, segment] of segments.entries()) {
        await task.setTimeline(segment.bpm, 4, 4, (await task.summary()).revision);
        const { track_id } = await task.importSample(null, excerpts[i], segment.project_bar * 4, (await task.summary()).revision);
        cellos.push(track_id);
      }
      for (const [i, segment] of segments.entries()) {
        await task.lockScope({ target: cellos[i], start_bar: segment.project_bar,
          end_bar: segment.project_bar + segment.chords.length, reason: "保留参考录音" });
      }
      const started = performance.now();
      const original = await task.readReference(path.resolve(source));
      const importMs = ms(started);
      const automatic = await task.extractReference(original.reading_key, {});
      const result = { run: index, import_ms: importMs, automatic_bpm: automatic.bpm, automatic_bars: automatic.bars, segments: [] };
      for (const [i, segment] of segments.entries()) {
        result.segments.push(await checkSegment(task, original, bass, segment, cellos[i]));
      }
      const saved = await task.referenceHarmonySources();
      assert.deepEqual(saved.map(item => item.bundle_id).sort(), result.segments.map(item => item.bundle_id).sort());
      samples.push(result);
      console.log(JSON.stringify(result));
    } finally {
      await task.close();
    }
  }
  await writeFile(path.join(out, "metrics.json"), JSON.stringify({
    source: sourceUrl, source_sha256: sha256, segments,
    opening_grid_error_at_bar_23_seconds: Number((segments[1].onsets[0] -
      (segments[0].onsets[0] + (segments[1].score_bar - 1) * 240 / segments[0].bpm)).toFixed(3)),
    samples,
  }, null, 2) + "\n");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
