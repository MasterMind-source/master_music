import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { analyzeWavBuffer } from '../packages/core/analysis.js';
import { parseMidiBuffer } from '../packages/core/midi-io.js';
import { MusicService } from '../packages/mcp-server/tools.js';

test('selected MIDI exports rebase notes and CC at the same origin as selected WAV stems', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'midi handoff '));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, engineKind: 'lite', binary });
  t.after(async () => {
    await service.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: '交接拍点' });
  await service.adapter.call('timeline_set', { bpm: 120, numerator: 4, denominator: 4,
    tempo_map: [{ beat: 0, bpm: 120 }, { beat: 4, bpm: 90, curve: 'linear' }, { beat: 7, bpm: 60 }],
    meter_map: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 4, numerator: 3, denominator: 4 },
      { beat: 7, numerator: 5, denominator: 4 }],
  });
  const { track_id } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: '胡琴表情' });
  await service.invoke('music_sound', { action: 'bind', track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.violin' });
  const { session_id, revision } = await service.invoke('music_inspect', { view: 'summary' });
  await service.invoke('music_arrange', { action: 'desktop_edit', edit_action: 'apply', track_id, session_id,
    expected_revision: revision, operation_id: 'build-handoff-fixture', edit_steps: [
      { op: 'clip_create', start: 0, length: 16 },
      { op: 'clip_notes', clip_id: '@created', notes: [
        { pitch: 60, start: 0, length: 1 }, { pitch: 61, start: 3.5, length: 1 },
        { pitch: 62, start: 6, length: 1 }, { pitch: 63, start: 11.75, length: 1 },
        { pitch: 64, start: 12, length: 1 },
      ].map(note => ({ ...note, velocity: 75, channel: 0 })), cc: [
        { beat: 1, controller: 11, value: 32 }, { beat: 4.5, controller: 11, value: 68 },
        { beat: 10.5, controller: 64, value: 100 }, { beat: 12, controller: 11, value: 90 },
      ].map(cc => ({ ...cc, channel: 0 })) },
    ] });
  const before = await service.invoke('music_inspect', { view: 'summary' });
  const range = { start_bar: 1, end_bar: 3 };
  const exported = await service.invoke('music_audition_render', { action: 'export_midi', artifact: 'artifacts/selected.mid', ...range });
  const selected = parseMidiBuffer(await readFile(path.join(workspace, exported.workspace_artifact)));
  assert.ok(Math.abs(selected.bpm - 90) < 0.001);
  assert.deepEqual([selected.numerator, selected.denominator, selected.total_beats], [3, 4, 8]);
  const track = selected.tracks.find(track => track.name === '胡琴表情')!;
  assert.deepEqual(track.notes.map(({ pitch, start, length, velocity }) => [pitch, start, length, velocity]),
    [[61, 0, 0.5, 75], [62, 2, 1, 75], [63, 7.75, 0.25, 75]]);
  assert.deepEqual(track.cc.filter(cc => cc.controller === 11 || cc.controller === 64).map(({ beat, controller, value }) => [beat, controller, value]),
    [[0, 11, 32], [0.5, 11, 68], [6.5, 64, 100], [8, 64, 0]]);
  const audio = await service.invoke('music_audition_render', { action: 'export_all_stems', directory: 'artifacts/selected', ...range });
  const stem = analyzeWavBuffer(await readFile(path.join(workspace, audio.stems[0].workspace_artifact)));
  assert.equal(stem.frames, audio.range.end_samples - audio.range.start_samples);
  assert.equal(audio.range.start_samples, 96000);
  assert.deepEqual(await service.invoke('music_inspect', { view: 'summary' }), before);
});

test('desktop baseline round-trips a four-bar piano project through V2 stdio', async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'desktop 基线 '));
  const root = path.resolve(import.meta.dirname, '..');
  const client = new Client({ name: 'desktop-baseline', version: '1' });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent as Record<string, any>;
  };
  const notes = [
    { pitch: 60, start: 0, length: 1, velocity: 72 },
    { pitch: 67, start: 12, length: 4, velocity: 96 },
  ];
  const values = ({
    pitch,
    start,
    length,
    velocity,
  }: (typeof notes)[number]) => ({ pitch, start, length, velocity });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        cwd: root,
        args: ['--import', 'tsx', 'packages/mcp-server/index.ts'],
        env: {
          ...process.env,
          WORKSPACE: workspace,
          MUSIC_MCP_TOOL_PROFILE: 'v2',
          HME_ENGINE_KIND: 'lite',
          HME_AUDIO_BACKEND: 'dummy',
          HME_BINARY:
            process.env.HME_BINARY ??
            path.resolve(root, '../music_engine/target/release/music-engine'),
        },
      }),
    );
    const project = await call('music_project', {
      action: 'create',
      name: '四小节',
    });
    await call('music_project', {
      action: 'set_timeline',
      bpm: 120,
      numerator: 4,
      denominator: 4,
    });
    const { track_id } = await call('music_arrange', {
      action: 'create_track',
      kind: 'midi',
      name: '钢琴',
    });
    await call('music_sound', {
      action: 'bind',
      track_id,
      sound_id: 'sf2.fluidr3_gm',
      preset_id: 'gm.piano',
    });
    await call('music_arrange', { action: 'edit_midi', track_id, notes });
    await call('music_project', { action: 'save' });
    await call('music_project', { action: 'close' });
    await call('music_project', {
      action: 'open',
      session_id: project.session_id,
    });
    const { tracks } = await call('music_inspect', {
      view: 'summary',
      include_notes: true,
    });
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].track_id, track_id);
    assert.equal(tracks[0].sound_binding.sound_id, 'sf2.fluidr3_gm');
    assert.equal(tracks[0].sound_binding.preset_id, 'gm.piano');
    assert.deepEqual(tracks[0].notes.map(values), notes);
    const render = async (action: string, artifact: string) => {
      const out = await call('music_audition_render', {
        action,
        artifact,
        start_bar: 0,
        end_bar: 4,
      });
      return readFile(path.join(workspace, out.workspace_artifact));
    };
    const midi = parseMidiBuffer(
      await render('export_midi', 'artifacts/test.mid'),
    );
    assert.deepEqual(
      [midi.bpm, midi.numerator, midi.denominator, midi.total_beats],
      [120, 4, 4, 16],
    );
    assert.deepEqual(
      midi.tracks.flatMap((track) => track.notes.map(values)),
      notes,
    );
    const wav = analyzeWavBuffer(
      await render('export_wav', 'artifacts/test.wav'),
    );
    assert.equal(wav.non_silent, true);
    assert.equal(wav.frames, 8 * wav.sample_rate); // Explicit range, default release tail is zero.
    assert.equal((await client.listTools()).tools.length, 10);
    const legacy = await call('music_inspect', { view: 'clips', track_id });
    const velocityEdit = {
      action: 'adjust_velocity', track_id, start_bar: 0, end_bar: 1, velocity_delta: -5,
      expected_revision: legacy.revision, operation_id: 'legacy-velocity-fixture',
    };
    const adjustedLegacy = await call('music_arrange', velocityEdit);
    assert.equal(adjustedLegacy.notes_changed, 1);
    assert.deepEqual(await call('music_arrange', velocityEdit), adjustedLegacy);
    const changedLegacy = await call('music_inspect', { view: 'clips', track_id });
    assert.equal(changedLegacy.revision, legacy.revision + 1);
    const expectedLegacy = structuredClone(legacy.clips);
    expectedLegacy[0].notes[0].velocity -= 5;
    assert.deepEqual(changedLegacy.clips, expectedLegacy);
    await call('music_arrange', {
      action: 'desktop_edit', session_id: project.session_id, track_id,
      edit_action: 'undo', edit_steps: [], expected_revision: changedLegacy.revision,
      operation_id: 'undo-legacy-velocity-fixture',
    });
    assert.deepEqual((await call('music_inspect', { view: 'clips', track_id })).clips, legacy.clips);
    const revision = (await call('music_inspect', { view: 'summary' }))
      .revision;
    const tx = {
      action: 'desktop_edit',
      session_id: project.session_id,
      track_id,
      expected_revision: revision,
      operation_id: 'desktop-copy-fixture',
      edit_action: 'apply',
      edit_steps: [{ op: 'clip_create', start: 32, length: 16 }],
    };
    const unscoped = { ...tx, session_id: undefined };
    const rejected = await client.callTool({
      name: 'music_arrange',
      arguments: unscoped,
    });
    assert.match(JSON.stringify(rejected.content), /session_id_required/);
    const edited = await call('music_arrange', tx);
    const replay = await call('music_arrange', tx);
    assert.equal(edited.revision, revision + 1);
    assert.equal(replay.revision, edited.revision);
    const changedRetry = await client.callTool({
      name: 'music_arrange',
      arguments: { ...tx, expected_revision: edited.revision },
    });
    assert.match(JSON.stringify(changedRetry.content), /operation_id_conflict/);
    const clips = await call('music_inspect', { view: 'clips', track_id });
    assert.equal(clips.clips.filter((c: any) => c.start === 32).length, 1);
    const bad = await client.callTool({
      name: 'music_arrange',
      arguments: {
        action: 'import_audio',
        track_id,
        media_ref: 'media/../outside.wav',
        expected_revision: edited.revision,
        operation_id: 'bad-file',
        session_id: project.session_id,
      },
    });
    assert.match(JSON.stringify(bad.content), /invalid_media_ref/);

    // Model an imported Lite project with a different sample rate and a short opening bar.
    await call('music_project', { action: 'close' });
    const manifest = path.join(
      workspace,
      project.project_ref,
      'project.mproj.json',
    );
    const saved = JSON.parse(await readFile(manifest, 'utf8'));
    saved.sample_rate = 44100;
    saved.timeline.tempo_map = [
      { beat: 0, bpm: 120 },
      { beat: 2, bpm: 60 },
    ];
    saved.timeline.meter_map = [
      { beat: 0, numerator: 4, denominator: 4 },
      { beat: 2, numerator: 3, denominator: 4 },
    ];
    const imported = saved.tracks[0].clips.find((clip: { start: number }) => clip.start === 0);
    imported.notes[0].start = 2.125123;
    imported.cc = [
      { beat: 4, channel: 0, controller: 64, value: 0 },
      { beat: 3, channel: 0, controller: 64, value: 127 },
    ];
    await writeFile(manifest, JSON.stringify(saved));
    await call('music_project', {
      action: 'open',
      project_ref: project.project_ref,
    });
    const laterBar = await call('music_audition_render', {
      action: 'export_wav',
      artifact: 'artifacts/meter-change.wav',
      start_bar: 1,
      end_bar: 2,
    });
    const audio = analyzeWavBuffer(
      await readFile(path.join(workspace, laterBar.workspace_artifact)),
    );
    assert.equal(audio.sample_rate, 44100);
    assert.equal(audio.frames, 3 * 44100);
    const laterControls = await call('music_inspect', {
      view: 'midi_events', track_id, event_kind: 'cc', start_bar: 1, end_bar: 2,
    });
    assert.deepEqual(laterControls.beat_range, { start: 2, end: 5 });
    assert.deepEqual(laterControls.bar_range, { start_bar: 1, end_bar: 2 });
    assert.deepEqual(laterControls.events.map(({ beat, value }: { beat: number; value: number }) => [beat, value]),
      [[3, 127], [4, 0]]);
    const beforeVelocity = await call('music_inspect', { view: 'clips', track_id });
    const scoped = await call('music_arrange', {
      ...velocityEdit, start_bar: 1, end_bar: 2, expected_revision: beforeVelocity.revision,
      operation_id: 'meter-velocity-fixture',
    });
    assert.equal(scoped.notes_changed, 1);
    const expected = structuredClone(beforeVelocity.clips);
    expected.find((clip: { start: number }) => clip.start === 0).notes[0].velocity -= 5;
    assert.deepEqual((await call('music_inspect', { view: 'clips', track_id })).clips, expected);

    await call('music_project', { action: 'close' });
    await call('music_project', { action: 'create', name: '已编曲' });
    await call('music_arrange', { action: 'setup_from_blueprint', style_id: 'pop_ballad', roles: ['bass'], total_bars: 16 });
    const arranged = await call('music_inspect', { view: 'summary' });
    const bass = arranged.tracks[0].track_id;
    const scope = { track_id: bass, start_bar: 4, end_bar: 8, expected_revision: arranged.revision };
    const preview = await call('music_arrange', { action: 'preview_bass_range', ...scope });
    assert.equal(preview.harmony_source, 'project');
    assert.ok(preview.notes_added > 0);
    assert.deepEqual(await call('music_inspect', { view: 'summary' }), arranged);
    const apply = {
      action: 'apply_bass_preview', ...scope, candidate_id: preview.candidate_id, operation_id: 'bass-blueprint-preview',
    };
    const wrongScope = await client.callTool({ name: 'music_arrange', arguments: { ...apply, start_bar: 3 } });
    assert.match(JSON.stringify(wrongScope.content), /bass_preview_expired/);
    const accepted = await call('music_arrange', apply);
    assert.equal(accepted.revision, arranged.revision + 1);
    assert.deepEqual(await call('music_arrange', apply), accepted);
  } finally {
    try {
      await client.close();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }
});

test('Phase 2 timeline, lane merge and undoable performance edits through Lite tools', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-phase2-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, engineKind: 'lite', binary });
  t.after(async () => {
    await service.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  await service.invoke('music_project', { action: 'create' });
  const timeline = { action: 'set_timeline', bpm: 120, numerator: 4, denominator: 4 };
  const tempo_map = [{ beat: 0, bpm: 120, curve: 'step' }, { beat: 2, bpm: 60, curve: 'step' }];
  const meter_map = [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 8, numerator: 3, denominator: 4 }];
  const inspect = () => service.invoke('music_inspect', { view: 'summary' });
  await service.invoke('music_project', { ...timeline, tempo_map, meter_map });
  await service.invoke('music_project', timeline);
  assert.deepEqual((await inspect()).timeline.tempo_map, tempo_map);
  assert.deepEqual((await inspect()).timeline.meter_map, meter_map);
  await service.invoke('music_project', { ...timeline, tempo_map: [], meter_map: [] });
  assert.equal((await inspect()).timeline.tempo_map, undefined);
  assert.equal((await inspect()).timeline.meter_map, undefined);
  await service.invoke('music_project', { ...timeline, tempo_map });
  const flat = await service.invoke('music_arrange', { action: 'create_track', name: 'Flat' });
  const clipped = await service.invoke('music_arrange', { action: 'create_track', name: 'Clipped' });
  await assert.rejects(service.invoke('music_project', { ...timeline, tempo_map: [] }), /tempo_map_requires_empty_lite_project/);

  const gain = { parameter: 'gain_db', points: [{ beat: 1, value: -12 }] };
  const pan = { parameter: 'pan', points: [{ beat: 0, value: 0.5 }] };
  const mix = (automation: unknown[], expected_revision: number) => service.invoke('music_mix',
    { action: 'update', track_id: flat.track_id, automation, expected_revision });
  const expected = (await inspect()).revision;
  await mix([gain, pan], expected);
  await assert.rejects(mix([{ ...gain, points: [] }], expected), /stale_expected_revision/);
  await mix([{ ...gain, points: [] }], expected + 1);
  assert.deepEqual((await inspect()).tracks[0].automation_summary.active_parameters, ['pan']);

  const notes = [60, 64, 67].map(pitch => ({ pitch, start: 2, length: 0.5, velocity: 80 }));
  const cc = [{ controller: 11, beat: 2, value: 90, channel: 0 }];
  await service.invoke('music_midi_edit', { track_id: flat.track_id, notes, cc });
  const edit = async (track_id: string, edit_action: string, edit_steps: unknown[] = []) => {
    const { session_id, revision } = await inspect();
    return service.invoke('music_arrange', { action: 'desktop_edit', edit_action, track_id, edit_steps,
      session_id, expected_revision: revision, operation_id: `phase2-${revision}-${edit_action}` });
  };
  await edit(clipped.track_id, 'apply', [
    { op: 'clip_create', start: 2, length: 2 },
    { op: 'clip_place', clip_id: '@created', source_offset: 2 },
    { op: 'clip_notes', clip_id: '@created', notes, cc },
  ]);
  for (const { track_id } of [flat, clipped]) {
    const query = async () => (await service.invoke('music_inspect', { view: 'clips', track_id })).clips[0];
    for (const params of [
      { action: 'strum', direction: 'down', spread_ms: 100, velocity_taper: 0.2 },
      { action: 'velocity_curve', shape: 'linear', start_velocity: 60, end_velocity: 100 },
      { action: 'groove_shift', shift_beats: 0.125, pitches: [67] },
    ]) {
      const before = await query();
      const result = await service.invoke('music_revise', { ...params, track_id, start_beat: 2, end_beat: 4,
        expected_revision: (await inspect()).revision });
      assert.ok(result.changed_notes > 0);
      const after = await query();
      assert.deepEqual(after.cc, before.cc);
      assert.equal(after.source_offset, before.source_offset);
      if (track_id === clipped.track_id) assert.deepEqual([after.start, after.length], [before.start, before.length]);
      if (params.action === 'strum') assert.ok(Math.abs(after.notes.find((note: any) => note.pitch === 67).start - 2.1) < 1e-9);
      if (params.action === 'groove_shift') assert.deepEqual(after.notes.find((note: any) => note.pitch === 60),
        before.notes.find((note: any) => note.pitch === 60));
      await edit(track_id, 'undo');
      assert.deepEqual(await query(), before);
      await edit(track_id, 'redo');
      assert.deepEqual(await query(), after);
    }
  }
});

test('Desktop fences task, generation and both revisions and returns the original receipt on retry', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'desktop-binding-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, engineKind: 'lite', binary });
  const old = { MUSIC_SESSION_GENERATION: process.env.MUSIC_SESSION_GENERATION, MUSIC_TASK_ID: process.env.MUSIC_TASK_ID };
  t.after(async () => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await service.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'binding' });
  const { revision, session_id } = await service.invoke('music_inspect', { view: 'summary' });
  const engine = service.adapter.desktopHead().engine_revision!;
  assert.ok(Number.isSafeInteger(engine));
  process.env.MUSIC_SESSION_GENERATION = 'generation';
  process.env.MUSIC_TASK_ID = 'task';
  const input = { action: 'create_track', name: 'once', kind: 'midi', session_id, expected_revision: revision, operation_id: 'write' };
  const binding = { operation_id: 'write', task_id: 'task', session_generation: 'generation', project_revision: revision, engine_revision: engine };
  const write = (overrides = {}) => service.invoke('music_arrange', input, undefined, { binding: { ...binding, ...overrides }, event: {} });
  const code = (value: string) => (error: any) => error.code === value;
  await assert.rejects(service.invoke('music_arrange', input), code('session_generation_mismatch'));
  for (const key of ['operation_id', 'task_id', 'session_generation'])
    await assert.rejects(write({ [key]: 'stale' }), code('session_generation_mismatch'));
  await assert.rejects(write({ project_revision: revision + 1 }), code('stale_expected_revision'));
  await assert.rejects(write({ engine_revision: engine + 1 }), code('stale_expected_revision'));
  const first = await write();
  assert.deepEqual(await write(), first);
  assert.equal(service.adapter.getRevision(), revision + 1);
  assert.equal((await service.adapter.call('session_summary', { include_notes: false })).tracks.length, 1);
});

test('cancellation stops both nested and outer batch even with stop_on_error disabled', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'batch-cancel-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, engineKind: 'lite', binary });
  t.after(async () => {
    await service.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'batch' });
  const abort = new AbortController();
  const call = service.adapter.call.bind(service.adapter);
  service.adapter.call = async (op, ...args) => {
    const result = await call(op, ...args);
    if (op === 'track_create') abort.abort();
    return result;
  };
  const track = (name: string) => ({ op: 'music_arrange', action: 'create_track', kind: 'midi', name });
  const result = await service.invoke('music_batch', { stop_on_error: false, steps: [
    { op: 'music_batch', stop_on_error: false, steps: [track('first'), track('inner')] }, track('outer'),
  ] }, abort.signal);
  assert.equal(result.partial_failure, true);
  assert.equal(result.steps[0].response.steps[1].response.error_code, 'turn_cancelled');
  assert.equal(result.steps[1].response.error_code, 'turn_cancelled');
  assert.deepEqual((await call('session_summary')).tracks.map((tr: any) => tr.name), ['first']);
});
