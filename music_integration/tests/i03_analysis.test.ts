import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeMidiSummary, analyzeStemSignal, analyzeWavBuffer, spectrumFftSize } from '../packages/core/analysis.js';
import { IntegrationError, SessionSummary } from '../packages/core/contracts.js';
import { MusicService, TOOL_NAMES } from '../packages/mcp-server/tools.js';

const REAL_ENGINE =
  process.env.HME_BINARY ??
  path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');

function makePcm16Wav(sampleRate: number, samplesMono: number[], channels = 2, gain = (_channel: number) => 1): Buffer {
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
    for (let ch = 0; ch < channels; ch++) buf.writeInt16LE(Math.round(int16 * gain(ch)), 44 + (i * channels + ch) * 2);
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

test('I03 real engine exposes music_analyze_audio and music_analyze_midi with sandbox enforcement', async (t) => {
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

test('BS.1770 reference gains and complete 400 ms blocks on a 100 ms grid', () => {
  for (const rate of [44100, 48000, 96000, 192000]) {
    const measure = (hz: number) => analyzeWavBuffer(makePcm16Wav(rate, makeSine(rate, 0.5, hz, 0.1), 1)).k_weighted_lufs!;
    const levels = [measure(100), measure(1000), measure(3000)];
    assert.ok(levels[2]! > levels[1]! && levels[1]! > levels[0]!);
    for (const [index, expected] of [-24.86, -23.01, -19.89].entries()) {
      assert.ok(Math.abs(levels[index]! - expected) < 0.15, JSON.stringify({ rate, levels }));
    }
  }
  const sr = 48000;
  const measure = (samples: number[]) => analyzeWavBuffer(makePcm16Wav(sr, samples, 1)).k_weighted_lufs;
  const loud = makeSine(sr, 0.4, 1000, 0.1);
  const quiet = makeSine(sr, 0.5, 1000, 0.001);
  assert.equal(measure(loud), measure([...loud, ...quiet.slice(0, 4799)]));
  const reference = measure(loud)!;
  assert.ok(Math.abs(measure([...loud, ...quiet.slice(0, 4800)])! - reference - 10 * Math.log10(0.875)) < 0.03);
  // Full blocks contain 400, 300, 200, 100, and 0 ms of the loud signal.
  // The quiet-only block passes the absolute gate and is excluded by the relative gate.
  assert.ok(Math.abs(measure([...loud, ...quiet])! - reference - 10 * Math.log10(0.625)) < 0.03);
  assert.equal(measure(makeSine(sr, 0.4, 1000, 0.0001)), null);
  assert.ok(measure(makeSine(sr, 0.399, 1000, 0.0001))! < -70);
});

test('per-channel spectrum and K-weighting preserve antiphase; widths are bounded', () => {
  const sr = 48000, tone = makeSine(sr, 0.5, 1000, 0.25);
  const measure = (channels: number, gains: number[]) =>
    analyzeWavBuffer(makePcm16Wav(sr, tone, channels, ch => gains[ch]!));
  const mono = measure(1, [1]), normal = measure(2, [1, 1]), side = measure(2, [1, -1]);
  assert.equal(mono.stereo_width, 0);
  assert.equal(normal.stereo_width, 0);
  assert.equal(side.stereo_width, 1);
  assert.equal(measure(2, [1, 0]).stereo_width, 0.7071);
  assert.equal(side.k_weighted_lufs, normal.k_weighted_lufs);
  assert.ok(Math.abs(side.k_weighted_lufs! - mono.k_weighted_lufs! - 3.01) < 0.02);
  assert.deepEqual(side.spectrum_bands, normal.spectrum_bands);
  assert.ok(side.spectrum_bands.mid > 0.99);
  assert.ok(Math.abs(side.spectral_centroid_hz! - 1000) < 1);
  assert.equal(measure(6, [0, 0, 0, 1, 0, 0]).k_weighted_lufs, null);
  assert.ok(Math.abs(measure(6, [0, 0, 0, 0, 1, 0]).k_weighted_lufs! - mono.k_weighted_lufs! - 1.49) < 0.02);
  const silent = measure(2, [0, 0]);
  assert.equal(silent.stereo_width, 0);
  assert.equal(silent.spectral_centroid_hz, null);
  assert.equal(silent.k_weighted_lufs, null);
  assert.ok(Object.values(silent.spectrum_bands).every(value => value === 0));
  assert.deepEqual([48000, 48001, 96000, 96001].map(spectrumFftSize), [4096, 8192, 8192, 16384]);
});

test('MIDI tool clips texture beats and carries CC64 independently of legacy counts', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'stage2-midi-'));
  const svc = new MusicService({ binary: REAL_ENGINE, workspace, engineKind: 'lite' });
  t.after(async () => { await svc.close(); await fs.rm(workspace, { recursive: true, force: true }); });
  const note = (start: number, length: number, channel: number) => ({ pitch: 60, velocity: 80, start, length, channel });
  const summary = {
    session_id: 'texture', timeline: { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [
      { track_id: 'drum-name-only', name: 'Drum Pad', kind: 'midi', cc: [
        { controller: 64, beat: 0.5, value: 127, channel: 2 },
        { controller: 64, beat: 0.25, value: 0, channel: 2 },
        { controller: 64, beat: 0.75, value: 127, channel: 3 },
        { controller: 64, beat: 2, value: 0, channel: 2 },
      ], notes: [note(0, 4, 2), note(1, 0.5, 2), note(3, 1, 2)] },
      { track_id: 'keys', kind: 'midi', cc: [], notes: [note(2, 1, 0)] },
      { track_id: 'unnamed-kit', kind: 'midi', cc: [], notes: [note(1, 3, 9)] },
      { track_id: 'bound-kit', kind: 'midi', sound_binding: { midi_channel: 9 }, cc: [], notes: [note(1, 3, 0)] },
    ],
  };
  svc.adapter.call = async (op: string) => {
    assert.equal(op, 'session_summary');
    return summary;
  };
  for (const mode of ['music_analyze', 'music_analyze_midi']) {
    const result = await svc.invoke(mode, { mode: 'midi', start_beat: 1, end_beat: 4 });
    assert.equal(result.tracks[0].avg_polyphony, 1.5);
    assert.equal(result.tracks[0].sustain_pedal_coverage, 0.3333);
    assert.equal(result.tracks[0].cc_count, 1);
    assert.equal(result.concurrent_harmonic_tracks_avg, 1.3333);
    assert.equal(result.concurrent_harmonic_tracks_max, 2);
  }
});

test('stem signal measures active windows separately from the integrated audit span', () => {
  const sr = 48000;
  const tone = makeSine(sr, 0.2, 1000, 0.2);
  const other = makeSine(sr, 0.2, 8500, 0.4);
  const wav = makePcm16Wav(sr, [...tone, ...other.slice(0, 0.1 * sr)], 1);
  const active = analyzeStemSignal(wav, { note_count: 1, planned_tacet: false, windows_seconds: [[0, 0.2]] });
  assert.equal(active.integrated_lufs, null);
  assert.ok(Math.abs(active.active_lufs! - analyzeWavBuffer(makePcm16Wav(sr, tone, 1)).k_weighted_lufs!) < 0.02);
  assert.ok(active.spectrum_bands.mid > 0.99);
  assert.equal(active.spectrum_bands.air, 0);
  const empty = analyzeStemSignal(wav, { note_count: 0, planned_tacet: false, windows_seconds: [] });
  assert.equal(empty.active_lufs, null);
  assert.equal(empty.spectral_centroid_hz, null);
  assert.equal(empty.stereo_width, 0);
});

test('Hann band powers use window energy, channel and frame means before the dB conversion', () => {
  const rate = 48000;
  const stem = (samples: number[], gains = [1]) => analyzeStemSignal(
    makePcm16Wav(rate, samples, gains.length, i => gains[i]!),
    { note_count: 1, planned_tacet: false, windows_seconds: [[0, samples.length / rate]] });
  const near = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual - expected) < 0.03, `${actual} dBFS vs ${expected} dBFS`);
  const silence = stem(Array(4096).fill(0));
  assert.deepEqual(Object.values(silence.spectrum_bands_dbfs), Array(6).fill(-120));
  assert.equal(silence.spectral_tilt_db, null);
  for (const n of [1024, 4096, 16384]) {
    const sine = makeSine(rate, n / rate, 1500, 0.5);
    near(stem(sine).spectrum_bands_dbfs.mid, 10 * Math.log10(0.125));
    near(stem(sine, [1, -1]).spectrum_bands_dbfs.mid, 10 * Math.log10(0.125));
    near(stem(sine, [1, 0]).spectrum_bands_dbfs.mid, 10 * Math.log10(0.0625));
  }
  const samples = [4, 12, 32, 128, 256, 768].map((bin, i) =>
    makeSine(rate, 8192 / rate, bin * rate / 4096, i < 4 ? 0.125 : 0.0625));
  const facts = stem(samples[0]!.map((_, i) => samples.reduce((sum, wave) => sum + wave[i]!, 0)));
  assert.deepEqual(Object.keys(facts.spectrum_bands_dbfs), ['sub', 'low', 'low_mid', 'mid', 'presence', 'air']);
  Object.values(facts.spectrum_bands_dbfs).forEach((db, i) =>
    near(db, 10 * Math.log10((i < 4 ? 0.125 : 0.0625) ** 2 / 2)));
  near(facts.spectral_tilt_db!, 10 * Math.log10(0.25));
  assert.ok(Math.abs(Object.values(facts.spectrum_bands).reduce((x, y) => x + y) - 1) < 1e-6);
});
