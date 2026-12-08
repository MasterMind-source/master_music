import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MusicService, parseToolInput, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';
import { buildSoundboxMixPlan } from '../packages/core/soundbox-mix.js';
import { rearrangeSectionHarmony, sustainedMelody } from '../packages/core/arranger-engine.js';
import { compileArrangementSpec, renderGenericSeamSection } from '../packages/core/arrangement-spec.js';
import { BUILTIN_STYLES, generateStyleBlueprint, JAZZ_SWING_OFFSET } from '../packages/core/style-engine.js';
import { parseChordSymbol } from '../packages/core/music-transforms.js';
import type { StyleRecipe } from '../packages/core/style-recipe.js';

const recipe: StyleRecipe = {
  form_layer: { form_id: 'compact_6part' },
  harmony_layer: { style_id: 'jazz_swing', reharmonize_mode: 'keep' },
  arrangement_layers: { drums_groove: 'jazz_combo_modular', bass: 'generic_default',
    harmony_comping: 'pop_piano_comp_realizer', strings_pad: 'orchestral_strings_realizer', lead_phrasing: 'inherit' },
  instrument_layer: {},
  mix_layer: { preset: 'wide_cinematic' },
};
const skeleton = { key: 'C', sections: [
  { section_id: 'A', start_bar: 0, end_bar: 1, chords: ['C|Am'] },
  { section_id: 'B', start_bar: 1, end_bar: 2, chords: ['F|G7'] },
] };
const request = { action: 'rearrange_with_style', style_recipe: recipe, source_skeleton: skeleton, skeleton_confirmed: true };
const jazz = BUILTIN_STYLES.find((style) => style.style_id === 'jazz_swing')!;
const engine = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');

test('V4.0 recipe validates all layers and compiles discrete section sources on a shared meter', () => {
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.throws(() => parseToolInput('music_arrange', { ...request, skeleton_confirmed: undefined }), /skeleton_confirmed/);
  assert.throws(() => parseToolInput('music_arrange', { ...request, style_recipe: { ...recipe, arrangement_layers: {} } }));
  const blueprint = generateStyleBlueprint(jazz, { total_bars: 32 });
  const first = blueprint.sections[0]!;
  const second = blueprint.sections[1]!;
  const mixed = { ...recipe, section_overrides: {
    [second.id!]: { arrangement_layers: { drums_groove: 'generic_default', bass: 'walking_and_groove_bass_realizer' },
      mix_layer: { width_scale: 0 } },
  } };
  const spec = compileArrangementSpec(blueprint, { style_recipe: mixed });
  assert.equal(spec.realizer_ids.bass, 'generic_default');
  assert.equal(spec.section_realizer_overrides?.[second.id!]?.bass, 'walking_and_groove_bass_realizer');
  assert.equal(spec.section_plans[0]!.groove_grid.swing_ratio, JAZZ_SWING_OFFSET);
  assert.equal(spec.section_plans[1]!.groove_grid.swing_ratio, 0);
  assert.ok(spec.section_plans.every((plan) => plan.groove_grid.beats_per_bar === 4));
  assert.equal(compileArrangementSpec(blueprint).groove_grid.swing_ratio, 0);
  const drumNotes = renderGenericSeamSection(spec, blueprint, [{ track_id: 'drums', role: 'drums', channel: 9 }],
    { start: 0, end: first.end_bar * 4 }).tracks[0]!.notes;
  assert.ok(drumNotes.some(({ pitch, start }) => pitch === 51 && Math.abs(start % 1 - (0.5 + JAZZ_SWING_OFFSET)) < 1e-8));
  assert.ok(drumNotes.every(({ pitch, start }) => pitch !== 51 || Math.abs(start % 1 - (0.5 + 2 * JAZZ_SWING_OFFSET)) > 1e-8));
  const compound = compileArrangementSpec({ ...blueprint, meter: { numerator: 6, denominator: 8 } }, { style_recipe: mixed });
  assert.ok(compound.section_plans.every(({ groove_grid }) => groove_grid.beats_per_bar === 3 && groove_grid.swing_ratio === 0));

  const harmony = [{ track_id: 'h', role: 'harmony', channel: 0 }];
  const wide = buildSoundboxMixPlan(spec, harmony, blueprint).tracks[0]!;
  const dry = buildSoundboxMixPlan(spec, harmony, blueprint, { profile: 'dry_lofi' }).tracks[0]!;
  const live = buildSoundboxMixPlan(spec, harmony, blueprint, { profile: 'live_jazz' });
  assert.equal(dry.reverb, undefined);
  assert.ok(Math.abs(wide.pan) > Math.abs(dry.pan));
  assert.equal(wide.section_pan?.[1]?.pan, 0);
  assert.ok(wide.reverb!.room_size > live.tracks[0]!.reverb!.room_size);
  assert.ok(live.master_compressor);
});

test('harmony modes retain exact entries, color roots and reject substitutions against sustained melody', () => {
  const blueprint = generateStyleBlueprint(jazz);
  const section = { ...blueprint.sections[0]!, start_bar: 0, end_bar: 2, harmony_progression: ['C', 'C'] };
  const grid = compileArrangementSpec(blueprint, { style_recipe: recipe }).groove_grid;
  const notes = [{ pitch: 60, start: 0, length: 1, velocity: 90, channel: 0 }];
  const melody = sustainedMelody(notes, [{ beat: 0, controller: 64, value: 127, channel: 0 },
    { beat: 5, controller: 64, value: 0, channel: 0 }], 8);
  assert.equal(melody[0]!.length, 5);
  assert.deepEqual(rearrangeSectionHarmony(section, grid, 'keep', jazz, melody, ['Em7']), ['C', 'C']);
  const colors = rearrangeSectionHarmony(section, grid, 'colorize', jazz, melody, ['Em7']);
  assert.deepEqual(colors, ['Cmaj9', 'Cmaj9']);
  assert.deepEqual(rearrangeSectionHarmony(section, grid, 'reharmonize', jazz, melody, ['Em7']), colors);
  const compatible = rearrangeSectionHarmony(section, grid, 'reharmonize', jazz, [{ ...notes[0]!, pitch: 64, length: 8 }], ['Em7']);
  assert.ok(compatible.some((symbol) => parseChordSymbol(symbol).rootPc === 4));
});

test('Lite transactional restyle preserves Lead events and checkpoint restores accompaniment and mix', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-v40-'));
  const service = new MusicService({ binary: engine, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'v40' });
  const tracks = [];
  for (const name of ['Lead', 'Harmony', 'Bass', 'Drums', 'Strings', 'Other']) {
    tracks.push(await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name }));
  }
  const lead = tracks[0]!.track_id;
  await service.invoke('music_arrange', { action: 'edit_midi', track_id: lead,
    notes: [{ pitch: 72, start: 0.5, length: 0.5, velocity: 94 }, { pitch: 76, start: 3.5, length: 1.25, velocity: 88 }],
    cc: [{ controller: 64, beat: 0, value: 127 }, { controller: 64, beat: 5.5, value: 0 }, { controller: 11, beat: 4, value: 64 }],
  });
  for (const track of tracks.slice(1)) await service.invoke('music_arrange', { action: 'edit_midi', track_id: track.track_id,
    notes: [{ pitch: 60, start: 0, length: 0.75, velocity: 90 }], cc: [{ controller: 11, beat: 0.5, value: 32 }] });
  const before = (await service.adapter.call('project_dump')).project;
  await assert.rejects(service.invoke('music_batch', { steps: [
    { op: 'music_project', action: 'set_timeline', bpm: 73, numerator: 3, denominator: 4 },
    { op: 'music_batch', args: { steps: [{ op: 'music_arrange', args: request }] } },
  ] }), /rearrange_with_style_not_supported_in_batch/);
  const result = await service.invoke('music_arrange', { ...request, operation_id: 'restyle-v40' });
  assert.equal(result.lead_preserved, true);
  assert.equal(result.tracks_updated.length, 4);
  assert.deepEqual(result.harmony_by_section, skeleton.sections.map(({ section_id, chords }) => ({ section_id, chords })));
  const after = (await service.adapter.call('project_dump')).project;
  assert.deepEqual(after.tracks[0], before.tracks[0]);
  assert.deepEqual(after.tracks.at(-1), before.tracks.at(-1));
  assert.deepEqual(after.timeline, before.timeline);
  assert.notDeepEqual(after.tracks[1].notes, before.tracks[1].notes);
  assert.ok(after.tracks[1].effects.some(({ effect_id }: { effect_id: string }) => effect_id === 'reverb'));
  assert.deepEqual(await service.invoke('music_arrange', { ...request, operation_id: 'restyle-v40' }), result);
  await service.invoke('music_project', { action: 'checkpoint_restore', checkpoint_id: result.checkpoint_id, rearrangement_only: true });
  assert.deepEqual((await service.adapter.call('project_dump')).project, before);
  const adapted = await service.invoke('music_arrange', { ...request, allow_lead_swing: true });
  assert.equal(adapted.lead_swing_adapted, true);
  const changed = (await service.adapter.call('project_dump')).project;
  assert.equal(changed.tracks[0].notes[0].start, 0.5 + JAZZ_SWING_OFFSET);
  assert.deepEqual(changed.tracks[0].notes[1], before.tracks[0].notes[1]);
  assert.deepEqual(changed.tracks[0].cc, before.tracks[0].cc);
  await assert.rejects(service.invoke('music_project', { action: 'checkpoint_restore', checkpoint_id: adapted.checkpoint_id,
    rearrangement_only: true }), /checkpoint_contains_lead_edits/);
  await service.invoke('music_project', { action: 'checkpoint_restore', checkpoint_id: adapted.checkpoint_id });
  assert.deepEqual((await service.adapter.call('project_dump')).project, before);
});

test('Lite restyle comps through both confirmed sections under a sustained lead', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-v40-comp-'));
  const service = new MusicService({ binary: engine, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'V40 comping' });
  const { track_id: lead } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Lead' });
  for (const name of ['Harmony', 'Bass', 'Drums', 'Strings']) {
    await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name });
  }
  const sections = [
    { section_id: 'A_verse', start_bar: 0, end_bar: 5, chords: ['C#', 'C#', 'Ab', 'C#', 'C#'] },
    { section_id: 'B_chorus', start_bar: 5, end_bar: 10, chords: ['C#', 'C#', 'Fm7', 'Bbm7', 'Bbm7'] },
  ];
  await service.invoke('music_arrange', { action: 'edit_midi', track_id: lead,
    notes: sections.map((section) => ({ pitch: 72, start: section.start_bar * 4,
      length: (section.end_bar - section.start_bar) * 4, velocity: 90 })) });

  const result = await service.invoke('music_arrange', { ...request, source_skeleton: { key: 'C#', sections } });
  assert.deepEqual(result.harmony_by_section, sections.map(({ section_id, chords }) => ({ section_id, chords })));
  const { project } = await service.adapter.call('project_dump');
  for (const name of ['Bass', 'Drums', 'Strings']) {
    assert.ok(project.tracks.find((track: { name: string }) => track.name === name).notes.length > 0, name);
  }
  const harmony = project.tracks.find((track: { name: string }) => track.name === 'Harmony');
  for (const section of sections) {
    for (let bar = section.start_bar; bar < section.end_bar; bar++) {
      const notes = harmony.notes.filter(({ start }: { start: number }) => start >= bar * 4 && start < (bar + 1) * 4);
      assert.ok(notes.length > 0, `${section.section_id} bar ${bar} has no Harmony notes`);
      assert.ok(notes.every(({ pitch, start, length }: { pitch: number; start: number; length: number }) =>
        pitch !== 72 && length > 0 && start + length <= (bar + 1) * 4));
    }
  }
});
