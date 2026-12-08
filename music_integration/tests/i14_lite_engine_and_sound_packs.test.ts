import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { analyzeWavBuffer } from '../packages/core/analysis.js';
import { IntegrationError } from '../packages/core/contracts.js';
import { EngineAdapter } from '../packages/core/engine-adapter.js';
import { MusicService } from '../packages/mcp-server/tools.js';

const liteBinary = path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
const ardourBinary = process.env.ARDOUR_BINARY;
const localSf2 = path.resolve(import.meta.dirname, '../../music_engine/wave0/0C_sf2_spike/control.sf2');
const liteOnly = { skip: !existsSync(liteBinary) && 'Wave 2 release binary unavailable' };

async function workspace(t: TestContext): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-i14-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

const hasCode = (code: string) => (error: unknown) => error instanceof IntegrationError && error.code === code;

async function connectMcp(t: TestContext, root: string, overrides: NodeJS.ProcessEnv = {}, preload?: string) {
  const client = new Client({ name: 'wave3-sound-pack-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', ...(preload ? ['--import', preload] : []), 'packages/mcp-server/index.ts'],
    env: { ...process.env, HME_BINARY: liteBinary, HME_ENGINE_KIND: 'lite', WORKSPACE: root,
      HME_AUDIO_BACKEND: 'dummy', HME_SOUND_REGISTRY: path.join(root, 'sound_registry.json'),
      MUSIC_MCP_TOOL_PROFILE: 'v2', ...overrides },
  });
  t.after(() => client.close());
  await client.connect(transport);
  async function call(tool: string, args: Record<string, unknown>, errorCode?: string): Promise<any> {
    const reply = await client.callTool({ name: tool, arguments: args });
    const result = reply.structuredContent;
    assert.equal(Boolean(reply.isError), Boolean(errorCode), JSON.stringify(reply));
    if (errorCode) assert.equal((result as Record<string, unknown> | undefined)?.error_code, errorCode);
    return result;
  }
  return { client, call };
}

test('I14 auto selects the engine and launches Lite with a clean child environment', liteOnly, async (t) => {
  const root = await workspace(t);
  const engine = (binary: string, engineKind?: 'auto' | 'lite' | 'ardour') =>
    new EngineAdapter({ binary, workspace: root, engineKind });
  const previousKind = process.env.HME_ENGINE_KIND;
  try {
    delete process.env.HME_ENGINE_KIND;
    assert.equal(engine(liteBinary).getEngineKind(), 'lite');
    if (ardourBinary && existsSync(ardourBinary)) assert.equal(engine(ardourBinary).getEngineKind(), 'ardour');
    assert.equal(engine(liteBinary, 'ardour').getEngineKind(), 'ardour');
    assert.equal(engine(liteBinary, 'lite').getEngineKind(), 'lite');
    assert.equal(engine(liteBinary).getConfiguredEngineKind(), 'auto');
    for (const kind of ['auto', 'lite', 'ardour'] as const) {
      process.env.HME_ENGINE_KIND = kind;
      assert.equal(engine(liteBinary).getConfiguredEngineKind(), kind);
    }
    process.env.HME_ENGINE_KIND = 'invalid';
    assert.throws(() => engine(liteBinary), hasCode('invalid_engine_kind'));
    assert.equal(engine(liteBinary, 'lite').getEngineKind(), 'lite');
  } finally {
    if (previousKind === undefined) delete process.env.HME_ENGINE_KIND;
    else process.env.HME_ENGINE_KIND = previousKind;
  }

  const probe = path.join(root, 'env-probe');
  const capture = path.join(root, 'environment');
  const registry = path.join(root, 'test-registry.json');
  const stripped = ['ARDOUR_DATA_PATH', 'ARDOUR_CONFIG_PATH', 'ARDOUR_DLL_PATH', 'ARDOUR_TEST_SENTINEL',
    'LV2_PATH', 'VAMP_PATH', 'E02_ARDOUR_LOCALE', 'LD_LIBRARY_PATH', 'DISPLAY', 'WAYLAND_DISPLAY'];
  const variables = [...stripped, 'HME_AUDIO_BACKEND', 'HME_SOUND_REGISTRY'];
  const probes = variables.map((key) => `printf '%s=%s\\n' '${key}' "\${${key}-unset}"`);
  await fs.writeFile(probe, [
    '#!/bin/sh', '{', ...probes, '} > "$WAVE3_TEST_ENV_CAPTURE"', 'exec "$WAVE3_TEST_LITE_BINARY"', '',
  ].join('\n'), { mode: 0o700 });
  const overrides = {
    ...Object.fromEntries(stripped.map((key) => [key, 'parent-sentinel'])),
    WAVE3_TEST_ENV_CAPTURE: capture,
    WAVE3_TEST_LITE_BINARY: liteBinary,
    HME_SOUND_REGISTRY: registry,
  };
  const adapter = engine(probe, 'auto');
  const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    await adapter.start();
    const actual = (await fs.readFile(capture, 'utf8')).trimEnd().split('\n');
    assert.deepEqual(actual, [...stripped.map((key) => `${key}=unset`),
      'HME_AUDIO_BACKEND=dummy', `HME_SOUND_REGISTRY=${registry}`]);
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await adapter.close();
  }
});

test('I14 Lite MCP v2 exposes ten tools and runs the Sound Pack lifecycle', {
  skip: liteOnly.skip || (!existsSync(localSf2) && 'local SF2 Sound Pack fixture unavailable'),
}, async (t) => {
  const root = await workspace(t);
  const inputDir = path.join(root, 'input');
  const allowedDir = path.join(path.dirname(root), `mi-i14-allowed-${path.basename(root)}`);
  await fs.mkdir(inputDir);
  await fs.mkdir(allowedDir);
  t.after(() => fs.rm(allowedDir, { recursive: true, force: true }));
  await fs.copyFile(localSf2, path.join(inputDir, 'local.sf2'));
  await fs.copyFile(localSf2, path.join(allowedDir, 'allowed.sf2'));
  await fs.symlink(localSf2, path.join(allowedDir, 'escape.sf2'));
  const binding = { sound_id: 'sf2.wave3.local', preset_id: 'sf2.b0.p0', midi_channel: 0 };
  const lead = { ...binding, default_gain_db: -9, default_pan: 0.25 };
  const manifest = {
    pack_id: 'folk', name: 'Folk Session', tags: ['acoustic'],
    sounds: [{ sound_id: binding.sound_id, path: 'local.sf2' }], roles: { lead },
  };
  const manifestPath = path.join(inputDir, 'sound_pack.json');
  await fs.writeFile(manifestPath, JSON.stringify(manifest));
  await fs.writeFile(path.join(inputDir, 'malformed.json'), '{');
  const allowedManifestPath = path.join(inputDir, 'allowed.json');
  await fs.writeFile(allowedManifestPath, JSON.stringify({
    ...manifest, sounds: [{ sound_id: 'sf2.wave3.allowed', path: path.join(allowedDir, 'allowed.sf2') }],
    roles: { lead: { ...lead, sound_id: 'sf2.wave3.allowed' } },
  }));
  await fs.writeFile(path.join(inputDir, 'symlink.json'), JSON.stringify({
    ...manifest, sounds: [{ sound_id: 'sf2.wave3.symlink', path: path.join(allowedDir, 'escape.sf2') }],
  }));
  const launcher = path.join(root, 'launch-lite');
  const launches = path.join(root, 'launches');
  await fs.mkdir(path.join(root, 'ardour-9.10', 'lib', 'ardour9'), { recursive: true });
  await fs.writeFile(launcher, [
    '#!/bin/sh',
    'printf "%s\\n" "${ARDOUR_DLL_PATH-unset}" >> "$I14_LAUNCHES"',
    'exec "$I14_LITE_BINARY"',
  ].join('\n'), { mode: 0o700 });
  const { client, call } = await connectMcp(t, root, {
    HME_BINARY: launcher, I14_LITE_BINARY: liteBinary, I14_LAUNCHES: launches,
    HME_ALLOWED_SOUND_DIRS: allowedDir, HME_SOUND_REGISTRY: path.join(root, 'custom-registry.json'),
  });
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((item) => item.name).sort(), [
      'music_analyze', 'music_arrange', 'music_audition_render', 'music_batch', 'music_inspect',
      'music_mix', 'music_project', 'music_revise', 'music_sound', 'music_style',
    ]);
    const sound = (action: string, args: Record<string, unknown> = {}, errorCode?: string) =>
      call('music_sound', { action, ...args }, errorCode);

    await sound('pack_import', { path: '../sound_pack.json', allow_external_paths: true }, 'workspace_path_unsafe');
    await fs.mkdir(path.join(root, 'linked'));
    await fs.symlink(manifestPath, path.join(root, 'linked', 'sound_pack.json'));
    await sound('pack_import', { path: 'linked' }, 'workspace_link_unsafe');
    // A valid SF2 outside both the workspace and approved sound directories must still be denied.
    await fs.writeFile(path.join(inputDir, 'external.json'), JSON.stringify({
      ...manifest, sounds: [{ sound_id: binding.sound_id, path: localSf2 }],
    }));
    await sound('pack_import', { path: 'input/external.json' }, 'invalid_pack_path_escape');
    await sound('pack_import', { path: 'input/external.json', allow_external_paths: true }, 'sound_path_outside_allowed_dirs');
    await sound('pack_import', { path: 'input/malformed.json' }, 'invalid_pack_manifest');
    await sound('pack_import', { path: 'input/symlink.json', allow_external_paths: true }, 'workspace_link_unsafe');
    const allowedImport = await sound('pack_import', {
      path: 'input/allowed.json', pack_id: 'allowed-root-pack', allow_external_paths: true,
    });
    assert.deepEqual(allowedImport.created_sound_ids, ['sf2.wave3.allowed']);

    const imported = await sound('pack_import', { path: 'input', pack_id: 'folk-wave3' });
    assert.deepEqual(imported.created_sound_ids, [binding.sound_id]);
    const packId = 'folk-wave3';
    const match = await sound('pack_list', { tag: 'ACOUSTIC', query: 'session' });
    assert.deepEqual(match.packs.map((pack: any) => pack.pack_id), ['allowed-root-pack', packId]);
    assert.deepEqual((await sound('pack_list', { tag: 'electronic' })).packs, []);
    assert.deepEqual((await sound('pack_list', { query: 'missing' })).packs, []);
    const args = { pack_id: packId };
    assert.deepEqual((await sound('pack_get', args)).pack.roles, { lead });

    await call('music_project', { action: 'create', name: 'Sound Pack E2E' });
    const { track_id } = await call('music_arrange', { action: 'create_track', kind: 'midi', name: 'Unexpected Name' });
    const before = await call('music_inspect', { view: 'summary' });
    const apply = { ...args, track_role_map: { [track_id]: 'lead' }, apply_default_mix: true,
      expected_revision: before.revision, operation_id: 'apply-folk' };
    const applied = await sound('pack_apply', apply);
    assert.deepEqual(applied.track_ids, [track_id]);
    assert.equal(applied.revision, before.revision + 1);
    assert.equal(applied.idempotent_replay, false);
    const replay = await sound('pack_apply', apply);
    assert.deepEqual(replay, { ...applied, idempotent_replay: true });
    await sound('pack_apply', { ...apply, operation_id: 'stale-apply' }, 'stale_expected_revision');
    const after = await call('music_inspect', { view: 'summary' });
    assert.equal(after.revision, before.revision + 1);
    const track = after.tracks.find((item: any) => item.track_id === track_id);
    assert.equal(track.role, 'lead');
    for (const [key, value] of Object.entries(binding)) assert.equal(track.sound_binding[key], value);
    assert.equal(track.mix.volume_db, -9);
    assert.equal(track.mix.pan, 0.25);
    await sound('preview', { sound_id: binding.sound_id, preset_id: binding.preset_id, duration_seconds: 0.25 });
    const calibration = await sound('calibrate', { track_ids: [track_id], duration_seconds: 0.25 });
    assert.equal(calibration.probe_count, 1);
    assert.equal(calibration.probes[0].error_code, undefined);
    assert.equal(calibration.probes[0].advisory_by_track[0].role, 'lead');
    assert.deepEqual((await fs.readFile(launches, 'utf8')).trimEnd().split('\n'), ['unset', 'unset', 'unset']);

    await sound('pack_export', { pack_id: 'reusable', path: '../sound_pack.json' }, 'workspace_path_unsafe');
    await sound('pack_export', { pack_id: 'reusable', path: 'linked/sound_pack.json' }, 'workspace_link_unsafe');
    for (const target of ['custom-registry.json', 'custom-registry.json.lock', 'sound_packs.json', 'sound_packs.json.lock']) {
      const bytes = await fs.readFile(path.join(root, target));
      await sound('pack_export', { pack_id: 'reusable', path: target }, 'invalid_protected_output');
      assert.deepEqual(await fs.readFile(path.join(root, target)), bytes);
    }
    const project = (await fs.readdir(path.join(root, 'projects'), { withFileTypes: true }))
      .find((entry) => entry.isDirectory())!.name;
    const projectManifest = `projects/${project}/project.mproj.json`;
    const projectBytes = await fs.readFile(path.join(root, projectManifest));
    await sound('pack_export', { pack_id: 'reusable', path: projectManifest }, 'invalid_protected_output');
    assert.deepEqual(await fs.readFile(path.join(root, projectManifest)), projectBytes);
    await sound('pack_export', { pack_id: 'reusable', path: 'projects/blocked/pack.json' }, 'invalid_protected_output');
    const exported = await sound('pack_export', { pack_id: 'reusable', name: 'Reusable Folk' });
    assert.equal(exported.artifact, 'sound_pack.json');
    const exportedFile = JSON.parse(await fs.readFile(path.join(root, exported.artifact), 'utf8'));
    assert.equal(exportedFile.name, 'Reusable Folk');
    assert.deepEqual(exportedFile.roles, { lead });
    await sound('pack_export', { pack_id: 'reusable' }, 'artifact_already_exists');
    const batchRequest = { operation_id: 'pack-batch', steps: [
      { op: 'music_sound', action: 'pack_apply', ...args, expected_revision: after.revision,
        track_role_map: { [track_id]: 'lead' }, operation_id: 'pack-batch-apply' },
    ] };
    const batch = await call('music_batch', batchRequest);
    assert.equal(batch.revision, after.revision + 1);
    assert.equal(batch.steps[0].response.revision, batch.revision);
    assert.equal(batch.steps[0].response.idempotent_replay, false);
    const batchReplay = await call('music_batch', batchRequest);
    assert.equal(batchReplay.revision, batch.revision);
    assert.equal(batchReplay.steps[0].response.idempotent_replay, true);
    assert.equal((await sound('pack_delete', args)).deleted, true);
    await sound('pack_get', args, 'pack_missing');
    assert.deepEqual((await sound('pack_list')).packs.map((pack: any) => pack.pack_id), ['allowed-root-pack']);
    assert.equal((await call('music_inspect', { view: 'summary' })).revision, batch.revision);
    const reopened = await call('music_project', { action: 'reopen', session_id: after.session_id });
    const detail = await call('music_inspect', { view: 'track_detail', track_id });
    assert.equal(detail.session_id, reopened.session_id);
    assert.equal(detail.tracks[0].role, 'lead');
  } finally {
    await client.close();
  }
});

test('I14 uncertain MCP operations gate writes until lifecycle recovery, then unlock writes', liteOnly, async (t) => {
  const root = await workspace(t);
  const manifest = path.join(root, 'pack.json');
  await fs.writeFile(manifest, JSON.stringify({
    pack_id: 'recovery-pack', name: 'Recovery', roles: { lead: {
      sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.flute', midi_channel: 0,
    } },
  }));
  const fault = path.join(root, 'fault');
  const preload = path.join(root, 'fault.mjs');
  const adapterUrl = pathToFileURL(path.resolve('packages/core/engine-adapter.ts')).href;
  await fs.writeFile(preload, [
    "import { existsSync, readFileSync, unlinkSync } from 'node:fs';",
    `import { EngineAdapter } from ${JSON.stringify(adapterUrl)};`,
    'const request = EngineAdapter.prototype.request;',
    'EngineAdapter.prototype.request = function (op, body, timeout, settle) {',
    '  const fault = process.env.I14_FAULT_FILE;',
    "  if (existsSync(fault) && readFileSync(fault, 'utf8') === op) {",
    '    unlinkSync(fault);',
    "    this.proc.kill('SIGSTOP');",
    '    timeout = 100;',
    '  }',
    '  return request.call(this, op, body, timeout, settle);',
    '};',
  ].join('\n'));
  const { client, call } = await connectMcp(t, root, { I14_FAULT_FILE: fault }, preload);
  try {
    await call('music_sound', { action: 'pack_import', path: 'pack.json' });
    const { session_id } = await call('music_project', { action: 'create', name: 'Recovery' });
    const { track_id } = await call('music_arrange', {
      action: 'create_track', kind: 'midi', name: 'Lead',
    });
    const mix = { action: 'update', track_id, volume_db: -3 };
    const apply = { action: 'pack_apply', pack_id: 'recovery-pack', track_role_map: { [track_id]: 'lead' } };
    for (const action of ['open', 'reopen', 'close']) {
      const summary = await call('music_inspect', { view: 'summary' });
      await fs.writeFile(fault, action === 'reopen' ? 'sound_pack_apply' : 'export_wav');
      const uncertain = action === 'reopen'
        ? await call('music_sound', apply, 'RECOVERY_REQUIRED')
        : await call('music_analyze', { mode: 'stem_audit', start_bar: 0, end_bar: 1 }, 'RECOVERY_REQUIRED');
      assert.equal(uncertain.error_category, 'uncertain');
      for (const [tool, args] of [['music_mix', mix], ['music_sound', apply]] as const) {
        const blocked = await call(tool, args, 'RECOVERY_REQUIRED');
        assert.equal(blocked.error_category, 'precondition');
      }
      const recovered = await call('music_project', { action, session_id, expected_revision: summary.revision });
      assert.equal(recovered.recovered, true);
      assert.equal((await call('music_sound', { action: 'pack_get', pack_id: 'recovery-pack' })).pack.pack_id,
        'recovery-pack');
      if (action === 'close') await call('music_project', { action: 'open', session_id });
      const reopened = await call('music_inspect', { view: 'summary' });
      assert.equal(reopened.tracks[0].track_id, track_id);
      assert.equal((await call('music_sound', { ...apply, expected_revision: reopened.revision })).revision,
        reopened.revision + 1);
      await call('music_mix', mix);
    }
    assert.deepEqual(await fs.readdir(path.join(root, '.tmp_stem_audit')), []);
  } finally {
    await client.close();
  }
});

test('I14 project_apply advances one revision and rejects stale writes', liteOnly, async (t) => {
  const root = await workspace(t);
  const adapter = new EngineAdapter({ binary: liteBinary, workspace: root });
  try {
    await adapter.start();
    await adapter.call('create', { path: path.join(root, 'project') });
    const revision = adapter.getRevision();
    const project = { mode: 'replace', project: { name: 'Wave 3', tracks: [{ track_id: 'lead', kind: 'midi' }] } };
    assert.equal((await adapter.call('project_apply', project, revision)).applied, true);
    assert.equal(adapter.getRevision(), revision + 1);
    await assert.rejects(adapter.call('project_apply', project, revision), hasCode('stale_expected_revision'));
    await assert.rejects(adapter.call('project_apply', { project: { tracks: false } }, revision + 1));
    assert.equal(adapter.getRevision(), revision + 1);
  } finally {
    await adapter.close();
  }
});

test('I14 three simultaneous Lite processes create projects and render non-silent WAVs and stems', liteOnly, async (t) => {
  const root = await workspace(t);
  const workspaces = Array.from({ length: 3 }, (_, index) => path.join(root, `worker-${index + 1}`));
  const adapters = workspaces.map((ws) => new EngineAdapter({ binary: liteBinary, workspace: ws, backend: 'dummy' }));
  const started = performance.now();
  try {
    const registry = process.env.HME_SOUND_REGISTRY;
    delete process.env.HME_SOUND_REGISTRY;
    try {
      for (const result of await Promise.allSettled(adapters.map((adapter) => adapter.start()))) {
        if (result.status === 'rejected') throw result.reason;
      }
    } finally {
      if (registry !== undefined) process.env.HME_SOUND_REGISTRY = registry;
    }
    const results = await Promise.allSettled(adapters.map(async (adapter, index) => {
      const ws = workspaces[index]!;
      const { session_id } = await adapter.call('create', { path: path.join(ws, 'project') });
      const { track_id } = await adapter.call('track_create', { kind: 'midi', name: 'Lead' });
      await adapter.call('sound_bind', {
        track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano',
      });
      await adapter.call('midi_edit', {
        track_id, notes: [{ pitch: 60 + index * 4, start: 0, length: 1, velocity: 90 }],
      });

      const peaks: number[] = [];
      for (const op of ['export_wav', 'export_stem']) {
        const file = path.join(ws, `${op}.wav`);
        await adapter.call(op, { path: file, track_id, start_samples: 0, end_samples: 48000 });
        const audio = analyzeWavBuffer(await fs.readFile(file));
        assert.equal(audio.non_silent, true, `worker ${index + 1} ${op} was silent`);
        assert.equal(audio.sample_rate, 48000);
        peaks.push(audio.peak_linear);
      }
      return { session_id, peaks };
    }));
    const sessions = results.map((result, index) => {
      if (result.status === 'rejected') throw result.reason;
      t.diagnostic(`worker ${index + 1} WAV/stem linear peaks: ${result.value.peaks.map((peak) => peak.toFixed(6)).join(' / ')}`);
      return result.value.session_id;
    });
    assert.equal(new Set(sessions).size, 3);
    t.diagnostic(`three workers ready and six verified renders in ${Math.round(performance.now() - started)} ms`);
  } finally {
    await Promise.all(adapters.map((adapter) => adapter.close()));
  }
});

test('I14 Ardour preserves existing sound actions and reports an unsupported Pack operation', {
  skip: (!ardourBinary || !existsSync(ardourBinary)) && 'Ardour baseline binary unavailable (set ARDOUR_BINARY)',
}, async (t) => {
  if (!ardourBinary) throw new Error('ARDOUR_BINARY is required');
  const service = new MusicService({ binary: ardourBinary, engineKind: 'ardour', workspace: await workspace(t), backend: 'dummy' });
  try {
    await service.start();
    assert.equal(service.adapter.getEngineKind(), 'ardour');
    const before = await service.invoke('music_sound', { action: 'catalog' });
    assert.ok(before.resources.length > 0);
    await assert.rejects(service.invoke('music_sound', { action: 'pack_list' }), hasCode('unknown_operation'));
    assert.deepEqual(await service.invoke('music_sound', { action: 'catalog' }), before);
  } finally {
    await service.close();
  }
});
