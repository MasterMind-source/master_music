import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { encodeMidiBuffer, parseMidiBuffer } from '../packages/core/midi-io.js';
import { protectionDiff } from '../packages/core/protection.js';
import { MusicService } from '../packages/mcp-server/tools.js';

const bend = (beat: number, value: number, channel = 0) => ({ beat, value, channel });

test('SMF 14-bit pitch bend round-trips including bend-only channels and same-tick order', () => {
  const events = [bend(0, -8192, 3), bend(0, 8191, 3), bend(1 / 480, 0, 3), bend(2, 1234, 12)];
  const midi = encodeMidiBuffer({ bpm: 120, tracks: [{ notes: [], pitch_bend: events }] });
  assert.ok(midi.includes(Buffer.from([0xe3, 0, 0])));
  assert.ok(midi.includes(Buffer.from([0xe3, 127, 127])));
  assert.ok(midi.includes(Buffer.from([0xe3, 0, 64])));
  const header = Buffer.from(midi.subarray(0, 14));
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(1, 10);
  const performance = midi.subarray(22 + midi.readUInt32BE(18));
  for (const [buffer, physicalTrack] of [[midi, 1], [Buffer.concat([header, performance]), 0]] as const) {
    const parsed = parseMidiBuffer(buffer);
    assert.deepEqual(parsed.tracks.map(track => [track.physical_track, track.channel]), [[physicalTrack, 3], [physicalTrack, 12]]);
    assert.deepEqual(parsed.tracks.flatMap(track => track.pitch_bend ?? []).map(({ beat, value, channel }) => ({ beat, value, channel })), events);
    assert.deepEqual(parsed.tracks[0]?.pitch_bend?.map(({ tick, order }) => [tick, order]), [[0, 0], [0, 1], [1, 2]]);
  }
});

test('expression protection verifies immutable pitch bends at full beat precision', () => {
  const expression = (before: object, after: object, preserveTargetPitchBend: boolean) => protectionDiff({
    before, after, targetTrackId: 'lead', startBeat: 1, endBeat: 2, preserveTargetPitchBend,
  }).find(diff => diff.kind === 'expression')!.passed;
  const base = { tracks: [
    { track_id: 'lead', kind: 'midi', pitch_bend: [bend(0, 12), bend(1, 50)] },
    { track_id: 'bass', kind: 'midi', pitch_bend: [bend(1, -34, 5)] },
  ] };
  const changed = structuredClone(base);
  changed.tracks[0]!.pitch_bend[1]!.value = 123;
  assert.equal(expression(base, changed, false), true);
  assert.equal(expression(base, changed, true), false);
  changed.tracks[0]!.pitch_bend[0]!.beat += 1e-5;
  assert.equal(expression(base, changed, false), false);
  changed.tracks[0] = base.tracks[0]!;
  changed.tracks[1]!.pitch_bend[0]!.channel = 6;
  assert.equal(expression(base, changed, false), false);
});

test('MCP inspects, exports and undoes bounded pitch bend curves on clips', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-pitch-bend-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, engineKind: 'lite', binary });
  t.after(async () => {
    await service.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  const call = (tool: string, input: object) => service.invoke(tool, input);
  await call('music_project', { action: 'create', name: 'Bend' });
  const { track_id } = await call('music_arrange', { action: 'create_track', name: 'Lead', kind: 'midi' });
  const query = { track_id, view: 'midi_events', event_kind: 'pitch_bend' };
  await call('music_arrange', { action: 'edit_midi', track_id,
    pitch_bend: [bend(0, -3456, 3), bend(1, 0, 3), bend(3, 0, 4)] });
  const initial = await call('music_inspect', query);
  assert.deepEqual(initial.events, [bend(0, -3456, 3), bend(1, 0, 3), bend(3, 0, 4)]);

  const replaced = await call('music_revise', { action: 'range_replace', track_id,
    start_beat: 0, end_beat: 2, pitch_bend: [bend(0, -8192, 3), bend(1, 8191, 3)] });
  assert.equal(replaced.protection_passed, true);
  const midi = await call('music_export_artifact', { artifact: 'artifacts/bend.mid', format: 'midi' });
  const imported = parseMidiBuffer(await readFile(path.join(workspace, midi.workspace_artifact)));
  const bendsFor = (parsed: typeof imported, channel: number) => parsed.tracks
    .filter(track => track.channel === channel).flatMap(track => track.pitch_bend ?? [])
    .map(event => bend(event.beat, event.value, event.channel));
  assert.deepEqual(bendsFor(imported, 3), [bend(0, -8192, 3), bend(1, 8191, 3)]);
  assert.deepEqual(bendsFor(imported, 4), [bend(3, 0, 4)]);

  const crop = await call('music_export_artifact', { artifact: 'artifacts/bend-crop.mid', format: 'midi',
    start_beat: 0.5, end_beat: 1.5 });
  const cropped = parseMidiBuffer(await readFile(path.join(workspace, crop.workspace_artifact)));
  assert.deepEqual(bendsFor(cropped, 3), [bend(0, -8192, 3), bend(0.5, 8191, 3), bend(1, 0, 3)]);

  const placed = await call('music_arrange', { action: 'desktop_edit', edit_action: 'apply', track_id,
    session_id: initial.session_id, expected_revision: replaced.revision, operation_id: 'make-clip',
    edit_steps: [{ op: 'clip_create', start: 4, length: 40 }] });
  const clip_id = placed.steps[0].clip_id;
  const scope = { ...query, clip_id, start_beat: 5, end_beat: 43 };
  const points = [{ position: 0, value: 0 }, { position: 0.25, value: 8191 },
    { position: 0.4, value: 8191 }, { position: 0.75, value: -8192 }, { position: 1, value: 0 }];
  const revised = await call('music_revise', { action: 'pitch_bend_curve', track_id, clip_id,
    start_beat: 5, end_beat: 43, channel: 3, pitch_bend_points: points });
  assert.equal(revised.undoable, true);
  assert.equal(revised.protection_passed, true);
  const first = await call('music_inspect', scope);
  assert.ok(first.page.total > 300 && first.page.total <= 512);
  const events: ReturnType<typeof bend>[] = [...first.events];
  for (let offset = first.page.next_offset; offset !== null;) {
    const next = await call('music_inspect', { ...scope, offset, session_id: first.session_id, expected_revision: first.revision });
    events.push(...next.events);
    offset = next.page.next_offset;
  }
  assert.equal(events.length, first.page.total);
  assert.equal(events[0]!.value, 0);
  assert.equal(events.at(-1)!.value, 0);
  assert.ok(events.some(event => event.value === -8192) && events.some(event => event.value === 8191));
  assert.ok(events.every((event, i) => Math.abs(event.beat * 1920 - Math.round(event.beat * 1920)) < 1e-8 &&
    (!i || event.beat > events[i - 1]!.beat && event.value !== events[i - 1]!.value)));
  await call('music_arrange', { action: 'desktop_edit', edit_action: 'undo', track_id,
    session_id: first.session_id, expected_revision: first.revision, operation_id: 'undo-curve', edit_steps: [] });
  assert.deepEqual((await call('music_inspect', scope)).events, []);
});
