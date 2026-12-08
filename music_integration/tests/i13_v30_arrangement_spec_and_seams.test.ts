import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { analyzeMidiSummary } from '../packages/core/analysis.js';
import {
  GenericGrooveAndHarmonyProvider, GenericInstrumentIdiomRealizer, GrooveProviderRegistry,
  InstrumentRealizerRegistry, grooveProviders, instrumentRealizers, listAvailableSeams,
  resolveSoundboxBalancePolicy, resolveTasteProfile,
} from '../packages/core/arrangement-seams.js';
import {
  compileArrangementSpec, renderGenericSeamSection, validateArrangementSpec,
} from '../packages/core/arrangement-spec.js';
import type { ArrangementSpec } from '../packages/core/arrangement-spec.js';
import type { ControlChange, Note, SessionSummary } from '../packages/core/contracts.js';
import { BUILTIN_STYLES, generateStyleBlueprint } from '../packages/core/style-engine.js';
import type { StyleBlueprint } from '../packages/core/style-engine.js';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

const engineBinary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
const style = BUILTIN_STYLES.find(({ style_id }) => style_id === 'lofi_jazz')!;
const meters = [
  { numerator: 4, denominator: 4, beats: 4, steps: 16, accents: [0, 8] },
  { numerator: 3, denominator: 4, beats: 3, steps: 12, accents: [0] },
  { numerator: 6, denominator: 8, beats: 3, steps: 12, accents: [0, 6] },
];
const roles = ['lead', 'bass', 'harmony', 'drums', 'strings'];
const tracks = roles.slice(1).map((role) => ({ track_id: role, role, channel: role === 'drums' ? 9 : 0 }));

function allLayers(spec: ArrangementSpec) {
  const section = spec.section_plans.find((plan) => Object.values(plan.functional_layers).flat().length === roles.length);
  assert.ok(section, 'expected a section with all five candidate roles');
  return section;
}

function assertEventBounds(notes: Note[], cc: ControlChange[], start: number, end: number) {
  const releases = new Map<string, number>();
  for (const note of notes) {
    assert.ok(note.length > 0 && note.start >= start && note.start + note.length <= end, JSON.stringify(note));
    const key = `${note.channel}:${note.pitch}`;
    assert.ok(note.start > (releases.get(key) ?? -Infinity), 'same-pitch note-off collision');
    releases.set(key, note.start + note.length);
  }
  for (const event of cc) assert.ok(event.controller === 11 && event.beat >= start && event.beat < end);
}

test('I13 taste validation and subtractive budgets preserve the blueprint corridors', () => {
  const blueprint = generateStyleBlueprint(style, { roles });
  const original = structuredClone(blueprint);
  const intimate = compileArrangementSpec(blueprint, { taste_profile: 'intimate_acoustic', policy_id: 'folk_intimate' });
  const cinematic = compileArrangementSpec(blueprint, {
    taste_profile: 'cinematic_dramatic', balance_policy: 'orchestral_wide', motif_seed: { reference_id: 'motif-a', pitches: [67, 69] },
  });
  assert.equal(intimate.schema_version, 1);
  assert.equal(intimate.policy_id, 'folk_intimate');
  assert.equal(intimate.taste_profile_id, 'intimate_acoustic');
  assert.equal(intimate.groove_provider_id, 'generic_default');
  assert.equal(intimate.realizer_ids.harmony, 'generic_default');
  assert.ok(allLayers(intimate).max_active_layers < allLayers(cinematic).max_active_layers);
  assert.deepEqual(allLayers(cinematic).effective_active_roles, roles);
  for (const section of intimate.section_plans) {
    assert.ok(section.functional_layers.foreground.length <= 1);
    assert.ok(section.effective_active_roles.length <= section.max_active_layers);
  }
  for (const [role, budget] of Object.entries(intimate.soundbox_budget)) {
    assert.deepEqual(budget.pitch_corridor, blueprint.role_profiles[role]!.pitch_range);
  }
  assert.deepEqual(blueprint, original);
  assert.deepEqual(validateArrangementSpec(JSON.parse(JSON.stringify(cinematic))), cinematic);
  const badSpecs = [
    { ...cinematic, schema_version: 2 },
    { ...cinematic, groove_grid: { ...cinematic.groove_grid, steps_per_bar: 9 } },
    { ...cinematic, section_plans: [{ ...cinematic.section_plans[0], max_active_layers: 0 }] },
    { ...cinematic, section_plans: [{
      ...cinematic.section_plans[0],
      functional_layers: { ...cinematic.section_plans[0]!.functional_layers, foreground: ['lead', 'harmony'] },
    }] },
  ];
  for (const bad of badSpecs) assert.throws(() => validateArrangementSpec(bad), /invalid_arrangement_spec/);
  const defaults = resolveTasteProfile();
  for (const bad of [
    { ...defaults, subtraction_bias: 1.01 },
    { ...defaults, subtractive_space: 0 },
    { ...defaults, typo: true },
    { ...defaults, preferred_sounds: [{ sound_id: 'gm', preset_id: 12 }] },
    '__proto__',
  ]) assert.throws(() => resolveTasteProfile(bad as never), /taste_profile/);
  const { subtraction_bias, ...preferences } = defaults;
  assert.equal(resolveTasteProfile({ ...preferences, subtractive_space: subtraction_bias }).subtraction_bias, subtraction_bias);
});

test('I13 meter grids and voice-led realizations fit clipped ranges with zero LIL violations', () => {
  const provider = new GenericGrooveAndHarmonyProvider();
  const realizer = new GenericInstrumentIdiomRealizer();
  for (const { numerator, denominator, beats, steps, accents } of meters) {
    const meter = { numerator, denominator };
    const blueprint = generateStyleBlueprint(style, { meter, roles });
    const spec = compileArrangementSpec(blueprint, { taste_profile: 'cinematic_dramatic' });
    const sectionPlan = allLayers(spec);
    const section = blueprint.sections.find(({ id }) => id === sectionPlan.section_id)!;
    assert.equal(spec.groove_grid.beats_per_bar, beats);
    assert.equal(spec.groove_grid.steps_per_bar, steps);
    assert.deepEqual(spec.groove_grid.primary_accents, accents);
    assert.deepEqual(sectionPlan.groove_grid.primary_accents, accents);
    assert.deepEqual(spec.groove_grid.harmonic_change_beats, [0]);
    const complex = { ...section, end_bar: section.start_bar + 4, harmony_progression: ['Badd9', 'Emaj7/B', 'Em7', 'Badd9'] };
    const voicings = provider.voiceSectionHarmony(complex, sectionPlan.groove_grid, 55);
    assert.equal(voicings.length, 4);
    for (const [index, voicing] of voicings.entries()) {
      assert.ok(voicing.pitches.length >= 3 && voicing.pitches.every((pitch) => pitch >= 58));
      assert.ok(voicing.bass_pitch >= 36 && voicing.bass_pitch <= 55);
      assert.equal(voicing.start_beat, (complex.start_bar + index) * beats);
      assert.equal(voicing.end_beat, voicing.start_beat + beats);
    }
    assert.equal(voicings[1]!.bass_pitch % 12, 11);
    const repeated = provider.voiceSectionHarmony({ ...complex, harmony_progression: ['Cadd9'] }, sectionPlan.groove_grid);
    for (const chord of repeated.slice(1)) assert.deepEqual(chord.pitches, repeated[0]!.pitches);
    const range = { start: complex.start_bar * beats + 0.37, end: (complex.start_bar + 2) * beats - 0.23 };
    const summary: SessionSummary = {
      session_id: 'i13', revision: 1, dirty: false, timeline: { ...meter, bpm: 120, sample_rate: 48000 },
      tracks: tracks.map((track) => {
        const events = realizer.realize({ track, voicings, groove: sectionPlan.groove_grid, range,
          pitch_corridor: spec.soundbox_budget[track.role]!.pitch_corridor });
        assert.ok(events.notes.length > 0, track.role);
        assertEventBounds(events.notes, events.cc, range.start, range.end);
        return { ...track, kind: 'midi', ...events };
      }),
    };
    assert.equal(analyzeMidiSummary(summary).lil_warnings.filter((warning) => warning.code === 'lil_actual_warning').length, 0);
    const rendered = renderGenericSeamSection(spec, blueprint, tracks, range);
    assert.deepEqual(rendered.section_ids, [sectionPlan.section_id]);
    assert.ok(rendered.tracks.every((track) => track.notes.length > 0));
    for (const track of rendered.tracks) assertEventBounds(track.notes, track.cc ?? [], range.start, range.end);
  }
});

test('I13 the registries resolve custom runtime seams by stable IDs', () => {
  assert.throws(() => new GrooveProviderRegistry().get('missing'), /unknown_groove_provider/);
  assert.throws(() => new InstrumentRealizerRegistry().register(new GenericInstrumentIdiomRealizer()), /instrument_realizer_exists/);
  const fallback = grooveProviders.get();
  let voiced = false;
  const customGroove = {
    provider_id: 'i13_test_groove',
    buildGrooveGrid: fallback.buildGrooveGrid.bind(fallback),
    voiceSectionHarmony: (...args: Parameters<typeof fallback.voiceSectionHarmony>) => {
      voiced = true;
      return fallback.voiceSectionHarmony(...args);
    },
  };
  grooveProviders.register(customGroove);
  instrumentRealizers.register({
    realizer_id: 'i13_test_harmony',
    supported_roles: ['harmony'],
    realize: ({ track, range }) => ({
      notes: [{ pitch: 72, velocity: 60, start: range!.start, length: 0.5, channel: track.channel }],
      cc: [],
    }),
  });
  const blueprint = generateStyleBlueprint(style);
  const spec = compileArrangementSpec(blueprint, { groove_provider: customGroove, realizer_ids: { harmony: 'i13_test_harmony' } });
  const recipe = renderGenericSeamSection(validateArrangementSpec(spec), blueprint, tracks, { start: 0, end: 1 });
  assert.equal(spec.groove_provider_id, 'i13_test_groove');
  assert.ok(voiced);
  assert.equal(recipe.tracks.find((track) => track.track_id === 'harmony')?.notes[0]?.pitch, 72);
});

async function serviceFor(t: import('node:test').TestContext) {
  const workspace = await fs.mkdtemp(path.resolve('.tmp-i13-'));
  const service = new MusicService({ binary: engineBinary, workspace, backend: 'dummy' });
  t.after(async () => {
    try {
      await service.close();
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
  return { workspace, service };
}

test('I13 seam discovery, blueprint compatibility, and opt-in arranger metadata use the existing tools', async (t) => {
  const { service } = await serviceFor(t);
  const available = await service.invoke('music_style', { action: 'seam_list' });
  assert.deepEqual(available, JSON.parse(JSON.stringify(listAvailableSeams())));
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.equal(available.taste_profiles.length, 3);
  assert.equal(available.balance_policies.length, 3);
  assert.deepEqual(await service.invoke('music_style', { action: 'arranger_list', style_id: style.style_id }), { count: 0, arrangers: [] });
  const { arranger } = await service.invoke('music_style', { action: 'arranger_get', arranger_id: 'generic_seam' });
  assert.equal(arranger.source, 'builtin');
  assert.deepEqual(arranger.supported_styles, ['*']);
  assert.deepEqual(arranger.supported_forms, ['*']);
  assert.deepEqual(arranger.supported_meters, []);
  const input = { action: 'blueprint', style_id: style.style_id, roles };
  const plain = await service.invoke('music_style', input);
  const preferred = await service.invoke('music_style', {
    ...input, taste_profile: { ...resolveTasteProfile('intimate_acoustic'), profile_id: 'custom_taste' },
    balance_policy: 'folk_intimate',
  });
  assert.deepEqual(preferred.blueprint, plain.blueprint);
  assert.equal(preferred.arrangement_spec.taste_profile_id, 'custom_taste');
  assert.equal(preferred.arrangement_spec.policy_id, 'folk_intimate');
  const customPolicy = await service.invoke('music_style', {
    ...input, balance_policy: { ...resolveSoundboxBalancePolicy('folk_intimate'), policy_id: 'custom_balance' },
  });
  assert.equal(customPolicy.arrangement_spec.policy_id, 'custom_balance');
  assert.deepEqual(customPolicy.arrangement_spec.soundbox_budget, preferred.arrangement_spec.soundbox_budget);
  await assert.rejects(service.invoke('music_style', { ...input, taste_profile: 'missing' }), /unknown_taste_profile/);
});

test('I13 real Engine renders and audits generic seams in 4/4, 3/4, and compound 6/8', async (t) => {
  assert.ok(existsSync(engineBinary), 'real Engine binary required for I13');
  const { workspace, service } = await serviceFor(t);
  await service.start();
  for (const { numerator, denominator, beats } of meters) {
    const project = await service.invoke('music_project', { action: 'create', name: `I13 Generic ${numerator}-${denominator}` });
    const opts = {
      style_id: style.style_id, meter: { numerator, denominator }, roles, total_bars: 16,
      taste_profile: 'cinematic_dramatic', policy_id: 'orchestral_wide',
    };
    const preview = await service.invoke('music_style', { ...opts, action: 'blueprint' });
    const setup = await service.invoke('music_arrange', { ...opts, action: 'setup_from_blueprint' });
    assert.deepEqual(setup.blueprint, preview.blueprint);
    assert.deepEqual(setup.arrangement_spec, preview.arrangement_spec);
    assert.equal(setup.style_id, opts.style_id);
    assert.equal(setup.form_id, setup.blueprint.form_id);
    assert.equal(setup.bpm, setup.blueprint.bpm);
    assert.deepEqual(Object.values(setup.role_map), roles);
    const spec = validateArrangementSpec(setup.arrangement_spec);
    const section = allLayers(spec);
    const start = section.start_bar * beats;
    const end = section.end_bar * beats;
    const sectionId = section.section_id;
    const byRole = Object.fromEntries(setup.tracks.map((track: { role: string; track_id: string }) => [track.role, track.track_id]));
    const note: Note = { pitch: 79, start: start + 0.5, length: 1, velocity: 75, channel: 0 };
    await service.invoke('music_midi_edit', { track_id: byRole.lead, notes: [note] });
    const preservedCc: ControlChange = { controller: 1, channel: 0, beat: start + 0.25, value: 36 };
    await service.invoke('music_midi_edit', { track_id: byRole.harmony, cc: [preservedCc] });
    for (const stage of ['accompaniment', 'glue'] as const) {
      const result = await service.invoke('music_arrange', {
        action: 'apply_arranger_stage', arranger_id: 'generic_seam', stage,
        section_id: sectionId, expected_revision: service.adapter.getRevision(), operation_id: stage,
      });
      assert.equal(result.status, 'succeeded');
      assert.deepEqual(new Set(result.effective_track_ids),
        new Set(stage === 'glue' ? [byRole.strings] : [byRole.bass, byRole.harmony, byRole.drums]));
      assert.ok(result.tracks_updated.every((track: { notes_written: number }) => track.notes_written > 0));
    }
    const readback: SessionSummary = await service.invoke('music_inspect', { include_notes: true });
    assert.deepEqual(readback.tracks.find((track) => track.track_id === byRole.lead)?.notes?.map((item) => item.pitch), [79]);
    const harmony = readback.tracks.find((track) => track.track_id === byRole.harmony)!;
    assert.ok(harmony.cc?.some((event) => event.controller === preservedCc.controller && event.value === preservedCc.value));
    for (const track of readback.tracks.filter((item) => item.kind === 'midi' && item.track_id !== byRole.lead)) {
      assertEventBounds(track.notes ?? [], track.cc?.filter((event) => event.controller === 11) ?? [], start, end);
    }
    const midi = await service.invoke('music_analyze', {
      mode: 'midi', start_bar: section.start_bar, end_bar: section.end_bar,
      sections: (setup.blueprint as StyleBlueprint).sections,
    });
    assert.equal(midi.lil_warnings.filter((warning: { code: string }) => warning.code === 'lil_actual_warning').length, 0);
    const audit = await service.invoke('music_analyze', { mode: 'stem_audit', section_id: sectionId });
    assert.equal(audit.policy_id, 'orchestral_wide');
    assert.ok(audit.master_audio.peak_dbfs < -0.3, JSON.stringify(audit.master_audio));
    assert.ok(!audit.blocking_flags.includes('master_clipping'));
    assert.ok(!audit.blocking_flags.includes('stem_silent_signal'), JSON.stringify({
      meter: `${numerator}/${denominator}`, stems: audit.stems.filter((stem: { status: string }) => stem.status === 'silent_signal'),
    }));
    assert.equal(audit.stems.length, roles.length);
    for (const stem of audit.stems) assert.ok(['audible', 'under_target'].includes(stem.status), JSON.stringify(stem));
    assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_stem_audit')), []);
    await service.invoke('music_project', { action: 'close', session_id: project.session_id });
  }
});
