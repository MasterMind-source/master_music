import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { measureWavPeak } from '../packages/core/analysis.js';
import type { RenderMeters } from '../packages/core/engine-adapter.js';
import { MusicService } from '../packages/mcp-server/tools.js';

const BINARY = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
const SAMPLE_RATE = 48_000;
const SONG_BARS = 4;
const SONG_FRAMES = SONG_BARS * 2 * SAMPLE_RATE; // 4/4 at 120 BPM
const NOISE_FRAMES = SAMPLE_RATE / 2;

function monoWav(sample: (frame: number) => number): Buffer {
  const dataBytes = SONG_FRAMES * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // Linear PCM
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let frame = 0; frame < SONG_FRAMES; frame++) {
    wav.writeInt16LE(Math.round(sample(frame) * 32767), 44 + frame * 2);
  }
  return wav;
}

function vocalWav(): Buffer {
  const melody = [261.63, 329.63, 392, 349.23, 293.66, 329.63, 392, 523.25];
  let seed = 42;
  return monoWav(frame => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const time = frame / SAMPLE_RATE;
    const roomNoise = 0.006 * (seed / 0x80000000 - 1) + 0.003 * Math.sin(2 * Math.PI * 60 * time);
    if (frame < NOISE_FRAMES) return roomNoise;

    const beat = Math.floor((frame - NOISE_FRAMES) / NOISE_FRAMES);
    const noteTime = ((frame - NOISE_FRAMES) % NOISE_FRAMES) / SAMPLE_RATE;
    const phase = 2 * Math.PI * melody[beat % melody.length]! * noteTime;
    const envelope = Math.min(1, noteTime / 0.025, (0.5 - noteTime) / 0.04);
    const dynamics = beat % 2 === 0 ? 1 : 0.7;
    const voice = envelope * dynamics * (0.53 * Math.sin(phase) + 0.13 * Math.sin(2 * phase) + 0.07 * Math.sin(3 * phase));
    const burstTime = (noteTime - 0.05) / 0.09;
    const sibilance = beat % 4 === 0 && burstTime >= 0 && burstTime <= 1
      ? 0.17 * Math.sin(Math.PI * burstTime) * Math.sin(2 * Math.PI * 7200 * time)
      : 0;
    return roomNoise + voice + sibilance;
  });
}

function backingWav(): Buffer {
  const roots = [130.81, 110, 87.31, 98];
  return monoWav(frame => {
    const time = frame / SAMPLE_RATE;
    const barTime = time % 2;
    const phase = 2 * Math.PI * roots[Math.floor(time / 2)]! * barTime;
    const envelope = Math.min(1, barTime / 0.02, (2 - barTime) / 0.06);
    return envelope * (0.04 * Math.sin(phase) + 0.023 * Math.sin(1.5 * phase) + 0.015 * Math.sin(2.5 * phase));
  });
}

function assertFiniteLoudness(label: string, meters: RenderMeters['ebu_r128'] | null): void {
  assert.ok(meters, `${label} is missing EBU R128 meters`);
  for (const field of ['integrated_lufs', 'lra_lu', 'true_peak_dbtp', 'rms_dbfs'] as const) {
    assert.ok(Number.isFinite(meters[field]), `${label} ${field} must be finite`);
  }
}

test('full-song vocal and backing mix audits audible stems and renders a peak-safe natural tail', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-vocal-mix-audit-'));
  const service = new MusicService({ binary: BINARY, workspace, engineKind: 'lite' });
  try {
    await service.start();
    await service.invoke('music_project', { action: 'create', operation_id: 'audit-create', name: 'Vocal Mix Audit', schema_version: '2.0' });
    await service.invoke('music_project', { action: 'set_timeline', operation_id: 'audit-timeline', bpm: 120, numerator: 4, denominator: 4 });
    await fs.mkdir(path.join(workspace, 'media'));

    async function importTrack(name: string, media_ref: string, wav: Buffer) {
      await fs.writeFile(path.join(workspace, media_ref), wav);
      const { track_id } = await service.invoke('music_arrange', {
        action: 'create_track', operation_id: `audit-track-${name}`, name, kind: 'audio',
      });
      return service.invoke('music_arrange', {
        action: 'import_audio', operation_id: `audit-import-${name}`, track_id, media_ref, expected_revision: service.adapter.getRevision(),
      });
    }

    const vocal = await importTrack('Vocal', 'media/00000000-0000-4000-8000-000000000001.wav', vocalWav());
    const backing = await importTrack('Backing', 'media/00000000-0000-4000-8000-000000000002.wav', backingWav());
    const profile_id = 'vocal-room';
    const learned = await service.invoke('music_mix', {
      action: 'audio_learn_noise_profile', operation_id: 'audit-learn-noise', track_id: vocal.track_id, region_id: vocal.region_id,
      start_sample: 0, end_sample: NOISE_FRAMES, expected_revision: backing.revision, profile_id,
    });
    assert.equal(learned.profile_id, profile_id);
    const { noise_profiles, revision } = await service.invoke('music_inspect', { view: 'noise_profiles' });
    assert.ok(noise_profiles[profile_id], 'learned profile must appear in the project');
    assert.deepEqual(noise_profiles[profile_id], learned.profile);
    assert.equal(noise_profiles[profile_id].sample_rate, SAMPLE_RATE);
    assert.equal(noise_profiles[profile_id].start_frame, 0);
    assert.equal(noise_profiles[profile_id].frame_count, NOISE_FRAMES);

    const plateBus = 'vocal-plate';
    const sidechain = { source_id: vocal.track_id, target_id: backing.track_id, target_slot: 1 };
    const send = { track_id: vocal.track_id, bus_id: plateBus, gain_db: -20 }; // 10% linear gain
    await service.invoke('music_mix', {
      action: 'mix_composite', operation_id: 'audit-mix', expected_revision: revision,
      tracks: [
        { track_id: vocal.track_id, mix: { gain_db: -1 }, effects: [
          { effect_id: 'eq', parameters: { hp_freq: 90 } },
          { effect_id: 'noise_reduction', profile_id, parameters: { reduction_db: 10, sensitivity: 1, smoothing: 0.5, mix: 1 } },
          { effect_id: 'deesser', parameters: { frequency_hz: 7200, threshold_db: -28, max_reduction_db: 8, ratio: 4, mix: 1 } },
          { effect_id: 'compressor', parameters: { threshold: -22, ratio: 3, attack: 12, release: 85 } },
          { effect_id: 'compressor', parameters: { threshold: -22, ratio: 1.8, attack: 35, release: 170 } },
        ] },
        { track_id: backing.track_id, effects: [
          { effect_id: 'eq', parameters: { band1_freq: 310, band1_gain: -3, band1_q: 1.1 } },
          { effect_id: 'compressor', parameters: { threshold: -26, ratio: 4, attack: 5, release: 120, detector_hpf_hz: 0 } },
        ] },
      ],
      returns: [{ bus_id: plateBus, effects: [
        { effect_id: 'reverb', spatial_mode: 'plate', parameters: { blend: 1, room_size: 0.7, damping: 0.5, pre_delay_ms: 18 } },
      ] }],
      sends: [send],
      sidechains: [sidechain],
      master: { gain_db: -3, effects: [{ effect_id: 'limiter', parameters: { ceiling_db: -1, release_ms: 60 } }] },
    });

    const mix = await service.invoke('music_inspect', { view: 'summary' });
    const vocalTrack = mix.tracks.find((track: { track_id: string }) => track.track_id === vocal.track_id);
    assert.ok(vocalTrack, 'missing vocal track in the mix readback');
    const vocalEffects = vocalTrack.effects;
    assert.deepEqual(vocalEffects.map((fx: { effect_id: string }) => fx.effect_id),
      ['eq', 'noise_reduction', 'deesser', 'compressor', 'compressor']);
    assert.equal(vocalEffects[1].profile_id, profile_id);
    assert.deepEqual(mix.mix_buses.sidechains, [sidechain]);
    assert.deepEqual(mix.mix_buses.sends, [send]);
    assert.equal(mix.mix_buses.returns[0].effects[0].spatial_mode, 'plate');

    const audit = await service.invoke('music_analyze', { mode: 'stem_audit' });
    assert.deepEqual(audit.blocking_flags, []);
    assert.equal(audit.passed, true);
    assert.equal(audit.render_tail_mode, 'zero_tail');
    assert.deepEqual(audit.range, { start_bar: 0, end_bar: SONG_BARS });
    assert.equal(audit.stems.length, 3);
    for (const [trackId, kind] of [[vocal.track_id, 'audio'], [backing.track_id, 'audio'], [plateBus, 'return']]) {
      const stem = audit.stems.find((row: { track_id: string }) => row.track_id === trackId);
      assert.ok(stem, `missing audited stem ${trackId}`);
      assert.equal(stem.kind, kind);
      assert.equal(stem.status, 'audible', trackId);
      assertFiniteLoudness(trackId, stem.ebu_r128);
    }
    assertFiniteLoudness('audit master', audit.master_audio.ebu_r128);
    const gainReduction: RenderMeters['gr_stats'] = audit.gr_stats;
    // The quiet backing fixture cannot drive this much reduction on its own.
    const ducking = gainReduction?.find(row =>
      row.node_id === backing.track_id && row.slot === sidechain.target_slot && row.effect_id === 'compressor');
    assert.ok(ducking && Number.isFinite(ducking.peak_gr_db) && ducking.peak_gr_db > 1,
      'the vocal key must produce gain reduction on the backing compressor');

    // The default Lite master export uses the same untrimmed full-song window as master_true_peak.
    const render = await service.invoke('music_audition_render', { action: 'export_wav', artifact: 'artifacts/vocal-mix.wav' });
    assert.equal(render.render_tail_mode, 'natural_tail');
    assert.equal(render.engine.content_samples, SONG_FRAMES);
    assert.ok(render.engine.tail_samples > 0, 'the Plate tail must be included');
    assert.equal(render.frames, SONG_FRAMES + render.engine.tail_samples);
    assert.equal(render.sample_rate, SAMPLE_RATE);
    assert.equal(render.channels, 2);
    const masterPeak = render.ebu_r128?.true_peak_dbtp;
    assert.ok(Number.isFinite(masterPeak) && masterPeak < -0.3, `master peak ${masterPeak} dBTP`);

    // The artifact meter reads both channels and rejects every non-finite sample.
    const measured = await measureWavPeak(path.join(workspace, render.workspace_artifact));
    assert.notEqual(measured.sample, null, 'the exported master must contain signal');
    assert.ok(Number.isFinite(measured.true_peak_dbtp) && measured.true_peak_dbtp < -0.3,
      `exported WAV peak ${measured.true_peak_dbtp} dBTP`);
    assert.ok(Math.abs(measured.true_peak_dbtp - masterPeak) < 0.1, 'WAV and engine true peak must agree');
  } finally {
    try {
      await service.close();
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  }
});
