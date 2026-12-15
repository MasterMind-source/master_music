import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DemucsBasicPitchProvider, wavPcm16 } from '../packages/core/amt-providers.js';
import { AudioDecodeProcessRegistry, decodeAmtStereo, ingestAudio } from '../packages/core/audio-ingest.js';
import { normalizedBeatMapper, readAudioWithBeatGrid, type BeatGrid } from '../packages/core/audio-reader.js';
import { postProcessTranscriptionTracks, TranscriptionRegistry, type TranscribedTrackData } from '../packages/core/audio-transcriber.js';
import { parseMidiBuffer } from '../packages/core/midi-io.js';

const worker = path.resolve('scripts/amt_worker.py');
const mono = new Float32Array(22050);
const grid: BeatGrid = {
  originSeconds: 10,
  beats: [
    { seconds: 10.25, quarter: -1, confidence: 0.9, observed: true },
    { seconds: 10.75, quarter: 0, confidence: 0.9, observed: true },
    { seconds: 11.5, quarter: 1, confidence: 0, observed: false },
    { seconds: 12, quarter: 2, confidence: 0.9, observed: true },
  ],
  anacrusisBeats: 1.5, confidence: 0.8, secondsPerBeatBefore: 0.5, secondsPerBeatAfter: 0.5,
};

const near = (actual: number, expected: number, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < tolerance, `expected ${expected}, received ${actual}`);

function snapshot(bytes = wavPcm16({ mono, sampleRate: 22050 }), extension = '.wav') {
  return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), extension, source_ref: 'audio:fixture' };
}

test('V3.8 beat grid warps both note boundaries, preserves a pickup and extrapolates at both ends', () => {
  const beat = normalizedBeatMapper(120, grid);
  near(beat(0), 0);
  near(beat(0.125), 0.25);
  near(beat(0.75), grid.anacrusisBeats);
  near(beat(1.125), 2);
  near(beat(2.25), 4);
  near(beat(1.8) - beat(1.125), 1.1);
  near(normalizedBeatMapper(120, { ...grid, confidence: 0.2 })(1.125), 2.25);
  near(normalizedBeatMapper(120, { ...grid, secondsPerBeatBefore: 0 })(1.125), 2.25);
});

test('V3.8 reader exposes all beats independently of the public anchor summary', async () => {
  const rate = 22050;
  const clicks = new Float32Array(rate * 12);
  for (let beat = 0; beat < 23; beat++) {
    const start = Math.round((0.25 + beat * 0.5) * rate);
    for (let i = 0; i < 600; i++) clicks[start + i] = Math.sin(2 * Math.PI * i * 700 / rate) * Math.exp(-i / 120) / (beat % 3 ? 3 : 1.1);
  }
  const audio = await ingestAudio(snapshot(wavPcm16({ mono: clicks, sampleRate: rate })), new AudioDecodeProcessRegistry());
  const { report, beatGrid } = await readAudioWithBeatGrid(audio, { bpm_hint: 120, meter_hint: { numerator: 6, denominator: 8 } });
  assert.ok(beatGrid && beatGrid.beats.length > 16);
  assert.equal(beatGrid.originSeconds, audio.range.start);
  assert.ok(beatGrid.beats.some((beat) => beat.observed && beat.confidence > 0));
  assert.equal(report.musical.meter.status, 'estimated');
  assert.ok(!('beatGrid' in report));
  assert.ok(report.musical.tempo.status === 'estimated' && report.musical.tempo.beat_times_summary.anchors_seconds.length <= 16);
});

test('V3.8 stereo PCM WAV interleaves channels and AMT preserves high frequencies from the same snapshot', async () => {
  const left = Float32Array.from({ length: 4410 }, (_, i) => 0.8 * Math.cos(i * 2 * Math.PI * 14000 / 44100));
  const right = left.map((value) => -value / 2);
  const bytes = wavPcm16({ mono, sampleRate: 22050, stereo: { left, right, sampleRate: 44100 } });
  assert.equal(bytes.readUInt16LE(22), 2);
  assert.equal(bytes.readUInt32LE(24), 44100);
  assert.equal(bytes.readUInt32LE(28), 176400);
  assert.equal(bytes.readUInt16LE(32), 4);
  assert.equal(bytes.readUInt32LE(40), left.length * 4);
  assert.equal(bytes.readInt16LE(44), Math.round(left[0] * 32767));
  assert.equal(bytes.readInt16LE(46), Math.round(right[0] * 32767));
  assert.equal(wavPcm16({ mono, sampleRate: 22050 }).readUInt16LE(22), 1);

  const source = snapshot(bytes);
  const decoder = new AudioDecodeProcessRegistry();
  const audio = await ingestAudio(source, decoder, { startSeconds: 0.025, endSeconds: 0.075 });
  const stereo = await decodeAmtStereo(source, decoder, { startSeconds: audio.range.start, endSeconds: audio.range.end });
  assert.equal(stereo.sampleRate, 44100);
  assert.equal(stereo.left.length, Math.round((audio.range.end - audio.range.start) * 44100));
  for (let i = 0; i < 25; i++) {
    near(stereo.left[i], left[i + Math.floor(audio.range.start * 44100)], 0.00006);
    near(stereo.right[i], right[i + Math.floor(audio.range.start * 44100)], 0.00006);
  }
  const flac = spawnSync('ffmpeg', ['-v', 'error', '-f', 'wav', '-i', 'pipe:0', '-f', 'flac', 'pipe:1'], { input: bytes });
  if ((flac.error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
    assert.equal(flac.status, 0, flac.stderr.toString());
    const encoded = snapshot(flac.stdout, '.flac');
    const decoded = await decodeAmtStereo(encoded, decoder, { startSeconds: 0, endSeconds: 0.1 });
    assert.equal(decoded.sampleRate, 44100);
    assert.equal(decoded.left.length, left.length);
    for (let i = 0; i < 25; i++) {
      near(decoded.left[i], left[i], 0.00006);
      near(decoded.right[i], right[i], 0.00006);
    }
  }
  await assert.rejects(decodeAmtStereo(source, decoder, { endSeconds: 301 }), { code: 'amt_stereo_resource_limit_exceeded' });
  await assert.rejects(decodeAmtStereo(source, decoder, { endSeconds: 0.1, signal: AbortSignal.abort() }), { code: 'audio_read_cancelled' });
});

test('V3.8 worker detects simultaneous drums, dynamic confidence and open-hat choke', (t) => {
  if (spawnSync('python3', ['-B', '-c', 'import numpy']).status !== 0) return t.skip('optional NumPy unavailable');
  const harness = `
import json, numpy as np, runpy, sys
detect = runpy.run_path(sys.argv[1])["drum_onsets"]
rate = 44100
samples = np.zeros((2 * rate, 2), dtype=np.float32)
def hit(at, duration, frequencies, amplitude, channel, decay=None):
    time = np.arange(round(duration * rate)) / rate
    envelope = np.exp(-time / (decay or duration / 4)) * np.minimum(1, time / .002)
    signal = sum(np.sin(2 * np.pi * freq * time) for freq in frequencies) / len(frequencies)
    start = round(at * rate)
    samples[start:start + len(time), channel] += amplitude * envelope * signal
hit(.2, .11, [68], .7, 0)
hit(.2, .07, [550, 1100, 1600, 2990], .65, 1)
hit(.2, .045, [8800, 10450, 13700], .65, 0)
hit(.46, .19, [9000, 10550, 14000], .65, 0, .10)
hit(.59, .045, [8800, 10450, 13700], .8, 0)
hit(.78, .18, [155], .7, 1)
hit(1, .18, [276], .7, 1)
hit(1.19, .45, [12900, 14500], .6, 1, .20)
hit(1.65, .30, [6050, 6200], .6, 0, .20)
print(json.dumps(detect(samples, rate, 120)))
`;
  const notes = JSON.parse(execFileSync('python3', ['-B', '-c', harness, worker], { encoding: 'utf8' })) as TranscribedTrackData['notes'];
  assert.deepEqual(notes.map((note) => note.pitch), [36, 38, 42, 46, 42, 45, 47, 49, 51]);
  assert.ok(notes.slice(0, 3).every((note) => Math.abs(note.start - 0.4) < 0.03));
  near(notes[3].start + notes[3].length, notes[4].start);
  assert.ok(new Set(notes.map((note) => note.confidence)).size > 3);
  assert.ok(new Set(notes.map((note) => note.velocity)).size > 3);
});

test('V4.1 drum worker retains kick, snare backbeats and closed hats over dense guitar bleed', (t) => {
  if (spawnSync('python3', ['-B', '-c', 'import numpy']).status !== 0) return t.skip('optional NumPy unavailable');
  const harness = `
import json, numpy as np, runpy, sys
detect = runpy.run_path(sys.argv[1])["drum_onsets"]
rate = 44100
samples = np.zeros((4 * rate, 2), dtype=np.float32)
time = np.arange(len(samples)) / rate
# Modulated harmonics of a low guitar note with saturated upper partials.
guitar = np.tanh(2 * (np.sin(2 * np.pi * 155 * time) + .6 * np.sin(2 * np.pi * 276 * time)))
samples[:, 0] = .07 * guitar * (.25 + .75 * np.maximum(0, np.sin(16 * np.pi * time)))
def hit(at, duration, decay, frequencies, amplitude, channel):
    time = np.arange(round(duration * rate)) / rate
    envelope = np.exp(-time / decay) * np.minimum(1, time / .002)
    signal = sum(np.sin(2 * np.pi * freq * time) for freq in frequencies) / len(frequencies)
    start = round(at * rate)
    samples[start:start + len(time), channel] += amplitude * envelope * signal
for index in range(16):
    at = .10 + index * .23
    hit(at, .045, .011, [8800, 10450, 13700], .65, 1)
    if index % 4 == 0:
        hit(at, .10, .025, [68], .65, 1)
    if index % 4 == 2:
        hit(at, .07, .018, [550, 1100, 1600, 2990], .65, 1)
    # Short repeated transients with a quieter, sustained high-frequency residue.
    hit(at + .075, .13, .11, [9000, 10700], .10, 0)
print(json.dumps(detect(samples, rate, 120)))
`;
  const notes = JSON.parse(execFileSync('python3', ['-B', '-c', harness, worker], { encoding: 'utf8' })) as TranscribedTrackData['notes'];
  const byPitch = (pitch: number) => notes.filter((note) => note.pitch === pitch);
  assert.equal(byPitch(36).length, 4);
  assert.equal(byPitch(38).length, 4);
  assert.equal(byPitch(42).length, 16);
  assert.ok(byPitch(38).every((note, index) => Math.abs(note.start / 2 - (0.56 + index * 0.92)) < 0.02));
  assert.deepEqual(notes.filter(({ pitch }) => ![36, 38, 42].includes(pitch)), []);
});

test('V3.8 transcription keeps same-role stem identities and programs in report and SMF1', async () => {
  const audio = await ingestAudio(snapshot(), new AudioDecodeProcessRegistry());
  const { report: reading } = await readAudioWithBeatGrid(audio);
  reading.analyzed_range_seconds = { start: 10, end: 13 };
  const tracks: TranscribedTrackData[] = [
    { stem_name: 'guitar', name: 'Guitar', program: 24, channel: 4, role: 'harmony', confidence: 0.8,
      notes: [{ start: 1.5, length: 1.5, pitch: 60, velocity: 96 }] },
    { stem_name: 'piano', name: 'Piano', program: 0, channel: 5, role: 'harmony', confidence: 0.9,
      notes: [{ start: 0, length: 1, pitch: 64, velocity: 90 }] },
    { stem_name: 'vocals', name: 'Vocals', program: 0, channel: 3, role: 'melody', confidence: 0.9, notes: [] },
  ];
  const registry = new TranscriptionRegistry([{
    id: 'test_stems', version: '1', isAvailable: () => true, async transcribe() { return tracks; },
  }], { includeBuiltinAmt: false });
  const result = await registry.transcribe(audio, reading, { provider: 'test_stems', beatGrid: grid, signal: new AbortController().signal });
  assert.deepEqual(result.report.tracks.map(({ stem_name, name, program, channel }) => [stem_name, name, program, channel]),
    [['guitar', 'Guitar', 24, 4], ['piano', 'Piano', 0, 5]]);
  const midi = parseMidiBuffer(result.midi);
  assert.equal(midi.format, 1);
  assert.deepEqual(midi.tracks.map(({ name, program, channel }) => [name, program, channel]),
    [['Guitar', 24, 4], ['Piano', 0, 5]]);
  near(midi.tracks[0].notes[0].start, 1.5);
  near(midi.tracks[0].notes[0].length, 1);
});

test('V3.8 conservative post processing keeps grace, blue and passing notes and trims same-pitch overlaps', async () => {
  const audio = await ingestAudio(snapshot(), new AudioDecodeProcessRegistry());
  const { report: reading } = await readAudioWithBeatGrid(audio);
  reading.analyzed_range_seconds = { start: 0, end: 4 };
  reading.musical.groove = { status: 'estimated', swing_offset: 0.16, syncopation: 0, confidence: 0.85,
    onset_density_per_beat: 2, percussive_strength: 0.3 };
  const notes = [
    { start: 0.65, length: 0.5, pitch: 60, velocity: 90 },
    { start: 0.75, length: 0.05, pitch: 61, velocity: 44, confidence: 0.12 },
    { start: 0.81, length: 0.04, pitch: 66, velocity: 60 },
    { start: 1, length: 0.20, pitch: 60, velocity: 80 },
    { start: 1.23, length: 0.05, pitch: 62, velocity: 68 },
    { start: 4, length: 0.02, pitch: 120, velocity: 25, confidence: 0.08 },
    { start: 5, length: 0.11, pitch: 19, velocity: 30, confidence: 0.3 },
    { start: 6, length: 0.12, pitch: 104, velocity: 90, confidence: 0.9 },
  ];
  const [track] = postProcessTranscriptionTracks(
    [{ name: 'Lead', role: 'lead', channel: 0, confidence: 0.8, notes }],
    { mono, sampleRate: 22050, reading, bpm: 120, meter: { numerator: 4, denominator: 4 }, signal: new AbortController().signal });
  assert.deepEqual(track.notes.map((note) => note.pitch), [60, 61, 66, 60, 62, 104]);
  near(track.notes[0].start, 0.652);
  assert.ok(track.notes[0].start + track.notes[0].length <= track.notes[3].start);
  near(track.notes[1].start, 0.75);
  near(notes[0].start, 0.65);
});

test('V3.8 selects a trusted 4-stem checkpoint when six stems are absent and rejects an invalid present six-stem weight', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v38-weights-'));
  const models = path.join(root, 'models');
  const dirs = ['basic_pitch', 'hub', 'hub/checkpoints'];
  t.after(async () => {
    for (const dir of ['', ...dirs]) await fs.chmod(path.join(models, dir), 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(models, 'basic_pitch'), { recursive: true });
  await fs.mkdir(path.join(models, 'hub/checkpoints'), { recursive: true });
  const base = 'basic_pitch/nmp.onnx';
  const four = 'hub/checkpoints/955717e8-8726e21a.th';
  const six = 'hub/checkpoints/5c90dfd2-34c22ccb.th';
  await fs.writeFile(path.join(models, base), 'basic pitch fixture', { mode: 0o400 });
  await fs.writeFile(path.join(models, four), 'four stem fixture', { mode: 0o400 });
  for (const dir of [...dirs, '']) await fs.chmod(path.join(models, dir), 0o500);
  const env = async (relatives: string[]) => ({ ...process.env, HME_AMT_MODEL_DIR: models,
    HME_AMT_WEIGHT_STAT: JSON.stringify(Object.fromEntries(await Promise.all(relatives.map(async (relative) => {
      const st = await fs.lstat(path.join(models, relative), { bigint: true });
      return [relative, [st.dev, st.ino, st.size].map(String)];
    })))) });
  const harness = `
import hashlib, runpy, sys
worker = runpy.run_path(sys.argv[1])
worker["MANIFEST"]["hub/checkpoints/955717e8-8726e21a.th"]["sha256"] = hashlib.sha256(b"four stem fixture").hexdigest()
root, relative, identities = worker["model_weights"]("demucs_basic_pitch")
worker["verified_demucs_bytes"](root, relative, identities)
print(relative.name)
`;
  assert.equal(execFileSync('python3', ['-B', '-c', harness, worker], { env: await env([base, four]), encoding: 'utf8' }).trim(), path.basename(four));

  await fs.chmod(path.dirname(path.join(models, six)), 0o700);
  await fs.writeFile(path.join(models, six), 'invalid six stem checkpoint', { mode: 0o400 });
  await fs.chmod(path.dirname(path.join(models, six)), 0o500);
  const probeEnv = await env([base, six]);
  const status = execFileSync('python3', ['-B', worker, '--probe', 'demucs_basic_pitch'], { env: probeEnv, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(status), { available: false, reason: 'amt_model_weight_hash_mismatch' });
  const python = execFileSync('python3', ['-B', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  const old = [process.env.HME_AMT_PYTHON, process.env.HME_AMT_MODEL_DIR];
  process.env.HME_AMT_PYTHON = python;
  process.env.HME_AMT_MODEL_DIR = models;
  try {
    const provider = new DemucsBasicPitchProvider();
    const signal = new AbortController().signal;
    assert.equal((await provider.probe(signal)).reason, 'amt_model_weight_hash_mismatch');
    const audio = await ingestAudio(snapshot(), new AudioDecodeProcessRegistry());
    const { report: reading } = await readAudioWithBeatGrid(audio);
    const registry = new TranscriptionRegistry([provider], { includeBuiltinAmt: false });
    await assert.rejects(registry.transcribe(audio, reading, { signal }), { code: 'amt_model_weight_hash_mismatch' });
  } finally {
    for (const [i, key] of ['HME_AMT_PYTHON', 'HME_AMT_MODEL_DIR'].entries()) {
      if (old[i] === undefined) delete process.env[key]; else process.env[key] = old[i];
    }
  }
});

test('Phase 1A stem quota counts leased entries and evicts them only after release', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'phase1a-cache-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const python = process.platform === 'win32' ? 'python.exe' : 'python3';
  execFileSync(python, ['-B', '-c', `
import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import amt_cache

base = Path(sys.argv[2])
cache = base / 'cache'
os.environ['HME_AMT_CACHE_DIR'] = str(cache)
amt_cache.QUOTA = 30
first, second = base / 'one.wav', base / 'two.wav'
first.write_bytes(b'1')
second.write_bytes(b'2')
def build(stage):
    (stage / 'stem.wav').write_bytes(b's' * 12)
def open_stems(source, builder=build):
    return amt_cache.stems(source, 'digest', 'cpu', {'stem.wav'}, 24, builder)
with open_stems(first) as entry:
    key = entry.name
with open_stems(first, lambda _: sys.exit(2)) as hit:
    assert hit == entry
with amt_cache.audition_lease(cache, key):
    try:
        with open_stems(second):
            sys.exit(3)
    except amt_cache.CacheFull:
        assert entry.exists()
with open_stems(second) as replacement:
    assert replacement.is_dir() and not entry.exists()
`, path.dirname(worker), root], { stdio: 'pipe' });
});
