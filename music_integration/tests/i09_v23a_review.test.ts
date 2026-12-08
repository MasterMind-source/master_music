import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { analyzeFormAudit } from '../packages/core/analysis.js';
import { IntegrationError, type ControlChange, type Note } from '../packages/core/contracts.js';
import { allocateSectionBars, BUILTIN_FORMS, FormLibrary, learnFormFromParsedMidis } from '../packages/core/form-engine.js';
import type { ParsedMidi } from '../packages/core/midi-io.js';
import { copySectionEvents } from '../packages/core/music-transforms.js';
import { BUILTIN_STYLES } from '../packages/core/style-engine.js';
import { MusicService, V2_TOOL_NAMES, ALL_TOOL_NAMES } from '../packages/mcp-server/tools.js';

type MidiTrack = {
  track_id: string;
  kind: 'midi';
  name: string;
  notes: Note[];
  cc: ControlChange[];
  midi_region_count?: number;
  sound_binding?: { sound_id: string; midi_channel: number };
};

const timeline = { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 };
const styleId = BUILTIN_STYLES[0]!.style_id;
const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
const note = (pitch: number, start: number, channel = 0): Note => ({ pitch, start, length: 0.25, velocity: 80, channel });
const cc = (controller: number, beat: number, value: number, channel = 0): ControlChange => ({
  controller, beat, value, channel,
});
const track = (track_id: string, name = track_id, notes: Note[] = [], controls: ControlChange[] = []): MidiTrack =>
  ({ track_id, kind: 'midi', name, notes, cc: controls, midi_region_count: 1 });
const hasCode = (code: string) => (error: unknown) => error instanceof IntegrationError && error.code === code;

async function workspace(t: TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i09-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function fakeEngine(t: TestContext, tracks: MidiTrack[]) {
  const svc = new MusicService({ binary, workspace: await workspace(t) });
  const state = { sessionId: 'session-a', revision: 0, timeline: { ...timeline }, tracks };
  const calls: Array<{ op: string; body: any }> = [];
  const apply = (op: string, body: any) => {
    const target = state.tracks.find((tr) => tr.track_id === body.track_id);
    if (op === 'midi_range_replace' || op === 'midi_edit') {
      assert.ok(target);
      if (op === 'midi_range_replace') {
        target.notes = target.notes.filter((n) => n.start < body.start || n.start + n.length > body.end);
        if (body.cc !== undefined) target.cc = target.cc.filter((c) => c.beat < body.start || c.beat >= body.end);
      }
      target.notes.push(...structuredClone(body.notes ?? []));
      target.cc.push(...structuredClone(body.cc ?? []));
    }
    if (op === 'create') {
      state.sessionId = 'session-b';
      state.tracks = [];
    }
    if (op === 'timeline_set') Object.assign(state.timeline, body);
    state.revision += 1;
    return { session_id: state.sessionId };
  };
  let onWrite: (op: string, body: any) => unknown = apply;
  svc.adapter.getSessionId = () => state.sessionId;
  svc.adapter.getRevision = () => state.revision;
  svc.adapter.call = async (op: string, body: any = {}) => {
    calls.push({ op, body });
    if (op === 'session_summary' || op === 'inspect') {
      return structuredClone({ ...state, session_id: state.sessionId, dirty: false });
    }
    return onWrite(op, body);
  };
  return {
    svc, state, calls, apply,
    mockWrite(handler: typeof onWrite) { onWrite = handler; },
  };
}

const copy = { action: 'copy_section', src_start_bar: 0, src_end_bar: 1, dst_start_bar: 2 };

test('P1.1 copy preflights all tracks and checks a timed-out first write against its musical baseline', async (t) => {
  const first = track('first', 'First', [note(60, 0), note(66, 8)], [cc(11, 8, 67)]);
  const second: MidiTrack = { ...track('second'), midi_region_count: 2 };
  const fake = await fakeEngine(t, [first, second]);
  await assert.rejects(fake.svc.invoke('music_arrange', copy), hasCode('copy_section_unsupported_region_layout'));
  assert.deepEqual(fake.calls.map((c) => c.op), ['session_summary']);

  second.midi_region_count = undefined;
  await assert.rejects(fake.svc.invoke('music_arrange', copy), hasCode('copy_section_region_layout_unverified'));
  assert.deepEqual(fake.calls.map((c) => c.op), ['session_summary', 'session_summary']);
  second.midi_region_count = 1;
  for (const restoreSucceeds of [true, false]) {
    let writes = 0;
    fake.mockWrite((op, body) => {
      writes += 1;
      if (writes === 1) {
        fake.apply(op, body);
        throw new IntegrationError('uncertain', 'timeout', true);
      }
      if (restoreSucceeds) {
        fake.apply(op, body);
        throw new IntegrationError('uncertain', 'rollback_timeout', true);
      }
      return {}; // Acknowledgement without restoring any events.
    });
    await assert.rejects(fake.svc.invoke('music_arrange', copy), (error: any) => {
      assert.equal(error.code, 'copy_section_write_failed');
      assert.equal(error.category, restoreSucceeds ? 'partial_failure' : 'uncertain');
      assert.equal(error.details.rollback_status, restoreSucceeds ? 'rolled_back' : 'uncertain');
      assert.deepEqual(error.details.attempted_track_ids, ['first']);
      assert.equal(error.details.failed_track_id, 'first');
      assert.deepEqual(error.details.baseline_verified_track_ids, restoreSucceeds ? ['first'] : []);
      if (!restoreSucceeds) assert.match(error.hint, /RECOVERY_REQUIRED/);
      return true;
    });
  }
});

test('P1.2 copy preserves excluded CC and reconstructs per-channel sustain, including late pedal-down', async (t) => {
  const source = [cc(64, 1, 100, 2), cc(64, 4.5, 100, 3), cc(64, 5, 0, 3), cc(64, 7.9999, 127, 4)];
  const result = copySectionEvents({ notes: [], cc: source, src_start_beat: 4, src_end_beat: 8, dst_start_beat: 12 });
  const channel = (id: number) => result.cc.filter((c) => c.channel === id);
  assert.deepEqual(channel(2)[0], cc(64, 12, 100, 2));
  assert.equal(channel(2).at(-1)?.value, 0);
  assert.equal(channel(3).length, 2);
  assert.equal(channel(4).at(-1)?.value, 0);
  assert.ok(channel(4)[0]!.beat < channel(4)[1]!.beat && channel(4)[1]!.beat < 16);

  const target = track('piano', 'Piano', [note(60, 0), note(67, 8)], [cc(11, 8.5, 90)]);
  const { svc, calls } = await fakeEngine(t, [target]);
  await svc.invoke('music_arrange', { ...copy, include_cc: false });
  assert.deepEqual(target.cc, [cc(11, 8.5, 90)]);
  assert.equal(Object.hasOwn(calls.find((c) => c.op === 'midi_range_replace')!.body, 'cc'), false);
});

test('P1.3 service serializes read–write operations, applies the queued revision guard and deduplicates by session', async (t) => {
  const target = track('piano', 'Piano', [note(60, 0)]);
  const { svc, calls, state } = await fakeEngine(t, [target]);
  const request = { ...copy, expected_revision: 0, operation_id: 'copy-a', session_id: state.sessionId };
  const first = svc.invoke('music_arrange', request);
  const stale = svc.invoke('music_arrange', { ...request, operation_id: 'copy-b' });
  const duplicate = svc.invoke('music_arrange', { ...request });
  const outcomes = await Promise.allSettled([first, stale, duplicate]);
  assert.deepEqual(outcomes.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.ok(hasCode('stale_expected_revision')((outcomes[1] as PromiseRejectedResult).reason));
  assert.deepEqual(outcomes[0], outcomes[2]);
  assert.deepEqual(calls.map((c) => c.op), ['session_summary', 'midi_range_replace']);
  await assert.rejects(svc.invoke('music_arrange', { ...request, dst_start_bar: 3 }), hasCode('operation_id_conflict'));

  const switched = svc.invoke('music_project', { action: 'create', name: 'replacement' });
  const outdatedSession = svc.invoke('music_arrange', { ...request, expected_revision: 2 });
  await switched;
  await assert.rejects(outdatedSession, hasCode('session_mismatch'));
  const hd = track('piano', 'Harmony', [note(62, 0)]);
  state.tracks = [hd];
  await svc.invoke('music_arrange', { ...request, session_id: state.sessionId, expected_revision: 2 });
  assert.equal(hd.notes.at(-1)?.pitch, 62);
});

test('P1.4 transition IDs bind window, track and channel and Crash retries keep other notes without duplicates', async (t) => {
  const drums = track('drums', 'Drums', [note(36, 8, 9)]);
  const { svc, state } = await fakeEngine(t, [drums]);
  const request = { action: 'apply_transition', kind: 'cymbal_crash', boundary_bar: 2, transition_id: 'c1' };
  await svc.invoke('music_arrange', request);
  assert.equal((await svc.invoke('music_arrange', { ...request, seed: 42 })).idempotent_hit, true);
  await svc.invoke('music_midi_edit', { track_id: 'drums', notes: [note(38, 8.125, 9)] });
  assert.equal((await svc.invoke('music_arrange', request)).idempotent_hit, false);
  assert.deepEqual(drums.notes.map((n) => n.pitch).sort(), [36, 38, 49]);
  await assert.rejects(svc.invoke('music_arrange', { ...request, boundary_bar: 3 }), hasCode('transition_id_conflict'));
  drums.sound_binding = { sound_id: 'drums', midi_channel: 2 };
  await assert.rejects(svc.invoke('music_arrange', request), hasCode('transition_id_conflict'));
  delete drums.sound_binding;
  state.timeline.numerator = 3;
  await assert.rejects(svc.invoke('music_arrange', request), hasCode('transition_id_conflict'));
});

test('P1.4 multi-track transition reports confirmed edits and an attempted failed track in stable track order', async (t) => {
  const fake = await fakeEngine(t, [track('c', 'Drums C'), track('b', 'Drums B'), track('a', 'Drums A')]);
  fake.mockWrite((op, body) => {
    if (body.track_id === 'b') throw new IntegrationError('uncertain', 'timeout');
    return fake.apply(op, body);
  });
  await assert.rejects(fake.svc.invoke('music_arrange', { action: 'apply_transition', kind: 'drum_fill', boundary_bar: 2 }),
    (error: any) => {
      assert.equal(error.code, 'apply_transition_write_failed');
      assert.deepEqual(error.details.attempted_track_ids, ['a', 'b']);
      assert.deepEqual(error.details.changed_track_ids, ['a']);
      assert.deepEqual(error.details.track_statuses, [
        { track_id: 'a', status: 'changed' }, { track_id: 'b', status: 'unchanged' }, { track_id: 'c', status: 'not_written' },
      ]);
      assert.equal(error.details.failed_track_id, 'b');
      return true;
    });
});

test('P1.5 default mute_drop keeps unknown MIDI and explicit transition tracks are validated individually', async (t) => {
  const melody = track('melody', 'Untitled MIDI', [note(73, 4)]);
  const backing = track('chords', 'Harmony', [note(60, 4)]);
  const { svc, calls } = await fakeEngine(t, [melody, backing]);
  const req = { action: 'apply_transition', kind: 'mute_drop', boundary_bar: 2 };
  await svc.invoke('music_arrange', req);
  assert.equal(melody.notes.length, 1);
  assert.deepEqual(backing.notes, []);
  await assert.rejects(svc.invoke('music_arrange', { ...req, track_ids: ['chords', 'missing'] }), hasCode('transition_track_not_found'));
  await assert.rejects(svc.invoke('music_arrange', { ...req, kind: 'drum_fill', track_ids: ['melody'] }), hasCode('transition_track_role_mismatch'));
  assert.deepEqual(calls.filter((c) => c.op === 'midi_range_replace').map((c) => c.body.track_id), ['chords']);
});

test('P1.6 FormLibrary serializes cold reads and cross-instance writers and retains corrupt files for recovery', async (t) => {
  const root = await workspace(t);
  const left = new FormLibrary(root);
  const right = new FormLibrary(root);
  const form = BUILTIN_FORMS[0]!;
  await Promise.all([left.save({ ...form, form_id: 'one' }), right.save({ ...form, form_id: 'two' })]);
  const [one, two] = await Promise.all([left.get('one'), left.get('two')]);
  assert.equal(one.form_id, 'one');
  assert.equal(two.form_id, 'two');
  const writes = await Promise.allSettled([
    left.save({ ...form, form_id: 'same' }),
    right.save({ ...form, form_id: 'same' }),
  ]);
  assert.deepEqual(writes.map((w) => w.status), ['fulfilled', 'rejected']);
  assert.ok(hasCode('form_exists')((writes[1] as PromiseRejectedResult).reason));
  const library = path.join(root, 'forms', 'library.json');
  const valid = await fs.readFile(library);
  await fs.writeFile(library, '{bad json');
  await assert.rejects(right.save({ ...form, form_id: 'lost' }), SyntaxError);
  assert.equal(await fs.readFile(library, 'utf8'), '{bad json');
  await fs.writeFile(library, valid);
  assert.equal((await right.get('one')).form_id, 'one');
  await assert.rejects(right.get('lost'), hasCode('form_not_found'));
});

test('P1.7 CRUD and blueprint use the same section checks, and setup validates before any Engine write', async (t) => {
  const { svc, calls } = await fakeEngine(t, []);
  const form = structuredClone(BUILTIN_FORMS[0]!);
  const [first, second] = form.sections;
  const cycle = {
    [first!.id]: { relation_to: { source_section_id: second!.id, variation_hint: '' } },
    [second!.id]: { relation_to: { source_section_id: first!.id, variation_hint: '' } },
  };
  const formId = 'relation-test';
  await svc.forms.save({ ...form, form_id: formId });
  await assert.rejects(svc.forms.update(formId, { sections: form.sections.map((s) => ({ ...s, ...cycle[s.id] })) }),
    hasCode('section_relation_cycle'));
  assert.throws(() => allocateSectionBars(form, 32, { [first!.id]: { bars_ratio: NaN } }), hasCode('invalid_bars_ratio'));
  assert.throws(() => allocateSectionBars(form, 32, {
    [first!.id]: { relation_to: { source_section_id: 'missing', variation_hint: '' } },
  }), hasCode('section_relation_source_not_found'));
  await assert.rejects(svc.invoke('music_arrange', {
    action: 'setup_from_blueprint', style_id: styleId, form_id: formId, section_overrides: cycle,
  }), hasCode('section_relation_cycle'));
  assert.deepEqual(calls, []);
  const huge = allocateSectionBars(form, 32, {
    [first!.id]: { bars_ratio: 1e308 }, [second!.id]: { bars_ratio: 1e308 },
  });
  assert.equal(huge.at(-1)?.end_bar, 32);
  assert.ok(huge.every((s) => Number.isInteger(s.start_bar) && s.bars >= 2));
});

function parsed(notes: Note[], total_beats: number): ParsedMidi {
  return {
    format: 1, bpm: 120, numerator: 4, denominator: 4, ticks_per_quarter: 480, total_beats,
    tracks: [{ index: 0, name: 'Track', channel: 0, program: null, is_drums: false, notes, cc: [] }],
  };
}

test('P1.8 learn_form counts sustained notes, ignores silence and excludes the unmeasured tail from automatic saving', async (t) => {
  const held = { ...note(60, 0), length: 16 };
  const sparse = learnFormFromParsedMidis([parsed([held, note(60, 60)], 64)]);
  assert.deepEqual(sparse.measured_bar_summary.bar_densities.slice(0, 4), [1, 0, 0, 0]);
  assert.deepEqual(sparse.measured_bar_summary.bar_sounding_notes.slice(0, 4), [1, 1, 1, 1]);
  assert.equal(sparse.boundary_confidences.length, 0);
  assert.equal(sparse.confidence_level, 'heuristic_low_confidence');

  const longNotes = Array.from({ length: 256 }, (_, bar) => note(bar < 128 ? 48 : 80, 4 * bar));
  longNotes.push(note(91, 4 * 280));
  const long = learnFormFromParsedMidis([parsed(longNotes, 1121)]);
  assert.deepEqual(long.measured_bar_summary.coverage, { source_total_bars: 281, start_bar: 0, end_bar: 256, truncated: true });
  assert.equal(long.measured_bar_summary.bar_densities.at(-1), 1);
  assert.equal(long.confidence_level, 'heuristic_low_confidence');

  const { svc } = await fakeEngine(t, [track('long', 'Long', longNotes)]);
  await assert.rejects(svc.invoke('music_style', { action: 'learn_form', from_current_session: true, save_as: 'truncated' }),
    (error: any) => error.code === 'low_confidence_form_requires_review' && error.details.coverage.truncated);
  await assert.rejects(svc.forms.get('truncated'), hasCode('form_not_found'));
});

function silentWav(seconds: number): Buffer {
  const sampleRate = 8000;
  const dataSize = 2 * sampleRate * seconds;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);
  return wav;
}

test('P1.9 form_audit separates live meter and WAV bounds and binds adopted blueprint energy to session and revision', async (t) => {
  const tr = track('live', 'Live', [note(60, 3.5), note(62, 4.5)]);
  const sections = [{ name: 'Verse', start_bar: 0, end_bar: 1 }, { name: 'Chorus', start_bar: 1, end_bar: 2 }];
  const audited = analyzeFormAudit({ session_id: 'session-a', revision: 4, dirty: false, timeline, tracks: [tr] }, {
    sections, wavBuffer: silentWav(2), export_meta: { numerator: 6, denominator: 8, tail_exclude_seconds: 0 },
  });
  assert.equal(audited.timeline.beats_per_bar, 4);
  assert.equal(audited.wav_timeline?.beats_per_bar, 3);
  assert.deepEqual(audited.per_section.map((s) => s.note_count), [1, 1]);
  assert.equal(audited.per_section[0]?.wav_metrics?.analyzed_seconds, 1.5);
  assert.equal(audited.per_section[1]?.wav_evidence_status, 'insufficient_evidence');
  assert.equal(audited.per_section[1]?.wav_metrics, undefined);

  const { svc } = await fakeEngine(t, [tr]);
  const { blueprint } = await svc.invoke('music_style', { action: 'blueprint', style_id: styleId });
  const auto = await svc.invoke('music_analyze', { mode: 'form_audit' });
  assert.equal(auto.session_id, 'session-a');
  assert.equal(auto.blueprint_revision, 0);
  assert.equal(auto.per_section[0].energy_target, blueprint.sections[0].energy);
  await svc.invoke('music_midi_edit', { track_id: 'live', notes: [note(63, 1)] });
  await assert.rejects(svc.invoke('music_analyze', { mode: 'form_audit' }), hasCode('form_audit_sections_required'));
  await svc.invoke('music_style', { action: 'blueprint', style_id: styleId });
  await svc.invoke('music_project', { action: 'create', name: 'other-session' });
  await assert.rejects(svc.invoke('music_analyze', { mode: 'form_audit' }), hasCode('form_audit_sections_required'));
  assert.equal((await svc.invoke('music_analyze', { mode: 'form_audit', sections })).session_id, 'session-b');
});

test('P1.10 batch validates the specific action, reports failure indexes and retains a redacted recovery hint', async (t) => {
  const fake = await fakeEngine(t, [track('p', 'Harmony', [note(60, 0)])]);
  fake.mockWrite((op, body) => {
    if (op === 'midi_range_replace') throw new IntegrationError('uncertain', 'timeout', true, 'inspect /srv/private/file');
    return fake.apply(op, body);
  });
  const invalid = { op: 'music_arrange', action: 'apply_transition', boundary_bar: 1, kind: 'audio' };
  await assert.rejects(fake.svc.invoke(invalid.op, invalid), hasCode('invalid_kind_for_action'));
  const batch = await fake.svc.invoke('music_batch', {
    stop_on_error: false,
    steps: [
      invalid,
      { op: 'music_arrange', ...copy },
      { op: 'music_arrange', action: 'expand_chords', track_id: 'p', chords: ['C'], channel: 5 },
    ],
  });
  assert.equal(batch.partial_failure, true);
  assert.deepEqual(batch.failed_step_indexes, [0, 1]);
  assert.deepEqual(batch.completed_step_indexes, [2]);
  assert.equal(batch.steps[0].response.error_code, 'invalid_kind_for_action');
  assert.equal(batch.steps[1].response.rollback_status, 'rolled_back');
  assert.match(batch.steps[1].response.recovery_hint, /inspect_session_summary/);
  assert.doesNotMatch(JSON.stringify(batch), /\/srv\/private/);
  assert.match(JSON.stringify(batch), /\[redacted\]/);
  assert.ok(fake.state.tracks[0]!.notes.slice(1).every((n) => n.channel === 5));
});

test('P1.10 MCP profiles retain 10 and 27 tools and sanitize SDK errors and filesystem errors', async (t) => {
  const root = await workspace(t);
  for (const [profile, names, count] of [['v2', V2_TOOL_NAMES, 10], ['compat', ALL_TOOL_NAMES, 27]] as const) {
    const client = new Client({ name: 'i09-review', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'packages/mcp-server/index.ts'],
      env: { ...process.env, MUSIC_MCP_TOOL_PROFILE: profile, HME_BINARY: binary, WORKSPACE: root, HME_AUDIO_BACKEND: 'dummy' },
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.equal(tools.length, count);
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [...names].sort());
      const invalid = await client.callTool({ name: 'music_arrange', arguments: { action: '/srv/private/invalid' } });
      assert.equal(invalid.isError, true);
      assert.doesNotMatch(JSON.stringify(invalid), /\/srv\/private/);
      const missing = await client.callTool({ name: 'music_style', arguments: { action: 'learn_form', reference_path: 'missing.mid' } });
      assert.equal(missing.isError, true);
      assert.ok(missing.structuredContent);
      assert.doesNotMatch(JSON.stringify(missing), new RegExp(root));
    } finally {
      await client.close();
    }
  }
});
