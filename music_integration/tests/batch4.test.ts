import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MusicService } from '../packages/mcp-server/tools.js';

async function setup(t: TestContext) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'batch4-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, engineKind: 'lite', binary });
  t.after(async () => {
    await service.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'Routing' });
  const { track_id } = await service.invoke('music_arrange', { action: 'create_track', name: 'Lead', kind: 'midi' });
  const audio = await service.invoke('music_arrange', { action: 'create_track', name: 'Audio', kind: 'audio' });
  return { service, track_id, audio: audio.track_id, workspace };
}

test('invalid last track or FX rolls back the entire mix, style and composite each write once', async t => {
  const { service, track_id, audio } = await setup(t);
  const snapshot = async () => (await service.adapter.call('project_dump')).project;
  const initial = await snapshot();
  const revision = service.adapter.getRevision();
  const first = { track_id, mix: { gain_db: -4, pan: 0.2 } };
  await assert.rejects(service.invoke('music_mix', { action: 'mix_composite', tracks: [first,
    { track_id: 'absent', mix: { mute: true } }] }), /track_missing/);
  await assert.rejects(service.invoke('music_mix', { track_id, volume_db: -8, effect: {
    action: 'set', effect_id: 'compressor', params: { ratio: 3 },
  } }), /effect_missing/);
  assert.deepEqual(await snapshot(), initial);
  assert.equal(service.adapter.getRevision(), revision);
  const style = await service.invoke('music_mix', { action: 'apply_style_mix', style_id: 'pop_ballad' });
  assert.equal(style.applied.length, 2);
  assert.equal(style.revision, revision + 1);
  const patch = { action: 'mix_composite', operation_id: 'one-mix', expected_revision: style.revision,
    tracks: [first, { track_id: audio, effects: [{ effect_id: 'compressor', parameters: { detector_hpf_hz: 80 } }] }],
    sidechains: [{ source_id: track_id, target_id: audio }], sends: [{ track_id, bus_id: 'reverb', gain_db: -9 }],
    master: { effects: [{ effect_id: 'limiter' }] } };
  const receipt = await service.invoke('music_mix', patch);
  assert.equal(receipt.revision, revision + 2);
  assert.deepEqual(await service.invoke('music_mix', patch), receipt);
  await assert.rejects(service.invoke('music_mix', { ...patch, expected_revision: receipt.revision }), /operation_id_conflict/);
  assert.deepEqual((await snapshot()).mix_buses.sends, patch.sends);
});

test('trusted mix signature binds both revisions, generation and candidate hooks', async t => {
  const { service, track_id } = await setup(t);
  const { revision } = await service.invoke('music_inspect', { view: 'summary' });
  const env = { MUSIC_SESSION_GENERATION: process.env.MUSIC_SESSION_GENERATION, MUSIC_TASK_ID: process.env.MUSIC_TASK_ID };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.MUSIC_SESSION_GENERATION = 'generation';
  process.env.MUSIC_TASK_ID = 'task';
  const input = { track_id, pan: 0.5, operation_id: 'mix-binding' };
  const binding = { operation_id: input.operation_id, task_id: 'task', session_generation: 'generation',
    project_revision: revision, engine_revision: service.adapter.desktopHead().engine_revision };
  const write = (extra = {}) => service.invoke('music_mix', input, undefined, { binding: { ...binding, ...extra }, event: {} });
  const receipt = await write();
  assert.deepEqual(await write(), receipt);
  for (const extra of [{ project_revision: 77 }, { engine_revision: 77 }, { candidate_revision: 0 }, { txn_id: 'reserved' }]) {
    await assert.rejects(write(extra), /operation_id_conflict/);
  }
  assert.equal(service.adapter.getRevision(), revision + 1);
});

test('stem_audit measures MIDI, imported audio, shared returns and master R128', async t => {
  const { service, track_id, audio, workspace } = await setup(t);
  await service.invoke('music_sound', { action: 'bind', track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano' });
  await service.invoke('music_arrange', { action: 'edit_midi', track_id,
    notes: [{ pitch: 60, start: 0, length: 2, velocity: 90 }] });
  const file = path.join(workspace, 'test.wav');
  await service.adapter.call('export_wav', { path: file, end_samples: 48000 });
  await service.adapter.call('audio_import', { path: file, track_id: audio });
  await service.invoke('music_mix', { action: 'mix_composite', sends: [
    { track_id: audio, bus_id: 'reverb', gain_db: -9 }, { track_id, bus_id: 'delay', gain_db: -9 },
  ] });
  const engine = t.mock.method(service.adapter, 'call');
  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 });
  const renders = engine.mock.calls.filter(({ arguments: [op] }) => op === 'export_wav' || op === 'export_stem');
  assert.equal(renders.length, 1 + audit.stems.length);
  for (const { arguments: [op, , , onLateSettlement, timeoutMs] } of renders) {
    assert.equal(timeoutMs, 120_000, `${op} should use the audio export deadline`);
    assert.equal(typeof onLateSettlement, 'function');
  }
  assert.deepEqual(audit.stems.map((s: any) => s.kind).sort(), ['audio', 'midi', 'return', 'return']);
  for (const s of audit.stems) {
    assert.ok(Number.isFinite(s.phase_correlation) && Math.abs(s.phase_correlation) <= 1, s.track_id);
    assert.ok(Number.isFinite(s.dynamic_range_db) && s.dynamic_range_db >= 0);
    assert.ok(s.spectrum_bands);
  }
  assert.ok(audit.band_overlap.some((b: any) => b.pairs.some((p: any) => p.track_ids.includes('reverb'))));
  for (const key of ['integrated_lufs', 'lra_lu', 'true_peak_dbtp', 'rms_dbfs']) {
    assert.ok(Number.isFinite(audit.master_audio.ebu_r128[key]), key);
  }
});

test('missing composite capability blocks preset setup before timeline, track or mixer edits', async t => {
  const { service } = await setup(t);
  const before = await service.adapter.call('project_dump');
  const rev = service.adapter.getRevision();
  t.mock.method(service.adapter, 'supportsMixBusesV1', () => false);
  for (const [name, action] of [['music_arrange', 'setup_from_blueprint'], ['music_mix', 'apply_style_mix']] as const) {
    await assert.rejects(service.invoke(name, { action, style_id: 'pop_ballad' }), /mix_buses_v1_required/);
    assert.equal(service.adapter.getRevision(), rev);
    assert.deepEqual((await service.adapter.call('project_dump')).project, before.project);
  }
});

test('nested mix uses the preflight selector, applies flat overrides and replays once', async t => {
  const { service, track_id } = await setup(t);
  const revision = service.adapter.getRevision();
  const input = { operation_id: 'nested-mix', expected_revision: revision, steps: [
    { tool: 'music_batch', arguments: { steps: [
      { tool_name: 'music_mix', name: 'music_inspect', args: { track_id, pan: 0.8 }, pan: -0.25 },
    ] } },
  ] };
  const result = await service.invoke('music_batch', input);
  assert.equal(result.partial_failure, false);
  assert.equal(result.revision, revision + 1);
  assert.deepEqual(await service.invoke('music_batch', input), result);
  assert.equal(service.adapter.getRevision(), revision + 1);
  assert.equal((await service.adapter.call('mix_get', { track_id })).mix.pan, -0.25);
  await assert.rejects(service.invoke('music_batch', { ...input, expected_revision: revision + 1 }), /operation_id_conflict/);
});

test('return PDC alone can push an otherwise identical graph over the state limit', async t => {
  const { service } = await setup(t);
  const tracks = Array.from({ length: 40 }, (_, i) => ({
    track_id: 't' + i, kind: 'audio', effects: [{ effect_id: 'delay', parameters: { time_ms: 2000 } }],
  }));
  await service.adapter.call('project_apply', { project: { tracks, sample_rate: 192000 } });
  const returns = Array.from({ length: 16 }, (_, i) => ({ bus_id: 'r' + i, effects: [{ effect_id: 'limiter' }] }));
  const shared = returns.flatMap(({ bus_id }) => tracks.slice(0, 30).map(({ track_id }) =>
    ({ track_id, bus_id, gain_db: -20 })));
  // Keep the send count and every effect identical. Chaining the returns
  // increases only the compensation required on the other incoming edges.
  const patch = (chain: boolean) => service.invoke('music_mix', {
    action: 'mix_composite', returns, sends: [...shared, ...returns.slice(1).map(({ bus_id }, i) =>
      ({ track_id: chain ? 'r' + i : 't30', bus_id, gain_db: -20 }))],
  });
  await patch(false);
  const revision = service.adapter.getRevision();
  const before = (await service.adapter.call('project_dump')).project;
  await assert.rejects(patch(true), /effect_state_memory_budget_exceeded/);
  assert.equal(service.adapter.getRevision(), revision);
  assert.deepEqual((await service.adapter.call('project_dump')).project, before);
});
