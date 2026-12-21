import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';
import { calibrateSmf, encodeMidiBuffer, parseMidiBuffer } from '../packages/core/midi-io.js';
import { extractMidiReference, midiSkillDraft, validateMidiReference } from '../packages/core/midi-reference.js';
import { stageGmSoundfont } from './fixtures/gm-soundfont.js';

const sample = path.resolve(import.meta.dirname, 'fixtures/节拍练习.mid');
const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');

test('calibration preserves original PPQ, ties, channel separation, overrides and inherited controllers', () => {
  const source = parseMidiBuffer(encodeMidiBuffer({ bpm: 120, tracks: [
    { channel: 0, notes: [48,64,67].map(pitch => ({ start: 4, length: 5, velocity: 80, pitch })),
      cc: [{ channel: 0, beat: 2, controller: 64, value: 127 }] },
    { channel: 9, notes: [{ pitch: 36, velocity: 100, start: 4, length: 1, channel: 9 }] },
  ] }));
  const overrides = { bpm: 90, meter: '7/8', trim_leading_silence: 'first_note', chords: { 2: 'N' } } as const;
  const bundle = validateMidiReference(extractMidiReference(source, 'f'.repeat(64), 'test', { revision: 1, overrides }));
  const { harmony } = bundle.fact_profile;
  assert.equal(harmony.length, 2);
  assert.deepEqual(harmony.map(b => [b.bass, b.candidate, b.pitch_class_beats[0]]), [[48, 'C', 3.5], [48, 'C', 1.5]]);
  assert.equal(harmony[1].override, 'N');
  const calibrated = calibrateSmf(bundle.skeleton, overrides);
  assert.equal(calibrated.tracks[0].cc[0].beat, 0);
  assert.equal(calibrated.tracks[0].notes[0].start, 0);
  assert.equal(calibrated.bars[1].start.seconds, 3.5 * 60 / 90);
  assert.deepEqual(bundle.skeleton, source);
  const draft = midiSkillDraft(bundle);
  assert.match(draft.body, /2\|[a-f0-9]{24}\|48\|N\*\|100/);
  assert.equal(draft.bodySha256, createHash('sha256').update(draft.body).digest('hex'));
  assert.equal(draft.allow_implicit_invocation, false);
  harmony.push(...Array(300).fill(harmony[0]));
  assert.throws(() => midiSkillDraft(bundle), /size_limit/);
});

test('节拍练习 MIDI-only staged learning, calibration, 146 bars, selective GM merge, undo and receipt', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'midi-ref-')));
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary, backend: 'dummy' });
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  await service.start();
  assert.equal(V2_TOOL_NAMES.length, 10);
  const style = (action: string, args: object) => service.invoke('music_style', { action, ...args });
  const learn = (args: object) => style('learn_reference_bundle', args);
  const audio = t.mock.method(service as any, 'executeAudioJob', () => { throw Error('unexpected decoder/AMT'); });
  const source = await service.sandbox.midiStaging().stageFile(sample);
  await assert.rejects(learn({ ...source, reference_path: sample }), /invalid_midi_reference_arguments/);
  await assert.rejects(learn({ ...source, path: sample }), /invalid_midi_reference_arguments/);
  await assert.rejects(learn({ ...source, staged_ref: sample }), /invalid_tool_arguments/);
  await assert.rejects(learn({ ...source, source_sha256: '0'.repeat(64) }), /sha256_mismatch/);
  const start = performance.now();
  const first = await learn({ ...source, name: '节拍练习' });
  t.diagnostic('MIDI analysis ms ' + Math.round(performance.now() - start));
  await service.sandbox.midiStaging().discard(source);
  assert.equal(audio.mock.callCount(), 0);
  const save = (preview_id: string) => style('save_reference_bundle', { preview_id });
  const original = (await save(first.preview_id)).bundle;
  const updated = await learn({ bundle_id: original.manifest.bundle_id, midi_overrides: { bpm: 110, meter: '4/4' } });
  const { bundle } = await save(updated.preview_id);
  const { bundle_id } = bundle.manifest;
  const get = (bundle_id: string) => style('get_reference_bundle', { bundle_id });
  assert.equal((await get(original.manifest.bundle_id)).bundle.manifest.validity, 'invalidated');
  assert.deepEqual((await get(bundle_id)).bundle, bundle);
  assert.equal(bundle.manifest.calibration.revision, 1);
  assert.equal(bundle.skeleton.bpm, 120);
  assert.equal(bundle.skeleton.ticks_per_quarter, 960);
  assert.equal((100 * bundle.skeleton.grid_alignment.within_tolerance_ratio).toFixed(2), '8.10');
  assert.equal(bundle.skeleton.first_note.beat.toFixed(2), '8.26');
  assert.equal(bundle.fact_profile.bpm, 110);
  assert.equal(bundle.fact_profile.event_source, 'midi');
  assert.doesNotMatch(JSON.stringify(bundle), /pop_ballad|glue_inferred_default|drum_pattern|"role"|"amt"|raw_seconds/);
  const bars = bundle.fact_profile.harmony;
  assert.equal(bars.length, 146);
  assert.equal(bars[0].candidate, 'N');
  assert.equal(bars[1].bass, null);
  assert.ok(Math.abs(bars[145].pitch_class_beats[2] - (407 + 335) / 960) < 1e-10);
  assert.throws(() => validateMidiReference({ ...bundle, fact_profile: { ...bundle.fact_profile, harmony: bars.slice(0, 32) } }),
    /binding_mismatch/);
  await assert.rejects(learn({ bundle_id, midi_overrides: { chords: { 147: 'C' } } }), /outside_piece/);
  await assert.rejects(save(first.preview_id), /calibration_changed/);
  const draft = await style('export_reference_fact_draft', { bundle_id });
  t.diagnostic('Draft bytes ' + Buffer.byteLength(draft.markdown));
  assert.equal(draft.body.match(/^\d+\|[a-f0-9]{24}\|/gm).length, 146);
  assert.match(draft.body, /^146\|/m);
  assert.equal(draft.body.match(/^## /gm).length, 10);
  const { session_id } = await service.invoke('music_project', { action: 'create', name: '节拍练习' });
  await service.invoke('music_sound', { action: 'register', sound_id: 'sf2.test_gm', name: 'FluidR3', format: 'sf2', path: await stageGmSoundfont(root) });
  const args = { bundle_id, operation_id: randomUUID(), expected_revision: service.adapter.getRevision(),
    reference_import: { import_id: randomUUID(), track_indexes: [0], apply_tempo_map: true } };
  const commit = () => style('import_reference_tracks', args);
  const result = await commit();
  assert.equal(result.status, 'succeeded');
  const project = (await service.adapter.call('project_dump')).project;
  assert.equal(project.timeline.bpm, 110);
  assert.equal(project.tracks[0].sound_binding.preset_id, 'sf2.b0.p0');
  assert.equal(project.tracks[0].notes.length, 1086);
  assert.equal(project.tracks[0].cc.length, 183);
  assert.equal(project.tracks[0].notes[0].start, 7931 / 960);
  await service.invoke('music_arrange', { action: 'desktop_edit', edit_action: 'undo', track_id: result.track_ids[0],
    operation_id: randomUUID(), session_id, expected_revision: result.revision, edit_steps: [] });
  assert.deepEqual((await service.adapter.call('project_dump')).project.tracks, []);
  assert.equal((await commit()).status, 'failed');
});

test('selective reference import uses logical tracks, GM drum bank and calibrated beats on an existing timeline', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'midi-select-')));
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary, backend: 'dummy' });
  t.after(async () => { await service.close(); await fs.rm(root, { recursive: true, force: true }); });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'selection' });
  await service.invoke('music_sound', { action: 'register', sound_id: 'sf2.test_gm', name: 'FluidR3', format: 'sf2', path: await stageGmSoundfont(root) });
  await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'existing' });
  const note = { pitch: 60, start: 4.125, length: 1, velocity: 90 };
  const file = path.join(root, 'split.midi');
  await fs.writeFile(file, encodeMidiBuffer({ bpm: 92, tracks: [
    { channel: 0, notes: [note] },
    { channel: 9, notes: [{ ...note, pitch: 36, channel: 9, start: 4.25 }],
      cc: [{ channel: 9, beat: 2, controller: 7, value: 100 }] },
  ] }));
  const store = service.sandbox.midiStaging();
  const staged = await store.stageFile(file);
  const { preview_id } = await service.invoke('music_style', { action: 'learn_reference_bundle', ...staged,
    midi_overrides: { trim_leading_silence: 'first_note' } });
  await store.discard(staged);
  const dump = async () => (await service.adapter.call('project_dump')).project;
  const before = await dump();
  const args = { action: 'import_reference_tracks', preview_id, expected_revision: service.adapter.getRevision(),
    reference_import: { import_id: randomUUID(), track_indexes: [1], insert_beat: 3 } };
  await assert.rejects(service.invoke('music_style', { ...args,
    reference_import: { ...args.reference_import, apply_tempo_map: true } }), /requires_keep/);
  const result = await service.invoke('music_style', args);
  assert.equal(result.status, 'succeeded');
  const project = await dump();
  assert.deepEqual(project.timeline, before.timeline);
  assert.equal(project.tracks.length, 2);
  const drums = project.tracks.find((track: any) => track.track_id === result.track_ids[0]);
  assert.equal(drums.sound_binding.preset_id, 'sf2.b128.p0');
  assert.equal(drums.notes[0].start, 3.125);
  assert.equal(drums.cc[0].beat, 3);
});
