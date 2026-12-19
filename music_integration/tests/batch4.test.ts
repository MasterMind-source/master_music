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
    if (s.kind !== 'midi') assert.deepEqual(s.note_evidence, { applicable: false, reason: s.kind });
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
  assert.equal(audit.true_peak_location.bar, 0);
  assert.ok(Math.abs(audit.true_peak_location.beat * 24000 - 95994.5) < 0.01);
  assert.equal(audit.true_peak_warning, 'master_clipping');
  assert.ok(audit.section_loudness.sections[0].max_lufs !== null);
  const mix = await service.invoke('music_mix', { track_id: audio, pan: 0 });
  assert.equal(mix.true_peak_warning, audit.true_peak_warning);
  assert.equal(mix.true_peak_dbtp, audit.true_peak_dbtp);
  assert.equal(mix.suggested_master_trim_db, audit.suggested_master_trim_db);
  const batch = await service.invoke('music_batch', { steps: [{ op: 'music_mix', track_id: audio, gain_db: 0 }] });
  assert.equal(batch.suggested_master_trim_db, mix.suggested_master_trim_db);
  assert.equal(batch.steps[0].response.true_peak_warning, undefined);
  const output = await service.invoke('music_audition_render', { action: 'export_wav', start_samples: 0, end_samples: 96000 });
  assert.equal(output.true_peak_warning, mix.true_peak_warning);
  assert.equal(output.suggested_master_trim_db, mix.suggested_master_trim_db);
  assert.ok(Math.abs(output.suggested_master_trim_db + 0.4 + output.ebu_r128.true_peak_dbtp) < 1e-6);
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

test('note receipts reconcile engine additions, localize range failures and keep batch steps distinct', async t => {
  const { service, track_id } = await setup(t);
  const note = { start: 0, length: 1, pitch: 60, velocity: 80 };
  const replace = { action: 'range_replace', track_id, start_beat: 0, end_beat: 4 };
  const write = (notes: object[]) => service.invoke('music_revise', { ...replace, notes,
    expected_revision: service.adapter.getRevision() });
  const result = await write([note, note]);
  assert.deepEqual(result.note_diagnostics, [{ track_id, requested_new_notes: 2, added: 1, dropped_notes: 1, reconcilable: true }]);
  const inspect = () => service.invoke('music_inspect', { view: 'summary', include_notes: true });
  const before = await inspect();
  const bad = { ...note, start: 3.5, length: 0.8 };
  await assert.rejects(write([bad]), error => {
    const receipt = service.errorResponse(error);
    assert.equal(receipt.error_code, 'note_outside_range');
    assert.deepEqual(receipt.note_diagnostics, [{ track_id, requested_new_notes: 1, reconcilable: false,
      reason: 'execution_failed', out_of_bounds: { bar_number: 1, pitch: 60, start_beat: 3.5, end_beat: 4.3, boundary_limit: 4 } }]);
    return true;
  });
  assert.deepEqual((await inspect()).tracks[0].notes, before.tracks[0].notes);
  const batch = await service.invoke('music_batch', { stop_on_error: false, steps: [
    { op: 'music_revise', ...replace, notes: [bad], expected_revision: before.revision },
    { op: 'music_revise', ...replace, notes: [note, note], expected_revision: before.revision },
  ] });
  assert.equal(batch.steps[0].response.note_diagnostics[0].out_of_bounds.boundary_limit, 4);
  assert.equal(batch.steps[1].response.note_diagnostics[0].dropped_notes, 1);

  const edit = { action: 'edit_midi', track_id, notes: [note] };
  await assert.rejects(service.invoke('music_arrange', edit, undefined, undefined, [track_id]), error => {
    assert.deepEqual(service.errorResponse(error).note_diagnostics,
      [{ track_id, requested_new_notes: 1, reconcilable: false, reason: 'lock_rejected' }]);
    return true;
  });
  const call = service.adapter.call.bind(service.adapter);
  t.mock.method(service.adapter, 'call', async (...args: Parameters<typeof call>) =>
    args[0] === 'midi_edit' ? { updated: 1, removed: 1 } : call(...args));
  const mixed = await service.invoke('music_arrange', { ...edit, notes: [note,
    { ...note, action: 'update', note_id: 1 }, { ...note, action: 'delete', note_id: 2 }] });
  assert.deepEqual(mixed.note_diagnostics, [{ track_id, requested_new_notes: 1, reconcilable: false, reason: 'missing_added' }]);
});

test('clip source diagnostics use timeline beats and count only additions per edit step', async t => {
  const { service, track_id } = await setup(t);
  const { session_id, revision } = await service.invoke('music_inspect', { view: 'summary' });
  const note = { start: 3.5, length: 1, pitch: 61, velocity: 80 };
  const edit = await service.invoke('music_arrange', { action: 'desktop_edit', track_id, session_id,
    edit_action: 'apply', expected_revision: revision, operation_id: 'diag-clip', edit_steps: [
      { op: 'clip_create', start: 8, length: 4 }, { op: 'clip_notes', clip_id: '@created', notes: [note] },
    ] });
  assert.deepEqual(edit.note_diagnostics, [{ track_id, clip_id: '@created', edit_step_index: 1, requested_new_notes: 1,
    added: 1, dropped_notes: 0, reconcilable: true, out_of_bounds: { bar_number: 3, pitch: 61,
      start_beat: 11.5, end_beat: 12.5, boundary_limit: 12 } }]);
  const clip_id = edit.steps[0].clip_id;
  const clip = await service.invoke('music_inspect', { view: 'clips', track_id });
  const original = clip.clips[0].notes[0];
  assert.equal(original.length, 1);
  const patch = await service.invoke('music_arrange', { action: 'desktop_edit', track_id, session_id,
    edit_action: 'apply', expected_revision: edit.revision, operation_id: 'diag-clip-patch', edit_steps: [
      { op: 'clip_notes', clip_id, notes: [{ action: 'delete', note_id: original.note_id }, note] },
    ] });
  assert.equal(patch.note_diagnostics[0].requested_new_notes, 1);
  assert.equal(patch.note_diagnostics[0].out_of_bounds.boundary_limit, 12);
});

test('silent MIDI stems infer blank and unknown roles and keep unresolved voices unknown', async t => {
  const { service, track_id } = await setup(t);
  const create = (name: string) => service.invoke('music_arrange', { action: 'create_track', name, kind: 'midi' });
  const bass = await create('贝斯');
  const other = await create('未命名');
  const call = service.adapter.call.bind(service.adapter);
  t.mock.method(service.adapter, 'call', async (...args: Parameters<typeof call>) => {
    const result = await call(...args);
    if (args[0] === 'session_summary') for (const track of result.tracks) track.role = track.track_id === track_id ? '' : 'unknown';
    return result;
  });
  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1,
    track_ids: [track_id, bass.track_id, other.track_id] });
  assert.deepEqual(audit.stems.map((s: any) => s.role), ['lead', 'bass', 'unknown']);
  for (const stem of audit.stems) assert.deepEqual(stem.note_evidence, { applicable: false, reason: 'no_active_notes' });
});

test('negotiation requires both advertisements and never downgrades extension requests', async t => {
  const { supportsMixV025 } = await import('../mix-wire.js');
  const { service, track_id } = await setup(t);
  const discovery = await service.adapter.call('discover');
  const desktop = discovery.desktop_edit;
  const mix = discovery.capabilities.find((c: any) => c.capability_id === 'engine.mix.control');
  assert.equal(supportsMixV025(discovery), true);
  for (const desktop_edit of [undefined, {}, { ...desktop, version: '1' }, { ...desktop, mix_v025_bus_auto_v1: false }])
    assert.equal(supportsMixV025({ ...discovery, desktop_edit }), false);
  for (const capabilities of [[], [mix, mix], [{ ...mix, mix_v025_bus_auto_v1: false }],
    [{ ...mix, availability: 'unknown' }], [{ ...mix, mix_v025: null }],
    [{ ...mix, mix_v025: { ...mix.mix_v025, schema_version: '1.0' } }],
    [{ ...mix, mix_v025: { ...mix.mix_v025, minimum_app_version: '0.2.4' } }]])
    assert.equal(supportsMixV025({ ...discovery, capabilities }), false);
  t.mock.method(service.adapter, 'supportsMixV025', () => false);
  const calls = t.mock.method(service.adapter, 'call');
  const required = /mix_v025_bus_auto_v1_required/;
  for (const patch of [{ groups: [] }, { tracks: [{ track_id, output_bus: null }] },
    { master: { gain_automation: [] } }, { send_automation: [] }, { sidechains: [{ target_slot: 0 }] },
    { master: { effects: [{ effect_id: 'eq' }, { effect_id: 'eq' }] } },
    { master: { effects: [{ effect_id: 'reverb', spatial_mode: 'plate' }] } }])
    await assert.rejects(service.invoke('music_mix', { action: 'mix_composite', ...patch }), required);
  await assert.rejects(service.invoke('music_mix', { action: 'effect_query', node_id: 'master', slot: 0 }), required);
  await assert.rejects(service.invoke('music_audition_render', { action: 'render_bundle', output_targets: {} }), required);
  await assert.rejects(service.invoke('music_audition_render', { action: 'export_wav', master_trim_db: 0 }), required);
  assert.equal(calls.mock.callCount(), 0);
  await service.invoke('music_mix', { track_id, gain_db: -4 });
});

test('sealed engine round trip preserves routing, slots, automation and stem selection', async t => {
  const { service, track_id, audio } = await setup(t);
  const mix = (args: object) => service.invoke('music_mix', { session_id: 'wrong', ...args });
  const read = () => service.invoke('music_inspect', { view: 'summary' });
  const lane = [{ beat: 0, value: -9 }, { beat: 1, value: -6, curve: 'step' }];
  const group = { bus_id: 'band', volume_db: -1, effects: [
    { effect_id: 'eq' }, { effect_id: 'compressor' }, { effect_id: 'eq' },
  ] };
  const send = { track_id, bus_id: 'hall', volume_db: -15 };
  await mix({ action: 'mix_composite', groups: [group], sends: [send],
    tracks: [{ track_id, output_bus: 'band', mix: { volume_db: -3, session_id: 77 } },
      { track_id: audio, effects: [{ effect_id: 'compressor' }, { effect_id: 'compressor' }] }],
    returns: [{ bus_id: 'hall', volume_db: -2, effects: [{ effect_id: 'reverb', spatial_mode: 'room' }] }],
    sidechains: [{ source_id: track_id, target_id: audio, target_slot: 1 }],
    send_automation: [{ source_id: track_id, bus_id: 'hall', points: lane }],
    master: { volume_db: -1, gain_db: -1, gain_automation: lane } });
  const target = { node_id: 'group:band', slot: 2 };
  await mix({ action: 'effect_set', ...target, effect_id: 'eq', parameters: { band1_gain: -2 } });
  const query = await mix({ action: 'effect_query', ...target });
  assert.equal(query.effect.parameters.band1_gain, -2);
  await mix({ action: 'effect_attach', node_id: 'master', slot: 0, effect_id: 'reverb', spatial_mode: 'hall' });
  await mix({ action: 'effect_remove', node_id: 'master', slot: 0, effect_id: 'reverb' });
  const state = await read();
  assert.equal(state.mix_v025_bus_auto_v1, true);
  assert.equal(state.minimum_app_version, '0.2.5');
  assert.equal(state.tracks[0].output_bus, 'band');
  assert.equal(state.tracks[0].mix.volume_db, -3);
  assert.equal(state.mix_buses.groups[0].gain_db, -1);
  assert.equal(state.mix_buses.returns[0].effects[0].spatial_mode, 'room');
  assert.equal(state.mix_buses.sidechains[0].target_slot, 1);
  assert.deepEqual(state.mix_buses.master.gain_automation, lane);
  assert.deepEqual(state.mix_buses.send_automation[0].points, lane);
  const { routing } = await service.invoke('music_inspect', { view: 'routing' });
  assert.equal(routing.track_outputs[0].destination, 'group:band');
  const { sendLevelPatch } = await import('../index.js');
  await mix(sendLevelPatch(state, state.revision, { track_id, bus_id: 'hall', gain_db: -12 }));
  const after = await read();
  assert.deepEqual(after.mix_buses, { ...state.mix_buses, sends: [{ track_id, bus_id: 'hall', gain_db: -12 }] });
  await service.invoke('music_sound', { action: 'bind', track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano' });
  await service.invoke('music_arrange', { action: 'edit_midi', track_id, notes: [{ pitch: 60, start: 0, length: 1, velocity: 100 }] });
  const window = { start_samples: 0, end_samples: 12000, tail_seconds: 0 };
  const render = (input: object) => service.invoke('music_audition_render', { ...window, ...input });
  const rendered = await render({ action: 'render_bundle', source_track_ids: [track_id],
    output_targets: { track_ids: [track_id], group_ids: ['band'] }, master_trim_db: -2 });
  assert.equal(rendered.groups[0].node_id, 'group:band');
  assert.equal(rendered.tracks[0].track_id, track_id);
  assert.ok(rendered.gr_stats.some((g: any) => g.node_id === 'group:band' && g.slot === 1));
  const wav = await render({ action: 'render_wav', master_trim_db: -3 });
  const original = await render({ action: 'export_wav' });
  assert.ok(Math.abs(original.ebu_r128.true_peak_dbtp - wav.ebu_r128.true_peak_dbtp - 3) < 0.01);
  await mix({ action: 'update', track_id, output_bus: null, gain_db: -2 });
  assert.equal((await read()).tracks[0].output_bus, undefined);
  await mix({ action: 'mix_composite', groups: [], send_automation: [], master: { gain_automation: [] } });
  assert.equal((await read()).mix_buses.groups, undefined);
});

test('a later gain alias conflict prevents the first ordinary batch write', async t => {
  const { service, track_id } = await setup(t);
  const revision = service.adapter.getRevision();
  await assert.rejects(service.invoke('music_batch', { session_id: 'stale', steps: [
    { op: 'music_mix', track_id, gain_db: -6 },
    { op: 'music_mix', action: 'mix_composite', sends: [{ track_id, bus_id: 'delay', gain_db: -3, volume_db: -2 }] },
  ] }), error => {
    const response = service.errorResponse(error);
    assert.equal(response.error_code, 'conflicting_gain_aliases');
    assert.deepEqual((response.details as any).step_path, [1]);
    assert.deepEqual(response.field_path, ['sends', 0, 'volume_db']);
    return true;
  });
  assert.equal(service.adapter.getRevision(), revision);
});

test('whole Master export matches native default plus the automatic fade tail, explicit ranges stay exact', async t => {
  const { defaultExportRange, validateTimeline } = await import('../packages/core/time.js');
  assert.equal(defaultExportRange(validateTimeline({}), [{ beat_range: { end: 8 } }]).end_samples, 192000);
  assert.equal(defaultExportRange(validateTimeline({ bpm: 60 }), []).end_samples, 96000);
  assert.equal(defaultExportRange(validateTimeline({}), [{ clip_end_beat: 10 }]).end_samples, 240000);
  const { service, track_id, workspace } = await setup(t);
  await service.invoke('music_sound', { action: 'bind', track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano' });
  await service.invoke('music_arrange', { action: 'edit_midi', track_id, notes: [{ pitch: 64, start: 7, length: 1, velocity: 105 }] });
  await service.invoke('music_mix', { action: 'mix_composite', master: {
    gain_automation: [{ beat: 8, value: 0 }, { beat: 14, value: -90 }] } });
  const native = path.join(workspace, 'master.wav');
  const measured = await service.adapter.call('export_wav', { path: native });
  const output = await service.invoke('music_audition_render', { action: 'export_wav' });
  assert.deepEqual(output.ebu_r128, measured.ebu_r128);
  assert.ok(output.frames >= 14 * 24000);
  assert.ok((await readFile(native)).equals(await readFile(path.join(workspace, output.workspace_artifact))));
  assert.equal(output.true_peak_warning, undefined);
  const clipped = await service.invoke('music_audition_render', { action: 'export_wav', start_beat: 7, end_beat: 8, tail_seconds: 0 });
  assert.equal(clipped.frames, 24000);
  const { masterHeadroom } = await import('../packages/core/true-peak.js');
  assert.equal(masterHeadroom(-0.3).true_peak_warning, 'master_clipping');
  assert.equal(masterHeadroom(-0.3001).suggested_master_trim_db, undefined);
  assert.deepEqual(masterHeadroom(NaN), {});
});
