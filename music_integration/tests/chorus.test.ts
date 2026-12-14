import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { IntegrationError } from '../packages/core/contracts.js';
import { protectionDiff } from '../packages/core/protection.js';
import { MusicService } from '../packages/mcp-server/tools.js';

test('Lite MCP attaches, sets and removes stereo chorus on tracks and master', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-chorus-'));
  const client = new Client({ name: 'chorus-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'packages/mcp-server/index.ts'],
    env: { ...process.env, WORKSPACE: workspace, HME_ENGINE_KIND: 'lite',
      HME_BINARY: process.env.HME_BINARY ?? path.resolve('../music_engine/target/release/music-engine'),
      HME_SOUND_REGISTRY: path.join(workspace, 'sound-registry.json'),
      HME_AUDIO_BACKEND: 'dummy', MUSIC_MCP_TOOL_PROFILE: 'v2' },
  }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError ?? false, false, JSON.stringify(response));
    return response.structuredContent as any;
  };
  await call('music_project', { action: 'create', name: 'Chorus' });
  const { track_id } = await call('music_arrange', { action: 'create_track', name: 'Audio', kind: 'audio' });
  for (const track of [track_id, 'master']) {
    const change = (action: string, params?: Record<string, number>) => call('music_mix', {
      track_id: track, effect: { action, effect_id: 'chorus', params },
    });
    const attached = await change('attach', { rate_hz: 5, depth_ms: 10 });
    assert.equal(attached.effect.effect_id, 'chorus');
    assert.equal(attached.effect.parameters.depth_ms, 10);
    const changed = await change('set', { feedback: 0.6, width: 1, blend: 0.6 });
    assert.deepEqual(changed.effect.parameters, {
      blend: 0.6, depth_ms: 10, enable: 1, feedback: 0.6, rate_hz: 5, width: 1,
    });
    assert.equal((await change('remove')).removed, true);
  }
});

test('music_mix rejects chorus before any write on Ardour or a provider without chorus', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-chorus-unsupported-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const engineKind of ['ardour', 'lite'] as const) {
    const service = new MusicService({ binary: 'unused', workspace, engineKind });
    const call = t.mock.method(service.adapter, 'call', () => { throw new Error('unexpected engine call'); });
    for (const action of ['attach', 'set', 'remove']) {
      await assert.rejects(service.invoke('music_mix', {
        track_id: 'master', volume_db: -4,
        effect: { action, effect_id: 'chorus', params: { rate_hz: 2 } },
      }), (error: unknown) => error instanceof IntegrationError && error.code === 'chorus_requires_lite');
    }
    assert.equal(call.mock.callCount(), 0);
  }
});

test('mix protection detects chorus parameter changes on target, other tracks and master', () => {
  const before = { master: { effects: [{ effect_id: 'chorus', parameters: { width: 0.8 } }] }, tracks: [
    { track_id: 'lead', effects: [{ effect_id: 'chorus', parameters: { width: 0.8 } }] },
    { track_id: 'bass', effects: [{ effect_id: 'chorus', parameters: { width: 1 } }] },
  ] };
  const mixPassed = (after: typeof before) => protectionDiff({
    before, after, targetTrackId: 'lead', startBeat: 0, endBeat: 1,
  }).find(diff => diff.kind === 'mix')?.passed;
  assert.equal(mixPassed(structuredClone(before)), true);
  for (const updateTarget of ['lead', 'bass', 'master']) {
    const changed = structuredClone(before);
    const target = updateTarget === 'master' ? changed.master : changed.tracks.find(track => track.track_id === updateTarget)!;
    target.effects[0]!.parameters.width = 0.5;
    assert.equal(mixPassed(changed), false);
  }
});
