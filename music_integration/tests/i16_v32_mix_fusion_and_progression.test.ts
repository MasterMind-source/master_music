import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  grooveProviders, instrumentRealizers, resolveSoundboxBalancePolicy, resolveTasteProfile,
} from '../packages/core/arrangement-seams.js';
import {
  compileArrangementSpec, renderGenericSeamSection, validateArrangementSpec,
} from '../packages/core/arrangement-spec.js';
import type { Note, SessionSummary } from '../packages/core/contracts.js';
import {
  buildSoundboxMixPlan, computeSafeCalibratedGains, computeSafeMasterTrimDb,
} from '../packages/core/soundbox-mix.js';
import { BUILTIN_STYLES, generateStyleBlueprint } from '../packages/core/style-engine.js';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

const policy = resolveSoundboxBalancePolicy('band_glued');
const roles = ['lead', 'bass', 'harmony', 'drums', 'strings'];
const tracks = roles.map((role) => ({ track_id: role, role, channel: role === 'drums' ? 9 : 0 }));
const style = BUILTIN_STYLES.find(({ style_id }) => style_id === 'pop_ballad')!;
const masterCompressor = { enable: 1, threshold: -16, ratio: 2, attack: 15, release: 120, makeup: 0 };
const masterLimiter = { enable: 1, drive_db: 5.5, ceiling_db: -1.0, release_ms: 60.0 };
const leadEq = { enable: 1, low_gain: -2, band4_gain: -1 };
const bassEq = { enable: 1, low_gain: -1.5, band1_gain: -1.0 };
const backingEq = { enable: 1, low_gain: -2, band3_gain: -1.5, band4_gain: -1.5 };
const stringsEq = { enable: 1, low_gain: -4.0, band1_gain: -3.5 };
const gluedFx = [
  { eq: leadEq, reverb: { blend: 0.03, room_size: 0.52 } },
  { eq: bassEq, reverb: undefined },
  { eq: backingEq, reverb: { blend: 0.08, room_size: 0.58 } },
  { eq: undefined, reverb: undefined },
  { eq: stringsEq, reverb: { blend: 0.14, room_size: 0.64 } },
];

test('I16 v32_glued plans dry bass EQ and master compression and limiting', () => {
  const blueprint = generateStyleBlueprint(style, { total_bars: 8, roles });
  const spec = compileArrangementSpec(blueprint, { balance_policy: policy });
  assert.equal(spec.policy_id, 'band_glued');
  assert.deepEqual(Object.entries(policy.roles).map(([role, b]) =>
    [role, b.pan, b.depth, b.target_relative_rms_db, b.activity_kind]), [
    ['lead', 0, 'front', 0, 'sustained'], ['bass', 0, 'mid', -4.5, 'sustained'],
    ['harmony', -0.22, 'mid', -4, 'sustained'], ['drums', 0, 'mid', -5.5, 'transient'],
    ['strings', 0.24, 'back', -13.5, 'sustained'], ['unknown', 0, 'mid', -5, 'sustained'],
  ]);
  const mix = buildSoundboxMixPlan(spec, tracks, blueprint, { profile: 'v32_glued' });
  assert.deepEqual(mix.tracks.map(({ eq, reverb }) => ({ eq, reverb })), gluedFx);
  const eq = mix.tracks.find(({ role }) => role === 'strings')!.eq!;
  assert.equal(Object.hasOwn(eq, 'band3_gain'), false);
  assert.equal(Object.hasOwn(eq, 'band4_gain'), false);
  for (const track of mix.tracks.filter(({ role }) => role === 'bass' || role === 'drums')) {
    assert.equal(Object.hasOwn(track, 'reverb'), false, track.role);
  }
  assert.deepEqual(mix.master_compressor, masterCompressor);
  assert.deepEqual(mix.master_limiter, masterLimiter);
  const basic = buildSoundboxMixPlan(spec, tracks, blueprint);
  assert.deepEqual(basic, buildSoundboxMixPlan(spec, tracks, blueprint, { profile: 'v31_basic' }));
  assert.equal(Object.hasOwn(basic, 'master_compressor'), false);
  assert.equal(Object.hasOwn(basic, 'master_limiter'), false);
  assert.ok(basic.tracks.every((track) => !Object.hasOwn(track, 'eq')));
  assert.deepEqual(basic.tracks.map(({ reverb }) => reverb), [
    undefined, { blend: 0.18, room_size: 0.68 }, { blend: 0.18, room_size: 0.68 },
    undefined, { blend: 0.32, room_size: 0.8 },
  ]);
  assert.deepEqual(mix.tracks.map(({ pan, gain_automation }) => ({ pan, gain_automation })),
    basic.tracks.map(({ pan, gain_automation }) => ({ pan, gain_automation })));
});

test('I16 strings stay out of quiet non-orchestral sections and retain the chorus lift', () => {
  const activeRoles = ['lead', 'harmony', 'strings'];
  const makeBlueprint = (styleId: string) => {
    const selected = BUILTIN_STYLES.find(({ style_id }) => style_id === styleId)!;
    const blueprint = generateStyleBlueprint(selected, { total_bars: 12, roles });
    const template = blueprint.sections[0]!;
    blueprint.sections = [
      { ...template, id: 'intro', name: 'Intro', role: 'intro', start_bar: 0, end_bar: 4, energy_target: 0.4, active_roles: activeRoles },
      { ...template, id: 'verse', name: 'Verse', role: 'verse', start_bar: 4, end_bar: 8, energy_target: 0.55, active_roles: activeRoles },
      { ...template, id: 'chorus', name: 'Chorus', role: 'chorus', start_bar: 8, end_bar: 12, energy_target: 0.85, active_roles: activeRoles },
    ];
    return blueprint;
  };

  const pop = compileArrangementSpec(makeBlueprint('pop_ballad'));
  for (const id of ['intro', 'verse']) {
    assert.equal(pop.section_plans.find(({ section_id }) => section_id === id)!.effective_active_roles.includes('strings'), false);
  }
  assert.equal(pop.section_plans.find(({ section_id }) => section_id === 'chorus')!.effective_active_roles.includes('strings'), true);

  for (const styleId of ['cinematic', 'light_orchestral']) {
    const orchestral = compileArrangementSpec(makeBlueprint(styleId));
    assert.ok(orchestral.section_plans.find(({ section_id }) => section_id === 'intro')!.effective_active_roles.includes('strings'), styleId);
  }
  const cinematicTaste = compileArrangementSpec(makeBlueprint('pop_ballad'), { taste_profile: 'cinematic_dramatic' });
  assert.ok(cinematicTaste.section_plans.find(({ section_id }) => section_id === 'intro')!.effective_active_roles.includes('strings'));

  for (const role of ['intro', 'verse', 'outro', 'pre_chorus'] as const) {
    for (const energy of [0.59, 0.6]) {
      const blueprint = makeBlueprint('pop_ballad');
      blueprint.sections[0] = { ...blueprint.sections[0]!, role, energy_target: energy };
      const spec = compileArrangementSpec(blueprint);
      assert.equal(spec.section_plans[0]!.effective_active_roles.includes('strings'), role === 'pre_chorus' || energy >= 0.6);
    }
  }
  const sparse = makeBlueprint('pop_ballad');
  sparse.sections[0]!.active_roles = ['harmony', 'strings'];
  assert.ok(compileArrangementSpec(sparse).section_plans[0]!.effective_active_roles.includes('strings'));
  const unsubtracted = compileArrangementSpec(makeBlueprint('pop_ballad'), {
    taste_profile: { ...resolveTasteProfile(), subtraction_bias: 0 },
  });
  assert.ok(unsubtracted.section_plans[0]!.effective_active_roles.includes('strings'));
});

test('I16 orchestral strings velocity and CC11 stay restrained in Pre-Chorus and swell in Chorus', () => {
  const strings = instrumentRealizers.get('orchestral_strings_realizer');
  const groove = grooveProviders.get().buildGrooveGrid({ numerator: 4, denominator: 4 }, 'pop_ballad', 0.65);
  const realize = (intensity: number, sectionRole: string) => strings.realize({
    track: { track_id: 'strings', role: 'strings', channel: 2 }, groove, range: { start: 0, end: 4 },
    pitch_corridor: [58, 82],
    voicings: [{ bar: 0, start_beat: 0, end_beat: 4, symbol: 'C', pitches: [60, 64, 67, 72], bass_pitch: 36, intensity }],
    section_context: { section_id: sectionRole, section_role: sectionRole, active_roles: ['lead', 'harmony', 'strings'],
      bass_present: false, harmony_dense: true, lead_gaps: [], bpm: 120 },
  });
  const preChorus = realize(0.65, 'pre_chorus');
  const chorus = realize(0.88, 'chorus');
  const preVelocity = Math.max(...preChorus.notes.map(({ velocity }) => velocity));
  const chorusVelocity = Math.max(...chorus.notes.map(({ velocity }) => velocity));
  assert.ok(preVelocity >= 50 && preVelocity <= 64, String(preVelocity));
  assert.ok(chorusVelocity >= 70 && chorusVelocity <= 78, String(chorusVelocity));
  assert.ok(chorusVelocity - preVelocity >= 8, `${preVelocity} -> ${chorusVelocity}`);
  assert.ok(Math.max(...preChorus.cc.map(({ value }) => value)) <= 76);
  assert.ok(preChorus.cc[0]!.value >= 44 && preChorus.cc[0]!.value <= 56);
  assert.ok(Math.abs(preChorus.cc.at(-1)!.value - preChorus.cc[0]!.value) <= 1);
  assert.equal(chorus.cc[0]!.value, 60);
  assert.equal(Math.max(...chorus.cc.map(({ value }) => value)), 88);
  assert.equal(chorus.cc.at(-1)!.value, 62);
  for (const intensity of [0, 0.3, 0.719, 0.72, 1]) {
    const result = realize(intensity, 'custom');
    const [low, high] = intensity < 0.72 ? [50, 64] as const : [70, 78] as const;
    assert.ok(result.notes.length > 0 && result.notes.every(({ velocity }) => velocity >= low && velocity <= high));
  }
});

test('I16 calibration produces absolute gains capped by probe headroom and skips invalid probes', () => {
  const rejected = [
    { role: 'drums', advisory_volume_db: 6, used_fallback: true },
    { role: 'harmony', advisory_volume_db: 4, warnings: ['probe_silent'] },
    { role: 'strings', advisory_volume_db: 4, warnings: ['probe_fallback_used'] },
    { role: 'lead', advisory_volume_db: 6, probe_flags: ['probe_silent'] },
    { role: 'lead', advisory_volume_db: 6, error_code: 'preview_failed' },
    { role: 'bass', advisory_volume_db: NaN },
  ];
  const probes = [
    { track_id: 'track-1', role: 'lead', advisory_volume_db: 9, measured_peak_dbfs: -0.5 },
    { track_id: 'track-2', role: 'bass', advisory_volume_db: 20, measured_peak_dbfs: -22 },
    { role: 'strings', advisory_volume_db: -32, measured_peak_dbfs: -20 },
    { role: 'harmony', advisory_volume_db: 3, measured_peak_dbfs: -5, advisory_by_track: [
      { track_id: 'track-3', role: 'harmony', advisory_volume_db: 3 },
      { track_id: 'track-4', role: 'drums', advisory_volume_db: -1 },
    ] },
    ...rejected,
  ];
  const gains = computeSafeCalibratedGains(probes, policy);
  assert.deepEqual(gains, {
    gains_by_role: { lead: -2.5, bass: 6, strings: -24, harmony: 2, drums: -1 },
    gains_by_track: { 'track-1': -2.5, 'track-2': 6, 'track-3': 2, 'track-4': -1 },
    skipped: rejected,
  });
  assert.equal(-0.5 + gains.gains_by_track['track-1']!, -3);
  assert.deepEqual(computeSafeCalibratedGains(probes, policy), gains);
  assert.equal(computeSafeCalibratedGains([
    { role: 'strings', advisory_volume_db: -6, measured_rms_dbfs: -30, measured_peak_dbfs: -15 },
  ], policy, { target_rms_dbfs: -20 }).gains_by_role.strings, -3.5);
});

test('I16 master trim accounts for the current fader and respects peak, gain and silence limits', () => {
  const measured = -0.25;
  const gain = computeSafeMasterTrimDb(measured, -4);
  assert.equal(gain, -4.75);
  assert.equal(measured + gain - (-4), -1);
  assert.equal(computeSafeMasterTrimDb(-1, gain), gain);
  assert.equal(computeSafeMasterTrimDb(-20, 0), 6);
  assert.equal(computeSafeMasterTrimDb(-20, -2, { max_master_gain_db: 3 }), 3);
  assert.equal(computeSafeMasterTrimDb(0, -24), -24);
  assert.equal(computeSafeMasterTrimDb(-10, -5, { target_peak_dbfs: -4 }), 1);
  for (const silent of [-81, -Infinity, NaN]) assert.equal(computeSafeMasterTrimDb(silent, -5), -5);
});

test('I16 repeated verse varies each idiom even when rendered as a single section', () => {
  const blueprint = generateStyleBlueprint(style, { total_bars: 8, roles });
  const verse = {
    ...blueprint.sections[0]!, active_roles: roles, energy_target: 0.55, harmony_progression: ['C:I'],
  };
  blueprint.sections = [
    { ...verse, id: 'verse_1', name: 'Verse 1', role: 'verse', start_bar: 0, end_bar: 4 },
    { ...verse, id: 'verse_2', name: 'Verse 2', role: 'verse', start_bar: 4, end_bar: 8 },
  ];
  for (const harmony of ['guitar_fingerstyle_realizer', 'pop_piano_comp_realizer']) {
    const spec = compileArrangementSpec(blueprint, {
      arrangement_preset: 'pop_ballad_band', balance_policy: policy, realizer_ids: { harmony },
      taste_profile: 'cinematic_dramatic', // Explicitly keep strings in both quiet verses to exercise repetition.
    });
    const json = JSON.stringify(spec);
    assert.ok(!json.includes('occurrence_index'));
    assert.deepEqual(validateArrangementSpec(JSON.parse(json)), spec);

    const full = renderGenericSeamSection(spec, blueprint, tracks, { start: 0, end: 32 });
    const partial = renderGenericSeamSection(spec, blueprint, tracks, { start: 16, end: 32 });
    const isolated = renderGenericSeamSection({
      ...spec, section_plans: [spec.section_plans[1]!],
    }, blueprint, tracks, { start: 16, end: 32 });
    assert.deepEqual(partial.section_ids, ['verse_2']);
    for (const track of full.tracks) {
      const second = partial.tracks.find(({ track_id }) => track_id === track.track_id)!;
      assert.deepEqual(second.notes, track.notes.filter(({ start }) => start >= 16));
      assert.deepEqual(second.cc, track.cc?.filter(({ beat }) => beat >= 16));
      if (!['harmony', 'drums', 'strings'].includes(track.track_id)) continue;
      const first = track.notes.filter(({ start }) => start < 16);
      assert.ok(first.length > 0, track.track_id);
      assert.ok(second.notes.length > first.length, track.track_id);
      assert.ok(second.notes.length > isolated.tracks.find(({ track_id }) => track_id === track.track_id)!.notes.length);
      const [low, high] = spec.soundbox_budget[track.track_id]!.pitch_corridor;
      assert.ok(second.notes.every(({ pitch, velocity }) => pitch >= low && pitch <= high && velocity >= 1 && velocity <= 127));
    }
    assert.equal(JSON.stringify(spec), json);
  }
});

test('I16 real Lite renders the glued band with master limiting and five audible stems', async (t) => {
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const workspace = await fs.mkdtemp(path.resolve('.tmp-i16-'));
  const service = new MusicService({ binary, workspace, backend: 'dummy', engineKind: 'lite' });
  t.after(async () => {
    try {
      await service.close();
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
  await service.start();
  assert.equal(V2_TOOL_NAMES.length, 10);
  await service.invoke('music_project', { action: 'create', name: 'I16 Glued Band' });
  // A pre-existing master compressor must be updated in place.
  await service.adapter.call('effect_attach', { track_id: 'master', effect_id: 'compressor', parameters: { makeup: 6 } });
  const setup = await service.invoke('music_arrange', {
    action: 'setup_from_blueprint', style_id: style.style_id, total_bars: 8, roles,
    arrangement_preset: 'pop_ballad_band', balance_policy: policy.policy_id,
    apply_soundbox_mix: true, allow_master: true, allow_effects: true, soundbox_mix_profile: 'v32_glued',
  });
  assert.deepEqual(setup.soundbox_mix_applied, { tracks_updated: 5, reverbs_attached: 3 });
  assert.equal(setup.arrangement_spec.policy_id, policy.policy_id);
  const ids = new Map<string, string>(setup.tracks.map(({ role, track_id }: { role: string; track_id: string }) => [role, track_id]));
  for (const [index, role] of roles.entries()) {
    const { effects } = await service.adapter.call('effect_query', { track_id: ids.get(role) });
    const { eq, reverb } = gluedFx[index]!;
    assert.deepEqual(effects.map(({ effect_id }: { effect_id: string }) => effect_id), [
      ...(eq ? ['eq'] : []), ...(reverb ? ['reverb'] : []),
    ]);
    if (eq) assert.partialDeepStrictEqual(effects[0].parameters, eq);
    if (reverb) assert.partialDeepStrictEqual(effects.at(-1).parameters, reverb);
    const { mix } = await service.adapter.call('mix_get', { track_id: ids.get(role) });
    assert.equal(mix.pan, policy.roles[role]!.pan);
  }
  const { effects: masterEffects } = await service.adapter.call('effect_query', { track_id: 'master' });
  assert.deepEqual(masterEffects.map(({ effect_id }: { effect_id: string }) => effect_id), ['compressor', 'limiter']);
  assert.partialDeepStrictEqual(masterEffects[0].parameters, masterCompressor);
  assert.deepEqual(masterEffects[1].parameters, masterLimiter);

  const calibration = await service.invoke('music_sound', { action: 'calibrate', policy_id: policy.policy_id });
  const calibrated = computeSafeCalibratedGains(calibration.probes, policy);
  assert.deepEqual(calibrated.skipped, []);
  assert.equal(Object.keys(calibrated.gains_by_track).length, 5);
  for (const [track_id, volume_db] of Object.entries(calibrated.gains_by_track)) {
    // Lift the quieter strings performance while keeping it behind the foreground.
    const gain = track_id === ids.get('strings') ? volume_db + 4 : volume_db;
    await service.invoke('music_mix', { action: 'update', track_id, volume_db: gain });
  }

  const range = { start_bar: 0, end_bar: setup.blueprint.total_bars };
  const chorus = setup.arrangement_spec.section_plans.find(({ section_id }: { section_id: string }) => section_id === 'chorus');
  const lead: Note[] = [];
  for (let bar = chorus.start_bar; bar < chorus.end_bar; bar += 1) {
    lead.push({ pitch: 81, start: bar * 4, length: 1.5, velocity: 54, channel: 0 });
  }
  await service.invoke('music_arrange', { action: 'edit_midi', track_id: ids.get('lead'), notes: lead });
  for (const stage of ['accompaniment', 'glue']) {
    const result = await service.invoke('music_arrange', {
      action: 'apply_arranger_stage', arranger_id: 'generic_seam', stage, ...range,
      expected_revision: service.adapter.getRevision(), operation_id: stage,
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(result.tracks_updated.length, stage === 'glue' ? 1 : 3);
  }

  const midi = await service.invoke('music_analyze', { mode: 'midi', ...range, sections: setup.blueprint.sections });
  assert.deepEqual(midi.lil_warnings.filter(({ code }: { code: string }) => code === 'lil_actual_warning'), []);
  const audit = await service.invoke('music_analyze', { mode: 'stem_audit', ...range, policy_id: policy.policy_id });
  assert.equal(audit.stems.length, 5);
  for (const stem of audit.stems) {
    assert.equal(stem.status, 'audible', JSON.stringify(stem));
    if (stem.role === 'strings') {
      for (const role of ['lead', 'harmony']) {
        const foreground = audit.stems.find((other: { role: string }) => other.role === role);
        assert.ok(stem.active_rms_dbfs < foreground.active_rms_dbfs - 3, JSON.stringify({ stem, foreground }));
      }
    }
  }

  // Drive the master past the ceiling to exercise the limiter after the fader.
  await service.invoke('music_mix', { action: 'update', track_id: 'master', volume_db: 6 });
  for (const preset_id of ['gm.electric_bass_finger', 'gm.acoustic_bass']) {
    await service.invoke('music_sound', {
      action: 'bind', track_id: ids.get('bass'), sound_id: 'sf2.fluidr3_gm', preset_id,
    });
    const artifact = `artifacts/glued-${preset_id}.wav`;
    await service.invoke('music_audition_render', { action: 'export_wav', artifact, ...range });
    const wav = await service.invoke('music_analyze', { mode: 'audio', artifact });
    assert.equal(wav.non_silent, true, preset_id);
    assert.equal(wav.clipped_samples, 0, preset_id);
    assert.ok(wav.peak_dbfs >= -1.1 && wav.peak_dbfs <= -0.9, JSON.stringify({ preset_id, wav }));
    assert.ok(!wav.technical_flags.includes('low_end_heavy'), JSON.stringify({ preset_id, wav }));
    t.diagnostic(`${preset_id} master peak ${wav.peak_dbfs} dBFS`);
  }

  const stringsId = ids.get('strings')!;
  const stringsStem = audit.stems.find(({ track_id }: { track_id: string }) => track_id === stringsId);
  const summary: SessionSummary = await service.invoke('music_inspect', { include_notes: true });
  const strings = summary.tracks.find(({ track_id }) => track_id === stringsId)!;
  assert.ok(strings.notes?.length);
  // Hold binding, fader, CC11 and FX fixed to verify the supportive performance remains audible.
  await service.adapter.call('midi_range_replace', {
    track_id: stringsId, start: 0, end: range.end_bar * 4,
    notes: strings.notes.map((note) => ({ ...note, velocity: note.velocity - 12 })),
  });
  const baselineArtifact = 'artifacts/strings-reduced-velocity.wav';
  await service.invoke('music_audition_render', { action: 'export_stem', track_id: stringsId, artifact: baselineArtifact, ...range });
  const baseline = await service.invoke('music_analyze', { mode: 'audio', artifact: baselineArtifact });
  assert.ok(stringsStem.rms_dbfs > baseline.rms_dbfs + 1, JSON.stringify({ stringsStem, baseline }));
  assert.ok(stringsStem.active_rms_dbfs > -60, JSON.stringify(stringsStem));
  t.diagnostic(`Strings RMS ${baseline.rms_dbfs} → ${stringsStem.rms_dbfs} dBFS`);

  await service.invoke('music_project', { action: 'close' });
  await service.invoke('music_project', { action: 'create', name: 'I16 Pre-existing Limiter' });
  const customLimiter = { enable: 0, drive_db: 2, ceiling_db: -3, release_ms: 80 };
  await service.invoke('music_mix', {
    action: 'update', track_id: 'master', effect: { action: 'attach', effect_id: 'limiter', params: customLimiter },
  });
  const updated = await service.invoke('music_mix', {
    action: 'update', track_id: 'master', effect: { action: 'set', effect_id: 'limiter', params: { drive_db: 3, ceiling_db: -2 } },
  });
  assert.deepEqual(updated.effect.parameters, { ...customLimiter, drive_db: 3, ceiling_db: -2 });
  await service.invoke('music_arrange', {
    action: 'setup_from_blueprint', style_id: style.style_id, total_bars: 8, roles: ['bass'],
    apply_soundbox_mix: true, allow_master: true, allow_effects: true, soundbox_mix_profile: 'v32_glued',
  });
  const { effects: updatedMasterEffects } = await service.adapter.call('effect_query', { track_id: 'master' });
  assert.deepEqual(updatedMasterEffects.map(({ effect_id }: { effect_id: string }) => effect_id), ['compressor', 'limiter']);
  assert.deepEqual(updatedMasterEffects[1].parameters, masterLimiter);
});

test('Lite mix updates apply multi-parameter effects in one revision per attach or set', async t => {
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const workspace = await fs.mkdtemp(path.resolve('.tmp-i16-effects-'));
  const service = new MusicService({ binary, workspace, backend: 'dummy', engineKind: 'lite' });
  t.after(async () => {
    try {
      await service.close();
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'Effects' });
  const track_id = 'master';
  const effects = [
    ['reverb', 'reverb', { blend: 0.2, room_size: 0.75 }, { blend: 0.4, room_size: 0.9 }],
    ['eq', 'eq', { low_gain: -3, band2_gain: 2, high_gain: 4 }, { low_gain: -5, band2_gain: 0, high_gain: 1 }],
    ['comp', 'compressor', { threshold: -12, ratio: 2 }, { threshold: -18, ratio: 3 }],
    ['limiter', 'limiter', { drive_db: 1, ceiling_db: -2 }, { drive_db: 2, ceiling_db: -3 }],
  ] as const;
  for (const [id, canonical, initial, updated] of effects) {
    const start = service.adapter.getRevision();
    const attach = { track_id, ...(id === 'reverb' ? { volume_db: -4 } : {}), expected_revision: start, operation_id: 'attach-' + id,
      effect: { action: 'attach', effect_id: id, params: initial } };
    const receipt = await service.invoke('music_mix', attach);
    assert.equal(receipt.revision, start + 1);
    const { mix } = await service.adapter.call('mix_get', { track_id });
    assert.equal(mix.gain_db ?? mix.volume_db, -4);
    const query = async () => (await service.adapter.call('effect_query', { track_id })).effects
      .find((effect: { effect_id: string }) => effect.effect_id === canonical);
    assert.partialDeepStrictEqual((await query()).parameters, initial);
    assert.deepEqual(await service.invoke('music_mix', attach), receipt);
    assert.equal(service.adapter.getRevision(), receipt.revision);
    const set = await service.invoke('music_mix', { track_id, expected_revision: receipt.revision,
      effect: { action: 'set', effect_id: id, params: updated } });
    assert.equal(set.revision, receipt.revision + 1);
    assert.partialDeepStrictEqual((await query()).parameters, updated);
    await service.invoke('music_mix', { track_id, expected_revision: set.revision,
      effect: { action: 'remove', effect_id: id } });
    assert.equal(await query(), undefined);
  }
});

test('Lite saves and renders track and master Stage 1 EQ and reverb parameters via music_mix', async t => {
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const workspace = await fs.mkdtemp(path.resolve('.tmp-stage2-effects-'));
  const service = new MusicService({ binary, workspace, backend: 'dummy', engineKind: 'lite' });
  t.after(async () => { await service.close(); await fs.rm(workspace, { recursive: true, force: true }); });
  await service.start();
  const { session_id } = await service.invoke('music_project', { action: 'create', name: 'Stage 2 mix' });
  const { track_id } = await service.invoke('music_arrange', { action: 'create_track', name: 'Lead', kind: 'midi' });
  await service.invoke('music_sound', { action: 'bind', track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano' });
  await service.invoke('music_arrange', { action: 'edit_midi', track_id, notes: [{ pitch: 60, start: 0, length: 2, velocity: 90 }] });
  const render = (label: string) => service.invoke('music_audition_render', {
    action: 'export_wav', artifact: 'artifacts/' + label + '.wav', start_bar: 0, end_bar: 1,
  });
  const dry = await render('dry');
  const cases = [
    { effect_id: 'eq', initial: { hp_freq: 70, lp_freq: 8000 }, final: { hp_freq: 400, lp_freq: 3000 } },
    { effect_id: 'reverb', initial: { blend: 0.2, room_size: 0.6, damping: 0.2, pre_delay_ms: 18 },
      final: { blend: 0.4, room_size: 0.8, damping: 0.7, pre_delay_ms: 36 } },
  ];
  const verify = async (id: string, effect: typeof cases[number], params: object) => {
    const { effects } = await service.adapter.call('effect_query', { track_id: id });
    assert.partialDeepStrictEqual(effects.find((item: any) => item.effect_id === effect.effect_id).parameters, params);
  };
  for (const id of [track_id, 'master']) {
    for (const effect of cases) {
      for (const [action, params] of [['attach', effect.initial], ['set', effect.final]] as const) {
        await service.invoke('music_mix', { action: 'update', track_id: id, effect: { action, effect_id: effect.effect_id, params } });
        await verify(id, effect, params);
      }
    }
  }
  await service.invoke('music_project', { action: 'save' });
  await service.invoke('music_project', { action: 'reopen', session_id });
  for (const id of [track_id, 'master']) for (const effect of cases) await verify(id, effect, effect.final);
  const wet = await render('wet');
  assert.equal(wet.non_silent, true);
  assert.ok(wet.engine.tail_samples > 0);
  assert.equal(wet.frames, dry.frames + wet.engine.tail_samples);
  assert.notEqual(wet.sha256, dry.sha256);
});

test('Ardour rejects Lite-only and multiple effect parameters before writing a fader', async t => {
  const workspace = await fs.mkdtemp(path.resolve('.tmp-stage2-ardour-mix-'));
  const service = new MusicService({ binary: 'unused', workspace, engineKind: 'ardour' });
  t.after(async () => { await service.close(); await fs.rm(workspace, { recursive: true, force: true }); });
  let fader = -5;
  service.adapter.getSessionId = () => 'test-ardour';
  (service.adapter as any).call = async (op: string, body: any) => {
    if (op === 'mix_set') fader = body.gain_db;
    else if (op === 'mix_get') return { mix: { gain_db: fader } };
    else throw new Error('unexpected operation ' + op);
  };
  const invalid = [
    { effect_id: 'eq', params: { low_gain: 1, high_gain: 2 } },
    ...['hp_freq', 'lp_freq', 'damping', 'pre_delay_ms'].map(key => ({
      effect_id: key.endsWith('freq') ? 'eq' : 'reverb', params: { [key]: 1 },
    })),
  ];
  for (const effect of invalid) {
    await assert.rejects(service.invoke('music_mix', {
      action: 'update', track_id: 'track', volume_db: -8, effect: { action: 'set', ...effect },
    }), { category: 'unsupported', code: 'effect_params_require_lite' });
    assert.equal((await service.adapter.call('mix_get', { track_id: 'track' })).mix.gain_db, -5);
  }
});
