import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { IntegrationError } from './contracts.js';
import { AMT_MAX_STEREO_BYTES } from './audio-ingest.js';
import { SubprocessGroupRegistry } from './subprocess-groups.js';
import {
  type AudioTranscriptionProvider, type ProviderAvailability, type TranscribedTrackData,
  type TranscriptionInput, type TranscriptionTier, type TranscriptionTracks,
} from './audio-transcriber.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const WORKER = [path.resolve(moduleDir, '../../scripts/amt_worker.py'), path.resolve(moduleDir, '../../../scripts/amt_worker.py')]
  .find((candidate) => existsSync(candidate)) ?? path.resolve(moduleDir, '../../scripts/amt_worker.py');
const MAX_STDOUT = 8 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;
const LIMITATIONS = ['Local community model; output requires human audition.', 'Offline environment variables are application-level controls, not an OS network sandbox.'];
const workerResponseSchema = z.object({
  protocol_version: z.literal(1),
  tracks: z.array(z.object({ name: z.string().min(1).max(128), stem_name: z.string().min(1).max(128).optional(), role: z.enum(['melody', 'lead', 'harmony', 'bass', 'drums', 'strings']),
    channel: z.number().int().min(0).max(15), program: z.number().int().min(0).max(127).optional(),
    confidence: z.number().finite().min(0).max(1), notes: z.array(z.object({ start: z.number().finite().nonnegative(),
      length: z.number().finite().positive(), pitch: z.number().int().min(0).max(127), velocity: z.number().int().min(1).max(127), confidence: z.number().finite().min(0).max(1).optional() }).strict()).max(20_000) }).strict()).max(16),
  device: z.enum(['cpu', 'cuda']),
  stem_rms_db: z.record(z.number().finite().min(-120).max(12)).optional(),
}).strict();
const probeResponseSchema = z.object({ available: z.boolean(), device: z.enum(['cpu', 'cuda']).optional(), reason: z.string().max(80).optional() }).strict();

function safeReason(error: unknown): string {
  if (error instanceof IntegrationError) return error.code;
  return 'provider_probe_failed';
}

function envConfig(provider: string) {
  const python = process.env.HME_AMT_PYTHON;
  const configuredModelDir = process.env.HME_AMT_MODEL_DIR;
  if (!python || !path.isAbsolute(python) || !configuredModelDir || !path.isAbsolute(configuredModelDir)) {
    throw new IntegrationError('precondition', 'amt_provider_not_configured', false, 'set_HME_AMT_PYTHON_and_HME_AMT_MODEL_DIR');
  }
  const modelDir = path.resolve(configuredModelDir);
  let pythonStat;
  let rootStat;
  try { pythonStat = statSync(python); rootStat = lstatSync(modelDir); }
  catch { throw new IntegrationError('precondition', 'amt_provider_configuration_invalid', false, 'configure_local_python_and_model_directory'); }
  if (!pythonStat.isFile() || (pythonStat.mode & 0o111) === 0 || !rootStat.isDirectory() || rootStat.isSymbolicLink() ||
      (rootStat.mode & 0o222) !== 0) {
    throw new IntegrationError('precondition', 'amt_provider_configuration_invalid', false, 'configure_local_python_and_model_directory');
  }
  const realRoot = realpathSync(modelDir);
  const readonlyWeightIdentity = (relative: string) => {
    let parent = realRoot;
    try {
      for (const part of relative.split('/').slice(0, -1)) {
        parent = path.join(parent, part);
        const parentStat = lstatSync(parent);
        if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || (parentStat.mode & 0o222) !== 0 ||
            !realpathSync(parent).startsWith(realRoot + path.sep)) return undefined;
      }
      const target = path.join(parent, path.basename(relative));
      const stat = lstatSync(target, { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || (stat.mode & 0o222n) !== 0n ||
          !realpathSync(target).startsWith(realRoot + path.sep)) return undefined;
      return [stat.dev.toString(), stat.ino.toString(), stat.size.toString()];
    } catch { return undefined; }
  };
  const basicPitch = 'basic_pitch/nmp.onnx';
  const basicPitchIdentity = readonlyWeightIdentity(basicPitch);
  const weightStats: Record<string, string[]> = {};
  if (!basicPitchIdentity) {
    throw new IntegrationError('precondition', 'amt_model_weights_missing', false, 'mount_the_required_local_model_weights');
  }
  weightStats[basicPitch] = basicPitchIdentity;
  if (provider === 'demucs_basic_pitch') {
    const checkpoints = ['hub/checkpoints/5c90dfd2-34c22ccb.th', 'hub/checkpoints/955717e8-8726e21a.th', 'htdemucs/demucs.th'];
    for (const relative of checkpoints) {
      try { lstatSync(path.join(realRoot, relative)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new IntegrationError('precondition', 'amt_model_weight_identity_mismatch');
      }
      const identity = readonlyWeightIdentity(relative);
      if (!identity) throw new IntegrationError('precondition', 'amt_model_weight_identity_mismatch');
      weightStats[relative] = identity;
      break;
    }
    if (Object.keys(weightStats).length === 1) {
      throw new IntegrationError('precondition', 'amt_model_weights_missing', false, 'mount_the_required_local_model_weights');
    }
  }
  const timeoutRaw = process.env.HME_AMT_TIMEOUT_MS;
  const timeout = timeoutRaw === undefined ? 180_000 : Number(timeoutRaw);
  if (provider === 'demucs_basic_pitch' && (!Number.isInteger(timeout) || timeout < 10_000 || timeout > 300_000)) {
    throw new IntegrationError('precondition', 'amt_timeout_configuration_invalid');
  }
  return { python, modelDir: realRoot, weightStats, timeout: provider === 'demucs_basic_pitch' ? timeout : 45_000 };
}

export function wavPcm16(input: Pick<TranscriptionInput, 'mono' | 'sampleRate' | 'stereo'>): Buffer {
  const stereo = input.stereo;
  if (stereo && stereo.left.length !== stereo.right.length) {
    throw new IntegrationError('invalid_input', 'invalid_amt_stereo_pcm');
  }
  const frames = stereo ? stereo.left.length : input.mono.length;
  const channels = stereo ? 2 : 1;
  const sampleRate = stereo ? stereo.sampleRate : input.sampleRate;
  const dataBytes = frames * channels * 2;
  if (stereo && dataBytes * 2 > AMT_MAX_STEREO_BYTES) throw new IntegrationError('execution_failed', 'amt_stereo_resource_limit_exceeded');
  const out = Buffer.alloc(44 + dataBytes);
  out.write('RIFF', 0); out.writeUInt32LE(36 + dataBytes, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24); out.writeUInt32LE(sampleRate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames; i++) {
    const left = stereo ? stereo.left[i]! : input.mono[i]!;
    out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, left)) * 32767), 44 + i * channels * 2);
    if (stereo) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, stereo.right[i]!)) * 32767), 46 + i * channels * 2);
  }
  return out;
}

async function workerCall(registry: SubprocessGroupRegistry, config: ReturnType<typeof envConfig>, args: string[], signal: AbortSignal, input?: TranscriptionInput): Promise<any> {
  return registry.run(async (shutdown) => {
    const combined = AbortSignal.any([shutdown, signal]);
    const directory = await mkdtemp(path.join(os.tmpdir(), 'hme-amt-'));
    const wavPath = path.join(directory, 'input.wav');
    let safeToRemove = true;
    try {
      if (input) await writeFile(wavPath, wavPcm16(input), { flag: 'wx', mode: 0o600, signal: combined });
      if (combined.aborted) throw new IntegrationError('execution_failed', 'audio_transcription_cancelled');
      const cache = path.join(directory, 'cache');
      const env = { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
        HME_AMT_MODEL_DIR: config.modelDir, HME_AMT_WEIGHT_STAT: JSON.stringify(config.weightStats),
        HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
        TORCH_HOME: config.modelDir, XDG_CACHE_HOME: cache, TMPDIR: directory, PIP_DISABLE_PIP_VERSION_CHECK: '1' };
      const child = spawn(config.python, ['-B', WORKER, ...args, ...(input ? ['--input', wavPath, '--bpm', String(input.bpm)] : [])], {
        cwd: directory, env, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      safeToRemove = false;
      const group = registry.register(child);
      let output = Buffer.alloc(0), stderrBytes = 0, failure: IntegrationError | undefined;
      let rejectTermination!: (error: unknown) => void;
      const terminationFailure = new Promise<never>((_resolve, reject) => { rejectTermination = reject; });
      const stop = (code: string) => {
        if (failure) return;
        failure = new IntegrationError('execution_failed', code);
        void registry.terminate(group).catch(rejectTermination);
      };
      const abort = () => stop('audio_transcription_cancelled');
      const timer = setTimeout(() => stop('transcription_provider_timeout'), config.timeout);
      combined.addEventListener('abort', abort, { once: true });
      if (combined.aborted) abort();
      child.stdout.on('data', (chunk: Buffer) => {
        if (failure) return;
        if (output.length + chunk.length > MAX_STDOUT) stop('amt_worker_stdout_limit_exceeded');
        else output = Buffer.concat([output, chunk]);
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_STDERR) stop('amt_worker_stderr_limit_exceeded');
      });
      child.on('error', (error: NodeJS.ErrnoException) => stop(error.code === 'ENOENT' ? 'amt_python_unavailable' : 'amt_worker_failed'));
      try {
        const code = await Promise.race([group.closed, terminationFailure]);
        if (failure) throw failure;
        let parsed: unknown;
        try { parsed = JSON.parse(output.toString('utf8')); }
        catch { throw new IntegrationError('execution_failed', code === 0 ? 'amt_worker_invalid_json' : 'amt_worker_failed'); }
        if (code !== 0) {
          const error = z.object({ error: z.enum(['amt_model_weight_identity_mismatch', 'amt_model_weight_hash_mismatch',
            'amt_audio_resource_limit_exceeded', 'transcription_note_limit_exceeded']) }).safeParse(parsed);
          throw new IntegrationError('execution_failed', error.success ? error.data.error : 'amt_worker_failed');
        }
        return parsed;
      } finally {
        clearTimeout(timer);
        combined.removeEventListener('abort', abort);
        await registry.release(group);
        safeToRemove = true;
      }
    } finally {
      if (safeToRemove) await rm(directory, { recursive: true, force: true });
    }
  });
}

function asAvailability(id: string, version: string, priority: number, tier: TranscriptionTier, result: any): ProviderAvailability {
  return { id, version, priority, tier, available: result?.available === true, isolation_level: 'venv_offline_env',
    supported_roles: id === 'basic_pitch_onnx' ? ['melody', 'lead'] : ['melody', 'lead', 'harmony', 'bass', 'drums', 'strings'],
    limitations: LIMITATIONS, ...(result?.device ? { device: result.device } : {}),
    ...(!result?.available ? { reason: typeof result?.reason === 'string' ? result.reason.slice(0, 80) : 'provider_unavailable', install_hint: 'configure_local_python_and_model_weights' } : {}) };
}

class AmtProvider implements AudioTranscriptionProvider {
  abstractId!: string;
  abstractPriority!: number;
  abstractTier!: TranscriptionTier;
  abstractTimeout!: number;
  readonly version = '1';
  readonly isolationLevel = 'venv_offline_env' as const;
  readonly maxConcurrency?: number;
  readonly supportedRoles: readonly TranscribedTrackData['role'][];
  readonly defaultLimitations = LIMITATIONS;
  constructor(protected readonly registry: SubprocessGroupRegistry, readonly id: string, readonly priority: number,
    readonly tier: TranscriptionTier, readonly timeoutMs: number, roles: readonly TranscribedTrackData['role'][], maxConcurrency?: number) {
    this.supportedRoles = roles; this.maxConcurrency = maxConcurrency;
  }
  async probe(signal: AbortSignal): Promise<ProviderAvailability> {
    try {
      const config = envConfig(this.id);
      const result = await workerCall(this.registry, config, ['--probe', this.id], signal);
      const parsed = probeResponseSchema.safeParse(result);
      if (!parsed.success) throw new IntegrationError('execution_failed', 'amt_worker_invalid_probe');
      return asAvailability(this.id, this.version, this.priority, this.tier, parsed.data);
    } catch (error) {
      if (signal.aborted) throw error;
      return { id: this.id, version: this.version, priority: this.priority, tier: this.tier, available: false,
        isolation_level: this.isolationLevel, supported_roles: [...this.supportedRoles], limitations: [...this.defaultLimitations],
        reason: safeReason(error), install_hint: 'configure_local_python_and_model_weights' };
    }
  }
  async weightVersions(signal?: AbortSignal): Promise<Record<string, string>> {
    const config = envConfig(this.id);
    const versions: Record<string, string> = {};
    for (const relative of Object.keys(config.weightStats)) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path.join(config.modelDir, relative), { signal })) hash.update(chunk);
      versions[relative] = hash.digest('hex');
    }
    return versions;
  }
  async transcribe(input: TranscriptionInput): Promise<TranscriptionTracks> {
    const config = envConfig(this.id);
    const mode = this.id;
    const result = await workerCall(this.registry, config,
      ['--mode', mode, '--meter', `${input.meter.numerator}/${input.meter.denominator}`], input.signal, input);
    const parsed = workerResponseSchema.safeParse(result);
    if (!parsed.success) throw new IntegrationError('execution_failed', 'invalid_transcription_provider_output');
    const tracks: TranscriptionTracks = parsed.data.tracks;
    if (parsed.data.stem_rms_db) tracks.stem_rms_db = parsed.data.stem_rms_db;
    return tracks;
  }
}

export class BasicPitchOnnxProvider extends AmtProvider {
  constructor(registry = new SubprocessGroupRegistry()) { super(registry, 'basic_pitch_onnx', 200, 'ai_polyphonic_solo', 45_000, ['melody', 'lead']); }
}
export class DemucsBasicPitchProvider extends AmtProvider {
  constructor(registry = new SubprocessGroupRegistry()) {
    const configured = Number(process.env.HME_AMT_TIMEOUT_MS ?? 180_000);
    const timeout = Number.isInteger(configured) && configured >= 10_000 && configured <= 300_000 ? configured : 180_000;
    super(registry, 'demucs_basic_pitch', 300, 'ai_stem_multitrack', timeout, ['melody', 'lead', 'harmony', 'bass', 'drums', 'strings'], 1);
  }
}

export function createAmtProviders(registry: SubprocessGroupRegistry): AudioTranscriptionProvider[] {
  return [new BasicPitchOnnxProvider(registry), new DemucsBasicPitchProvider(registry)];
}
