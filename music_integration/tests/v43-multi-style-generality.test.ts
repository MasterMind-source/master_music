import assert from 'node:assert/strict';
import test from 'node:test';
import { compileArrangementSpec, renderGenericSeamSection, resolveSectionRealizer } from '../packages/core/arrangement-spec.js';
import { grooveProviders, instrumentRealizers } from '../packages/core/arrangement-seams.js';
import { rearrangeSectionHarmony } from '../packages/core/arranger-engine.js';
import { extractArrangerPatternFromParsedMidis } from '../packages/core/arranger-learner.js';
import { separateHarmonyRegister } from '../packages/core/arranger-patterns.js';
import { listArrangementPresets } from '../packages/core/idiom-realizers.js';
import { buildSoundboxMixPlan } from '../packages/core/soundbox-mix.js';
import { BUILTIN_STYLES, extractStyleProfileFromParsedMidis, generateStyleBlueprint } from '../packages/core/style-engine.js';
import type { StyleRecipe } from '../packages/core/style-recipe.js';
import type { Note } from '../packages/core/contracts.js';
import type { ParsedMidi } from '../packages/core/midi-io.js';
import { resolveRearrangeRoleBands } from '../packages/mcp-server/tools.js';

const meter = { numerator: 4, denominator: 4 };
const meters = [meter, { numerator: 3, denominator: 4 }, { numerator: 6, denominator: 8 }];
const tracks = ['harmony', 'bass', 'drums', 'strings'].map((role) => ({ track_id: role, role, channel: role === 'drums' ? 9 : 0 }));
const style = (id: string) => BUILTIN_STYLES.find(({ style_id }) => style_id === id)!;
const note = (pitch: number, start = 0, length = 0.2, velocity = 80): Note => ({ pitch, start, length, velocity });
const makeRecipe = (id: string, preset: string, mix: StyleRecipe['mix_layer']['preset'] = 'v32_glued'): StyleRecipe => ({
  form_layer: { form_id: 'compact_6part' }, harmony_layer: { style_id: id }, instrument_layer: {},
  arrangement_layers: { drums_groove: preset, bass: preset, harmony_comping: preset, strings_pad: preset, lead_phrasing: 'inherit' },
  mix_layer: { preset: mix },
});
const cases = [
  ['electronic', 'electronic_synthwave', 'electronic_four_on_floor', 'electronic_punch'],
  ['band_rock', 'band_rock_anthem', 'rock_driving', 'rock_driving'],
  ['guofeng', 'guofeng_ensemble', 'guofeng_pentatonic', 'guofeng_airy'],
  ['cinematic', 'orchestral_symphonic', 'orchestral_cinematic', 'orchestral_wide'],
] as const;

function blueprint(id: string, time = meter, energy = 0.9) {
  const result = generateStyleBlueprint(style(id), { meter: time, total_bars: 16, key: 'C' });
  return { ...result, mode: 'major' as const, sections: result.sections.map((section) => ({
    ...section, energy_target: energy, active_roles: tracks.map(({ role }) => role), harmony_progression: ['C|A7', 'F', 'G', 'C'],
  })) };
}

test('V4.3 presets retain legacy IDs and render idiomatic notes across supported meters', () => {
  assert.deepEqual(listArrangementPresets().map(({ preset_id }) => preset_id), [
    'pop_ballad_band', 'acoustic_folk_idiom', 'jazz_combo_modular', 'cinematic_orchestral', 'modern_groove_rnb',
    ...cases.map(([, preset]) => preset),
  ]);
  assert.deepEqual(style('guofeng').bpm_range, [68, 98]);
  assert.equal(style('guofeng').default_bpm, 82);
  for (const [id, preset, feel, policy] of cases) {
    for (const time of meters) {
      const bp = blueprint(id, time);
      const spec = compileArrangementSpec(bp, { style_recipe: makeRecipe(id, preset) });
      const fallback = id === 'electronic' && time !== meter;
      assert.equal(spec.groove_grid.feel, fallback ? undefined : feel, id);
      assert.equal(spec.policy_id, policy);
      assert.equal(spec.groove_grid.swing_ratio, 0);
      const end = spec.groove_grid.beats_per_bar * bp.total_bars;
      const rendered = renderGenericSeamSection(spec, bp, tracks, { start: 0, end });
      const [harmony, bass, drums] = ['harmony', 'bass', 'drums'].map((role) =>
        rendered.tracks.find(({ track_id }) => track_id === role)!);
      for (const events of [harmony!, bass!, drums!]) {
        assert.ok(events.notes.length, `${id} ${events.track_id}`);
        assert.ok(events.notes.every((n) => n.start >= 0 && n.length > 0 && n.start + n.length <= end + 1e-9));
      }
      if (fallback) {
        assert.equal(resolveSectionRealizer(spec, spec.section_plans[0]!.section_id, 'harmony', time).realizer_id, 'generic_default');
      } else if (id === 'electronic') {
        const firstBar = drums!.notes.filter(({ start }) => start < 4);
        assert.deepEqual(firstBar.filter(({ pitch }) => pitch === 36).map(({ start }) => start), [0, 1, 2, 3]);
        assert.ok(firstBar.some(({ pitch, start }) => pitch === 39 && start === 1));
        assert.ok(firstBar.some(({ pitch, start }) => pitch === 46 && start === 0.5));
        assert.equal(Math.abs(bass!.notes[0]!.pitch - bass!.notes[1]!.pitch), 12);
        assert.ok(harmony!.notes.some(({ start }) => start === 0.25));
      } else if (id === 'guofeng') {
        assert.ok(drums!.notes.every(({ pitch }) => [36, 41, 76, 77].includes(pitch)));
        assert.ok(drums!.notes.some(({ pitch }) => pitch === 76));
        assert.ok(harmony!.notes.every(({ pitch }) => [0, 2, 4, 7, 9].includes(pitch % 12)));
      } else if (id === 'band_rock') {
        assert.ok(drums!.notes.some(({ pitch, start }) => pitch === 49 && start === 0));
        const strum = harmony!.notes.filter(({ start }) => start < 0.04).map(({ pitch }) => pitch);
        assert.deepEqual(strum.map((pitch) => pitch - strum[0]!), [0, 7, 12]);
        assert.ok(bass!.notes.some(({ start }) => start === 0.5));
      } else {
        assert.ok(drums!.notes.every(({ pitch }) => [36, 41, 49].includes(pitch)));
        assert.ok(harmony!.cc!.some(({ controller }) => controller === 11));
      }
    }
  }
});

test('recipe voicing follows each V4.3 section provider while legacy recipe sections use generic voicing', () => {
  const bp = blueprint('electronic', meter, 0.5);
  const recipe = makeRecipe('electronic', 'electronic_synthwave');
  recipe.arrangement_layers.harmony_comping = 'generic_default';
  const second = bp.sections[1]!;
  recipe.section_overrides = { [second.id!]: { arrangement_layers: { drums_groove: 'jazz_combo_modular' } } };
  const spec = compileArrangementSpec(bp, { style_recipe: recipe });
  const harmony = tracks[0]!;
  const rendered = renderGenericSeamSection(spec, bp, [harmony], { start: 0, end: bp.total_bars * 4 }).tracks[0]!.notes;
  for (const [index, section] of bp.sections.entries()) {
    const grid = spec.section_plans[index]!.groove_grid;
    const range = { start: section.start_bar * 4, end: section.end_bar * 4 };
    const provider = grooveProviders.get(index === 1 ? undefined : 'electronic_four_on_floor_provider');
    const corridor = spec.soundbox_budget.harmony!.pitch_corridor;
    const expected = instrumentRealizers.get().realize({ track: harmony, groove: grid,
      voicings: provider.voiceSectionHarmony(section, grid, 55), range, pitch_corridor: corridor }).notes;
    assert.deepEqual(rendered.filter(({ start }) => start >= range.start && start < range.end), expected.map((n) =>
      ({ ...n, pitch: Math.max(corridor[0], Math.min(corridor[1], n.pitch)) })));
    if (index === 0) assert.notDeepEqual(provider.voiceSectionHarmony(section, grid), grooveProviders.get().voiceSectionHarmony(section, grid));
  }
});

test('high energy only walks in jazz and quiet orchestral percussion leaves space', () => {
  for (const [id, preset] of [['pop_ballad', 'pop_ballad_band'], ['jazz_swing', 'jazz_combo_modular']] as const) {
    const bp = blueprint(id);
    const spec = compileArrangementSpec(bp, { arrangement_preset: preset });
    const { notes } = renderGenericSeamSection(spec, bp, [tracks[1]!], { start: 0, end: 4 }).tracks[0]!;
    if (id === 'pop_ballad') {
      assert.ok(notes.some(({ start }) => start % 1 !== 0));
      assert.ok(notes.every(({ start, pitch }) => (start < 2 ? [0, 7] : [9, 4]).includes(pitch % 12)));
    } else assert.deepEqual(notes.map(({ start }) => start), [0, 1, 2, 3]);
  }
  for (const time of meters) {
    const bp = blueprint('cinematic', time, 0.25);
    const spec = compileArrangementSpec(bp, { arrangement_preset: 'orchestral_symphonic' });
    assert.deepEqual(renderGenericSeamSection(spec, bp, [tracks[2]!], { start: 0, end: 3 }).tracks[0]!.notes, []);
  }
});

test('genre harmony colors respect sustained melody, slash bass and pentatonic substitution limits', () => {
  const bp = blueprint('guofeng');
  const grid = compileArrangementSpec(bp).groove_grid;
  const section = { ...bp.sections[0]!, start_bar: 0, end_bar: 1, harmony_progression: ['C/E'] };
  const color = (id: string, pitch: number) => rearrangeSectionHarmony(section, grid, 'colorize', style(id), [note(pitch, 0, 4)], [], { key: 'C', mode: 'major' });
  assert.deepEqual(color('guofeng', 62), ['Csus2/E']);
  assert.deepEqual(color('guofeng', 64), ['Cadd9/E']);
  assert.deepEqual(color('band_rock', 67), ['Csus4/E']);
  assert.deepEqual(color('electronic', 64), ['Cadd9/E']);
  assert.deepEqual(color('electronic', 61), ['C/E']);
  const mixed = { ...style('guofeng'), tags: ['jazz', 'pentatonic'] };
  const dominant = { ...section, harmony_progression: ['G7'] };
  assert.deepEqual(rearrangeSectionHarmony(dominant, grid, 'reharmonize', mixed, [note(65, 0, 4)], ['Db7']), ['G7']);
  assert.deepEqual(rearrangeSectionHarmony(section, grid, 'reharmonize', style('electronic'), [note(64, 0, 4)], ['Am']), ['Cadd9/E']);
  assert.deepEqual(rearrangeSectionHarmony(dominant, grid, 'keep', mixed, [], ['Db7']), ['G7']);
});

test('low lead and bright plucks can move above the lead without folding power chords', () => {
  const harmony = [note(55), note(62, 0.015), note(67, 0.03)];
  for (const [lead, bright, expected] of [[59, false, [67, 74, 79]], [64, true, [79, 86, 91]], [82, false, [43, 50, 55]]] as const) {
    const rendered = [{ track_id: 'harmony', notes: harmony }];
    separateHarmonyRegister(tracks, rendered, [note(lead, 0, 4)], { start: 0, end: 4 }, { preserveVoicing: true, bright });
    assert.deepEqual(rendered[0]!.notes.map(({ pitch }) => pitch), expected);
  }
  assert.deepEqual(harmony.map(({ pitch }) => pitch), [55, 62, 67]);
});

function midi(parts: Array<[string, Note[]]>, time = meter): ParsedMidi {
  return { format: 1, bpm: 100, ...time, ticks_per_quarter: 480, total_beats: 16,
    tracks: parts.map(([name, notes], index) => ({
      index, name, notes, channel: name === 'Drums' ? 9 : index, is_drums: name === 'Drums', program: null, cc: [],
    })) };
}

test('consensus rejects fills and dropouts while selecting complete role bars in 6/8', () => {
  const repeated = (bars: number[], events: Note[]) => bars.flatMap((bar) => events.map((n) => ({ ...n, start: n.start + 3 * bar })));
  const usual = [0, 1, 3, 4];
  const harmony = [note(60, 0, 2.8), note(64, 0, 2.8), note(67, 0, 2.8)];
  const drums = [note(36), note(42), note(38, 1.5), note(42, 1.5)];
  const bass = [note(36, 0, 1.2), note(43, 1.5, 1.2)];
  const reference = midi([
    ['Harmony', [...repeated(usual, harmony), ...repeated([2], [note(60, 0, 2.8), note(67, 1), note(64, 2)])]],
    ['Drums', [...repeated(usual, drums), ...repeated([2], [note(36), note(42), note(41, 1.5), note(45, 2), note(47, 2.5)])]],
    ['Bass', [...repeated(usual, bass), ...repeated([2], [note(36, 0, 1.2)])]],
  ], { numerator: 6, denominator: 8 });
  const { spec } = extractArrangerPatternFromParsedMidis([reference]);
  const pattern = spec.accompaniment.mid;
  assert.deepEqual(pattern.drums.hits?.map(({ step, pitch }) => [step, pitch]), [[0, 36], [0, 42], [6, 38], [6, 42]]);
  assert.deepEqual(pattern.bass.onset_steps, [0, 6]);
  assert.deepEqual(pattern.bass.chord_degrees, [0, 2]);
  assert.deepEqual(pattern.harmony.onset_steps, [0]);
  assert.deepEqual(pattern.harmony.chord_degrees, [0, 1, 2]);
  assert.equal(pattern.harmony.mode, 'sustained_pad');
  assert.equal(pattern.harmony.gate, 0.933);
});

test('consensus ties return an observed bar even when the majority hits form a new combination', () => {
  const candidates = [[0, 4, 8], [0, 4, 12], [0, 8, 12]];
  const drums = candidates.flatMap((steps, bar) => steps.map((step) => note(36, bar * 4 + step / 4)));
  const { spec } = extractArrangerPatternFromParsedMidis([midi([['Drums', drums]])]);
  const selected = spec.accompaniment.mid.drums.hits!.map(({ step }) => step);
  assert.ok(candidates.some((steps) => JSON.stringify(steps) === JSON.stringify(selected)));
});

test('MIDI extraction recognizes suspensions and distinguishes pentatonic evidence from sparse notes', () => {
  const harmony = [note(48, 0, 4, 105), note(60, 0, 4), note(62, 0, 4), note(67, 0, 4)];
  const learned = extractStyleProfileFromParsedMidis([midi([['Harmony', harmony]])]);
  assert.ok(learned.measured_facts.extracted_bar_chords.some((symbol) => symbol.endsWith('sus2')));
  assert.ok(!learned.profile.tags.includes('pentatonic'));
  const lead = [60, 64, 67, 69, 62, 72].map((pitch, i) => note(pitch, i, 1, i === 0 || i === 5 ? 110 : 70));
  const pentatonic = extractStyleProfileFromParsedMidis([midi([['Lead', lead]])], { tags: ['reference'] });
  assert.deepEqual(pentatonic.profile.tags, ['reference', 'pentatonic']);
  for (const [tones, degrees] of [[[60, 67], [0, 2]], [[60, 64, 67], [0, 1, 2]], [[60, 65, 67], [0, 1, 2]]] as const) {
    const parsed = midi([['Bass', [note(36, 0, 4)]], ['Harmony', tones.map((pitch) => note(pitch, 0, 4))]]);
    assert.deepEqual(extractArrangerPatternFromParsedMidis([parsed]).spec.accompaniment.mid.harmony.chord_degrees, degrees);
  }
});

test('mix profiles keep legacy behavior and select style-sensitive calibration bands', () => {
  const bp = blueprint('guofeng');
  const spec = compileArrangementSpec(bp, { style_recipe: makeRecipe('guofeng', 'guofeng_ensemble', 'wide_cinematic') });
  for (const profile of ['wide_cinematic', 'live_jazz', 'dry_lofi'] as const) {
    const mix = buildSoundboxMixPlan(spec, tracks, bp, { profile });
    assert.equal(mix.master_limiter?.ceiling_db, -1);
    assert.ok(mix.tracks.every(({ eq }) => eq?.enable === 1));
    if (profile === 'dry_lofi') assert.ok(mix.tracks.every(({ reverb }) => reverb === undefined));
  }
  const basic = buildSoundboxMixPlan(spec, tracks, bp, { profile: 'v31_basic' });
  assert.equal(basic.master_limiter, undefined);
  assert.ok(basic.tracks.every(({ eq }) => eq === undefined));
  const glued = buildSoundboxMixPlan(spec, tracks, bp, { profile: 'v32_glued' });
  assert.equal(glued.master_limiter?.drive_db, 5.5);
  assert.deepEqual(resolveRearrangeRoleBands(style('guofeng'), 'wide_cinematic').drums, [-14, -9]);
  assert.deepEqual(resolveRearrangeRoleBands(style('cinematic'), 'v32_glued').strings, [-6.5, -3.5]);
  assert.deepEqual(resolveRearrangeRoleBands(style('electronic'), 'v32_glued').bass, [-3, -1]);
  assert.deepEqual(resolveRearrangeRoleBands(style('band_rock'), 'v32_glued').drums, [-2, 0]);
  assert.deepEqual(resolveRearrangeRoleBands(style('pop_ballad'), 'dry_lofi').drums, [-8, -4.5]);
  assert.deepEqual(resolveRearrangeRoleBands({ style_id: 'learned', tags: ['pentatonic'] }, 'v32_glued').harmony, [-5.5, -2.5]);
});
