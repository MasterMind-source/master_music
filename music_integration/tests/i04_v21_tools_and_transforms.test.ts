import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  MusicService,
  LEGACY_TOOL_NAMES,
  V2_COMPOSITE_TOOL_NAMES,
  V2_TOOL_NAMES,
  ALL_TOOL_NAMES,
  TOOL_NAMES,
} from '../packages/mcp-server/tools.js';
import {
  applySwing,
  demudNotes,
  doubleOctave,
  expandChords,
  generateCcEnvelope,
  humanizeNotes,
  transposeNotes,
} from '../packages/core/music-transforms.js';
import { analyzeWavBuffer } from '../packages/core/analysis.js';
import { wavPcm16 } from '../packages/core/amt-providers.js';
import { stageGmSoundfont, useBuiltinGm } from './fixtures/gm-soundfont.js';

const BINARY = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');

function assertNoHostLeaks(payload: unknown, label: string): void {
  const text = JSON.stringify(payload);
  for (const tok of ['/home/', '/usr/', '/tmp/', 'route_pbd_id', 'internal_path', '.headless_']) {
    assert.ok(!text.includes(tok), `unexpected internal leak (${tok}) in ${label}: ${text.slice(0, 300)}`);
  }
}

test('I04 unit: semantic transforms (humanize, swing, transpose, demud, octave, voice-led chords, CC11)', () => {
  const baseNotes = [
    { pitch: 48, start: 0, length: 1, velocity: 80, channel: 0 },
    { pitch: 52, start: 0, length: 1, velocity: 80, channel: 0 },
    { pitch: 60, start: 0.5, length: 0.5, velocity: 82, channel: 0 },
    { pitch: 36, start: 0, length: 0.5, velocity: 100, channel: 9 },
  ];

  // Deterministic humanize with seed + chord strum
  const h1 = humanizeNotes(baseNotes, { timing_jitter_beats: 0.02, velocity_jitter: 8, strum_beats: 0.02, seed: 42 });
  const h2 = humanizeNotes(baseNotes, { timing_jitter_beats: 0.02, velocity_jitter: 8, strum_beats: 0.02, seed: 42 });
  assert.deepEqual(h1, h2);
  assert.ok(h1.some((n, i) => n.velocity !== baseNotes[i]!.velocity || n.start !== baseNotes[i]!.start));
  assert.ok(h1.every((n) => n.start >= 0 && n.velocity >= 1 && n.velocity <= 127));

  // Swing shifts off-beat 0.5 note later while leaving beat 0 intact
  const swung = applySwing(baseNotes, { swing_ratio: 0.2, grid_beats: 0.5 });
  assert.equal(swung[0]!.start, 0);
  assert.ok(swung[2]!.start > 0.58 && swung[2]!.start < 0.62);

  // Transpose skips Ch10 drums
  const trans = transposeNotes(baseNotes, { semitones: 5 });
  assert.equal(trans[0]!.pitch, 53);
  assert.equal(trans[3]!.pitch, 36); // Ch10 kick untouched!

  // De-mud lifts non-drum notes below 55 by octaves, skips Ch10
  const dm = demudNotes(baseNotes, { min_pitch: 55 });
  assert.equal(dm.lifted_count, 2);
  assert.ok(dm.notes[0]!.pitch >= 55 && dm.notes[1]!.pitch >= 55);
  assert.equal(dm.notes[3]!.pitch, 36);

  // Double octave adds upper octave for melodic notes, skips Ch10
  const dbl = doubleOctave(baseNotes, { octave_shift: 12, velocity_scale: 0.75 });
  assert.equal(dbl.length, 7); // 3 melodic doubled + 1 drum unchanged

  // Voice-led expandChords
  const chords = expandChords({
    chords: ['Cmaj7', 'Am7', 'Dm7', 'G7'],
    start_beat: 0,
    beats_per_chord: 4,
    pattern: 'block',
    min_pitch: 55,
    max_pitch: 76,
  });
  assert.equal(chords.length, 16);
  assert.ok(chords.every((n) => n.pitch >= 55 && n.pitch <= 76));

  // CC11 swell envelope
  const cc = generateCcEnvelope({ controller: 11, start_beat: 0, end_beat: 8, start_value: 60, end_value: 110, curve: 'swell', steps: 9 });
  assert.equal(cc.length, 9);
  assert.equal(cc[0]!.value, 60);
  assert.equal(cc[4]!.value, 110);
  assert.equal(cc[8]!.value, 60);

  // Tool surface counts
  assert.equal(LEGACY_TOOL_NAMES.length, 18);
  assert.equal(TOOL_NAMES.length, 18);
  assert.equal(V2_COMPOSITE_TOOL_NAMES.length, 9);
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.equal(ALL_TOOL_NAMES.length, 27);
});

test('I04 MCP profile=v2 exposes exactly 10 lean composite tools', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-v2-profile-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'packages/mcp-server/index.ts'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      HME_BINARY: BINARY,
      WORKSPACE: ws,
      MUSIC_MCP_TOOL_PROFILE: 'v2',
    } as Record<string, string>,
  });
  const client = new Client({ name: 'i04-v2-profile-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...V2_TOOL_NAMES].sort());
  } finally {
    await client.close();
    await fs.rm(ws, { recursive: true, force: true });
  }
});

test('cherry_pick hydrates automatic versions and never replaces a range from missing notes', async t => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-cherry-'));
  const svc = new MusicService({ binary: BINARY, workspace, engineKind: 'lite' });
  t.after(async () => { await svc.close(); await fs.rm(workspace, { recursive: true, force: true }); });
  await svc.start();
  await svc.invoke('music_project', { action: 'create', name: 'cherry' });
  const add = (name: string) => svc.invoke('music_arrange', { action: 'create_track', kind: 'midi', name });
  const source = await add('Lead');
  const target = await add('Harmony');
  const note = { pitch: 72, start: 0, length: 1, velocity: 90 };
  const cc = { controller: 11, beat: 0.5, value: 80, channel: 0 };
  await svc.invoke('music_arrange', { action: 'edit_midi', track_id: source.track_id, notes: [note], cc: [cc] });
  await svc.invoke('music_arrange', { action: 'edit_midi', track_id: target.track_id, notes: [{ ...note, pitch: 48 }] });

  const dir = svc.adapter.getProjectPath()!;
  const bytes = await fs.readFile(path.join(dir, 'project.mproj.json'));
  const project = JSON.parse(bytes.toString());
  const summary = await svc.invoke('music_inspect', { view: 'summary' });
  summary.session_id = project.session_id;
  assert.equal(summary.tracks[0].notes, undefined);
  const version = await svc.checkpoints.archive(dir, bytes, summary, 'chat', {
    kind: 'chat', engineRevision: project.revision, memory: { hash: createHash('sha256').update('{}').digest('hex').slice(0, 16) },
  });
  const pick = (checkpoint_id: string) => svc.invoke('music_project', {
    action: 'cherry_pick', checkpoint_id, track_id: target.track_id, source_track_id: source.track_id,
  });
  const detail = () => svc.invoke('music_inspect', { view: 'track_detail', track_id: target.track_id });
  const picked = await pick(version.checkpoint_id);
  assert.equal(picked.copied_notes, 1);
  assert.equal(picked.copied_cc, 1);
  const after = await detail();
  assert.deepEqual(after.tracks[0].notes.map((n: typeof note) => n.pitch), [72]);
  assert.deepEqual(after.tracks[0].cc, [cc]);

  const incomplete = await svc.checkpoints.save(project.session_id, summary);
  const calls = t.mock.method(svc.adapter, 'call');
  await assert.rejects(pick(incomplete.checkpoint_id), { code: 'checkpoint_track_notes_missing' });
  assert.ok(!calls.mock.calls.some(({ arguments: [op] }) => op === 'midi_range_replace'));
  assert.deepEqual((await detail()).tracks, after.tracks);
});

async function candidateFixture(t: test.TestContext) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'candidate-'));
  const service = new MusicService({ workspace, binary: BINARY, engineKind: 'lite' });
  const previous = { MUSIC_TASK_ID: process.env.MUSIC_TASK_ID, MUSIC_SESSION_GENERATION: process.env.MUSIC_SESSION_GENERATION };
  process.env.MUSIC_TASK_ID = 'task';
  process.env.MUSIC_SESSION_GENERATION = 'generation';
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await service.close();
    await fs.rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  let sequence = 0;
  const call = (name: string, args: object, scope: object = {}) => {
    const operation_id = 'window-' + ++sequence;
    return service.invoke(name, { ...args, operation_id }, undefined, { event: {}, binding: {
      task_id: 'task', session_generation: 'generation', operation_id,
      project_revision: service.adapter.getRevision(), engine_revision: service.adapter.desktopHead().engine_revision ?? 0,
      ...scope,
    } });
  };
  await call('music_project', { action: 'create', name: 'windows' });
  return { service, workspace, call };
}

test('mix-only candidates bind txn_begin and Lite rejects timeline edits even without a repeated flag', async t => {
  const { service, call } = await candidateFixture(t);
  const before = await call('music_inspect', { view: 'summary' });
  const forwarded = t.mock.method(service.adapter, 'call');
  for (const flag of [{ mix_only: true }, { mixOnly: true }]) {
    forwarded.mock.resetCalls();
    const { txn_id, candidate_revision } = await call('music_inspect', {}, { transaction: 'txn_begin', ...flag });
    const begin = forwarded.mock.calls.find(({ arguments: [op] }) => op === 'txn_begin');
    assert.equal(begin?.arguments[1].mix_only, true);
    await assert.rejects(call('music_project', { action: 'set_timeline', bpm: 81, numerator: 4, denominator: 4 },
      { txn_id, candidate_revision }), { code: 'candidate_operation_forbidden' });
  }
  const after = await call('music_inspect', { view: 'summary' });
  assert.deepEqual(after.timeline, before.timeline);
  assert.equal(after.revision, before.revision);
});

test('candidate waveform rejects stale reads locally and preserves the staged revision after engine errors', async t => {
  const { service, workspace, call } = await candidateFixture(t);
  const file = path.join(workspace, 'source.wav');
  await fs.writeFile(file, wavPcm16({ sampleRate: 22050, mono: new Float32Array(1024) }));
  const { track_id, region_id } = await service.adapter.call('audio_import', { path: file, track_name: 'Audio' });
  const summary = await call('music_inspect', { view: 'summary' });
  assert.equal(summary.schema_version, '2.0');
  assert.equal(summary.audio_stream_v1, true);
  const { txn_id, candidate_revision, state } = await call('music_inspect', {}, { transaction: 'txn_begin' });
  assert.equal(state, 'ACTIVE');
  const edit = await call('music_arrange', { action: 'create_track', name: 'Staged', kind: 'midi' }, { txn_id, candidate_revision });
  assert.equal(edit.candidate_revision, 1);
  const view = { txn_id, candidate_revision: 1 };
  const read = (changes: object = {}, binding: object = {}) =>
    call('music_inspect', { view: 'audio_regions', track_id, region_id }, {
      audio_waveform_window: { track_id, region_id, start_sample: 0, end_sample: 1024, buckets: 16, ...view, ...changes },
      ...binding,
    });
  const forwarded = t.mock.method(service.adapter, 'audioWaveformWindow');
  await assert.rejects(read({ candidate_revision: 0 }), { code: 'stale_candidate_revision' });
  await assert.rejects(read({ txn_id: 'other' }), { code: 'invalid_txn_id' });
  await assert.rejects(read({}, { ...view, session_generation: 'old' }), { code: 'session_generation_mismatch' });
  assert.equal(forwarded.mock.callCount(), 0);
  assert.equal((await read()).candidate_revision, 1);
  await assert.rejects(read({ end_sample: 1025 }), { code: 'invalid_waveform_window' });
  assert.equal(forwarded.mock.callCount(), 2);
  const live = await call('music_inspect', { view: 'summary' }, view);
  assert.equal(live.candidate_revision, 1);
  assert.equal(live.tracks.at(-1).name, 'Staged');
});

test('I04 real engine: E11 sound CRUD+preview, semantic revise+7-scope protection, A/B cherry-pick, export_all_stems', async t => {
  useBuiltinGm(t);
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i04-real-'));
  const svc = new MusicService({ binary: BINARY, workspace: ws, backend: 'dummy' });
  try {
    await svc.start();

    // 1) E11 sound registration + auto phdr + preview + search + builtin guard (before opening a session)
    const reg = await svc.invoke('music_sound', {
      action: 'register',
      sound_id: 'sf2.i04_pack',
      name: 'I04 Custom Pack',
      format: 'sf2',
      path: await stageGmSoundfont(ws),
      tags: ['i04', 'custom', 'keys'],
      fallback_sound_id: 'sf2.fluidr3_gm',
    });
    assertNoHostLeaks(reg, 'music_sound(register)');
    assert.equal(reg.resource.availability, 'available');
    assert.ok(reg.resource.presets.length > 100);

    const search = await svc.invoke('music_sound', { action: 'search', query: 'piano', tag: 'keys' });
    assertNoHostLeaks(search, 'music_sound(search)');
    assert.ok(search.match_count >= 1);

    const preview = await svc.invoke('music_sound', {
      action: 'preview',
      sound_id: 'sf2.i04_pack',
      preset_id: 'sf2.b0.p4',
      artifact: 'previews/i04_ep.wav',
      duration_seconds: 1.5,
    });
    assertNoHostLeaks(preview, 'music_sound(preview)');
    assert.equal(preview.artifact, 'previews/i04_ep.wav');
    await fs.access(path.join(ws, preview.artifact));
    assert.equal(preview.non_silent, true);
    assert.equal(preview.sample_rate, 48000);
    assert.equal(preview.clipped, 0);

    const val = await svc.invoke('music_sound', { action: 'validate', sound_id: 'sf2.i04_pack' });
    assertNoHostLeaks(val, 'music_sound(validate)');
    assert.equal(val.valid, true);

    // 2) Create project + 3 tracks via V2 composite tools
    const proj = await svc.invoke('music_project', { action: 'create', name: 'i04-composite' });
    const sid = proj.session_id;
    assert.equal((await svc.adapter.call('discover')).desktop_edit.version, 1);
    assert.equal((await svc.invoke('music_inspect', { view: 'summary' })).schema_version, '2.0');
    const play = () => svc.invoke('music_sound', { action: 'preview', sound_id: 'sf2.i04_pack',
      preset_id: 'sf2.b0.p4', artifact: preview.artifact, duration_seconds: 0.5 });
    const first = await play(), second = await play();
    assert.notEqual(first.artifact, second.artifact);
    for (const { artifact } of [first, second]) {
      assert.match(artifact, /^artifacts\/preview-[a-f0-9-]+\.wav$/);
      const analyzed = await svc.invoke('music_analyze', { mode: 'audio', artifact });
      assert.equal(analyzed.artifact, artifact);
      assert.equal(analyzed.non_silent, true);
    }
    // This file really exists at workspace level, outside the open project.
    await assert.rejects(svc.invoke('music_analyze', { mode: 'audio', artifact: preview.artifact }), /integration_error/);
    await assert.rejects(svc.invoke('music_analyze', { mode: 'audio', artifact: '../' + preview.artifact }), /artifact_path_unsafe/);
    await assert.rejects(svc.invoke('music_analyze', { mode: 'audio', artifact: first.artifact, session_id: 'other' }), /session_mismatch/);
    for (const track_id of ['master', 'master_bus']) {
      await assert.rejects(svc.invoke('music_mix', { action: 'update', track_id,
        automation: [{ parameter: 'gain_db', points: [{ beat: 0, value: -2 }] }] }),
        { code: 'invalid_automation_track', hint: /per MIDI\/audio track/ });
    }
    await svc.invoke('music_project', { action: 'set_timeline', bpm: 120, numerator: 4, denominator: 4 });

    const trBass = await svc.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Bass' });
    const trHarm = await svc.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Harmony' });
    const trLead = await svc.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Lead' });

    await svc.invoke('music_sound', { action: 'bind', track_id: trBass.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.electric_bass_finger' });
    await svc.invoke('music_sound', { action: 'bind', track_id: trHarm.track_id, sound_id: 'sf2.i04_pack', preset_id: 'sf2.b0.p4' });
    await svc.invoke('music_sound', { action: 'bind', track_id: trLead.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.flute' });

    // Write 4 bars (16 beats) on all tracks; include low muddy harmony notes in bars 0-2 (<55)
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: trBass.track_id,
      notes: [
        { pitch: 36, start: 0, length: 3.5, velocity: 96 },
        { pitch: 43, start: 4, length: 3.5, velocity: 94 },
        { pitch: 45, start: 8, length: 3.5, velocity: 94 },
        { pitch: 41, start: 12, length: 3.5, velocity: 92 },
      ],
    });
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: trHarm.track_id,
      notes: [
        // Bar 0-1 muddy low chords (pitch 48, 52)
        { pitch: 48, start: 0, length: 3.5, velocity: 78 },
        { pitch: 52, start: 0, length: 3.5, velocity: 78 },
        { pitch: 60, start: 4, length: 3.5, velocity: 78 },
        // Bar 2-3 clean chords
        { pitch: 60, start: 8, length: 3.5, velocity: 78 },
        { pitch: 64, start: 8, length: 3.5, velocity: 78 },
        { pitch: 65, start: 12, length: 3.5, velocity: 78 },
      ],
    });
    await svc.invoke('music_arrange', {
      action: 'edit_midi',
      track_id: trLead.track_id,
      notes: [
        { pitch: 72, start: 0, length: 1.5, velocity: 92 },
        { pitch: 74, start: 2, length: 1.5, velocity: 90 },
        { pitch: 76, start: 4, length: 1.5, velocity: 92 },
        { pitch: 79, start: 6, length: 1.5, velocity: 95 },
        { pitch: 76, start: 8, length: 1.5, velocity: 92 },
        { pitch: 74, start: 10, length: 1.5, velocity: 90 },
        { pitch: 72, start: 12, length: 2.5, velocity: 94 },
      ],
    });

    // 3) Semantic revise: demud bars 0-2 on Harmony -> 7-scope protection MUST pass!
    const demud = await svc.invoke('music_revise', {
      action: 'demud',
      track_id: trHarm.track_id,
      start_bar: 0,
      end_bar: 2,
      min_pitch: 55,
    });
    assertNoHostLeaks(demud, 'music_revise(demud)');
    assert.equal(demud.lifted_count, 2);
    assert.equal(demud.protection_passed, true, JSON.stringify(demud.protection_diff));
    assert.equal(demud.protection_diff.length, 7);

    // Semantic revise: humanize + CC11 envelope on bars 0-2 of Lead
    const hum = await svc.invoke('music_revise', {
      action: 'humanize',
      track_id: trLead.track_id,
      start_bar: 0,
      end_bar: 2,
      timing_jitter_beats: 0.02,
      velocity_jitter: 6,
      seed: 123,
    });
    assert.equal(hum.protection_passed, true, JSON.stringify(hum.protection_diff));

    const env = await svc.invoke('music_revise', {
      action: 'cc_envelope',
      track_id: trLead.track_id,
      start_bar: 0,
      end_bar: 2,
      controller: 11,
      start_value: 64,
      end_value: 112,
      curve: 'swell',
      steps: 8,
    });
    assert.equal(env.generated_cc, 8);
    assert.equal(env.protection_passed, true, JSON.stringify(env.protection_diff));

    // 4) Checkpoint A/B & Cherry-Pick
    const ckA = await svc.invoke('music_project', {
      action: 'checkpoint_save',
      checkpoint_id: 'ver_a',
      label: 'Version A (original lead)',
    });
    assert.equal(ckA.checkpoint_id, 'ver_a');

    // Create Version B by transposing bars 2-4 of Lead up +5 semitones
    const transB = await svc.invoke('music_revise', {
      action: 'transpose',
      track_id: trLead.track_id,
      start_bar: 2,
      end_bar: 4,
      semitones: 5,
    });
    assert.equal(transB.protection_passed, true);

    await svc.invoke('music_project', {
      action: 'checkpoint_save',
      checkpoint_id: 'ver_b',
      label: 'Version B (higher chorus lead)',
    });

    // Restore Version A, then cherry-pick ONLY bars 2-4 of Lead from Version B!
    await svc.invoke('music_project', { action: 'checkpoint_restore', checkpoint_id: 'ver_a' });
    const picked = await svc.invoke('music_project', {
      action: 'cherry_pick',
      checkpoint_id: 'ver_b',
      track_id: trLead.track_id,
      start_bar: 2,
      end_bar: 4,
    });
    assertNoHostLeaks(picked, 'music_project(cherry_pick)');
    assert.equal(picked.protection_passed, true, JSON.stringify(picked.protection_diff));
    assert.ok(picked.copied_notes >= 3);

    const detail = await svc.invoke('music_inspect', { view: 'track_detail', track_id: trLead.track_id });
    const bar2LeadNotes = detail.tracks[0].notes.filter((n: any) => n.start >= 8);
    assert.ok(bar2LeadNotes.some((n: any) => n.pitch === 81)); // 76 + 5 from Version B!

    // 5) Export all stems + check approx_lufs / headroom_db / export_readiness
    const stems = await svc.invoke('music_audition_render', {
      action: 'export_all_stems',
      session_id: sid,
      start_bar: 0,
      end_bar: 2,
    });
    assertNoHostLeaks(stems, 'music_audition_render(export_all_stems)');
    assert.equal(stems.stem_count, 3);
    for (const st of stems.stems) {
      assert.equal(st.sample_rate, 48000);
      assert.equal(st.non_silent, true, `expected non-silent stem: ${JSON.stringify(st)}`);
      assert.equal(typeof st.approx_lufs, 'number');
      assert.equal(typeof st.headroom_db, 'number');
      assert.equal(st.has_clipping, false);
    }

    // Export full mix & analyze audio
    const fullWav = await svc.invoke('music_audition_render', {
      action: 'export_wav',
      session_id: sid,
      artifact: 'artifacts/i04_mix.wav',
      start_bar: 0,
      end_bar: 2,
    });
    const audioReport = await svc.invoke('music_analyze', {
      mode: 'audio',
      session_id: sid,
      artifact: fullWav.artifact,
    });
    assertNoHostLeaks(audioReport, 'music_analyze(audio)');
    assert.equal(audioReport.non_silent, true);
    assert.equal(audioReport.export_readiness.safe, true);

    await svc.invoke('music_project', { action: 'close' });

    // Remove custom sound and verify cleanup
    const removed = await svc.invoke('music_sound', { action: 'remove', sound_id: 'sf2.i04_pack' });
    assert.equal(removed.removed, true);
  } finally {
    await svc.adapter.close();
    await fs.rm(ws, { recursive: true, force: true });
  }
});
