import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { VocalQueryRequest } from '../packages/core/engine-adapter.js';
import { ALL_TOOL_NAMES, MusicService, parseToolInput, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release',
  process.platform === 'win32' ? 'music-engine.exe' : 'music-engine');
const sampleRate = 48_000;
const frames = sampleRate;
const sourceDigest = 'a'.repeat(64);
const target = { track_id: 'vocal-track', region_id: 'vocal-region' };
const patch = { op: 'set', note_overrides: [{ start_frame: 2_400, end_frame: 14_400, pitch_shift_cents: 100 }] };
const revise = {
  action: 'vocal_patch', ...target, operation_id: 'retune', expected_revision: 3,
  expected_source_sha256: sourceDigest, patch,
};

test('vocal calls preserve the ten MCP v2 tools and twenty-seven compat tools', () => {
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.equal(ALL_TOOL_NAMES.length, 27);
  assert.deepEqual(V2_TOOL_NAMES, [
    'music_project', 'music_inspect', 'music_sound', 'music_style', 'music_arrange', 'music_revise',
    'music_mix', 'music_audition_render', 'music_analyze', 'music_batch',
  ]);
  assert.ok(V2_TOOL_NAMES.every(name => ALL_TOOL_NAMES.includes(name)));
});

test('vocal_patch validates native frame ranges before MIDI ranges', () => {
  assert.deepEqual(parseToolInput('music_revise', revise), revise);
  for (const range of [{ start_beat: 0, end_beat: 1 }, { start_bar: 0, end_bar: 1 }]) {
    assert.throws(() => parseToolInput('music_revise', { ...revise, ...range }), {
      category: 'invalid_input', code: 'mixed_time_units', hint: 'use_only_sample_coordinates',
    });
  }
  assert.throws(() => parseToolInput('music_revise', {
    ...revise, patch: { op: 'set', note_overrides: [{ start_frame: 12, end_frame: 12, pitch_shift_cents: 100 }] },
  }), { code: 'invalid_tool_arguments' });
});

test('vocal_notes forwards a bounded read and exposes only sanitized note-page fields', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'mi-vocal-page-'));
  const service = new MusicService({ binary, workspace, engineKind: 'lite' });
  t.after(async () => {
    try { await service.close(); }
    finally { await rm(workspace, { recursive: true, force: true }); }
  });
  const hostPath = path.join(workspace, 'raw-recording.wav');
  const notes = Array.from({ length: 65 }, (_, i) => ({
    start_frame: i * 500, end_frame: i * 500 + 400, center_midi: 57, center_hz: 220,
    drift_cents: 0, vibrato_depth_cents: 0, vibrato_rate_hz: 0, voiced_ratio: 1, rms_db: -18,
    source_path: hostPath,
  }));
  let forceOversizedPage = false;
  const query = t.mock.method(service.adapter, 'vocalQuery', async (input: VocalQueryRequest) => {
    const available = notes.filter(note => note.start_frame >= (input.start_frame ?? 0));
    const max = forceOversizedPage ? notes.length : input.max_notes ?? notes.length;
    return {
      source_sha256: sourceDigest, sample_rate: sampleRate, total_frames: frames,
      start_frame: input.start_frame ?? 0, end_frame: input.end_frame ?? frames,
      notes: available.slice(0, max), pitch_frames: [], path: hostPath,
      has_more_notes: available.length > max, next_note_start_frame: available[max]?.start_frame ?? null,
      hop_samples: 240, algorithm_version: 1, vocal_edit: null,
    };
  });
  const engineCall = t.mock.method(service.adapter, 'call', async (op: string) => assert.fail('Unexpected engine operation: ' + op));
  const input = { mode: 'vocal_notes', ...target, expected_revision: 0, end_frame: frames };
  await assert.rejects(service.invoke('music_analyze', { ...input, max_notes: 65 }), { code: 'invalid_tool_arguments' });
  assert.equal(query.mock.callCount(), 0);

  const first = await service.invoke('music_analyze', input);
  assert.equal(first.notes.length, 64);
  assert.equal(first.has_more, true);
  assert.equal(first.next_start_frame, notes[64].start_frame);
  assert.equal(first.source_sha256, sourceDigest);
  assert.equal(first.revision, 0);
  const next = await service.invoke('music_analyze', { ...input, start_frame: first.next_start_frame, max_notes: 64 });
  assert.equal(next.notes.length, 1);
  assert.equal(next.notes[0].start_frame, notes[64].start_frame);
  assert.equal(next.has_more, false);
  assert.equal(next.next_start_frame, null);
  for (const page of [first, next]) {
    assert.equal(page.end_frame, frames);
    assert.equal(page.revision, 0);
    assert.ok(!JSON.stringify(page).includes(hostPath));
    assert.ok(!Object.hasOwn(page, 'path'));
    assert.ok(!Object.hasOwn(page, 'pitch_frames'));
    assert.ok(page.notes.every((note: object) => !Object.hasOwn(note, 'source_path')));
  }
  assert.deepEqual(query.mock.calls.map(call => call.arguments.slice(0, 2)), [
    [{ ...target, start_frame: 0, end_frame: frames, max_notes: 64, include_pitch_frames: false, max_pitch_frames: 0 }, 0],
    [{ ...target, start_frame: first.next_start_frame, end_frame: frames, max_notes: 64, include_pitch_frames: false, max_pitch_frames: 0 }, 0],
  ]);
  forceOversizedPage = true;
  await assert.rejects(service.invoke('music_analyze', input), { code: 'invalid_vocal_page' });
  assert.equal(engineCall.mock.callCount(), 0);
  assert.equal(service.adapter.getRevision(), 0);
});

function vocalWav(): Buffer {
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let frame = 0; frame < frames; frame++) {
    const phase = 2 * Math.PI * 220 * frame / sampleRate;
    const envelope = Math.min(1, frame / 960, (frames - frame) / 960);
    wav.writeInt16LE(Math.round(envelope * (9_000 * Math.sin(phase) + 2_400 * Math.sin(2 * phase))), 44 + frame * 2);
  }
  return wav;
}

test('preview and export cannot overwrite workspace or project media', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'mi-media-'));
  const service = new MusicService({ binary, workspace, engineKind: 'lite' });
  t.after(async () => {
    try { await service.close(); }
    finally { await rm(workspace, { recursive: true, force: true }); }
  });
  await service.start();
  const original = vocalWav();
  const artifact = 'media/00000000-0000-4000-8000-000000000001.wav';
  const rejected = { code: 'invalid_protected_output' };
  await mkdir(path.join(workspace, 'media'));
  await writeFile(path.join(workspace, artifact), original);
  await assert.rejects(service.invoke('music_sound', {
    action: 'preview', sound_id: 'piano', artifact,
  }), rejected);
  assert.deepEqual(await readFile(path.join(workspace, artifact)), original);

  await service.invoke('music_project', { action: 'create', name: 'Test song', schema_version: '2.0', operation_id: 'create' });
  const project = service.sandbox.sessionPath(service.adapter.getSessionId()!);
  await mkdir(path.join(project, 'media'), { recursive: true });
  await writeFile(path.join(project, artifact), original);
  await assert.rejects(service.invoke('music_sound', { action: 'preview', sound_id: 'piano', artifact }), rejected);
  await assert.rejects(service.invoke('music_audition_render', { action: 'export_wav', artifact }), rejected);
  await assert.rejects(service.invoke('music_audition_render', {
    action: 'render_bundle', directory: 'exports/Media/bundle', deliverables: ['master'],
  }), rejected);
  assert.deepEqual(await readFile(path.join(project, artifact)), original);
});

test('Lite stages and replays a vocal candidate, inspects its lock inputs, and renders the same A/B window', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'mi-vocal-contract-'));
  const env = {
    MUSIC_TASK_ID: 'vocal-contract-task',
    MUSIC_SESSION_GENERATION: 'vocal-contract-generation',
    HME_TXN_PREVIEW_DIR: path.join(workspace, 'previews'),
    HME_EXPORT_CANCEL_DIR: path.join(workspace, 'cancel'),
  };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  const service = new MusicService({ binary, workspace, engineKind: 'lite' });
  t.after(async () => {
    try { await service.close(); }
    finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(workspace, { recursive: true, force: true });
    }
  });
  Object.assign(process.env, env);
  await mkdir(env.HME_TXN_PREVIEW_DIR);
  await mkdir(path.join(workspace, 'media'));
  const media_ref = 'media/00000000-0000-4000-8000-000000000001.wav';
  await writeFile(path.join(workspace, media_ref), vocalWav());
  await service.start();

  function invoke(tool: string, input: Record<string, unknown>, candidate: Record<string, unknown> = {}) {
    return service.invoke(tool, input, undefined, { event: {}, binding: {
      task_id: env.MUSIC_TASK_ID, session_generation: env.MUSIC_SESSION_GENERATION,
      project_revision: service.adapter.getRevision(), engine_revision: service.adapter.desktopHead().engine_revision ?? 0,
      operation_id: input.operation_id, ...candidate,
    } });
  }
  await invoke('music_project', { action: 'create', schema_version: '2.0', name: 'Vocal Contract', operation_id: 'create' });
  const tempo_map = [{ beat: 0, bpm: 120 }, { beat: 4, bpm: 90 }];
  const meter_map = [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 4, numerator: 3, denominator: 4 }];
  await invoke('music_project', {
    action: 'set_timeline', operation_id: 'timeline', bpm: 120, numerator: 4, denominator: 4, tempo_map, meter_map,
  });
  const backing = await invoke('music_arrange', {
    action: 'create_track', kind: 'midi', name: 'Backing', operation_id: 'backing',
  });
  const { track_id, region_id, revision } = await invoke('music_arrange', {
    action: 'import_audio', name: 'Lead vocal', media_ref, operation_id: 'import', expected_revision: service.adapter.getRevision(),
  });
  const ids = { track_id, region_id };
  const inspect = (operation_id: string, candidate?: Record<string, unknown>) =>
    invoke('music_inspect', { view: 'vocal_edits', ...ids, expected_revision: revision, operation_id }, candidate);
  const live = await inspect('inspect-live');
  const page = await invoke('music_analyze', {
    mode: 'vocal_notes', ...ids, expected_revision: revision, operation_id: 'read-notes',
  });
  assert.ok(page.notes.length > 0 && page.notes.length <= 64);
  assert.equal(page.revision, revision);
  assert.match(page.source_sha256, /^[a-f0-9]{64}$/);

  const write = { ...revise, ...ids, expected_revision: revision, expected_source_sha256: page.source_sha256 };
  await assert.rejects(invoke('music_revise', write), { code: 'candidate_operation_forbidden' });
  const mixed = await invoke('music_inspect', { operation_id: 'begin-mix' }, { transaction: 'txn_begin', mix_only: true });
  await assert.rejects(invoke('music_revise', { ...write, operation_id: 'mix-retune' }, {
    txn_id: mixed.txn_id, candidate_revision: mixed.candidate_revision,
  }), { code: /^(mix_tool_forbidden|candidate_operation_forbidden)$/ });

  const { txn_id, candidate_revision } = await invoke('music_inspect', { operation_id: 'begin-vocal' }, { transaction: 'txn_begin' });
  const desktopEdit = t.mock.method(service.adapter, 'desktopEdit');
  const base = { txn_id, candidate_revision };
  const { engine_revision } = service.adapter.desktopHead();
  assert.ok(engine_revision !== undefined && engine_revision > 0);
  const backingEvents = await invoke('music_inspect', {
    view: 'midi_events', track_id: backing.track_id, expected_revision: revision, operation_id: 'backing-events',
  });
  assert.equal(backingEvents.track_id, backing.track_id);
  assert.equal(service.adapter.desktopHead().engine_revision, engine_revision);
  assert.equal(service.adapter.getRevision(), revision);
  await assert.rejects(invoke('music_revise', { ...write, operation_id: 'mixed-units', start_beat: 0, end_beat: 1 }, base),
    { code: 'mixed_time_units' });
  const wrongDigest = page.source_sha256 === sourceDigest ? 'b'.repeat(64) : sourceDigest;
  await assert.rejects(invoke('music_revise', { ...write, operation_id: 'stale', expected_source_sha256: wrongDigest }, base),
    { code: 'stale_vocal_analysis' });
  const afterStale = await inspect('inspect-after-stale', base);
  assert.equal(afterStale.candidate_revision, candidate_revision);
  assert.deepEqual(afterStale.regions, live.regions);
  assert.equal(desktopEdit.mock.callCount(), 0);

  const staged = await invoke('music_revise', write, base);
  assert.equal(staged.staged, true);
  assert.equal(staged.revision, revision);
  assert.equal(staged.engine_revision, engine_revision);
  assert.equal(staged.candidate_revision, candidate_revision + 1);
  const [{ start_frame, end_frame }] = patch.note_overrides;
  assert.deepEqual(staged.vocal_receipt, {
    ...ids, source_sha256: page.source_sha256, patch_op: 'set',
    changed_note_ranges: [{ start_frame, end_frame }], warp_anchor_count: 0,
    global_settings: { scale_root: null, scale_mode: null, strength: 0.8, stability: 0, vibrato_preserve: 1 },
    candidate_revision: staged.candidate_revision,
  });
  const replay = await invoke('music_revise', write, base);
  assert.deepEqual(replay.vocal_receipt, staged.vocal_receipt);
  assert.equal(replay.candidate_revision, staged.candidate_revision);
  assert.equal(desktopEdit.mock.callCount(), 1);

  const current = { txn_id, candidate_revision: staged.candidate_revision };
  const edited = await inspect('inspect-staged', current);
  assert.equal(edited.candidate_revision, current.candidate_revision);
  assert.equal(edited.revision, revision);
  assert.equal(edited.timeline.sample_rate, sampleRate);
  assert.equal(edited.timeline.bpm, 120);
  assert.equal(edited.timeline.numerator, 4);
  assert.equal(edited.timeline.denominator, 4);
  assert.deepEqual(edited.timeline.tempo_map.map(({ beat, bpm }: typeof tempo_map[number]) => ({ beat, bpm })), tempo_map);
  assert.deepEqual(edited.timeline.meter_map, meter_map);
  assert.deepEqual(live.regions, [{
    ...ids, source_sha256: page.source_sha256, source_frames: frames, source_sample_rate: sampleRate,
    position_samples: 0, offset_samples: 0, length_samples: frames, has_split_context: false, vocal_edit: null,
  }]);
  assert.deepEqual(edited.regions, [{ ...live.regions[0], vocal_edit: staged.vocal_edit }]);
  assert.equal(edited.regions[0].vocal_edit.note_overrides.length, 1);
  assert.equal(edited.regions[0].vocal_edit.note_overrides[0].pitch_shift_cents, 100);

  const window = { start_samples: start_frame, end_samples: end_frame, track_ids: [track_id] };
  const previews = [];
  for (const bypass_vocal_edit of [false, true]) {
    const preview = await invoke('music_audition_render', {
      action: 'preview_vocal', operation_id: bypass_vocal_edit ? 'preview-dry' : 'preview-edited',
      expected_revision: revision, ...window, bypass_vocal_edit,
    }, current);
    assert.equal(preview.state, 'ACTIVE');
    assert.equal(preview.preview_kind, 'vocal');
    assert.equal(preview.candidate_revision, current.candidate_revision);
    assert.equal(preview.sample_rate, sampleRate);
    assert.equal(preview.bypass_vocal_edit, bypass_vocal_edit);
    assert.equal(preview.start_samples, window.start_samples);
    assert.equal(preview.end_samples, window.end_samples);
    assert.deepEqual(preview.track_ids, window.track_ids);
    assert.equal(preview.content_samples, end_frame - start_frame);
    assert.equal(preview.tail_samples, 0);
    assert.match(preview.audio_digest, /^[a-f0-9]{64}$/);
    assert.ok(!Object.hasOwn(preview, 'artifact'));
    previews.push(preview);
  }
  assert.notEqual(previews[0].audio_digest, previews[1].audio_digest);
  for (const result of [page, live, edited, ...previews]) {
    const wire = JSON.stringify(result);
    assert.ok(!wire.includes(JSON.stringify(workspace).slice(1, -1)));
    assert.ok(!wire.includes(path.basename(media_ref)));
  }
  const finalLive = await inspect('inspect-live-after');
  assert.deepEqual(finalLive.regions, live.regions);
  assert.equal(finalLive.revision, revision);
  await invoke('music_inspect', { operation_id: 'abort-vocal' }, { ...current, transaction: 'txn_abort' });

  const next = await invoke('music_inspect', { operation_id: 'begin-combined' }, { transaction: 'txn_begin' });
  const combined = await invoke('music_revise', {
    ...write, operation_id: 'combined', patch: { op: 'set', strength: 0.5,
      note_overrides: [{ start_frame: 2_000, end_frame: 6_000, pitch_shift_cents: 40 }] },
  }, { txn_id: next.txn_id, candidate_revision: next.candidate_revision });
  assert.deepEqual(combined.vocal_receipt.changed_note_ranges, [{ start_frame: 0, end_frame: page.total_frames }]);
  await invoke('music_inspect', { operation_id: 'abort-combined' }, {
    txn_id: next.txn_id, candidate_revision: combined.candidate_revision, transaction: 'txn_abort',
  });
});
