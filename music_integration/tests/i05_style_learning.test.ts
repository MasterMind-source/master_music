import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MusicService } from '../packages/mcp-server/tools.js';
import { encodeMidiBuffer, parseMidiBuffer } from '../packages/core/midi-io.js';
import { StyleLibrary } from '../packages/core/style-engine.js';

const BINARY = process.env.HME_BINARY ?? '/home/master/data/workspace/projects/msater_music/headless_music_engine/build/headless_engine';

function assertNoHostLeaks(payload: unknown, label: string): void {
  const text = JSON.stringify(payload);
  for (const tok of ['/home/', '/usr/', '/tmp/', 'route_pbd_id', 'internal_path', '.headless_']) {
    assert.ok(!text.includes(tok), `unexpected internal leak (${tok}) in ${label}: ${text.slice(0, 300)}`);
  }
}

function buildReferenceLofiMidi(): Buffer {
  // 4-bar F-major swung lo-fi groove @ 104 BPM with Ch10 drums, bass, EP chords, flute lead, CC64 & CC11
  const swingOff = 0.58; // ~16% swing on offbeat 8ths
  const drumNotes = [];
  const bassNotes = [];
  const epNotes = [];
  const epCc = [];
  const leadNotes = [];
  const leadCc = [];

  const chords = [
    { root: 41, tones: [60, 64, 65, 69] }, // Fmaj7
    { root: 38, tones: [57, 60, 62, 65] }, // Dm7
    { root: 43, tones: [58, 62, 65, 67] }, // Gm7
    { root: 36, tones: [58, 60, 64, 67] }, // C7
  ];

  for (let bar = 0; bar < 4; bar += 1) {
    const b = bar * 4;
    // Drums on Ch10 (index 9)
    drumNotes.push({ pitch: 36, start: b + 0.0, length: 0.35, velocity: 102, channel: 9 });
    drumNotes.push({ pitch: 36, start: b + 2.5, length: 0.35, velocity: 96, channel: 9 });
    drumNotes.push({ pitch: 38, start: b + 1.0, length: 0.35, velocity: 94, channel: 9 });
    drumNotes.push({ pitch: 38, start: b + 3.0, length: 0.35, velocity: 96, channel: 9 });
    for (let beat = 0; beat < 4; beat += 1) {
      drumNotes.push({ pitch: 42, start: b + beat, length: 0.2, velocity: 74, channel: 9 });
      drumNotes.push({ pitch: 42, start: b + beat + swingOff, length: 0.2, velocity: 62, channel: 9 });
    }

    const ch = chords[bar]!;
    bassNotes.push({ pitch: ch.root, start: b + 0.0, length: 1.4, velocity: 92, channel: 1 });
    bassNotes.push({ pitch: ch.root + 7, start: b + 2.5, length: 1.2, velocity: 86, channel: 1 });

    epCc.push({ controller: 64, beat: b, value: 127, channel: 2 });
    epCc.push({ controller: 64, beat: b + 3.8, value: 0, channel: 2 });
    for (const p of ch.tones) {
      epNotes.push({ pitch: p, start: b + 0.0, length: 1.8, velocity: 74, channel: 2 });
      epNotes.push({ pitch: p, start: b + 2.0, length: 1.6, velocity: 68, channel: 2 });
    }

    leadNotes.push({ pitch: 77, start: b + 0.0, length: 1.0, velocity: 88, channel: 3 });
    leadNotes.push({ pitch: 76, start: b + 1.5, length: 1.0, velocity: 84, channel: 3 });
    leadNotes.push({ pitch: 72, start: b + 2.5, length: 1.2, velocity: 90, channel: 3 });
    leadCc.push({ controller: 11, beat: b + 0.0, value: 78, channel: 3 });
    leadCc.push({ controller: 11, beat: b + 2.0, value: 102, channel: 3 });
  }

  return encodeMidiBuffer({
    bpm: 104,
    numerator: 4,
    denominator: 4,
    tracks: [
      { name: 'Drums', channel: 9, notes: drumNotes },
      { name: 'Bass', channel: 1, program: 33, notes: bassNotes },
      { name: 'Electric Piano', channel: 2, program: 4, notes: epNotes, cc: epCc },
      { name: 'Flute Lead', channel: 3, program: 73, notes: leadNotes, cc: leadCc },
    ],
  });
}

test('I05 unit: pure TypeScript SMF encode/decode round-trip fidelity', () => {
  const buf = buildReferenceLofiMidi();
  const parsed = parseMidiBuffer(buf);
  assert.equal(Math.round(parsed.bpm), 104);
  assert.equal(parsed.numerator, 4);
  assert.equal(parsed.denominator, 4);
  assert.equal(parsed.tracks.length, 4);
  assert.equal(parsed.tracks[0]!.is_drums, true);
  assert.equal(parsed.tracks[0]!.channel, 9);
  assert.ok(parsed.tracks[2]!.cc.some((c) => c.controller === 64));
  assert.ok(parsed.tracks[3]!.cc.some((c) => c.controller === 11));
});

test('I05 real engine: reference MIDI learning -> StyleLibrary persistence/CRUD/blend -> 32-bar blueprint -> WAV render', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i05-style-'));
  const svc = new MusicService({ binary: BINARY, workspace: ws, backend: 'dummy' });
  try {
    await svc.start();

    // 1) Write reference MIDI in workspace sandbox & learn StyleProfile
    const refRel = 'references/city_lofi_ref.mid';
    const refAbs = path.join(ws, refRel);
    await fs.mkdir(path.dirname(refAbs), { recursive: true });
    await fs.writeFile(refAbs, buildReferenceLofiMidi());

    const learned = await svc.invoke('music_style', {
      action: 'learn_midi',
      reference_paths: [refRel],
      save_as: 'user.city_lofi',
      name: 'City Lo-Fi Reference',
      tags: ['citypop', 'lofi', 'reference'],
    });
    assertNoHostLeaks(learned, 'music_style(learn_midi)');
    assert.equal(learned.evidence_layer, 'fact');
    assert.equal(learned.saved, true);
    assert.equal(Math.round(learned.measured_facts.bpms[0]), 104);
    assert.equal(learned.measured_facts.estimated_key, 'F');
    assert.equal(learned.measured_facts.estimated_mode, 'major');
    assert.ok(learned.measured_facts.swing_ratio >= 0.12 && learned.measured_facts.swing_ratio <= 0.22);
    assert.deepEqual([...learned.measured_facts.detected_roles].sort(), ['bass', 'drums', 'harmony', 'lead']);
    assert.equal(learned.profile.cc_profile.uses_sustain, true);
    assert.equal(learned.profile.cc_profile.uses_expression, true);

    // 2) Builtin styles migrated + CRUD + builtin protection + restart persistence
    const listed = await svc.invoke('music_style', { action: 'list' });
    const styleIds = listed.styles.map((s: any) => s.style_id);
    for (const builtinId of ['pop_ballad', 'cinematic', 'lofi_jazz', 'electronic', 'band_rock', 'user.city_lofi']) {
      assert.ok(styleIds.includes(builtinId), `missing expected style ${builtinId}`);
    }

    await assert.rejects(
      () => svc.invoke('music_style', { action: 'delete', style_id: 'lofi_jazz' }),
      (e: any) => e?.code === 'builtin_style_protected',
    );

    await svc.invoke('music_style', {
      action: 'update',
      style_id: 'user.city_lofi',
      patch: { tags: ['citypop', 'lofi', 'curated-by-user'] },
    });

    // Fresh StyleLibrary instance confirms disk persistence
    const reloadedLib = new StyleLibrary(ws);
    const persisted = await reloadedLib.get('user.city_lofi');
    assert.deepEqual(persisted.tags, ['citypop', 'lofi', 'curated-by-user']);

    // 3) Style blending: 70% lofi_jazz (84 BPM) + 30% user.city_lofi (104 BPM) -> ~90 BPM
    const blended = await svc.invoke('music_style', {
      action: 'blend',
      style_a: 'lofi_jazz',
      style_b: 'user.city_lofi',
      weight_a: 0.7,
      new_style_id: 'user.lofi_city_blend',
      name: '70% Lo-Fi Jazz + 30% City Lo-Fi',
    });
    assertNoHostLeaks(blended, 'music_style(blend)');
    assert.equal(blended.blended, true);
    assert.ok(blended.profile.default_bpm >= 88 && blended.profile.default_bpm <= 92);
    assert.ok(blended.profile.tags.includes('blended'));

    // 4) Generate 32-bar blueprint & arrange + render real WAV from blended style
    const bp = await svc.invoke('music_style', {
      action: 'blueprint',
      style_id: 'user.lofi_city_blend',
      total_bars: 32,
    });
    assertNoHostLeaks(bp, 'music_style(blueprint)');
    assert.equal(bp.blueprint.total_bars, 32);
    assert.equal(bp.blueprint.sections.length, 6);
    assert.equal(bp.blueprint.sections[bp.blueprint.sections.length - 1].end_bar, 32);

    const proj = await svc.invoke('music_project', { action: 'create', name: 'i05-blended-render' });
    const setup = await svc.invoke('music_arrange', {
      action: 'setup_from_blueprint',
      style_id: 'user.lofi_city_blend',
      total_bars: 16,
      roles: ['drums', 'bass', 'harmony', 'lead'],
    });
    assertNoHostLeaks(setup, 'music_arrange(setup_from_blueprint)');
    assert.equal(setup.tracks.length, 4);

    const byRole = Object.fromEntries(setup.tracks.map((t: any) => [t.role, t.track_id]));
    await svc.invoke('music_arrange', {
      action: 'expand_chords',
      track_id: byRole.harmony,
      chords: ['Fmaj7', 'Dm7', 'Gm7', 'C7'],
      start_bar: 0,
      end_bar: 4,
      pattern: 'syncopated',
    });
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: byRole.bass,
      notes: [
        { pitch: 41, start: 0, length: 3.5, velocity: 94 },
        { pitch: 38, start: 4, length: 3.5, velocity: 92 },
        { pitch: 43, start: 8, length: 3.5, velocity: 92 },
        { pitch: 36, start: 12, length: 3.5, velocity: 94 },
      ],
    });
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: byRole.drums,
      notes: [
        { pitch: 36, start: 0, length: 0.4, velocity: 102 },
        { pitch: 38, start: 1, length: 0.4, velocity: 94 },
        { pitch: 36, start: 2, length: 0.4, velocity: 100 },
        { pitch: 38, start: 3, length: 0.4, velocity: 96 },
      ],
    });
    await svc.invoke('music_mix', { action: 'apply_style_mix', style_id: 'user.lofi_city_blend' });

    const wav = await svc.invoke('music_audition_render', {
      action: 'export_wav',
      session_id: proj.session_id,
      artifact: 'artifacts/i05_blended.wav',
      start_bar: 0,
      end_bar: 2,
    });
    assertNoHostLeaks(wav, 'music_audition_render(export_wav)');
    assert.equal(wav.sample_rate, 48000);
    assert.equal(wav.non_silent, true);

    // Extract style DNA directly from current open session via music_analyze(mode='style_profile')
    const sessionDna = await svc.invoke('music_analyze', {
      mode: 'style_profile',
      from_current_session: true,
    });
    assertNoHostLeaks(sessionDna, 'music_analyze(style_profile)');
    assert.equal(sessionDna.evidence_layer, 'fact');
    assert.ok(sessionDna.measured_facts.total_notes >= 16);

    await svc.invoke('music_project', { action: 'close' });

    // Delete custom blended style & verify removal
    const del = await svc.invoke('music_style', { action: 'delete', style_id: 'user.lofi_city_blend' });
    assert.equal(del.removed, true);
  } finally {
    await svc.adapter.close();
    await fs.rm(ws, { recursive: true, force: true });
  }
});
