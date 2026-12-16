import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copySectionEvents, generateTransitionEvents } from '../packages/core/music-transforms.js';
import { BUILTIN_FORMS } from '../packages/core/form-engine.js';
import { analyzeFormAudit } from '../packages/core/analysis.js';
import { SessionSummary } from '../packages/core/contracts.js';
import { MusicService } from '../packages/mcp-server/tools.js';

const BINARY = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');

function makeSineWav(segments: Array<{ durationSec: number; amp: number; freq?: number }>, sampleRate = 48000): Buffer {
  const totalFrames = segments.reduce((acc, s) => acc + Math.round(s.durationSec * sampleRate), 0);
  const dataSize = totalFrames * 2; // 16-bit mono
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  let frame = 0;
  for (const seg of segments) {
    const nFrames = Math.round(seg.durationSec * sampleRate);
    const freq = seg.freq ?? 440;
    for (let i = 0; i < nFrames; i += 1) {
      const sample = Math.max(-1, Math.min(1, Math.sin((2 * Math.PI * freq * i) / sampleRate) * seg.amp));
      buf.writeInt16LE(Math.round(sample * 32767), 44 + (frame + i) * 2);
    }
    frame += nFrames;
  }
  return buf;
}

test('I08-Group1 unit: copySectionEvents overhang clip/drop/reject, CC64 closure, drum skip & overlap guard', () => {
  const notes = [
    // Overhangs start (starts at beat 3, crosses beat 4 into [4, 8))
    { pitch: 60, start: 3.0, length: 2.0, velocity: 80, channel: 0 },
    // Cleanly inside [4, 8)
    { pitch: 64, start: 5.0, length: 1.0, velocity: 84, channel: 0 },
    // Overhangs end (starts at beat 7, ends at beat 9.5 past beat 8)
    { pitch: 67, start: 7.0, length: 2.5, velocity: 88, channel: 0 },
  ];
  const cc = [{ controller: 64, beat: 4.0, value: 127, channel: 0 }];

  // 1) Default clip policy clips both overhangs strictly inside [12, 16) and appends CC64=0
  const clipped = copySectionEvents({
    notes,
    cc,
    src_start_beat: 4,
    src_end_beat: 8,
    dst_start_beat: 12,
    transpose_semitones: 2,
    velocity_scale: 1.1,
  });
  assert.equal(clipped.clipped_overhang_count, 2);
  assert.equal(clipped.notes.length, 3);
  for (const n of clipped.notes) {
    assert.ok(n.start >= 12 && n.start + n.length < 16, `note ${JSON.stringify(n)} leaked outside [12, 16)`);
  }
  assert.equal(clipped.notes[0]!.pitch, 62); // transposed +2
  assert.equal(clipped.sustain_closed, true);
  const lastCc64 = clipped.cc.filter((c) => c.controller === 64).pop();
  assert.equal(lastCc64?.value, 0);

  // 2) Drop policy removes overhanging notes
  const dropped = copySectionEvents({
    notes,
    cc: [],
    src_start_beat: 4,
    src_end_beat: 8,
    dst_start_beat: 12,
    overhang_policy: 'drop',
  });
  assert.equal(dropped.dropped_overhang_count, 2);
  assert.equal(dropped.notes.length, 1);

  // 3) Reject policy throws overhanging_source_notes
  assert.throws(
    () =>
      copySectionEvents({
        notes,
        cc: [],
        src_start_beat: 4,
        src_end_beat: 8,
        dst_start_beat: 12,
        overhang_policy: 'reject',
      }),
    (e: any) => e?.code === 'overhanging_source_notes',
  );

  // 4) Overlapping src/dst rejected
  assert.throws(
    () =>
      copySectionEvents({
        notes,
        cc: [],
        src_start_beat: 4,
        src_end_beat: 8,
        dst_start_beat: 6,
      }),
    (e: any) => e?.code === 'overlapping_copy_range',
  );

  // 5) Drums skip transpose & double_octave; density_scale thins deterministically
  const drumCopy = copySectionEvents({
    notes: [
      { pitch: 36, start: 0, length: 0.25, velocity: 100, channel: 9 },
      { pitch: 42, start: 0.5, length: 0.25, velocity: 70, channel: 9 },
      { pitch: 38, start: 1.0, length: 0.25, velocity: 95, channel: 9 },
      { pitch: 42, start: 1.5, length: 0.25, velocity: 65, channel: 9 },
    ],
    cc: [],
    src_start_beat: 0,
    src_end_beat: 4,
    dst_start_beat: 8,
    is_drums: true,
    transpose_semitones: 5,
    double_octave: true,
    density_scale: 0.5,
  });
  assert.equal(drumCopy.notes.length, 2);
  assert.ok(drumCopy.notes.every((n) => [36, 38, 42].includes(n.pitch)), 'drums must not be transposed');
});

test('I08-Group2 real engine: copy_section + all 6 apply_transition kinds + idempotency + mute_drop spares Lead', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i08-ops-'));
  const svc = new MusicService({ binary: BINARY, workspace: ws, backend: 'dummy' });
  try {
    await svc.start();
    await svc.invoke('music_project', { action: 'create', name: 'i08-section-ops' });
    const setup = await svc.invoke('music_arrange', {
      action: 'setup_from_blueprint',
      style_id: 'pop_ballad',
      form_id: 'compact_6part',
      total_bars: 16,
      roles: ['drums', 'bass', 'harmony', 'lead'],
    });
    const byRole = Object.fromEntries(setup.tracks.map((t: any) => [t.role, t.track_id]));

    // Populate bars 0-4 on all 4 tracks (including overhanging piano note + CC64 sustain)
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: byRole.drums,
      notes: [
        { pitch: 36, start: 0, length: 0.3, velocity: 100, channel: 9 },
        { pitch: 38, start: 1, length: 0.3, velocity: 95, channel: 9 },
        { pitch: 36, start: 12, length: 0.3, velocity: 100, channel: 9 },
        { pitch: 36, start: 16, length: 0.3, velocity: 102, channel: 9 },
      ],
    });
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: byRole.bass,
      notes: [
        { pitch: 36, start: 0, length: 3.5, velocity: 90, channel: 0 },
        { pitch: 41, start: 12, length: 3.5, velocity: 90, channel: 0 },
      ],
    });
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: byRole.harmony,
      notes: [
        { pitch: 60, start: 0, length: 3.5, velocity: 78, channel: 0 },
        { pitch: 64, start: 14, length: 3.0, velocity: 80, channel: 0 }, // overhangs bar 4 (beat 16)
      ],
      cc: [{ controller: 64, beat: 0, value: 127, channel: 0 }],
    });
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: byRole.lead,
      notes: [
        { pitch: 72, start: 0, length: 2.0, velocity: 88, channel: 0 },
        { pitch: 76, start: 12, length: 2.5, velocity: 90, channel: 0 },
      ],
    });

    // 1) copy_section [0, 4) -> [4, 8) with double_octave_roles=['lead'] and overhang clipping
    const copied = await svc.invoke('music_arrange', {
      action: 'copy_section',
      src_start_bar: 0,
      src_end_bar: 4,
      dst_start_bar: 4,
      velocity_scale: 1.08,
      double_octave_roles: ['lead'],
    });
    assert.ok(copied.copied_notes >= 8);
    assert.ok(copied.clipped_overhang_count >= 1);
    assert.ok(copied.sustain_closed_tracks.includes(byRole.harmony));

    // Verify no duplicate doubling when running copy_section again (replace_target=true default)
    const copiedAgain = await svc.invoke('music_arrange', {
      action: 'copy_section',
      src_start_bar: 0,
      src_end_bar: 4,
      dst_start_bar: 4,
      velocity_scale: 1.08,
      double_octave_roles: ['lead'],
    });
    assert.equal(copiedAgain.copied_notes, copied.copied_notes);

    // 2) apply_transition: drum_fill + idempotency check
    const fill1 = await svc.invoke('music_arrange', {
      action: 'apply_transition',
      boundary_bar: 4,
      kind: 'drum_fill',
      transition_bars: 1,
      seed: 77,
    });
    assert.equal(fill1.idempotent_hit, false);
    assert.ok(fill1.transition_events >= 4);

    const fill2 = await svc.invoke('music_arrange', {
      action: 'apply_transition',
      boundary_bar: 4,
      kind: 'drum_fill',
      transition_bars: 1,
      seed: 77,
    });
    assert.equal(fill2.idempotent_hit, true);
    assert.equal(fill2.transition_id, fill1.transition_id);

    // 3) cymbal_crash at bar 4 preserves existing beat-1 kick on Drums
    const crash = await svc.invoke('music_arrange', {
      action: 'apply_transition',
      boundary_bar: 4,
      kind: 'cymbal_crash',
    });
    assert.equal(crash.idempotent_hit, false);
    const drumDetail = await svc.invoke('music_inspect', {
      view: 'track_detail',
      track_id: byRole.drums,
      start_bar: 4,
      end_bar: 5,
    });
    const drumPitches = drumDetail.tracks[0].notes.map((n: any) => n.pitch);
    assert.ok(drumPitches.includes(49), 'expected Crash pitch 49 at bar 4');
    assert.ok(drumPitches.includes(36), 'cymbal_crash must preserve existing beat-1 kick pitch 36');

    // 4) mute_drop at bar 4 without track_ids must spare Lead track
    const leadBefore = await svc.invoke('music_inspect', {
      view: 'track_detail',
      track_id: byRole.lead,
      start_bar: 3,
      end_bar: 4,
    });
    assert.ok(leadBefore.tracks[0].notes.length > 0);
    const dropRes = await svc.invoke('music_arrange', {
      action: 'apply_transition',
      boundary_bar: 4,
      kind: 'mute_drop',
      transition_bars: 1,
    });
    assert.ok(!dropRes.affected_tracks.some((t: any) => t.track_id === byRole.lead));
    const leadAfter = await svc.invoke('music_inspect', {
      view: 'track_detail',
      track_id: byRole.lead,
      start_bar: 3,
      end_bar: 4,
    });
    assert.equal(leadAfter.tracks[0].notes.length, leadBefore.tracks[0].notes.length);

    // 5) turnaround_bass + cc11_swell + cc11_fade
    const bassTurn = await svc.invoke('music_arrange', {
      action: 'apply_transition',
      boundary_bar: 8,
      kind: 'turnaround_bass',
      target_root_pitch: 41,
    });
    assert.equal(bassTurn.transition_events, 4);

    const swell = await svc.invoke('music_arrange', {
      action: 'apply_transition',
      boundary_bar: 8,
      kind: 'cc11_swell',
      transition_bars: 1,
    });
    assert.ok(swell.transition_events >= 8);

    const fade = await svc.invoke('music_arrange', {
      action: 'apply_transition',
      boundary_bar: 12,
      kind: 'cc11_fade',
      transition_bars: 1,
    });
    assert.ok(fade.transition_events >= 8);
    assert.equal(generateTransitionEvents({ kind: 'cc11_fade', boundary_beat: 16, window_beats: 4 }).cc.length, 8);

    await svc.invoke('music_project', { action: 'close' });
  } finally {
    await svc.adapter.close();
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('I08-Group3 unit: form_audit 6/8 WAV slicing accuracy & reverb-tail exclusion window', () => {
  // 6/8 meter @ 120 BPM => 3 quarter-note beats/bar => 1.5s/bar => 4 bars = 6.0s per section
  // Verse (bars 0-4, 6.0s): quiet amp 0.12 for 5.6s + loud 0.90 reverb spike in last 0.4s (excluded by tail_exclude_seconds=0.5)
  // Chorus (bars 4-8, 6.0s): loud amp 0.48 throughout
  const wav = makeSineWav([
    { durationSec: 5.6, amp: 0.12, freq: 220 },
    { durationSec: 0.4, amp: 0.90, freq: 220 }, // excluded by tail window!
    { durationSec: 6.0, amp: 0.48, freq: 440 },
  ]);

  const summary: SessionSummary = {
    session_id: 'test-68',
    revision: 1,
    dirty: false,
    timeline: { bpm: 120, numerator: 6, denominator: 8, sample_rate: 48000 },
    tracks: [
      {
        track_id: 'tr_harmony',
        name: 'Piano',
        kind: 'midi',
        notes: [
          { pitch: 60, start: 0, length: 2.5, velocity: 64 },
          { pitch: 64, start: 3, length: 2.5, velocity: 66 },
          { pitch: 67, start: 12, length: 1.4, velocity: 108 },
          { pitch: 72, start: 13.5, length: 1.4, velocity: 112 },
          { pitch: 74, start: 15, length: 1.4, velocity: 110 },
          { pitch: 76, start: 16.5, length: 1.4, velocity: 114 },
        ],
        cc: [{ controller: 11, beat: 9.0, value: 60 }, { controller: 11, beat: 11.5, value: 100 }],
      },
    ],
  };

  const audited = analyzeFormAudit(summary, {
    sections: [
      { id: 'verse_1', name: 'Verse 1', role: 'verse', start_bar: 0, end_bar: 4, energy_target: 0.45 },
      { id: 'chorus_1', name: 'Chorus 1', role: 'chorus', start_bar: 4, end_bar: 8, energy_target: 0.90 },
    ],
    wavBuffer: wav,
    export_meta: { bpm: 120, numerator: 6, denominator: 8, tail_exclude_seconds: 0.5 },
  });

  assert.equal(audited.timeline.beats_per_bar, 3);
  assert.equal(audited.wav_analyzed, true);
  assert.equal(audited.per_section[0]!.wav_metrics!.tail_excluded_seconds, 0.5);
  assert.equal(audited.per_section[0]!.wav_metrics!.analyzed_seconds, 5.5);
  // 0.48 vs 0.12 => ~ +12 dB (tail spike at 5.6..6.0s was cleanly excluded!)
  assert.ok(
    audited.macro_metrics.chorus_vs_verse_delta_db! >= 10.5 && audited.macro_metrics.chorus_vs_verse_delta_db! <= 13.0,
    `expected ~12 dB delta after tail exclusion, got ${audited.macro_metrics.chorus_vs_verse_delta_db}`,
  );
  assert.ok(!audited.flag_codes.includes('chorus_not_elevated'));
});

test('built-in forms allow unadorned boundaries without default fills or crashes', () => {
  const sections = BUILTIN_FORMS.flatMap(form => form.sections);
  assert.ok(sections.some(s => s.transition_out === 'none'));
  assert.ok(sections.every(s => !['drum_fill', 'cymbal_crash'].includes(s.transition_out ?? '')));
  assert.ok(sections.every(s => !s.relation_to?.variation_hint?.includes('extra_percussion')));
});

test('I08-Group4 unit: repetition and abrupt changes are facts, not repair flags', () => {
  const loopNotes = [];
  for (let sec = 0; sec < 3; sec += 1) {
    const baseBeat = sec * 16;
    for (let bar = 0; bar < 4; bar += 1) {
      loopNotes.push({ pitch: 60, start: baseBeat + bar * 4, length: 1, velocity: 80 });
      loopNotes.push({ pitch: 64, start: baseBeat + bar * 4 + 2, length: 1, velocity: 80 });
    }
  }
  const flatSummary: SessionSummary = {
    session_id: 'flat-test',
    revision: 1,
    dirty: false,
    timeline: { bpm: 100, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [{ track_id: 'tr1', name: 'Keys', kind: 'midi', notes: loopNotes, cc: [] }],
  };
  const flatAudit = analyzeFormAudit(flatSummary, {
    sections: [
      { id: 'intro', name: 'Intro', role: 'intro', start_bar: 0, end_bar: 4, energy_target: 0.25 },
      { id: 'verse_1', name: 'Verse 1', role: 'verse', start_bar: 4, end_bar: 8, energy_target: 0.55 },
      { id: 'chorus_1', name: 'Chorus 1', role: 'chorus', start_bar: 8, end_bar: 12, energy_target: 0.92 },
    ],
  });
  assert.deepEqual(flatAudit.flag_codes, []);
  assert.deepEqual(flatAudit.diagnostic_flags, []);
  assert.equal(flatAudit.macro_metrics.instrumentation_change_count, 0);
  assert.equal(flatAudit.macro_metrics.section_similarity_matrix[0]![1], 1);
  assert.equal(flatAudit.macro_metrics.chorus_vs_verse_density_ratio, 1);
  assert.ok(!Object.keys(flatAudit.macro_metrics).some(key => key.startsWith('energy_curve')));
  for (const section of flatAudit.per_section) {
    assert.equal('measured_energy' in section, false);
    assert.equal(section.mean_velocity, 80);
    assert.equal(section.notes_per_bar, 2);
    assert.deepEqual(section.active_tracks, ['tr1']);
  }
  const render = (amp: number) => analyzeFormAudit(flatSummary, {
    sections: [{ name: 'Intro', start_bar: 0, end_bar: 1 }],
    wavBuffer: makeSineWav([{ durationSec: 3, amp }]),
  });
  assert.deepEqual(render(0).flag_codes, ['all_silent']);
  assert.deepEqual(render(0.0001).flag_codes, []);

  const disjointSummary: SessionSummary = {
    session_id: 'disjoint-test',
    revision: 1,
    dirty: false,
    timeline: { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 },
    tracks: [
      {
        track_id: 'tr_keys',
        name: 'Keys',
        kind: 'midi',
        notes: [
          // Verse 1 (bars 0-4): quiet continuous long C notes right up to bar 4 (no rest, no CC11)
          { pitch: 60, start: 0, length: 4.0, velocity: 45 },
          { pitch: 60, start: 4, length: 4.0, velocity: 45 },
          { pitch: 60, start: 8, length: 4.0, velocity: 45 },
          { pitch: 60, start: 12, length: 4.0, velocity: 45 },
          // Chorus 1 (bars 4-8): loud dense C-E-G downbeat bursts
          ...Array.from({ length: 16 }, (_, k) => ({ pitch: [60, 64, 67][k % 3]!, start: 16 + k, length: 0.9, velocity: 118 })),
          // Chorus 2 (bars 8-12): off-beat F#-A#-C# only (0 pitch-class overlap, 0 beat-bin overlap with Chorus 1!)
          ...Array.from({ length: 16 }, (_, k) => ({ pitch: [66, 70, 73][k % 3]!, start: 32 + k + 0.5, length: 0.4, velocity: 112 })),
        ],
        cc: [],
      },
      {
        track_id: 'tr_drums',
        name: 'Drums',
        kind: 'midi',
        sound_binding: { sound_id: 'sf2.fluidr3_gm', midi_channel: 9 },
        notes: Array.from({ length: 32 }, (_, k) => ({ pitch: 36, start: 16 + k * 0.5, length: 0.25, velocity: 115, channel: 9 })),
        cc: [],
      },
    ],
  };
  const disjointAudit = analyzeFormAudit(disjointSummary, {
    sections: [
      { id: 'verse_1', name: 'Verse 1', role: 'verse', start_bar: 0, end_bar: 4 },
      { id: 'chorus_1', name: 'Chorus 1', role: 'chorus', start_bar: 4, end_bar: 8 },
      {
        id: 'chorus_2',
        name: 'Chorus 2',
        role: 'chorus',
        start_bar: 8,
        end_bar: 12,
        relation_to: { source_section_id: 'chorus_1' },
      },
    ],
  });
  assert.deepEqual(disjointAudit.flag_codes, []);
  assert.deepEqual(disjointAudit.per_section[1]!.texture.entering, ['tr_drums']);
  assert.ok(disjointAudit.macro_metrics.section_similarity_matrix[1]![2]! < 0.35);
});

test('desktop copies only named tracks and requires a choice only for occupied destinations', async (t) => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-desktop-copy-'));
  const svc = new MusicService({ binary: BINARY, workspace: ws, backend: 'dummy', explicitCopyTargets: true });
  t.after(async () => { try { await svc.close(); } finally { await fs.rm(ws, { recursive: true, force: true }); } });
  await svc.start();
  await svc.invoke('music_project', { action: 'create', name: 'scoped copy' });
  const add = async (name: string) => (await svc.invoke('music_arrange', { action: 'create_track', kind: 'midi', name })).track_id;
  const drums = await add('Drums'), piano = await add('Piano');
  const write = (track_id: string, notes: object[], cc: object[] = []) =>
    svc.invoke('music_arrange', { action: 'edit_midi', track_id, notes, cc });
  const note = (pitch: number, start: number, length = 0.5) => ({ pitch, start, length, velocity: 90 });
  const control = (beat: number, value: number) => ({ beat, controller: 11, value, channel: 0 });
  await write(drums, [note(36, 0), note(38, 12)], [control(0, 80), control(8, 40)]);
  await write(piano, [note(60, 0), note(62, 4), note(65, 15.75, 0.5)]);
  const read = () => svc.invoke('music_inspect', { view: 'summary', include_notes: true });
  const track = (s: any, id: string) => s.tracks.find((tr: any) => tr.track_id === id);
  const params = { action: 'copy_section', src_start_bar: 0, src_end_bar: 1, dst_start_bar: 1 };
  const copy = (args: object) => svc.invoke('music_arrange', { ...params, ...args });
  const before = await read();
  for (const args of [{}, { track_ids: [] }, { track_id: drums }]) {
    await assert.rejects(copy(args), { code: 'copy_section_track_ids_required' });
  }
  await assert.rejects(svc.invoke('music_batch', { steps: [
    { op: 'music_arrange', action: 'create_track', name: 'unwanted', kind: 'midi' },
    { op: 'music_arrange', ...params },
  ] }), { code: 'copy_section_track_ids_required' });
  // Drums are empty at bar 1. Including the occupied piano must reject the whole copy before any write.
  await assert.rejects(copy({ track_ids: [drums, piano] }), { code: 'copy_section_destination_occupied' });
  assert.deepEqual(await read(), before);
  await copy({ track_ids: [drums] });
  const copied = await read();
  assert.ok(track(copied, drums).notes.some((n: any) => n.start === 4 && n.pitch === 36));
  assert.deepEqual(track(copied, piano), track(before, piano));
  // CC-only, notes at the start boundary, and a note crossing into the target all count.
  for (const [id, bar] of [[drums, 2], [drums, 3], [piano, 4]] as const) {
    await assert.rejects(copy({ track_ids: [id], dst_start_bar: bar }), { code: 'copy_section_destination_occupied' });
  }
  assert.deepEqual(await read(), copied);
  await copy({ track_ids: [drums], dst_start_bar: 2, replace_target: false });
  assert.equal(track(await read(), drums).cc.find((c: any) => c.beat === 8).value, 40);
  await copy({ track_ids: [drums], dst_start_bar: 3, replace_target: false });
  const pitches = async () => track(await read(), drums).notes.filter((n: any) => n.start === 12).map((n: any) => n.pitch).sort();
  assert.deepEqual(await pitches(), [36, 38]);
  await copy({ track_ids: [drums], dst_start_bar: 3, replace_target: true });
  assert.deepEqual(await pitches(), [36]);
  assert.deepEqual(track(await read(), piano), track(before, piano));
});

test('form WAV follows the project meter and tempo changes through the last return', () => {
  const summary: SessionSummary = {
    session_id: 'return', revision: 2, dirty:false, tracks:[],
    timeline: { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000,
      meter_map: [{beat:0,numerator:4,denominator:4},{beat:4,numerator:6,denominator:8},{beat:7,numerator:4,denominator:4}],
      tempo_map: [{beat:0,bpm:120},{beat:7,bpm:60}] },
  };
  const wavBuffer = makeSineWav([{durationSec:7.5,amp:0.25,freq:330}]);
  const sections = [0,1,2].map(i => ({name:'section-'+i,start_bar:i,end_bar:i+1}));
  const audit = analyzeFormAudit(summary, {sections,wavBuffer,
    export_meta:{bpm:120,numerator:4,denominator:4,tail_exclude_seconds:0}});
  assert.deepEqual(audit.per_section.map(s=>s.wav_metrics?.analyzed_seconds),[2,1.5,4]);
});

test('Phase 2 form profile measures channel-aware LUFS and section spectrum', () => {
  const timeline = { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 };
  const sections = [{ name: 'Verse', start_bar: 0, end_bar: 1 }, { name: 'Chorus', start_bar: 1, end_bar: 2 }];
  const summary = { timeline, tracks: [], session_id: 's', revision: 1, dirty: false };
  const wavBuffer = makeSineWav([{ durationSec: 2, amp: 0.1, freq: 440 }, { durationSec: 2, amp: 0.5, freq: 3000 }]);
  const { section_profile: profile } = analyzeFormAudit(summary, { sections, wavBuffer });
  assert.deepEqual(profile?.map(({ name, start_bar, end_bar, evidence_layer }) => ({ name, start_bar, end_bar, evidence_layer })),
    sections.map(section => ({ ...section, evidence_layer: 'fact' })));
  assert.ok(Math.abs(profile![0]!.spectral_centroid_hz! - 440) < 5);
  assert.ok(Math.abs(profile![1]!.spectral_centroid_hz! - 3000) < 5);
  assert.ok(profile![0]!.k_weighted_lufs! < profile![1]!.k_weighted_lufs!);
  assert.equal(analyzeFormAudit(summary, { sections }).section_profile, undefined);
});

test('Phase 2 protection detects unexpected automation changes on any track', async () => {
  const { protectionDiff } = await import('../packages/core/protection.js');
  const before = { tracks: [{ track_id: 'target' }, { track_id: 'other' }] };
  for (const track_id of ['target', 'other']) {
    const after = structuredClone(before);
    Object.assign(after.tracks.find(track => track.track_id === track_id)!, { automation: [{ parameter: 'pan', points: [{ beat: 0, value: 0.5 }] }] });
    const diff = protectionDiff({ before, after, targetTrackId: 'target', startBeat: 0, endBeat: 4 });
    assert.equal(diff.find(item => item.kind === 'mix')?.passed, false);
  }
});
