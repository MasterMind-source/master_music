import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_FORMS,
  FormLibrary,
  FormProfile,
  allocateSectionBars,
  learnFormFromMidiBuffers,
  learnFormFromParsedMidis,
  resolveHarmonySlot,
} from '../packages/core/form-engine.js';
import { BUILTIN_STYLES, generateStyleBlueprint } from '../packages/core/style-engine.js';
import { encodeMidiBuffer, parseMidiBuffer } from '../packages/core/midi-io.js';
import { MusicService } from '../packages/mcp-server/tools.js';

const BINARY = process.env.HME_BINARY ?? '/home/master/data/workspace/projects/msater_music/headless_music_engine/build/headless_engine';

function assertNoHostLeaks(payload: unknown, label: string): void {
  const text = JSON.stringify(payload);
  for (const tok of ['/home/', '/usr/', '/tmp/', 'route_pbd_id', 'internal_path', '.headless_']) {
    assert.ok(!text.includes(tok), `unexpected internal leak (${tok}) in ${label}: ${text.slice(0, 300)}`);
  }
}

/** Synthesize a clear 24-bar A(8)-B(8)-A'(8) multi-track MIDI with contrasting instrumentation, harmony & velocity. */
function buildClearAbaMidi(opts: { numerator?: number; denominator?: number; bpm?: number; anacrusis?: boolean } = {}): Buffer {
  const num = opts.numerator ?? 4;
  const den = opts.denominator ?? 4;
  const bpb = (num * 4) / den;
  const offsetBars = opts.anacrusis ? 1 : 0;

  const drumNotes: any[] = [];
  const bassNotes: any[] = [];
  const harmonyNotes: any[] = [];
  const leadNotes: any[] = [];

  if (opts.anacrusis) {
    // 2 sparse pickup notes in the second half of bar 0
    leadNotes.push({ pitch: 67, start: bpb * 0.5, length: 0.4, velocity: 72, channel: 3 });
    leadNotes.push({ pitch: 69, start: bpb * 0.75, length: 0.4, velocity: 76, channel: 3 });
  }

  for (let bar = 0; bar < 24; bar += 1) {
    const b = (bar + offsetBars) * bpb;
    const isB = bar >= 8 && bar < 16;

    if (!isB) {
      // Section A / A': quiet F-major groove, 2 tracks (harmony + soft bass)
      const root = bar % 2 === 0 ? 41 : 38; // F2 / D2
      bassNotes.push({ pitch: root, start: b, length: bpb * 0.75, velocity: 68, channel: 1 });
      for (const p of bar % 2 === 0 ? [53, 57, 60] : [50, 53, 57]) {
        harmonyNotes.push({ pitch: p, start: b, length: bpb * 0.8, velocity: 62, channel: 2 });
      }
    } else {
      // Section B: loud dense D-minor/A-major contrast with drums + high lead + syncopated bass
      for (let step = 0; step < Math.floor(bpb * 2); step += 1) {
        const t = b + step * 0.5;
        drumNotes.push({ pitch: step % 2 === 0 ? 36 : 38, start: t, length: 0.25, velocity: 112, channel: 9 });
        drumNotes.push({ pitch: 42, start: t, length: 0.2, velocity: 98, channel: 9 });
      }
      const root = bar % 2 === 0 ? 45 : 40; // A2 / E2
      bassNotes.push({ pitch: root, start: b, length: 0.9, velocity: 108, channel: 1 });
      bassNotes.push({ pitch: root + 7, start: b + bpb * 0.5, length: 0.9, velocity: 104, channel: 1 });
      for (const p of bar % 2 === 0 ? [64, 68, 71, 76] : [61, 64, 68, 73]) {
        harmonyNotes.push({ pitch: p, start: b, length: bpb * 0.4, velocity: 102, channel: 2 });
        harmonyNotes.push({ pitch: p, start: b + bpb * 0.5, length: bpb * 0.4, velocity: 104, channel: 2 });
      }
      leadNotes.push({ pitch: 81, start: b, length: 0.7, velocity: 114, channel: 3 });
      leadNotes.push({ pitch: 83, start: b + bpb * 0.35, length: 0.7, velocity: 116, channel: 3 });
      leadNotes.push({ pitch: 84, start: b + bpb * 0.7, length: 0.7, velocity: 118, channel: 3 });
    }
  }

  return encodeMidiBuffer({
    bpm: opts.bpm ?? 112,
    numerator: num,
    denominator: den,
    tracks: [
      { name: 'Drums', channel: 9, notes: drumNotes },
      { name: 'Bass', channel: 1, program: 33, notes: bassNotes },
      { name: 'Piano', channel: 2, program: 0, notes: harmonyNotes },
      { name: 'Lead', channel: 3, program: 73, notes: leadNotes },
    ],
  });
}

/** Synthesize a single-track solo piano MIDI (16 bars: soft low Theme A -> loud high Contrast B). */
function buildSoloPianoMidi(): Buffer {
  const notes: any[] = [];
  for (let bar = 0; bar < 16; bar += 1) {
    const b = bar * 4;
    if (bar < 8) {
      notes.push({ pitch: 48, start: b, length: 1.8, velocity: 58, channel: 0 });
      notes.push({ pitch: 55, start: b + 2, length: 1.8, velocity: 60, channel: 0 });
    } else {
      for (let s = 0; s < 8; s += 1) {
        notes.push({ pitch: 74 + (s % 4) * 2, start: b + s * 0.5, length: 0.4, velocity: 108, channel: 0 });
      }
    }
  }
  return encodeMidiBuffer({
    bpm: 88,
    numerator: 4,
    denominator: 4,
    tracks: [{ name: 'Solo Piano', channel: 0, program: 0, notes }],
  });
}

/** Synthesize a flat 16-bar identical loop with zero structural contrast. */
function buildFlatLoopMidi(bars = 16): Buffer {
  const notes: any[] = [];
  for (let bar = 0; bar < bars; bar += 1) {
    const b = bar * 4;
    notes.push({ pitch: 60, start: b, length: 1.0, velocity: 80, channel: 0 });
    notes.push({ pitch: 64, start: b + 1, length: 1.0, velocity: 80, channel: 0 });
    notes.push({ pitch: 67, start: b + 2, length: 1.0, velocity: 80, channel: 0 });
    notes.push({ pitch: 72, start: b + 3, length: 1.0, velocity: 80, channel: 0 });
  }
  return encodeMidiBuffer({
    bpm: 100,
    numerator: 4,
    denominator: 4,
    tracks: [{ name: 'Flat', channel: 0, program: 0, notes }],
  });
}

test('I07 unit: 6 built-in forms + Style x Form orthogonal blueprints + 256-bar & min-2-bar guards', () => {
  const ids = BUILTIN_FORMS.map((f) => f.form_id);
  for (const expected of [
    'compact_6part',
    'pop_standard',
    'hiphop_boom_bap',
    'jazz_aaba',
    'classical_aba',
    'electronic_build_drop',
  ]) {
    assert.ok(ids.includes(expected), `missing builtin form ${expected}`);
  }

  // Orthogonal Style x Form combinations: same lofi_jazz style with jazz_aaba vs pop_standard
  const lofi = BUILTIN_STYLES.find((s) => s.style_id === 'lofi_jazz')!;
  const jazzForm = BUILTIN_FORMS.find((f) => f.form_id === 'jazz_aaba')!;
  const popForm = BUILTIN_FORMS.find((f) => f.form_id === 'pop_standard')!;

  const bpJazz = generateStyleBlueprint(lofi, { form: jazzForm, total_bars: 48 });
  const bpPop = generateStyleBlueprint(lofi, { form: popForm, total_bars: 64 });

  assert.equal(bpJazz.form_id, 'jazz_aaba');
  assert.equal(bpJazz.anchor_section_id, 'head_a1');
  assert.equal(bpJazz.sections.length, 7);
  assert.equal(bpJazz.sections[bpJazz.sections.length - 1]!.end_bar, 48);

  assert.equal(bpPop.form_id, 'pop_standard');
  assert.equal(bpPop.anchor_section_id, 'chorus_1');
  assert.equal(bpPop.sections.length, 10);
  assert.equal(bpPop.sections[bpPop.sections.length - 1]!.end_bar, 64);
  assert.equal(bpPop.sections.find((s) => s.id === 'chorus_2')?.relation_to?.source_section_id, 'chorus_1');

  // 256-bar upper boundary
  const bp256 = generateStyleBlueprint(lofi, { form: popForm, total_bars: 256 });
  assert.equal(bp256.total_bars, 256);
  assert.equal(bp256.sections[0]!.start_bar, 0);
  assert.equal(bp256.sections[bp256.sections.length - 1]!.end_bar, 256);
  for (let i = 0; i < bp256.sections.length; i += 1) {
    const s = bp256.sections[i]!;
    assert.ok(s.end_bar - s.start_bar >= 2, `section ${s.id} must have >= 2 bars`);
    if (i > 0) assert.equal(s.start_bar, bp256.sections[i - 1]!.end_bar);
  }

  // Error guards: > 256, < 8, and total_bars < sections.length * 2
  assert.throws(() => allocateSectionBars(popForm, 257), (e: any) => e?.code === 'invalid_total_bars');
  assert.throws(() => allocateSectionBars(popForm, 6), (e: any) => e?.code === 'invalid_total_bars');
  assert.throws(() => allocateSectionBars(popForm, 16), (e: any) => e?.code === 'total_bars_too_small_for_form');

  // section_overrides applied cleanly
  const allocOverride = allocateSectionBars(jazzForm, 48, { solo_chorus: { energy_target: 0.99 } });
  assert.equal(allocOverride.find((s) => s.id === 'solo_chorus')?.energy_target, 0.99);
});

test('I07 unit: non-4/4 meter blueprints + unified resolveHarmonySlot fallback chains', () => {
  const waltzStyle = {
    ...structuredClone(BUILTIN_STYLES[0]!),
    style_id: 'waltz_test',
    meter: { numerator: 3, denominator: 4 },
    harmony_progressions: {
      Verse: ['I', 'IV', 'V', 'I'],
      Chorus: ['vi', 'IV', 'I', 'V'],
    },
  };
  const classical = BUILTIN_FORMS.find((f) => f.form_id === 'classical_aba')!;
  const bp34 = generateStyleBlueprint(waltzStyle, { form: classical, total_bars: 48, key: 'G' });
  assert.deepEqual(bp34.meter, { numerator: 3, denominator: 4 });
  assert.ok(bp34.sections.every((s) => s.harmony_progression.length > 0));

  // Verify semantic slot fallbacks
  assert.deepEqual(resolveHarmonySlot(waltzStyle.harmony_progressions, 'Hook', 'hook'), ['vi', 'IV', 'I', 'V']);
  assert.deepEqual(resolveHarmonySlot(waltzStyle.harmony_progressions, 'Coda', 'outro'), ['I', 'IV', 'V', 'I']);
  assert.deepEqual(resolveHarmonySlot({}, 'Unknown', 'custom'), ['I', 'V', 'vi', 'IV']);
});

test('I07 unit: FormLibrary CRUD, builtin protection, delete persistence & concurrent atomic saves', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i07-formlib-'));
  try {
    const lib = new FormLibrary(ws);

    // Builtin protection
    await assert.rejects(
      () => lib.delete('pop_standard'),
      (e: any) => e?.code === 'builtin_form_protected',
    );
    await assert.rejects(
      () => lib.update('pop_standard', { name: 'Hacked' }),
      (e: any) => e?.code === 'builtin_form_protected',
    );

    const makeCustom = (id: string): FormProfile => ({
      form_id: id,
      name: `Custom ${id}`,
      source: 'user_saved',
      builtin: false,
      tags: ['custom', 'test'],
      default_total_bars: 24,
      anchor_section_id: 'part_b',
      evidence_layer: 'curated',
      sections: [
        {
          id: 'part_a',
          name: 'Part A',
          role: 'theme_a',
          bars: 8,
          energy_target: 0.45,
          density_target: 0.45,
          harmony_slot: 'Verse',
          active_roles: ['bass', 'harmony'],
        },
        {
          id: 'part_b',
          name: 'Part B',
          role: 'chorus',
          bars: 8,
          energy_target: 0.85,
          density_target: 0.82,
          harmony_slot: 'Chorus',
          active_roles: ['drums', 'bass', 'harmony', 'lead'],
        },
        {
          id: 'part_a2',
          name: 'Part A2',
          role: 'variation',
          bars: 8,
          energy_target: 0.60,
          density_target: 0.58,
          harmony_slot: 'Verse',
          active_roles: ['drums', 'bass', 'harmony', 'lead'],
          relation_to: { source_section_id: 'part_a', variation_hint: 'add_drums' },
        },
      ],
    });

    // Concurrent saves must serialize cleanly without corrupting library.json
    await Promise.all([
      lib.save(makeCustom('user.concurrent_1')),
      lib.save(makeCustom('user.concurrent_2')),
      lib.save(makeCustom('user.concurrent_3')),
      lib.save(makeCustom('user.concurrent_4')),
    ]);

    const reloaded = new FormLibrary(ws);
    for (let i = 1; i <= 4; i += 1) {
      const f = await reloaded.get(`user.concurrent_${i}`);
      assert.equal(f.form_id, `user.concurrent_${i}`);
    }

    // Update & delete persistence across reloads
    const updated = await reloaded.update('user.concurrent_1', { name: 'Updated Name' });
    assert.equal(updated.name, 'Updated Name');
    const delRes = await reloaded.delete('user.concurrent_2');
    assert.equal(delRes.removed, true);

    const reloadedAfterDelete = new FormLibrary(ws);
    assert.equal((await reloadedAfterDelete.get('user.concurrent_1')).name, 'Updated Name');
    await assert.rejects(
      () => reloadedAfterDelete.get('user.concurrent_2'),
      (e: any) => e?.code === 'form_not_found',
    );
  } finally {
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('I07 unit: learnFormFromParsedMidis segmentation, single-track, anacrusis, 6/8, rubato & low-confidence gate', () => {
  // 1) Clear 24-bar A-B-A multi-track MIDI
  const abaBuf = buildClearAbaMidi();
  const abaLearned = learnFormFromMidiBuffers([abaBuf], { form_id: 'learned.aba_24', name: 'Learned ABA' });
  assert.equal(abaLearned.evidence_layer, 'heuristic');
  assert.equal(abaLearned.measured_bar_summary.evidence_layer, 'fact');
  assert.equal(abaLearned.measured_bar_summary.total_bars, 24);
  assert.equal(abaLearned.confidence_level, 'heuristic_confident');
  assert.ok(abaLearned.profile.sections.length >= 3, `expected >= 3 sections, got ${abaLearned.profile.sections.length}`);
  assert.ok(
    abaLearned.profile.sections.some((s) => s.relation_to !== undefined),
    'expected recurring section A to carry relation_to',
  );

  // 2) Single-track solo piano triggers enhanced features
  const pianoLearned = learnFormFromMidiBuffers([buildSoloPianoMidi()]);
  assert.ok(pianoLearned.degradation_flags.includes('single_track_enhanced_features'));
  assert.ok(pianoLearned.profile.sections.length >= 2);

  // 3) Anacrusis (pickup bar) detection & bar-zero alignment
  const anacrusisLearned = learnFormFromMidiBuffers([buildClearAbaMidi({ anacrusis: true })]);
  assert.ok(anacrusisLearned.anacrusis_beats > 0, `expected anacrusis_beats > 0, got ${anacrusisLearned.anacrusis_beats}`);
  assert.equal(anacrusisLearned.measured_bar_summary.total_bars, 24);

  // 4) 6/8 meter (3 quarter-note beats per bar)
  const sixEightLearned = learnFormFromMidiBuffers([buildClearAbaMidi({ numerator: 6, denominator: 8, bpm: 96 })]);
  assert.equal(sixEightLearned.measured_bar_summary.beats_per_bar, 3);
  assert.equal(sixEightLearned.measured_bar_summary.total_bars, 24);

  // 5) Rubato / multi-BPM triggers degradation flag
  const rubatoLearned = learnFormFromParsedMidis([
    parseMidiBuffer(buildClearAbaMidi({ bpm: 84 })),
    parseMidiBuffer(buildClearAbaMidi({ bpm: 120 })),
  ]);
  assert.ok(rubatoLearned.degradation_flags.includes('rubato_bar_grid_only'));

  // 6) Too-short (4-bar) & completely flat uniform MIDI trigger heuristic_low_confidence
  const shortLearned = learnFormFromMidiBuffers([buildFlatLoopMidi(4)]);
  assert.equal(shortLearned.confidence_level, 'heuristic_low_confidence');
  assert.ok(shortLearned.degradation_flags.includes('too_short_for_segmentation'));

  const flatLearned = learnFormFromMidiBuffers([buildFlatLoopMidi(16)]);
  assert.equal(flatLearned.confidence_level, 'heuristic_low_confidence');
});

test('I07 MCP integration: music_style strict action validation, form CRUD, learn_form save gate & 128-bar blueprint', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i07-mcp-'));
  const svc = new MusicService({ binary: BINARY, workspace: ws, backend: 'dummy' });
  try {
    await svc.start();

    // Strict action validation
    await assert.rejects(
      () => svc.invoke('music_style', { action: 'form_get' }),
      (e: any) => e?.code === 'form_id_required',
    );
    await assert.rejects(
      () => svc.invoke('music_style', { action: 'form_save' }),
      (e: any) => e?.code === 'form_profile_required',
    );
    await assert.rejects(
      () => svc.invoke('music_style', { action: 'blueprint' }),
      (e: any) => e?.code === 'style_id_required',
    );

    // List & get built-in forms
    const listed = await svc.invoke('music_style', { action: 'form_list' });
    assertNoHostLeaks(listed, 'music_style(form_list)');
    assert.ok(listed.count >= 6);

    const got = await svc.invoke('music_style', { action: 'form_get', form_id: 'hiphop_boom_bap' });
    assert.equal(got.form.anchor_section_id, 'hook_1');

    // 128-bar blueprint via orthogonal style_id + form_id
    const bp128 = await svc.invoke('music_style', {
      action: 'blueprint',
      style_id: 'lofi_jazz',
      form_id: 'hiphop_boom_bap',
      total_bars: 128,
    });
    assertNoHostLeaks(bp128, 'music_style(blueprint 128)');
    assert.equal(bp128.blueprint.total_bars, 128);
    assert.equal(bp128.blueprint.form_id, 'hiphop_boom_bap');
    assert.equal(bp128.blueprint.sections[bp128.blueprint.sections.length - 1].end_bar, 128);

    // Write flat MIDI -> learn_form must reject auto-save without allow_low_confidence_save
    const flatRel = 'refs/flat_loop.mid';
    await fs.mkdir(path.join(ws, 'refs'), { recursive: true });
    await fs.writeFile(path.join(ws, flatRel), buildFlatLoopMidi(16));

    await assert.rejects(
      () =>
        svc.invoke('music_style', {
          action: 'learn_form',
          reference_paths: [flatRel],
          save_as: 'user.flat_blocked',
        }),
      (e: any) => e?.code === 'low_confidence_form_requires_review',
    );

    // Explicit allow_low_confidence_save: true succeeds
    const forcedSave = await svc.invoke('music_style', {
      action: 'learn_form',
      reference_paths: [flatRel],
      save_as: 'user.flat_allowed',
      allow_low_confidence_save: true,
    });
    assertNoHostLeaks(forcedSave, 'music_style(learn_form forced)');
    assert.equal(forcedSave.saved, true);
    assert.equal(forcedSave.confidence_level, 'heuristic_low_confidence');

    // Clear A-B-A MIDI saves cleanly without override
    const abaRel = 'refs/aba_24.mid';
    await fs.writeFile(path.join(ws, abaRel), buildClearAbaMidi());
    const learnedAba = await svc.invoke('music_style', {
      action: 'learn_form',
      reference_paths: [abaRel],
      save_as: 'user.learned_aba',
    });
    assertNoHostLeaks(learnedAba, 'music_style(learn_form aba)');
    assert.equal(learnedAba.saved, true);
    assert.equal(learnedAba.confidence_level, 'heuristic_confident');

    // Delete learned form via MCP
    const deleted = await svc.invoke('music_style', { action: 'form_delete', form_id: 'user.learned_aba' });
    assert.equal(deleted.removed, true);
  } finally {
    await svc.adapter.close();
    await fs.rm(ws, { recursive: true, force: true });
  }
});
