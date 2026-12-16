import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { IntegrationError } from '../packages/core/contracts.js';
import { gmInstrument } from '../packages/core/midi-import.js';
import { encodeMidiBuffer } from '../packages/core/midi-io.js';
import { MidiStagingStore, MIDI_STAGING_DIRECTORY } from '../packages/core/midi-staging.js';
import { matchImportReceipt, ReferenceImportReceipts, referenceImportTrackDigest as digest,
  referenceImportTimelineDigest as timelineDigest } from '../packages/core/reference-import-receipts.js';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';
import { stageGmSoundfont, useBuiltinGm } from './fixtures/gm-soundfont.js';

const root = path.resolve(import.meta.dirname, '..');
const binary = process.env.HME_BINARY ?? path.resolve(root, '../music_engine/target/release/music-engine');
const sample = path.resolve(import.meta.dirname, 'fixtures/节拍练习.mid');
const note = { pitch: 60, velocity: 80, start: 4, length: 1 };
const cc = [127, 0].map(value => ({ channel: 0, beat: 4, controller: 64, value }));
const midi = encodeMidiBuffer({ bpm: 93, numerator: 7, denominator: 8, tracks: [
  { channel: 0, program: 0, notes: [note], cc, pitch_bend: [{ beat: 4, channel: 0, value: 100 }] },
  { channel: 9, program: 0, notes: [{ ...note, pitch: 36, channel: 9 }] },
] });

async function workspace() {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'midi-import-')));
}

async function fixture(t: test.TestContext) {
  useBuiltinGm(t);
  const dir = await workspace();
  const service = new MusicService({ workspace: dir, binary, backend: 'dummy', engineKind: 'lite' });
  t.after(async () => { await service.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'test' });
  const store = service.sandbox.midiStaging();
  const stage = async (data = midi) => {
    const file = path.join(dir, 'example.mid');
    await fs.writeFile(file, data);
    return store.stageFile(file);
  };
  const arrange = (args: object) => service.invoke('music_arrange', args);
  return { service, store, stage, arrange, dir };
}

function commit(preview: any) {
  const { staged_ref, source_sha256, preview_id, expected_revision, track_indexes, timeline_policy, trim_leading_silence } = preview;
  return { action: 'import_midi', staged_ref, source_sha256, preview_id, expected_revision, track_indexes,
    timeline_policy, trim_leading_silence, import_id: randomUUID(), operation_id: randomUUID() };
}

test('GM uses exact available SF2 bank/program and limits drum fallback to standard kit', () => {
  const preset = (bank: number, program: number) => ({ bank, program, label: String(program), preset_id: `sf2.b${bank}.p${program}` });
  const resource = { sound_id: 'good', format: 'sf2', availability: 'available',
    presets: [preset(0, 127), preset(1, 0), preset(128, 0), preset(0, 0), preset(128, 8), preset(0, 40)] };
  const resources = [{ ...resource, sound_id: 'bad', availability: 'missing' }, { ...resource, format: 'sfz' }, resource];
  assert.equal(gmInstrument(resources, 0, 0)?.preset_id, 'sf2.b0.p0');
  assert.equal(gmInstrument(resources, 0, null)?.sound_id, 'good');
  assert.equal(gmInstrument(resources, 8, 40)?.preset_id, 'sf2.b0.p40');
  assert.equal(gmInstrument(resources, 9, 8)?.preset_id, 'sf2.b128.p8');
  assert.equal(gmInstrument(resources, 9, 40)?.preset_id, 'sf2.b128.p0');
  assert.equal(gmInstrument(resources, 0, 8), null);
  assert.equal(gmInstrument([{ ...resource, presets: [preset(0, 0)] }], 9, 0), null);
});

test('v2 receipt detects simultaneous CC order, sound, mix and meter changes and reads unversioned and v1 plans', async t => {
  const track = { track_id: 'one', name: 'Piano', kind: 'midi', cc,
    sound_binding: { sound_id: 'gm', preset_id: 'piano', midi_channel: 0 } };
  const timeline = { bpm: 120, numerator: 4, denominator: 4 };
  const changed = { ...timeline, meter_map: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 4, numerator: 7, denominator: 8 }] };
  for (const patch of [{ cc: [...cc].reverse() }, { sound_binding: { ...track.sound_binding, preset_id: 'other' } },
    { mix: { gain_db: -2 } }, { mix: { pan: 1 } }, { mix: { solo: true } }, { mix: { mute: true } }]) {
    assert.notEqual(digest(track), digest({ ...track, ...patch }));
    assert.equal(digest(track, false, 1), digest({ ...track, ...patch }, false, 1));
  }
  assert.notEqual(timelineDigest(timeline), timelineDigest(changed));
  const dir = await workspace();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const receipts = new ReferenceImportReceipts(dir, 'project', 'selective-a');
  for (const digestVersion of [undefined, 1] as const) {
    await receipts.write({ signature: 'a'.repeat(64), digestVersion, committedRevision: 5,
      tracks: [{ id: 'one', digest: digest(track, false, 1) }], timeline: timelineDigest(timeline, 1) }, !!digestVersion);
    const old = (await receipts.read())!;
    assert.equal(matchImportReceipt(old, { tracks: [track], timeline: changed }).status, 'succeeded');
    assert.notEqual(matchImportReceipt(old, { tracks: [], timeline }).status, 'succeeded');
  }
});

test('preview binds staged SHA, selection, trim, revision and timeline, and rejects nested batches before writing', async t => {
  const { service, stage, arrange, store, dir } = await fixture(t);
  const source = await stage();
  const request = { ...source, action: 'preview_midi', track_indexes: [0], timeline_policy: 'apply', trim_leading_silence: true };
  const revision = service.adapter.getRevision();
  const rawRevision = (await service.adapter.call('session_summary')).revision;
  assert.notEqual(rawRevision, revision);
  const preview = await arrange(request);
  assert.equal(preview.logical_tracks.length, 2);
  assert.equal(preview.logical_tracks[1].instrument.bank, 128);
  assert.equal(preview.leading_silence.beat, 4);
  const args = commit(preview);
  for (const action of ['preview_midi', 'import_midi']) {
    for (const ref of ['/tmp/file.mid', 'C:\\outside.mid', '../file.mid', 'transcriptions/file.mid'])
      await assert.rejects(arrange({ ...args, action, staged_ref: ref }), /invalid_tool_arguments/);
    await assert.rejects(service.invoke('music_batch', { steps: [{ op: 'music_arrange', action: 'create_track', name: 'never' },
      { tool: 'music_batch', args: { steps: [{ tool_name: 'music_arrange', input: { action } }] } }] }), /not_supported_in_batch/);
  }
  await assert.rejects(arrange({ ...request, path: '/tmp/file.mid' }), /invalid_midi_import_arguments/);
  await assert.rejects(arrange({ ...args, import_id: 'selective-a' }), /invalid_tool_arguments/);
  await assert.rejects(arrange({ ...args, source_sha256: '0'.repeat(64) }), /sha256_mismatch/);
  await assert.rejects(arrange({ ...args, expected_revision: revision + 1 }), /stale_expected_revision/);
  const capability = t.mock.method(service.adapter, 'supportsUndoableProjectMerge', () => false);
  await assert.rejects(arrange(args), /undoable_project_merge_unavailable/);
  capability.mock.restore();
  for (const patch of [{ track_indexes: [1] }, { trim_leading_silence: false }, { timeline_policy: 'keep' }, await stage()])
    await assert.rejects(arrange({ ...args, ...patch }), /midi_preview_mismatch/);
  assert.equal(service.adapter.getRevision(), revision);
  const file = path.join(dir, MIDI_STAGING_DIRECTORY, source.staged_ref + '.mid');
  await fs.appendFile(file, 'x');
  await assert.rejects(arrange(args), /sha256_mismatch/);
  await fs.writeFile(file, midi);
  const call = service.adapter.call.bind(service.adapter);
  let writes = 0;
  const stub = t.mock.method(service.adapter, 'call', async (...params: Parameters<typeof call>) => {
    const result = await call(...params);
    if (params[0] === 'project_apply') {
      writes++;
      assert.equal(params[1].record_undo, true);
      assert.equal(params[1].expected_engine_revision, rawRevision);
      throw new IntegrationError('uncertain', 'lost_reply');
    }
    return result;
  });
  const imported = await arrange(args);
  assert.equal(imported.status, 'succeeded');
  assert.equal(imported.tracks.length, 1);
  assert.equal(imported.timeline.numerator, 7);
  const actual = (await call('project_dump')).project.tracks[0];
  assert.equal(actual.notes[0].start, 0);
  assert.deepEqual(actual.cc.map((c: any) => c.value), [127, 0]);
  assert.equal(actual.pitch_bend[0].beat, 0);
  assert.equal((await arrange(args)).idempotent_replay, true);
  assert.equal(writes, 1);
  stub.mock.restore();
  await assert.rejects(store.read(source), /not_found/);
  const more = await stage();
  await assert.rejects(arrange({ ...request, ...more }), /requires_keep/);
  await assert.rejects(arrange({ ...request, ...more, timeline_policy: 'replace' }), /invalid_tool_arguments/);
  const keep = await arrange({ ...request, ...more, track_indexes: [1], timeline_policy: 'keep' });
  const second = await arrange(commit(keep));
  assert.equal(second.tracks.length, 2);
  assert.deepEqual(second.timeline, imported.timeline);
  assert.equal(second.tracks[1].sound_binding.midi_channel, 9);
});

test('both time maps accept 128 points and independently reject 129 before project_apply', async t => {
  const { service, stage, arrange } = await fixture(t);
  const maps = (tempo: number, meter: number) => {
    const events = [];
    for (let i = 0; i < Math.max(tempo, meter); i++) {
      if (i < tempo) events.push(i ? 1 : 0, 255, 81, 3, 7, 161, 32 + i);
      if (i < meter) events.push(i >= tempo ? 1 : 0, 255, 88, 4, 3 + i % 2, 2, 24, 8);
    }
    events.push(0, 255, 47, 0);
    const header = Buffer.from(midi.subarray(0, 22));
    header.writeUInt32BE(events.length, 18);
    return Buffer.concat([header, Buffer.from(events), midi.subarray(22 + midi.readUInt32BE(18))]);
  };
  const preview = async (tempo: number, meter: number) => arrange({ ...await stage(maps(tempo, meter)),
    action: 'preview_midi', timeline_policy: 'apply' });
  const before = service.adapter.getRevision();
  await assert.rejects(preview(129, 128), /tempo_map_exceeds_128/);
  await assert.rejects(preview(128, 129), /meter_map_exceeds_128/);
  assert.equal(service.adapter.getRevision(), before);
  const receipt = await arrange(commit(await preview(128, 128)));
  assert.equal(receipt.status, 'succeeded');
  assert.equal(receipt.timeline.tempo_map.length, 128);
  assert.equal(receipt.timeline.meter_map.length, 128);
});

test('V2 stdio on real Lite: 节拍练习.mid, exact FluidR3 binding, undo, replay, redo and fresh import', async t => {
  const dir = await workspace();
  const store = new MidiStagingStore(dir, binary);
  const client = new Client({ name: 'midi-import', version: '1' });
  t.after(async () => { await client.close(); await fs.rm(dir, { recursive: true, force: true }); });
  await client.connect(new StdioClientTransport({
    command: process.execPath, cwd: root, args: ['--import', 'tsx', 'packages/mcp-server/index.ts'],
    env: { ...process.env, WORKSPACE: dir, MUSIC_MCP_TOOL_PROFILE: 'v2', HME_ENGINE_KIND: 'lite',
      HME_AUDIO_BACKEND: 'dummy', HME_BINARY: binary },
  }));
  const call = async (name: string, args: object) => {
    const reply = await client.callTool({ name, arguments: { ...args } });
    assert.ok(!reply.isError, JSON.stringify(reply.content));
    return reply.structuredContent as Record<string, any>;
  };
  const arrange = (args: object) => call('music_arrange', args);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 10);
  assert.deepEqual(tools.map(tool => tool.name), V2_TOOL_NAMES);
  const spec = tools.find(tool => tool.name === 'music_arrange')!.inputSchema.properties as Record<string, any>;
  for (const action of ['preview_midi', 'import_midi']) assert.ok(spec.action.enum.includes(action));
  await call('music_project', { action: 'create', name: '节拍练习' });
  await call('music_sound', { action: 'register', sound_id: 'sf2.test_gm', name: 'FluidR3', format: 'sf2', path: await stageGmSoundfont(dir) });
  const preview = async () => arrange({ action: 'preview_midi', ...await store.stageFile(sample), timeline_policy: 'apply' });
  const p = await preview();
  assert.equal(p.bars, 146);
  assert.equal(p.leading_silence.tick, 7931);
  assert.equal(p.grid_alignment.within_tolerance_count, 88);
  assert.equal(p.logical_tracks[0].instrument.label, 'Yamaha Grand Piano');
  assert.equal(p.logical_tracks[0].instrument.preset_id, 'sf2.b0.p0');
  const args = commit(p);
  const unsafe = await client.callTool({ name: 'music_arrange', arguments: { ...args, path: sample } });
  assert.ok(unsafe.isError);
  assert.match(JSON.stringify(unsafe.content), /invalid_midi_import_arguments/);
  const imported = await arrange(args);
  assert.equal(imported.status, 'succeeded');
  assert.equal(imported.cleanup_pending, false);
  assert.deepEqual(await fs.readdir(path.join(dir, MIDI_STAGING_DIRECTORY)), []);
  const summary = () => call('music_inspect', { view: 'summary', include_notes: true });
  const after = await summary();
  assert.equal(after.tracks[0].notes.length, 1086);
  assert.equal(after.tracks[0].cc.length, 183);
  assert.equal(after.tracks[0].sound_binding.preset_id, 'sf2.b0.p0');
  assert.equal(after.tracks[0].notes[0].start, 7931 / 960);
  assert.equal((await arrange(args)).idempotent_replay, true);
  const history = async (edit_action: string) => {
    await arrange({ action: 'desktop_edit', session_id: p.session_id, edit_action, track_id: imported.track_ids[0],
      edit_steps: [], expected_revision: (await summary()).revision, operation_id: randomUUID() });
    return summary();
  };
  const undone = await history('undo');
  assert.deepEqual(undone.tracks, []);
  assert.equal((await arrange(args)).status, 'failed');
  assert.equal((await arrange({ ...args, operation_id: randomUUID() })).status, 'failed');
  assert.equal((await summary()).revision, undone.revision);
  const restored = await history('redo');
  assert.deepEqual(restored.tracks, after.tracks);
  assert.deepEqual(restored.timeline, after.timeline);
  await history('undo');
  const again = commit(await preview());
  const refused = await client.callTool({ name: 'music_arrange', arguments: { ...again, import_id: args.import_id } });
  assert.ok(refused.isError);
  assert.match(JSON.stringify(refused.content), /import_id_already_used/);
  const fresh = await arrange(again);
  assert.equal(fresh.status, 'succeeded');
  assert.notEqual(fresh.track_ids[0], imported.track_ids[0]);
  assert.equal((await summary()).tracks.length, 1);
  assert.equal((await arrange(args)).status, 'failed');
});

test('pending receipt survives a lost write/readback and cleans the staged file only after reopen and reconciliation', async t => {
  const { service, stage, arrange, store } = await fixture(t);
  const source = await stage();
  const args = commit(await arrange({ ...source, action: 'preview_midi', track_indexes: [0] }));
  const call = service.adapter.call.bind(service.adapter);
  const stub = t.mock.method(service.adapter, 'call', async (...params: Parameters<typeof call>) => {
    if (params[0] === 'project_dump') throw new IntegrationError('uncertain', 'lost_session');
    const result = await call(...params);
    if (params[0] === 'project_apply') throw new IntegrationError('uncertain', 'lost_reply');
    return result;
  });
  const pending = await arrange(args);
  assert.equal(pending.status, 'uncertain');
  assert.deepEqual(await store.read(source), midi);
  stub.mock.restore();
  await assert.rejects(arrange({ action: 'create_track', name: 'blocked' }), /RECOVERY_REQUIRED/);
  await service.invoke('music_project', { action: 'reopen' });
  await assert.rejects(arrange({ ...args, track_indexes: [1], operation_id: randomUUID() }), /import_id_already_used/);
  const replay = await arrange(args);
  assert.equal(replay.status, 'succeeded');
  assert.equal(replay.source_revision, args.expected_revision);
  assert.equal(replay.tracks.length, 1);
  assert.equal(replay.idempotent_replay, true);
  await assert.rejects(store.read(source), /not_found/);
});

test('control-only logical tracks participate in one undoable merge, never replayed after undo', async t => {
  const { stage, arrange, service } = await fixture(t);
  const data = encodeMidiBuffer({ bpm: 120, tracks: [{ notes: [note], program: 0 },
    { notes: [], cc, program: 0 }, { notes: [], pitch_bend: [{ beat: 2, value: 42 }], program: 0 }] });
  const preview = await arrange({ action: 'preview_midi', ...await stage(data) });
  assert.deepEqual(preview.track_indexes, [0, 1, 2]);
  const args = commit(preview);
  const inserted = await arrange(args);
  assert.equal(inserted.status, 'succeeded');
  const dump = async () => (await service.adapter.call('project_dump')).project;
  const after = await dump();
  assert.deepEqual(after.tracks[1].cc, cc);
  assert.equal(after.tracks[2].pitch_bend[0].value, 42);
  const history = (edit_action: string) => arrange({ action: 'desktop_edit', edit_action, session_id: preview.session_id,
    track_id: inserted.track_ids[0], expected_revision: service.adapter.getRevision(), edit_steps: [], operation_id: randomUUID() });
  await history('undo');
  assert.equal((await arrange(args)).status, 'failed');
  assert.deepEqual((await dump()).tracks, []);
  await history('redo');
  assert.deepEqual(await dump(), after);
});

test('a frozen Desktop can only reconcile MIDI receipts and cannot dispatch a missing import', async t => {
  const { service, stage, arrange, store } = await fixture(t);
  const source = await stage();
  const args = commit(await arrange({ ...source, action: 'preview_midi', track_indexes: [0] }));
  const before = await service.adapter.call('session_summary');
  const original: NodeJS.ProcessEnv = { MUSIC_TASK_ID: process.env.MUSIC_TASK_ID, MUSIC_SESSION_GENERATION: process.env.MUSIC_SESSION_GENERATION };
  try {
    process.env.MUSIC_TASK_ID = 'task';
    process.env.MUSIC_SESSION_GENERATION = 'generation';
    await assert.rejects(service.invoke('music_arrange', args, undefined, {
      binding: {
        task_id: 'task', session_generation: 'generation', operation_id: args.operation_id,
        engine_revision: before.revision, project_revision: service.adapter.getRevision(), midi_receipt_only: true,
      },
      event: {},
    }), /midi_import_receipt_missing/);
  } finally {
    for (const key of ['MUSIC_TASK_ID', 'MUSIC_SESSION_GENERATION']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
  assert.deepEqual(await service.adapter.call('session_summary'), before);
  assert.deepEqual(await store.read(source), midi);
});
