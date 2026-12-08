import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { analyzeMidiSummary } from '../packages/core/analysis.js';
import {
  GenericGrooveAndHarmonyProvider, GenericInstrumentIdiomRealizer, instrumentRealizers,
} from '../packages/core/arrangement-seams.js';
import { applyDeterministicHumanize, compileArrangementSpec, renderGenericSeamSection } from '../packages/core/arrangement-spec.js';
import type { ArrangementSpec } from '../packages/core/arrangement-spec.js';
import type { Note } from '../packages/core/contracts.js';
import { BUILTIN_STYLES, generateStyleBlueprint } from '../packages/core/style-engine.js';
import { MusicService } from '../packages/mcp-server/tools.js';

const style = BUILTIN_STYLES.find(({ style_id }) => style_id === 'pop_ballad')!;

test('I14 sub-bar harmony splits evenly and generated bass/harmony have zero actual LIL warnings', () => {
  const blueprint = generateStyleBlueprint(style, { total_bars: 8, roles: ['lead', 'bass', 'harmony', 'drums', 'strings'] });
  const section = { ...blueprint.sections[0]!, start_bar: 0, end_bar: 1, harmony_progression: ['C | G/B'] };
  const provider = new GenericGrooveAndHarmonyProvider();
  const grid = provider.buildGrooveGrid(blueprint.meter, blueprint.style_id, 0.5, [0, 2]);
  const voicings = provider.voiceSectionHarmony(section, grid);
  assert.equal(voicings.length, 2);
  assert.deepEqual(voicings.map(({ symbol }) => symbol), ['C', 'G/B']);
  assert.deepEqual(voicings.map(({ start_beat, end_beat }) => [start_beat, end_beat]), [[0, 2], [2, 4]]);
  const realizer = new GenericInstrumentIdiomRealizer();
  const tracks = ['bass', 'harmony'].map((role) => ({ track_id: role, role, channel: 0 }));
  const summary = {
    session_id: 'i14', revision: 1, dirty: false,
    timeline: { numerator: 4, denominator: 4, beats: 4, steps: 16, accents: [0, 8], bpm: 120, sample_rate: 48000 },
    tracks: tracks.map((track) => ({ ...track, kind: 'midi', ...realizer.realize({
      track, voicings, groove: grid, range: { start: 0, end: 4 }, pitch_corridor: track.role === 'bass' ? [28, 55] : [55, 74],
    }) })),
  };
  assert.equal(analyzeMidiSummary(summary).lil_warnings.filter(({ code }) => code === 'lil_actual_warning').length, 0);
  const plain = provider.voiceSectionHarmony({ ...section, harmony_progression: ['Cmaj7'] }, grid);
  assert.equal(plain.length, 1);
  assert.equal(plain[0]!.end_beat - plain[0]!.start_beat, 4);
});

test('I14 section realizer overrides route by role, fall back by meter, and propagate SectionContext', () => {
  const blueprint = generateStyleBlueprint(style, { meter: { numerator: 3, denominator: 4 }, total_bars: 8,
    roles: ['lead', 'bass', 'harmony', 'drums', 'strings'] });
  const target = blueprint.sections.find((section) => (section.id ?? section.name) === 'chorus') ?? blueprint.sections[0]!;
  const other = blueprint.sections.find((section) => section !== target)!;
  const seen: unknown[] = [];
  instrumentRealizers.register({
    realizer_id: 'i14_context_probe', supported_roles: ['harmony'],
    realize: (input) => { seen.push(input.section_context); return { notes: [{ pitch: 72, start: input.range!.start, length: 0.5, velocity: 70, channel: input.track.channel }], cc: [] }; },
  });
  instrumentRealizers.register({
    realizer_id: 'i14_meter_mismatch', supported_roles: ['harmony'], supported_meters: [{ numerator: 4, denominator: 4 }],
    realize: (input) => ({ notes: [{ pitch: 70, start: input.range!.start, length: 0.5, velocity: 70, channel: input.track.channel }], cc: [] }),
  });
  const spec = compileArrangementSpec(blueprint, { taste_profile: 'cinematic_dramatic', section_realizer_overrides: {
    [target.id ?? target.name]: { harmony: 'i14_meter_mismatch' }, [other.id ?? other.name]: { harmony: 'i14_context_probe' },
  } });
  assert.throws(() => compileArrangementSpec(blueprint, { section_realizer_overrides: { missing_section: { harmony: 'i14_context_probe' } } }),
    /invalid_arrangement_spec/);
  assert.throws(() => compileArrangementSpec(blueprint, { section_realizer_overrides: {
    [target.id ?? target.name]: { bass: 'i14_context_probe' },
  } }), /invalid_arrangement_spec/);
  const notes = [{ pitch: 67, start: 0.25, length: 0.5, velocity: 80, channel: 0 }];
  const recipe = renderGenericSeamSection(spec, blueprint, [{ track_id: 'harmony', role: 'harmony', channel: 0 }],
    { start: 0, end: blueprint.total_bars * 3 }, { leadNotes: notes });
  const targetNote = recipe.tracks[0]!.notes.find((note) => note.start >= target.start_bar * 3 && note.start < target.end_bar * 3)!;
  assert.notEqual(targetNote.pitch, 70, 'meter-incompatible custom realizer must use generic_default');
  assert.ok(seen.length > 0);
  const validMeterBlueprint = generateStyleBlueprint(style, { total_bars: 8, roles: ['lead', 'bass', 'harmony', 'drums', 'strings'] });
  const contextSection = compileArrangementSpec(validMeterBlueprint, { taste_profile: 'cinematic_dramatic' }).section_plans
    .find((section) => section.effective_active_roles.includes('bass') && section.effective_active_roles.includes('harmony'))!;
  const validSpec = compileArrangementSpec(validMeterBlueprint, { section_realizer_overrides: {
    [contextSection.section_id]: { harmony: 'i14_context_probe' },
  } });
  const validRange = { start: contextSection.start_bar * 4, end: contextSection.end_bar * 4 };
  const routed = renderGenericSeamSection(validSpec, validMeterBlueprint, [{ track_id: 'harmony', role: 'harmony', channel: 0 }], validRange);
  assert.equal(routed.tracks[0]!.notes[0]!.pitch, 72);
  const context = seen.at(-1) as { bass_present: boolean; lead_gaps: readonly { start: number; end: number }[] };
  assert.equal(context.bass_present, true);
  assert.ok(Array.isArray(context.lead_gaps));
});

test('I14 deterministic humanize stays inside its half-open range and shapes accents', () => {
  const notes: Note[] = Array.from({ length: 8 }, (_, index) => ({ pitch: 60 + index, start: index * 0.5, length: 0.25, velocity: 70, channel: 0 }));
  const groove = new GenericGrooveAndHarmonyProvider().buildGrooveGrid({ numerator: 4, denominator: 4 }, 'pop_ballad', 0.5);
  const range = { start: 0, end: 4 };
  const a = applyDeterministicHumanize(notes, groove, 120, range, { seed: 14, max_offset_ms: 6 });
  const b = applyDeterministicHumanize(notes, groove, 120, range, { seed: 14, max_offset_ms: 6 });
  assert.deepEqual(a, b);
  assert.ok(a.some((note, index) => note.start !== notes[index]!.start));
  assert.ok(a.some((note, index) => note.velocity !== notes[index]!.velocity));
  assert.ok(a.every((note) => note.start >= range.start && note.start + note.length <= range.end));
  assert.ok(a.every((note, index) => Math.abs(note.start - notes[index]!.start) <= 6 * 120 / 60000 + 1e-10));
});

test('I14 Lite setup applies Soundbox pan and reverb and exports audible unclipped WAV', async (t) => {
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  assert.ok(existsSync(binary), `Lite Engine binary required for I14: ${binary}`);
  const workspace = await fs.mkdtemp(path.resolve('.tmp-i14-'));
  const service = new MusicService({ binary, workspace, backend: 'dummy', engineKind: 'lite' });
  t.after(async () => { await service.close(); await fs.rm(workspace, { recursive: true, force: true }); });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'I14 Soundbox' });
  const setup = await service.invoke('music_arrange', {
    action: 'setup_from_blueprint', style_id: style.style_id, total_bars: 8,
    roles: ['bass', 'harmony', 'strings'], apply_soundbox_mix: true,
  }) as { tracks: Array<{ role: string; track_id: string }>; arrangement_spec: ArrangementSpec;
    soundbox_mix_applied: { tracks_updated: number; reverbs_attached: number } };
  assert.equal(setup.soundbox_mix_applied.tracks_updated, 3);
  assert.equal(setup.soundbox_mix_applied.reverbs_attached, 3);
  const chord: Note[] = [60, 64, 67].map((pitch) => ({ pitch, start: 0, length: 8, velocity: 85, channel: 0 }));
  for (const track of setup.tracks) await service.invoke('music_midi_edit', { track_id: track.track_id, notes: chord });
  const mix = await service.invoke('music_inspect', { include_notes: false }) as { tracks: Array<{ track_id: string; role?: string; mix?: { pan: number }; effects?: unknown[] }> };
  const harmonyId = setup.tracks.find((item) => item.role === 'harmony')!.track_id;
  assert.equal(mix.tracks.find((track) => track.track_id === harmonyId)?.mix?.pan, setup.arrangement_spec.soundbox_budget.harmony!.pan);
  const wav = await service.invoke('music_export_artifact', { artifact: 'artifacts/i14_soundbox.wav', format: 'wav' }) as { peak: number; non_silent: boolean; frames: number };
  assert.ok(wav.frames > 0);
  assert.equal(wav.non_silent, true);
  assert.ok(wav.peak < 1);
});
