import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { IntegrationError } from '../packages/core/contracts.js';
import { Sandbox } from '../packages/core/sandbox.js';

test('V3.4 Sandbox validates project refs and workspace-relative paths', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-v34-sandbox-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const workspace = path.join(temp, 'workspace');
  const sandbox = new Sandbox(workspace);
  const projects = path.join(workspace, 'projects');
  const project = path.join(projects, 'Song.demo_1-a23b');
  const artifact = path.join(project, 'artifacts', 'mix.wav');
  const outside = path.join(temp, 'outside');
  await fs.mkdir(path.dirname(artifact), { recursive: true });
  await fs.mkdir(outside);
  await fs.symlink(project, path.join(projects, 'linked-inside'));
  await fs.symlink(outside, path.join(projects, 'linked-outside'));
  await fs.symlink(path.join(projects, 'missing'), path.join(projects, 'linked-missing'));
  await fs.writeFile(path.join(projects, 'file'), '');

  const ref = sandbox.projectRef(project);
  assert.equal(ref, 'projects/Song.demo_1-a23b');
  assert.equal(sandbox.safeProjectRef(ref), project);
  assert.equal(sandbox.workspaceRelative(artifact), ref + '/artifacts/mix.wav');

  const unsafe = {
    category: 'invalid_input', code: 'project_ref_unsafe', retryable: false, hint: 'use_a_valid_project_ref',
  };
  const missing = {
    category: 'precondition', code: 'project_ref_not_found', retryable: false, hint: 'create_or_select_existing_project',
  };
  for (const input of [
    '', project, '../outside', 'projects/../outside', 'projects/.', 'projects/a..b', 'projects/Song/nested',
    'projects//Song', 'projects\\Song', 'projects/Song\0', 'projects/Song\n', 'projects/Song ',
    'projects/linked-inside', 'projects/linked-outside', 'projects/linked-missing', 'projects/file',
  ]) {
    assert.throws(() => sandbox.safeProjectRef(input), unsafe, JSON.stringify(input));
  }
  assert.throws(() => sandbox.safeProjectRef(null as unknown as string), unsafe);
  assert.throws(() => sandbox.safeProjectRef('projects/missing'), missing);
  for (const input of [projects, outside, ref, path.join(project, 'nested'), path.join(projects, 'a..b')]) {
    assert.throws(() => sandbox.projectRef(input), unsafe, JSON.stringify(input));
  }
  for (const input of [workspace, outside, workspace + '-other/mix.wav', '../mix.wav', artifact + '\0']) {
    assert.throws(() => sandbox.workspaceRelative(input),
      (error: unknown) => error instanceof IntegrationError && error.code === 'workspace_path_unsafe',
      JSON.stringify(input));
  }

  const linkedWorkspace = path.join(temp, 'linked-workspace');
  await fs.mkdir(linkedWorkspace);
  await fs.symlink(projects, path.join(linkedWorkspace, 'projects'));
  assert.throws(() => new Sandbox(linkedWorkspace).safeProjectRef(ref), unsafe);
});

test('V3.4 Lite MCP reopens a saved project across processes and locates exports', async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-v34-mcp-'));
  const binary = process.env.HME_ENGINE_KIND === 'lite' && process.env.HME_BINARY
    ? process.env.HME_BINARY
    : path.resolve('../music_engine/target/release/music-engine');

  async function withMcp<T>(run: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ name: 'v34-workspace-refs-test', version: '1.0.0' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', 'packages/mcp-server/index.ts'],
      env: {
        ...process.env, HME_BINARY: binary, HME_ENGINE_KIND: 'lite', HME_AUDIO_BACKEND: 'dummy',
        WORKSPACE: workspace, HME_SOUND_REGISTRY: path.join(workspace, 'sound_registry.json'),
        MUSIC_MCP_TOOL_PROFILE: 'v2',
      },
    });
    try {
      await client.connect(transport);
      return await run(client);
    } finally {
      await client.close();
    }
  }

  async function call(client: Client, name: string, args: Record<string, unknown>, errorCode?: string) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(Boolean(result.isError), Boolean(errorCode), `${name}: ${JSON.stringify(result)}`);
    assert.ok(result.structuredContent);
    assert.ok(!JSON.stringify(result).includes(workspace));
    const content = result.structuredContent as Record<string, unknown>;
    if (errorCode) assert.equal(content.error_code, errorCode);
    return content;
  }

  try {
    const created = await withMcp(async (client) => {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(({ name }) => name).sort(), [
        'music_analyze', 'music_arrange', 'music_audition_render', 'music_batch', 'music_inspect',
        'music_mix', 'music_project', 'music_revise', 'music_sound', 'music_style',
      ]);
      const project = await call(client, 'music_project', { action: 'create', name: 'Wave 1' });
      assert.ok(typeof project.project_ref === 'string');
      assert.match(project.project_ref, /^projects\/Wave-1-[0-9a-f]{8}$/u);
      assert.ok(typeof project.session_id === 'string' && project.session_id.length > 0);
      assert.ok(Number.isInteger(project.revision));
      await call(client, 'music_project', { action: 'set_timeline', bpm: 123, numerator: 4, denominator: 4 });
      const { track_id } = await call(client, 'music_arrange', { action: 'create_track', kind: 'midi', name: 'Lead' });
      await call(client, 'music_sound', {
        action: 'bind', track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano',
      });
      await call(client, 'music_arrange', {
        action: 'edit_midi', track_id, notes: [{ pitch: 60, start: 0, length: 1, velocity: 90 }],
      });
      await call(client, 'music_project', { action: 'save' });
      await call(client, 'music_project', { action: 'checkpoint_save', checkpoint_id: 'before-restart' });
      return { project_ref: project.project_ref, session_id: project.session_id, track_id };
    });

    await withMcp(async (client) => {
      const { project_ref, session_id, track_id } = created;
      await call(client, 'music_project', { action: 'open' }, 'session_required_or_known');
      await call(client, 'music_project', { action: 'open', session_id, project_ref }, 'session_unknown');
      await call(client, 'music_project', { action: 'open', project_ref: 'projects/missing' }, 'project_ref_not_found');
      const opened = await call(client, 'music_project', { action: 'open', project_ref });
      assert.equal(opened.project_ref, project_ref);
      assert.ok(typeof opened.session_id === 'string' && opened.session_id.length > 0);
      assert.notEqual(opened.session_id, session_id);
      assert.ok(Number.isInteger(opened.revision));

      const summary = await call(client, 'music_inspect', { view: 'summary', include_notes: false });
      assert.equal(summary.session_id, opened.session_id);
      assert.equal((summary.timeline as { bpm: number }).bpm, 123);
      assert.ok(Array.isArray(summary.tracks));
      assert.deepEqual(summary.tracks.map(({ name, track_id, note_count }) => ({ name, track_id, note_count })), [
        { name: 'Lead', track_id, note_count: 1 },
      ]);
      const { checkpoints } = await call(client, 'music_project', { action: 'checkpoint_list', session_id: opened.session_id });
      assert.ok(Array.isArray(checkpoints));
      assert.equal(checkpoints[0]?.checkpoint_id, 'before-restart');
      assert.equal(checkpoints[0]?.session_id, opened.session_id);

      async function checkArtifact(result: Record<string, unknown>, artifact: string) {
        assert.equal(result.artifact, artifact);
        assert.equal(result.workspace_artifact, project_ref + '/' + artifact);
        assert.ok(typeof result.workspace_artifact === 'string');
        assert.ok((await fs.stat(path.join(workspace, result.workspace_artifact))).isFile());
      }

      for (const [action, artifact] of [
        ['export_wav', 'artifacts/mix.wav'],
        ['export_midi', 'artifacts/lead.mid'],
        ['export_stem', 'artifacts/lead.wav'],
      ] as const) {
        const result = await call(client, 'music_audition_render', {
          action, artifact, session_id: opened.session_id, ...(action === 'export_stem' ? { track_id } : {}),
        });
        await checkArtifact(result, artifact);
      }
      const stems = await call(client, 'music_audition_render', { action: 'export_all_stems' });
      assert.ok(Array.isArray(stems.stems));
      assert.equal(stems.stems.length, 1);
      await checkArtifact(stems.stems[0], 'artifacts/stems/01_lead.wav');

      await call(client, 'music_project', { action: 'reopen', project_ref: 'projects/..' }, 'project_ref_unsafe');
      const reopened = await call(client, 'music_project', { action: 'reopen', project_ref });
      assert.equal(reopened.project_ref, project_ref);
      const legacyReopen = await call(client, 'music_project', { action: 'reopen' });
      assert.equal(legacyReopen.project_ref, project_ref);
      assert.equal(legacyReopen.session_id, reopened.session_id);
    });
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
});
