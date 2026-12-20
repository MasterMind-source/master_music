import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { IntegrationError } from '../packages/core/contracts.js';
import { ReferenceImportReceipts, referenceImportDigest, referenceImportTrackDigest } from '../packages/core/reference-import-receipts.js';
import { MusicService } from '../packages/mcp-server/tools.js';

const workspace = path.join(tmpdir(), 'music-service-invocation-test');

function makeService(root = workspace) {
  return new MusicService({ workspace: root, binary: 'unused-by-unit-tests', engineKind: 'lite' });
}

function pause() {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  return { pending, release };
}

test('cancelled non-desktop calls leave the engine and operation ID untouched', async () => {
  const service = makeService();
  const { pending, release } = pause();
  const calls: string[] = [];
  service.adapter.call = async op => {
    calls.push(op);
    if (op === 'discover') await pending;
    return {};
  };
  const hold = service.invoke('music_inspect', { view: 'discover' });
  const input = { operation_id: 'write', name: 'Lead' };
  const controller = new AbortController();
  const cancelledWhileQueued = assert.rejects(
    service.invoke('music_create_track', input, controller.signal), { name: 'AbortError' });
  controller.abort();
  const alreadyCancelled = assert.rejects(
    service.invoke('music_create_track', input, AbortSignal.abort()), { name: 'AbortError' });
  release();
  await Promise.all([hold, cancelledWhileQueued, alreadyCancelled]);
  assert.deepEqual(calls, ['discover']);

  await service.invoke('music_create_track', input);
  assert.deepEqual(calls, ['discover', 'track_create']);
});

test('cancelled desktop writes and transaction calls preserve the active candidate', async t => {
  const service = makeService();
  const task = process.env.MUSIC_TASK_ID;
  const generation = process.env.MUSIC_SESSION_GENERATION;
  process.env.MUSIC_TASK_ID = 'task';
  process.env.MUSIC_SESSION_GENERATION = 'generation';
  t.after(() => {
    if (task === undefined) delete process.env.MUSIC_TASK_ID;
    else process.env.MUSIC_TASK_ID = task;
    if (generation === undefined) delete process.env.MUSIC_SESSION_GENERATION;
    else process.env.MUSIC_SESSION_GENERATION = generation;
  });
  const { pending, release } = pause();
  const calls: string[] = [];
  service.adapter.supportsTransactionGroups = () => true;
  service.adapter.getSessionId = () => 'session';
  service.adapter.call = async op => {
    calls.push(op);
    if (op === 'discover') await pending;
    if (op === 'txn_begin') return { txn_id: 'candidate', candidate_revision: 0 };
    return { revision: 0 };
  };
  const call = (name: string, input: Record<string, unknown>, signal?: AbortSignal, transaction?: Record<string, unknown>) =>
    service.invoke(name, input, signal, { event: {}, binding: {
      task_id: 'task', session_generation: 'generation', operation_id: input.operation_id,
      project_revision: 0, engine_revision: 0, ...transaction,
    } });
  const view = await call('music_inspect', { operation_id: 'begin' }, undefined, { transaction: 'txn_begin' });
  const hold = call('music_inspect', { operation_id: 'hold', view: 'discover' });
  const controller = new AbortController();
  const write = assert.rejects(call('music_create_track', { operation_id: 'preempt' }, controller.signal),
    { name: 'AbortError' });
  const abort = assert.rejects(call('music_inspect', { operation_id: 'abort' }, controller.signal,
    { ...view, transaction: 'txn_abort' }), { name: 'AbortError' });
  const stale = assert.rejects(call('music_inspect', { operation_id: 'stale' }, controller.signal,
    { ...view, session_generation: 'old' }), { name: 'AbortError' });
  controller.abort();
  release();

  await Promise.all([hold, write, abort, stale]);
  assert.deepEqual(calls, ['session_summary', 'txn_begin', 'discover']);
  const read = await call('music_inspect', { operation_id: 'read', view: 'discover' }, undefined, view);
  assert.equal(read.candidate_revision, 0);
});

test('package exports accept legacy and counter snapshot IDs and reject malformed engine replies', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'music-snapshot-'));
  const previous = process.env.HME_EXPORT_CANCEL_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.HME_EXPORT_CANCEL_DIR;
    else process.env.HME_EXPORT_CANCEL_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  process.env.HME_EXPORT_CANCEL_DIR = root;
  const service = makeService(root);
  const project = service.sandbox.register('session', path.join(root, 'projects', 'song'));
  service.adapter.getSessionId = () => 'session';
  service.adapter.supportsExportCancellation = () => true;
  service.sandbox.metadata = async () => ({
    sample_rate: 48000, channels: 2, frames: 48000, duration_seconds: 1, sha256: 'test', non_silent: false, peak: 0, rms: 0,
  });
  const exportSnapshot = async (snapshot_id: unknown) => {
    service.adapter.call = async op => op === 'snapshot' ? { snapshot_id } : {};
    const export_job_id = randomUUID();
    const directory = `.tmp/export-${export_job_id}`;
    await service.invoke('music_audition_render', {
      action: 'export_wav', export_job_id, artifact: directory + '/mix.wav', project_snapshot: true,
    });
    return path.join(project, directory, 'snapshot');
  };
  for (const id of ['snapshot-42-123', 'snapshot-42-123-0']) {
    await mkdir(path.join(project + '.' + id, 'content'), { recursive: true });
    assert.deepEqual(await readdir(await exportSnapshot(id)), ['content']);
  }
  for (const id of ['snapshot-42', 'snapshot-42-123-4-5', 'snapshot-42-123/../other', ['snapshot-42-123']]) {
    await assert.rejects(exportSnapshot(id), { code: 'invalid_snapshot_id' });
  }
});

test('operation receipts evict the oldest beyond 256 per session and replay recent writes', async () => {
  const service = makeService();
  let session = 'first';
  let revision = 0;
  service.adapter.getSessionId = () => session;
  service.adapter.getRevision = () => revision;
  service.adapter.call = async op => {
    assert.equal(op, 'track_create');
    return { track_id: String(++revision) };
  };
  const first = { operation_id: 'first', name: 'Lead', expected_revision: 0 };
  await service.invoke('music_create_track', first);
  session = 'second';
  const other = { ...first, name: 'Bass', expected_revision: 1 };
  const otherResult = await service.invoke('music_create_track', other);
  session = 'first';
  // Fill the first session to capacity. The same ID in the second session consumes its own slot.
  for (let i = 0; i < 255; i++) {
    await service.invoke('music_create_track', { operation_id: 'fill-' + i });
  }
  assert.equal((await service.invoke('music_create_track', first)).track_id, '1');
  const recent = { operation_id: 'recent', expected_revision: revision };
  const result = await service.invoke('music_create_track', recent);
  assert.deepEqual(await service.invoke('music_create_track', recent), result);
  await assert.rejects(service.invoke('music_create_track', { ...recent, name: 'Different' }), { code: 'operation_id_conflict' });
  await assert.rejects(service.invoke('music_create_track', first), { code: 'stale_expected_revision' });
  session = 'second';
  assert.deepEqual(await service.invoke('music_create_track', other), otherResult);
  assert.equal(revision, 258);
});

async function fillReceiptWindow(service: MusicService) {
  for (let i = 0; i < 256; i++) {
    await service.invoke('music_batch', { steps: [], operation_id: 'batch-' + i });
  }
}

for (const tool of ['music_arrange', 'music_create_track']) {
  test(`${tool} cannot repeat an evicted create without expected_revision before session reset`, async () => {
    const service = makeService();
    let session: string | undefined = 'first';
    let tracks = 0;
    service.adapter.getSessionId = () => session;
    service.adapter.getRevision = () => tracks;
    for (const id of ['first', 'second']) service.sandbox.register(id, path.join(workspace, 'projects', id));
    service.adapter.call = async (op, body) => {
      if (op === 'track_create') return { track_id: 'trk-' + ++tracks };
      if (op === 'close') session = undefined;
      else {
        assert.equal(op, 'open');
        session = path.basename(String(body?.path));
      }
      return { session_id: session };
    };
    const input = {
      ...(tool === 'music_arrange' && { action: 'create_track' }),
      session_id: 'first', operation_id: 'create', name: 'Lead',
    };
    assert.equal((await service.invoke(tool, input)).track_id, 'trk-1');
    await fillReceiptWindow(service);
    await assert.rejects(service.invoke(tool, input), {
      category: 'precondition', code: 'operation_receipt_evicted', retryable: false,
    });
    await assert.rejects(service.invoke(tool, { ...input, name: 'Bass' }), { code: 'operation_id_conflict' });
    assert.equal(tracks, 1);

    // Returning to the same session ID after a normal switch or close starts a fresh lifetime.
    if (tool === 'music_arrange') await service.invoke('music_project', { action: 'open', session_id: 'second' });
    else await service.invoke('music_project', { action: 'close', session_id: 'first' });
    await service.invoke('music_project', { action: 'open', session_id: 'first' });
    assert.equal((await service.invoke(tool, { ...input, name: 'Bass' })).track_id, 'trk-2');
  });
}

test('evicted imports reconcile persisted tracks and never fall back to a new import', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'music-import-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const service = makeService(root);
  const project = path.join(root, 'projects', 'song');
  service.adapter.getSessionId = () => 'session';
  service.adapter.getProjectPath = () => project;
  const track = { track_id: 'trk-1', name: 'Lead', kind: 'midi', notes: [] };
  const calls: string[] = [];
  service.adapter.call = async op => {
    calls.push(op);
    return { project: { tracks: [track] } };
  };
  const selection = { apply_tempo_map: false, insert_beat: 0, track_indexes: [0] };
  const input = { action: 'import_reference_tracks', operation_id: 'import', bundle_id: 'bundle', expected_revision: 0,
    reference_import: { import_id: 'source', ...selection } };
  const receipts = new ReferenceImportReceipts(root, project, 'source');
  await receipts.write({
    signature: referenceImportDigest(JSON.stringify([null, 'bundle', 0, selection])),
    tracks: [{ id: track.track_id, digest: referenceImportTrackDigest(track) }], committedRevision: 1, digestVersion: 2,
  }, false);
  await service.invoke('music_style', input);
  await fillReceiptWindow(service);
  const replay = await service.invoke('music_style', input);
  assert.equal(replay.idempotent_replay, true);
  assert.deepEqual(replay.track_ids, ['trk-1']);
  await receipts.discard();
  await assert.rejects(service.invoke('music_style', input), { code: 'reference_import_receipt_missing' });
  assert.deepEqual(calls, ['project_dump', 'project_dump']);
});

test('opening a different session and closing it can both be replayed', async () => {
  const service = makeService();
  let session: string | undefined = 'first';
  service.adapter.getSessionId = () => session;
  service.sandbox.register('second', path.join(workspace, 'projects', 'second'));
  const calls: string[] = [];
  service.adapter.call = async op => {
    calls.push(op);
    session = op === 'open' ? 'second' : undefined;
    return { session_id: session };
  };
  const open = { action: 'open', session_id: 'second', operation_id: 'switch' };
  const opened = await service.invoke('music_project', open);
  assert.equal(opened.session_id, 'second');
  assert.deepEqual(await service.invoke('music_project', open), opened);

  const close = { action: 'close', session_id: 'second', operation_id: 'close' };
  const closed = await service.invoke('music_project', close);
  assert.deepEqual(await service.invoke('music_project', close), closed);
  assert.deepEqual(calls, ['open', 'close']);
});

test('the uncertain write receipt stays replayable under pressure until recovery', async () => {
  const service = makeService();
  service.adapter.getSessionId = () => 'session';
  service.adapter.getProjectPath = () => path.join(workspace, 'projects', 'session');
  service.adapter.restartForRecovery = async () => false;
  const calls: string[] = [];
  service.adapter.call = async op => {
    calls.push(op);
    if (op === 'track_create') throw new IntegrationError('uncertain', 'WRITE_OUTCOME_UNKNOWN');
    return {};
  };
  const write = { operation_id: 'uncertain' };
  await assert.rejects(service.invoke('music_create_track', write), { code: 'WRITE_OUTCOME_UNKNOWN' });
  // Batches can still return receipts during recovery even when their writes are blocked.
  await fillReceiptWindow(service);
  await assert.rejects(service.invoke('music_create_track', write), { code: 'WRITE_OUTCOME_UNKNOWN' });
  await assert.rejects(service.invoke('music_create_track', { operation_id: 'other' }), { code: 'RECOVERY_REQUIRED' });

  const reopen = { action: 'reopen', operation_id: 'recover' };
  const recovered = await service.invoke('music_project', reopen);
  assert.equal(recovered.recovered, true);
  assert.deepEqual(await service.invoke('music_project', reopen), recovered);
  await assert.rejects(service.invoke('music_create_track', write), { code: 'WRITE_OUTCOME_UNKNOWN' });
  assert.deepEqual(calls, ['track_create', 'reopen', 'session_summary', 'sound_catalog', 'sound_pack_list']);
});
