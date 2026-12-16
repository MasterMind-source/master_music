import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { TestContext } from 'node:test';
import { ArrangerLibrary, ArrangerRegistry, validateArrangerPatternSpec }
  from '../packages/core/arranger-engine.js';
import { extractArrangerPatternFromMidi } from '../packages/core/arranger-learner.js';
import { ControlChange, IntegrationError, Note } from '../packages/core/contracts.js';
import { encodeMidiBuffer, EncodeMidiTrackInput } from '../packages/core/midi-io.js';
import { parseChordSymbol } from '../packages/core/music-transforms.js';
import { BUILTIN_STYLES, generateStyleBlueprint, StyleBlueprint } from '../packages/core/style-engine.js';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
const meters = [{ numerator: 4, denominator: 4 }, { numerator: 3, denominator: 4 }, { numerator: 6, denominator: 8 }];
const roles = ['drums', 'bass', 'harmony', 'strings', 'lead'];
const hasCode = (code: string) => (error: unknown) => error instanceof IntegrationError && error.code === code;
const note = (pitch: number, start: number, length: number, velocity = 75): Note => ({ pitch, start, length, velocity });

function patternInput() {
  const tier = {
    harmony: { mode: 'block_comp', onset_steps: [0, 6], gate: 0.5 },
    bass: { mode: 'root_fifth' },
    drums: { mode: 'pattern_grid', hits: [{ step: 0, pitch: 36, velocity: 72 }] },
  };
  return {
    schema_version: 1, arranger_id: 'my_arranger', name: 'My Arranger', description: 'Test arrangement',
    source: 'user_saved', builtin: false, tags: ['acoustic'], supported_styles: ['*'], supported_forms: ['*'],
    energy_tiers: { low_max: 0.4, mid_max: 0.7 }, accompaniment: { low: tier, mid: tier, high: tier },
    glue: { bed_mode: 'guide_tones', response_mode: 'lyrical_counter_fill', pickup_mode: 'diatonic_swell' },
  };
}

async function workspace(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i11-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

function sampleMidi(meter = meters[0]!) {
  const bpb = meter.numerator * (4 / meter.denominator);
  const tracks: EncodeMidiTrackInput[] = [
    { name: 'Reference Bass', program: 32, notes: [] },
    { name: 'Guitar Layers', program: 25, notes: [] },
    { name: 'Layer 3', program: 49, notes: [], cc: [] },
    { name: 'Unlabelled Soloist', program: 24, notes: [] },
    { name: 'Reference Drums', channel: 9, notes: [] },
  ];
  const roots = [0, 5, 7, 0, 0, 5, 7, 0, 0];
  roots.forEach((root, bar) => {
    const start = bar * bpb;
    const repetitions = Math.floor(bar / 3) + 1;
    const velocity = 45 + repetitions * 14;
    tracks[2]!.notes.push(note(60 + root + 4, start, bpb * 0.9, 54));
    tracks[2]!.cc!.push({ controller: 11, beat: start, value: 45 }, { controller: 11, beat: start + bpb / 2, value: 88 },
      { controller: 11, beat: start + bpb - 0.125, value: 52 });
    tracks[3]!.notes.push(note(76 + root, start, 0.5));
    for (let index = 0; index < repetitions; index += 1) {
      const attack = start + index * 0.75;
      tracks[0]!.notes.push(note(36 + root + (index === 1 ? 7 : 0), attack, 0.625, velocity));
      tracks[1]!.notes.push(...[0, 4, 7].map((interval) => note(48 + root + interval, attack, 0.5, velocity)));
      if (repetitions > 1) tracks[4]!.notes.push(note(index === 1 ? 38 : 36, attack, 0.125, velocity));
    }
  });
  return encodeMidiBuffer({ ...meter, bpm: 100, tracks });
}

test('I11 arranger pattern validation defines defaults and rejects invalid roles, ranges, meter, and patterns', () => {
  const base = patternInput();
  const valid = validateArrangerPatternSpec(base);
  assert.deepEqual(valid.supported_meters, []);
  assert.deepEqual(valid.glue_roles, ['strings']);
  assert.deepEqual(valid.glue_pitch_range, [57, 72]);
  assert.deepEqual(valid.glue_cc_controllers, [11]);
  for (const fields of [
    { schema_version: 2 }, { arranger_id: '../invalid' }, { builtin: true },
    { glue_roles: [] }, { glue_roles: ['strings', 'bass'] }, { glue_roles: ['drums'] }, { glue_roles: ['harmony'] },
    { glue_roles: ['lead'] }, { glue_roles: ['strings', 'strings'] },
    { glue_pitch_range: [75, 55] }, { glue_pitch_range: [55, 128] }, { glue_cc_controllers: [11, -1] }, { glue_cc_controllers: [11, 11] },
    { supported_meters: [{ numerator: 0, denominator: 4 }] }, { supported_meters: [{ numerator: 6, denominator: 7 }] },
    { energy_tiers: { low_max: 0, mid_max: 0.7 } }, { energy_tiers: { low_max: 0.7, mid_max: 0.7 } },
    { energy_tiers: { low_max: 0.4, mid_max: 1 } }, { glue: { ...base.glue, pickup_mode: 'unrecognized' } },
    { supported_meters: meters, glue: { ...base.glue, onset_steps: [12] } },
    { glue: { ...base.glue, onset_steps: [6, 0] } },
    { accompaniment: { ...base.accompaniment, low: { ...base.accompaniment.low, harmony: { mode: 'block_comp', pitch_range: [54, 66] } } } },
    { accompaniment: { ...base.accompaniment, low: { ...base.accompaniment.low, drums: { mode: 'pattern_grid' } } } },
  ]) assert.throws(() => validateArrangerPatternSpec({ ...base, ...fields }), hasCode('invalid_arranger_pattern_spec'), JSON.stringify(fields));
});

test('I11 built-in patterns render cross-bar harmony and glue in 4/4, 3/4, and compound 6/8', async () => {
  const registry = new ArrangerRegistry();
  const arranger = await registry.get('light_orchestral');
  const profile = BUILTIN_STYLES.find((style) => style.style_id === 'light_orchestral')!;
  const tracks = roles.map((role) => ({ role, track_id: role, channel: role === 'drums' ? 9 : 0 }));
  for (const meter of meters) {
    const bpb = meter.numerator * (4 / meter.denominator);
    const blueprint = generateStyleBlueprint(profile, { meter, total_bars: 8 });
    blueprint.sections = [{
      ...blueprint.sections[0]!, id: 'phrase', role: 'chorus', start_bar: 0, end_bar: 2, active_roles: roles, energy_target: 0.9,
      harmony_progression: ['Dm', 'Ab'],
    }, { ...blueprint.sections[0]!, id: 'next', start_bar: 2, end_bar: 8, active_roles: roles, harmony_progression: ['G'] }];
    const range = { start: 0, end: 2 * bpb };
    const recipe = arranger.planAccompaniment(blueprint, tracks, range);
    assert.deepEqual(recipe.section_ids, ['phrase']);
    assert.deepEqual(recipe.tracks.map((track) => track.track_id), ['drums', 'bass', 'harmony']);
    const bass = recipe.tracks.find((track) => track.track_id === 'bass')!.notes;
    assert.ok(bass.some((event) => event.start === bpb && event.pitch % 12 === 8));
    assert.ok(recipe.tracks.find((track) => track.track_id === 'harmony')!.notes.every((event) => event.pitch >= 55));
    const percussion = recipe.tracks[0]!.notes;
    const accents = meter.denominator === 8 ? [0, 1.5] : meter.numerator === 3 ? [0] : [0, 2];
    assert.deepEqual(percussion.map((event) => event.start), [...accents, ...accents.map((offset) => bpb + offset)]);
    const glue = arranger.planGlue(blueprint, tracks, [note(82, 0, 0.875)], range);
    assert.deepEqual(glue.tracks.map((track) => track.track_id), ['strings']);
    assert.ok(glue.tracks[0]!.notes.some((event) => event.start === bpb));
    assert.ok(glue.tracks[0]!.notes.some((event) => event.start === range.end - Math.min(2, bpb / 2) && event.velocity >= 53));
    assert.ok(recipe.tracks.concat(glue.tracks).every((track) => track.notes.every((event) => event.start >= 0 && event.start + event.length <= range.end)));
    assert.deepEqual(glue.tracks[0]!.cc?.map((event) => event.value), [76, 108, 84]);
    assert.deepEqual(arranger.planGlue(blueprint, tracks, [note(82, 0, 0.875)], range), glue);
  }
});

test('I11 folk fingerpicking lets strings ring and orchestral dynamics follow section energy', async () => {
  const registry = new ArrangerRegistry();
  const tracks = roles.map((role) => ({ role, track_id: role, channel: role === 'drums' ? 9 : 0 }));
  const sections = [
    { id: 'intro', role: 'intro', start_bar: 0, end_bar: 2, energy_target: 0.3, harmony_progression: ['G', 'D'] },
    { id: 'verse_1', role: 'verse', start_bar: 2, end_bar: 4, energy_target: 0.36, harmony_progression: ['Em', 'C'] },
    { id: 'pre_chorus', role: 'pre_chorus', start_bar: 4, end_bar: 6, energy_target: 0.65, harmony_progression: ['Am', 'D'] },
    { id: 'chorus', role: 'chorus', start_bar: 6, end_bar: 8, energy_target: 0.9, harmony_progression: ['G', 'C'] },
    { id: 'outro', role: 'outro', start_bar: 8, end_bar: 10, energy_target: 0.3, harmony_progression: ['C', 'G'] },
  ] satisfies Array<Pick<StyleBlueprint['sections'][number], 'id' | 'role' | 'start_bar' | 'end_bar' | 'energy_target' | 'harmony_progression'>>;

  const folk = await registry.get('acoustic_folk');
  const folkProfile = BUILTIN_STYLES.find((style) => style.style_id === 'acoustic_folk')!;
  const folkBlueprint = generateStyleBlueprint(folkProfile, { total_bars: 10 });
  folkBlueprint.sections = sections.map((section) => ({ ...folkBlueprint.sections[0]!, ...section, active_roles: roles }));
  const enhancedFolk = folk.enhanceBlueprint(folkBlueprint);
  assert.ok(!enhancedFolk.sections[0]!.active_roles.includes('strings'));
  assert.ok(!enhancedFolk.sections[1]!.active_roles.includes('strings'));
  assert.ok(enhancedFolk.sections.slice(2).every((section) => section.active_roles.includes('strings')));
  assert.ok(folk.enhanceBlueprint(folkBlueprint, { intro: { active_roles: roles } }).sections[0]!.active_roles.includes('strings'));
  assert.equal(folkBlueprint.bpm, 78);
  assert.deepEqual(folkProfile.bpm_range, [70, 96]);
  const folkRecipe = folk.planAccompaniment(enhancedFolk, tracks, { start: 0, end: 40 });
  const folkHarmony = folkRecipe.tracks.find((track) => track.track_id === 'harmony')!.notes.filter((event) => event.start < 24);
  assert.equal(folkHarmony.length, 48);
  assert.ok(folkHarmony.reduce((sum, event) => sum + event.length, 0) / folkHarmony.length > 1);
  assert.ok(folkHarmony.every((event) => event.pitch >= 55 && event.pitch <= 76));
  assert.ok(folkHarmony.some((event) => folkHarmony.some((other) => other !== event && other.pitch !== event.pitch &&
    other.start > event.start && other.start < event.start + event.length)));
  const folkDrums = folkRecipe.tracks.find((track) => track.track_id === 'drums')!.notes;
  assert.deepEqual(folkDrums.map(({ pitch }) => pitch), [36, 37, 36, 37]);
  assert.ok(folkDrums.every(({ start }) => start >= 24 && start < 32));
  for (const meter of meters) {
    const bpb = meter.numerator * (4 / meter.denominator);
    const blueprint = { ...enhancedFolk, meter };
    const range = { start: 0, end: bpb };
    const recipe = folk.planAccompaniment(blueprint, tracks, range);
    const plucks = recipe.tracks.find((track) => track.track_id === 'harmony')!.notes;
    const order = bpb === 4 ? [55, 62, 67, 62, 71, 67, 62, 67] : [55, 62, 67, 62, 67, 62];
    assert.deepEqual(plucks.map(({ pitch }) => pitch), order);
    assert.ok(plucks[0]!.velocity - plucks[2]!.velocity >= 6);
    assert.ok(plucks[1]!.start > 0.5 && plucks[1]!.start <= 0.512);
    assert.equal(plucks[0]!.length, bpb);
    assert.deepEqual(folk.planAccompaniment(blueprint, tracks, range), recipe);
    const partial = { start: 0.3, end: 1.4 };
    const clipped = folk.planAccompaniment(blueprint, tracks, partial).tracks.find((track) => track.track_id === 'harmony')!.notes;
    assert.equal(clipped.length, 2);
    assert.ok(clipped.every(({ start, length }) => start >= partial.start && start + length <= partial.end));
  }

  const orchestral = await registry.get('light_orchestral');
  const orchestralProfile = BUILTIN_STYLES.find((style) => style.style_id === 'light_orchestral')!;
  const orchestralBlueprint = generateStyleBlueprint(orchestralProfile, { total_bars: 10 });
  orchestralBlueprint.sections = sections.map((section) => ({ ...orchestralBlueprint.sections[0]!, ...section,
    active_roles: section.role === 'intro' ? ['harmony', 'strings'] : roles }));
  const enhancedOrchestral = orchestral.enhanceBlueprint(orchestralBlueprint);
  assert.ok(!enhancedOrchestral.sections[0]!.active_roles.includes('strings'));
  assert.deepEqual(enhancedOrchestral.sections[0]!.active_roles, ['harmony', 'bass']);
  const orchestralRecipe = orchestral.planAccompaniment(enhancedOrchestral, tracks, { start: 0, end: 40 });
  const velocityFor = (trackId: string, start: number, end: number) => orchestralRecipe.tracks
    .find((track) => track.track_id === trackId)!.notes.filter((event) => event.start >= start && event.start < end)
    .reduce((sum, event, _, events) => sum + event.velocity / events.length, 0);
  const verseVelocity = velocityFor('harmony', 8, 16);
  const chorusVelocity = velocityFor('harmony', 24, 32);
  assert.ok(chorusVelocity - verseVelocity >= 25);
  assert.ok(velocityFor('bass', 24, 32) - velocityFor('bass', 8, 16) >= 25);
  const orchestralGlue = orchestral.planGlue(enhancedOrchestral, tracks, [], { start: 0, end: 40 });
  const expression = orchestralGlue.tracks[0]!.cc!;
  const valuesFor = (start: number, end: number) => expression.filter((event) => event.beat >= start && event.beat < end)
    .map((event) => event.value);
  assert.deepEqual(valuesFor(8, 16), [38, 52, 36]);
  assert.deepEqual(valuesFor(16, 24), [46, 86, 84]);
  assert.deepEqual(valuesFor(24, 32), [76, 108, 84]);
  assert.deepEqual(valuesFor(32, 40), [66, 46, 28]);
  assert.ok(valuesFor(0, 8).length === 0);
});

test('I11 learns let-ring staggered guitar notes as fingerpick_arp', async (t) => {
  const root = await workspace(t);
  const svc = new MusicService({ binary, workspace: root });
  const phrase = [note(55, 0, 2.25), note(74, 0, 2.25), note(62, 0.5, 2.25), note(67, 1, 2.25),
    note(71, 1.5, 2), note(64, 1.5, 2), note(59, 2, 1.75)];
  const guitar = Array.from({ length: 8 }, (_, bar) => phrase.map((event) => ({ ...event, start: bar * 4 + event.start }))).flat();
  const midi = encodeMidiBuffer({ bpm: 78, tracks: [
    { name: 'Guitar Fingerpicking', program: 24, notes: guitar },
    { name: 'Bass', program: 32, notes: Array.from({ length: 8 }, (_, bar) => note(43, bar * 4, 3.5)) },
  ] });
  await fs.writeFile(path.join(root, 'fingerpicking.mid'), midi);
  const learned = await svc.invoke('music_style', { action: 'learn_arranger', reference_path: 'fingerpicking.mid' });
  const harmony = learned.spec.accompaniment.low.harmony;
  assert.equal(harmony.mode, 'fingerpick_arp');
  assert.deepEqual(harmony.onset_steps, [0, 2, 4, 6, 8]);
  assert.ok(harmony.gate > 0.77);
});

test('I11 arranger library survives concurrent saves, reload, corruption, and builtin shadow attempts', async (t) => {
  const root = await workspace(t);
  const library = new ArrangerLibrary(root);
  const spec = validateArrangerPatternSpec(patternInput());
  const second = new ArrangerLibrary(root);
  await Promise.all([library.save(spec), second.save({ ...spec, arranger_id: 'alternate' })]);
  const reopened = new ArrangerLibrary(root);
  assert.deepEqual((await reopened.list()).map(({ arranger_id }) => arranger_id), ['my_arranger', 'alternate']);
  assert.deepEqual(await reopened.get(spec.arranger_id), spec);
  await assert.rejects(reopened.save(spec), hasCode('arranger_exists'));
  await reopened.save({ ...spec, name: 'Changed' }, true);
  assert.equal((await library.get(spec.arranger_id))?.name, 'Changed');
  for (const id of ['acoustic_folk', 'light_orchestral', 'jazz_combo']) {
    await assert.rejects(library.save({ ...spec, arranger_id: id }, true), hasCode('builtin_arranger_protected'));
    await assert.rejects(library.delete(id), hasCode('builtin_arranger_protected'));
  }
  assert.deepEqual(await second.delete('alternate'), { removed: true, arranger_id: 'alternate' });
  const file = path.join(root, 'arrangers', 'library.json');
  await fs.writeFile(file, '{ broken');
  assert.deepEqual(await library.list(), []);
  assert.ok((await fs.readdir(path.dirname(file))).some((name) => name.startsWith('library.json.corrupt.')));
  await library.save(spec);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).schema_version, 1);
  await fs.writeFile(file, JSON.stringify({ schema_version: 1, arrangers: [{ ...spec, glue_roles: ['lead'] }] }));
  assert.deepEqual(await library.list(), []);
  const registry = new ArrangerRegistry(root);
  assert.equal((await registry.get('jazz_combo')).source, 'builtin');
});

test('I11 learns role overrides, per-meter tier patterns, and expression, with a low-confidence save gate', async (t) => {
  const root = await workspace(t);
  const svc = new MusicService({ binary, workspace: root });
  const sample = sampleMidi(meters[2]);
  await fs.writeFile(path.join(root, 'reference.mid'), sample);
  const overrides = { 'Guitar Layers': 'harmony', '3': 'lead' } as const;
  const learned = extractArrangerPatternFromMidi(sample, { role_overrides: overrides });
  assert.equal(learned.confidence_level, 'high');
  assert.equal(learned.measured_bars, 9);
  assert.deepEqual(learned.spec.supported_meters, [meters[2]]);
  assert.equal(learned.track_roles[2]?.role, 'strings');
  assert.deepEqual(learned.track_roles.slice(1, 4).map((track) => [track.role, track.source]),
    [['harmony', 'override'], ['strings', 'program'], ['lead', 'override']]);
  assert.ok(learned.spec.accompaniment.low.harmony.pitch_range![0] >= 55);
  assert.equal(learned.spec.accompaniment.low.drums.mode, 'tacet');
  assert.equal(learned.spec.accompaniment.high.drums.mode, 'pattern_grid');
  assert.deepEqual(learned.spec.glue.expression, [45, 88, 52]);
  const sustained = extractArrangerPatternFromMidi(encodeMidiBuffer({ ...meters[1], bpm: 96, tracks: [
    { name: 'Bass', notes: [note(43, 0, 24)] }, { name: 'Guitar', notes: [note(55, 0, 24), note(59, 0, 24)] },
  ] }));
  assert.equal(sustained.measured_bars, 8);
  assert.equal(sustained.spec.accompaniment.low.harmony.mode, 'sustained_pad');
  assert.ok(sustained.degradation_flags.includes('uniform_energy_tiers'));
  const saved = await svc.invoke('music_style', { action: 'learn_arranger', reference_paths: ['reference.mid'],
    role_overrides: overrides, save_as: 'learned_acoustic' });
  assert.equal(saved.saved, true);
  const filter = await svc.invoke('music_style', { action: 'arranger_list', style_id: 'acoustic_folk', form_id: 'compact_6part' });
  assert.deepEqual(filter.arrangers.map((arranger: { arranger_id: string }) => arranger.arranger_id),
    ['acoustic_folk', 'learned_acoustic']);
  assert.deepEqual(filter.arrangers[1].glue_roles, ['strings']);
  const short = encodeMidiBuffer({ bpm: 100, tracks: [{ name: 'Something', notes: [note(80, 0, 0.5)] }] });
  await fs.writeFile(path.join(root, 'flat.mid'), short);
  const request = { action: 'learn_arranger', artifact: 'flat.mid', save_as: 'flat' };
  await assert.rejects(svc.invoke('music_style', request), hasCode('low_confidence_arranger_requires_review'));
  const forced = await svc.invoke('music_style', { ...request, allow_low_confidence_save: true });
  assert.equal(forced.saved, true);
  assert.deepEqual(forced.degradation_flags, ['uniform_energy_tiers', 'glue_inferred_default']);
  assert.deepEqual(forced.spec.accompaniment.low, forced.spec.accompaniment.high);
  assert.deepEqual(await svc.invoke('music_style', { action: 'arranger_delete', arranger_id: 'flat' }),
    { removed: true, arranger_id: 'flat' });
  await assert.rejects(svc.invoke('music_style', { action: 'arranger_get', arranger_id: 'flat' }), hasCode('arranger_not_found'));
  await assert.rejects(svc.invoke('music_style', { action: 'arranger_delete', arranger_id: 'jazz_combo' }), hasCode('builtin_arranger_protected'));
});

test('I11 custom glue roles enforce track selection and roll back only assigned MIDI CC pairs', async (t) => {
  const root = await workspace(t);
  const svc = new MusicService({ binary, workspace: root });
  const spec = validateArrangerPatternSpec({
    ...patternInput(), glue_roles: ['pad', 'counterline'], glue_pitch_range: [64, 77], glue_cc_controllers: [11, 74],
  });
  await svc.arrangers.save(spec);
  type Track = {
    track_id: string; kind: 'midi'; name: string; midi_region_count: number;
    notes: Note[]; cc: ControlChange[]; sound_binding?: { midi_channel: number };
  };
  const tracks: Track[] = [];
  let revision = 0;
  let writeFault = false;
  let writeCount = 0;
  svc.adapter.getSessionId = () => 'custom-glue';
  svc.adapter.supportsMixBusesV1 = () => true;
  svc.adapter.getRevision = () => revision;
  svc.adapter.call = async (op: string, body: any = {}) => {
    if (op === 'session_summary') return structuredClone({ session_id: 'custom-glue', revision, tracks, timeline: { bpm: 96, ...meters[0] } });
    revision += 1;
    if (op === 'track_create') {
      const track_id = body.name.toLowerCase();
      tracks.push({ track_id, name: body.name, kind: 'midi', midi_region_count: 1, notes: [], cc: [] });
      return { track_id };
    }
    const track = tracks.find((entry) => entry.track_id === body.track_id);
    if (op === 'sound_bind' && track) track.sound_binding = { midi_channel: 2 };
    if (op === 'midi_range_replace' && track) {
      track.notes = structuredClone(body.notes);
      if (body.cc) track.cc = structuredClone(body.cc);
      if (++writeCount === 1 && writeFault) throw new IntegrationError('uncertain', 'test_timed_out_write');
    }
    return {};
  };
  const setup = await svc.invoke('music_arrange', { action: 'setup_from_blueprint', style_id: 'acoustic_folk',
    form_id: 'compact_6part', arranger_id: spec.arranger_id, section_overrides: { intro: { active_roles: ['harmony'] } } });
  assert.deepEqual(setup.tracks.slice(-2).map((entry: { role: string }) => entry.role), ['pad', 'counterline']);
  const stage = { action: 'apply_arranger_stage', arranger_id: spec.arranger_id, stage: 'glue' };
  const silent = await svc.invoke('music_arrange', { ...stage, section_id: 'intro', expected_revision: revision, operation_id: 'inactive' });
  assert.equal(silent.no_op_reason, 'glue_role_inactive_in_target_range');
  const active = setup.blueprint.sections[1];
  const start = active.start_bar * 4;
  const pad = tracks.find((track) => track.track_id === 'pad')!;
  const keep = [{ controller: 1, channel: 2, beat: start + 0.25, value: 53 },
    { controller: 11, channel: 1, beat: start + 0.5, value: 42 }, { controller: 74, channel: 1, beat: start + 0.75, value: 55 }];
  const original = [...keep, { controller: 74, channel: 2, beat: start + 0.75, value: 65 },
    { controller: 11, channel: 2, beat: start + 1, value: 70 }];
  pad.cc = structuredClone(original);
  const request = { ...stage, section_id: active.id, expected_revision: revision };
  await assert.rejects(svc.invoke('music_arrange', { ...request, operation_id: 'invalid', track_ids: ['pad', 'lead'] }),
    hasCode('arranger_glue_track_role_mismatch'));
  writeFault = true;
  const failure = await svc.invoke('music_arrange', { ...request, operation_id: 'failed', track_ids: ['pad'] })
    .catch((error) => svc.errorResponse(error));
  assert.equal(failure.details.rollback_status, 'rolled_back');
  assert.deepEqual(pad.cc, original);
  assert.equal(pad.notes.length, 0);
  const applied = await svc.invoke('music_arrange', { ...request, expected_revision: revision,
    operation_id: 'restored', track_ids: ['pad'], exclude_roles: ['counterline'] });
  assert.deepEqual(applied.effective_track_ids, ['pad']);
  assert.ok(pad.notes.length > 0 && pad.notes.every((event) => event.channel === 2 && event.pitch >= 64 && event.pitch <= 77));
  assert.deepEqual(pad.cc.filter((event) => event.channel !== 2 || event.controller === 1), keep);
  assert.deepEqual(pad.cc.filter((event) => event.channel === 2 && event.controller === 11).map((event) => event.value), [46, 60, 44]);
  assert.ok(!pad.cc.some((event) => event.controller === 74 && event.channel === 2));
});

test('I11 real Engine renders both builtins and transfers a learned MIDI recipe to a new progression', async (t) => {
  const root = await workspace(t);
  const svc = new MusicService({ binary, workspace: root });
  t.after(() => svc.adapter.close());
  await svc.start();
  assert.equal(V2_TOOL_NAMES.length, 10);
  for (const [index, meter] of meters.entries()) {
    const arranger_id = index ? 'light_orchestral' : 'acoustic_folk';
    const project = await svc.invoke('music_project', { action: 'create', name: `I11 Builtin ${index}` });
    const setup = await svc.invoke('music_arrange', { action: 'setup_from_blueprint', style_id: arranger_id,
      arranger_id, meter, total_bars: 24 });
    assert.deepEqual(setup.blueprint.meter, meter);
    const selected = (setup.blueprint as StyleBlueprint).sections.find((section) => section.active_roles.includes('bass') &&
      section.active_roles.includes('strings') && section.energy_target > 0.68)!;
    const byRole = Object.fromEntries(setup.tracks.map((track: { role: string; track_id: string }) => [track.role, track.track_id]));
    const bpb = meter.numerator * (4 / meter.denominator);
    const start = selected.start_bar * bpb;
    const end = selected.end_bar * bpb;
    const preset = index ? 'gm.piano' : 'gm.nylon_guitar';
    assert.equal(setup.tracks.find((track: { role: string }) => track.role === 'harmony').preset_id, preset);
    const stage = { action: 'apply_arranger_stage', arranger_id, section_id: selected.id };
    const accompaniment = { ...stage, stage: 'accompaniment', expected_revision: svc.adapter.getRevision(), operation_id: 'accomp' };
    const result = await svc.invoke('music_arrange', accompaniment);
    assert.ok(result.effective_track_ids.includes(byRole.bass));
    assert.ok(result.effective_track_ids.includes(byRole.harmony));
    const revision = svc.adapter.getRevision();
    assert.deepEqual(await svc.invoke('music_arrange', accompaniment), { ...result, idempotent_replay: true });
    assert.equal(svc.adapter.getRevision(), revision);
    await assert.rejects(svc.invoke('music_arrange', { ...accompaniment, exclude_roles: ['bass'] }),
      hasCode('operation_id_payload_mismatch'));
    await assert.rejects(svc.invoke('music_arrange', { ...stage, stage: 'glue', track_ids: [byRole.strings, byRole.harmony],
      expected_revision: revision, operation_id: 'wrong-role' }), hasCode('arranger_glue_track_role_mismatch'));
    await svc.invoke('music_arrange', { action: 'edit_midi', track_id: byRole.lead, notes: [note(84, start, 0.5)] });
    const keep: ControlChange[] = [
      { controller: 11, channel: 2, beat: start + 0.25, value: 84 },
      { controller: 1, channel: 0, beat: start + 0.25, value: 48 },
      { controller: 11, channel: 0, beat: end + 0.125, value: 60 },
    ];
    await svc.invoke('music_arrange', { action: 'edit_midi', track_id: byRole.strings,
      cc: [...keep, { controller: 11, channel: 0, beat: start + 0.5, value: 99 }] });
    const glue = await svc.invoke('music_arrange', { ...stage, stage: 'glue', track_ids: [byRole.strings],
      expected_revision: svc.adapter.getRevision(), operation_id: 'glue' });
    assert.deepEqual(glue.effective_track_ids, [byRole.strings]);
    const inspected = await svc.invoke('music_inspect', { include_notes: true });
    const strings = inspected.tracks.find((track: { track_id: string }) => track.track_id === byRole.strings);
    assert.ok(strings.notes.length > 0 && strings.notes.every((event: Note) =>
      event.pitch >= 55 && event.pitch <= (index ? 79 : 76) && event.start >= start && event.start + event.length <= end));
    for (const cc of keep) assert.ok(strings.cc.some((event: ControlChange) =>
      event.beat === cc.beat && event.controller === cc.controller && event.channel === cc.channel && event.value === cc.value));
    assert.equal(strings.cc.some((event: ControlChange) => event.value === 99), false);
    const inferred = await svc.invoke('music_style', { action: 'learn_arranger', from_current_session: true });
    assert.ok(inferred.track_roles.some((track: { role: string; source: string; program: number }) =>
      track.role === 'strings' && track.source === 'session' && track.program === 49));
    assert.ok(inferred.track_roles.some((track: { role: string; source: string; program: number }) =>
      track.role === 'lead' && track.source === 'session' && track.program === (index ? 73 : 24)));
    await svc.invoke('music_project', { action: 'close', session_id: project.session_id });
  }

  await fs.writeFile(path.join(root, 'reference.mid'), sampleMidi());
  const learned = await svc.invoke('music_style', { action: 'learn_arranger', reference_path: 'reference.mid',
    role_overrides: { '3': 'lead' }, save_as: 'transferred' });
  assert.equal(learned.saved, true);
  const project = await svc.invoke('music_project', { action: 'create', name: 'I11 Transfer' });
  const setup = await svc.invoke('music_arrange', { action: 'setup_from_blueprint', style_id: 'light_orchestral',
    form_id: 'classical_aba', arranger_id: 'transferred', total_bars: 16, key: 'D' });
  const target = (setup.blueprint as StyleBlueprint).sections.find((section) => section.id === 'contrast_b')!;
  const byRole = Object.fromEntries(setup.tracks.map((track: { role: string; track_id: string }) => [track.role, track.track_id]));
  for (const stage of ['accompaniment', 'glue']) {
    const applied = await svc.invoke('music_arrange', { action: 'apply_arranger_stage', arranger_id: 'transferred',
      section_id: target.id, expected_revision: svc.adapter.getRevision(), operation_id: `transfer-${stage}`, stage });
    assert.ok(applied.tracks_updated.some((track: { notes_written: number }) => track.notes_written > 0));
  }
  const summary = await svc.invoke('music_inspect', { include_notes: true });
  const bass = summary.tracks.find((track: { track_id: string }) => track.track_id === byRole.bass);
  const chord = parseChordSymbol(target.harmony_progression[0]!);
  assert.equal(bass.notes[0].start, target.start_bar * 4);
  assert.equal(bass.notes[0].pitch % 12, chord.bassPc ?? chord.rootPc);
  assert.notEqual(bass.notes[0].pitch % 12, 0);
  const wav = await svc.invoke('music_audition_render', { action: 'export_wav', session_id: project.session_id,
    start_bar: target.start_bar, end_bar: target.start_bar + 2, artifact: 'artifacts/learned.wav' });
  assert.equal(wav.sample_rate, 48000);
  assert.equal(wav.non_silent, true);
  const bytes = await fs.readFile(svc.sandbox.safeArtifact(project.session_id, wav.artifact));
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE');
  await svc.invoke('music_project', { action: 'close', session_id: project.session_id });
});
