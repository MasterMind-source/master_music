import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { MusicService, parseToolInput, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';
import { applySwing, doubleOctave, expandChords, generateCcEnvelope, humanizeNotes } from '../packages/core/music-transforms.js';
import { rangeToSamples, validateTimeline } from '../packages/core/time.js';
import type { Note, ControlChange } from '../packages/core/contracts.js';

async function fixture(t: TestContext) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'revise-'));
  const service = new MusicService({ workspace, backend: 'dummy', engineKind: 'lite',
    binary: process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine') });
  t.after(async () => {
    try { await service.close(); } finally { await fs.rm(workspace, { recursive: true, force: true }); }
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'Revision' });
  const { track_id } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Piano' });
  const read = async (): Promise<{ notes: Note[]; cc: ControlChange[]; revision: number }> => {
    const state = await service.invoke('music_inspect', { view: 'summary', include_notes: true });
    return { ...state.tracks[0], revision: state.revision };
  };
  const scope = { track_id, start_beat: 0, end_beat: 4 };
  const revise = (action: string, params: Record<string, unknown> = {}) =>
    service.invoke('music_revise', { ...scope, action, ...params });
  return { service, read, scope, revise };
}

test('transforms reject invalid values instead of silently rounding or clipping inputs', () => {
  for (const call of [
    () => applySwing([], { swing_ratio: 0.45 }),
    () => humanizeNotes([], { timing_jitter_beats: 0.2 }),
    () => humanizeNotes([], { velocity_jitter: 31 }),
    () => doubleOctave([], { octave_shift: -25 }),
    () => expandChords({ chords: ['C'], start_beat: 0, velocity: 1.5 }),
    () => generateCcEnvelope({ start_beat: 0, end_beat: 2, step_beats: 0.01 }),
  ]) assert.throws(call, { category: 'invalid_input' });
  const cc = generateCcEnvelope({ start_beat: 1, end_beat: 10, start_value: 96, end_value: 118, step_beats: 4 });
  assert.deepEqual(cc.map(e => [e.beat, e.value]), [[1, 96], [5, 107], [9, 118]]);
});

test('humanize spaces repeated attacks in source order without shortening other voices', () => {
  const note = { pitch: 60, start: 1, length: 0.5, velocity: 80 };
  const notes = [{ ...note, start: 1.5, channel: 0 }, { ...note, channel: 1 }, note, { ...note, pitch: 61 }];
  const original = structuredClone(notes);
  const options = { seed: 505, timing_jitter_beats: 0.006, shared_pocket: true, strum_beats: 0.02 };
  const result = humanizeNotes(notes, options);
  assert.deepEqual(humanizeNotes(notes, options), result);
  assert.deepEqual(notes, original);
  assert.deepEqual(result.map(n => n.length === 0.5), [true, true, false, true]);
  assert.ok(result[2].start + result[2].length <= result[0].start);
  assert.deepEqual(humanizeNotes(notes, { timing_jitter_beats: 0, velocity_jitter: 0 }), notes);
});

test('humanize keeps legato repeats and very short gates through the real range write', async t => {
  const { read, revise, scope } = await fixture(t);
  const notes = [0, 1, 2, 3, 3.25, 3.5, 3.75, 3.875, 3.9375, 3.96875].map((start, i, starts) =>
    ({ pitch: 61, start, length: (starts[i + 1] ?? 4) - start, velocity: 80 }));
  for (const timing_jitter_beats of [0.006, 0.15]) {
    await revise('range_replace', { notes });
    const result = await revise('humanize', { seed: 505, timing_jitter_beats });
    assert.deepEqual(result.note_diagnostics, [{ track_id: scope.track_id, requested_new_notes: notes.length,
      reconcilable: true, added: notes.length, dropped_notes: 0 }]);
    const saved = (await read()).notes;
    assert.equal(saved.length, notes.length);
    assert.ok(saved.some((n, i) => n.start !== notes[i].start));
    assert.ok(saved.every((n, i) => n.length > 0 && n.start + n.length <= (saved[i + 1]?.start ?? 4) + 1e-9));
  }
});

test('linear CC grid survives batch, replay, save and reopen with other channels intact', async t => {
  const { service, read, scope, revise } = await fixture(t);
  const other = { controller: 11, beat: 1, value: 66, channel: 1 };
  await revise('range_replace', { notes: [{ pitch: 62, length: 1, start: 1, velocity: 76 }], control_changes: [other] });
  const before = await read();
  const params = { ...scope, end_beat: 60, action: 'cc_envelope', controller: 11, channel: 2, start_value: 96,
    end_value: 118, shape: 'linear', step_beats: 4, operation_id: 'ramp', expected_revision: before.revision };
  const batch = await service.invoke('music_batch', { steps: [{ tool: 'music_revise', arguments: params }] });
  assert.equal(batch.steps[0].response.generated_cc, 15, JSON.stringify(batch));
  const after = await read();
  await service.invoke('music_revise', params);
  assert.equal((await read()).revision, after.revision);
  for (const change of [{ shape: 'swell' }, { step_beats: 3 }, { expected_revision: after.revision }])
    await assert.rejects(service.invoke('music_revise', { ...params, ...change }), { code: 'operation_id_conflict' });
  await service.invoke('music_project', { action: 'save' });
  await service.invoke('music_project', { action: 'reopen' });
  const saved = await read();
  assert.deepEqual(saved.notes, before.notes);
  assert.deepEqual(saved.cc.filter(event => event.channel === 1), [other]);
  assert.deepEqual(saved.cc.filter(event => event.channel === 2), Array.from({ length: 15 }, (_, i) =>
    ({ beat: i * 4, channel: 2, controller: 11, value: Math.round(96 + 22 * i / 14) })));
  await revise('cc_envelope', { curve: 'swell', steps: 3, start_value: 70, end_value: 90, channel: 2 });
  assert.deepEqual((await read()).cc.filter(e => e.channel === 2 && e.beat < 4).map(e => e.value), [70, 90, 70]);
});

test('semantic edits persist thresholds, lift, swing grid, seed, octave and chord velocity', async t => {
  const { read, revise } = await fixture(t);
  const notes = [48, 56, 64].map((pitch, i) => ({ pitch, start: 0.5 + i, length: 0.25, velocity: 80 }));
  const reset = () => revise('range_replace', { notes, cc: [{ controller: 1, beat: 1, value: 85 }] });
  await reset();
  await revise('demud', { min_mud_pitch: 60, lift_semitones: 7 });
  assert.deepEqual((await read()).notes.map(n => n.pitch), [62, 63, 64]);
  assert.equal((await read()).cc[0]?.value, 85);
  await reset();
  await revise('demud', { min_pitch: 55, max_pitch: 61 });
  assert.deepEqual((await read()).notes.map(n => n.pitch), [60, 56, 64]);
  for (const [params, beat] of [[{}, 0.58], [{ swing_ratio: 0.35 }, 0.675], [{ grid_beats: 0.25 }, 0.5]] as const) {
    await reset();
    await revise('swing', params);
    assert.ok(Math.abs((await read()).notes[0]!.start - beat) < 0.001);
  }
  const humanize = async (params = {}) => {
    await reset();
    await revise('humanize', params);
    return (await read()).notes.map(({ start, velocity, pitch, length }) => ({ start, velocity, pitch, length }));
  };
  const defaults = await humanize();
  assert.deepEqual(await humanize({ seed: 20261201 }), defaults);
  assert.notDeepEqual(await humanize({ seed: 0 }), defaults);
  assert.deepEqual((await humanize({ timing_jitter_beats: 0, velocity_jitter: 0 }))
    .map(({ start, velocity }) => [start, velocity]), [[0.5, 80], [1.5, 80], [2.5, 80]]);
  const jitter = await humanize({ timing_jitter_beats: 0.15, velocity_jitter: 30, seed: 7 });
  assert.ok(jitter.every((note, i) => Math.abs(note.start - notes[i]!.start) <= 0.151 && Math.abs(note.velocity - 80) <= 30));
  await reset();
  await revise('double_octave', { octave_shift: -24, velocity_scale: 0.5 });
  assert.deepEqual((await read()).notes.map(n => [n.pitch, n.velocity]), [[24, 40], [48, 80], [32, 40], [56, 80], [40, 40], [64, 80]]);
  await revise('reharmonize', { chords: ['C'], velocity: 105, channel: 3 });
  const chord = (await read()).notes;
  assert.ok(chord.length >= 3 && chord.every(n => n.velocity === 105 && n.channel === 3));
  await revise('transpose', { semitones: 2, skip_drums: false });
  assert.deepEqual((await read()).notes.map(n => n.pitch), chord.map(n => n.pitch + 2));
});

test('all six velocity shapes change actual note velocities', async t => {
  const { read, revise } = await fixture(t);
  await revise('range_replace', { notes: [0, 1, 2, 3].map(start => ({ pitch: 60, start, length: 0.25, velocity: 80 })) });
  for (const [shape, values] of Object.entries({
    linear: [64, 73, 82, 91], crescendo: [64, 66, 73, 84], diminuendo: [100, 98, 91, 80],
    arch: [64, 91, 100, 91], swell: [64, 91, 100, 91], fade_out: [100, 98, 91, 80],
  })) {
    await revise('velocity_curve', { shape });
    assert.deepEqual((await read()).notes.map(n => n.velocity), values, shape);
  }
});

test('invalid fields, IDs and mixed time units cannot mutate a project', async t => {
  const { read, revise, service, scope } = await fixture(t);
  assert.equal(V2_TOOL_NAMES.length, 10);
  const before = await read();
  for (const field of ['track_id', 'clip_id', 'session_id', 'operation_id'])
    for (const value of ['', '  '])
      await assert.rejects(revise('range_replace', { [field]: value }), { category: 'invalid_input' });
  for (const [action, params] of [
    ['swing', { swing_ratio: 0.36 }], ['humanize', { timing_jitter_beats: 0.151 }], ['humanize', { velocity_jitter: 31 }],
    ['double_octave', { octave_shift: 25 }], ['double_octave', { octave_shift: 12.5 }],
    ['reharmonize', { chords: ['C'], velocity: 64.5 }], ['demud', { min_pitch: 54, min_mud_pitch: 60 }],
    ['demud', { lift_semitones: 0 }], ['cc_envelope', { shape: 'linear', curve: 'swell' }],
    ['cc_envelope', { step_beats: 1, steps: 2 }], ['cc_envelope', { step_beats: 0.001 }],
    ['velocity_curve', { curve: 'linear' }], ['swing', { swing_rato: 0.1 }],
    ['range_replace', { notes: [{ pitch: 55, velocity: 0, start: 1, length: 1 }] }],
    ['strum', { spread_ms: 9, spread_beats: 0.2 }], ['groove_shift', {}],
  ] as const) await assert.rejects(revise(action, params), { category: 'invalid_input' });
  const timeline = validateTimeline({});
  for (const range of [{ start_sec: 0, end_beat: 4 }, { start_beat: 0, end_sec: 2 },
    { start_seconds: 0, end_beat: 4 }, { start_beat: 0, end_seconds: 2 }, { start_bar: 0, end_beat: 4 },
    { start_beat: 0, end_beat: 4, start_seconds: 0, end_seconds: 2 }]) {
    assert.throws(() => rangeToSamples(timeline, range), { code: 'mixed_time_units' });
    for (const name of ['music_revise', 'music_midi_range_replace', 'music_inspect', 'music_audition_render', 'music_arrange'])
      await assert.rejects(service.invoke(name, { action: 'swing', track_id: scope.track_id, ...range }), { code: 'mixed_time_units' });
  }
  await assert.rejects(service.invoke('music_batch', { steps: [
    { op: 'music_revise', ...scope, action: 'cc_envelope' },
    { op: 'music_batch', steps: [{ op: 'music_revise', args: { action: 'swing', track_id: scope.track_id, start_sec: 0, end_beat: 4 } }] },
  ] }), { code: 'mixed_time_units' });
  assert.equal(rangeToSamples(timeline, { start_sec: 0, end_sec: 2 }).end_beat, 4);
  assert.throws(() => parseToolInput('music_revise', { action: 'swing', track_id: scope.track_id, end_seconds: 2 }),
    { code: 'invalid_half_open_range' });
  assert.deepEqual(await read(), before);
});
