import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MusicService, parseToolInput, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';
import { buildSoundboxMixPlan, cabinetEqForPreset } from '../packages/core/soundbox-mix.js';
import { rearrangeSectionHarmony, sustainedMelody } from '../packages/core/arranger-engine.js';
import { compileArrangementSpec, renderGenericSeamSection } from '../packages/core/arrangement-spec.js';
import { BUILTIN_STYLES, generateStyleBlueprint, JAZZ_SWING_OFFSET } from '../packages/core/style-engine.js';
import { parseChordSymbol } from '../packages/core/music-transforms.js';
import type { StyleRecipe } from '../packages/core/style-recipe.js';

import fs from 'node:fs/promises';
import { extractArrangerPatternFromTranscription } from '../packages/core/arranger-learner.js';
import { ArrangerLibrary } from '../packages/core/arranger-library.js';
import { compilePatternArranger } from '../packages/core/arranger-patterns.js';
import { validateArrangementSpec } from '../packages/core/arrangement-spec.js';
import { analyzeWavBuffer } from '../packages/core/analysis.js';
import { wavPcm16 } from '../packages/core/amt-providers.js';
import { ingestAudio, AudioDecodeProcessRegistry } from '../packages/core/audio-ingest.js';
import { readAudioWithBeatGrid } from '../packages/core/audio-reader.js';
import { TranscriptionRegistry } from '../packages/core/audio-transcriber.js';
import { extractReferenceBundle, validateReferenceBundle } from '../packages/core/reference-bundle.js';
import { createHash } from 'node:crypto';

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
const authorizedMix = { apply_soundbox_mix: true, allow_master: true, allow_effects: true, allow_automation: true };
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
  const result = await service.invoke('music_arrange', { ...request, ...authorizedMix, operation_id: 'restyle-v40' });
  assert.equal(result.lead_preserved, true);
  assert.equal(result.tracks_updated.length, 4);
  assert.deepEqual(result.harmony_by_section, skeleton.sections.map(({ section_id, chords }) => ({ section_id, chords })));
  const after = (await service.adapter.call('project_dump')).project;
  assert.deepEqual(after.tracks[0], before.tracks[0]);
  assert.deepEqual(after.tracks.at(-1), before.tracks.at(-1));
  assert.deepEqual(after.timeline, before.timeline);
  assert.notDeepEqual(after.tracks[1].notes, before.tracks[1].notes);
  assert.ok(after.tracks[1].effects.some(({ effect_id }: { effect_id: string }) => effect_id === 'reverb'));
  assert.deepEqual(await service.invoke('music_arrange', { ...request, ...authorizedMix, operation_id: 'restyle-v40' }), result);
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

test('Lite clip restyle keeps projected bend resets and rolls back on playback-only drift', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-bend-'));
  const service = new MusicService({ binary: engine, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'clip-bends' });
  await service.adapter.call('project_apply', { project: { tracks: [
    { track_id: 'lead', role: 'lead', notes: [{ pitch: 76, start: 0, length: 4, velocity: 88 }] },
    { track_id: 'bass', role: 'bass', clips: [
      { clip_id: 'cropped', start: 0, length: 2, source_offset: 1,
        notes: [{ note_id: 10, pitch: 48, start: 1, length: 1, velocity: 90, channel: 0 }],
        cc: [{ controller: 11, channel: 0, beat: 1.5, value: 70 }],
        pitch_bend: [{ beat: 0.5, value: 2048, channel: 0 }, { beat: 3, value: 4096, channel: 0 }] },
      { clip_id: 'late', start: 6, length: 2, source_offset: 0, notes: [], cc: [],
        pitch_bend: [{ beat: 1, value: -512, channel: 0 }] },
    ] },
  ] } });
  const bass = async () => (await service.adapter.call('session_summary', { include_notes: true })).tracks[1];
  const before = (await service.adapter.call('project_dump')).project;
  const original = await bass();
  assert.deepEqual(original.pitch_bend, [
    { beat: 0, value: 2048, channel: 0 }, { beat: 2, value: 0, channel: 0 },
    { beat: 7, value: -512, channel: 0 }, { beat: 8, value: 0, channel: 0 },
  ]);
  const result = await service.invoke('music_arrange', request);
  const after = await bass();
  assert.ok(after.notes.some((note: { channel: number; start: number }) => note.channel === 0 && note.start >= 2 && note.start < 7));
  assert.deepEqual(after.pitch_bend, original.pitch_bend);
  assert.deepEqual(after.cc, original.cc);
  await service.invoke('music_project', { action: 'checkpoint_restore', checkpoint_id: result.checkpoint_id, rearrangement_only: true });
  assert.deepEqual((await service.adapter.call('project_dump')).project, before);

  // Leave the dump intact and corrupt only the projected reset during readback.
  const call = service.adapter.call.bind(service.adapter);
  let applied = false;
  t.mock.method(service.adapter, 'call', async (op: string, ...args: any[]) => {
    const reply = await call(op, ...args);
    if (op === 'project_apply') applied = true;
    if (applied && op === 'session_summary' && args[0]?.include_notes) reply.tracks[1].pitch_bend[1].beat = 8;
    return reply;
  });
  await assert.rejects(service.invoke('music_arrange', request), /rearrange_write_failed/);
  assert.deepEqual((await service.adapter.call('project_dump')).project, before);
});

test('restyle preserves existing CC, automation, FX, mix and master without top-level grants', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-default-'));
  const service = new MusicService({ binary: engine, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  await service.start();
  const bundle = await learnedBundle();
  await service.referenceBundles.savePreview(service.referenceBundles.preview(bundle).preview_id, { allow_low_confidence_save: true });
  await service.invoke('music_project', { action: 'create', name: 'preservation' });
  await service.adapter.call('project_apply', { project: {
    master: { effects: [{ effect_id: 'limiter', parameters: { drive_db: 2 } }] },
    tracks: [{ track_id: 'lead', role: 'lead', notes: [{ pitch: 76, start: 0, length: 4, velocity: 88 }] },
      { track_id: 'h', role: 'harmony', mix: { pan: 0.42, gain_db: -5 },
        effects: [{ effect_id: 'eq', parameters: { low_gain: 3 } }],
        automation: ['gain_db', 'pan', 'cc'].map(parameter => ({ parameter,
          ...(parameter === 'cc' && { controller: 64, channel: 3 }), points: [{ beat: 0, value: 0 }] })),
        cc: [{ controller: 11, channel: 3, beat: 1, value: 70 }] }],
  } });
  const before = (await service.adapter.call('project_dump')).project;
  const result = await service.invoke('music_arrange', { ...request, style_recipe: { ...recipe,
    form_layer: { form_id: bundle.manifest.form_id }, mix_layer: { preset: 'v32_glued', calibrate_band: true } } });
  assert.equal(result.mix_balance, undefined);
  const after = (await service.adapter.call('project_dump')).project;
  assert.deepEqual(after.master, before.master);
  assert.ok(after.tracks[1].notes.length);
  for (const key of ['mix', 'effects', 'automation', 'cc']) assert.deepEqual(after.tracks[1][key], before.tracks[1][key]);
  const partial = await service.invoke('music_arrange', { ...request, apply_soundbox_mix: true,
    balance_from_bundle_id: bundle.manifest.bundle_id });
  assert.equal(partial.mix_balance, undefined);
  const panOnly = (await service.adapter.call('project_dump')).project;
  assert.deepEqual(panOnly.master, before.master);
  for (const key of ['effects', 'automation', 'cc']) assert.deepEqual(panOnly.tracks[1][key], before.tracks[1][key]);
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


function transcriptionFixture() {
  const notes = (pitches: number[], onsets: number[], length: number, velocity: number, firstBar = 0) =>
    Array.from({ length: 8 - firstBar }, (_, i) => onsets.flatMap((beat) => pitches.map((pitch) =>
      ({ pitch, start: (i + firstBar) * 4 + beat, length, velocity })))).flat();
  return [
    { name: 'Vocals', stem_name: 'vocals', role: 'lead' as const, channel: 0, program: 73, confidence: 0.95,
      notes: notes([76], [0], 3.8, 105) },
    { name: 'Drums', stem_name: 'drums', role: 'drums' as const, channel: 9, confidence: 0.95,
      notes: [...notes([42], [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5], 0.1, 95, 2),
        ...notes([36], [0, 2], 0.1, 110, 2), ...notes([38], [1, 3], 0.1, 105, 2)] },
    { name: 'Bass', stem_name: 'bass', role: 'bass' as const, channel: 1, program: 33, confidence: 0.95,
      notes: notes([36], [0, 1, 2, 3], 0.8, 105, 1) },
    { name: 'Guitar', stem_name: 'guitar', role: 'harmony' as const, channel: 2, program: 27, confidence: 0.95,
      notes: notes([60, 64, 67], [0, 1, 2, 3], 0.7, 105, 3) },
    { name: 'Strings', stem_name: 'strings', role: 'strings' as const, channel: 3, program: 48, confidence: 0.95,
      notes: notes([60, 64, 67], [0, 2], 1.9, 90, 4) },
  ];
}
const musicalNotes = (notes: Array<{ pitch: number; start: number; length: number; velocity: number; channel?: number }>) =>
  notes.map(({ pitch, start, length, velocity, channel }) => ({ pitch, start: +start.toFixed(8), length: +length.toFixed(8), velocity, channel }));
const learn = () => extractArrangerPatternFromTranscription(transcriptionFixture(), {
  bpm: 120, meter: { numerator: 4, denominator: 4 }, transcriptionTier: 'ai_stem_multitrack', arranger_id: 'audio.arranger_unclassified',
});

test('dense multitrack evidence yields usable learned patterns in every energy tier', () => {
  const { spec } = learn();
  for (const tier of Object.values(spec.accompaniment)) {
    assert.notEqual(tier.harmony.mode, 'tacet');
    assert.ok(tier.harmony.onset_steps!.length >= 4);
    assert.ok(tier.harmony.chord_degrees!.length >= 3);
    assert.notEqual(tier.bass.mode, 'tacet');
    assert.ok(tier.bass.onset_steps!.length >= 4);
    assert.equal(tier.drums.mode, 'pattern_grid');
    assert.ok(tier.drums.hits!.length >= 12);
  }
  assert.ok(spec.glue.onset_steps!.length >= 2);
  assert.ok(spec.glue.chord_degrees!.length >= 3);
  const inferred = extractArrangerPatternFromTranscription(transcriptionFixture().filter((track) => track.role !== 'strings'), {
    bpm: 120, meter: { numerator: 4, denominator: 4 }, transcriptionTier: 'ai_stem_multitrack' });
  assert.ok(inferred.degradation_flags.includes('glue_inferred_harmony'));
  assert.ok(inferred.spec.glue.onset_steps!.length >= 4);
  assert.ok(inferred.spec.glue.chord_degrees!.length >= 3);
});

test('V4.1 pattern arranger lowers learned high voicings by octaves above Bass', () => {
  const { spec } = learn();
  for (const tier of Object.values(spec.accompaniment)) tier.harmony.pitch_range = [71, 83];
  const blueprint = generateStyleBlueprint(jazz);
  blueprint.sections = [{ ...blueprint.sections[0]!, start_bar: 0, end_bar: 1,
    active_roles: ['lead', 'bass', 'harmony'], harmony_progression: ['G'] }];
  const leadNotes = [{ pitch: 76, start: 0, length: 4, velocity: 100, channel: 1 }];
  const leadBytes = JSON.stringify(leadNotes);
  const tracks = [{ track_id: 'harmony', role: 'harmony', channel: 2 }, { track_id: 'bass', role: 'bass', channel: 3 }];
  const arranger = compilePatternArranger(spec);
  const before = arranger.planAccompaniment(blueprint, tracks, { start: 0, end: 4 });
  const after = arranger.planAccompaniment(blueprint, tracks, { start: 0, end: 4 }, leadNotes);
  const baseline = before.tracks[0]!.notes;
  const harmony = after.tracks[0]!.notes;
  const bassHigh = Math.max(...after.tracks[1]!.notes.map(({ pitch }) => pitch));
  assert.ok(baseline.length > 0 && baseline.every(({ pitch }) => pitch >= 71));
  assert.equal(harmony.length, baseline.length);
  assert.ok(harmony.every(({ pitch, start }) => pitch >= 45 && pitch <= 64 && pitch > bassHigh &&
    baseline.some((note) => note.start === start && note.pitch % 12 === pitch % 12)));
  assert.equal(JSON.stringify(leadNotes), leadBytes);
});

test('V4.1 cabinet EQ recognizes GM bank programs, SF2 IDs and preset labels', () => {
  const eq = cabinetEqForPreset(undefined, { preset_id: 'sf2.b0.p30' })!;
  assert.ok(eq.band1_gain > 0 && eq.band3_gain < -3 && eq.band4_gain < -3 && eq.high_gain <= -4);
  for (const preset of [{ program: 29 }, { label: 'Distortion Guitar' }, { preset_id: 'gm.overdriven_guitar' }]) {
    assert.deepEqual(cabinetEqForPreset(undefined, preset), eq);
  }
  const driven = { preset_id: 'gm.overdriven_guitar' };
  const swapped = cabinetEqForPreset(undefined, driven, 'gm.piano')!;
  assert.equal(swapped.master_gain, -9);
  assert.deepEqual(cabinetEqForPreset(swapped, driven, 'gm.piano'), swapped);
  assert.equal(cabinetEqForPreset(undefined, driven, 'gm.clean_electric_guitar')!.master_gain, undefined);
  assert.equal(cabinetEqForPreset(undefined, { preset_id: 'sf2.b0.p27' }), undefined);
  assert.equal(cabinetEqForPreset(undefined, { preset_id: 'sf2.b128.p30', bank: 128, program: 30 }), undefined);
});

test('saved arranger layers and section overrides render independent learned roles and leave Lead byte-identical', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-v40-learned-'));
  const service = new MusicService({ binary: engine, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  const a = learn().spec;
  a.glue.expression = [78, 108, 90];
  const b = structuredClone(a); b.arranger_id = 'saved_bass_b'; b.source = 'user_saved';
  for (const tier of Object.values(b.accompaniment)) tier.bass = { ...tier.bass, onset_steps: [1, 5, 9, 13], velocity: 77 };
  await new ArrangerLibrary(workspace).save(a);
  await new ArrangerLibrary(workspace).save(b);
  await service.styles.save({ ...structuredClone(jazz), style_id: 'audio.style_unclassified', name: 'Unclassified Reference',
    source: 'learned_audio', builtin: false, swing_ratio: 0 });
  const learnedRecipe: StyleRecipe = { ...recipe, harmony_layer: { style_id: 'audio.style_unclassified' },
    arrangement_layers: { drums_groove: a.arranger_id, bass: b.arranger_id, harmony_comping: a.arranger_id,
      strings_pad: a.arranger_id, lead_phrasing: 'inherit' },
    section_overrides: { B: { arrangement_layers: { bass: a.arranger_id, harmony_comping: 'pop_piano_comp_realizer' } } } };
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'learned fusion' });
  for (const name of ['Lead', 'Drums', 'Bass', 'Harmony', 'Strings']) {
    const { track_id } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name });
    if (name === 'Lead') await service.invoke('music_arrange', { action: 'edit_midi', track_id,
      notes: [{ pitch: 84, start: 0, length: 7.9, velocity: 110 }], cc: [{ controller: 64, beat: 0, value: 127 }] });
  }
  const before = (await service.adapter.call('project_dump')).project;
  const result = await service.invoke('music_arrange', { ...request, style_recipe: learnedRecipe });
  assert.deepEqual(validateArrangementSpec(JSON.parse(JSON.stringify(result.arrangement_spec))), result.arrangement_spec);
  const after = (await service.adapter.call('project_dump')).project;
  assert.equal(JSON.stringify(after.tracks[0]), JSON.stringify(before.tracks[0]));
  assert.deepEqual(result.harmony_by_section, skeleton.sections.map(({ section_id, chords }) => ({ section_id, chords })));
  const spec = result.arrangement_spec;
  const blueprint = generateStyleBlueprint(await service.styles.get(learnedRecipe.harmony_layer.style_id));
  blueprint.total_bars = 2;
  blueprint.sections = skeleton.sections.map((section) => ({ ...blueprint.sections[0]!, id: section.section_id, name: section.section_id,
    role: 'custom', melody_directive: undefined, active_roles: ['lead', 'drums', 'bass', 'harmony', 'strings'],
    start_bar: section.start_bar, end_bar: section.end_bar, energy_target: 0.65, energy: 0.65, harmony_progression: section.chords }));
  for (const role of ['drums', 'bass', 'harmony', 'strings']) {
    const track = after.tracks.find((track: { name: string }) => track.name.toLowerCase() === role);
    const targets = after.tracks.slice(1).map((target: { track_id: string; name: string }) =>
      ({ track_id: target.track_id, role: target.name.toLowerCase(), channel: target.name === 'Drums' ? 9 : 0 }));
    const expected = renderGenericSeamSection(spec, blueprint, targets,
      { start: 0, end: 8 }, { leadNotes: before.tracks[0].notes }).tracks.find(({ track_id }) => track_id === track.track_id)!;
    assert.ok(track.notes.length >= 4, role);
    assert.deepEqual(musicalNotes(track.notes), musicalNotes(expected.notes));
    assert.deepEqual(track.cc, expected.cc);
    if (role === 'strings') assert.deepEqual(track.cc.slice(0, 3).map((cc: { value: number }) => cc.value), a.glue.expression);
    if (role === 'bass') {
      assert.ok(track.notes.filter(({ start }: { start: number }) => start < 4).every(({ start, velocity }: { start: number; velocity: number }) =>
        start % 1 === 0.25 && velocity === 77));
      assert.ok(track.notes.filter(({ start }: { start: number }) => start >= 4).every(({ start }: { start: number }) => start % 1 === 0));
    }
    if (role === 'drums') assert.deepEqual(musicalNotes(track.notes), musicalNotes(compilePatternArranger(a).planAccompaniment(blueprint,
      [{ track_id: track.track_id, role, channel: 9 }], { start: 0, end: 8 }).tracks[0]!.notes));
  }
  await service.invoke('music_project', { action: 'checkpoint_restore', checkpoint_id: result.checkpoint_id, rearrangement_only: true });
  assert.deepEqual((await service.adapter.call('project_dump')).project, before);
});

async function learnedBundle(instrumental = false) {
  const mono = Float32Array.from({ length: 22050 * 16 }, (_, i) => Math.sin(i * 2 * Math.PI * 220 / 22050) * 0.2);
  const bytes = wavPcm16({ mono, sampleRate: 22050 });
  const source = { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), extension: '.wav', source_ref: 'test:reference' };
  const audio = await ingestAudio(source, new AudioDecodeProcessRegistry());
  const { report: reading } = await readAudioWithBeatGrid(audio, { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } });
  const stem_rms_db = instrumental
    ? { vocals: -76, bass: -22, drums: -23, guitar: -20, piano: -26, other: -120 }
    : { vocals: -45, bass: -49, drums: -51, guitar: -56, piano: -56, other: -120 };
  const registry = new TranscriptionRegistry([{ id: 'reference_test', version: '1', tier: 'ai_stem_multitrack',
    isAvailable: () => true, transcribe: async () => Object.assign(transcriptionFixture(), { stem_rms_db }) }], { includeBuiltinAmt: false });
  const evidence = await registry.transcribe(audio, reading, { provider: 'reference_test', signal: new AbortController().signal });
  assert.deepEqual(evidence.report.stem_rms_db, stem_rms_db);
  const bundle = extractReferenceBundle(reading, evidence);
  const hint = bundle.manifest.mix_balance_hint!;
  if (instrumental) {
    assert.equal(hint.role_relative_db.lead, undefined);
    assert.ok(Math.abs(hint.role_relative_db.bass! + 2) < 1e-8);
    assert.ok(Math.abs(hint.role_relative_db.harmony! - 10 * Math.log10(1 + 10 ** -0.6)) < 1e-8);
    const saved = structuredClone(bundle);
    saved.manifest.mix_balance_hint!.role_relative_db = { lead: 0, bass: 54, drums: 53, harmony: 57 };
    assert.deepEqual(validateReferenceBundle(saved), bundle);
  } else {
    assert.equal(hint.role_relative_db.lead, 0);
    assert.ok(Math.abs(hint.role_relative_db.bass! + 4) < 1e-8);
    assert.ok(Math.abs(hint.role_relative_db.harmony! - (-11 + 10 * Math.log10(2))) < 0.001);
  }
  assert.deepEqual(validateReferenceBundle(JSON.parse(JSON.stringify(bundle))), bundle);
  const legacy = extractReferenceBundle(reading, { ...evidence, report: { ...evidence.report, stem_rms_db: undefined } });
  assert.ok(!Object.hasOwn(legacy.manifest, 'mix_balance_hint'));
  return bundle;
}

test('V4.1 instrumental reference renders a balanced Lite band with cabinet EQ and protected Lead', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-v41-band-'));
  const service = new MusicService({ binary: engine, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  const bundle = await learnedBundle(true);
  await service.referenceBundles.savePreview(service.referenceBundles.preview(bundle).preview_id, { allow_low_confidence_save: true });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'V4.1 instrumental band' });
  await service.invoke('music_arrange', { action: 'setup_from_blueprint', style_id: 'pop_ballad', total_bars: 8,
    roles: ['lead', 'drums', 'bass', 'harmony', 'strings'], apply_soundbox_mix: true, soundbox_mix_profile: 'v32_glued' });
  const before = (await service.adapter.call('project_dump')).project;
  const lead = before.tracks.find(({ name }: { name: string }) => /lead/i.test(name));
  await service.invoke('music_arrange', { action: 'edit_midi', track_id: lead.track_id,
    notes: [{ pitch: 76, start: 0, length: 3.5, velocity: 106 }, { pitch: 84, start: 4, length: 3, velocity: 112 }],
    cc: [{ controller: 11, beat: 0, value: 110 }] });
  const leadBefore = JSON.stringify((await service.adapter.call('project_dump')).project.tracks.find(
    ({ track_id }: { track_id: string }) => track_id === lead.track_id));
  const pattern = bundle.manifest.arranger_id;
  const result = await service.invoke('music_arrange', { ...request, ...authorizedMix, calibrate_band: true, style_recipe: { ...recipe,
    form_layer: { form_id: bundle.manifest.form_id }, harmony_layer: { style_id: bundle.manifest.style_id },
    arrangement_layers: { drums_groove: pattern, bass: pattern, harmony_comping: pattern, strings_pad: pattern, lead_phrasing: 'inherit' },
    instrument_layer: { role_sound_overrides: { harmony: { sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.overdriven_guitar' } } },
    mix_layer: { preset: 'v32_glued' },
  } });
  const { project } = await service.adapter.call('project_dump');
  assert.equal(JSON.stringify(project.tracks.find(({ track_id }: { track_id: string }) => track_id === lead.track_id)), leadBefore);
  const harmony = project.tracks.find(({ name }: { name: string }) => /harmony/i.test(name));
  const bass = project.tracks.find(({ name }: { name: string }) => /bass/i.test(name));
  assert.ok(harmony.notes.length > 0 && harmony.notes.every(({ pitch }: { pitch: number }) =>
    pitch >= 45 && pitch <= 64 && pitch > Math.max(...bass.notes.map((note: { pitch: number }) => note.pitch))));
  const eq = harmony.effects.find(({ effect_id }: { effect_id: string }) => effect_id === 'eq').parameters;
  assert.ok(eq.band1_gain > 0 && eq.band3_gain < -3 && eq.band4_gain < -3 && eq.high_gain <= -4);
  const harmonyBalance = result.mix_balance.tracks.find(({ role }: { role: string }) => role === 'harmony');
  assert.equal(harmonyBalance.target_relative_db, -3.5);
  const measure = async (track_id?: string) => {
    const file = path.join(workspace, `measure-${track_id ?? 'master'}.wav`);
    await service.adapter.call(track_id ? 'export_stem' : 'export_wav', { path: file, track_id, start_beat: 0, end_beat: 8, tail_seconds: 0 });
    return analyzeWavBuffer(await fs.readFile(file));
  };
  assert.ok((await measure(harmony.track_id)).rms_dbfs < (await measure(lead.track_id)).rms_dbfs);
  const master = await measure();
  assert.equal(master.clipped_samples, 0);
  assert.ok(master.crest_factor_db >= 13, `master crest: ${master.crest_factor_db} dB`);
});

test('reference stem levels calibrate real Lite sound-pack stems within 12 dB of Lead, with bounded gain and rollback', async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-v40-balanced-'));
  const service = new MusicService({ binary: engine, workspace, engineKind: 'lite' });
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  const bundle = await learnedBundle();
  const preview = service.referenceBundles.preview(bundle);
  await service.referenceBundles.savePreview(preview.preview_id, { allow_low_confidence_save: true });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'real calibrated reference band' });
  await service.invoke('music_arrange', { action: 'setup_from_blueprint', style_id: 'pop_ballad', total_bars: 8,
    roles: ['lead', 'drums', 'bass', 'harmony', 'strings'] });
  const { pack } = await service.adapter.call('sound_pack_export', { pack_id: 'v40_real_sf2', name: 'Real SF2 band' });
  await service.adapter.call('sound_pack_create', pack);
  await service.invoke('music_sound', { action: 'pack_apply', pack_id: pack.pack_id, apply_default_mix: false });
  let project = (await service.adapter.call('project_dump')).project;
  const lead = project.tracks.find((track: { name: string }) => /lead/i.test(track.name));
  const harmony = project.tracks.find((track: { name: string }) => /harmony/i.test(track.name));
  await service.invoke('music_sound', { action: 'bind', track_id: lead.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.flute' });
  await service.invoke('music_sound', { action: 'bind', track_id: harmony.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.clean_electric_guitar' });
  await service.invoke('music_arrange', { action: 'edit_midi', track_id: lead.track_id,
    notes: [{ pitch: 76, start: 0, length: 7.8, velocity: 110 }] });
  await service.invoke('music_mix', { action: 'update', track_id: lead.track_id, volume_db: -6 });
  const learnedRecipe: StyleRecipe = { ...recipe, form_layer: { form_id: bundle.manifest.form_id },
    harmony_layer: { style_id: bundle.manifest.style_id }, arrangement_layers: {
      drums_groove: bundle.manifest.arranger_id, bass: bundle.manifest.arranger_id,
      harmony_comping: bundle.manifest.arranger_id, strings_pad: bundle.manifest.arranger_id, lead_phrasing: 'inherit' },
    mix_layer: { preset: 'dry_lofi' } };
  const calibratedRequest = { ...request, ...authorizedMix, calibrate_band: true, style_recipe: learnedRecipe };
  await service.invoke('music_arrange', calibratedRequest);
  const measure = async (track_id: string) => {
    const file = path.join(workspace, `measure-${track_id}.wav`);
    await service.adapter.call('export_stem', { path: file, track_id, start_beat: 0, end_beat: 8 });
    return analyzeWavBuffer(await fs.readFile(file));
  };
  project = (await service.adapter.call('project_dump')).project;
  const leadDb = (await measure(lead.track_id)).rms_dbfs;
  // Create a measured 19 dB deficit; recovery must respect the +12 dB adjustment ceiling.
  for (const track of project.tracks.filter((track: { track_id: string }) => track.track_id !== lead.track_id)) {
    const rms = (await measure(track.track_id)).rms_dbfs;
    await service.adapter.call('project_apply', { mode: 'merge', project: { tracks: [{ track_id: track.track_id,
      mix: { gain_db: track.mix.gain_db + leadDb - 19 - rms }, automation: [] }] } });
  }
  const before = (await service.adapter.call('project_dump')).project;
  for (const track of before.tracks.filter((track: { name: string }) => /bass|drums|harmony/i.test(track.name))) {
    assert.ok(leadDb - (await measure(track.track_id)).rms_dbfs > 15);
  }
  const result = await service.invoke('music_arrange', calibratedRequest);
  assert.equal(result.mix_balance.bundle_id, bundle.manifest.bundle_id);
  assert.equal(result.mix_balance.status, 'calibrated');
  const after = (await service.adapter.call('project_dump')).project;
  assert.equal(JSON.stringify(after.tracks.find((track: { track_id: string }) => track.track_id === lead.track_id)),
    JSON.stringify(before.tracks.find((track: { track_id: string }) => track.track_id === lead.track_id)));
  for (const track of after.tracks.filter((track: { name: string }) => /bass|drums|harmony/i.test(track.name))) {
    const stem = await measure(track.track_id);
    assert.ok(leadDb - stem.rms_dbfs <= 12, `${track.name}: ${stem.rms_dbfs} vs lead ${leadDb}`);
    assert.ok(stem.peak_dbfs <= -2.9);
    const gain = result.mix_balance.tracks.find((item: { track_id: string }) => item.track_id === track.track_id).gain_adjustment_db;
    assert.ok(gain > 0 && gain <= 12);
  }
  const masterPath = path.join(workspace, 'balanced.wav');
  await service.adapter.call('export_wav', { path: masterPath, start_beat: 0, end_beat: 8 });
  assert.equal(analyzeWavBuffer(await fs.readFile(masterPath)).clipped_samples, 0);
  await service.invoke('music_project', { action: 'checkpoint_restore', checkpoint_id: result.checkpoint_id, rearrangement_only: true });
  assert.deepEqual((await service.adapter.call('project_dump')).project, before);
  const call = service.adapter.call.bind(service.adapter);
  const failing = t.mock.method(service.adapter, 'call', async (op: string, ...args: any[]) => {
    if (op === 'export_stem') throw new Error('calibration_render_failed');
    return call(op, ...args);
  });
  await assert.rejects(service.invoke('music_arrange', { ...calibratedRequest, balance_from_bundle_id: bundle.manifest.bundle_id }), /rearrange_write_failed/);
  failing.mock.restore();
  assert.deepEqual((await service.adapter.call('project_dump')).project, before);
});
