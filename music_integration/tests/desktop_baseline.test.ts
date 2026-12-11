import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { analyzeWavBuffer } from '../packages/core/analysis.js';
import { parseMidiBuffer } from '../packages/core/midi-io.js';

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
  } finally {
    try {
      await client.close();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }
});
