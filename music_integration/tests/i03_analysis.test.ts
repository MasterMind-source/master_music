import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeMidiSummary, analyzeWavBuffer } from '../packages/core/analysis.js';
import { IntegrationError, SessionSummary } from '../packages/core/contracts.js';
import { MusicService, TOOL_NAMES } from '../packages/mcp-server/tools.js';

const REAL_ENGINE =
  process.env.HME_BINARY ??
  '/home/master/data/workspace/projects/msater_music/headless_music_engine/build/headless_engine';

function makePcm16Wav(sampleRate: number, samplesMono: number[]): Buffer {
  const channels = 2;
  const frames = samplesMono.length;
  const dataSize = frames * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i += 1) {
    const v = Math.max(-1, Math.min(1, samplesMono[i]!));
    const int16 = v >= 1 ? 32767 : v <= -1 ? -32768 : Math.round(v * 32767);
    const off = 44 + i * 4;
    buf.writeInt16LE(int16, off);
    buf.writeInt16LE(int16, off + 2);
  }
  return buf;
}

function makeSine(sampleRate: number, seconds: number, freqHz: number, amp: number): number[] {
  const n = Math.round(sampleRate * seconds);
  const out: number[] = new Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amp;
  }
  return out;
}

test('I03 analyzeWavBuffer accurately measures clean, clipped, silent, gapped, low and high WAVs', () => {
  const sr = 48000;

  // 1. Clean 440 Hz mid-band sine
  const cleanWav = makePcm16Wav(sr, makeSine(sr, 1.0, 440, 0.5));
  const clean = analyzeWavBuffer(cleanWav);
  assert.equal(clean.evidence_layer, 'fact');
  assert.equal(clean.human_audition_required, true);
  assert.equal(clean.non_silent, true);
  assert.equal(clean.has_clipping, false);
  assert.equal(clean.clipped_samples, 0);
  assert.ok(clean.coarse_spectrum_energy.mid_ratio > 0.9, `expected mid dominant, got ${JSON.stringify(clean.coarse_spectrum_energy)}`);

  // 2. Clipped sine
  const clippedWav = makePcm16Wav(sr, makeSine(sr, 0.5, 440, 1.5));
  const clipped = analyzeWavBuffer(clippedWav);
  assert.equal(clipped.has_clipping, true);
  assert.ok(clipped.clipped_samples > 100);
  assert.ok(clipped.technical_flags.includes('clipping_detected'));

  // 3. All silent WAV
  const silentWav = makePcm16Wav(sr, new Array(sr).fill(0));
  const silent = analyzeWavBuffer(silentWav);
  assert.equal(silent.non_silent, false);
  assert.ok(silent.technical_flags.includes('all_silent'));
  assert.equal(Number.isFinite(silent.peak_dbfs), true);
  assert.equal(Number.isFinite(silent.rms_dbfs), true);

  // 4. 1.0s silence gap in the middle
  const gappedSamples = [...makeSine(sr, 0.5, 440, 0.4), ...new Array(sr).fill(0), ...makeSine(sr, 0.5, 440, 0.4)];
  const gapped = analyzeWavBuffer(makePcm16Wav(sr, gappedSamples));
  assert.equal(gapped.non_silent, true);
  assert.ok(gapped.silent_segments.length >= 1, 'should detect 1s middle silence gap');
  assert.ok(gapped.silent_segments[0]!.duration_seconds >= 0.8);
  assert.ok(gapped.technical_flags.includes('long_silence_gap'));

  // 5. Low (100 Hz) vs High (6000 Hz) spectral separation
  const low = analyzeWavBuffer(makePcm16Wav(sr, makeSine(sr, 0.5, 100, 0.5)));
  const high = analyzeWavBuffer(makePcm16Wav(sr, makeSine(sr, 0.5, 6000, 0.5)));
  assert.ok(low.coarse_spectrum_energy.low_ratio > 0.85, `expected low_ratio > 0.85, got ${low.coarse_spectrum_energy.low_ratio}`);
  assert.ok(high.coarse_spectrum_energy.high_ratio > 0.85, `expected high_ratio > 0.85, got ${high.coarse_spectrum_energy.high_ratio}`);
});

test('I03 analyzeMidiSummary detects register overlap, low-end crowding, static velocity, and excludes Ch10 drums', () => {
  const summary: SessionSummary = {
    session_id: 's-i03',
    revision: 3,
    dirty: false,
    timeline: { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [
      {
        track_id: 'trk-drums',
        name: 'Drums',
        kind: 'midi',
        sound_binding: { sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.drums_standard', midi_channel: 9 },
        notes: [
          { pitch: 36, start: 0, length: 0.5, velocity: 100, channel: 9 },
          { pitch: 38, start: 1, length: 0.5, velocity: 95, channel: 9 },
          { pitch: 42, start: 2, length: 0.5, velocity: 80, channel: 9 },
        ],
        cc: [],
      },
      {
        track_id: 'trk-bass',
        name: 'Electric Bass',
        kind: 'midi',
        sound_binding: { sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.electric_bass_finger', midi_channel: 0 },
        notes: Array.from({ length: 8 }, (_, i) => ({ pitch: 40 + (i % 3), start: i * 0.5, length: 0.5, velocity: 90 })),
        cc: [],
      },
      {
        track_id: 'trk-piano',
        name: 'Piano',
        kind: 'midi',
        sound_binding: { sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano', midi_channel: 0 },
        notes: [
          { pitch: 41, start: 0, length: 2, velocity: 85 },
          { pitch: 60, start: 2, length: 2, velocity: 92 },
        ],
        cc: [],
      },
    ],
  };

  const result = analyzeMidiSummary(summary);
  assert.equal(result.evidence_layer, 'fact');
  assert.equal(result.human_audition_required, true);
  assert.equal(result.tracks.find((t) => t.track_id === 'trk-drums')?.is_drum_ch10, true);
  assert.equal(result.register_overlaps.length, 1);
  assert.equal(result.register_overlaps[0]!.track_a, 'trk-bass');
  assert.equal(result.register_overlaps[0]!.track_b, 'trk-piano');
  assert.equal(result.low_end_crowding.length, 1);
  assert.ok(result.technical_flags.includes('register_overlap_detected'));
  assert.ok(result.technical_flags.includes('low_end_crowding'));
  assert.ok(result.technical_flags.includes('static_velocity'));
  assert.ok(result.technical_flags.includes('zero_cc_expression'));
});

test('I03 real Ardour MCP exposes music_analyze_audio and music_analyze_midi with sandbox enforcement', async (t) => {
  assert.ok(TOOL_NAMES.includes('music_analyze_audio'));
  assert.ok(TOOL_NAMES.includes('music_analyze_midi'));
  assert.equal(TOOL_NAMES.length, 18);

  if (!existsSync(REAL_ENGINE)) {
    t.skip('real engine binary missing');
    return;
  }
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'i03-real-analysis-'));
  const svc = new MusicService({ binary: REAL_ENGINE, workspace: ws, backend: 'dummy' });
  await svc.start();
  try {
    await svc.invoke('music_create_project', { name: 'i03-analysis-demo' });
    await svc.invoke('music_set_timeline', { bpm: 120, numerator: 4, denominator: 4 });
    const drums = await svc.invoke('music_create_track', { kind: 'midi', name: 'Drums' });
    const piano = await svc.invoke('music_create_track', { kind: 'midi', name: 'Piano' });
    await svc.invoke('music_bind_sound', { track_id: drums.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.drums_standard' });
    await svc.invoke('music_bind_sound', { track_id: piano.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano' });
    await svc.invoke('music_midi_edit', {
      track_id: drums.track_id,
      notes: [
        { pitch: 36, start: 0, length: 0.5, velocity: 105 },
        { pitch: 38, start: 1, length: 0.5, velocity: 98 },
        { pitch: 36, start: 2, length: 0.5, velocity: 102 },
        { pitch: 38, start: 3, length: 0.5, velocity: 100 },
      ],
    });
    await svc.invoke('music_midi_edit', {
      track_id: piano.track_id,
      notes: [
        { pitch: 60, start: 0, length: 1, velocity: 85 },
        { pitch: 64, start: 1, length: 1, velocity: 92 },
        { pitch: 67, start: 2, length: 1.5, velocity: 98 },
      ],
      cc: [
        { controller: 64, beat: 0, value: 127 },
        { controller: 64, beat: 3.5, value: 0 },
      ],
    });
    await svc.invoke('music_save_verify', {});
    await svc.invoke('music_export_artifact', { artifact: 'artifacts/i03_test.wav', format: 'wav', start_bar: 0, end_bar: 1 });
    const stem = await svc.invoke('music_export_artifact', { artifact: 'artifacts/i03_piano_stem.wav', format: 'stem', track_id: piano.track_id, start_bar: 0, end_bar: 3 });
    assert.equal(stem.frames, 288000, `expected 3-bar (6s @ 120 BPM) stem = 288000 frames, got ${stem.frames}`);

    const audio = await svc.invoke('music_analyze_audio', { artifact: 'artifacts/i03_test.wav' });
    assert.equal(audio.evidence_layer, 'fact');
    assert.equal(audio.human_audition_required, true);
    assert.equal(audio.sample_rate, 48000);
    assert.equal(audio.non_silent, true);
    assert.equal(audio.has_clipping, false);
    assert.ok(audio.coarse_spectrum_energy.low_ratio + audio.coarse_spectrum_energy.mid_ratio + audio.coarse_spectrum_energy.high_ratio > 0.99);

    const midi = await svc.invoke('music_analyze_midi', {});
    assert.equal(midi.evidence_layer, 'fact');
    assert.equal(midi.track_count, 2);
    assert.equal(midi.total_notes, 7);
    assert.equal(midi.total_cc, 2);
    assert.equal(midi.tracks.find((tr: any) => tr.track_id === drums.track_id)?.is_drum_ch10, true);

    // Sandbox traversal rejection
    await assert.rejects(
      () => svc.invoke('music_analyze_audio', { artifact: '../escape.wav' }),
      (err: any) => err instanceof IntegrationError && err.code === 'artifact_path_unsafe',
    );

    const serialized = JSON.stringify({ audio, midi });
    assert.ok(!serialized.includes('/home/') && !serialized.includes('/tmp/') && !serialized.includes('route_pbd_id'), 'no host/internal leaks');
  } finally {
    await svc.adapter.close();
  }
});
