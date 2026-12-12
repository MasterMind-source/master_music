import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomInt } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { openTask } from "../build/runtime/session.mjs";

const run = promisify(execFile);
const resources = path.resolve(import.meta.dirname, "../build/runtime");
const sourceUrl = "https://commons.wikimedia.org/wiki/File:Satie_Gymnopedie_No_1_performed_by_Michael_Laucke.flac";
const licenseUrl = "https://creativecommons.org/licenses/by-sa/4.0/";
const sha256 = "b284038a8bc0d7c6faf36f430cfbca965da3334f0cd2532560d864b0859c85a0";
const calibration = { bpm: 81.36, meter: "3/4" };
const crop = { sampleRate: 44100, startSample: 3969, endSample: 400869 };
const onsets = [0.090, 2.205, 4.490, 6.705, 8.940];

const [source, output, mode] = process.argv.slice(2);
assert.ok(source && output && (!mode || mode === "--mark-downbeat"),
  "Usage: node benchmark-reference.mjs <original Commons FLAC> <new output directory> [--mark-downbeat]");
const markDownbeat = mode === "--mark-downbeat";
assert.equal(createHash("sha256").update(await readFile(source)).digest("hex"), sha256, "Wrong reference recording");
await mkdir(output, { mode: 0o700 });
const out = path.resolve(output);
const scratch = await mkdtemp(path.join(out, ".runs-"));
const excerpt = path.join(scratch, "Laucke - Gymnopedie No. 1.flac");
const ffmpeg = (args) => run("ffmpeg", ["-nostdin", "-hide_banner", ...args], { timeout: 30000 });
const ms = (since) => Math.round(performance.now() - since);

async function audition(index) {
  const root = path.join(scratch, String(index));
  const task = await openTask(root, resources, process.execPath);
  try {
    const fresh = await task.summary();
    await task.setTimeline(calibration.bpm, 3, 4, fresh.revision);
    const { track_id: guitar } = await task.importSample(null, excerpt, 0, (await task.summary()).revision);
    const bass = (await task.add("原声贝斯", "gm.acoustic_bass")).addedTrack;
    const pitch = [38, 33, 38, 33, 38];
    await task.edit(bass, "apply", [
      { op: "clip_create", start: 0, length: 15 },
      { op: "clip_notes", clip_id: "@created",
        notes: pitch.map((key, i) => ({ pitch: key, start: i * 3, length: 2.5, velocity: 64, channel: 0 })),
        cc: [{ beat: 1, controller: 11, value: 95, channel: 0 }],
      },
    ], (await task.summary()).revision);
    await task.gain(bass, -7, (await task.summary()).revision);
    await task.lockScope({ target: guitar, start_bar: 0, end_bar: 4, reason: "保留原录音" });
    const before = await task.summary();
    const guitarBefore = (await task.regions(guitar)).regions;
    const bassBefore = (await task.clips(bass)).clips;

    const start = performance.now();
    const reading = await task.readReference(markDownbeat ? path.resolve(source) : excerpt);
    const readMs = ms(start);
    const uncalibrated = await task.extractReference(reading.reading_key, {});
    const uncalibratedMs = ms(start) - readMs;
    assert.equal(uncalibrated.usable_bars, 0);
    await assert.rejects(task.saveReference(uncalibrated.preview_id, true), /没有可用和弦/);
    const calibrate = performance.now();
    const draft = await task.extractReference(reading.reading_key,
      markDownbeat ? { ...calibration, downbeat_seconds: onsets[0] } : calibration);
    const calibrationMs = ms(calibrate);
    assert.equal(draft.calibration_revision, 1);
    assert.equal(draft.fixed_grid, true);
    if (markDownbeat) {
      assert.equal(draft.calibration.downbeat_seconds, onsets[0]);
      assert.equal(draft.first_bars[0].start_seconds, onsets[0]);
    } else assert.equal(draft.usable_bars, 4);
    await assert.rejects(task.saveReference(draft.preview_id, false), /low_confidence_reference_requires_review/);
    const bundleId = await task.saveReference(draft.preview_id, true);
    const previewOptions = { bundle_id: bundleId, start_bar: 0, calibration_revision: draft.calibration_revision };
    const previewStart = performance.now();
    const preview = await task.previewBass(bass, 0, 4, [], before.revision, previewOptions);
    const candidateMs = ms(previewStart);
    const totalMs = ms(start);
    assert.deepEqual(await task.summary(), before);
    assert.deepEqual((await task.clips(bass)).clips, bassBefore);
    assert.deepEqual((await task.regions(guitar)).regions, guitarBefore);
    assert.deepEqual(preview.report.reference_harmony.chords, ["D", "A", "D", "Amaj7"]);
    assert.notDeepEqual(preview.original, preview.candidate);
    assert.equal(preview.original.byteLength, preview.candidate.byteLength);
    const applied = await task.applyBassPreview(preview.report.candidate_id);
    assert.equal(applied.revision, before.revision + 1);
    assert.deepEqual(await task.render(0, 4), preview.candidate);
    const after = await task.summary();
    assert.deepEqual(after.timeline, before.timeline);
    assert.deepEqual(after.tracks.find(track => track.track_id === guitar), before.tracks.find(track => track.track_id === guitar));
    assert.deepEqual((await task.regions(guitar)).regions, guitarBefore);
    const [changedBass] = (await task.clips(bass)).clips;
    assert.deepEqual(changedBass.cc, bassBefore[0].cc);
    assert.deepEqual(changedBass.notes.filter(note => note.start >= 12), bassBefore[0].notes.filter(note => note.start >= 12));
    await task.edit(bass, "undo", [], applied.revision);
    assert.deepEqual((await task.clips(bass)).clips, bassBefore);
    assert.deepEqual(await task.render(0, 4), preview.original);
    return {
      preview,
      results: {
        read_ms: readMs, uncalibrated_extract_ms: uncalibratedMs, calibration_and_extract_ms: calibrationMs,
        candidate_ms: candidateMs, reference_to_candidate_ms: totalMs,
        calibrations: draft.calibration_revision, draft_confidence: draft.confidence, source_bars: draft.first_bars.slice(0, 4),
        notes_added: preview.report.notes_added, notes_removed: preview.report.notes_removed,
        loudness: preview.report.loudness, modified_revisions: applied.revision - before.revision,
        confirmed_guitar_unchanged: true, confirmed_exact_apply_and_undo: true,
      },
    };
  } finally {
    await task.close();
  }
}

async function exportBlind(preview) {
  const match = preview.report.loudness?.match;
  assert.ok(match, "Loudness matching needs both renders to be measurable");
  const ordered = randomInt(2) === 0 ? ["original", "candidate"] : ["candidate", "original"];
  const blind = [];
  for (const [index, kind] of ordered.entries()) {
    const input = path.join(scratch, kind + ".wav");
    const name = String(index + 1) + ".wav";
    const file = path.join(out, name);
    await writeFile(input, preview[kind]);
    await ffmpeg(["-loglevel", "error", "-i", input, "-map_metadata", "-1",
      "-af", `volume=${match[kind + "_gain_db"]}dB:precision=double`, "-c:a", "pcm_f32le", file]);
    const { stderr } = await ffmpeg(["-i", file, "-af", "loudnorm=print_format=json", "-f", "null", "-"]);
    const stats = JSON.parse(/\{\s*"input_i"\s*:[^{}]+\}/u.exec(stderr)?.[0] ?? "null");
    assert.ok(stats);
    const integrated_lufs = Number(stats.input_i);
    const true_peak_dbtp = Number(stats.input_tp);
    assert.ok(Number.isFinite(integrated_lufs) && Number.isFinite(true_peak_dbtp));
    assert.ok(true_peak_dbtp <= match.true_peak_ceiling_dbtp + 0.03);
    blind.push({ name, integrated_lufs, true_peak_dbtp });
  }
  assert.ok(Math.abs(blind[0].integrated_lufs - blind[1].integrated_lufs) <= 0.1);
  await writeFile(path.join(out, "reveal.json"), JSON.stringify(Object.fromEntries(
    ordered.map((kind, index) => [String(index + 1) + ".wav", kind]),
  ), null, 2) + "\n");
  await writeFile(path.join(out, "README.md"), `# 同响度试听

可按任意顺序播放 1.wav 和 2.wav，使用同一个播放器音量。听完可记下偏好（1、2 或无偏好），再补一句贝斯与吉他的融合、拍感或留白感受。版本对应关系在 reveal.json。

录音为 Erik Satie 的《第一号吉诺佩蒂》，由 Michael Laucke 改编并演奏。试听文件截取吉他录音、加入本项目贝斯并匹配响度，按 [CC BY-SA 4.0](${licenseUrl}) 提供。 [录音来源](${sourceUrl})
`);
  return blind;
}

try {
  await ffmpeg(["-loglevel", "error", "-i", path.resolve(source), "-af",
    `atrim=start_sample=${crop.startSample}:end_sample=${crop.endSample},asetpts=PTS-STARTPTS`, "-c:a", "flac", excerpt]);
  const runs = [];
  let blind;
  for (let index = 1; index <= 3; index++) {
    const { preview, results } = await audition(index);
    runs.push(results);
    console.log(JSON.stringify({ run: index, ...results }));
    if (index === 1) blind = await exportBlind(preview);
  }
  await writeFile(path.join(out, "metrics.json"), JSON.stringify({
    source: sourceUrl, source_sha256: sha256, crop, onsets,
    calibration: markDownbeat ? { ...calibration, downbeat_seconds: onsets[0] } : calibration, runs, blind,
  }, null, 2) + "\n");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
