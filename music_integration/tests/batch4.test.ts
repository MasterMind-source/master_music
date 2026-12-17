import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MusicService } from '../packages/mcp-server/tools.js';

async function setup(t: TestContext, schema_version = '2.0') {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'batch4-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, engineKind: 'lite', binary });
  t.after(async () => {
    await service.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'Routing', schema_version });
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
  await service.invoke('music_mix', { action: 'mix_composite',
    tracks: [{ track_id, effects: [{ effect_id: 'eq' },
      { effect_id: 'compressor', parameters: { threshold: -60, ratio: 5, blend: 0.5 } }] }],
    master: { effects: [{ effect_id: 'limiter' }] } });
  const engine = t.mock.method(service.adapter, 'call');
  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 });
  const renders = engine.mock.calls.filter(({ arguments: [op] }) => op === 'export_wav' || op === 'export_stem');
  assert.equal(renders.length, 1 + audit.stems.length);
  assert.equal(audit.render_tail_mode, 'zero_tail');
  assert.equal(audit.master_audio.render_tail_mode, 'zero_tail');
  assert.equal(Object.keys(audit.master_audio.spectrum_bands_dbfs).length, 6);
  for (const render of renders) {
    assert.equal(render.arguments[1].tail_seconds, 0);
    const raw = await render.result;
    const target = render.arguments[0] === 'export_wav' ? audit :
      audit.stems.find((stem: any) => stem.track_id === render.arguments[1].track_id);
    assert.deepEqual(target.gr_stats, raw.gr_stats);
    assert.deepEqual((target.master_audio ?? target).ebu_r128, raw.ebu_r128);
  }
  const comp = audit.gr_stats.find((row: any) => row.node_id === track_id);
  assert.equal(comp.slot, 1);
  assert.equal(comp.effect_id, 'compressor');
  assert.ok(comp.peak_gr_db >= comp.avg_gr_db && comp.avg_gr_db > 0);
  assert.ok(audit.gr_stats.some((row: any) => row.node_id === 'master' && row.effect_id === 'limiter'));
  const full = await service.invoke('music_audition_render', { action: 'export_wav', artifact: 'artifacts/full.wav' });
  assert.equal(full.render_tail_mode, 'natural_tail');
  assert.deepEqual(full.gr_stats, full.engine.gr_stats);
  assert.deepEqual(full.ebu_r128, full.engine.ebu_r128);
  for (const { arguments: [op, , , onLateSettlement, timeoutMs] } of renders) {
    assert.equal(timeoutMs, 120_000, `${op} should use the audio export deadline`);
    assert.equal(typeof onLateSettlement, 'function');
  }
  assert.deepEqual(audit.stems.map((s: any) => s.kind).sort(), ['audio', 'midi', 'return', 'return']);
  for (const s of audit.stems) {
    assert.ok(Number.isFinite(s.phase_correlation) && Math.abs(s.phase_correlation) <= 1, s.track_id);
    assert.ok(Number.isFinite(s.dynamic_range_db) && s.dynamic_range_db >= 0);
    assert.ok(s.spectrum_bands);
    assert.equal(s.render_tail_mode, 'zero_tail');
    assert.ok(Number.isFinite(s.ebu_r128.true_peak_dbtp) && Number.isFinite(s.ebu_r128.lra_lu));
    assert.equal(Object.keys(s.spectrum_bands_dbfs).length, 6);
    assert.ok(Number.isFinite(s.spectral_tilt_db));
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

test('saturation round trip and live locks cover MIDI, FX, ordinary undo and redo', async t => {
  const { service, track_id, audio } = await setup(t);
  assert.equal(service.adapter.supportsSaturation(), true);
  const mix = { action: 'mix_composite', tracks: [{ track_id: audio, effects: [
    { effect_id: 'saturation', parameters: { drive_db: 8, tone_db: 2, output_db: -4, blend: 0.8, enable: 1 } },
    { effect_id: 'compressor' },
  ] }], sidechains: [{ source_id: track_id, target_id: audio }] };
  await service.invoke('music_mix', mix);
  const state = () => service.adapter.call('session_summary', { include_effects: true });
  const before = await state();
  assert.equal(before.tracks[1].effects[0].parameters.tone_db, 2);
  const locked = (name: string, args: unknown, id = audio) => service.invoke(name, args, undefined, undefined, [id]);
  await assert.rejects(locked('music_arrange', { action: 'edit_midi', track_id,
    notes: [{ pitch: 60, velocity: 89, start: 0, length: 1 }] }), /locked_scope/);
  await assert.rejects(locked('music_mix', { action: 'update', track_id,
    effect: { action: 'attach', effect_id: 'saturation', params: { drive_db: 5 } } }), /locked_scope/);
  await assert.rejects(service.invoke('music_mix', { action: 'update', track_id: audio,
    effect: { action: 'set', effect_id: 'saturation', params: { blend: 1.1 } } }), /effect_parameter_range/);
  assert.deepEqual(await state(), before);
  const history = (edit_action: string) => ({ action: 'desktop_edit', edit_action, track_id: audio, edit_steps: [],
    expected_revision: service.adapter.getRevision(), session_id: service.adapter.getSessionId(), operation_id: edit_action + '-locked' });
  await assert.rejects(locked('music_arrange', history('undo')), /locked_scope/);
  assert.deepEqual(await state(), before);
  await service.invoke('music_arrange', { ...history('undo'), operation_id: 'undo-open' });
  const undone = await state();
  await assert.rejects(locked('music_arrange', history('redo')), /locked_scope/);
  assert.deepEqual(await state(), undone);
});

test('stem_audit flags a sub-full-scale pair with a clipping intersample peak', async t => {
  const { service, audio, workspace } = await setup(t);
  const file = path.join(workspace, 'pair.wav');
  await service.adapter.call('export_wav', { path: file, end_samples: 96000 });
  const pcm = await readFile(file);
  for (let i = 0; i < 4; i++) pcm.writeFloatLE(0.9, pcm.length - 6 * 8 + i * 4);
  await writeFile(file, pcm);
  await service.adapter.call('audio_import', { path: file, track_id: audio });
  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 });
  assert.ok(audit.master_audio.peak_dbfs < -0.3);
  assert.ok(audit.master_audio.ebu_r128.true_peak_dbtp >= 1);
  assert.ok(audit.blocking_flags.includes('master_clipping'));
});

test('music_mix gates 0.2.2 before writing trim and compressor blend', async t => {
  const { service, track_id } = await setup(t);
  assert.equal(service.adapter.supportsMixV022Fx(), true);
  const update = (blend: number) => ({ track_id, input_trim_db: -6,
    effect: { action: 'attach', effect_id: 'compressor', params: { blend } } });
  const composite = (blend: number) => ({ action: 'mix_composite',
    tracks: [{ track_id, mix: { input_trim_db: 24 } }],
    returns: [{ bus_id: 'room', effects: [{ effect_id: 'comp', bypassed: true, parameters: { blend } }] }],
  });
  const revision = service.adapter.getRevision();
  for (const blend of [-0.01, 1.01, NaN, Infinity]) {
    await assert.rejects(service.invoke('music_mix', update(blend)), /effect_parameter_range/);
    await assert.rejects(service.invoke('music_mix', composite(blend)), /effect_parameter_range/);
  }
  await assert.rejects(service.invoke('music_mix', { track_id, input_trim_db: -25 }), /invalid_tool_arguments/);
  await assert.rejects(service.invoke('music_mix', { track_id: 'master', input_trim_db: 0 }), /invalid_input_trim_db/);
  assert.equal(service.adapter.getRevision(), revision);
  const changed = await service.invoke('music_mix', update(0.5));
  assert.equal(changed.mix.input_trim_db, -6);
  assert.equal(changed.effect.parameters.blend, 0.5);
  const summary = await service.invoke('music_inspect', { view: 'summary' });
  assert.equal(summary.mix_v022_fx_v1, true);
  assert.equal(summary.tracks[0].mix.input_trim_db, -6);
  assert.equal(summary.tracks[0].effects[0].parameters.blend, 0.5);
  await service.invoke('music_mix', composite(1));
  const state = await service.adapter.call('session_summary');
  assert.equal(state.minimum_app_version, '0.2.2');
  assert.equal(state.tracks[0].mix.input_trim_db, 24);

  t.mock.method(service.adapter, 'supportsMixV022Fx', () => false);
  for (const input of [{ track_id, input_trim_db: 0 }, { track_id, effect: update(1).effect },
    { action: 'mix_composite', returns: composite(0).returns }]) {
    await assert.rejects(service.invoke('music_mix', input), /mix_v022_fx_v1_required/);
  }
  assert.equal(service.adapter.getRevision(), revision + 2);
});

test('Schema 1.0 preserves master R128, reports null stem R128 and omits GR', async t => {
  const { service, track_id } = await setup(t, '1.0');
  await service.invoke('music_sound', { action: 'bind', track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano' });
  await service.invoke('music_arrange', { action: 'edit_midi', track_id,
    notes: [{ pitch: 60, start: 0, length: 1, velocity: 90 }] });
  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', track_ids: [track_id] });
  assert.equal(audit.render_tail_mode, 'zero_tail');
  assert.ok(Number.isFinite(audit.master_audio.ebu_r128.true_peak_dbtp));
  assert.equal(audit.stems.length, 1);
  assert.equal(audit.stems[0].ebu_r128, null);
  assert.equal(audit.gr_stats, undefined);
  assert.equal(audit.stems[0].gr_stats, undefined);
});
