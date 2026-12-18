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

test('nested validation retains leaf details, candidate rolls back, empty batch commits no change', async t => {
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
    assert.equal(response.error_code, 'candidate_step_failed');
    assert.deepEqual(response.details, { failed_step_index: 1, step_path: [1, 0],
      original_error_code: 'invalid_tool_arguments', field_path: ['input_trim_db'],
      validation_details: [{ path: ['input_trim_db'], code: 'too_big' }] });
    return true;
  });
  await assert.rejects(read(view), /invalid_txn_id/);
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
