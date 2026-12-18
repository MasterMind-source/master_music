import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Sandbox } from '../packages/core/sandbox.js';
import { MusicService } from '../packages/mcp-server/tools.js';
import { parseChordSymbol, expandChords } from '../packages/core/music-transforms.js';
import { extractStyleProfileFromParsedMidis, extractStyleProfileFromMidi, generateStyleBlueprint, BUILTIN_STYLES } from '../packages/core/style-engine.js';
import { parseMidiBuffer } from '../packages/core/midi-io.js';

const ENGINE = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');

function assertNoHostLeaks(payload: unknown, label: string): void {
  const s = JSON.stringify(payload);
  assert.doesNotMatch(s, /\/(?:home|etc|var|opt|mnt)\/|route_pbd_id|\.headless_|internal_path/, `${label} leaked host path or internal id`);
}

test('I06-1: Sandbox.safeSoundPath blocks arbitrary absolute paths & symlink escapes, allows workspace & allowlist, sanitize redacts root & /etc', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'i06-sandbox-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'i06-outside-'));
  const allowDir = await fs.mkdtemp(path.join(os.tmpdir(), 'i06-allow-'));
  const prevEnv = process.env.HME_ALLOWED_SOUND_DIRS;
  try {
    const sb = new Sandbox(root);
    await sb.init();
    await fs.writeFile(path.join(outside, 'secret.sf2'), 'not-allowed');
    await fs.writeFile(path.join(allowDir, 'ok.sf2'), 'allowed');
    await fs.symlink(path.join(outside, 'secret.sf2'), path.join(allowDir, 'escape_link.sf2'));
    await fs.mkdir(path.join(root, 'sounds'), { recursive: true });
    await fs.writeFile(path.join(root, 'sounds', 'local.sf2'), 'local');

    process.env.HME_ALLOWED_SOUND_DIRS = allowDir;

    assert.throws(() => sb.safeSoundPath('/'), /sound_path_outside_allowed_dirs/);
    assert.throws(() => sb.safeSoundPath('/etc/passwd'), /sound_path_outside_allowed_dirs/);
    assert.throws(() => sb.safeSoundPath(path.join(outside, 'secret.sf2')), /sound_path_outside_allowed_dirs/);
    assert.throws(() => sb.safeSoundPath(path.join(allowDir, 'escape_link.sf2')), /sound_path_outside_allowed_dirs/);
    assert.throws(() => sb.safeSoundPath('../escape.sf2'), /workspace_path_unsafe/);

    const okRel = sb.safeSoundPath('sounds/local.sf2');
    assert.equal(okRel, path.join(root, 'sounds', 'local.sf2'));

    const okAbs = sb.safeSoundPath(path.join(allowDir, 'ok.sf2'));
    assert.ok(okAbs.endsWith('ok.sf2'));

    const sanitized = sb.sanitize({
      msg: `leaked ${root}/a/b and /etc/hosts and /var/log/test`,
      internal_path: '/opt/secret',
    }) as any;
    assert.equal('internal_path' in sanitized, false);
    assert.doesNotMatch(sanitized.msg, /\/etc\/|\/var\//);
    assert.equal(sanitized.msg.includes(root), false);
  } finally {
    if (prevEnv === undefined) delete process.env.HME_ALLOWED_SOUND_DIRS;
    else process.env.HME_ALLOWED_SOUND_DIRS = prevEnv;
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
    await fs.rm(allowDir, { recursive: true, force: true });
  }
});

test('I06-2: parseChordSymbol handles Key:Roman, secondary dominants, m11, 13, 7alt, slash bass, and rejects invalid suffixes', () => {
  const cVi = parseChordSymbol('C:vi');
  assert.equal(cVi.rootPc, 9); // A
  assert.deepEqual(cVi.intervals, [0, 3, 7]);

  const fImaj7 = parseChordSymbol('F:Imaj7');
  assert.equal(fImaj7.rootPc, 5); // F
  assert.deepEqual(fImaj7.intervals, [0, 4, 7, 11]);

  const fV13 = parseChordSymbol('F:V13');
  assert.equal(fV13.rootPc, 0); // C
  assert.ok(fV13.intervals.includes(21), '13th interval must be present');

  const fV7alt = parseChordSymbol('F:V7alt');
  assert.equal(fV7alt.rootPc, 0);
  assert.ok(fV7alt.intervals.includes(13), '7alt must include altered tension');

  const fV7ofV = parseChordSymbol('F:V7/V');
  assert.equal(fV7ofV.rootPc, 7); // G7 is V7/V in F

  const cm11 = parseChordSymbol('Cm11');
  assert.equal(cm11.rootPc, 0);
  assert.ok(cm11.intervals.includes(3) && cm11.intervals.includes(17));

  const gOverB = parseChordSymbol('G/B');
  assert.equal(gOverB.rootPc, 7);
  assert.equal(gOverB.bassPc, 11);

  assert.throws(() => parseChordSymbol('Cxyz'), /invalid_chord_symbol/);
  assert.throws(() => parseChordSymbol('G/Z'), /invalid_chord_symbol/);

  // Every chord emitted by generateStyleBlueprint for all built-in styles must expand without throwing!
  for (const style of BUILTIN_STYLES) {
    const bp = generateStyleBlueprint(style, { total_bars: 16 });
    for (const sec of bp.sections) {
      const notes = expandChords({
        chords: sec.harmony_progression,
        start_beat: sec.start_bar * 4,
        end_beat: sec.end_bar * 4,
        pattern: 'block',
      });
      assert.ok(notes.length > 0, `expandChords failed on ${style.style_id}/${sec.name}`);
    }
  }
});

test('I06-3: SMF Format 0 splits channels & Meta resets runningStatus; style-engine extracts real bar chords & 3/4 meter grid', () => {
  // Build a minimal SMF Format 0 with ch 0 (C-major/G-major chords) and ch 9 (drums), plus a Meta text event mid-stream.
  const ev: number[] = [];
  const pushBytes = (...b: number[]) => ev.push(...b);
  // Tempo 100 BPM (600000 us = 0x0927c0)
  pushBytes(0x00, 0xff, 0x51, 0x03, 0x09, 0x27, 0xc0);
  // 3/4 time signature (numerator=3, denominator=2^2=4)
  pushBytes(0x00, 0xff, 0x58, 0x04, 0x03, 0x02, 0x18, 0x08);
  // Program change ch 0 -> 4 (electric piano)
  pushBytes(0x00, 0xc0, 4);
  // Bar 1 (beats 0..3): C major chord on ch 0 + kick on ch 9
  pushBytes(0x00, 0x90, 60, 90, 0x00, 0x90, 64, 90, 0x00, 0x90, 67, 90);
  pushBytes(0x00, 0x99, 36, 100);
  // Meta text event resets running status (explicit status follows)
  pushBytes(0x00, 0xff, 0x01, 0x02, 0x68, 0x69);
  // Off after 3 quarters (tpq=96 -> 288 = 0x82 0x20)
  pushBytes(0x82, 0x20, 0x80, 60, 0, 0x00, 0x80, 64, 0, 0x00, 0x80, 67, 0, 0x00, 0x89, 36, 0);
  // Bar 2 (beats 3..6): F major chord (65, 69, 72) + snare on ch 9
  pushBytes(0x00, 0x90, 65, 90, 0x00, 0x90, 69, 90, 0x00, 0x90, 72, 90);
  pushBytes(0x00, 0x99, 38, 95);
  pushBytes(0x82, 0x20, 0x80, 65, 0, 0x00, 0x80, 69, 0, 0x00, 0x80, 72, 0, 0x00, 0x89, 38, 0);
  // Bar 3 (beats 6..9): G major chord (67, 71, 74)
  pushBytes(0x00, 0x90, 67, 90, 0x00, 0x90, 71, 90, 0x00, 0x90, 74, 90);
  pushBytes(0x82, 0x20, 0x80, 67, 0, 0x00, 0x80, 71, 0, 0x00, 0x80, 74, 0);
  // End of track
  pushBytes(0x00, 0xff, 0x2f, 0x00);

  const header = Buffer.from([
    0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
    0x00, 0x00, // Format 0
    0x00, 0x01, // 1 track
    0x00, 0x60, // tpq = 96
  ]);
  const trkHead = Buffer.alloc(8);
  trkHead.write('MTrk', 0, 'ascii');
  trkHead.writeUInt32BE(ev.length, 4);
  const midiBuf = Buffer.concat([header, trkHead, Buffer.from(ev)]);

  const parsed = parseMidiBuffer(midiBuf);
  assert.equal(parsed.format, 0);
  assert.equal(parsed.numerator, 3);
  assert.equal(parsed.denominator, 4);
  assert.equal(parsed.tracks.length, 2, 'Format 0 with ch 0 & ch 9 must split into 2 logical tracks');
  assert.ok(parsed.tracks.some((t) => t.is_drums && t.channel === 9));
  assert.ok(parsed.tracks.some((t) => !t.is_drums && t.channel === 0 && t.program === 4));

  const learned = extractStyleProfileFromMidi([midiBuf]);
  assert.equal(learned.measured_facts.steps_per_bar, 12, '3/4 bar must use 12 16th-note steps');
  assert.equal(learned.measured_facts.harmony_source, 'measured');
  assert.equal(learned.measured_facts.extracted_bar_chords.length, 3);
  assert.equal(learned.profile.role_profiles.harmony!.preset_id, 'gm.electric_piano');

  // Also test extractStyleProfileFromParsedMidis directly
  const direct = extractStyleProfileFromParsedMidis([parsed]);
  assert.equal(direct.measured_facts.harmony_source, 'measured');
});

test('I06-4: Real engine E2E — concurrent EngineAdapter calls, no-duplicate range_replace, open-session preview, full checkpoint_restore', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'i06-engine-'));
  const svc = new MusicService({ binary: ENGINE, workspace: ws, backend: 'dummy' });
  await svc.start();
  try {
    // 1) P0-4 check via MCP tool: reject arbitrary absolute path
    await assert.rejects(
      () => svc.invoke('music_sound', { action: 'scan', dir: '/etc' }),
      /sound_path_outside_allowed_dirs/,
    );

    // 2) P0-5: concurrent calls on EngineAdapter must serialize cleanly and match request_ids without hanging or scrambling
    const [rDiscover, rCatalog, rValidate] = await Promise.all([
      svc.invoke('music_inspect', { view: 'discover' }),
      svc.invoke('music_sound', { action: 'catalog' }),
      svc.invoke('music_sound', { action: 'validate' }),
    ]);
    assert.ok(Array.isArray(rDiscover.capabilities));
    assert.ok(Array.isArray(rCatalog.resources));
    assert.ok(typeof rValidate.valid === 'boolean' || Array.isArray(rValidate.results));

    // 3) Create project + 2 tracks
    await svc.invoke('music_project', { action: 'create', name: 'i06-proj' });
    await svc.invoke('music_project', { action: 'set_timeline', bpm: 96, numerator: 4, denominator: 4 });
    const t1 = await svc.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Harmony' });
    const t2 = await svc.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Lead' });
    await svc.invoke('music_sound', { action: 'bind', track_id: t1.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.electric_piano' });
    await svc.invoke('music_sound', { action: 'bind', track_id: t2.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.flute' });
    await svc.invoke('music_mix', { track_id: t1.track_id, volume_db: -9, pan: -0.2 });
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: t1.track_id,
      notes: [
        { pitch: 60, start: 0, length: 2, velocity: 85 },
        { pitch: 64, start: 2, length: 2, velocity: 85 },
      ],
    });

    // 4) P1-2: music_sound(action="preview") MUST succeed while a project session is ALREADY open!
    const preview = await svc.invoke('music_sound', {
      action: 'preview',
      sound_id: 'sf2.fluidr3_gm',
      preset_id: 'gm.piano',
      artifact: 'previews/in_session.wav',
      duration_seconds: 1.0,
    });
    assertNoHostLeaks(preview, 'open-session preview');
    assert.equal(preview.non_silent, true);
    assert.match(preview.artifact, /^artifacts\/preview-[a-f0-9-]+\.wav$/);
    const audio = await svc.invoke('music_analyze', { mode: 'audio', artifact: preview.artifact });
    assert.equal(audio.artifact, preview.artifact);
    assert.equal(audio.non_silent, true);

    // Verify main project session is completely intact after preview
    const sumAfterPreview = await svc.invoke('music_inspect', { view: 'summary', include_notes: true });
    assert.equal(sumAfterPreview.tracks.length, 2);

    // 5) P0-7: music_midi_range_replace with note outside [start, end] must throw note_outside_range and NOT double notes!
    await assert.rejects(
      () =>
        svc.invoke('music_midi_range_replace', {
          track_id: t1.track_id,
          start_beat: 0,
          end_beat: 2,
          notes: [{ pitch: 67, start: 3, length: 1, velocity: 90 }],
        }),
      /note_outside_range/,
    );
    const afterReject = await svc.invoke('music_inspect', { view: 'summary', include_notes: true });
    const hTrack = afterReject.tracks.find((t: any) => t.track_id === t1.track_id);
    assert.equal(hTrack.notes.length, 2, 'note count must remain 2 (no duplicate fallback mutation)');

    // 6) P1-4: checkpoint_save -> mutate BPM, sound_bind, mix, MIDI, add extra track -> checkpoint_restore restores ALL
    const ck = await svc.invoke('music_project', { action: 'checkpoint_save', label: 'baseline' });
    await svc.invoke('music_project', { action: 'set_timeline', bpm: 140, numerator: 3, denominator: 4 });
    await svc.invoke('music_sound', { action: 'bind', track_id: t1.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.string_ensemble' });
    await svc.invoke('music_mix', { track_id: t1.track_id, volume_db: -2, pan: 0.5 });
    await svc.invoke('music_midi_range_replace', {
      track_id: t1.track_id,
      start_beat: 0,
      end_beat: 4,
      notes: [{ pitch: 72, start: 0, length: 4, velocity: 110 }],
    });
    await svc.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'ExtraTrack' });

    const restored = await svc.invoke('music_project', { action: 'checkpoint_restore', checkpoint_id: ck.checkpoint_id });
    assertNoHostLeaks(restored, 'checkpoint_restore');
    assert.equal(restored.timeline_restored, true);
    assert.ok(restored.sound_bindings_restored.includes(t1.track_id));
    assert.deepEqual(restored.extra_in_current, ['ExtraTrack']);

    const afterRestore = await svc.invoke('music_inspect', { view: 'summary', include_notes: true });
    assert.equal(afterRestore.timeline.bpm, 96);
    assert.equal(afterRestore.timeline.numerator, 4);
    const hRestored = afterRestore.tracks.find((t: any) => t.track_id === t1.track_id);
    assert.equal(hRestored.sound_binding.preset_id, 'gm.electric_piano');
    assert.equal(hRestored.notes.length, 2);
    assert.equal(hRestored.notes[0].pitch, 60);
  } finally {
    await svc.adapter.close();
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('default Lite checkpoints restore clips; old snapshots resolve identical track names by ID before mutating', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-identity-'));
  const svc = new MusicService({ binary: ENGINE, workspace: ws, backend: 'dummy' });
  try {
    await svc.start();
    const project = (action: string, args = {}) => svc.invoke('music_project', { action, ...args });
    const arrange = (action: string, args: object) => svc.invoke('music_arrange', { action, ...args });
    const summary = () => svc.invoke('music_inspect', { view: 'summary', include_notes: true });
    const { session_id } = await project('create', { name: 'checkpoints' });
    const ids: string[] = [];
    for (const pitch of [60, 72]) {
      const { track_id } = await arrange('create_track', { kind: 'midi', name: 'Piano' });
      ids.push(track_id);
      await arrange('edit_midi', { track_id, notes: [{ pitch, start: 0, length: 1, velocity: 80 }] });
    }
    const light = await svc.invoke('music_inspect', { view: 'summary', include_notes: false });
    assert.ok(light.tracks.every((t: any) => t.note_count === 1 && !('notes' in t) && !('cc' in t)));
    const legacy = await project('checkpoint_save', { full_project: false });
    await project('checkpoint_restore', { checkpoint_id: legacy.checkpoint_id });
    assert.deepEqual((await summary()).tracks.map((t: any) => t.notes[0].pitch), [60,72]);
    const edit = async (op: object, operation_id: string) => arrange('desktop_edit', { session_id, track_id: ids[1],
      operation_id, expected_revision: (await summary()).revision, edit_action: 'apply', edit_steps: [op] });
    const created = await edit({ op:'clip_create', start:4, length:4 }, 'make-clip');
    await project('set_timeline', { bpm:108, numerator:3, denominator:4 });
    const before = await summary();
    await assert.rejects(project('checkpoint_restore', { checkpoint_id: legacy.checkpoint_id }), /checkpoint_track_incompatible/);
    assert.deepEqual(await summary(), before);
    const snapshot = await project('checkpoint_save');
    const clips = () => svc.invoke('music_inspect', { view:'clips', track_id:ids[1] });
    const original = (await clips()).clips;
    await edit({op:'clip_delete', clip_id:created.steps[0].clip_id}, 'delete-clip');
    await project('checkpoint_restore', {checkpoint_id:snapshot.checkpoint_id});
    assert.deepEqual((await clips()).clips, original);
    await edit({op:'track_delete'}, 'delete-track');
    await arrange('create_track', { kind:'midi', name:'Piano' });
    const ambiguous = await summary();
    await assert.rejects(project('checkpoint_restore', { checkpoint_id:legacy.checkpoint_id }), /ambiguous_checkpoint_track/);
    assert.deepEqual(await summary(), ambiguous);
  } finally { await svc.close(); await fs.rm(ws, {recursive:true, force:true}); }
});

test('default mix and stems include the last audio frame with or without MIDI', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'audio-end-'));
  const svc = new MusicService({ binary: ENGINE, workspace: ws, backend: 'dummy' });
  try {
    await svc.start();
    const {session_id, revision} = await svc.invoke('music_project', {action:'create', name:'end'});
    const media_ref = 'media/00000000-0000-4000-8000-000000000001.wav';
    await fs.mkdir(path.join(ws, 'media'));
    const pcm = Buffer.alloc(44 + 96000);
    pcm.write('RIFF'); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write('WAVEfmt ', 8);
    pcm.writeUInt32LE(16,16); pcm.writeUInt16LE(1,20); pcm.writeUInt16LE(1,22); pcm.writeUInt32LE(48000,24);
    pcm.writeUInt32LE(96000,28); pcm.writeUInt16LE(2,32); pcm.writeUInt16LE(16,34); pcm.write('data',36);
    pcm.writeUInt32LE(96000,40); pcm.writeInt16LE(8000,pcm.length - 2);
    await fs.writeFile(path.join(ws,media_ref), pcm);
    await svc.invoke('music_arrange', {action:'import_audio', media_ref, session_id, expected_revision:revision,
      operation_id:'late-audio', name:'late', position_samples:9 * 48000});
    const wav = (args = {}) => svc.invoke('music_audition_render', {action:'export_wav', artifact:'artifacts/mix.wav', ...args});
    assert.equal((await wav()).frames, 10 * 48000);
    assert.equal((await wav({ start_bar:0, end_bar:1 })).frames, 2 * 48000);
    const {track_id} = await svc.invoke('music_arrange', {action:'create_track', kind:'midi', name:'short'});
    await svc.invoke('music_sound',{action:'bind',track_id,sound_id:'sf2.fluidr3_gm',preset_id:'gm.piano'});
    await svc.invoke('music_arrange',{action:'edit_midi',track_id,notes:[{pitch:60,start:0,length:1,velocity:80}]});
    assert.equal((await wav()).frames, 10 * 48000);
    const stems = await svc.invoke('music_audition_render', {action:'export_all_stems'});
    assert.equal(stems.range.end_samples, 10 * 48000);
    assert.deepEqual(stems.stems.map((s:any) => s.duration_seconds), [10,10]);
  } finally { await svc.close(); await fs.rm(ws, {recursive:true, force:true}); }
});
