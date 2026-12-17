import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeMidiSummary, analyzeStemAudibility, stemActivityWindows } from '../packages/core/analysis.js';
import { IntegrationError, Note, SessionSummary, TrackSummary } from '../packages/core/contracts.js';
import {
  resolveSoundboxBalancePolicy, soundboxBalancePolicySchema,
} from '../packages/core/arrangement-seams.js';
import { V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';
import { MusicService } from '../packages/mcp-server/tools.js';

const engineBinary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
const livePipewire = Boolean(process.env.XDG_RUNTIME_DIR &&
  existsSync(path.join(process.env.XDG_RUNTIME_DIR, 'pipewire-0')));

async function realService(t: import('node:test').TestContext, backend: 'dummy' | 'jack' = 'dummy') {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i12-'));
  const service = new MusicService({ binary: engineBinary, workspace, backend });
  t.after(async () => {
    await service.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  return { service, workspace };
}

async function createMidiTrack(service: MusicService, name: string, preset: string, events: Note[]) {
  const track = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name });
  await service.invoke('music_sound', {
    action: 'bind', track_id: track.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: preset,
  });
  if (events.length) await service.invoke('music_midi_edit', { track_id: track.track_id, notes: events });
  return track.track_id as string;
}

function wav(amplitude: number, seconds = 2): Buffer {
  const frames = seconds * 48000;
  const dataBytes = frames * 2;
  const result = Buffer.alloc(44 + dataBytes);
  result.write('RIFF', 0);
  result.writeUInt32LE(36 + dataBytes, 4);
  result.write('WAVEfmt ', 8);
  result.writeUInt32LE(16, 16);
  result.writeUInt16LE(1, 20);
  result.writeUInt16LE(1, 22);
  result.writeUInt32LE(48000, 24);
  result.writeUInt32LE(96000, 28);
  result.writeUInt16LE(2, 32);
  result.writeUInt16LE(16, 34);
  result.write('data', 36);
  result.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i += 1) result.writeInt16LE(Math.round(amplitude * Math.sin(i / 10) * 32767), 44 + i * 2);
  return result;
}

const note = (pitch: number, start: number, length: number, channel = 0) => ({
  pitch, start, length, velocity: 80, channel,
});
function summary(tracks: TrackSummary[]): SessionSummary {
  return {
    session_id: 'audit-test', revision: 1, dirty: false,
    timeline: { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 }, tracks,
  };
}

test('V3.0 balance policies are versioned, validated, and keep lead at zero', () => {
  const policies = ['default_balanced', 'folk_intimate', 'orchestral_wide'] as const;
  for (const id of policies) {
    const policy = resolveSoundboxBalancePolicy(id);
    assert.equal(policy.schema_version, 1);
    assert.equal(policy.roles.lead?.target_relative_rms_db, 0);
    for (const role of Object.values(policy.roles)) {
      assert.ok(role.min_audibility_delta_db >= 0);
      assert.ok(role.pan >= -1 && role.pan <= 1);
    }
  }
  assert.equal(soundboxBalancePolicySchema.safeParse({
    schema_version: 1, policy_id: 'invalid', roles: { lead: { pan: 8 } },
  }).success, false);
  assert.throws(() => resolveSoundboxBalancePolicy('unknown'));
});

test('LIL checks actual overlaps, ignores short passing tones and drum channels', () => {
  const tracks: TrackSummary[] = [
    { track_id: 'low', name: 'Bass', kind: 'midi', role: 'bass', notes: [note(52, 0, 2)] },
    { track_id: 'high', name: 'Lead', kind: 'midi', role: 'lead', notes: [
      note(55, 0, 0.1), note(54, 0.1, 0.1), note(53, 0.2, 1),
    ] },
    { track_id: 'kit', name: 'Bass Drum', kind: 'midi', channel: 9, notes: [note(40, 0, 2)] },
  ];
  const result = analyzeMidiSummary(summary(tracks));
  assert.equal(result.lil_warnings.some((item) => item.code === 'lil_actual_warning'), true);
  assert.equal(result.lil_warnings.some((item) => item.track_ids.includes('kit')), false);
  assert.equal(result.lil_warnings.some((item) => item.beat === 0.1), false);
  assert.ok(result.low_end_crowding.length > 0 || result.lil_warnings.length > 0);
});

test('LIL reports inferred-root evidence separately from actual sounding violations', () => {
  const result = analyzeMidiSummary(summary([
    { track_id: 'bass', name: 'Bass', kind: 'midi', role: 'bass', notes: [note(64, 0, 2)] },
    { track_id: 'harmony', name: 'Harmony', kind: 'midi', role: 'harmony', notes: [note(54, 0, 2)] },
  ]), { sections: [{
    id: 'verse', name: 'Verse', start_bar: 0, end_bar: 1, harmony_progression: ['C'],
  }] });
  assert.equal(result.lil_warnings.some((warning) => warning.code === 'lil_actual_warning'), false);
  assert.equal(result.lil_warnings.some((warning) => warning.code === 'lil_assumed_root_warning'), true);
});

test('CTnCTR and PCS require trusted harmony, then score explicit chord sections', () => {
  const tracks: TrackSummary[] = [{
    track_id: 'melody', kind: 'midi', role: 'lead',
    notes: [note(60, 0, 1), note(62, 1, 0.25), note(64, 1.25, 0.75)],
  }];
  const noHarmony = analyzeMidiSummary(summary(tracks));
  assert.equal(noHarmony.harmony_metrics_status, 'not_evaluable');
  assert.equal(noHarmony.ctnctr, null);
  const evaluated = analyzeMidiSummary(summary(tracks), {
    sections: [{ id: 'verse', name: 'Verse', start_bar: 0, end_bar: 1, harmony_progression: ['C'] }],
  });
  assert.equal(evaluated.harmony_metrics_status, 'evaluated');
  assert.equal(evaluated.ctnctr, 1);
  assert.ok(evaluated.pcs !== null && evaluated.pcs > 0);
});

test('activity-window classifier distinguishes tacet, missing, silent, weak, and unavailable comparison', () => {
  const range = { start_beat: 0, end_beat: 4, bpm: 120 };
  const active = stemActivityWindows([note(60, 0, 2)], range, 'sustained');
  const tacet = stemActivityWindows([note(60, 0, 2)], range, 'sustained', []);
  assert.equal(analyzeStemAudibility(tacet, { pan: 0, depth: 'mid', target_relative_rms_db: -6,
    min_audibility_delta_db: 8, activity_kind: 'sustained' }).status, 'planned_tacet');
  assert.equal(analyzeStemAudibility(stemActivityWindows([], range, 'sustained'),
    resolveSoundboxBalancePolicy().roles.lead!).status, 'missing_events');
  assert.equal(analyzeStemAudibility(active, resolveSoundboxBalancePolicy().roles.lead!, wav(0)).status, 'silent_signal');
  const role = { pan: 0, depth: 'mid' as const, target_relative_rms_db: -6,
    min_audibility_delta_db: 8, activity_kind: 'sustained' as const };
  assert.equal(analyzeStemAudibility(active, role, wav(0.0001)).status, 'audible');
  assert.throws(() => analyzeStemAudibility(active, role), /missing_stem_wav/);
  const weak = analyzeStemAudibility(active, role, wav(0.01), [{
    track_id: 'lead', activity: stemActivityWindows([note(72, 0, 1)], range, 'sustained'), wav: wav(0.8),
  }]);
  assert.equal(weak.status, 'under_target');
  assert.ok((weak.suggested_volume_delta_db ?? 0) > 0);
  const unavailable = analyzeStemAudibility(active, role, wav(0.1), [{
    track_id: 'lead', activity: stemActivityWindows([note(72, 3, 1)], range, 'sustained'), wav: wav(0.8),
  }]);
  assert.equal(unavailable.comparison_status, 'comparison_unavailable');
});

test('stem audit removes its exclusive directory when cancellation arrives during an export', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i12-cancel-'));
  const service = new MusicService({ binary: engineBinary, workspace });
  t.after(async () => {
    await service.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  (service.adapter as any).getSessionId = () => 'cancel-session';
  (service.adapter as any).getRevision = () => 4;
  const controller = new AbortController();
  let exported = false;
  (service.adapter as any).call = async (op: string, body: any = {}) => {
    if (op === 'transport_get') return { state: 'stopped' };
    if (op === 'session_summary') return {
      session_id: 'cancel-session', revision: 4, dirty: false,
      timeline: { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 },
      tracks: [{
        track_id: 'lead', name: 'Lead', kind: 'midi', role: 'lead',
        sound_binding: { sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.flute', midi_channel: 0 },
        notes: [note(72, 0, 4)], cc: [], beat_range: { start: 0, end: 4 },
      }],
    };
    if (op === 'export_wav') {
      exported = true;
      await fs.writeFile(body.path, wav(0.2));
      controller.abort();
      return {};
    }
    throw new Error(`unexpected engine operation ${op}`);
  };

  await assert.rejects(
    service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 }, controller.signal),
    (error: any) => error instanceof IntegrationError && error.code === 'audit_cancelled',
  );
  assert.equal(exported, true);
  assert.equal((service as any).roleMaps.size, 0);
  assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_stem_audit')), []);
});

test('Wave 1 preserves the strict ten-tool v2 MCP surface', () => {
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.equal(new Set(V2_TOOL_NAMES).size, 10);
});

test('Ardour stem audit waits for temporary mix restoration and gates an unconfirmed restore', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i12-restore-'));
  const service = new MusicService({ binary: engineBinary, workspace, engineKind: 'ardour' });
  t.after(async () => {
    await service.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  const tracks: TrackSummary[] = ['lead', 'bass'].map((role) => ({
    track_id: role, kind: 'midi', role, notes: [note(60, 0, 4)], cc: [],
    mix: { volume_db: 0, pan: 0, mute: false, solo: false },
  }));
  let pendingTrack: string | undefined;
  let restoreReads = 0;
  let delayedReads = 0;
  let keepPending = false;
  (service.adapter as any).getSessionId = () => 'restore-session';
  (service.adapter as any).call = async (op: string, body: any = {}) => {
    if (op === 'transport_get') return { state: 'stopped' };
    if (op === 'session_summary') {
      if (pendingTrack) {
        restoreReads += 1;
        delayedReads += 1;
        if (!keepPending && delayedReads >= 2) pendingTrack = undefined;
      }
      return {
        ...summary(tracks), session_id: 'restore-session',
        tracks: tracks.map((track) => ({ ...track, mix: { ...track.mix!, solo: track.track_id === pendingTrack } })),
      };
    }
    if (op === 'export_wav' || op === 'export_stem') {
      assert.equal(pendingTrack, undefined, 'a new render must wait for the preceding solo restoration');
      await fs.writeFile(body.path, wav(0.2));
      if (op === 'export_stem') {
        pendingTrack = body.track_id;
        delayedReads = 0;
      }
      return {};
    }
    throw new Error(`unexpected operation ${op}`);
  };
  const request = { mode: 'stem_audit', start_bar: 0, end_bar: 1 };
  const audit = await service.invoke('music_analyze', request);
  assert.equal(audit.stems.length, 2);
  assert.equal(pendingTrack, undefined, 'the final stem must also restore before returning');
  assert.equal(restoreReads, 4);

  keepPending = true;
  await assert.rejects(service.invoke('music_analyze', request),
    (error: any) => error instanceof IntegrationError && error.category === 'uncertain' &&
      error.code === 'stem_mix_restore_uncertain');
  await assert.rejects(service.invoke('music_mix', { action: 'update', track_id: 'lead', volume_db: -3 }),
    (error: any) => error instanceof IntegrationError && error.code === 'RECOVERY_REQUIRED');
  assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_stem_audit')), []);
});

test('Ardour stem audit gates writes when the mix restoration check fails', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i12-read-failure-'));
  const service = new MusicService({ binary: engineBinary, workspace, engineKind: 'ardour' });
  t.after(async () => {
    await service.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  const tracks: TrackSummary[] = [{
    track_id: 'lead', kind: 'midi', role: 'lead', notes: [note(60, 0, 4)], cc: [],
    mix: { volume_db: 0, pan: 0, mute: false, solo: false },
  }];
  let stemExported = false;
  (service.adapter as any).getSessionId = () => 'restore-read-failure-session';
  (service.adapter as any).call = async (op: string, body: any = {}) => {
    if (op === 'transport_get') return { state: 'stopped' };
    if (op === 'session_summary') {
      if (stemExported) throw new Error('injected_restore_read_failure');
      return { ...summary(tracks), session_id: 'restore-read-failure-session' };
    }
    if (op === 'export_wav' || op === 'export_stem') {
      await fs.writeFile(body.path, wav(0.2));
      if (op === 'export_stem') stemExported = true;
      return {};
    }
    throw new Error(`unexpected operation ${op}`);
  };
  await assert.rejects(service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 }),
    (error: any) => error instanceof IntegrationError && error.category === 'uncertain' &&
      error.code === 'stem_mix_restore_uncertain');
  await assert.rejects(service.invoke('music_mix', { action: 'update', track_id: 'lead', volume_db: -3 }),
    (error: any) => error instanceof IntegrationError && error.code === 'RECOVERY_REQUIRED');
  assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_stem_audit')), []);
});

test('real Engine calibration deduplicates shared bindings and stem audit cleans render files', async (t) => {
  if (!existsSync(engineBinary)) return t.skip('real Engine binary is unavailable');
  const { service, workspace } = await realService(t);
  await service.invoke('music_project', { action: 'create', name: 'I12 Calibration' });
  const leadNotes = [note(72, 0, 4)];
  const leadA = await createMidiTrack(service, 'Lead A', 'gm.flute', leadNotes);
  const leadB = await createMidiTrack(service, 'Lead B', 'gm.flute', leadNotes);
  const guitar = await createMidiTrack(service, 'Harmony Guitar', 'gm.nylon_guitar', [note(60, 0, 4)]);
  await service.invoke('music_mix', { action: 'update', track_id: guitar, volume_db: -24 });
  const before = service.adapter.getRevision();
  const calibration = await service.invoke('music_sound', { action: 'calibrate', duration_seconds: 0.5 });
  assert.equal(service.adapter.getRevision(), before);
  assert.equal(calibration.probe_count, 2);
  assert.equal(calibration.probes.filter((probe: any) => probe.preset_id === 'gm.flute').length, 1);
  assert.equal(calibration.preview_duration_seconds, 0.5);
  for (const probe of calibration.probes) {
    assert.equal(probe.advisory_only, true);
    assert.equal(typeof probe.wall_elapsed_ms, 'number');
    assert.equal(typeof probe.binding_fingerprint, 'string');
  }

  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 });
  assert.equal(audit.stems.length, 3);
  assert.ok(audit.stems.some((stem: any) => stem.track_id === guitar && stem.status === 'under_target'));
  assert.deepEqual(audit.blocking_flags, []);
  assert.equal(audit.passed, true);
  assert.ok(audit.suggested_mix_deltas.some((delta: any) => delta.track_id === guitar));
  assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_stem_audit')), []);

  const originalCall = service.adapter.call.bind(service.adapter);
  (service.adapter as any).call = async (op: string, ...args: any[]) => {
    if (op === 'export_wav') throw new IntegrationError('execution_failed', 'injected_master_export_failure');
    return originalCall(op, ...args);
  };
  await assert.rejects(service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 }),
    (error: any) => error.code === 'injected_master_export_failure');
  (service.adapter as any).call = originalCall;
  assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_stem_audit')), []);
  assert.ok(leadA && leadB);
});

test('I12 Dummy stem audit detects Master clipping from summed tracks', async (t) => {
  if (!existsSync(engineBinary)) return t.skip('real Engine binary is unavailable');
  const { service } = await realService(t);
  await service.invoke('music_project', { action: 'create', name: 'I12 Clipping' });
  for (let index = 0; index < 4; index += 1) {
    const track = await createMidiTrack(service, `Loud Lead ${index}`, 'gm.piano', [
      note(60, 0, 4), note(64, 0, 4), note(67, 0, 4),
    ]);
    await service.invoke('music_mix', { action: 'update', track_id: track, volume_db: -6 });
  }
  await service.invoke('music_mix', { action: 'update', track_id: 'master', volume_db: 6 });
  const clipping = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 });
  assert.ok(clipping.blocking_flags.includes('master_clipping'), JSON.stringify(clipping));
  assert.ok(clipping.master_audio.peak_dbfs >= -0.3);
  assert.ok(!clipping.warnings.includes('stem_hot_headroom'), JSON.stringify(clipping.stems));
});

test('I12 Dummy stem audit detects a hot single track', async (t) => {
  if (!existsSync(engineBinary)) return t.skip('real Engine binary is unavailable');
  const { service } = await realService(t);
  await service.invoke('music_project', { action: 'create', name: 'I12 Hot Stem' });
  const track = await createMidiTrack(service, 'Lead', 'gm.piano', [
    note(60, 0, 4, 0), note(64, 0, 4, 0), note(67, 0, 4, 0),
    note(72, 0, 4, 0), note(76, 0, 4, 0), note(79, 0, 4, 0),
  ].map((event) => ({ ...event, velocity: 127 })));
  await service.invoke('music_mix', { action: 'update', track_id: track, volume_db: 6 });
  await service.invoke('music_mix', { action: 'update', track_id: 'master', volume_db: -6 });
  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 });
  const stem = audit.stems.find((item: any) => item.track_id === track);
  assert.ok(stem.peak_dbfs > -1, JSON.stringify(stem));
  assert.ok(audit.warnings.includes('stem_hot_headroom'));
});

test('I12 Live stem audit refuses a playing transport', {
  skip: !existsSync(engineBinary) ? 'real Engine binary is unavailable'
    : !livePipewire ? 'live PipeWire is unavailable' : false,
}, async (t) => {
  let jackService: MusicService;
  try {
    ({ service: jackService } = await realService(t, 'jack'));
  } catch (error) {
    if (error instanceof IntegrationError && error.code === 'realtime_backend_unavailable') {
      return t.skip('live PipeWire backend is unavailable');
    }
    throw error;
  }
  const jack = jackService;
  await jack.invoke('music_project', { action: 'create', name: 'I12 Playback Guard' });
  await createMidiTrack(jack, 'Lead', 'gm.flute', [note(72, 0, 8)]);
  const playback = await jack.invoke('music_audition', { action: 'play' });
  if (playback.availability !== 'available') return t.skip('JACK/PipeWire playback is unavailable');
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await assert.rejects(jack.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 }),
      (error: any) => error instanceof IntegrationError && error.code === 'stem_audit_while_playing');
  } finally {
    await jack.invoke('music_audition', { action: 'stop' }).catch(() => {});
  }
});

test('I12 stem audit gates playing transport, silent render and missing binding independently of relative level', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i12-technical-'));
  const service = new MusicService({ binary: engineBinary, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await fs.rm(workspace, { recursive: true, force: true }); });
  service.adapter.getSessionId = () => 'audit-test';
  const tracks: TrackSummary[] = [
    { track_id: 'lead', name: 'Lead', kind: 'midi', role: 'lead',
      sound_binding: { sound_id: 'piano' }, notes: [note(72, 0, 4)] },
    { track_id: 'silent', name: 'Silent bass', kind: 'midi', role: 'bass',
      sound_binding: { sound_id: 'bass' }, notes: [note(48, 0, 4)] },
    { track_id: 'unbound', name: 'Unbound keys', kind: 'midi', role: 'harmony', notes: [note(60, 0, 4)] },
  ];
  let playing = true;
  let renders = 0;
  (service.adapter as any).call = async (op: string, body: any = {}) => {
    if (op === 'transport_get') return { state: playing ? 'playing' : 'stopped' };
    if (op === 'session_summary') return summary(tracks);
    if (op === 'export_wav' || op === 'export_stem') {
      renders++;
      await fs.writeFile(body.path, wav(body.track_id === 'silent' ? 0 : 0.15));
      return {};
    }
    throw new Error('unexpected operation ' + op);
  };
  const audit = () => service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 });
  await assert.rejects(audit(), (error: any) => error.code === 'stem_audit_while_playing');
  assert.equal(renders, 0);
  playing = false;
  const result = await audit();
  assert.equal(result.passed, false);
  assert.deepEqual(result.blocking_flags, ['stem_silent_signal', 'instrument_missing']);
  assert.equal(result.stems.find((stem: any) => stem.track_id === 'silent')?.status, 'silent_signal');
  assert.equal(result.stems.find((stem: any) => stem.track_id === 'unbound')?.has_signal, true);
});

test('stem audit scans 14 stems individually, keeps factual metrics separate and cleans up on cancellation', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-stage2-many-stems-'));
  const service = new MusicService({ binary: engineBinary, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await fs.rm(workspace, { recursive: true, force: true }); });
  const tracks: TrackSummary[] = Array.from({ length: 15 }, (_, i) => ({
    track_id: 'track-' + i, kind: 'midi', name: 'Track ' + i, sound_binding: { sound_id: 'piano' },
    role: i === 0 || i === 13 ? 'lead' : i === 14 ? 'strings' : 'harmony',
    notes: [note(60, 0, 4)], cc: [],
  }));
  (service as any).setupBlueprints.set('audit-test', { blueprint: {
    total_bars: 1, sections: [{ id: 'a', start_bar: 0, end_bar: 1, active_roles: ['lead', 'harmony'] }],
  } });
  service.adapter.getSessionId = () => 'audit-test';

  const stereo = (gain: number, right: number, step: number) => {
    const mono = wav(gain);
    const result = Buffer.alloc(44 + 2 * (mono.length - 44));
    mono.copy(result, 0, 0, 44);
    result.writeUInt32LE(result.length - 8, 4);
    result.writeUInt16LE(2, 22);
    result.writeUInt32LE(48000 * 4, 28);
    result.writeUInt16LE(4, 32);
    result.writeUInt32LE(result.length - 44, 40);
    for (let frame = 0; frame < 96000; frame++) {
      const sample = Math.round(gain * Math.sin(frame * step) * 32767);
      result.writeInt16LE(sample, 44 + frame * 4);
      result.writeInt16LE(right * sample, 46 + frame * 4);
    }
    return result;
  };
  let antiphase = false, cancel: AbortController | undefined;
  let exported = 0, scanned = 0;
  const files = new Set<string>();
  const scannedBuffers: WeakRef<Buffer>[] = [];
  const readFile = fs.readFile.bind(fs);
  const originalReadFile = fs.readFile;
  t.after(() => { fs.readFile = originalReadFile; });
  fs.readFile = (async (...args: Parameters<typeof fs.readFile>) => {
    const bytes = await readFile(...args);
    if (String(args[0]).includes('.tmp_stem_audit') && path.basename(String(args[0])).startsWith('track-')) {
      assert.ok(Buffer.isBuffer(bytes));
      scanned++;
      scannedBuffers.push(new WeakRef(bytes));
    }
    return bytes;
  }) as typeof fs.readFile;
  (service.adapter as any).call = async (op: string, body: any = {}) => {
    if (op === 'session_summary') return summary(tracks);
    if (op === 'transport_get') return { state: 'stopped' };
    if (op === 'export_wav' || op === 'export_stem') {
      if (op === 'export_stem') {
        assert.equal(scanned, exported, 'each stem must be scanned before the next render');
        if (global.gc && scannedBuffers.length) {
          await new Promise<void>(resolve => setImmediate(resolve));
          global.gc();
          const resident = scannedBuffers.filter(ref => ref.deref()).length;
          assert.ok(resident <= 1, 'previous stem buffers must be reclaimable, found ' + resident);
        }
        exported++;
      }
      assert.match(path.basename(body.path), /^(master|track|extra)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.wav$/);
      assert.ok(!files.has(path.basename(body.path)));
      files.add(path.basename(body.path));
      await fs.writeFile(body.path, stereo(body.track_id === 'track-1' ? 0.01 : 0.2,
        antiphase ? -1 : 1, antiphase ? 0.5 : 0.1));
      if (exported === 12) cancel?.abort();
      return {};
    }
    throw new Error('unexpected operation ' + op);
  };
  const audit = () => service.invoke('music_analyze', { mode: 'stem_audit', section_id: 'a' }, cancel?.signal);
  const first = await audit();
  assert.equal(scanned, 14);
  assert.equal(first.stems.length, 15);
  assert.ok(first.mid_masking_hotspots.length > 0);
  assert.ok(first.section_loudness.sections.length > 0);
  assert.ok(first.stems.some((stem: any) => stem.crest_factor_db > 0 && stem.phase_correlation === 1));
  assert.equal(first.master_audio.stereo_width, 0);
  assert.equal(first.master_audio.phase_correlation, 1);
  assert.ok(first.master_audio.crest_factor_db > 0);
  for (const key of ['k_weighted_lufs', 'spectral_centroid_hz']) assert.equal(typeof first.master_audio[key], 'number');
  assert.equal(Object.keys(first.master_audio.spectrum_bands).length, 6);
  for (const stem of first.stems) {
    if (stem.track_id === 'track-14') {
      assert.equal(stem.status, 'planned_tacet');
      for (const key of ['active_lufs', 'integrated_lufs', 'spectral_centroid_hz', 'spectrum_bands', 'stereo_width']) {
        assert.ok(!Object.hasOwn(stem, key));
      }
    } else {
      for (const key of ['active_lufs', 'integrated_lufs', 'spectral_centroid_hz']) assert.equal(typeof stem[key], 'number');
      assert.equal(Object.keys(stem.spectrum_bands).length, 6);
      assert.equal(stem.stereo_width, 0);
    }
  }
  assert.deepEqual(first.band_overlap.map(({ evidence_layer, start_hz, end_hz }: any) =>
    [evidence_layer, start_hz, end_hz]), [['fact', 250, 800], ['fact', 2000, 6000]]);
  assert.ok(first.band_overlap.every(({ pairs }: any) => pairs.length === 5 &&
    pairs.every(({ track_ids }: any) => !track_ids.includes('track-14'))));
  assert.equal(first.passed, true);
  assert.deepEqual(first.blocking_flags, []);
  assert.equal(first.stems.find((s: any) => s.track_id === 'track-1').status, 'under_target');
  antiphase = true;
  exported = scanned = 0;
  const second = await audit();
  assert.equal(second.master_audio.stereo_width, 1);
  assert.ok(second.master_audio.spectral_centroid_hz > first.master_audio.spectral_centroid_hz);
  for (const key of ['passed', 'blocking_flags', 'warnings', 'suggested_mix_deltas']) {
    assert.deepEqual(second[key], first[key]);
  }
  exported = scanned = 0;
  cancel = new AbortController();
  await assert.rejects(audit(), { code: 'audit_cancelled' });
  assert.equal(exported, 12);
  assert.equal(scanned, 11);
  assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_stem_audit')), []);
});
