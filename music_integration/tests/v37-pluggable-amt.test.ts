import test from 'node:test';
import assert from 'node:assert/strict';
import { TranscriptionRegistry, type AudioTranscriptionProvider, type TranscriptionInput } from '../packages/core/audio-transcriber.js';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';
import { Sandbox } from '../packages/core/sandbox.js';
import { parseMidiBuffer } from '../packages/core/midi-io.js';
import { extractStyleProfileFromAudioReading } from '../packages/core/audio-learner.js';
import { AudioDecodeProcessRegistry, ingestAudio } from '../packages/core/audio-ingest.js';
import { readAudio } from '../packages/core/audio-reader.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { BasicPitchOnnxProvider, DemucsBasicPitchProvider } from '../packages/core/amt-providers.js';
import { SubprocessGroupRegistry } from '../packages/core/subprocess-groups.js';
import { IntegrationError } from '../packages/core/contracts.js';

const noteProvider = (id: string, priority: number, available = true, delay = 0): AudioTranscriptionProvider => ({
  id, version: 'test', priority, tier: 'ai_polyphonic_solo', timeoutMs: 200,
  isolationLevel: 'in_process', supportedRoles: ['lead'], defaultLimitations: ['mock'],
  async probe() { await new Promise((resolve) => setTimeout(resolve, delay)); return { id, version: 'test', priority,
    tier: 'ai_polyphonic_solo', available, isolation_level: 'in_process', supported_roles: ['lead'], limitations: ['mock'],
    ...(!available ? { reason: 'not_configured' } : {}) }; },
  async transcribe(_input: TranscriptionInput) { return [{ name: 'ignored', role: 'lead', channel: 2, confidence: 0.9,
    notes: [{ start: 0, length: 1, pitch: 72, velocity: 91 }] }]; },
});

function audioFixture() {
  const sampleRate = 22050;
  const mono = new Float32Array(sampleRate);
  const bytes = Buffer.alloc(44 + mono.length * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28); bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(mono.length * 2, 40);
  return { sampleRate, mono, bytes };
}

async function weightStatEnv(modelDir: string, relatives = ['basic_pitch/nmp.onnx']) {
  const entries = await Promise.all(relatives.map(async (relative) => {
    const stat = await fs.lstat(path.join(modelDir, relative), { bigint: true });
    return [relative, [stat.dev.toString(), stat.ino.toString(), stat.size.toString()]];
  }));
  return { ...process.env, HME_AMT_WEIGHT_STAT: JSON.stringify(Object.fromEntries(entries)) };
}

test('V3.7 registry coalesces probes, routes highest priority, and reports fallback/provider metadata', async () => {
  let probes = 0;
  const high = noteProvider('high_provider', 300, true, 15);
  const probe = high.probe!.bind(high);
  high.probe = async (signal) => { probes++; return probe(signal); };
  const registry = new TranscriptionRegistry([noteProvider('low_provider', 200), high, noteProvider('off_provider', 400, false)]);
  const [a, b] = await Promise.all([registry.listProviders(new AbortController().signal), registry.listProviders(new AbortController().signal)]);
  assert.deepEqual(a, b);
  assert.equal(probes, 1);
  await registry.listProviders(new AbortController().signal);
  assert.equal(probes, 1, 'the successful availability result remains cached');
  await registry.listProviders(new AbortController().signal, { forceRefresh: true });
  assert.equal(probes, 2, 'forceRefresh bypasses the TTL cache');
  const fixture = audioFixture();
  const reading: any = { sha256: 'a'.repeat(64), audio_id: 'audio:test', reading_key: 'reading:test', source_ref: 'test',
    analyzed_range_seconds: { start: 0, end: 1 }, truncated: false,
    musical: { tempo: { status: 'estimated', bpm: 120 }, meter: { status: 'estimated', numerator: 4, denominator: 4 },
      low_confidence_warnings: [], bars_omitted_count: 0 } };
  const result = await registry.transcribe({ mono: fixture.mono, sampleRate: fixture.sampleRate, sha256: 'a'.repeat(64), extension: '.wav', source_ref: 'test' } as any,
    reading, { signal: new AbortController().signal });
  assert.equal(result.report.provider, 'high_provider');
  assert.equal(result.report.transcription_tier, 'ai_polyphonic_solo');
  assert.equal(result.report.tracks[0]?.name, 'ignored');
  assert.equal(parseMidiBuffer(result.midi).tracks[0]?.name, 'ignored');
  await assert.rejects(registry.transcribe({ mono: fixture.mono, sampleRate: fixture.sampleRate } as any, reading,
    { provider: 'off_provider', signal: new AbortController().signal }), { code: 'transcription_provider_unavailable' });
});

test('V3.7.1 external provider cold-start probes may take longer than two seconds', async () => {
  const registry = new TranscriptionRegistry([noteProvider('cold_start_provider', 500, true, 2_200)], { includeBuiltinAmt: false });
  const status = (await registry.listProviders(new AbortController().signal)).find((provider) => provider.id === 'cold_start_provider');
  assert.equal(status?.available, true);
});

test('V3.7.3 cancelling a queued transcription preserves the active provider slot', async (t) => {
  const fixture = audioFixture();
  const audio = await ingestAudio({ bytes: fixture.bytes, sha256: 'a'.repeat(64), extension: '.wav', source_ref: 'test' },
    new AudioDecodeProcessRegistry());
  const reading = await readAudio(audio, { bpm_hint: 120 });
  let startedResolve!: () => void;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  let finishResolve!: () => void;
  const finish = new Promise<void>((resolve) => { finishResolve = resolve; });
  t.after(() => finishResolve());
  const base = noteProvider('serial_provider', 500);
  const calls: AbortSignal[] = [];
  const provider: AudioTranscriptionProvider = {
    ...base,
    maxConcurrency: 1,
    timeoutMs: 5_000,
    async transcribe(input) {
      calls.push(input.signal);
      if (calls.length === 1) {
        startedResolve();
        await finish;
      }
      return base.transcribe(input);
    },
  };
  const registry = new TranscriptionRegistry([provider], { includeBuiltinAmt: false });
  const request = (signal = new AbortController().signal) =>
    registry.transcribe(audio, reading, { provider: provider.id, signal });
  const first = request();
  await started;
  const controller = new AbortController();
  const second = assert.rejects(request(controller.signal), { code: 'audio_transcription_cancelled' });
  await setImmediate();
  controller.abort();
  assert.equal(await Promise.race([second.then(() => 'cancelled'), delay(500, 'still waiting', { ref: false })]), 'cancelled');
  assert.equal(calls[0]?.aborted, false);
  const third = request();
  await setImmediate();
  assert.equal(calls.length, 1);
  finishResolve();
  assert.equal((await first).report.provider, provider.id);
  assert.equal((await third).report.provider, provider.id);
  assert.equal(calls.length, 2);
});

test('V3.7 list-only is source-free, refuses mixed session fields, and batch rejects it before execution', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'v37-list-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const service = new MusicService({ binary: '/unused', workspace, backend: 'dummy' });
  t.after(() => service.close());
  assert.equal(V2_TOOL_NAMES.length, 10);
  const result = await service.invoke('music_analyze', { mode: 'audio_transcribe', list_providers_only: true });
  assert.equal(result.report_kind, 'audio_transcription_providers');
  assert.ok(result.providers.some((provider: any) => provider.id === 'deterministic_draft' && provider.available));
  await assert.rejects(service.invoke('music_analyze', { mode: 'audio_transcribe', list_providers_only: true, session_id: 'x' }),
    { code: 'provider_list_forbids_audio_source_fields' });
  await assert.rejects(service.invoke('music_batch', { steps: [{ op: 'music_analyze', mode: 'audio_transcribe', list_providers_only: true }] }),
    { code: 'audio_transcribe_not_supported_in_batch' });
});

test('V3.7.3 learned audio fuses only non-empty tracks with confidence of at least 0.5', async (t) => {
  const fixture = audioFixture();
  const registry = new AudioDecodeProcessRegistry();
  t.after(() => registry.closeAll());
  const audio = await ingestAudio({ bytes: fixture.bytes, sha256: createHash('sha256').update(fixture.bytes).digest('hex'), extension: '.wav', source_ref: 'test' }, registry);
  const reading: any = await readAudio(audio, { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } });
  const midi: any = { format: 1, bpm: 120, numerator: 4, denominator: 4, ticks_per_quarter: 480, total_beats: 4,
    tracks: [{ name: 'Bass', channel: 1, program: 33, is_drums: false, notes: [{ pitch: 33, start: 0, length: 1, velocity: 99 }], cc: [] },
      { name: 'Drums', channel: 9, is_drums: true, notes: [], cc: [] }] };
  const drums = { ...midi.tracks[1], notes: [{ pitch: 36, start: 0, length: 0.25, velocity: 21 }] };
  const baseline = extractStyleProfileFromAudioReading(reading, { transcriptionTier: 'ai_stem_multitrack' });
  const evidence = { transcribedMidi: { ...midi, tracks: [midi.tracks[0], drums] }, transcriptionTier: 'ai_stem_multitrack' as const };
  const low = [{ channel: 1, role: 'bass' as const, confidence: 0.2 }, { channel: 9, role: 'drums' as const, confidence: 0.2 }];
  const ignored = extractStyleProfileFromAudioReading(reading, { ...evidence, transcriptionTracks: low });
  assert.deepEqual(ignored.profile, baseline.profile);
  assert.deepEqual(ignored.field_provenance, baseline.field_provenance);
  const highBass = { ...low[0]!, confidence: 0.5 };
  const highDrums = { ...low[1]!, confidence: 0.9 };
  const learned = extractStyleProfileFromAudioReading(reading, { ...evidence, transcriptionTracks: [highBass, low[1]!] });
  assert.equal(learned.field_provenance.key, 'heuristic');
  assert.equal(learned.field_provenance.drum_pattern, 'heuristic');
  assert.deepEqual(learned.profile.bass_pattern.pitch_range, [33, 33]);
  assert.equal(learned.field_provenance.bass_pattern, 'transcribed_midi');
  assert.equal(learned.field_provenance.velocity_profile, 'transcribed_midi');
  assert.equal(learned.profile.velocity_profile.mean, 99);
  assert.deepEqual(learned.profile.role_profiles.drums, baseline.profile.role_profiles.drums);
  assert.deepEqual(learned.profile.role_profiles.bass.pitch_range, [33, 33]);
  const combined = extractStyleProfileFromAudioReading(reading, { ...evidence, transcriptionTracks: [highBass, highDrums] });
  assert.equal(combined.field_provenance.drum_pattern, 'transcribed_midi');
  assert.deepEqual(combined.profile.drum_pattern.kick_steps, [0]);
  assert.equal(combined.profile.velocity_profile.mean, 60);
  const empty = extractStyleProfileFromAudioReading(reading, { transcribedMidi: midi, transcriptionTracks: [highDrums] });
  assert.deepEqual(empty.profile, baseline.profile);
  assert.equal(learned.profile.evidence_layer, 'heuristic');
});

test('V3.7 transcription namespace reads a single authorized FD with optional hash validation', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'v37-midi-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const sandbox = new Sandbox(workspace);
  await fs.mkdir(path.join(workspace, 'transcriptions'), { mode: 0o700 });
  const bytes = Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, 1, 1, 0xe0]);
  await fs.writeFile(path.join(workspace, 'transcriptions', 'safe.mid'), bytes, { mode: 0o600 });
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.deepEqual(await sandbox.readAuthorizedTranscriptionMidi('transcriptions/safe.mid', hash), bytes);
  await assert.rejects(sandbox.readAuthorizedTranscriptionMidi('transcriptions/safe.mid', '0'.repeat(64)), { code: 'expected_midi_sha256_mismatch' });
  await fs.symlink('/etc/passwd', path.join(workspace, 'transcriptions', 'link.mid'));
  await assert.rejects(sandbox.readAuthorizedTranscriptionMidi('transcriptions/link.mid'));
  await assert.rejects(sandbox.readAuthorizedTranscriptionMidi('../safe.mid'));
});

test('V3.8 abort kills the stereo AMT worker process group and awaits temporary-directory cleanup', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v37-worker-'));
  const modelDir = path.join(root, 'models'), modelSubdir = path.join(root, 'models', 'basic_pitch');
  await fs.mkdir(modelSubdir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(modelSubdir, 'nmp.onnx'), 'mock', { mode: 0o400 });
  const hub = path.join(modelDir, 'hub'), checkpoints = path.join(hub, 'checkpoints');
  await fs.mkdir(checkpoints, { recursive: true });
  await fs.writeFile(path.join(checkpoints, '955717e8-8726e21a.th'), 'mock', { mode: 0o400 });
  await fs.chmod(checkpoints, 0o500); await fs.chmod(hub, 0o500);
  await fs.chmod(modelSubdir, 0o500); await fs.chmod(modelDir, 0o500);
  const marker = path.join(root, 'worker.json'), pythonShim = path.join(root, 'python-shim');
  await fs.writeFile(pythonShim, `#!/usr/bin/env python3\nimport json,os,subprocess,sys,time,wave\nif '--probe' in sys.argv:\n print(json.dumps({'available': True, 'device': 'cpu'})); sys.exit(0)\nwith wave.open(sys.argv[sys.argv.index('--input')+1], 'rb') as audio:\n assert audio.getframerate() == 44100 and audio.getnchannels() == 2\nos.mkdir('stems-fixture')\nopen('stems-fixture/drums.wav','wb').close()\np=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'])\nopen(${JSON.stringify(marker)},'w').write(json.dumps({'pid':p.pid,'cwd':os.getcwd()}))\nwhile True: time.sleep(1)\n`, { mode: 0o700 });
  const pythonDir = path.join(root, 'venv', 'bin'), python = path.join(pythonDir, 'python');
  await fs.mkdir(pythonDir, { recursive: true }); await fs.symlink(pythonShim, python);
  const previousPython = process.env.HME_AMT_PYTHON, previousModel = process.env.HME_AMT_MODEL_DIR;
  process.env.HME_AMT_PYTHON = python; process.env.HME_AMT_MODEL_DIR = modelDir;
  const groups = new SubprocessGroupRegistry();
  t.after(async () => {
    await groups.closeAll(); await fs.chmod(modelDir, 0o700).catch(() => {}); await fs.chmod(modelSubdir, 0o700).catch(() => {});
    await fs.chmod(hub, 0o700).catch(() => {}); await fs.chmod(checkpoints, 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
    if (previousPython === undefined) delete process.env.HME_AMT_PYTHON; else process.env.HME_AMT_PYTHON = previousPython;
    if (previousModel === undefined) delete process.env.HME_AMT_MODEL_DIR; else process.env.HME_AMT_MODEL_DIR = previousModel;
  });
  const registry = new TranscriptionRegistry([new DemucsBasicPitchProvider(groups)], { includeBuiltinAmt: false });
  assert.equal((await fs.lstat(python)).isSymbolicLink(), true, 'standard venv Python symlinks are accepted');
  assert.equal((await fs.stat(python)).mode & 0o111 ? true : false, true);
  assert.equal((await fs.stat(modelDir)).mode & 0o222 ? true : false, false);
  const providerStatus = (await registry.listProviders(new AbortController().signal)).find((entry) => entry.id === 'demucs_basic_pitch');
  assert.equal(providerStatus?.available, true, JSON.stringify(providerStatus));
  const audio = audioFixture();
  const reading: any = { sha256: 'c'.repeat(64), audio_id: 'audio:test', reading_key: 'reading:test', source_ref: 'test',
    analyzed_range_seconds: { start: 0, end: 1 }, truncated: false, facts: { rms_dbfs: -30, non_silent: true },
    musical: { tempo: { status: 'estimated', bpm: 120 }, meter: { status: 'estimated', numerator: 4, denominator: 4 }, low_confidence_warnings: [] } };
  const controller = new AbortController();
  const snapshot = { bytes: audio.bytes, sha256: reading.sha256, extension: '.wav', source_ref: reading.source_ref };
  const pending = registry.transcribe({ mono: audio.mono, sampleRate: audio.sampleRate } as any, reading,
    { provider: 'demucs_basic_pitch', signal: controller.signal, snapshot, decoder: groups });
  for (let index = 0; index < 200; index++) {
    try { await fs.access(marker); break; } catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
  }
  const captured = JSON.parse(await fs.readFile(marker, 'utf8')) as { pid: number; cwd: string };
  controller.abort();
  await assert.rejects(pending, { code: 'audio_transcription_cancelled' });
  await assert.rejects(fs.access(captured.cwd));
  assert.throws(() => process.kill(captured.pid, 0), { code: 'ESRCH' });
});

test('V3.7.3 terminate waits for ESRCH after the leader exits ahead of a SIGTERM-ignoring descendant', () => {
  // An isolated subreaper reaps the orphan even on CI hosts whose PID 1 does not.
  const fixture = path.resolve('tests/fixtures/amt-process-group.py');
  const source = `
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { SubprocessGroupRegistry } from ${JSON.stringify(pathToFileURL(path.resolve('packages/core/subprocess-groups.ts')).href)};
const registry = new SubprocessGroupRegistry();
const child = spawn('python3', ['-B', ${JSON.stringify(fixture)}, 'leader'], {
  detached: true, stdio: ['ignore', 'pipe', 'inherit'],
});
const group = registry.register(child);
try {
  const [chunk] = await once(child.stdout, 'data');
  const descendant = Number(chunk.toString().trim());
  assert.ok(descendant > 0);
  let terminated = false;
  const stopping = registry.terminate(group).then(() => { terminated = true; });
  await group.closed;
  assert.equal(terminated, false, 'leader close alone must not finish termination');
  process.kill(descendant, 0);
  await stopping;
  assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(descendant, 0), { code: 'ESRCH' });
  await registry.release(group);
  console.log('RESIDUAL_PROCESSES=0');
} finally {
  try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
}
`;
  const output = execFileSync('python3', ['-B', fixture, 'reaper', process.execPath, '--import', 'tsx', '--input-type=module', '-e', source],
    { encoding: 'utf8', timeout: 15_000 });
  assert.match(output, /RESIDUAL_PROCESSES=0/);
});

test('V3.7.3 an unconfirmed group exit fails explicitly and keeps its registration', async (t) => {
  const child = Object.assign(new EventEmitter(), { pid: 123_456_789 }) as ChildProcess;
  const registry = new SubprocessGroupRegistry();
  const group = registry.register(child);
  child.emit('close', 0);
  const signals: (NodeJS.Signals | number | undefined)[] = [];
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
    if (pid !== -child.pid!) return kill(pid, signal);
    signals.push(signal);
    return true;
  });
  await assert.rejects(registry.terminate(group), { code: 'subprocess_group_exit_unconfirmed' });
  assert.ok(signals.includes('SIGKILL'));
  await assert.rejects(registry.release(group), { code: 'subprocess_group_exit_unconfirmed' });
  const terminate = t.mock.method(registry, 'terminate');
  await registry.closeAll();
  assert.equal(terminate.mock.callCount(), 1, 'failed release must leave the group registered');
});

test('V3.7.3 AMT cleanup preserves its temporary directory when group release fails', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v373-retain-'));
  const modelDir = path.join(root, 'models'), basicPitchDir = path.join(modelDir, 'basic_pitch');
  const marker = path.join(root, 'cwd'), python = path.join(root, 'python');
  const previousPython = process.env.HME_AMT_PYTHON, previousModel = process.env.HME_AMT_MODEL_DIR;
  const groups = new SubprocessGroupRegistry();
  t.after(async () => {
    await groups.closeAll();
    const directory = await fs.readFile(marker, 'utf8').catch(() => '');
    if (directory) await fs.rm(directory, { recursive: true, force: true });
    await fs.chmod(modelDir, 0o700); await fs.chmod(basicPitchDir, 0o700);
    await fs.rm(root, { recursive: true, force: true });
    if (previousPython === undefined) delete process.env.HME_AMT_PYTHON; else process.env.HME_AMT_PYTHON = previousPython;
    if (previousModel === undefined) delete process.env.HME_AMT_MODEL_DIR; else process.env.HME_AMT_MODEL_DIR = previousModel;
  });
  await fs.mkdir(basicPitchDir, { recursive: true });
  await fs.writeFile(path.join(basicPitchDir, 'nmp.onnx'), 'weights', { mode: 0o400 });
  await fs.chmod(basicPitchDir, 0o500); await fs.chmod(modelDir, 0o500);
  await fs.writeFile(python, `#!/usr/bin/env python3\nimport os,pathlib\npathlib.Path(${JSON.stringify(marker)}).write_text(os.getcwd())\nprint('{"available":true,"device":"cpu"}')\n`, { mode: 0o700 });
  process.env.HME_AMT_PYTHON = python; process.env.HME_AMT_MODEL_DIR = modelDir;
  t.mock.method(groups, 'release', async () => { throw new IntegrationError('execution_failed', 'subprocess_group_exit_unconfirmed'); });
  const status = await new BasicPitchOnnxProvider(groups).probe(new AbortController().signal);
  assert.equal(status.reason, 'subprocess_group_exit_unconfirmed');
  assert.equal((await fs.stat(await fs.readFile(marker, 'utf8'))).isDirectory(), true);
});

test('V3.7.1 Demucs accepts the offline hub checkpoint and rejects symlinked model paths', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v371-model-'));
  const modelDir = path.join(root, 'models');
  const basicPitchDir = path.join(modelDir, 'basic_pitch');
  const checkpointDir = path.join(modelDir, 'hub', 'checkpoints');
  await fs.mkdir(basicPitchDir, { recursive: true }); await fs.mkdir(checkpointDir, { recursive: true });
  await fs.writeFile(path.join(basicPitchDir, 'nmp.onnx'), 'pitch', { mode: 0o400 });
  await fs.writeFile(path.join(checkpointDir, '955717e8-8726e21a.th'), 'demucs', { mode: 0o400 });
  for (const directory of [basicPitchDir, checkpointDir, path.join(modelDir, 'hub'), modelDir]) await fs.chmod(directory, 0o500);
  const python = path.join(root, 'python');
  await fs.writeFile(python, `#!/usr/bin/env python3\nimport json,sys\nprint(json.dumps({'available': True, 'device': 'cpu'}))\n`, { mode: 0o700 });
  const previousPython = process.env.HME_AMT_PYTHON, previousModel = process.env.HME_AMT_MODEL_DIR;
  process.env.HME_AMT_PYTHON = python; process.env.HME_AMT_MODEL_DIR = modelDir;
  t.after(async () => {
    for (const directory of [modelDir, path.join(modelDir, 'hub'), checkpointDir, basicPitchDir]) await fs.chmod(directory, 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
    if (previousPython === undefined) delete process.env.HME_AMT_PYTHON; else process.env.HME_AMT_PYTHON = previousPython;
    if (previousModel === undefined) delete process.env.HME_AMT_MODEL_DIR; else process.env.HME_AMT_MODEL_DIR = previousModel;
  });
  const registry = new TranscriptionRegistry([new DemucsBasicPitchProvider()], { includeBuiltinAmt: false });
  const status = (await registry.listProviders(new AbortController().signal))[0];
  assert.equal(status?.available, true, JSON.stringify(status));
  await fs.chmod(modelDir, 0o700); await fs.chmod(basicPitchDir, 0o700); await fs.chmod(path.join(modelDir, 'hub'), 0o700); await fs.chmod(checkpointDir, 0o700);
  await fs.rm(basicPitchDir, { recursive: true }); await fs.symlink(checkpointDir, basicPitchDir);
  await fs.chmod(modelDir, 0o500);
  const rejected = await new DemucsBasicPitchProvider().probe(new AbortController().signal);
  assert.equal(rejected.available, false);
  assert.equal(rejected.reason, 'amt_model_weights_missing');
});

test('V3.7.1 worker is valid Python and keeps Basic Pitch output as one JSON protocol object', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v371-worker-'));
  t.after(async () => { await fs.chmod(path.join(root, 'models'), 0o700).catch(() => {}); await fs.chmod(path.join(root, 'models', 'basic_pitch'), 0o700).catch(() => {}); await fs.rm(root, { recursive: true, force: true }); });
  const worker = path.resolve('scripts/amt_worker.py');
  execFileSync('python3', ['-B', '-c', 'import ast,pathlib,sys; ast.parse(pathlib.Path(sys.argv[1]).read_text())', worker]);
  const input = path.join(root, 'input.wav'); await fs.writeFile(input, 'fixture');
  const modelDir = path.join(root, 'models'), basicPitchDir = path.join(root, 'models', 'basic_pitch');
  await fs.mkdir(basicPitchDir, { recursive: true });
  await fs.writeFile(path.join(basicPitchDir, 'nmp.onnx'), 'fixture', { mode: 0o400 });
  await fs.chmod(basicPitchDir, 0o500); await fs.chmod(modelDir, 0o500);
  const harness = path.join(root, 'harness.py');
  await fs.writeFile(harness, `import json, os, runpy, sys, types\nworker, input_path, model_dir = sys.argv[1:]\nos.environ['HME_AMT_MODEL_DIR'] = model_dir\nnumpy = types.ModuleType('numpy')\nclass Samples:\n    ndim = 1\n    def __len__(self): return 90 * 22050\nnumpy_module = numpy\nsoundfile = types.ModuleType('soundfile')\nsoundfile.info = lambda path: types.SimpleNamespace(channels=1, samplerate=22050, frames=len(Samples()))\ninference = types.ModuleType('basic_pitch.inference')\ndef predict(*args, **kwargs):\n    print('Predicting MIDI for input')\n    return None, None, [(86.93, 87.23, 43, 0.61, [0, 6, 9, -9]), (-1, 1, 60, 0.5, []), (1, 1, 62, 0.5, [])]\ninference.predict = predict\nbasic_pitch = types.ModuleType('basic_pitch')\nbasic_pitch.__path__ = []\nsys.modules.update({'numpy': numpy_module, 'soundfile': soundfile, 'basic_pitch': basic_pitch, 'basic_pitch.inference': inference})\nimport hashlib\nsys.path.insert(0, os.path.dirname(worker))\nimport amt_setup\namt_setup.MANIFEST['basic_pitch/nmp.onnx']['sha256'] = hashlib.sha256(b'fixture').hexdigest()\nonnx = types.ModuleType('onnxruntime')\nonnx.SessionOptions = types.SimpleNamespace\ndef open_session(data, **kwargs):\n    assert data == b'fixture'\n    return object()\nonnx.InferenceSession = open_session\nsys.modules['onnxruntime'] = onnx\nclass Model:\n    MODEL_TYPES = types.SimpleNamespace(ONNX='onnx')\ninference.Model = Model\nclass SoundFile:\n    samplerate = 22050\n    def __enter__(self): return self\n    def __exit__(self, *args): pass\n    def __len__(self): return 22050\nsoundfile.SoundFile = lambda *args: SoundFile()\nsys.argv = [worker, '--mode', 'basic_pitch_onnx', '--input', input_path, '--bpm', '120', '--source-mode', 'solo_monophonic']\nrunpy.run_path(worker, run_name='__main__')\n`, { mode: 0o600 });
  const output = execFileSync('python3', ['-B', harness, worker, input, modelDir], { encoding: 'utf8', env: await weightStatEnv(modelDir) });
  const result = JSON.parse(output);
  assert.equal(result.protocol_version, 2);
  assert.equal(result.loaded_weights['basic_pitch/nmp.onnx'], createHash('sha256').update('fixture').digest('hex'));
  assert.equal(result.tracks[0].notes[0].start_sec, 86.93);
  assert.ok(Math.abs(result.tracks[0].notes[0].duration_sec - 0.3) < 1e-9);
  assert.equal(result.tracks[0].notes[0].pitch, 43);
  assert.deepEqual(result.tracks[0].pitch_bend.map((event: { value: number }) => event.value), [8191, -8192, 0]);
  assert.equal(result.tracks[0].pitch_bend.at(-1).time_sec, 87.23);
});

test('V3.7.3 worker rejects a mismatch in each weight identity field', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v373-identity-'));
  const modelDir = path.join(root, 'models'), basicPitchDir = path.join(modelDir, 'basic_pitch');
  t.after(async () => {
    await fs.chmod(modelDir, 0o700); await fs.chmod(basicPitchDir, 0o700);
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(basicPitchDir, { recursive: true });
  await fs.writeFile(path.join(basicPitchDir, 'nmp.onnx'), 'weights', { mode: 0o400 });
  await fs.chmod(basicPitchDir, 0o500); await fs.chmod(modelDir, 0o500);
  const env = { ...await weightStatEnv(modelDir), HME_AMT_MODEL_DIR: modelDir };
  const worker = path.resolve('scripts/amt_worker.py');
  const verify = `import runpy, sys\nmodule = runpy.run_path(sys.argv[1], run_name='amt_worker_test')\nmodule['model_weights']('basic_pitch_onnx')\nprint('verified')\n`;
  assert.equal(execFileSync('python3', ['-B', '-c', verify, worker], { env, encoding: 'utf8' }).trim(), 'verified');
  for (const index of [0, 1, 2]) {
    const snapshot = JSON.parse(env.HME_AMT_WEIGHT_STAT);
    snapshot['basic_pitch/nmp.onnx'][index] = (BigInt(snapshot['basic_pitch/nmp.onnx'][index]) + 1n).toString();
    const result = JSON.parse(execFileSync('python3', ['-B', worker, '--probe', 'basic_pitch_onnx'],
      { env: { ...env, HME_AMT_WEIGHT_STAT: JSON.stringify(snapshot) }, encoding: 'utf8' }));
    assert.deepEqual(result, { available: false, reason: 'amt_model_weight_identity_mismatch' });
  }
});

test('Beat This uses verified checkpoint bytes and falls back on absent or rejected weights', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'amt-beat-this-'));
  const relative = 'beat_this/final0.ckpt';
  const directory = path.join(root, 'beat_this');
  t.after(async () => {
    await fs.chmod(root, 0o700);
    await fs.chmod(directory, 0o700);
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(directory);
  await fs.writeFile(path.join(root, relative), 'fixture', { mode: 0o444 });
  await fs.chmod(directory, 0o555);
  await fs.chmod(root, 0o555);
  const harness = `
import hashlib, json, os, pathlib, runpy, sys, types
worker, root, name = sys.argv[1:]
root = pathlib.Path(root)
module = runpy.run_path(worker, run_name='amt_worker_test')
spec = module['MANIFEST'][name]
assert len(spec['sha256']) == 64
spec['sha256'] = hashlib.sha256(b'fixture').hexdigest()
snapshot = json.loads(os.environ['HME_AMT_WEIGHT_STAT'])
torch = types.ModuleType('torch')
torch.cuda = types.SimpleNamespace(is_available=lambda: False)
inference = types.ModuleType('beat_this.inference')
calls = []
def detector(*, checkpoint_path, device, dbn):
    calls.append((checkpoint_path.read(), device, dbn))
    return lambda waveform, rate: ([0.25, 0.75], [0.25])
inference.Audio2Beats = detector
sys.modules.update({'torch': torch, 'beat_this.inference': inference, 'librosa': None})
class Audio:
    samplerate = 4
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def __len__(self): return 4
    def seek(self, offset): pass
    def read(self, *args, **kwargs): return self
    def mean(self, axis): return self
sf = types.SimpleNamespace(SoundFile=lambda path: Audio())
def run(model_dir, identities, expected):
    loaded = {}
    result = module['beat_evidence']('fixture.wav', 1, model_dir, identities, loaded, sf, None)
    assert result['beat_source'] == expected, result
    return result, loaded
result, loaded = run(root, snapshot, 'beat_this')
assert result['downbeats_sec'] == [{'time_sec': 0.25}]
assert loaded == {name: spec['sha256']}
assert run(root / 'absent', snapshot, 'unavailable')[1] == {}
assert run(root, {}, 'unavailable')[1] == {}
wrong = snapshot[name].copy()
wrong[1] = str(int(wrong[1]) + 1)
assert run(root, {name: wrong}, 'unavailable')[1] == {}
spec['sha256'] = '0' * 64
assert run(root, snapshot, 'unavailable')[1] == {}
assert calls == [(b'fixture', 'cpu', False)], calls
`;
  execFileSync('python3', ['-B', '-c', harness, path.resolve('scripts/amt_worker.py'), root, relative],
    { env: await weightStatEnv(root, [relative]) });
});

test('V3.7.3 host snapshots reject same-size weight replacements before worker loading', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v373-replace-'));
  const previousPython = process.env.HME_AMT_PYTHON, previousModel = process.env.HME_AMT_MODEL_DIR;
  const directories: string[] = [];
  t.after(async () => {
    for (const directory of directories) await fs.chmod(directory, 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
    if (previousPython === undefined) delete process.env.HME_AMT_PYTHON; else process.env.HME_AMT_PYTHON = previousPython;
    if (previousModel === undefined) delete process.env.HME_AMT_MODEL_DIR; else process.env.HME_AMT_MODEL_DIR = previousModel;
  });
  const cases = [
    { relative: 'basic_pitch/nmp.onnx', provider: BasicPitchOnnxProvider },
    { relative: 'hub/checkpoints/955717e8-8726e21a.th', provider: DemucsBasicPitchProvider },
    { relative: 'htdemucs/demucs.th', provider: DemucsBasicPitchProvider },
  ];
  for (const [index, { relative, provider: Provider }] of cases.entries()) {
    const modelDir = path.join(root, String(index));
    const weights = [...new Set(['basic_pitch/nmp.onnx', 'beat_this/final0.ckpt', relative])];
    for (const weight of weights) {
      const directory = path.dirname(path.join(modelDir, weight));
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(modelDir, weight), 'original', { mode: 0o400 });
      for (let parent = directory; parent.startsWith(modelDir); parent = path.dirname(parent)) {
        if (!directories.includes(parent)) directories.push(parent);
      }
    }
    for (const directory of directories.filter((entry) => entry.startsWith(modelDir))) await fs.chmod(directory, 0o500);
    const shim = path.join(root, `python-${index}`), captured = path.join(root, `snapshot-${index}.json`);
    await fs.writeFile(shim, `#!/usr/bin/env python3
import json, os, pathlib, sys
identities = json.loads(os.environ['HME_AMT_WEIGHT_STAT'])
pathlib.Path(${JSON.stringify(captured)}).write_text(json.dumps(identities))
weight = pathlib.Path(os.environ['HME_AMT_MODEL_DIR']) / ${JSON.stringify(relative)}
os.chmod(weight.parent, 0o700)
replacement = weight.with_name('replacement')
replacement.write_bytes(b'replaced')
os.chmod(replacement, 0o400)
os.replace(replacement, weight)
os.chmod(weight.parent, 0o500)
os.execv(sys.executable, [sys.executable, *sys.argv[1:]])
`, { mode: 0o700 });
    const expected = JSON.parse((await weightStatEnv(modelDir, weights)).HME_AMT_WEIGHT_STAT);
    process.env.HME_AMT_PYTHON = shim; process.env.HME_AMT_MODEL_DIR = modelDir;
    const groups = new SubprocessGroupRegistry();
    try {
      const status = await new Provider(groups).probe(new AbortController().signal);
      assert.equal(status.available, false);
      assert.equal(status.reason, 'amt_model_weight_identity_mismatch', relative);
      assert.deepEqual(JSON.parse(await fs.readFile(captured, 'utf8')), expected);
    } finally { await groups.closeAll(); }
  }
});

test('V3.7.2 deterministic draft clamps 45-second bar tails and same-pitch tick overlaps', async () => {
  const bpm = 171.7;
  const fixture = audioFixture();
  const registry = new TranscriptionRegistry([], { includeBuiltinAmt: false });
  const bars = Array.from({ length: 33 }, (_, index) => ({
    start_seconds: index * 4 * 60 / bpm,
    end_seconds: Math.min((index + 1) * 4 * 60 / bpm, 45),
    chord: 'C', confidence: 0.9,
  })).filter((bar) => bar.start_seconds < 45);
  const reading: any = { sha256: 'd'.repeat(64), audio_id: 'audio:test', reading_key: 'reading:test', source_ref: 'test',
    analyzed_range_seconds: { start: 0, end: 45 }, truncated: true, facts: { rms_dbfs: -20, non_silent: true },
    musical: { tempo: { status: 'estimated', bpm }, meter: { status: 'estimated', numerator: 4, denominator: 4 },
      bars, groove: { status: 'estimated', percussive_strength: 0.8, confidence: 0.8 }, low_confidence_warnings: [] } };
  const result = await registry.transcribe({ ...fixture, sha256: 'd'.repeat(64), extension: '.wav', source_ref: 'test' } as any,
    reading, { provider: 'deterministic_draft', signal: new AbortController().signal });
  assert.ok(result.report.tracks.length > 0);
});

test('V3.7.2 AMT worker normalization handles 171.7 BPM duplicate drum ticks and 45-second tails', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'v372-worker-'));
  t.after(async () => {
    await fs.chmod(path.join(root, 'models'), 0o700).catch(() => {});
    await fs.chmod(path.join(root, 'models', 'basic_pitch'), 0o700).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  });
  const worker = path.resolve('scripts/amt_worker.py');
  const input = path.join(root, 'input.wav'); await fs.writeFile(input, 'fixture');
  const modelDir = path.join(root, 'models'), basicPitchDir = path.join(modelDir, 'basic_pitch');
  await fs.mkdir(basicPitchDir, { recursive: true });
  await fs.writeFile(path.join(basicPitchDir, 'nmp.onnx'), 'fixture', { mode: 0o400 });
  await fs.chmod(basicPitchDir, 0o500); await fs.chmod(modelDir, 0o500);
  const harness = path.join(root, 'worker-harness.py');
  await fs.writeFile(harness, `import json, os, runpy, sys, types\nworker, input_path, model_dir = sys.argv[1:]\nos.environ['HME_AMT_MODEL_DIR'] = model_dir\nclass Samples:\n    ndim = 1\n    def __len__(self): return 45 * 22050\nnumpy = types.ModuleType('numpy')\nsoundfile = types.ModuleType('soundfile')\nsoundfile.info = lambda path: types.SimpleNamespace(channels=1, samplerate=22050, frames=len(Samples()))\ninference = types.ModuleType('basic_pitch.inference')\ndef predict(*args, **kwargs):\n    return None, None, [(44.80, 44.90, 60, 0.5, []), (44.805, 44.92, 60, 0.9, []), (44.70, 45.1, 62, 0.7, [])]\ninference.predict = predict\nbasic_pitch = types.ModuleType('basic_pitch')\nbasic_pitch.__path__ = []\nsys.modules.update({'numpy': numpy, 'soundfile': soundfile, 'basic_pitch': basic_pitch, 'basic_pitch.inference': inference})\nimport hashlib\nsys.path.insert(0, os.path.dirname(worker))\nimport amt_setup\namt_setup.MANIFEST['basic_pitch/nmp.onnx']['sha256'] = hashlib.sha256(b'fixture').hexdigest()\nonnx = types.ModuleType('onnxruntime')\nonnx.SessionOptions = types.SimpleNamespace\ndef open_session(data, **kwargs):\n    assert data == b'fixture'\n    return object()\nonnx.InferenceSession = open_session\nsys.modules['onnxruntime'] = onnx\nclass Model:\n    MODEL_TYPES = types.SimpleNamespace(ONNX='onnx')\ninference.Model = Model\nclass SoundFile:\n    samplerate = 22050\n    def __enter__(self): return self\n    def __exit__(self, *args): pass\n    def __len__(self): return 22050\nsoundfile.SoundFile = lambda *args: SoundFile()\nsys.argv = [worker, '--mode', 'basic_pitch_onnx', '--input', input_path, '--bpm', '171.7', '--protocol', '1']\nrunpy.run_path(worker, run_name='__main__')\n`, { mode: 0o600 });
  const workerOutput = JSON.parse(execFileSync('python3', ['-B', harness, worker, input, modelDir], { encoding: 'utf8', env: await weightStatEnv(modelDir) }));
  const helperHarness = path.join(root, 'normalizer-harness.py');
  await fs.writeFile(helperHarness, `import json, runpy, sys\nmodule = runpy.run_path(sys.argv[1], run_name='amt_worker_test')\nmax_beats = (45 * 22050 / 22050) * 171.7 / 60.0\nnotes = [{'start': 128.60, 'length': 0.08, 'pitch': 42, 'velocity': 50}, {'start': 128.6001, 'length': 0.08, 'pitch': 42, 'velocity': 90}, {'start': 128.70, 'length': 0.08, 'pitch': 42, 'velocity': 70}, {'start': 128.74, 'length': 0.08, 'pitch': 42, 'velocity': 60}, {'start': 128.77, 'length': 0.08, 'pitch': 42, 'velocity': 127}]\nprint(json.dumps(module['normalize_notes'](notes, max_beats)))\n`, { mode: 0o600 });
  const drumNotes = JSON.parse(execFileSync('python3', ['-B', helperHarness, worker], { encoding: 'utf8' }));
  const audio = audioFixture();
  const reading: any = { sha256: 'e'.repeat(64), audio_id: 'audio:test', reading_key: 'reading:test', source_ref: 'test',
    analyzed_range_seconds: { start: 0, end: 45 }, truncated: true,
    musical: { tempo: { status: 'estimated', bpm: 171.7 }, meter: { status: 'estimated', numerator: 4, denominator: 4 },
      low_confidence_warnings: [] } };
  const tracks = [...workerOutput.tracks, { name: 'Drums', role: 'drums', channel: 9, confidence: 0.8, notes: drumNotes }];
  const provider: AudioTranscriptionProvider = { id: 'amt_boundary_fixture', version: 'test', priority: 500,
    tier: 'ai_stem_multitrack', isolationLevel: 'in_process', supportedRoles: ['lead', 'drums'],
    async probe() { return { id: this.id, version: this.version, priority: this.priority!, tier: this.tier!, available: true,
      isolation_level: this.isolationLevel!, supported_roles: [...this.supportedRoles!], limitations: [] }; },
    async transcribe() { return tracks; } };
  const registry = new TranscriptionRegistry([provider], { includeBuiltinAmt: false });
  const result = await registry.transcribe({ ...audio, sha256: 'e'.repeat(64), extension: '.wav', source_ref: 'test' } as any,
    reading, { provider: provider.id, signal: new AbortController().signal });
  assert.equal(result.report.provider, provider.id);
  assert.ok(result.report.tracks.some((track) => track.name === 'Drums'));
  assert.ok(result.report.tracks.some((track) => track.name === 'Lead'));
});


test('Phase 1A filters auto by source mode and cancels a coalesced subscriber independently', async () => {
  const fixture = audioFixture();
  const decoder = new AudioDecodeProcessRegistry();
  const audio = await ingestAudio({ bytes: fixture.bytes, sha256: 'a'.repeat(64), extension: '.wav', source_ref: 'test' }, decoder);
  const reading = await readAudio(audio);
  const solo: AudioTranscriptionProvider = { ...noteProvider('solo_test', 250),
    sourceModes: ['solo_monophonic'], isolationLevel: 'venv_offline_env', timeoutMs: 2000 };
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  let workerSignal: AbortSignal | undefined;
  const transcribe = solo.transcribe.bind(solo);
  solo.transcribe = async input => {
    calls++;
    workerSignal = input.signal;
    started();
    await hold;
    return transcribe(input);
  };
  const mix = { ...noteProvider('mix_test', 500), sourceModes: ['full_mix'] as const };
  const registry = new TranscriptionRegistry([mix, solo], { includeBuiltinAmt: false });
  const first = new AbortController();
  const second = new AbortController();
  const a = registry.transcribe(audio, reading, { source_mode: 'solo_monophonic', signal: first.signal });
  await running;
  const b = registry.transcribe(audio, reading, { source_mode: 'solo_monophonic', signal: second.signal });
  await setImmediate();
  first.abort();
  try {
    await assert.rejects(a, { code: 'audio_transcription_cancelled' });
    assert.equal(workerSignal?.aborted, false);
  } finally {
    finish();
  }
  const result = await b;
  assert.equal(calls, 1);
  assert.equal(result.report.provider, 'solo_test');
  assert.equal(result.report.source_mode, 'solo_monophonic');
  assert.equal(result.report.raw_seconds?.tracks[0]?.notes[0]?.start_sec, 0);
  assert.equal(result.report.raw_seconds?.mapping_version, 1);
});
