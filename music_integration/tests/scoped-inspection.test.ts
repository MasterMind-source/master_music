import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MusicService } from '../packages/mcp-server/tools.js';

test('scoped inspection reads late clip notes and CC by page and retains same-name matches', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'midi-page-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, engineKind: 'lite', binary });
  t.after(async () => {
    await service.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  const call = (tool: string, input: object) => service.invoke(tool, input);
  await call('music_project', { action: 'create', name: 'Long arrangement' });
  const add = () => call('music_arrange', { action: 'create_track', kind: 'midi', name: '指拨贝斯' });
  const first = await add();
  const second = await add();
  const lead = await call('music_arrange', { action: 'create_track', kind: 'midi', name: '主旋律' });
  const note = (start: number, pitch = 48) => ({ start, length: 1, pitch, velocity: 80, channel: 0 });
  await call('music_arrange', { action: 'edit_midi', track_id: first.track_id,
    notes: [note(4, 53), note(450, 55)],
    cc: [{ controller: 64, beat: 451, value: 0, channel: 0 }] });
  const initial = await call('music_inspect', { view: 'summary' });
  const cc = (beat: number, value: number) => ({ controller: 11, beat, value, channel: 0 });
  const edited = await call('music_arrange', {
    action: 'desktop_edit', edit_action: 'apply', track_id: second.track_id, session_id: initial.session_id,
    expected_revision: initial.revision, operation_id: 'long-clip',
    edit_steps: [
      { op: 'clip_create', start: 448, length: 24 },
      { op: 'clip_notes', clip_id: '@created',
        notes: [note(1.5), ...Array.from({ length: 21 }, (_, i) => note(2 + i / 8, 50 + i)), note(6, 90)],
        cc: [cc(1, 1), ...Array.from({ length: 17 }, (_, i) => cc(2 + i / 8, i + 15)), cc(6, 2), { controller: 64, beat: 6, value: 0, channel: 0 },
          { controller: 64, beat: 24, value: 0, channel: 0 }] },
    ],
  });
  const clip_id = edited.steps[0].clip_id;
  const byName = await call('music_inspect', { view: 'summary', track_name: '指拨贝斯' });
  assert.equal(byName.match_count, 2);
  assert.deepEqual(byName.tracks.map((track: { track_id: string; track_number: number }) =>
    [track.track_id, track.track_number]), [[first.track_id, 1], [second.track_id, 2]]);
  const namedLead = await call('music_inspect', { view: 'summary', track_name: '主旋律' });
  assert.equal(namedLead.match_count, 1);
  assert.equal(namedLead.tracks[0].track_id, lead.track_id);
  const metadata = await call('music_inspect', { view: 'clips', clip_id, track_id: second.track_id, include_notes: false });
  assert.deepEqual(metadata.clips, [{ clip_id, start: 448, length: 24, source_offset: 0 }]);
  const selection = [second.track_id, first.track_id, second.track_id];
  const aggregated = await call('music_inspect', { view: 'clips', track_ids: selection });
  assert.equal(aggregated.revision, metadata.revision);
  assert.equal(aggregated.session_id, initial.session_id);
  assert.deepEqual(aggregated.tracks, [
    { track_id: first.track_id, track_name: '指拨贝斯', clips: [{ clip_id: '@legacy', start: 0,
      length: 451 + 1 / 1920, source_offset: 0 }] },
    { track_id: second.track_id, track_name: '指拨贝斯', clips: metadata.clips },
  ]);
  const full = await call('music_inspect', { view: 'summary', include_clips: true });
  assert.deepEqual(full.tracks.map(({ track_id, clips }: { track_id: string; clips: unknown[] }) => [track_id, clips]),
    [...aggregated.tracks.map(({ track_id, clips }: { track_id: string; clips: unknown[] }) => [track_id, clips]), [lead.track_id, []]]);
  assert.ok(full.tracks.every((track: object) => !('notes' in track)));
  assert.ok((await call('music_inspect', { view: 'summary' })).tracks.every((track: object) => !('clips' in track)));
  const scoped = await call('music_inspect', { view: 'summary', track_ids: selection, include_clips: true });
  assert.equal(scoped.match_count, 2);
  assert.deepEqual(scoped.tracks, full.tracks.slice(0, 2).map((track: object, index: number) => ({ ...track, track_number: index + 1 })));
  await assert.rejects(call('music_inspect', { view: 'clips', track_id: first.track_id, track_ids: selection }), { code: 'invalid_track_ids' });
  await assert.rejects(call('music_inspect', { view: 'summary', track_name: '指拨贝斯', track_ids: selection }), { code: 'invalid_track_ids' });
  await assert.rejects(call('music_inspect', { view: 'clips' }), { code: 'track_id_required' });
  const legacy = await call('music_inspect', { view: 'midi_events', track_id: first.track_id, clip_id: '@legacy' });
  assert.deepEqual(legacy.events.map((event: { pitch: number }) => event.pitch), [53, 55]);

  const slice = { view: 'midi_events', track_id: second.track_id, clip_id, start_beat: 450, end_beat: 454 };
  const page = await call('music_inspect', slice);
  assert.equal(page.track_number, 2);
  assert.deepEqual(page.beat_range, { start: 450, end: 454 });
  assert.deepEqual(page.bar_range, { start_bar: 112, end_bar: 114 });
  assert.equal(page.events[0].start, 449.5, 'A sustained note can start outside the read interval');
  assert.deepEqual(page.page, { offset: 0, limit: 16, next_offset: 16, total: 22 });
  const cursor = { offset: page.page.next_offset, expected_revision: page.revision, session_id: page.session_id };
  const next = await call('music_inspect', { ...slice, ...cursor });
  assert.deepEqual(next.page, { offset: 16, limit: 16, next_offset: null, total: 22 });
  const ids = [...page.events, ...next.events].map(event => event.note_id);
  assert.equal(new Set(ids).size, 22);
  assert.ok([...page.events, ...next.events].every(note => note.pitch !== 90));
  const controls = await call('music_inspect', { ...slice, event_kind: 'cc' });
  assert.equal(controls.page.total, 18);
  assert.equal(controls.events[0].beat, 450);
  const wide = await call('music_inspect', { ...slice, event_kind: 'cc', limit: 128 });
  assert.deepEqual(wide.page, { offset: 0, limit: 128, total: 18, next_offset: null });
  assert.deepEqual(wide.events.at(-1), { controller: 64, beat: 454, value: 0, channel: 0 });
  const legacyRelease = await call('music_inspect', { ...slice, clip_id: '@legacy', track_id: first.track_id,
    end_beat: 451, event_kind: 'cc' });
  assert.equal(legacyRelease.events[0].value, 0);
  const detail = await call('music_inspect', { ...slice, view: 'track_detail', track_id: first.track_id, end_beat: 451 });
  assert.equal(detail.tracks[0].cc[0].value, 0);
  await assert.rejects(call('music_inspect', { ...slice, limit: 129 }), /invalid_tool_arguments/);
  const clipEnd = await call('music_inspect', { ...slice, start_beat: 471, end_beat: 472, event_kind: 'cc' });
  assert.deepEqual(clipEnd.events, [{ beat: 472, channel: 0, controller: 64, value: 0 }]);
  await call('music_arrange', { action: 'edit_midi', track_id: lead.track_id,
    notes: Array.from({ length: 129 }, (_, i) => note(i)) });
  const fullPage = await call('music_inspect', { view: 'midi_events', track_id: lead.track_id, limit: 128 });
  assert.equal(fullPage.events.length, 128);
  assert.deepEqual(fullPage.page, { offset: 0, limit: 128, total: 129, next_offset: 128 });
  const finalPage = await call('music_inspect', { view: 'midi_events', track_id: lead.track_id,
    limit: 128, offset: fullPage.page.next_offset, session_id: fullPage.session_id, expected_revision: fullPage.revision });
  assert.equal(finalPage.events[0].start, 128);
  const disjoint = await call('music_inspect', { ...slice, start_beat: 480, end_beat: 484 });
  assert.equal(disjoint.range_disjoint, true);
  assert.deepEqual(disjoint.events, []);
  assert.equal((await call('music_inspect', { view: 'summary' })).revision, fullPage.revision);
  await assert.rejects(call('music_inspect', { ...slice, offset: 16 }), /invalid_midi_page/);
  await add();
  await assert.rejects(call('music_inspect', { ...slice, ...cursor }), /stale_expected_revision/);
});
