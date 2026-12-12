import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { measureAuditionPair } from '../packages/core/audition-loudness.js';
import { SubprocessGroupRegistry } from '../packages/core/subprocess-groups.js';

const sampleRate = 48000;
const reference = path.resolve(import.meta.dirname,
  '../../examples/knock-fate-showcase/audio/knock-huqin-expression-extended.wav');

async function audioFile(file: string, frames: number, sample: (frame: number) => number) {
  const bytes = Buffer.alloc(44 + frames * 8);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(3, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 8, 28);
  bytes.writeUInt16LE(8, 32);
  bytes.writeUInt16LE(32, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let frame = 0; frame < frames; frame++) {
    const value = sample(frame);
    bytes.writeFloatLE(value, 44 + frame * 8);
    bytes.writeFloatLE(value, 48 + frame * 8);
  }
  await fs.writeFile(file, bytes);
  return file;
}

function compareWithEbur128(binary: string, file: string, integrated: number, peak: number) {
  const result = spawnSync(binary, [
    '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-i', file,
    '-af', 'ebur128=peak=true', '-f', 'null', '-',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const summary = result.stderr.split('Summary:').at(-1)!;
  const expectedI = Number(/I:\s+([+-]?[\d.]+) LUFS/.exec(summary)?.[1]);
  const expectedPeak = Number(/Peak:\s+([+-]?[\d.]+) dB(?:FS|TP)/.exec(summary)?.[1]);
  assert.ok(Math.abs(integrated - expectedI) <= 0.2, `${integrated} vs ${expectedI} LUFS`);
  assert.ok(Math.abs(peak - expectedPeak) <= 0.3, `${peak} vs ${expectedPeak} dBTP`);
}

test('audition metering compares the showcase and a transient with FFmpeg and reports unmeasurable excerpts', async t => {
  const executable = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const binary = process.env.HME_DECODER_DIR ? path.join(process.env.HME_DECODER_DIR, executable) : executable;
  if (spawnSync(binary, ['-version']).status !== 0) return t.skip('FFmpeg is unavailable');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'audition-loudness-'));
  const registry = new SubprocessGroupRegistry();
  t.after(async () => {
    await registry.closeAll();
    await fs.rm(root, { recursive: true, force: true });
  });
  const range = (seconds: number) => ({ start_sample: 0, end_sample: sampleRate * seconds, sample_rate: sampleRate });
  // A 12 kHz burst with a 45-degree phase can peak between the 48 kHz samples.
  const burst = await audioFile(path.join(root, 'burst.wav'), sampleRate, frame =>
    frame >= 12000 && frame < 18000 ? Math.sin(frame * Math.PI / 2 + Math.PI / 4) : 0);
  const silence = await audioFile(path.join(root, 'silence.wav'), sampleRate, () => 0);
  const quiet = await audioFile(path.join(root, 'quiet.wav'), sampleRate, frame => 0.00002 * Math.sin(frame * Math.PI / 24));
  const short = await audioFile(path.join(root, 'short.wav'), sampleRate / 5, frame => 0.1 * Math.sin(frame * Math.PI / 24));

  const mix = await measureAuditionPair({ original: reference, candidate: reference }, range(26), registry);
  assert.equal(mix.original.status, 'ok');
  compareWithEbur128(binary, reference, mix.original.integrated_lufs!, mix.original.true_peak_dbtp!);
  const transient = await measureAuditionPair({ original: burst, candidate: burst }, range(1), registry);
  assert.equal(transient.original.status, 'ok');
  compareWithEbur128(binary, burst, transient.original.integrated_lufs!, transient.original.true_peak_dbtp!);
  assert.ok(transient.original.true_peak_dbtp! > -1);
  assert.ok(transient.match!.original_gain_db < 0);
  assert.equal(transient.match!.original_gain_db, transient.match!.candidate_gain_db);
  assert.ok(transient.original.true_peak_dbtp! + transient.match!.original_gain_db <= -1 + 1e-8);

  const quietPair = await measureAuditionPair({ original: silence, candidate: quiet }, range(1), registry);
  assert.deepEqual(quietPair.original, { status: 'silence', integrated_lufs: null, true_peak_dbtp: null });
  assert.equal(quietPair.candidate.status, 'below_gate');
  assert.ok(Number.isFinite(quietPair.candidate.true_peak_dbtp));
  assert.equal(quietPair.match, null);
  const shortPair = await measureAuditionPair({ original: short, candidate: short }, range(0.2), registry);
  assert.equal(shortPair.original.status, 'too_short');
  assert.equal(shortPair.original.integrated_lufs, null);
  assert.ok(Number.isFinite(shortPair.original.true_peak_dbtp));
  assert.equal(shortPair.match, null);
});

test('missing FFmpeg returns an optional measurement without invalidating the audition', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'audition-no-decoder-'));
  const registry = new SubprocessGroupRegistry();
  const previous = process.env.HME_DECODER_DIR;
  process.env.HME_DECODER_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.HME_DECODER_DIR;
    else process.env.HME_DECODER_DIR = previous;
    await registry.closeAll();
    await fs.rm(root, { recursive: true, force: true });
  });
  const missing = await measureAuditionPair({ original: reference, candidate: reference },
    { start_sample: 0, end_sample: 26 * sampleRate, sample_rate: sampleRate }, registry);
  assert.deepEqual(missing.original, {
    status: 'unavailable', reason: 'decoder_unavailable', integrated_lufs: null, true_peak_dbtp: null,
  });
  assert.deepEqual(missing.candidate, missing.original);
  assert.equal(missing.match, null);
});
