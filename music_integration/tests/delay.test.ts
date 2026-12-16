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

test('Lite MCP attaches, sets and removes millisecond delay on tracks and master', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-delay-'));
  const client = new Client({ name: 'delay-test', version: '1.0.0' });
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
  const { tools } = await client.listTools();
  assert.equal(tools.length, 10);
  const schema = tools.find(tool => tool.name === 'music_mix')?.inputSchema;
  for (const key of ['tracks', 'sends', 'returns', 'sidechains', 'master', 'dsp']) {
    assert.ok(schema?.properties?.[key], key);
  }
  await call('music_project', { action: 'create', name: 'Echo' });
  const { track_id } = await call('music_arrange', { action: 'create_track', name: 'Audio', kind: 'audio' });
  await call('music_mix', { action: 'mix_composite', sends: [{ track_id, bus_id: 'delay', gain_db: -8 }] });
  const summary = await call('music_inspect', { view: 'summary' });
  assert.equal(summary.mix_buses.sends[0].bus_id, 'delay');
  for (const track of [track_id, 'master']) {
    const change = (action: string, params?: Record<string, number>) => call('music_mix', {
      track_id: track, effect: { action, effect_id: 'delay', params },
    });
    const attached = await change('attach', { time_ms: 37.5, ping_pong: 1 });
    assert.equal(attached.effect.effect_id, 'delay');
    assert.equal(attached.effect.parameters.time_ms, 37.5);
    const changed = await change('set', { feedback: 0.92, hp_freq: 180, lp_freq: 9000, blend: 0.6 });
    assert.deepEqual(changed.effect.parameters, {
      blend: 0.6, enable: 1, feedback: 0.92, hp_freq: 180, lp_freq: 9000, ping_pong: 1, time_ms: 37.5,
    });
    assert.equal((await change('remove')).removed, true);
  }
});

test('music_mix rejects delay before any write on Ardour or a provider without delay', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-delay-unsupported-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const engineKind of ['ardour', 'lite'] as const) {
    const service = new MusicService({ binary: 'unused', workspace, engineKind });
    const call = t.mock.method(service.adapter, 'call', () => { throw new Error('unexpected engine call'); });
    for (const action of ['attach', 'set', 'remove']) {
      await assert.rejects(service.invoke('music_mix', {
        track_id: 'master', volume_db: -4,
        effect: { action, effect_id: 'delay', params: { time_ms: 450 } },
      }), (error: unknown) => error instanceof IntegrationError && error.code === 'delay_requires_lite');
    }
    assert.equal(call.mock.callCount(), 0);
  }
});

test('mix protection detects delay parameter changes on target and other tracks', () => {
  const before = { tracks: [
    { track_id: 'lead', effects: [{ effect_id: 'delay', parameters: { time_ms: 37.5 } }] },
    { track_id: 'bass', effects: [{ effect_id: 'delay', parameters: { time_ms: 320 } }] },
  ] };
  const mixPassed = (after: typeof before) => protectionDiff({
    before, after, targetTrackId: 'lead', startBeat: 0, endBeat: 1,
  }).find(diff => diff.kind === 'mix')?.passed;
  assert.equal(mixPassed(structuredClone(before)), true);
  for (const index of [0, 1]) {
    const changed = structuredClone(before);
    changed.tracks[index]!.effects[0]!.parameters.time_ms = 120;
    assert.equal(mixPassed(changed), false);
  }
});
