import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

async function fixture(t: TestContext) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'candidate-'));
  const service = new MusicService({
    workspace,
    engineKind: 'lite',
    binary:
      process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine'),
  });
  const old = {
    MUSIC_TASK_ID: process.env.MUSIC_TASK_ID,
    MUSIC_SESSION_GENERATION: process.env.MUSIC_SESSION_GENERATION,
  };
  process.env.MUSIC_TASK_ID = 'task';
  process.env.MUSIC_SESSION_GENERATION = 'generation';
  t.after(async () => {
    await service.close();
    for (const [key, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  const call = (name: string, args: Record<string, unknown> = {}, scope: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => {
    const operation_id = String(args.operation_id ?? randomUUID());
    const binding = {
      operation_id,
      task_id: 'task',
      session_generation: 'generation',
      project_revision: service.adapter.getRevision(),
      engine_revision: service.adapter.desktopHead().engine_revision ?? 0,
      ...scope,
    };
    return service.invoke(name, { ...args, operation_id }, undefined, { binding, event });
  };
  await call('music_project', { action: 'create', name: 'candidate' });
  const read = (scope?: Record<string, unknown>) =>
    call('music_inspect', { view: 'summary', include_clips: true }, scope);
  const begin = async () => {
    const { txn_id, candidate_revision } = await call('music_inspect', {}, { transaction: 'txn_begin' });
    return { txn_id, candidate_revision };
  };
  return { service, call, read, begin };
}

test('trusted view routes nested batches, setup readback and idempotent commit without advancing main', async (t) => {
  assert.equal(V2_TOOL_NAMES.length, 10);
  const { call, read, begin, service } = await fixture(t);
  const main = await read();
  assert.equal(main.undoable_transaction_group, true);
  const view = await begin();
  const input = {
    operation_id: 'batch',
    steps: [
      {
        op: 'music_batch',
        steps: [
          { op: 'music_arrange', action: 'create_track', name: 'Candidate', kind: 'midi' },
          { op: 'music_mix', action: 'mix_composite', master: { gain_db: -4 } },
          { op: 'music_inspect', view: 'summary' },
        ],
      },
    ],
  };
  const result = await call('music_batch', input, view);
  assert.equal(result.staged, true);
  assert.equal(result.candidate_revision, 2);
  assert.equal(result.steps[0].response.steps[2].response.tracks.length, 1);
  assert.deepEqual(await call('music_batch', input, view), result);
  const ordinary = await call('music_batch', { steps: [{ op: 'music_inspect', view: 'summary' }] });
  assert.deepEqual(ordinary.steps[0].response.tracks, []);
  const next = { ...view, candidate_revision: 2 };
  assert.equal((await read(next)).tracks[0].name, 'Candidate');
  assert.deepEqual(await read(), main);
  const commit = {
    ...next,
    transaction: 'txn_commit',
    project_revision: main.revision,
    engine_revision: main.engine_revision,
  };
  const receipt = await call('music_inspect', { operation_id: 'save-group' }, commit);
  assert.equal(receipt.saved, true);
  assert.deepEqual(await call('music_inspect', { operation_id: 'save-group' }, commit), receipt);
  assert.equal(service.adapter.getRevision(), main.revision + 1);
  assert.equal((await read()).tracks.length, 1);
  await assert.rejects(read(next), /invalid_txn_id/);
  assert.equal((await call('music_inspect', {}, { ...next, transaction: 'txn_abort' })).state, 'COMMITTED');
});

test('manual preemption, nested rollback allowlist, cancellation, stale view and fail-fast', async (t) => {
  const { call, read, begin, service } = await fixture(t);
  const view = await begin();
  await call('music_arrange', { action: 'create_track', name: 'manual', kind: 'midi' });
  await assert.rejects(read(view), /invalid_txn_id/);
  assert.equal((await read()).tracks[0].name, 'manual');
  const before = await read();
  for (const [op, actions] of [
    [
      'music_project',
      ['create', 'open', 'close', 'reopen', 'save', 'save_as', 'checkpoint_save', 'checkpoint_restore'],
    ],
    ['music_sound', ['register', 'remove', 'update', 'pack_delete', 'preview']],
    ['music_arrange', ['undo', 'redo', 'rearrange_with_style']],
    ['music_audition_render', ['export_wav']],
  ] as const)
    for (const action of actions) {
      const v = await begin();
      const args = ['undo', 'redo'].includes(action) ? { action: 'desktop_edit', edit_action: action } : { action };
      await assert.rejects(
        call('music_batch', { steps: [{ op: 'music_batch', steps: [{ op, ...args }] }] }, v),
        /candidate_operation_forbidden/,
      );
      await assert.rejects(read(v), /invalid_txn_id/);
    }
  const failed = await begin();
  const operations: string[] = [];
  const original = service.adapter.call.bind(service.adapter);
  service.adapter.call = async (op, ...args) => {
    operations.push(op);
    return original(op, ...args);
  };
  await assert.rejects(
    call(
      'music_batch',
      {
        stop_on_error: false,
        steps: [
          { op: 'music_arrange', action: 'create_track', name: 'temp', kind: 'midi' },
          { op: 'music_mix', track_id: 'absent', pan: 0.1 },
          { op: 'music_arrange', action: 'create_track', name: 'never', kind: 'midi' },
        ],
      },
      failed,
    ),
    /candidate_step_failed/,
  );
  assert.equal(operations.filter((op) => op === 'track_create').length, 1);
  await assert.rejects(read(failed), /invalid_txn_id/);
  await assert.rejects(call('music_inspect', { txn_id: 'invalid' }), /untrusted_transaction_fields/);
  const stale = await begin();
  await assert.rejects(read({ ...stale, candidate_revision: 99 }), /stale_candidate_revision/);
  await assert.rejects(read(stale), /invalid_txn_id/);
  assert.deepEqual(await read(), before);
  service.adapter.supportsTransactionGroups = () => false;
  await assert.rejects(begin(), /candidate_unavailable/);
});

test('later staged edits do not rewrite the original operation receipt', async (t) => {
  const { call, read, begin } = await fixture(t);
  const view = await begin();
  const edit = { action: 'create_track', kind: 'midi', name: 'First', operation_id: 'first' };
  const first = await call('music_arrange', edit, view);
  const second = await call('music_arrange', { ...edit, name: 'Second', operation_id: 'second' },
    { ...view, candidate_revision: first.candidate_revision });
  assert.equal(second.candidate_revision, 2);
  assert.deepEqual(await call('music_arrange', edit, view), first);
  assert.equal((await read({ ...view, candidate_revision: 2 })).tracks.length, 2);
  await assert.rejects(call('music_arrange', edit, { ...view, candidate_revision: 2 }), /operation_id_conflict/);
  assert.deepEqual((await read()).tracks, []);
});

test('nested validation retains leaf details, candidate remains unchanged, empty batch commits no change', async t => {
  const { call, read, begin, service } = await fixture(t);
  const before = await read();
  assert.equal(before.mix_v022_fx_v1, true);
  const invalid = { op: 'music_mix', track_id: 'track', input_trim_db: 25 };
  const nested = { op: 'music_batch', steps: [invalid] };
  const ordinary = await call('music_batch', { steps: [nested] });
  assert.equal(ordinary.partial_failure, true);
  assert.deepEqual(ordinary.step_path, [0, 0]);
  assert.equal(ordinary.original_error_code, 'invalid_tool_arguments');
  assert.deepEqual(ordinary.field_path, ['input_trim_db']);
  assert.deepEqual(ordinary.validation_details, ordinary.steps[0].response.steps[0].response.details);

  const view = await begin();
  await assert.rejects(call('music_batch', { stop_on_error: false, steps: [
    { op: 'music_arrange', action: 'create_track', name: 'temporary', kind: 'midi' }, nested,
  ] }, view), error => {
    const response = service.errorResponse(error);
    assert.equal(response.error_code, 'invalid_tool_arguments');
    assert.deepEqual(response.field_path, ['steps', 1, 'steps', 0, 'input_trim_db']);
    assert.equal((response.details as any).state, 'ACTIVE');
    return true;
  });
  assert.deepEqual((await read(view)).tracks, before.tracks);
  await call('music_inspect', {}, { ...view, transaction: 'txn_abort' });
  assert.deepEqual(await read(), before);
  const empty = await begin();
  const result = await call('music_batch', { steps: [] }, empty);
  assert.equal(result.candidate_revision, 0);
  const receipt = await call('music_inspect', {}, { ...empty, transaction: 'txn_commit' });
  assert.equal(receipt.no_op, true);
  assert.equal(receipt.revision, before.revision);
  assert.deepEqual((await read()).edit_history, before.edit_history);
});

test('candidate rename validates the name only and ordinary FIFO evictions prune both hosts', async t => {
  const { call, begin, read, service } = await fixture(t);
  const title = { action: 'rename', project: { name: '夜曲' } };
  await assert.rejects(call('music_project', title), /candidate_operation_forbidden/);
  for (const project of [{ name: '  ' }, { name: 'a\nb' }, { name: 2 }, { name: 'bad', tracks: [] }]) {
    await assert.rejects(call('music_project', { action: 'rename', project }, await begin()), /invalid_tool_arguments/);
  }
  const before = await read();
  const view = await begin();
  const staged = await call('music_project', title, view);
  assert.equal((await read()).name, before.name);
  const event: Record<string, unknown> = {};
  const { group_id } = await call('music_inspect', {}, { ...view,
    candidate_revision: staged.candidate_revision, transaction: 'txn_commit' }, event);
  assert.deepEqual(event.history_groups, { undo_group_ids: [group_id], redo_group_ids: [] });
  assert.equal((await read()).name, '夜曲');
  const edit = (edit_action: string) => call('music_arrange', {
    action: 'desktop_edit', edit_action, session_id: before.session_id, group_id,
    expected_revision: service.adapter.getRevision(),
  }, { history_group: group_id });
  await edit('undo');
  assert.ok(service['groups'].has(group_id));
  assert.deepEqual((await read()).edit_history.redo_group_ids, [group_id]);
  await edit('redo');
  for (let i = 0; i < 64; i++) {
    const update: Record<string, unknown> = {};
    await call('music_mix', { action: 'mix_composite', master: { gain_db: -1 - i % 2 } }, {}, update);
    assert.deepEqual(update.history_groups, { undo_group_ids: i === 63 ? [] : [group_id], redo_group_ids: [] });
  }
  assert.equal(service['groups'].size, 0);
  assert.deepEqual((await read()).edit_history.undo_group_ids, []);
});

test('shared Return lock evidence survives adapter and sanitized error response', async t => {
  const { call, service } = await fixture(t);
  const { track_id } = await call('music_arrange', { action: 'create_track', kind: 'midi', name: 'Voice' });
  await call('music_mix', { action: 'mix_composite', returns: [{ bus_id: 'room', effects: [] }],
    sends: [{ track_id, bus_id: 'room', gain_db: -6 }] });
  await assert.rejects(call('music_mix', { action: 'mix_composite', sends: [] }, { locked_tracks: [track_id] }),
    error => {
      const response = service.errorResponse(error);
      assert.equal(response.error_code, 'locked_scope');
      assert.deepEqual(response.details, { conflict_kind: 'shared_return', bus_id: 'room', locked_track_ids: [track_id] });
      return true;
    });
});

test('audio_regions requires a track_id and lists the available audio track IDs', async t => {
  const { call, service } = await fixture(t);
  const inspect = { view: 'audio_regions' };
  const missing = async (ids: string[]) => {
    await assert.rejects(call('music_inspect', inspect), error => {
      const response = service.errorResponse(error);
      assert.equal(response.error_code, 'track_id_required');
      assert.deepEqual(response.field_path, ['track_id']);
      assert.deepEqual(response.details, { field_path: ['track_id'], available_track_ids: ids });
      assert.ok(response.recovery_hint.includes(ids.join(', ') || 'none'));
      return true;
    });
  };
  await missing([]);
  await call('music_arrange', { action: 'create_track', kind: 'midi', name: 'Backing' });
  const lead = await call('music_arrange', { action: 'create_track', kind: 'audio', name: 'Lead' });
  const harmony = await call('music_arrange', { action: 'create_track', kind: 'audio', name: 'Harmony' });
  await missing([lead.track_id, harmony.track_id]);
  assert.deepEqual((await call('music_inspect', { ...inspect, track_id: lead.track_id })).regions, []);
});

test('candidate validation has no writes, replays the rejection and allows two fresh corrections', async t => {
  const { call, begin, read, service } = await fixture(t);
  const { track_id } = await call('music_arrange', { action: 'create_track', kind: 'audio', name: 'dry' });
  const view = await begin();
  const initial = await read(view);
  const engine = t.mock.method(service.adapter, 'call');
  const reject = async (input: object, field: (string | number)[], retries: number) => {
    await assert.rejects(call('music_mix', { session_id: 'stale', ...input }, view), error => {
      const r = service.errorResponse(error);
      assert.equal(r.retryable, true);
      assert.deepEqual(r.field_path, field);
      assert.match(r.recovery_hint, /operation_id/);
      assert.deepEqual(r.details, { state: 'ACTIVE', pre_write_validation: true, candidate_revision: 0,
        field_path: field, validation_details: (r.details as any).validation_details, retries_remaining: retries });
      return true;
    });
  };
  const bad = { operation_id: 'bad-gain', action: 'mix_composite',
    tracks: [{ track_id, mix: { session_id: 0, volume_db: -6, gain_db: -4 } }] };
  const query = { action: 'effect_query', node_id: 'master', slot: 10 };
  await assert.rejects(call('music_mix', query, view), /invalid_effect_slot/);
  await reject(bad, ['tracks', 0, 'mix', 'volume_db'], 2);
  await reject(bad, ['tracks', 0, 'mix', 'volume_db'], 2);
  await assert.rejects(call('music_batch', { steps: [{ op: 'music_mix', ...query }] }, view), /invalid_effect_slot/);
  await reject({ operation_id: 'bad-group', track_id, output_bus: 'missing' }, ['output_bus'], 1);
  await assert.rejects(call('music_mix', query, view), /invalid_effect_slot/);
  assert.ok(engine.mock.calls.length > 0 && engine.mock.calls.every(row => row.arguments[0] === 'session_summary'));
  assert.deepEqual(await read(view), initial);
  const good = await call('music_mix', { operation_id: 'correct', track_id, gain_db: -7 }, view);
  assert.equal(good.candidate_revision, 1);
  assert.equal((await read({ ...view, candidate_revision: 1 })).tracks[0].mix.volume_db, -7);
  assert.equal((await read()).tracks[0].mix.volume_db, 0);
  await call('music_inspect', {}, { ...view, candidate_revision: 1, transaction: 'txn_commit' });
  assert.equal((await read()).tracks[0].mix.volume_db, -7);
});

test('effect_query diagnoses candidate insert slots and preserves the write correction state', async t => {
  const { call, begin, read, service } = await fixture(t);
  const view = await begin();
  const node_id = 'master';
  const staged = await call('music_mix', { action: 'effect_attach', node_id, slot: 0, effect_id: 'reverb' }, view);
  const active = { ...view, candidate_revision: staged.candidate_revision };
  const query = { action: 'effect_query', node_id };
  for (const [input, field] of [
    [{ operation_id: 'missing-slot' }, 'slot'], [{ operation_id: 'missing-slot' }, 'slot'],
    [{ slot: -1 }, 'slot'], [{ slot: 4 }, 'slot'], [{ slot: 0, effect_id: 'eq' }, 'effect_id'],
  ] as const) {
    await assert.rejects(call('music_mix', { ...query, ...input }, active), error => {
      const response = service.errorResponse(error);
      assert.equal(response.error_code, 'invalid_effect_slot');
      assert.match(response.recovery_hint, /zero-based slots for node_id "master": 0 \(reverb\)/);
      assert.deepEqual(response.field_path, [field]);
      assert.deepEqual((response.details as any).validation_details, [{ path: [field], code: 'invalid_effect_slot',
        node_id, available_slots: [{ slot: 0, effect_id: 'reverb' }] }]);
      assert.equal((response.details as any).retries_remaining, 2);
      return true;
    });
  }
  await call('music_inspect', {}, { ...active, transaction: 'txn_commit' });
  assert.equal((await read()).master.effects[0].effect_id, 'reverb');

  const { txn_id, candidate_revision } = await call('music_inspect', {}, { transaction: 'txn_begin', mix_only: true });
  const pending = { txn_id, candidate_revision, mix_only: true };
  await assert.rejects(call('music_batch', { steps: [
    { op: 'music_mix', track_id: 'master', gain_db: -5 }, { op: 'music_mix', ...query },
  ] }, pending), /invalid_effect_slot/);
  await assert.rejects(call('music_mix', query, pending), /invalid_effect_slot/);
  assert.equal((await call('music_mix', { ...query, slot: 0 }, pending)).effect.effect_id, 'reverb');
  await assert.rejects(call('music_inspect', {}, { ...pending, transaction: 'txn_commit' }), /candidate_correction_pending/);
  assert.equal((await read()).master.mix.gain_db, 0);
});

test('whole mix batch preflight never stages earlier steps and exhaustion aborts', async t => {
  const { call, begin, read, service } = await fixture(t);
  const view = await begin();
  const before = await read(view);
  const bad = (operation_id: string) => call('music_batch', { operation_id, steps: [
    { op: 'music_mix', track_id: 'master', volume_db: -5 },
    { op: 'music_mix', action: 'mix_composite', master: { gain_automation: [
      { beat: 1, value: 0 }, { beat: 0, value: 6 },
    ] } },
  ] }, view);
  for (const id of ['initial', 'retry']) {
    await assert.rejects(bad(id), e => {
      assert.deepEqual(service.errorResponse(e).field_path, ['steps', 1, 'master', 'gain_automation', 1, 'beat']);
      return true;
    });
    assert.deepEqual(await read(view), before);
  }
  await assert.rejects(bad('last'), /candidate_retry_exhausted/);
  await assert.rejects(read(view), /invalid_txn_id/);
  assert.equal((await read()).master.mix.gain_db, 0);
});

test('changed payload under rejected ID, revision drift and any execution failure abort', async t => {
  const { call, begin, read, service } = await fixture(t);
  const before = await read();
  const view = await begin();
  const fx = { action: 'effect_set', node_id: 'master', slot: 7, effect_id: 'eq', operation_id: 'reserved' };
  await assert.rejects(call('music_mix', fx, view), /invalid_effect_slot/);
  await assert.rejects(call('music_mix', { ...fx, slot: 0 }, view), /operation_id_conflict/);
  await assert.rejects(read(view), /invalid_txn_id/);
  for (const scope of [{ engine_revision: 999 }, { session_generation: 'different' }]) {
    const active = await begin();
    await assert.rejects(call('music_mix', { track_id: 'master', gain_db: -1 }, { ...active, ...scope }),
      /stale_expected_revision|session_generation_mismatch/);
    await assert.rejects(read(active), /invalid_txn_id/);
  }
  const active = await begin();
  const raw = service.adapter.call.bind(service.adapter);
  let writes = 0;
  service.adapter.call = async (op, ...args) => {
    if (op === 'desktop_edit' && ++writes === 2) throw new Error('engine failure');
    return raw(op, ...args);
  };
  await assert.rejects(call('music_batch', { steps: [-2, -4].map(gain_db =>
    ({ op: 'music_mix', track_id: 'master', gain_db })) }, active), /candidate_step_failed/);
  assert.equal(writes, 2);
  await assert.rejects(read(active), /invalid_txn_id/);
  assert.deepEqual(await read(), before);
});

test('bad slot after a staged write leaves the earlier insert intact for correction', async t => {
  const { call, begin, read, service } = await fixture(t);
  const view = await begin();
  const target = { node_id: 'master', effect_id: 'reverb' };
  const added = await call('music_mix', { ...target, action: 'effect_attach', slot: 0, spatial_mode: 'plate' }, view);
  const active = { ...view, candidate_revision: added.candidate_revision };
  const staged = await read(active);
  await assert.rejects(call('music_mix', { ...target, action: 'effect_set', slot: 1, spatial_mode: 'hall' }, active), e => {
    const issue = service.errorResponse(e);
    assert.deepEqual(issue.field_path, ['slot']);
    assert.equal(issue.retryable, true);
    return true;
  });
  assert.deepEqual(await read(active), staged);
  const updated = await call('music_mix', { ...target, action: 'effect_set', slot: 0, spatial_mode: 'hall' }, active);
  await call('music_inspect', {}, { ...view, candidate_revision: updated.candidate_revision, transaction: 'txn_commit' });
  assert.equal((await read()).master.effects[0].spatial_mode, 'hall');
});

test('host preview failures and cancellation keep ACTIVE while public inputs have no preview authority', async t => {
  const { call, begin, read, service } = await fixture(t);
  const view = await begin();
  const request = { ...view, transaction: 'txn_preview_render' };
  await assert.rejects(call('music_inspect', request), /untrusted_transaction_fields/);
  await assert.rejects(call('music_inspect', {}, { ...request, candidate_revision: 99 }), /stale_candidate_revision/);
  await assert.rejects(call('music_inspect', {}, { ...request, session_generation: 'stale' }), /session_generation_mismatch/);
  const operation_id = randomUUID();
  await assert.rejects(service.invoke('music_inspect', { operation_id }, AbortSignal.abort(), {
    binding: { ...request, task_id: 'task', session_generation: 'generation', operation_id,
      project_revision: service.adapter.getRevision(), engine_revision: service.adapter.desktopHead().engine_revision },
    event: {},
  }), /abort/i);
  const old = process.env.HME_EXPORT_CANCEL_DIR;
  const directory = await mkdtemp(path.join(tmpdir(), 'cancel-preview-'));
  process.env.HME_EXPORT_CANCEL_DIR = directory;
  t.after(async () => {
    if (old === undefined) delete process.env.HME_EXPORT_CANCEL_DIR;
    else process.env.HME_EXPORT_CANCEL_DIR = old;
    await rm(directory, { recursive: true, force: true });
  });
  const original = service.adapter.call.bind(service.adapter);
  let attempts = 0;
  service.adapter.call = async (op, ...args) => {
    if (op !== 'txn_preview_render') return original(op, ...args);
    attempts++;
    const body = args[0];
    assert.equal(body.start_beat, 2);
    assert.equal(body.end_beat, 4);
    assert.equal(body.tail_seconds, 0);
    assert.equal(body.path, undefined);
    assert.equal(body.op, undefined);
    throw Error('render_cancelled');
  };
  await assert.rejects(call('music_inspect', { path: 'untrusted', op: 'txn_abort' },
    { ...request, start_beat: 2, end_beat: 4 }), /render_cancelled/);
  assert.equal(attempts, 1);
  assert.equal((await read(view)).candidate_revision, view.candidate_revision);
  assert.equal((await call('music_inspect', {}, { ...view, transaction: 'txn_abort' })).state, 'ABORTED');
});
