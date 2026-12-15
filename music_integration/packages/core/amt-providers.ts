import { analyzeStemSignal } from './analysis.js';
import { stemNameSchema, stemSignalSchema } from './reference-facts.js';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';
import { AMT_BASIC_TIMEOUT_MS, AMT_MAX_TIMEOUT_MS, AMT_TIMEOUT_MS, readWorkerSeconds, workerResponseSchema } from './amt-protocol.js';
import { IntegrationError } from './contracts.js';
import { audioStaging } from './audio-staging.js';
import { AMT_MAX_STEREO_BYTES } from './audio-ingest.js';
import { amtCacheDirectory, openCachedStem } from './amt-cache.js';
import { SubprocessGroupRegistry } from './subprocess-groups.js';
import {
  type AudioTranscriptionProvider, type ProviderAvailability, type TranscribedTrackData,
  type TranscriptionInput, type TranscriptionTier, type TranscriptionTracks,
} from './audio-transcriber.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const WORKER = [path.resolve(moduleDir, 'amt_worker.py'), path.resolve(moduleDir, '../../scripts/amt_worker.py'), path.resolve(moduleDir, '../../../scripts/amt_worker.py')]
  .find((candidate) => existsSync(candidate)) ?? path.resolve(moduleDir, '../../scripts/amt_worker.py');
const MAX_STDOUT = 8 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;
const LIMITATIONS = ['Local community model; output requires human audition.', 'Offline environment variables are application-level controls, not an OS network sandbox.'];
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
  let modelDir = path.resolve(configuredModelDir);
  let pythonStat;
  let rootStat;
  try {
    // Only accept the installer-managed pointer, never arbitrary model symlinks.
    if (path.basename(modelDir) === 'current' && lstatSync(modelDir).isSymbolicLink()) {
      const target = realpathSync(modelDir);
      if (path.dirname(target) !== realpathSync(path.dirname(modelDir)) ||
          !/^models-v1-[a-f0-9]{64}$/.test(path.basename(target))) throw new Error();
      modelDir = target;
    }
    pythonStat = statSync(python);
    rootStat = lstatSync(modelDir);
  } catch {
    throw new IntegrationError('precondition', 'amt_provider_configuration_invalid', false, 'configure_local_python_and_model_directory');
  }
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
  for (const relative of ['beat_this/final0.ckpt', 'adtof_pytorch/drums.pt', 'bytedance_piano/key_release.pt']) {
    const identity = readonlyWeightIdentity(relative);
    if (identity) weightStats[relative] = identity;
  }
  const timeoutRaw = process.env.HME_AMT_TIMEOUT_MS;
  const timeout = timeoutRaw === undefined ? AMT_TIMEOUT_MS : Number(timeoutRaw);
  if (provider === 'demucs_basic_pitch' && (!Number.isInteger(timeout) || timeout < 10_000 || timeout > AMT_MAX_TIMEOUT_MS)) {
    throw new IntegrationError('precondition', 'amt_timeout_configuration_invalid');
  }
  return { python, modelDir: realRoot, weightStats, timeout: provider === 'demucs_basic_pitch' ? timeout : AMT_BASIC_TIMEOUT_MS };
}

function* wavPcm16Chunks(input: Pick<TranscriptionInput, 'mono' | 'sampleRate' | 'stereo'>): Generator<Buffer> {
  const stereo = input.stereo;
  if (stereo && stereo.left.length !== stereo.right.length) {
    throw new IntegrationError('invalid_input', 'invalid_amt_stereo_pcm');
  }
  const frames = stereo ? stereo.left.length : input.mono.length;
  const channels = stereo ? 2 : 1;
  const sampleRate = stereo ? stereo.sampleRate : input.sampleRate;
  const dataBytes = frames * channels * 2;
  if (dataBytes * 2 > AMT_MAX_STEREO_BYTES) throw new IntegrationError('execution_failed', 'amt_stereo_resource_limit_exceeded');
  const out = Buffer.alloc(44);
  out.write('RIFF', 0); out.writeUInt32LE(36 + dataBytes, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24); out.writeUInt32LE(sampleRate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32); out.writeUInt16LE(16, 34); out.write('data', 36); out.writeUInt32LE(dataBytes, 40);
  yield out;
  for (let offset = 0; offset < frames; offset += 16384) {
    const length = Math.min(16384, frames - offset);
    const block = Buffer.allocUnsafe(length * channels * 2);
    for (let i = 0; i < length; i++) {
      const left = stereo ? stereo.left[offset + i]! : input.mono[offset + i]!;
      block.writeInt16LE(Math.round(Math.max(-1, Math.min(1, left)) * 32767), i * channels * 2);
      if (stereo) block.writeInt16LE(Math.round(Math.max(-1, Math.min(1, stereo.right[offset + i]!)) * 32767), 2 + i * channels * 2);
    }
    yield block;
  }
}

export function wavPcm16(input: Pick<TranscriptionInput, 'mono' | 'sampleRate' | 'stereo'>): Buffer {
  return Buffer.concat([...wavPcm16Chunks(input)]);
}

export function measureMixSignal(input: Pick<TranscriptionInput, 'mono' | 'sampleRate' | 'stereo'>, duration: number) {
  return measureSignal(wavPcm16(input), duration);
}

function measureSignal(buffer: Buffer, duration: number) {
  const { integrated_lufs, active_lufs, spectral_centroid_hz, stereo_width, spectrum_bands } = analyzeStemSignal(
    buffer, { planned_tacet: false, note_count: 0, windows_seconds: [[0, duration]] });
  return stemSignalSchema.parse({ integrated_lufs, active_lufs, spectral_centroid_hz, stereo_width, spectrum_bands });
}

async function measureCachedStems(key: string, duration: number, signal: AbortSignal) {
  // The worker still owns the cache lease until we close its input pipe.
  const directory = amtCacheDirectory(key);
  const signals: NonNullable<TranscriptionTracks['stem_signals']> = {};
  for (const name of stemNameSchema.options) {
    signal.throwIfAborted();
    const file = path.join(directory, name + '.wav');
    const handle = await openCachedStem(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > AMT_MAX_STEREO_BYTES + 4096)
        throw new IntegrationError('precondition', 'amt_cache_invalid');
      signals[name] = measureSignal(await handle.readFile({ signal }), duration);
    } finally {
      await handle.close();
    }
  }
  return signals;
}

async function workerCall(registry: SubprocessGroupRegistry, config: ReturnType<typeof envConfig>, args: string[], signal: AbortSignal, input?: TranscriptionInput): Promise<any> {
  const holdStems = input?.measureStems && args.includes('demucs_basic_pitch');
  return registry.run(async (shutdown) => {
    const combined = AbortSignal.any([shutdown, signal]);
    const staging = input ? await audioStaging('worker', combined) : undefined;
    const directory = staging?.directory ?? await mkdtemp(path.join(os.tmpdir(), 'hme-amt-probe-'));
    const wavPath = path.join(directory, 'input.wav');
    let safeToRemove = true;
    try {
      if (input) {
        const file = await open(wavPath, 'wx', 0o600);
        try { await file.writeFile(wavPcm16Chunks(input), { signal: combined }); }
        finally { await file.close(); }
      }
      if (combined.aborted) throw new IntegrationError('execution_failed', 'audio_transcription_cancelled');
      const cache = path.join(directory, 'cache');
      const env = { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C',
        HME_AMT_MODEL_DIR: config.modelDir, HME_AMT_WEIGHT_STAT: JSON.stringify(config.weightStats),
        ...(process.platform === 'win32' ? {
          SystemRoot: process.env.SystemRoot, LOCALAPPDATA: process.env.LOCALAPPDATA, USERPROFILE: process.env.USERPROFILE,
        } : {}),
        ...(process.env.HME_AMT_CACHE_DIR ? { HME_AMT_CACHE_DIR: process.env.HME_AMT_CACHE_DIR } : {}),
        ...(process.env.HME_AMT_DEVICE ? { HME_AMT_DEVICE: process.env.HME_AMT_DEVICE } : {}),
        HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
        TORCH_HOME: config.modelDir, XDG_CACHE_HOME: cache, TMPDIR: directory, PIP_DISABLE_PIP_VERSION_CHECK: '1' };
      const child = spawn(config.python, ['-B', WORKER, ...args, ...(holdStems ? ['--hold-stems'] : []), ...(input ? ['--input', wavPath, '--bpm', String(input.bpm)] : [])], {
        cwd: directory, env, shell: false, detached: true, stdio: [holdStems ? 'pipe' : 'ignore', 'pipe', 'pipe', ...(staging?.leaseFd === undefined ? [] : [staging.leaseFd])],
      });
      safeToRemove = false;
      const group = registry.register(child);
      const output: Buffer[] = [];
      let measurement: Promise<NonNullable<TranscriptionTracks['stem_signals']> | undefined> | undefined;
      child.stdin?.on('error', () => {});
      let stdoutBytes = 0, stderrBytes = 0, failure: IntegrationError | undefined;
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
      child.stdout!.on('data', (chunk: Buffer) => {
        if (failure) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT) stop('amt_worker_stdout_limit_exceeded');
        else {
          output.push(chunk);
          if (holdStems && !measurement && chunk.includes(10)) {
            measurement = (async () => {
              try {
                const parsed = workerResponseSchema.parse(JSON.parse(Buffer.concat(output, stdoutBytes).toString('utf8')));
                if (parsed.protocol_version !== 2 || !parsed.stem_cache_key) return;
                const range = input.reading.analyzed_range_seconds;
                return await measureCachedStems(parsed.stem_cache_key, range.end - range.start, combined);
              } catch {
                stop('reference_stem_measurement_failed');
              } finally {
                child.stdin?.end();
              }
            })();
          }
        }
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_STDERR) stop('amt_worker_stderr_limit_exceeded');
      });
      child.on('error', (error: NodeJS.ErrnoException) => stop(error.code === 'ENOENT' ? 'amt_python_unavailable' : 'amt_worker_failed'));
      try {
        const code = await Promise.race([group.closed, terminationFailure]);
        if (failure) throw failure;
        let parsed: unknown;
        try { parsed = JSON.parse(Buffer.concat(output, stdoutBytes).toString('utf8')); }
        catch { throw new IntegrationError('execution_failed', code === 0 ? 'amt_worker_invalid_json' : 'amt_worker_failed'); }
        if (code !== 0) {
          const error = z.object({ error: z.enum(['amt_model_weight_identity_mismatch', 'amt_model_weight_hash_mismatch',
            'amt_audio_resource_limit_exceeded', 'transcription_note_limit_exceeded', 'amt_stem_cache_quota_exceeded']) }).safeParse(parsed);
          throw new IntegrationError('execution_failed', error.success ? error.data.error : 'amt_worker_failed');
        }
        return { payload: parsed, stemSignals: await measurement };
      } finally {
        clearTimeout(timer);
        combined.removeEventListener('abort', abort);
        await measurement;
        await registry.release(group);
        safeToRemove = true;
      }
    } finally {
      if (staging) await staging.release(safeToRemove);
      else if (safeToRemove) await rm(directory, { recursive: true, force: true });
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
  readonly version = '2';
  get sourceModes() {
    return this.id === 'demucs_basic_pitch' ? ['full_mix'] as const : ['solo_piano', 'solo_monophonic'] as const;
  }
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
      const { payload: result } = await workerCall(this.registry, config, ['--probe', this.id], signal);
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
  async transcribe(input: TranscriptionInput): Promise<TranscriptionTracks> {
    const config = envConfig(this.id);
    const mode = this.id;
    const { payload: result, stemSignals } = await workerCall(this.registry, config,
      ['--mode', mode, '--protocol', '2', '--meter', `${input.meter.numerator}/${input.meter.denominator}`,
        ...(input.source_mode ? ['--source-mode', input.source_mode] : [])], input.signal, input);
    const parsed = workerResponseSchema.safeParse(result);
    if (!parsed.success) throw new IntegrationError('execution_failed', 'invalid_transcription_provider_output');
    const raw = readWorkerSeconds(parsed.data, input.bpm);
    const duration = input.reading.analyzed_range_seconds.end - input.reading.analyzed_range_seconds.start;
    if (raw.tracks.some(track => track.notes.some(note => note.start_sec + note.duration_sec > duration + 1e-5) ||
        [...(track.pitch_bend ?? []), ...(track.cc ?? [])].some(event => event.time_sec > duration + 1e-5)) ||
        [...raw.beats_sec, ...raw.downbeats_sec].some(event => event.time_sec > duration + 1e-5)) {
      throw new IntegrationError('execution_failed', 'invalid_transcription_provider_output');
    }
    const tracks: TranscriptionTracks = raw.tracks.map(({ notes, pitch_bend, cc, ...track }) => ({
      ...track, notes: notes.map(({ start_sec, duration_sec, ...note }) => ({
        ...note, start: start_sec * input.bpm / 60, length: duration_sec * input.bpm / 60,
      })),
    }));
    tracks.raw_seconds = raw;
    tracks.amt_device = parsed.data.device;
    if (parsed.data.protocol_version === 2) {
      tracks.loaded_weights = parsed.data.loaded_weights;
      const key = parsed.data.stem_cache_key;
      if (stemSignals && key && mode === 'demucs_basic_pitch') {
        tracks.stem_cache_key = key;
        tracks.stem_signals = stemSignals;
      }
    }
    if (parsed.data.stem_rms_db) tracks.stem_rms_db = parsed.data.stem_rms_db;
    return tracks;
  }
}

export class BasicPitchOnnxProvider extends AmtProvider {
  constructor(registry = new SubprocessGroupRegistry()) { super(registry, 'basic_pitch_onnx', 200, 'ai_polyphonic_solo', AMT_BASIC_TIMEOUT_MS, ['melody', 'lead']); }
}
export class DemucsBasicPitchProvider extends AmtProvider {
  constructor(registry = new SubprocessGroupRegistry()) {
    const configured = Number(process.env.HME_AMT_TIMEOUT_MS ?? AMT_TIMEOUT_MS);
    const timeout = Number.isInteger(configured) && configured >= 10_000 && configured <= AMT_MAX_TIMEOUT_MS ? configured : AMT_TIMEOUT_MS;
    super(registry, 'demucs_basic_pitch', 300, 'ai_stem_multitrack', timeout, ['melody', 'lead', 'harmony', 'bass', 'drums', 'strings'], 1);
  }
}

export function createAmtProviders(registry: SubprocessGroupRegistry): AudioTranscriptionProvider[] {
  return [new BasicPitchOnnxProvider(registry), new DemucsBasicPitchProvider(registry)];
}
