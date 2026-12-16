import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeFormAudit, type FormAuditSectionInput } from '../packages/core/analysis.js';
import { IntegrationError, type ControlChange, type Note, type SessionSummary, type TrackSummary } from '../packages/core/contracts.js';
import { BUILTIN_FORMS, validateMelodyDirective } from '../packages/core/form-engine.js';
import { parseChordSymbol } from '../packages/core/music-transforms.js';
import { ArrangerRegistry, rootlessVoicing } from '../packages/core/arranger-engine.js';
import { ALL_TOOL_NAMES, MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
const timeline = { bpm: 128, numerator: 4, denominator: 4, sample_rate: 48000 };
const setup = { action: 'setup_from_blueprint', style_id: 'jazz_swing', arranger_id: 'jazz_combo' };
const stage = { action: 'apply_arranger_stage', arranger_id: 'jazz_combo', stage: 'accompaniment', section_id: 'head_a1' };
const glue = { ...stage, stage: 'glue' };
const jazzRoles = ['drums', 'bass', 'harmony', 'lead', 'strings'];
const copy = { action: 'copy_section', src_start_bar: 0, src_end_bar: 1, dst_start_bar: 2, exclude_roles: ['lead'] };
const note = (pitch: number, start: number, length = 0.5, velocity = 78): Note => ({ pitch, start, length, velocity });
const cc11 = (beat: number, value: number, channel = 0): ControlChange => ({ controller: 11, beat, value, channel });
const hasCode = (code: string) => (error: unknown) => error instanceof IntegrationError && error.code === code;

async function service(t: TestContext) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i10-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  return new MusicService({ binary, workspace });
}

type MockTrack = TrackSummary & { notes: Note[]; cc: ControlChange[]; midi_region_count?: number };

async function mockEngine(t: TestContext) {
  const svc = await service(t);
  const state: Omit<SessionSummary, 'tracks'> & { tracks: MockTrack[] } = {
    session_id: 'i10', revision: 0, dirty: false, timeline: { ...timeline }, tracks: [],
  };
  const calls: Array<{ op: string; body: any }> = [];
  function apply(op: string, body: any) {
    if (op === 'track_create') {
      const track_id = body.name.toLowerCase();
      state.tracks.push({ track_id, kind: body.kind, name: body.name, notes: [], cc: [], midi_region_count: 1 });
      state.revision += 1;
      return { track_id };
    }
    const track = state.tracks.find((tr) => tr.track_id === body.track_id);
    if (op === 'sound_bind' && track) {
      track.sound_binding = { sound_id: body.sound_id, preset_id: body.preset_id, midi_channel: track.track_id === 'drums' ? 9 : 0 };
    }
    if (op === 'midi_range_replace' || op === 'midi_edit') {
      assert.ok(track);
      if (op === 'midi_range_replace') {
        track.notes = track.notes.filter((n) => n.start < body.start || n.start + n.length > body.end);
        if (body.cc !== undefined) track.cc = track.cc.filter((c) => c.beat < body.start || c.beat >= body.end);
      }
      track.notes.push(...structuredClone(body.notes ?? []));
      track.cc.push(...structuredClone(body.cc ?? []));
    }
    state.revision += 1;
    return {};
  }
  let handler = apply;
  svc.adapter.getSessionId = () => state.session_id;
  svc.adapter.getRevision = () => state.revision;
  svc.adapter.supportsMixBusesV1 = () => true;
  svc.adapter.call = async (op: string, body: any = {}) => {
    calls.push({ op, body });
    if (op === 'session_summary' || op === 'inspect') return structuredClone(state);
    return handler(op, body);
  };
  return { svc, state, calls, apply, setHandler(next: typeof apply) { handler = next; } };
}

test('I10 arranger discovery, jazz_swing defaults and blueprint augmentation', async (t) => {
  const svc = await service(t);
  const get = await svc.invoke('music_style', { action: 'arranger_get', arranger_id: 'jazz_combo' });
  assert.deepEqual(get.arranger.supported_modes, ['augment', 'delegate_stage']);
  assert.deepEqual(get.arranger.delegatable_stages, ['accompaniment', 'glue']);
  const list = await svc.invoke('music_style', { action: 'arranger_list', style_id: 'jazz_swing', form_id: 'jazz_aaba', tag: 'swing' });
  assert.deepEqual(list.arrangers, [get.arranger]);
  for (const filter of [{ style_id: 'lofi_jazz' }, { form_id: 'pop_standard', style_id: 'jazz_swing' }, { tag: 'hip-hop' }]) {
    assert.equal((await svc.invoke('music_style', { action: 'arranger_list', ...filter })).count, 0);
  }
  await assert.rejects(svc.invoke('music_style', { action: 'arranger_get', arranger_id: 'unknown' }), hasCode('arranger_not_found'));
  const { profile } = await svc.invoke('music_style', { action: 'get', style_id: 'jazz_swing' });
  assert.equal(profile.default_bpm, 128);
  assert.deepEqual(profile.bpm_range, [96, 176]);
  assert.deepEqual(profile.meter, { numerator: 4, denominator: 4 });
  assert.equal(profile.swing_ratio, 0.1667);
  assert.deepEqual(profile.harmony_progressions.Bridge, ['III7', 'VI7', 'II7', 'V7']);
  assert.deepEqual(profile.role_profiles.strings, {
    pitch_range: [57, 74], sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.warm_pad', midi_channel: 0,
    volume_db: -11, pan: 0.22, effect: 'warm hall reverb',
  });
  const input = { action: 'blueprint', style_id: 'jazz_swing' };
  const plain = await svc.invoke('music_style', input);
  assert.deepEqual(await svc.invoke('music_style', { ...input, arranger_id: 'generic' }), plain);
  const { blueprint, arranger_meta } = await svc.invoke('music_style', {
    ...input, arranger_id: 'jazz_combo', roles: jazzRoles,
  });
  assert.equal(arranger_meta.arranger_id, 'jazz_combo');
  assert.equal(blueprint.form_id, 'jazz_aaba');
  assert.equal(blueprint.total_bars, 48);
  assert.equal(blueprint.swing_ratio, 0.1667);
  assert.deepEqual(blueprint.sections.map((sec: any) => [sec.melody_directive.melody_mode, sec.melody_directive.register_band]), [
    ['tacet_rest', undefined], ['new_theme', 'mid'], ['motif_variation', 'mid'], ['improvised_solo', 'high'],
    ['question_answer', 'mid'], ['improvised_solo', 'high'], ['motif_variation', 'low'],
  ]);
  assert.ok(!blueprint.sections[0].active_roles.includes('lead'));
  for (const id of ['head_a1', 'head_a2', 'bridge_b', 'head_a3', 'solo_chorus', 'outro']) {
    assert.ok(blueprint.sections.find((section: any) => section.id === id).active_roles.includes('strings'));
  }
  assert.ok(blueprint.sections[3].melody_directive.resolved_pitch_range[0] > blueprint.sections[1].melody_directive.resolved_pitch_range[0]);
  const drumsOnly = await svc.invoke('music_style', { ...input, arranger_id: 'jazz_combo', roles: ['drums'] });
  assert.deepEqual(drumsOnly.blueprint.sections[0].active_roles, ['drums']);
  assert.ok(drumsOnly.blueprint.sections.every((section: any) => !section.active_roles.includes('strings')));
});

test('I10 jazz rootless voicings stay above the bass register for supported chord families', () => {
  for (const symbol of ['C5', 'Cadd9', 'Cmadd9', 'Db7#11', 'D7#11', 'Fsus2', 'C:ii9', 'C:V13']) {
    const pitches = rootlessVoicing(parseChordSymbol(symbol));
    assert.ok(pitches.length > 0, symbol);
    assert.ok(pitches.every((pitch) => pitch >= 56), `${symbol}: ${pitches}`);
    assert.ok(pitches.every((pitch, index) => Number.isInteger(pitch) && pitch <= 78 &&
      (index === 0 || pitch > pitches[index - 1]!)), `${symbol}: ${pitches}`);
  }
  assert.deepEqual(rootlessVoicing(parseChordSymbol('D7#11')).map((pitch) => pitch % 12).sort((a, b) => a - b), [0, 6, 8, 9]);
});

test('I10 melody directives share validation across CRUD, overrides and blueprint compilation', async (t) => {
  const svc = await service(t);
  const directive = { melody_mode: 'question_answer', register_band: 'mid', target_rest_ratio: 0.9, phrasing_hint: 'x'.repeat(120) } as const;
  assert.deepEqual(validateMelodyDirective(directive), directive);
  const form = structuredClone(BUILTIN_FORMS.find((entry) => entry.form_id === 'jazz_aaba')!);
  form.form_id = 'custom_jazz';
  form.sections[1]!.melody_directive = directive;
  await svc.invoke('music_style', { action: 'form_save', form_profile: form });
  const loaded = await svc.invoke('music_style', { action: 'form_get', form_id: form.form_id });
  assert.deepEqual(loaded.form.sections[1].melody_directive, directive);
  const request = { action: 'blueprint', style_id: 'jazz_swing', form_id: form.form_id };
  const { blueprint } = await svc.invoke('music_style', request);
  assert.deepEqual(blueprint.sections[1].melody_directive.resolved_pitch_range, [70, 81]);
  const invalid = [
    { melody_mode: 'ostinato' }, { register_band: 'top' }, { resolved_pitch_range: [75, 75] },
    { resolved_pitch_range: [70.5, 80] }, { resolved_pitch_range: [60, 128] },
    { target_rest_ratio: -0.01 }, { target_rest_ratio: 0.91 }, { phrasing_hint: 'x'.repeat(121) },
  ];
  for (const fields of invalid) {
    const melody_directive = { ...directive, ...fields };
    assert.throws(() => validateMelodyDirective(melody_directive), /^Error: invalid_melody_/);
    await assert.rejects(svc.invoke('music_style', {
      ...request, section_overrides: { head_a1: { melody_directive } },
    }), /^Error: invalid_melody_/);
    const sections = form.sections.map((sec, i) => i === 1 ? { ...sec, melody_directive } : sec);
    await assert.rejects(svc.invoke('music_style', {
      action: 'form_update', form_id: form.form_id, form_patch: { sections },
    }), /^Error: invalid_melody_/);
  }
  const override = await svc.invoke('music_style', {
    ...request, form_id: 'jazz_aaba', arranger_id: 'jazz_combo', section_overrides: { head_a1: { melody_directive: directive } },
  });
  assert.equal(override.blueprint.sections[1].melody_directive.melody_mode, directive.melody_mode);
});

test('I10 copy_section resolves mapped roles, guards implicit exclusions and returns a no-op', async (t) => {
  const { svc, state, calls } = await mockEngine(t);
  const result = await svc.invoke('music_arrange', setup);
  const mix = calls.filter(c => c.op === 'desktop_edit' && c.body.action === 'mix_composite');
  assert.equal(mix.length, 1);
  assert.deepEqual(mix[0]!.body.payload.tracks.map((tr: any) => tr.track_id), state.tracks.map(tr => tr.track_id));
  assert.equal(calls.filter(c => c.op === 'mix_set').length, 0);
  assert.deepEqual(result.role_map, { drums: 'drums', bass: 'bass', harmony: 'harmony', lead: 'lead' });
  const lead = state.tracks.find((track) => track.track_id === 'lead')!;
  lead.name = 'Rhythm Player';
  const bass = state.tracks.find((track) => track.track_id === 'bass')!;
  bass.name = 'Melody';
  lead.notes = [note(70, 0), note(74, 8)];
  bass.notes = [note(40, 0)];
  const baseline = structuredClone(lead.notes);
  const copied = await svc.invoke('music_arrange', copy);
  assert.deepEqual(copied.excluded_track_ids, ['lead']);
  assert.deepEqual(copied.effective_track_ids, ['drums', 'bass', 'harmony']);
  assert.equal(copied.role_resolution_confidence, 'authoritative');
  assert.equal(copied.copied_notes, 1);
  assert.deepEqual(lead.notes, baseline);
  const revision = state.revision;
  const nothing = await svc.invoke('music_arrange', { ...copy, track_ids: ['lead'] });
  assert.equal(nothing.copied_notes, 0);
  assert.equal(nothing.no_op_reason, 'all_tracks_excluded');
  assert.equal(state.revision, revision);
  state.tracks.push({ track_id: 'unknown', kind: 'midi', name: 'Sax', notes: [note(65, 0)], cc: [], midi_region_count: 1 });
  calls.length = 0;
  await assert.rejects(svc.invoke('music_arrange', copy), hasCode('copy_section_role_unresolved'));
  assert.deepEqual(calls.map((entry) => entry.op), ['session_summary']);
  const explicit = await svc.invoke('music_arrange', { ...copy, track_ids: ['unknown'] });
  assert.equal(explicit.role_resolution_confidence, 'explicit_track_ids');
  assert.deepEqual(explicit.excluded_track_ids, []);
});

test('I10 arranger requires a complete action contract in direct and batch calls', async (t) => {
  const { svc, state, calls } = await mockEngine(t);
  await svc.invoke('music_arrange', setup);
  const request = { ...stage, expected_revision: state.revision, operation_id: 'validate' };
  const invalid = [
    [{ ...request, arranger_id: undefined }, 'arranger_id_required'],
    [{ ...request, stage: undefined }, 'stage_required'],
    [{ ...request, expected_revision: undefined }, 'expected_revision_required'],
    [{ ...request, operation_id: undefined }, 'operation_id_required'],
    [{ ...request, start_bar: 4, end_bar: 5 }, 'arranger_section_or_bar_range_required'],
    [{ ...request, section_id: undefined, start_bar: 4 }, 'arranger_section_or_bar_range_required'],
    [{ ...request, section_id: undefined, start_bar: 5, end_bar: 5 }, 'arranger_section_or_bar_range_required'],
  ] as const;
  calls.length = 0;
  for (const [args, code] of invalid) {
    await assert.rejects(svc.invoke('music_arrange', args), hasCode(code));
  }
  const response = await svc.invoke('music_batch', {
    stop_on_error: false, steps: invalid.map(([args]) => ({ op: 'music_arrange', ...args })),
  });
  assert.deepEqual(response.steps.map((step: any) => step.response.error_code), invalid.map(([, code]) => code));
  const glueErrors = await svc.invoke('music_batch', {
    stop_on_error: false, steps: [
      { op: 'music_arrange', ...request, stage: 'glue', operation_id: undefined },
      { op: 'music_arrange', ...request, stage: 'glue', expected_revision: undefined },
      { op: 'music_arrange', ...request, stage: 'glue', start_bar: 4, end_bar: 5 },
    ],
  });
  assert.deepEqual(glueErrors.steps.map((step: any) => step.response.error_code),
    ['operation_id_required', 'expected_revision_required', 'arranger_section_or_bar_range_required']);
  assert.equal(calls.length, 0);
  await assert.rejects(svc.invoke('music_arrange', { ...request, track_ids: ['unknown'] }), hasCode('no_matching_midi_tracks'));
  await assert.rejects(svc.invoke('music_arrange', { ...request, operation_id: 'bad-role', exclude_roles: ['typo'] }),
    hasCode('arranger_exclude_role_unknown'));
});

test('I10 accompaniment stages read back sorted writes, preserve Lead and bind the full normalized request', async (t) => {
  const { svc, calls, state } = await mockEngine(t);
  const { blueprint } = await svc.invoke('music_arrange', setup);
  const section = blueprint.sections.find((sec: any) => sec.id === stage.section_id);
  const start = section.start_bar * 4;
  const end = section.end_bar * 4;
  const lead = state.tracks.find((track) => track.track_id === 'lead')!;
  lead.notes = [note(72, start)];
  const harmony = state.tracks.find((track) => track.track_id === 'harmony')!;
  harmony.cc = [cc11(start + 1, 90)];
  const request = { ...stage, operation_id: 'head', expected_revision: state.revision, track_ids: ['lead', 'harmony', 'bass', 'drums'] };
  calls.length = 0;
  const [result, replay] = await Promise.all([
    svc.invoke('music_arrange', request),
    svc.invoke('music_arrange', { ...request, track_ids: ['bass', 'harmony', 'lead', 'drums', 'bass'], exclude_roles: ['Lead'] }),
  ]);
  assert.deepEqual(replay, { ...result, idempotent_replay: true });
  assert.deepEqual(result.effective_track_ids, ['bass', 'drums', 'harmony']);
  assert.deepEqual(result.excluded_track_ids, ['lead']);
  assert.deepEqual(calls.map(({ op, body }) => body.track_id ?? op), ['session_summary', 'bass', 'drums', 'harmony', 'session_summary']);
  const check = (role: string) => state.tracks.find((track) => track.track_id === role)!;
  const firstChord = parseChordSymbol(section.harmony_progression[0]);
  const secondChord = parseChordSymbol(section.harmony_progression[1]);
  const bass = check('bass').notes;
  assert.equal(bass.length, end - start);
  assert.ok(bass.every((n, i) => n.start === start + i && n.length >= 0.88 && n.length <= 0.94 && n.pitch >= 36 && n.pitch <= 55));
  assert.equal(bass[0]!.pitch % 12, firstChord.rootPc);
  assert.equal(Math.abs(bass[3]!.pitch - bass[4]!.pitch), 1);
  assert.equal(bass[4]!.pitch % 12, secondChord.rootPc);
  const comping = harmony.notes.filter((n) => n.start === start).map((n) => n.pitch % 12).sort((a, b) => a - b);
  assert.deepEqual(comping, [3, 7, 10, 14].map((interval) => (firstChord.rootPc + interval) % 12).sort((a, b) => a - b));
  const pedal = harmony.cc.filter((cc) => cc.controller === 64);
  assert.equal(pedal.at(-1)?.value, 0);
  assert.ok(pedal.at(-1)!.beat > end - 0.1 && pedal.at(-1)!.beat < end);
  assert.equal(harmony.cc.find((cc) => cc.controller === 11)?.value, 90);
  const drums = check('drums').notes.filter((n) => n.start < start + 4);
  const offsets = (pitch: number) => drums.filter((n) => n.pitch === pitch).map((n) => Number((n.start - start).toFixed(4)));
  assert.deepEqual(offsets(51), [0, 1, 1.6667, 2, 3, 3.6667]);
  assert.deepEqual(offsets(44), [1, 3]);
  assert.deepEqual(offsets(36), [0, 1, 2, 3]);
  assert.ok(drums.filter((n) => n.pitch === 36).every((n) => n.velocity >= 32 && n.velocity <= 44 && n.channel === 9));
  assert.deepEqual(lead.notes, [note(72, start)]);
  await assert.rejects(svc.invoke('music_arrange', { ...request, section_id: 'head_a2' }), hasCode('operation_id_payload_mismatch'));
  await assert.rejects(svc.invoke('music_arrange', { ...request, expected_revision: state.revision }), hasCode('operation_id_payload_mismatch'));
  const intro = await svc.invoke('music_arrange', {
    ...stage, section_id: undefined, start_bar: 0, end_bar: 2, exclude_roles: ['harmony'],
    operation_id: 'intro', expected_revision: state.revision,
  });
  assert.deepEqual(intro.effective_track_ids, ['bass', 'drums']);
});

test('I10 jazz skeleton layers bass, comping and drums across the form', async (t) => {
  const { svc, state } = await mockEngine(t);
  const { blueprint } = await svc.invoke('music_arrange', { ...setup, roles: jazzRoles });
  const result = await svc.invoke('music_arrange', {
    ...stage, section_id: undefined, start_bar: 0, end_bar: blueprint.total_bars,
    expected_revision: state.revision, operation_id: 'all-feels',
  });
  assert.deepEqual(result.effective_track_ids, ['bass', 'drums', 'harmony']);
  const notesInBar = (role: string, bar: number) => state.tracks.find((track) => track.track_id === role)!.notes
    .filter((entry) => entry.start >= bar * 4 && entry.start < (bar + 1) * 4);
  const mean = (notes: Note[]) => notes.reduce((sum, entry) => sum + entry.velocity, 0) / notes.length;
  for (const section of blueprint.sections) {
    const bar = section.start_bar;
    const bass = notesInBar('bass', bar);
    const comping = notesInBar('harmony', bar);
    const drums = notesInBar('drums', bar);
    const low = ['intro', 'outro'].includes(section.id);
    const high = ['bridge_b', 'solo_chorus'].includes(section.id);
    assert.deepEqual(bass.map((entry) => entry.start - bar * 4), low ? [0, 2] : [0, 1, 2, 3]);
    assert.ok(bass.every((entry) => entry.length === (low ? 1.85 : 0.91) && entry.pitch >= 36 && entry.pitch <= 55));
    assert.equal(new Set(comping.map((entry) => entry.start)).size, low ? 1 : high ? 4 : 2);
    assert.ok(comping.every((entry) => entry.pitch >= 56 && (low ? entry.length === 2.4 : entry.length <= 0.62)));
    assert.deepEqual(drums.filter((entry) => entry.pitch === 44).map((entry) => entry.start - bar * 4), [1, 3]);
    assert.equal(drums.filter((entry) => entry.pitch === 51).length, low ? 2 : 6);
    const kick = drums.filter((entry) => entry.pitch === 36);
    assert.equal(kick.length, low ? 0 : 4);
    assert.ok(kick.every((entry) => entry.velocity >= 28 && entry.velocity <= 38));
    assert.ok(!drums.some((entry) => entry.pitch === 38));
    if (high) {
      assert.equal(notesInBar('drums', bar + 3).filter((entry) => entry.pitch === 38).length, 1);
      assert.deepEqual(notesInBar('drums', bar + 7).filter((entry) => [38, 45, 48].includes(entry.pitch)).map((entry) => entry.pitch),
        [38, 48, 45]);
    }
  }
  for (const role of ['bass', 'harmony', 'drums']) {
    assert.ok(mean(notesInBar(role, 0)) < mean(notesInBar(role, 4)));
    assert.ok(mean(notesInBar(role, 4)) < mean(notesInBar(role, 36)));
  }
});

test('I10 glue replaces only strings in range, merges polyphonic Lead gaps and preserves CC11 outside', async (t) => {
  const { svc, state, calls } = await mockEngine(t);
  const { blueprint } = await svc.invoke('music_arrange', { ...setup, roles: jazzRoles });
  const section = blueprint.sections.find((entry: any) => entry.id === 'head_a1');
  const start = section.start_bar * 4;
  const end = section.end_bar * 4;
  const lead = state.tracks.find((track) => track.track_id === 'lead')!;
  lead.name = 'Rhythm Player';
  lead.notes = [note(69, start - 0.5, 2.5), note(60, start + 0.75, 0.5), note(74, start + 3.5, end - start - 5.75)];
  const strings = state.tracks.find((track) => track.track_id === 'strings')!;
  strings.name = 'Bass';
  strings.notes = [note(65, start - 1), note(66, start + 0.5), note(67, end)];
  const preservedCc = [cc11(start - 1, 33), cc11(end, 41), cc11(start + 1, 66, 3),
    { ...cc11(start + 2, 70), controller: 64 }];
  strings.cc = [...preservedCc, cc11(start, 99), cc11(start + 1, 99)];
  const untouched = state.tracks.filter((track) => track.track_id !== 'strings')
    .map((track) => [track.track_id, structuredClone(track.notes), structuredClone(track.cc)]);
  const request = { ...glue, expected_revision: state.revision, operation_id: 'glue-head', track_ids: ['strings'] };
  calls.length = 0;
  const result = await svc.invoke('music_arrange', request);
  assert.equal(result.source_revision, request.expected_revision);
  assert.equal(result.total_notes_written, strings.notes.length - 2);
  assert.deepEqual(result.effective_track_ids, ['strings']);
  assert.deepEqual(calls.map((call) => [call.op, call.body.track_id]),
    [['session_summary', undefined], ['midi_range_replace', 'strings'], ['session_summary', undefined]]);
  const generated = strings.notes.filter((entry) => entry.start >= start && entry.start < end);
  assert.ok(generated.every((entry) => entry.pitch >= 57 && entry.pitch <= 72 && entry.start + entry.length <= end));
  assert.deepEqual(strings.notes.filter((entry) => !generated.includes(entry)), [note(65, start - 1), note(67, end)]);
  for (const cc of preservedCc) assert.ok(strings.cc.some((entry) => JSON.stringify(entry) === JSON.stringify(cc)));
  const fills = generated.filter((entry) => entry.velocity >= 56 && entry.start < end - 2);
  assert.deepEqual(fills.map((entry) => entry.start), [start + 2.6667, start + 3]);
  assert.ok(fills.every((entry) => Math.abs(entry.pitch - 69) > 2 && entry.start + entry.length <= start + 3.25));
  const pickup = generated.filter((entry) => entry.velocity >= 56 && entry.start >= end - 2);
  assert.equal(pickup.length, 3);
  const next = parseChordSymbol(blueprint.sections[2].harmony_progression[0]);
  assert.ok([next.intervals[1], next.intervals[2]].some((tone) => (next.rootPc + tone) % 12 === pickup.at(-1)!.pitch % 12));
  assert.ok(pickup.every((entry, index) => !index || Math.abs(entry.pitch - pickup[index - 1]!.pitch) === 1));
  assert.deepEqual(state.tracks.filter((track) => track.track_id !== 'strings')
    .map((track) => [track.track_id, track.notes, track.cc]), untouched);
  const expression = strings.cc.filter((entry) => entry.controller === 11 && entry.channel === 0 && entry.beat >= start && entry.beat < end);
  assert.deepEqual(expression.map((entry) => entry.value), [55, 78, 52]);
  await svc.invoke('music_arrange', { action: 'edit_midi', track_id: 'lead', notes: [note(72, end - 2, 2)] });
  const count = calls.length;
  assert.deepEqual(await svc.invoke('music_arrange', request), { ...result, idempotent_replay: true });
  assert.equal(calls.length, count);
  await assert.rejects(svc.invoke('music_arrange', { ...request, section_id: 'head_a2' }), hasCode('operation_id_payload_mismatch'));
  await assert.rejects(svc.invoke('music_arrange', { ...request, expected_revision: state.revision }), hasCode('operation_id_payload_mismatch'));
  const revised = await svc.invoke('music_batch', {
    steps: [{ op: 'music_arrange', ...request, operation_id: 'glue-after-lead', expected_revision: state.revision }],
  });
  assert.equal(revised.partial_failure, false);
  assert.ok(!strings.notes.some((entry) => entry.start >= end - 2 && entry.start < end && entry.velocity >= 56));
});

test('I10 glue empty Lead degrades gracefully and missing strings or inactive sections are no-ops', async (t) => {
  const { svc, state } = await mockEngine(t);
  await svc.invoke('music_arrange', { ...setup, roles: jazzRoles, section_overrides: {
    head_a2: { active_roles: ['drums', 'bass', 'harmony', 'lead'] },
  } });
  const strings = state.tracks.find((track) => track.track_id === 'strings')!;
  const emptyLead = await svc.invoke('music_arrange', {
    ...glue, expected_revision: state.revision, operation_id: 'glue-empty-lead',
  });
  assert.equal(emptyLead.effective_track_ids[0], strings.track_id);
  assert.equal(strings.notes.filter((entry) => entry.velocity <= 56).length, 16);
  assert.equal(strings.notes.filter((entry) => entry.velocity > 56).length, 3);
  assert.ok(strings.notes.filter((entry) => entry.velocity > 56).every((entry) => entry.start >= 46));
  const revision = state.revision;
  for (const section_id of ['intro', 'head_a2']) {
    const inactive = await svc.invoke('music_arrange', { ...glue, section_id, expected_revision: revision, operation_id: section_id });
    assert.equal(inactive.no_op_reason, 'strings_role_inactive_in_target_range');
    assert.equal(inactive.total_notes_written, 0);
    assert.equal(inactive.source_revision, revision);
    assert.equal(state.revision, revision);
  }
  const noStrings = await mockEngine(t);
  await noStrings.svc.invoke('music_arrange', setup);
  const before = noStrings.state.revision;
  const result = await noStrings.svc.invoke('music_arrange', {
    ...glue, expected_revision: before, operation_id: 'glue-no-strings',
  });
  assert.equal(result.total_notes_written, 0);
  assert.equal(result.no_op_reason, 'no_strings_track');
  assert.equal(noStrings.state.revision, before);
});

test('I10 glue guides use chord tones for major, minor, sus and power chords', async (t) => {
  const svc = await service(t);
  const { blueprint } = await svc.invoke('music_style', {
    action: 'blueprint', style_id: 'jazz_swing', arranger_id: 'jazz_combo', roles: jazzRoles,
  });
  const section = blueprint.sections[1];
  section.harmony_progression = ['C', 'Cm', 'Csus4', 'Csus2', 'C5', 'C7', 'Cmaj7', 'Cdim7'];
  const recipe = (await new ArrangerRegistry().get('jazz_combo')).planGlue(blueprint, [
    { role: 'strings', track_id: 'strings', channel: 2 },
  ], [], { start: 17, end: 47 });
  const notes = recipe.tracks[0]!.notes;
  assert.deepEqual([...new Set(notes.map((entry) => entry.start))], [17, 20, 24, 28, 32, 36, 40, 44]);
  assert.deepEqual([17, 20, 24, 28, 32, 36, 40, 44].map((beat) =>
    notes.filter((entry) => entry.start === beat).map((entry) => entry.pitch % 12).sort((a, b) => a - b)),
    [[4, 7], [3, 7], [5, 7], [2, 7], [0, 7], [4, 10], [4, 11], [3, 9]]);
  assert.ok(notes.every((entry) => entry.velocity >= 42 && entry.velocity <= 56 && entry.channel === 2 &&
    entry.start + entry.length <= 47));
});

test('I10 glue fits a swung response into an off-grid 1.5-beat Lead rest', async (t) => {
  const { svc, state } = await mockEngine(t);
  await svc.invoke('music_arrange', { ...setup, roles: jazzRoles });
  const lead = state.tracks.find((track) => track.track_id === 'lead')!;
  lead.notes = [note(68, 16, 0.5), note(73, 18, 30)];
  await svc.invoke('music_arrange', { ...glue, expected_revision: state.revision, operation_id: 'off-grid-rest' });
  const strings = state.tracks.find((track) => track.track_id === 'strings')!;
  const response = strings.notes.filter((entry) => entry.velocity > 56);
  assert.deepEqual(response.map((entry) => entry.start), [16.75, 16.75 + 0.6667]);
  assert.ok(response.every((entry) => entry.start + entry.length <= 17.75 && Math.abs(entry.pitch - 68) > 2));
});

test('I10 glue requires readable Lead and a verified strings baseline before writes', async (t) => {
  const { svc, state, calls } = await mockEngine(t);
  await svc.invoke('music_arrange', { ...setup, roles: jazzRoles });
  const lead = state.tracks.find((track) => track.track_id === 'lead')!;
  const strings = state.tracks.find((track) => track.track_id === 'strings')!;
  const request = { ...glue, expected_revision: state.revision };
  lead.note_count = 1;
  calls.length = 0;
  await assert.rejects(svc.invoke('music_arrange', { ...request, operation_id: 'lead-unreadable' }),
    hasCode('arranger_glue_lead_readback_unavailable'));
  lead.note_count = 0;
  strings.midi_region_count = 2;
  await assert.rejects(svc.invoke('music_arrange', { ...request, operation_id: 'strings-multi-region' }),
    hasCode('apply_arranger_stage_unsupported_region_layout'));
  assert.deepEqual(calls.map(({ op }) => op), ['session_summary', 'session_summary']);
  assert.equal(state.revision, request.expected_revision);
});

test('I10 glue reports verified rollback and uncertainty when restoring strings fails', async (t) => {
  for (const restoreWorks of [true, false]) {
    const { svc, state, calls, apply, setHandler } = await mockEngine(t);
    await svc.invoke('music_arrange', { ...setup, roles: jazzRoles });
    const strings = state.tracks.find((track) => track.track_id === 'strings')!;
    const originalNotes = [note(60, 16)];
    const originalCc = [cc11(17, 91)];
    strings.notes = structuredClone(originalNotes);
    strings.cc = structuredClone(originalCc);
    let replaced = false;
    setHandler((op, body) => {
      if (op === 'midi_range_replace' && !replaced) {
        apply(op, body);
        replaced = true;
        throw new IntegrationError('uncertain', 'write_timeout');
      }
      if (op === 'midi_range_replace' && !restoreWorks) throw new IntegrationError('uncertain', 'restore_timeout');
      return apply(op, body);
    });
    const request = { ...glue, expected_revision: state.revision, operation_id: 'glue-rollback' };
    const outcome = await svc.invoke('music_arrange', request).catch((error) => svc.errorResponse(error));
    assert.equal(outcome.details.rollback_status, restoreWorks ? 'rolled_back' : 'uncertain');
    assert.equal(outcome.error_category, restoreWorks ? 'partial_failure' : 'uncertain');
    assert.equal(outcome.details.source_revision, request.expected_revision);
    assert.deepEqual(outcome.details.tracks.map((entry: any) => [entry.track_id, entry.rollback_attempted, entry.baseline_verified]),
      [['strings', true, restoreWorks]]);
    if (restoreWorks) {
      assert.deepEqual(strings.notes, originalNotes);
      assert.deepEqual(strings.cc, originalCc);
    } else {
      assert.notDeepEqual(strings.cc, originalCc);
    }
    const count = calls.length;
    assert.deepEqual(await svc.invoke('music_arrange', request).catch((error) => svc.errorResponse(error)), outcome);
    assert.equal(calls.length, count);
  }
});

test('I10 arranger preflights every region and verifies rollback or reports uncertain per track', async (t) => {
  for (const restoreWorks of [true, false]) {
    const { svc, calls, state, apply, setHandler } = await mockEngine(t);
    await svc.invoke('music_arrange', setup);
    const harmony = state.tracks.find((track) => track.track_id === 'harmony')!;
    const bass = state.tracks.find((track) => track.track_id === 'bass')!;
    bass.notes = [note(45, 16)];
    harmony.midi_region_count = 2;
    calls.length = 0;
    const req = { ...stage, expected_revision: state.revision, operation_id: 'failure' };
    await assert.rejects(svc.invoke('music_arrange', { ...req, operation_id: 'preflight' }),
      hasCode('apply_arranger_stage_unsupported_region_layout'));
    assert.deepEqual(calls.map(({ op }) => op), ['session_summary']);
    harmony.midi_region_count = 1;
    let failed = false;
    setHandler((op, body) => {
      if (op === 'midi_range_replace' && body.track_id === 'drums' && !failed) {
        apply(op, body);
        failed = true;
        throw new IntegrationError('uncertain', 'write_timeout');
      }
      if (op === 'midi_range_replace' && body.track_id === 'bass' && failed && !restoreWorks) {
        throw new IntegrationError('uncertain', 'restore_timeout');
      }
      return apply(op, body);
    });
    const outcome = await svc.invoke('music_arrange', req).catch((error) => svc.errorResponse(error));
    assert.equal(outcome.details.rollback_status, restoreWorks ? 'rolled_back' : 'uncertain');
    assert.equal(outcome.error_category, restoreWorks ? 'partial_failure' : 'uncertain');
    assert.match(outcome.recovery_hint, /session_summary/);
    assert.deepEqual(outcome.details.tracks.map((tr: any) => [tr.track_id, tr.write_attempted, tr.baseline_verified]), [
      ['bass', true, restoreWorks], ['drums', true, true], ['harmony', false, true],
    ]);
    assert.deepEqual(state.tracks.find((track) => track.track_id === 'drums')!.notes, []);
    const callCount = calls.length;
    assert.deepEqual(await svc.invoke('music_arrange', req).catch((error) => svc.errorResponse(error)), outcome);
    assert.equal(calls.length, callCount);
  }
});

test('I10 arranger detects an acknowledged write with missing MIDI data', async (t) => {
  const { svc, state, apply, setHandler } = await mockEngine(t);
  await svc.invoke('music_arrange', setup);
  setHandler((op, body) => apply(op, op === 'midi_range_replace' && body.track_id === 'harmony'
    ? { ...body, notes: [] } : body));
  const outcome = await svc.invoke('music_arrange', { ...stage, expected_revision: state.revision, operation_id: 'readback' })
    .catch((error) => svc.errorResponse(error));
  assert.equal(outcome.details.cause.error_code, 'arranger_write_readback_mismatch');
  assert.equal(outcome.details.rollback_status, 'rolled_back');
  assert.deepEqual(outcome.details.tracks.map((tr: any) => tr.write_verified), [true, true, false]);
});

test('I10 Lead audit detects transposed repetitions, missing register contrast, and lack of phrasing gaps', async (t) => {
  const { svc, state } = await mockEngine(t);
  await svc.invoke('music_arrange', setup);
  const lead = state.tracks.find((track) => track.track_id === 'lead')!;
  lead.name = 'Unlabelled';
  const sections: FormAuditSectionInput[] = [
    { id: 'intro', name: 'Intro', start_bar: 0, end_bar: 2, melody_directive: { melody_mode: 'tacet_rest' } },
    { id: 'head', name: 'Head', start_bar: 2, end_bar: 6, melody_directive: { melody_mode: 'new_theme', register_band: 'mid' } },
    { id: 'solo', name: 'Solo', start_bar: 6, end_bar: 10, melody_directive: { melody_mode: 'improvised_solo', register_band: 'high' } },
  ];
  lead.notes = [note(70, 7.5, 0.75)];
  for (let bar = 2; bar < 10; bar += 1) {
    lead.notes.push(note(68 + bar % 4, bar * 4, 2), note(70 + bar % 4, bar * 4 + 2, 2));
  }
  const result = await svc.invoke('music_analyze', { mode: 'form_audit', sections });
  for (const code of ['monotonous_lead_melody', 'missing_lead_register_contrast', 'lead_no_breathing_phrases']) {
    const flag = result.diagnostic_flags.find((item: any) => item.code === code);
    assert.equal(flag?.evidence_layer, 'heuristic');
    assert.equal(flag?.track_id, 'lead');
    assert.ok(flag?.section_ids.length && Object.keys(flag.observations).length && Object.keys(flag.thresholds).length);
  }
  assert.equal(result.lead_checks.filter((item: any) => item.status === 'not_applicable' && item.reason === 'tacet_rest').length, 3);
  lead.notes = lead.notes.map((n) => n.start >= 24
    ? { ...n, pitch: n.pitch + 12, length: 1, start: n.start + (n.start % 3) * 0.125 } : n);
  const improved = await svc.invoke('music_analyze', { mode: 'form_audit', sections });
  assert.ok(!improved.flag_codes.includes('missing_lead_register_contrast'));
  assert.equal(improved.lead_checks.find((item: any) => item.code === 'lead_no_breathing_phrases' &&
    item.section_ids[0] === 'solo')?.status, 'passed');
  assert.equal(improved.lead_checks.find((item: any) => item.code === 'monotonous_lead_melody' &&
    item.section_ids[0] === 'solo')?.status, 'passed');
  state.tracks = [];
  const noLead = await svc.invoke('music_analyze', { mode: 'form_audit', sections });
  assert.ok(noLead.lead_checks.every((item: any) => item.status === 'not_applicable' && item.reason === 'no_lead_track'));
});

test('I10 boundary audit uses local attacks, sounding intersections, and directional CC11 per track and channel', () => {
  const notes = [
    note(60, 0, 8, 48), note(60, 8, 4, 48), note(60, 12, 4, 48),
    ...Array.from({ length: 32 }, (_, i) => note(65, 16 + i * 0.5, 0.4, 108)),
  ];
  const sections = [{ name: 'A', start_bar: 0, end_bar: 4 }, { name: 'B', start_bar: 4, end_bar: 8 }];
  const track: TrackSummary = { kind: 'midi', track_id: 'piano', notes, cc: [] };
  const summary: SessionSummary = { timeline, session_id: 'test', revision: 0, dirty: false, tracks: [track] };
  const flagged = () => analyzeFormAudit(summary, { sections }).flag_codes.includes('abrupt_section_boundary');
  assert.equal(flagged(), true);
  track.cc = [cc11(13, 30), cc11(14, 58), cc11(15, 80)];
  assert.equal(flagged(), false);
  track.cc = [cc11(13, 80), cc11(14, 58), cc11(15, 30)];
  assert.equal(flagged(), true);
  track.cc = [cc11(13, 30), cc11(15, 80, 1)];
  assert.equal(flagged(), true);
  track.cc = [cc11(13, 30), cc11(14, 80), cc11(15, 32)];
  assert.equal(flagged(), true);
  track.cc = [cc11(1, 30), cc11(4, 80)];
  assert.equal(flagged(), true);
  track.notes = [...notes, note(55, 10, 8, 48)];
  assert.equal(flagged(), false);
  track.notes = [...notes.filter((n) => n.start !== 8 && n.start !== 12), note(60, 8, 8, 48)];
  assert.equal(flagged(), true, 'a note starting before the local window fills the gap up to the boundary');
  track.notes = notes.map((n) => n.start === 12 ? { ...n, length: 2 } : n);
  assert.equal(flagged(), false, 'a real two-beat break before the section softens the boundary');
  track.notes = [...notes.filter((n) => n.start < 12 || n.start >= 16), ...notes.filter((n) => n.start >= 16 && n.start < 20)
    .map((n) => ({ ...n, start: n.start - 4 }))];
  assert.equal(flagged(), false, 'matching energy near the boundary overrides the whole-section difference');
});

test('I10 real Engine reads back jazz accompaniment and glue with the same MCP tool names', async (t) => {
  const svc = await service(t);
  await svc.start();
  t.after(() => svc.adapter.close());
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.equal(ALL_TOOL_NAMES.length, 27);
  await svc.invoke('music_project', { action: 'create', name: 'I10 Jazz' });
  const { tracks, arranger_meta } = await svc.invoke('music_arrange', { ...setup, roles: jazzRoles });
  assert.equal(arranger_meta.arranger_id, 'jazz_combo');
  const lead = tracks.find((track: any) => track.role === 'lead');
  await svc.invoke('music_arrange', { action: 'edit_midi', track_id: lead.track_id, notes: [note(73, 16)] });
  const arranged = await svc.invoke('music_arrange', { ...stage, expected_revision: svc.adapter.getRevision(), operation_id: 'real-jazz' });
  assert.equal(arranged.tracks_updated.length, 3);
  assert.ok(!arranged.effective_track_ids.includes(lead.track_id));
  const second = await svc.invoke('music_arrange', {
    ...stage, section_id: 'head_a2', expected_revision: svc.adapter.getRevision(), operation_id: 'real-jazz-a2',
  });
  assert.equal(second.tracks_updated.length, 3);
  const strings = tracks.find((track: any) => track.role === 'strings');
  await svc.invoke('music_arrange', { action: 'edit_midi', track_id: strings.track_id, cc: [cc11(15, 44), cc11(18, 90), cc11(48, 64)] });
  const glued = await svc.invoke('music_arrange', { ...glue, expected_revision: svc.adapter.getRevision(), operation_id: 'real-glue' });
  assert.deepEqual(glued.effective_track_ids, [strings.track_id]);
  assert.ok(glued.total_notes_written > 0);
  const sum = await svc.invoke('music_session_summary', { include_notes: true });
  assert.deepEqual(sum.tracks.find((track: any) => track.track_id === lead.track_id).notes.map((n: Note) => n.pitch), [73]);
  const harmony = tracks.find((track: any) => track.role === 'harmony');
  const pedal = sum.tracks.find((track: any) => track.track_id === harmony.track_id).cc.filter((event: ControlChange) => event.controller === 64);
  assert.equal(pedal.filter((event: ControlChange) => event.beat < 48).at(-1).value, 0);
  assert.equal(pedal.at(-1).value, 0);
  const expression = sum.tracks.find((track: any) => track.track_id === strings.track_id).cc.filter((event: ControlChange) => event.controller === 11);
  assert.deepEqual(expression.map((event: ControlChange) => event.value), [44, 55, 78, 52, 64]);
  assert.equal(expression.at(-1).beat, 48);
  const audit = await svc.invoke('music_analyze', { mode: 'form_audit' });
  assert.equal(audit.section_count, 7);
});
