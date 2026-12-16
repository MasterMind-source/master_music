import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gmTestSoundfont } from '../scripts/music-engine-env.ts';
import type { CapabilityOperation, CapabilityResponse } from '../packages/integration-port/src/index.ts';
import { REFERENCE_BUNDLE_ACTIONS, audioOperation, projectIndependentOperation, batchAudioOperation } from '../packages/integration-port/src/audio-operation.ts';
import { audioRpcDeadlineMs, MCP_V2_TOOL_NAMES, McpCapabilityPort, StdioMcpClient } from '../packages/integration-port/src/mcp-client.ts';
import { MusicInvariantsMemory } from '../packages/music-domain/src/music-memory.ts';
import { createMusicToolExecutor, syncMusicMemoryFromResult, isReadOnlyMusicTool, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from '../packages/pi-core/src/v2-tools-contract.ts';
import { compactToolPayload } from '../packages/pi-core/src/context-optimizer.ts';
import { WorkbenchCommands, WORKBENCH_COMMANDS } from '../packages/pi-core/src/workbench-commands.ts';
import { discoverHqPacks, referencePackCandidates } from '../packages/pi-core/src/hq-packs.ts';
import { AudioReadingStore } from '../packages/runtime-core/src/audio-reading-store.ts';
import { WorkbenchStateStore } from '../packages/runtime-core/src/workbench-state.ts';
import { SoundInstaller } from '../packages/pi-core/src/sound-installer.ts';
import { checkLockedScopeViolation } from '../packages/pi-core/src/lock-guard.ts';

const sha = 'a'.repeat(64);
const preview_id = 'b'.repeat(64);
const manifest = { bundle_id: 'audio.reference_test', source_sha256: sha, style_id: 'audio.style_test', form_id: 'audio.form_test', arranger_id: 'audio.arranger_test',
  analyzed_range_seconds: { start: 0, end: 16 }, validity: 'valid', amt: { provider: 'mock', transcription_tier: 'ai_stem_multitrack' } };
const bundle = { manifest, confidence: 0.8, warnings: [], skeleton: { sections: [{}], bars: [{}], tracks: [{ name: 'Vocal', notes: [{ pitch: 72 }] }] } };
const response = (result: unknown, status: CapabilityResponse['status'] = 'succeeded'): CapabilityResponse => ({ operation_id: 'test', operationId: 'test', status, summary: 'test', result });
const reading = { report_kind: 'audio_reading', sha256: sha, audio_id: sha.slice(0, 16), reading_key: sha + ':0:16:::test',
  source_ref: 'audio_0:ref.wav', analyzed_range_seconds: { start: 0, end: 16 }, musical: {} };
async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'v39-agent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'workspace'); const audio = join(dir, 'audio'); const packs = join(dir, 'packs');
  await Promise.all([mkdir(workspace), mkdir(audio), mkdir(join(packs, 'test'), { recursive: true })]);
  await writeFile(join(audio, 'ref.wav'), 'fixture');
  await writeFile(join(packs, 'test/sound_pack.json'), JSON.stringify({ pack_id: 'test_pack', name: 'Test',
    roles: { lead: { sound_id: 'flute', program: 73 } }, sounds: [{ sound_id: 'flute', format: 'sf2', path: 'private.sf2' }] }));
  const readings = new AudioReadingStore(dir, 'v39');
  await readings.saveReport(reading, reading, { source_locator: { kind: 'reference', reference_path: 'ref://audio_0/ref.wav' } });
  return { dir, workspace, audio, packs, readings, store: new WorkbenchStateStore(dir, 'v39', 'lite') };
}

test('V3.9 paired ten-tool schema, action classification, batch rejection and RPC budgets', async () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10); assert.deepEqual(V2_MUSIC_TOOL_NAMES, MCP_V2_TOOL_NAMES);
  const props = v2ToolSchemas.music_style.properties as Record<string, any>;
  for (const action of REFERENCE_BUNDLE_ACTIONS) {
    assert.ok(props.action.enum.includes(action));
    assert.equal(projectIndependentOperation('music_style', { action }), action);
    assert.equal(isReadOnlyMusicTool('music_style', { action }), !['save_reference_bundle', 'invalidate_reference_bundles'].includes(action));
    for (const envelope of ['arguments', 'args', 'params', 'input']) {
      const input = { steps: [{ op: 'music_project', action: 'create' },
        { tool_name: 'music_batch', [envelope]: { steps: [{ name: 'music_style', [envelope]: { action } }] } }] };
      assert.equal(batchAudioOperation(input.steps), action);
      const result = await createMusicToolExecutor(new MusicInvariantsMemory())('music_batch', input, { operation: 'batch', input }, async () => { throw new Error('must not dispatch'); });
      assert.equal(result.error_code, action + '_not_supported_in_batch');
    }
  }
  for (const key of ['preview_id', 'bundle_id', 'provider', 'calibration', 'source_sha256', 'analyzed_range_seconds', 'track_confidence_threshold', 'pack_candidates']) assert.ok(props[key]);
  assert.equal(audioOperation('music_style', { action: 'learn_reference_bundle' }), 'learn_reference_bundle');
  assert.ok(audioRpcDeadlineMs('music_style', { action: 'learn_reference_bundle', provider: 'auto' }) >= 215000);
  assert.ok(audioRpcDeadlineMs('music_style', { action: 'learn_reference_bundle' }, 30000, undefined, '300000') >= 335000);
});

test('library requests never inherit active project session or revision', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  class Client extends StdioMcpClient {
    override async invokeMcpTool(name: string, args: Record<string, unknown>) {
      calls.push({ name, args }); return name === 'music_project' ? { session_id: 'active', revision: 7 } : { report_kind: 'reference_bundle_list' };
    }
  }
  const port = new McpCapabilityPort(new Client({ command: 'must-not-launch' }));
  await port.invoke({ operation: 'project', input: { action: 'create' } });
  for (const action of REFERENCE_BUNDLE_ACTIONS.filter((action) => action !== 'learn_reference_bundle')) {
    await port.invoke({ operation: 'style', input: { action }, expected_revision: 7 });
    assert.equal(calls.at(-1)?.args.session_id, undefined); assert.equal(calls.at(-1)?.args.expected_revision, undefined);
  }
});

test('bundle results compact without leaking the lossless skeleton into model context', () => {
  const result = compactToolPayload('music_style', { report_kind: 'reference_bundle_preview', preview_id, bundle });
  assert.deepEqual(result.manifest, manifest); assert.equal(result.preview_id, preview_id);
  assert.equal(result.bundle, undefined); assert.equal(result.skeleton, undefined);
  assert.equal((result.skeleton_summary as any).tracks[0].notes, 1);
});

test('optional workbench reference state is whitelisted and never injected into old state', async (t) => {
  const f = await fixture(t); const initial = await f.store.load();
  assert.equal(Object.hasOwn(initial, 'reference_bundle_id'), false);
  await f.store.update({ reference_bundle_id: manifest.bundle_id, reference_preview_id: preview_id, reference_pack_id: 'test_pack', ignored: 'drop' } as any);
  const state = await f.store.load(); assert.equal(state.reference_bundle_id, manifest.bundle_id); assert.equal(state.reference_preview_id, preview_id);
  assert.equal(Object.hasOwn(state, 'ignored'), false);
  assert.doesNotMatch(await readFile(f.store.filePath, 'utf8'), /ignored/u);
});

test('reference and open sound index outcomes preserve the four fixed legacy inv_hash generations', async (t) => {
  const { packs } = await fixture(t);
  const older = { schema_version: 2, key: 'C', mode: 'major', bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
    song_stage: 'anchor_drafted', checkpoints: [], sections: [{ name: 'A', start_bar: 0, end_bar: 8, status: 'drafted' }], motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [] };
  const sections = [{ id: 'anchor', name: 'Anchor', start_bar: 0, end_bar: 4 }, { id: 'later', name: 'Later', start_bar: 4, end_bar: 8 }];
  const v25 = { ...older, anchor_section_id: 'anchor', session_id: 'session-a', revision: 7,
    sections: [{ ...sections[0], status: 'verified', accompaniment_done: true, lead_done: true }, { ...sections[1], status: 'pending' }],
    active_arranger: { arranger_id: 'light_orchestral', mode: 'delegate_stage', delegated_stages: ['glue'], glue_roles: ['winds'] } };
  const v30p1 = { ...older, anchor_section_id: 'anchor', active_form_id: 'form', session_id: 'session-a', revision: 7,
    song_stage: 'idle', sections: [{ ...sections[0], accompaniment_done: true, lead_done: true }, sections[1]],
    calibration_evidence: { session_id: 'session-a', revision: 7, policy_id: 'default_balanced', binding_fingerprint: 'test-bindings' },
    anchor_gate: { session_id: 'session-a', section_id: 'anchor', start_bar: 0, end_bar: 4, policy_id: 'default_balanced', passed: true, blocking_flags: [] } };
  const v30p2 = { arrangement_spec: { policy_id: 'default_balanced', taste_profile_id: 'sparse', groove_provider_id: 'default_groove',
    groove_grid: { beats_per_bar: 4, steps_per_bar: 16, primary_accents: [0, 8], secondary_accents: [4, 12], phrase_breath_bars: 4 },
    section_budgets: [{ section_id: 'anchor', max_active_layers: 2, foreground: ['lead'], effective_active_roles: ['lead', 'bass'] },
      { section_id: 'later', max_active_layers: 1, foreground: [], effective_active_roles: ['harmony'] }] } };
  for (const [snapshot, hash] of [[older, '3505439e6a9f5b85'], [v25, 'ff5876b7fb803e6f'], [v30p1, '990e256c1b1dc005'], [v30p2, 'a020d70c9271d9d4']] as const) {
    const memory = MusicInvariantsMemory.fromSnapshot(snapshot); assert.equal(memory.snapshot().hash, hash); const before = memory.snapshot();
    const workbench = new WorkbenchCommands({ taskId: 'hash', engineKind: 'lite', memory, packInstaller: new SoundInstaller({ root: packs }),
      invoke: async () => assert.fail('offline catalog does not need tools') });
    await workbench.run('pack', 'catalog rock', (message) => assert.match(message, /oss_rock_band_pack/u));
    await workbench.installFromTui('install oss_rock_band_pack', 'test-session', (message) => assert.match(message, /--confirm/u));
    assert.deepEqual(memory.snapshot(), before);
    for (const action of REFERENCE_BUNDLE_ACTIONS) for (const status of ['succeeded', 'partial_failure', 'failed', 'uncertain'] as const) {
      const args = { action }; const result = { report_kind: 'reference_bundle_preview', bundle, session_id: 'foreign', revision: 999,
        ...(action === 'suggest_reference_packs' ? { installable_suggestions: [{ pack_id: 'oss_rock_band_pack' }] } : {}) };
      await createMusicToolExecutor(memory)('music_style', args, { operation: 'style', input: args }, async () => response(result, status));
      assert.equal(syncMusicMemoryFromResult(memory, result, 'music_style', args, 999), false);
      assert.deepEqual(memory.snapshot(), before); assert.equal(memory.snapshot().hash, hash);
    }
  }
});

test('/imitate previews, confirms, explains matches and applies through authorized pack paths', async (t) => {
  const f = await fixture(t); const calls: Array<{ tool: string; input: Record<string, any> }> = []; const notices: string[] = [];
  const memory = new MusicInvariantsMemory(); const before = memory.snapshot();
  const commands = new WorkbenchCommands({ taskId: 'v39', engineKind: 'lite', memory, workspace: f.workspace, allowedAudioDirs: [f.audio],
    packsRoot: f.packs, audioReadings: f.readings, store: f.store,
    invoke: async (tool, _operation, input) => {
      calls.push({ tool, input });
      switch (input.action ?? input.view) {
        case 'learn_reference_bundle': return response({ report_kind: 'reference_bundle_preview', preview_id, bundle });
        case 'save_reference_bundle': return response({ report_kind: 'reference_bundle_saved', saved: true, bundle });
        case 'get_reference_bundle': return response({ report_kind: 'reference_bundle', bundle });
        case 'suggest_reference_packs': return response({ suggestions: [{ pack_id: 'test_pack', score: 7, matches: [{ role: 'lead', reasons: ['role_exact', 'gm_program_exact'] }] }],
          installable_suggestions: [{ name: 'Rock', total_size_bytes: 128, matched_roles: ['lead'], install_hint: '/pack install oss_rock_band_pack' }] });
        case 'pack_list': return response({ packs: [] });
        case 'pack_import': return response({ pack_id: 'test_pack' });
        case 'summary': return { ...response({ tracks: [{ track_id: 'lead', role: 'lead', kind: 'midi' }] }), revision: 7 };
        case 'pack_apply': return response({});
        default: return response({ project_ref: 'projects/test', session_id: 's' });
      }
    } });
  const notify = (text: string) => notices.push(text);
  assert.ok(WORKBENCH_COMMANDS.imitate);
  await commands.run('imitate', 'last', notify);
  assert.deepEqual(memory.snapshot(), before); assert.equal((await f.store.load()).reference_preview_id, preview_id);
  assert.equal(calls[0].input.expected_sha256, sha);
  assert.match(notices.join('\n'), /role_exact/u); assert.match(notices.join('\n'), /gm_program_exact/u);
  assert.match(notices.join('\n'), /\/pack install oss_rock_band_pack/u);
  await commands.run('imitate', 'save', notify);
  assert.equal((await f.store.load()).reference_bundle_id, manifest.bundle_id);
  await commands.observe('music_project', { action: 'create' }, response({ project_ref: 'projects/test', session_id: 's' }));
  await commands.run('imitate', 'use test_pack', notify);
  const imported = calls.find((call) => call.input.action === 'pack_import')!;
  assert.equal(imported.input.allow_external_paths, true);
  const applied = calls.find((call) => call.input.action === 'pack_apply')!;
  assert.deepEqual(applied.input.track_role_map, { lead: 'lead' }); assert.equal(applied.input.expected_revision, 7);
  assert.equal(applied.input.apply_default_mix, false); assert.equal((await f.store.load()).reference_pack_id, 'test_pack');
  const candidates = referencePackCandidates(await discoverHqPacks(f.packs)); assert.equal(candidates[0].roles.lead.program, 73);
  assert.doesNotMatch(JSON.stringify(candidates), /private.sf2|manifestPath/u);
});

test('/read fix invalidates bundles, clears preview and subsequent extraction uses corrected hints', async (t) => {
  const f = await fixture(t); const calls: Record<string, any>[] = []; const messages: string[] = [];
  await f.store.update({ reference_preview_id: preview_id, reference_bundle_id: manifest.bundle_id });
  const commands = new WorkbenchCommands({ taskId: 'v39', engineKind: 'lite', memory: new MusicInvariantsMemory(), workspace: f.workspace,
    allowedAudioDirs: [f.audio], audioReadings: f.readings, store: f.store, initialState: await f.store.load(),
    invoke: async (_tool, _op, input) => { calls.push(input); return response(input.action === 'learn_reference_bundle'
      ? { partial_failure: true, failed_stage: 'transcription', error_code: 'unavailable', saved: false }
      : { report_kind: 'reference_bundle_invalidation', invalidated: [manifest.bundle_id] }); } });
  await commands.run('read', 'fix last bpm=110 key="D minor"', (message) => messages.push(message));
  assert.equal(calls[0].action, 'invalidate_reference_bundles'); assert.equal(calls[0].source_sha256, sha);
  assert.deepEqual(calls[0].overrides, { bpm: 110, key_string: 'D minor' }); assert.equal((await f.store.load()).reference_preview_id, undefined);
  await commands.run('imitate', 'last', (message) => messages.push(message));
  assert.equal(calls.at(-1)?.bpm_hint, 110); assert.equal(calls.at(-1)?.overrides.key_string, 'D minor');
  assert.match(messages.join('\n'), /未保存任何资产/u); assert.equal((await f.store.load()).reference_preview_id, undefined);
});

test('reference preview repeats requested decode bounds and rejects a shifted analysis scope', async (t) => {
  const f = await fixture(t);
  const requested = { start_seconds: 23.76, end_seconds: 26.855 };
  const actual = { start: 23.76, end: 26.851 };
  const segment = { ...reading, reading_key: sha + ':23.76:26.851:::test', analyzed_range_seconds: actual };
  const source = { reference_path: 'ref://audio_0/ref.wav' };
  let decodedRange = actual;
  const calls: Record<string, unknown>[] = [];
  const commands = new WorkbenchCommands({ taskId: 'v39', engineKind: 'lite', memory: new MusicInvariantsMemory(), workspace: f.workspace,
    allowedAudioDirs: [f.audio], audioReadings: f.readings, store: f.store,
    invoke: async (_tool, _op, input) => {
      calls.push(input);
      return response({ preview_id, bundle: { ...bundle, manifest: { ...manifest, analyzed_range_seconds: decodedRange } } });
    } });
  await commands.observe('music_analyze', { mode: 'audio_read', ...source, ...requested }, response(segment));
  await commands.previewReference(segment.reading_key);
  assert.equal(calls.at(-1)?.start_seconds, requested.start_seconds);
  assert.equal(calls.at(-1)?.end_seconds, requested.end_seconds);
  assert.equal((await f.store.load()).reference_preview_id, preview_id);
  decodedRange = { ...actual, end: 26.839 };
  await assert.rejects(commands.previewReference(segment.reading_key), /分析范围已变化/u);
  assert.equal((await f.store.load()).reference_preview_id, undefined);

  decodedRange = reading.analyzed_range_seconds;
  await commands.previewReference(reading.reading_key);
  assert.equal(calls.at(-1)?.end_seconds, 16); // Older records lack the original request.
  await commands.observe('music_analyze', { mode: 'audio_read', ...source }, response(reading));
  await commands.previewReference(reading.reading_key);
  assert.equal(calls.at(-1)?.start_seconds, undefined);
  assert.equal(calls.at(-1)?.end_seconds, undefined);
});

test('bundle actions preserve existing MIDI lock enforcement and legacy pack semantics', () => {
  const memory = MusicInvariantsMemory.fromSnapshot({ locked_scopes: [{ target: 'lead', start_bar: 0, end_bar: 4, reason: 'locked' }], track_roles: { vocal: 'lead' } });
  for (const action of REFERENCE_BUNDLE_ACTIONS) assert.equal(checkLockedScopeViolation(memory, 'music_style', { action }), undefined);
  assert.equal(checkLockedScopeViolation(memory, 'music_arrange', { action: 'edit_midi', track_id: 'vocal', notes: [{ pitch: 72, start: 0, length: 1, velocity: 80 }] })?.blocked, true);
  assert.equal(checkLockedScopeViolation(memory, 'music_sound', { action: 'pack_apply', track_role_map: { vocal: 'lead' } }), undefined);
  assert.equal(checkLockedScopeViolation(memory, 'music_sound', { action: 'pack_apply', track_role_map: { bass: 'bass' } }), undefined);
});

test('failed invalidation clears the selected bundle and blocks subsequent use', async (t) => {
  const f = await fixture(t); const calls: Record<string, any>[] = []; const messages: string[] = [];
  await f.store.update({ reference_bundle_id: manifest.bundle_id, reference_preview_id: preview_id });
  const commands = new WorkbenchCommands({ taskId: 'v39', engineKind: 'lite', memory: new MusicInvariantsMemory(), workspace: f.workspace,
    allowedAudioDirs: [f.audio], audioReadings: f.readings, store: f.store, initialState: await f.store.load(),
    invoke: async (_tool, _op, input) => { calls.push(input); return response({}, 'failed'); } });
  await commands.run('read', 'fix last bpm=110', (message) => messages.push(message));
  assert.match(messages.at(-1)!, /失效同步失败/u);
  assert.equal((await f.store.load()).reference_bundle_id, undefined);
  await commands.run('imitate', 'use test_pack', (message) => messages.push(message));
  assert.equal(calls.length, 1); assert.match(messages.at(-1)!, /请先/u);
});

test('/imitate generate writes original normalized notes and rejects failed inspection', async (t) => {
  const f = await fixture(t); const calls: Record<string, any>[] = []; const messages: string[] = [];
  const tracks = [{ name: 'Original Melody', role: 'lead', channel: 2, notes: [{ pitch: 72, start: 0.123456, length: 2.98765, velocity: 88 }] }];
  const fullBundle = { ...bundle, skeleton: { ...bundle.skeleton, tracks, time_mapping: { bpm: 110, meter: { numerator: 6, denominator: 8 } } },
    style: { role_profiles: { lead: { sound_id: 'gm', preset_id: 'gm.flute' } } } };
  await f.store.update({ reference_bundle_id: manifest.bundle_id });
  let inspectFailed = false;
  const commands = new WorkbenchCommands({ taskId: 'v39', engineKind: 'lite', memory: new MusicInvariantsMemory(), workspace: f.workspace,
    store: f.store, initialState: await f.store.load(), invoke: async (_tool, _op, input) => {
      calls.push(input);
      if (input.action === 'get_reference_bundle') return response({ bundle: fullBundle });
      if (input.view === 'summary') return response({ tracks: [] }, inspectFailed ? 'failed' : 'succeeded');
      if (input.action === 'create') return response({ project_ref: 'projects/generated', session_id: 's' });
      if (input.action === 'create_track') return response({ track_id: 'vocal' });
      return response({});
    } });
  await commands.run('imitate', 'generate', (message) => messages.push(message));
  assert.deepEqual(calls.find((input) => input.action === 'set_timeline'), { action: 'set_timeline', bpm: 110, numerator: 6, denominator: 8 });
  assert.deepEqual(calls.find((input) => input.action === 'edit_midi')?.notes, [{ ...tracks[0].notes[0], channel: 2 }]);
  assert.match(messages.at(-1)!, /生成 1 个音符/u);
  inspectFailed = true; calls.length = 0;
  await commands.run('imitate', 'generate', (message) => messages.push(message));
  assert.ok(!calls.some((input) => input.action === 'create_track' || input.action === 'set_timeline'));
});

test('real Lite MCP /imitate previews, saves, generates notes and invalidates after read fix', { timeout: 45000 }, async (t) => {
  const f = await fixture(t);
  const rate = 22050; const frames = rate * 4; const wav = Buffer.alloc(44 + frames * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(Math.sin(i * Math.PI * 880 / rate) * 12000), 44 + i * 2);
  await writeFile(join(f.audio, 'ref.wav'), wav);
  const root = resolve(import.meta.dirname, '..');
  const port = new McpCapabilityPort(new StdioMcpClient({ command: process.execPath,
    args: ['--import', 'tsx', 'packages/mcp-server/index.ts'], cwd: resolve(root, '../music_integration'), toolProfile: 'v2',
    env: { PATH: process.platform === 'win32' ? process.env.PATH : '/usr/bin:/bin', HOME: f.dir, WORKSPACE: f.workspace,
      HME_ENGINE_KIND: 'lite', HME_AUDIO_BACKEND: 'dummy', HME_FLUIDR3_GM_SF2: gmTestSoundfont(),
      HME_BINARY: process.env.HME_BINARY ?? resolve(root, '../music_engine/target/release/music-engine'), HME_ALLOWED_AUDIO_DIRS: f.audio } }));
  const memory = new MusicInvariantsMemory(); const execute = createMusicToolExecutor(memory);
  const operations: Record<string, CapabilityOperation> = { music_style: 'style', music_project: 'project', music_arrange: 'arrange',
    music_sound: 'sound', music_analyze: 'analyze', music_inspect: 'inspect_view' };
  const messages: Array<{ message: string; level?: string }> = [];
  try {
    assert.deepEqual(await port.connect(), MCP_V2_TOOL_NAMES);
    const commands = new WorkbenchCommands({ taskId: 'v39', engineKind: 'lite', memory, workspace: f.workspace, allowedAudioDirs: [f.audio],
      audioReadings: f.readings, store: f.store, packsRoot: f.packs,
      invoke: (tool, operation_id, input) => execute(tool, input, { operation: operations[tool], operation_id, input }, (request) => port.invoke(request)) });
    const run = (command: keyof typeof WORKBENCH_COMMANDS, args: string) => commands.run(command, args, (message, level) => messages.push({ message, level }));
    await run('read', 'ref://audio_0/ref.wav');
    const before = memory.snapshot();
    await run('imitate', 'last provider=deterministic_draft');
    assert.ok((await f.store.load()).reference_preview_id, JSON.stringify(messages)); assert.deepEqual(memory.snapshot(), before);
    await run('imitate', 'save allow-low-confidence');
    const bundleId = (await f.store.load()).reference_bundle_id; assert.ok(bundleId, JSON.stringify(messages));
    const stored = await port.invoke({ operation: 'style', input: { action: 'get_reference_bundle', bundle_id: bundleId } });
    const originalNotes = (stored.result as any).bundle.skeleton.tracks.reduce((count: number, track: any) => count + track.notes.length, 0);
    assert.ok(originalNotes > 0);
    await run('imitate', 'generate');
    assert.ok(!messages.some((message) => message.level === 'error'), JSON.stringify(messages));
    const summary = await port.invoke({ operation: 'inspect_view', input: { view: 'summary', include_notes: true } });
    assert.equal(summary.status, 'succeeded');
    const tracks = (summary.result as any).tracks;
    assert.equal(tracks.reduce((count: number, track: any) => count + (track.notes?.length ?? track.note_count ?? 0), 0), originalNotes);
    await run('read', 'fix last bpm=110');
    const invalidated = await port.invoke({ operation: 'style', input: { action: 'get_reference_bundle', bundle_id: bundleId } });
    assert.equal((invalidated.result as any).bundle.manifest.validity, 'invalidated');
    assert.equal((await f.store.load()).reference_bundle_id, undefined);
  } finally { await port.close(); }
});
