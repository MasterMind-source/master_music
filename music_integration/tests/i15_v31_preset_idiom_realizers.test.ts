import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { grooveProviders, instrumentRealizers, listAvailableSeams } from '../packages/core/arrangement-seams.js';
import type { RealizerInput, SectionContext, VoicingPlan } from '../packages/core/arrangement-seams.js';
import { compileArrangementSpec, renderGenericSeamSection } from '../packages/core/arrangement-spec.js';
import type { Note, SessionSummary } from '../packages/core/contracts.js';
import { listArrangementPresets, registerBuiltinIdiomSeams, resolveArrangementPreset } from '../packages/core/idiom-realizers.js';
import { BUILTIN_STYLES, generateStyleBlueprint, JAZZ_SWING_OFFSET } from '../packages/core/style-engine.js';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

const meter = { numerator: 4, denominator: 4 };
const style = BUILTIN_STYLES.find(({ style_id }) => style_id === 'pop_ballad')!;
const roles = ['bass', 'harmony', 'drums', 'strings'];
const grid = grooveProviders.get().buildGrooveGrid(meter, style.style_id, 0.5);
const epsilon = 1e-9;
const noteEnd = (note: Note) => note.start + note.length;

function plan(bar: number, symbol: string, pitches: number[], intensity = 0.6, bass_pitch = 43): VoicingPlan {
  return { bar, start_beat: bar * 4, end_beat: (bar + 1) * 4, symbol, pitches, bass_pitch, intensity };
}

function context(overrides: Partial<SectionContext> = {}): SectionContext {
  return {
    section_id: 'verse', section_role: 'verse', active_roles: ['harmony'], bass_present: false, harmony_dense: false,
    lead_gaps: [], bpm: 120, ...overrides,
  };
}

function assertNotesInRange(notes: readonly Note[], start: number, end: number) {
  assert.ok(notes.length > 0);
  for (const note of notes) {
    assert.ok(note.start >= start && note.start < end && noteEnd(note) <= end + epsilon && note.length > 0,
      JSON.stringify(note));
  }
}

test('I15 guitar uses a four-fret shape, independent string releases and directional strums', () => {
  const guitar = instrumentRealizers.get('guitar_fingerstyle_realizer');
  const input: RealizerInput = {
    track: { track_id: 'guitar', role: 'harmony', channel: 0 },
    voicings: [plan(0, 'E', [64, 68, 71], 0.5), plan(1, 'F', [65, 69, 72], 0.5), plan(2, 'Am', [60, 64, 69], 0.5)],
    groove: grid, range: { start: 0, end: 12 }, pitch_corridor: [40, 78], section_context: context(),
  };
  const { notes } = guitar.realize(input);
  assert.deepEqual(guitar.realize(input).notes, notes);
  assertNotesInRange(notes, 0, 12);
  assert.ok(notes.some(({ pitch, velocity }) => pitch === 40 && velocity >= 85 && velocity <= 100));
  assert.ok(notes.some(({ pitch, velocity }) => pitch === 64 && velocity >= 45 && velocity <= 70));
  const e2 = notes.filter(({ pitch, start }) => pitch === 40 && start < 4);
  assert.equal(e2.length, 2);
  assert.ok(Math.abs(e2[1]!.start - noteEnd(e2[0]!) - 1 / 960) < epsilon, 'replucking an open string ends the first note');
  assert.equal(noteEnd(e2[1]!), 4, 'open E2 is damped at the change to F');
  assert.ok(notes.some((note) => note.pitch === 45 && note.start < 8 && noteEnd(note) > 8),
    'open A2 rings into Am when that next chord contains A');

  const withBass = guitar.realize({ ...input, section_context: context({
    active_roles: ['harmony', 'bass'], bass_present: true,
  }) }).notes;
  assert.ok(withBass.length && withBass.every(({ pitch, velocity }) => pitch >= 58 && velocity <= 70));

  const fastInput = { ...input, voicings: [plan(0, 'E', [64, 68, 71], 0.8)], range: { start: 0, end: 4 } };
  const strums = guitar.realize(fastInput).notes;
  const down = strums.filter((note) => note.start < 0.05);
  const up = strums.filter((note) => note.start > 0.5 && note.start < 0.55);
  assert.ok(down.length >= 4);
  assert.deepEqual(down.map(({ pitch }) => pitch), up.map(({ pitch }) => pitch).reverse());
  const tuning = [40, 45, 50, 55, 59, 64];
  const matches = (index: number, nextString: number, frets: number[]): boolean => {
    if (index === down.length) return Math.max(...frets) - Math.min(...frets) <= 4;
    return tuning.some((open, string) => {
      const fret = down[index]!.pitch - open;
      return string >= nextString && fret >= 0 && fret <= 19 &&
        matches(index + 1, string + 1, fret ? [...frets, fret] : frets);
    });
  };
  assert.ok(matches(0, 0, []), 'each pitch in a strum has a different standard-tuned string within one hand position');
  for (const note of down) {
    const delay = note.start * 60000 / 120;
    assert.ok(delay >= 5 - epsilon && delay <= 15 + epsilon);
  }
  const singleString = guitar.realize({ ...fastInput, pitch_corridor: [79, 83], range: { start: 0.2, end: 3.9 } }).notes;
  assertNotesInRange(singleString, 0.2, 3.9);
  assert.ok(singleString.length > 2);
  assert.ok(singleString.every((note, index) => !index || noteEnd(singleString[index - 1]!) <= note.start + epsilon));
  // E4 is the only string that can reach this corridor in the modeled fret range, even when the next attack changes pitch.
  const split = guitar.realize({ ...fastInput, pitch_corridor: [79, 83], voicings: [
    { ...plan(0, 'E', [83], 0.8), end_beat: 2 },
    { ...plan(0, 'Am', [81], 0.8), start_beat: 2 },
  ] }).notes;
  assert.ok(new Set(split.map(({ pitch }) => pitch)).size > 1);
  assert.ok(split.every((note, i) => !i || noteEnd(split[i - 1]!) <= note.start + epsilon));
});

test('I15 strings breathe through CC11, leave room for the lead and join chord changes legato', () => {
  const strings = instrumentRealizers.get('orchestral_strings_realizer');
  const input: RealizerInput = {
    track: { track_id: 'strings', role: 'strings', channel: 2 },
    voicings: [plan(0, 'Bbmaj7', [58, 65, 69, 74]), plan(1, 'Cadd9', [60, 67, 72, 74])],
    groove: grid, range: { start: 0.2, end: 7.8 }, pitch_corridor: [58, 76],
    leadNotes: [{ pitch: 79, start: 0, length: 1.5, velocity: 80 }],
    section_context: context({ lead_gaps: [{ start: 1.5, end: 4 }] }),
  };
  const { notes, cc } = strings.realize(input);
  assertNotesInRange(notes, 0.2, 7.8);
  assert.ok(cc.every((event) => event.controller === 11 && event.channel === 2 && event.beat >= 0.2 && event.beat < 7.8));
  for (const start of [0, 4]) {
    const arch = cc.filter(({ beat }) => beat >= start && beat < start + 4);
    assert.ok(arch.length >= 5 && new Set(arch.map(({ value }) => value)).size >= 3);
    assert.ok(arch.some(({ value }) => value > arch[0]!.value && value > arch.at(-1)!.value));
  }
  const neutral = strings.realize({ ...input, leadNotes: [], section_context: context() }).cc;
  for (const beat of [cc[0]!.beat, cc.find(({ beat }) => beat >= 2)!.beat]) {
    const shaped = cc.find((point) => point.beat === beat)!.value;
    const base = neutral.find((point) => point.beat === beat)!.value;
    assert.ok(beat < 1.5 ? shaped < base : shaped > base);
  }
  const legato = notes.find((note) => note.pitch === 58)!;
  assert.ok(Math.abs((noteEnd(legato) - 4) * 60000 / 120 - 8) < epsilon);
  const repeated = notes.filter(({ pitch }) => pitch === 74);
  assert.equal(repeated.length, 2);
  assert.ok(Math.abs(repeated[1]!.start - noteEnd(repeated[0]!) - 1 / 960) < epsilon);
  const lowEnergy = strings.realize({ ...input, voicings: [plan(0, 'Bbmaj7', [58, 65, 69, 74], 0.2)] }).notes;
  assert.ok(lowEnergy.length < notes.filter(({ start }) => start < 4).length);
});

test('I15 modern drums play a four-bar cycle with ghost snares, layback and fills', () => {
  const drums = instrumentRealizers.get('multi_bar_drums_realizer');
  const modern = grooveProviders.get('modern_groove_provider').buildGrooveGrid(meter, 'lofi_jazz', 0.7);
  const input: RealizerInput = {
    track: { track_id: 'drums', role: 'drums', channel: 9 },
    voicings: Array.from({ length: 5 }, (_, bar) => plan(bar, 'C', [60, 64, 67], 0.7)),
    groove: modern, range: { start: 0, end: 20 }, section_context: context(),
  };
  const { notes } = drums.realize(input);
  assertNotesInRange(notes, 0, 20);
  const signature = (bar: number) => notes.filter(({ start, pitch, velocity }) =>
    Math.floor(start / 4) === bar && (pitch === 36 || pitch === 42 || pitch === 46 || (pitch === 38 && velocity <= 42)))
    .map(({ pitch, start, velocity }) => [pitch, Math.round((start - bar * 4) * 10000), velocity]);
  assert.equal(new Set([0, 1, 2, 3].map((bar) => JSON.stringify(signature(bar)))).size, 4);
  assert.deepEqual(signature(4), signature(0));
  assert.ok(notes.some(({ pitch, velocity }) => pitch === 38 && velocity >= 28 && velocity <= 42));
  for (const snare of notes.filter(({ pitch, velocity }) => pitch === 38 && velocity > 42)) {
    const milliseconds = (snare.start - Math.floor(snare.start)) * 60000 / 120;
    assert.ok(milliseconds >= 3 - epsilon && milliseconds <= 8 + epsilon);
  }
  const fills = notes.filter(({ pitch }) => [47, 45, 41].includes(pitch));
  assert.deepEqual([...new Set(fills.map(({ start }) => Math.floor(start / 4)))], [3, 4]);
});

test('I15 providers preserve split harmony and the accompaniment responds to groove and lead gaps', () => {
  const blueprint = generateStyleBlueprint(style, { total_bars: 8, roles });
  const section = { ...blueprint.sections[0]!, start_bar: 0, end_bar: 1, harmony_progression: ['Dm7 | G7 | Cmaj7'] };
  const jazz = grooveProviders.get('jazz_swing_provider');
  const jazzGrid = jazz.buildGrooveGrid(meter, style.style_id, 0.6, [0, 4 / 3, 8 / 3]);
  assert.equal(jazzGrid.swing_ratio, JAZZ_SWING_OFFSET);
  assert.equal(jazz.buildGrooveGrid({ numerator: 3, denominator: 4 }, style.style_id, 0.6).swing_ratio, 0);
  const split = jazz.voiceSectionHarmony(section, jazzGrid);
  assert.deepEqual(split.map(({ start_beat, end_beat }) => [start_beat, end_beat]), [[0, 4 / 3], [4 / 3, 8 / 3], [8 / 3, 4]]);
  assert.deepEqual(split.map(({ pitches }) => pitches.map((pitch) => pitch % 12).sort((a, b) => a - b)),
    [[0, 4, 5, 9], [2, 5, 9, 11], [2, 4, 7, 11]]);
  assert.ok(split.every(({ pitches }) => pitches.every((pitch) => pitch >= 58)));
  assert.equal(split[1]!.pitches.find((pitch) => pitch % 12 === 11),
    split[2]!.pitches.find((pitch) => pitch % 12 === 11), 'the dominant third leads into the tonic seventh');

  const modern = grooveProviders.get('modern_groove_provider');
  const modernGrid = modern.buildGrooveGrid(meter, style.style_id, 0.6);
  assert.equal(modernGrid.steps_per_bar, 16);
  assert.ok(modernGrid.primary_accents.some((step) => step % 4 !== 0));
  const extended = modern.voiceSectionHarmony({ ...section, harmony_progression: ['C'] }, modernGrid);
  assert.deepEqual(extended[0]!.pitches.map((pitch) => pitch % 12).sort((a, b) => a - b), [0, 2, 4, 11]);
  const piano = instrumentRealizers.get('pop_piano_comp_realizer');
  const input: RealizerInput = {
    track: { track_id: 'piano', role: 'harmony', channel: 1 }, voicings: split,
    groove: jazzGrid, range: { start: 0, end: 4 }, pitch_corridor: [58, 80],
  };
  const full = piano.realize(input);
  const sparse = piano.realize({ ...input, section_context: context({ lead_gaps: [{ start: 2, end: 4 }] }) });
  assert.ok(sparse.notes.length > 0 && sparse.notes.length < full.notes.length);
  assert.ok(sparse.notes.every(({ start, pitch }) => start >= 2 && pitch >= 67));
  assert.deepEqual(full.cc.filter(({ value }) => value > 0).map(({ beat }) => beat), split.map(({ start_beat }) => start_beat));
  for (const { end_beat } of split) assert.ok(full.cc.some(({ controller, beat, value }) =>
    controller === 64 && value === 0 && beat < end_beat && end_beat - beat < 0.01));
  assert.deepEqual(full.cc.at(-1), { controller: 64, beat: 4, value: 0, channel: 1 });

  const bass = instrumentRealizers.get('walking_and_groove_bass_realizer');
  const bassInput: RealizerInput = {
    track: { track_id: 'bass', role: 'bass', channel: 0 }, range: { start: 0, end: 8 }, groove: jazzGrid,
    voicings: [plan(0, 'Cmaj7', [60, 64, 67], 0.5, 36), plan(1, 'Dm7', [62, 65, 69], 0.5, 38)],
  };
  const walk = bass.realize(bassInput).notes;
  assert.deepEqual(walk.slice(0, 5).map(({ start }) => start), [0, 1, 2, 3, 4]);
  assert.equal(Math.abs(walk[4]!.pitch - walk[3]!.pitch), 1);
  assert.ok(walk.slice(1, 5).every((note, i) => Math.abs(note.pitch - walk[i]!.pitch) <= 2));
  const syncopated = bass.realize({ ...bassInput, groove: modernGrid }).notes;
  assert.ok(syncopated.some(({ start }) => start % 1 === 0.75));
  const folk = bass.realize({
    ...bassInput, groove: grooveProviders.get().buildGrooveGrid({ numerator: 6, denominator: 8 }, style.style_id, 0.5),
    voicings: [{ ...plan(0, 'C', [60, 64, 67], 0.5, 36), end_beat: 3 }], range: { start: 0, end: 3 },
  }).notes;
  assert.deepEqual(folk.map(({ start, pitch }) => [start, pitch % 12]), [[0, 0], [1.5, 7]]);
});

test('I15 presets serialize, merge by section and role, and fall back on unsupported meters', () => {
  const blueprint = generateStyleBlueprint(style, { total_bars: 8, roles });
  const preset = resolveArrangementPreset('pop_ballad_band');
  assert.deepEqual(JSON.parse(JSON.stringify(listArrangementPresets())), listArrangementPresets());
  const pop = compileArrangementSpec(blueprint, { arrangement_preset: preset.preset_id });
  assert.deepEqual(pop.realizer_ids, preset.realizer_ids);
  assert.deepEqual(pop.section_realizer_overrides, preset.section_realizer_overrides);
  const track = { track_id: 'harmony', role: 'harmony', channel: 0 };
  const events = renderGenericSeamSection(pop, blueprint, [track], { start: 0, end: blueprint.total_bars * 4 }).tracks[0]!;
  const chorus = pop.section_plans.find(({ section_id }) => section_id === 'chorus')!;
  assert.ok(events.cc?.some(({ controller, beat }) => controller === 64 && beat >= chorus.start_bar * 4));
  assert.ok(events.cc?.every(({ controller, beat }) => controller !== 64 || (beat >= chorus.start_bar * 4 && beat < chorus.end_bar * 4)));

  const explicit = compileArrangementSpec(blueprint, {
    arrangement_preset: 'pop_ballad_band', groove_provider: 'modern_groove_provider',
    policy_id: 'folk_intimate', balance_policy: 'orchestral_wide', taste_profile: 'intimate_acoustic',
    realizer_ids: { harmony: 'generic_default' },
    section_realizer_overrides: { chorus: { harmony: 'guitar_fingerstyle_realizer', strings: 'generic_default' } },
  });
  assert.equal(explicit.groove_provider_id, 'modern_groove_provider');
  assert.equal(explicit.policy_id, 'orchestral_wide');
  assert.equal(explicit.taste_profile_id, 'intimate_acoustic');
  assert.equal(explicit.realizer_ids.harmony, 'generic_default');
  assert.equal(explicit.realizer_ids.bass, preset.realizer_ids.bass);
  assert.deepEqual(explicit.section_realizer_overrides, { chorus: { harmony: 'guitar_fingerstyle_realizer', strings: 'generic_default' } });
  assert.equal(compileArrangementSpec(blueprint, {
    arrangement_preset: 'acoustic_folk_idiom', policy_id: 'default_balanced',
  }).policy_id, 'default_balanced');
  const partialBlueprint = { ...blueprint, role_profiles: { bass: blueprint.role_profiles.bass! } };
  const partial = compileArrangementSpec(partialBlueprint, { arrangement_preset: 'pop_ballad_band' });
  assert.deepEqual(partial.realizer_ids, { bass: preset.realizer_ids.bass });
  assert.equal(partial.section_realizer_overrides, undefined);
  const noChorus = { ...blueprint, sections: [blueprint.sections[0]!], total_bars: blueprint.sections[0]!.end_bar };
  assert.equal(compileArrangementSpec(noChorus, { arrangement_preset: preset.preset_id }).section_realizer_overrides, undefined);
  for (const presetId of ['jazz_combo_modular', 'modern_groove_rnb']) {
    const sixEight = generateStyleBlueprint(style, { meter: { numerator: 6, denominator: 8 }, total_bars: 8, roles });
    const spec = compileArrangementSpec(sixEight, { arrangement_preset: presetId });
    assert.equal(spec.groove_provider_id, 'generic_default');
    assert.equal(spec.realizer_ids.harmony, 'pop_piano_comp_realizer');
  }
  assert.throws(() => compileArrangementSpec(blueprint, { arrangement_preset: 'missing' }), /unknown_arrangement_preset/);
});

const cases = [
  ['pop_ballad_band', 'pop_ballad'],
  ['acoustic_folk_idiom', 'acoustic_folk'],
  ['jazz_combo_modular', 'jazz_swing'],
  ['cinematic_orchestral', 'cinematic'],
  ['modern_groove_rnb', 'lofi_jazz'],
] as const;

test('I15 the existing MCP tools discover presets and render all five with real Lite MIDI and sound', async (t) => {
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  assert.ok(existsSync(binary), `Lite Engine binary required for I15: ${binary}`);
  const workspace = await fs.mkdtemp(path.resolve('.tmp-i15-'));
  const service = new MusicService({ binary, workspace, backend: 'dummy', engineKind: 'lite' });
  t.after(async () => {
    try {
      await service.close();
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
  registerBuiltinIdiomSeams();
  const seams = await service.invoke('music_style', { action: 'seam_list' });
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.deepEqual(seams, listAvailableSeams());
  assert.deepEqual(seams.arrangement_presets.slice(0, cases.length).map(({ preset_id }: { preset_id: string }) => preset_id), cases.map(([id]) => id));
  assert.equal(seams.groove_providers.length, 8);
  assert.equal(seams.instrument_realizers.length, 11);
  await assert.rejects(service.invoke('music_style', {
    action: 'blueprint', style_id: style.style_id, arrangement_preset: 'missing',
  }), /unknown_arrangement_preset/);
  await service.start();

  for (const [presetId, styleId] of cases) {
    await t.test(presetId, async () => {
      const project = await service.invoke('music_project', { action: 'create', name: `I15 ${presetId}` });
      try {
        const preset = resolveArrangementPreset(presetId);
        const renderRoles = presetId === 'pop_ballad_band' ? [...roles, 'lead'] : roles;
        const options = {
          style_id: styleId, arrangement_preset: presetId, total_bars: 16, roles: renderRoles,
          // Keep the intimate taste default and give strings a short exposed entry before the band arrives.
          ...(presetId === 'acoustic_folk_idiom' ? { section_overrides: { intro: { active_roles: ['strings'] } } } : {}),
        };
        const preview = await service.invoke('music_style', { action: 'blueprint', ...options });
        const setup = await service.invoke('music_arrange', { action: 'setup_from_blueprint', ...options, apply_soundbox_mix: true });
        assert.deepEqual(setup.arrangement_spec, preview.arrangement_spec);
        assert.equal(setup.arrangement_spec.arrangement_preset, presetId);
        assert.equal(setup.arrangement_spec.groove_provider_id, preset.provider_id);
        assert.equal(setup.arrangement_spec.policy_id, preset.default_policy_id);
        assert.equal(setup.arrangement_spec.taste_profile_id, preset.default_taste_profile_id);
        const range = { start_bar: 0, end_bar: setup.blueprint.total_bars };
        const guitarPedal = { controller: 64, beat: 0.25, value: 41, channel: 0 };
        const harmonyId = setup.tracks.find((track: { role: string }) => track.role === 'harmony').track_id;
        const leadNotes: Note[] = [];
        if (presetId === 'pop_ballad_band') {
          const chorus = setup.arrangement_spec.section_plans.find((plan: { section_id: string }) => plan.section_id === 'chorus');
          for (let bar = chorus.start_bar; bar < chorus.end_bar; bar += 1) {
            leadNotes.push({ pitch: 81, start: bar * 4, length: 1.5, velocity: 73, channel: 0 });
          }
          const leadId = setup.tracks.find((track: { role: string }) => track.role === 'lead').track_id;
          await service.invoke('music_midi_edit', { track_id: leadId, notes: leadNotes });
          await service.invoke('music_midi_edit', { track_id: harmonyId, cc: [guitarPedal] });
        }
        for (const stage of ['accompaniment', 'glue'] as const) {
          const result = await service.invoke('music_arrange', {
            action: 'apply_arranger_stage', arranger_id: 'generic_seam', stage, ...range,
            expected_revision: service.adapter.getRevision(), operation_id: stage,
          });
          assert.equal(result.status, 'succeeded');
          assert.equal(result.tracks_updated.length, stage === 'glue' ? 1 : 3);
          assert.ok(result.tracks_updated.every((track: { notes_written: number }) => track.notes_written > 0));
        }
        const readback: SessionSummary = await service.invoke('music_inspect', { include_notes: true });
        const stringsId = setup.tracks.find((track: { role: string }) => track.role === 'strings').track_id;
        const strings = readback.tracks.find(({ track_id }) => track_id === stringsId)!;
        assert.ok(strings.cc?.length && strings.cc.every(({ controller }) => controller === 11));
        if (presetId === 'pop_ballad_band') {
          const harmony = readback.tracks.find(({ track_id }) => track_id === harmonyId)!;
          assert.ok(harmony.cc?.some((event) => event.controller === 64 && event.beat === guitarPedal.beat && event.value === guitarPedal.value));
          assert.ok(harmony.cc?.some(({ controller, value }) => controller === 64 && value === 95));
          assert.ok(harmony.notes?.every((note) => leadNotes.every((lead) =>
            noteEnd(note) <= lead.start || note.start >= noteEnd(lead))));
        }
        const midi = await service.invoke('music_analyze', { mode: 'midi', ...range, sections: setup.blueprint.sections });
        assert.deepEqual(midi.lil_warnings.filter(({ code }: { code: string }) => code === 'lil_actual_warning'), []);
        const audit = await service.invoke('music_analyze', { mode: 'stem_audit', ...range });
        assert.equal(audit.stems.length, renderRoles.length);
        assert.equal(audit.policy_id, preset.default_policy_id);
        for (const stem of audit.stems) {
          assert.ok(['audible', 'under_target'].includes(stem.status), JSON.stringify(stem));
          assert.ok(stem.peak_dbfs < 0, JSON.stringify(stem));
        }
        const artifact = `artifacts/${presetId}.wav`;
        await service.invoke('music_audition_render', { action: 'export_wav', artifact, ...range });
        const wav = await service.invoke('music_analyze', { mode: 'audio', artifact });
        assert.ok(wav.non_silent);
        assert.equal(wav.clipped_samples, 0);
      } finally {
        await service.invoke('music_project', { action: 'close', session_id: project.session_id });
      }
    });
  }
});
