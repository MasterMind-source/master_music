import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { IntegrationError } from './contracts.js';
import { audioStaging } from './audio-staging.js';
import type { AuthorizedAudioSnapshot } from './sandbox.js';
import { SubprocessGroupRegistry as AudioDecodeProcessRegistry } from './subprocess-groups.js';
export { SubprocessGroupRegistry, SubprocessGroupRegistry as AudioDecodeProcessRegistry } from './subprocess-groups.js';

export const AUDIO_SAMPLE_RATE = 22050;
const MAX_SECONDS = 300;
export const AMT_SAMPLE_RATE = 44100;
export const AMT_MAX_STEREO_SECONDS = MAX_SECONDS;
export const AMT_MAX_STEREO_BYTES = AMT_MAX_STEREO_SECONDS * AMT_SAMPLE_RATE * 2 * 4;
const OUTPUT_LIMIT = Math.ceil((MAX_SECONDS + 1) * AUDIO_SAMPLE_RATE * 2 * 4);
const STDERR_LIMIT = 64 * 1024;
const DEMUXERS = {
  mp3: { name: 'mp3', codecs: 'mp3,mp3float' },
  flac: { name: 'flac', codecs: 'flac' },
  m4a: { name: 'mov,mp4,m4a,3gp,3g2,mj2', codecs: 'aac,aac_fixed,alac', audioCodecs: 'aac,alac' },
  ogg: { name: 'ogg', codecs: 'vorbis,opus,flac' },
};
type CompressedFormat = keyof typeof DEMUXERS;
export type AudioFormat = 'wav' | CompressedFormat;

export interface AudioRangeOptions {
  startSeconds?: number;
  endSeconds?: number;
  signal?: AbortSignal;
}
interface AudioRange { start: number; end: number }
interface PhysicalFacts {
  peak_dbfs: number;
  rms_dbfs: number;
  approx_lufs_estimate: number;
  crest_factor_db: number;
  dynamic_range_db: number;
  stereo_width: number;
  stereo_balance_db: number;
  non_silent: boolean;
  has_clipping: boolean;
}
export interface IngestedAudio {
  format: AudioFormat;
  sha256: string;
  source_ref: string;
  source_duration_seconds: number | null;
  range: AudioRange;
  truncated: boolean;
  truncation_reason?: 'analysis_duration_limit' | 'source_ended';
  sample_rate: number;
  channels: number;
  left: Float32Array;
  right: Float32Array;
  mono: Float32Array;
  facts: PhysicalFacts;
}

const invalid = (code: string) => new IntegrationError('invalid_input', code);
const decodeError = (code: string) => new IntegrationError('execution_failed', code);
const unavailable = () => new IntegrationError('precondition', 'audio_decoder_unavailable', false, 'install_ffmpeg_or_provide_wav');

function detectFormat({ bytes, extension }: AuthorizedAudioSnapshot): AudioFormat {
  const tag = bytes.toString('latin1', 0, 4);
  if (extension === '.wav' && tag === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE') return 'wav';
  if (extension === '.flac' && tag === 'fLaC') return 'flac';
  if (extension === '.ogg' && tag === 'OggS') return 'ogg';
  if (extension === '.m4a' && bytes.length >= 12 && bytes.toString('latin1', 4, 8) === 'ftyp') return 'm4a';
  if (extension === '.mp3' && (tag.startsWith('ID3') ||
      (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0))) return 'mp3';
  throw invalid('unsupported_audio_format');
}


function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw decodeError('audio_read_cancelled');
}
function inputArgs(format: CompressedFormat): string[] {
  const { name } = DEMUXERS[format];
  return ['-protocol_whitelist', 'file', '-f', name,
    ...(format === 'm4a' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    '-probesize', '5000000', '-analyzeduration', '5000000'];
}

export async function collectDecoder(
  executable: 'ffmpeg' | 'ffprobe', args: string[], registry: AudioDecodeProcessRegistry,
  signal: AbortSignal, deadline: number, outputLimit: number, cwd: string, capture: 'stdout' | 'stderr' = 'stdout', onChunk?: (chunk: Buffer) => void, leaseFd?: number,
): Promise<Buffer> {
  if (signal.aborted) throw decodeError('audio_decode_cancelled');
  if (deadline <= performance.now()) throw decodeError('audio_decode_timeout');
  const dir=process.env.HME_DECODER_DIR;
  if(dir && !path.isAbsolute(dir))throw unavailable();
  const binary=dir?path.join(dir,executable+(process.platform==='win32'?'.exe':'')):executable;
  const child = spawn(binary, args, {
    shell: false, detached: true, cwd,
    env: { ...(process.env.SystemRoot?{SystemRoot:process.env.SystemRoot}:{}), PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe', ...(leaseFd === undefined ? [] : [leaseFd])],
  });
  const group = registry.register(child);
  let failure: IntegrationError | undefined;
  const fail = (error: IntegrationError) => {
    if (failure) return;
    failure = error;
    void registry.terminate(group).catch(() => {});
  };
  const abort = () => fail(decodeError('audio_decode_cancelled'));
  const timer = setTimeout(() => fail(decodeError('audio_decode_timeout')), Math.max(1, deadline - performance.now()));
  signal.addEventListener('abort', abort, { once: true });
  const output: Buffer[] = [];
  let bytes = 0;
  let stderr = 0;
  const collect = (chunk: Buffer) => {
    if (failure) return;
    bytes += chunk.length;
    if (bytes > outputLimit) fail(decodeError(capture === 'stderr' ? 'audio_decode_stderr_limit_exceeded' :
      executable === 'ffmpeg' ? 'audio_duration_limit_exceeded' : 'audio_decode_failed'));
    else if (onChunk) {
      try { onChunk(chunk); }
      catch (error) { fail(error instanceof IntegrationError ? error : decodeError('audio_decode_failed')); }
    } else output.push(chunk);
  };
  child.stdout!.on('data', (chunk: Buffer) => {
    if (capture === 'stdout') collect(chunk);
  });
  child.stderr!.on('data', (chunk: Buffer) => {
    stderr += chunk.length;
    if (stderr > STDERR_LIMIT) fail(decodeError('audio_decode_stderr_limit_exceeded'));
    if (capture === 'stderr') collect(chunk);
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    fail(error.code === 'ENOENT' ? unavailable() : decodeError('audio_decode_failed'));
  });
  try {
    const code = await group.closed;
    if (failure) throw failure;
    if (code !== 0) throw invalid('audio_decode_failed');
    return onChunk ? Buffer.alloc(0) : Buffer.concat(output, bytes);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await registry.release(group);
  }
}

function requestedRange(options: AudioRangeOptions, duration: number | null): AudioRange {
  const start = options.startSeconds ?? 0;
  const requestedEnd = options.endSeconds ?? (start + MAX_SECONDS);
  if (!Number.isFinite(start) || start < 0 || (options.endSeconds !== undefined && !Number.isFinite(requestedEnd)) || requestedEnd <= start) {
    throw invalid('audio_analysis_range_invalid');
  }
  const end = Math.min(duration ?? Infinity, requestedEnd, start + MAX_SECONDS);
  if (end <= start) throw invalid('audio_analysis_range_invalid');
  return { start, end };
}

export function decodeCompressedAudio(
  bytes: Buffer, format: CompressedFormat, registry: AudioDecodeProcessRegistry,
  options: AudioRangeOptions & { timeoutMs?: number; outputSampleRate?: number; onPcm?: (chunk: Buffer) => void } = {},
): Promise<{ pcm: Buffer; duration: number | null; rate: number; channels: number }> {
  const range = requestedRange(options, null);
  const outputRate = options.outputSampleRate ?? AUDIO_SAMPLE_RATE;
  if (outputRate !== AUDIO_SAMPLE_RATE && outputRate !== AMT_SAMPLE_RATE) throw invalid('audio_decode_failed');
  return registry.run(async (shutdown) => {
    const signal = options.signal ? AbortSignal.any([shutdown, options.signal]) : shutdown;
    if (signal.aborted) throw decodeError('audio_decode_cancelled');
    const deadline = performance.now() + (options.timeoutMs ?? 30_000);
    if (bytes.length > 100 * 1024 * 1024) throw invalid('audio_read_size_limit_exceeded');
    const staging = await audioStaging('decode', signal);
    const { directory, leaseFd } = staging;
    const input = path.join(directory, `snapshot.${format}`);
    let safeToRemove = true;
    try {
      await writeFile(input, bytes, { flag: 'wx', mode: 0o600, signal });
      const inputOptions = inputArgs(format);
      // ffprobe opens stream headers even for unselected attached pictures. Apply the
      // audio codec allowlist to its selected result, not to unrelated stream headers.
      const probe = await collectDecoder('ffprobe', [
        '-hide_banner', '-loglevel', 'error', '-max_alloc', '67108864', ...inputOptions,
        '-threads', '1', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,sample_rate,channels,duration:format=duration',
        '-of', 'json', input,
      ], registry, signal, deadline, STDERR_LIMIT, directory, 'stdout', undefined, leaseFd);
      let rate: number;
      let channels: number;
      let duration: number;
      try {
        const metadata = JSON.parse(probe.toString()) as {
          streams?: Array<{ codec_name?: string; sample_rate?: string; channels?: number; duration?: string }>;
          format?: { duration?: string };
        };
        const stream = metadata.streams?.[0];
        const allowed = format === 'm4a' ? DEMUXERS.m4a.audioCodecs : DEMUXERS[format].codecs;
        if (metadata.streams?.length !== 1 || !stream?.codec_name || !allowed.split(',').includes(stream.codec_name)) {
          throw invalid('audio_decode_failed');
        }
        rate = Number(stream.sample_rate);
        channels = Number(stream.channels);
        if (!Number.isInteger(rate) || rate < 8000 || rate > 192000 ||
            !Number.isInteger(channels) || channels < 1 || channels > 8) throw invalid('audio_decode_failed');
        duration = Number(stream.duration ?? metadata.format?.duration);
      } catch { throw invalid('audio_decode_failed'); }
      let pcmBytes = 0;
      const consume = options.onPcm;
      const pcm = await collectDecoder('ffmpeg', [
        '-nostdin', '-hide_banner', '-loglevel', 'error', '-max_alloc', '67108864', '-filter_threads', '1', ...inputOptions,
        // Keep video decoders outside the allowlist, including during input probing.
        '-codec_whitelist', DEMUXERS[format].codecs, '-vn', '-sn', '-dn',
        '-threads', '1', ...(range.start > 0 ? ['-ss', String(range.start)] : []), '-i', input,
        '-map', '0:a:0', '-vn', '-sn', '-dn', '-threads', '1', '-t', String(range.end - range.start),
        '-ar', String(outputRate), '-ac', '2', '-f', 'f32le', 'pipe:1',
      ], registry, signal, deadline, outputRate === AMT_SAMPLE_RATE ? AMT_MAX_STEREO_BYTES : OUTPUT_LIMIT, directory, 'stdout', consume ? chunk => {
        pcmBytes += chunk.length;
        consume(chunk);
      } : undefined, leaseFd);
      const size = consume ? pcmBytes : pcm.length;
      if (!size || size % 8 !== 0) throw invalid('audio_decode_failed');
      return { pcm, duration: Number.isFinite(duration) && duration > 0 ? duration : null, rate, channels };
    } catch (error) {
      if (error instanceof IntegrationError && error.code === 'subprocess_group_exit_unconfirmed') safeToRemove = false;
      throw error;
    } finally {
      await staging.release(safeToRemove);
    }
  });
}

export async function decodeAmtStereo(snapshot: AuthorizedAudioSnapshot, registry: AudioDecodeProcessRegistry, options: AudioRangeOptions = {}): Promise<{ left: Float32Array; right: Float32Array; sampleRate: 44100 }> {
  checkAbort(options.signal);
  const format = detectFormat(snapshot);
  const framesLimit = AMT_MAX_STEREO_BYTES / 8;
  const start = options.startSeconds ?? 0;
  const end = options.endSeconds ?? start + AMT_MAX_STEREO_SECONDS;
  if (end - start > AMT_MAX_STEREO_SECONDS + 1e-8) throw invalid('amt_stereo_resource_limit_exceeded');
  const range = requestedRange({ ...options, endSeconds: end }, null);
  if (format === 'wav') {
    const wav = parseStrictWav(snapshot.bytes);
    const actual = requestedRange(options, wav.frames / wav.rate);
    const start = Math.floor(actual.start * wav.rate + 1e-7);
    const end = Math.min(wav.frames, Math.ceil(actual.end * wav.rate - 1e-7));
    const frames = Math.min(framesLimit, Math.max(1, Math.floor((end - start) * AMT_SAMPLE_RATE / wav.rate)));
    const left = new Float32Array(frames), right = new Float32Array(frames);
    const step = wav.rate / AMT_SAMPLE_RATE;
    for (let i = 0; i < frames; i++) {
      if ((i & 0xffff) === 0) { await yieldLoop(); checkAbort(options.signal); }
      const source = Math.min(end - 1, start + i * step);
      const first = Math.floor(source);
      const next = Math.min(end - 1, first + 1);
      const fraction = source - first;
      let l = 0, r = 0;
      for (let channel = 0; channel < wav.channels; channel++) {
        const a = wav.sample(first, channel), b = wav.sample(next, channel);
        if (!Number.isFinite(a) || !Number.isFinite(b)) throw invalid('audio_wav_non_finite_sample');
        const sample = a + (b - a) * fraction;
        if (channel % 2 === 0) l += sample; else r += sample;
      }
      left[i] = l / Math.ceil(wav.channels / 2);
      right[i] = wav.channels === 1 ? left[i] : r / Math.floor(wav.channels / 2);
    }
    return { left, right, sampleRate: AMT_SAMPLE_RATE };
  }
  const maxFrames = Math.max(1, Math.floor((range.end - range.start) * AMT_SAMPLE_RATE + 1e-7));
  const pcm = stereoCollector(maxFrames);
  await decodeCompressedAudio(snapshot.bytes, format, registry, {
    ...options, startSeconds: range.start, endSeconds: range.end, outputSampleRate: AMT_SAMPLE_RATE, onPcm: pcm.consume,
  });
  return { ...pcm.finish(), sampleRate: AMT_SAMPLE_RATE };
}

function stereoCollector(maxFrames: number, onFrame?: (index: number, left: number, right: number) => void) {
  const left = new Float32Array(maxFrames), right = new Float32Array(maxFrames);
  let frames = 0;
  let tail = Buffer.alloc(0);
  return {
    consume(chunk: Buffer) {
      const data = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      const complete = data.length - data.length % 8;
      for (let offset = 0; offset < complete && frames < maxFrames; offset += 8) {
        const l = data.readFloatLE(offset), r = data.readFloatLE(offset + 4);
        if (!Number.isFinite(l) || !Number.isFinite(r)) throw invalid('audio_decode_failed');
        left[frames] = l;
        right[frames] = r;
        onFrame?.(frames, l, r);
        frames++;
      }
      tail = Buffer.from(data.subarray(complete));
    },
    finish: () => ({ left: left.subarray(0, frames), right: right.subarray(0, frames) }),
  };
}

interface WavSource {
  rate: number;
  channels: number;
  frames: number;
  floating: boolean;
  sample: (frame: number, channel: number) => number;
}
export function parseStrictWav(bytes: Buffer): WavSource {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') {
    throw invalid('unsupported_audio_format');
  }
  const limit = 8 + bytes.readUInt32LE(4);
  if (limit !== bytes.length) throw invalid('audio_wav_truncated');
  let fmt: Buffer | undefined;
  let data: Buffer | undefined;
  let offset = 12;
  while (offset < limit) {
    if (limit - offset < 8) throw invalid('audio_wav_truncated');
    const id = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size & 1);
    if (offset > limit) throw invalid('audio_wav_truncated');
    if (id === 'fmt ') {
      if (fmt) throw invalid('audio_wav_invalid_fmt');
      fmt = bytes.subarray(start, start + size);
    }
    if (id === 'data') {
      if (!fmt || data) throw invalid('audio_wav_invalid_fmt');
      data = bytes.subarray(start, start + size);
    }
  }
  if (!fmt || fmt.length < 16 || !data?.length) throw invalid('audio_wav_invalid_fmt');
  const code = fmt.readUInt16LE(0);
  let format = code;
  const channels = fmt.readUInt16LE(2);
  const rate = fmt.readUInt32LE(4);
  const byteRate = fmt.readUInt32LE(8);
  const align = fmt.readUInt16LE(12);
  const bits = fmt.readUInt16LE(14);
  if (code === 0xfffe) {
    if (fmt.length < 40 || fmt.readUInt16LE(16) < 22 || 18 + fmt.readUInt16LE(16) > fmt.length ||
        fmt.readUInt16LE(18) !== bits || fmt.subarray(26, 40).toString('hex') !== '000000001000800000aa00389b71') {
      throw invalid('audio_wav_invalid_fmt');
    }
    format = fmt.readUInt16LE(24);
  } else if (fmt.length !== 16 && (fmt.length < 18 || 18 + fmt.readUInt16LE(16) > fmt.length)) {
    throw invalid('audio_wav_invalid_fmt');
  }
  const floating = format === 3;
  const width = bits / 8;
  if (channels < 1 || channels > 8 || rate < 8000 || rate > 192000 ||
      !(format === 1 && [16, 24, 32].includes(bits) || floating && bits === 32) ||
      align !== channels * width || byteRate !== rate * align || data.length % align !== 0) {
    throw invalid('audio_wav_invalid_fmt');
  }
  const samples = data;
  const sample = floating
    ? (frame: number, channel: number) => samples.readFloatLE(frame * align + channel * width)
    : (frame: number, channel: number) => samples.readIntLE(frame * align + channel * width, width) / 2 ** (bits - 1);
  return { rate, channels, frames: data.length / align, floating, sample };
}

const db = (amplitude: number) => 20 * Math.log10(Math.max(1e-8, amplitude));
class SampleStats {
  private frames = 0;
  private peak = 0;
  private channelPower = 0;
  private leftPower = 0;
  private rightPower = 0;
  private side = 0;
  private mid = 0;
  private windowPower = 0;
  private readonly windows: number[] = [];
  constructor(private readonly windowFrames: number) {}
  add(left: number, right: number, peak: number, channelPower: number) {
    this.frames++;
    this.peak = Math.max(this.peak, peak);
    this.channelPower += channelPower;
    this.leftPower += left * left;
    this.rightPower += right * right;
    this.mid += ((left + right) / 2) ** 2;
    this.side += ((left - right) / 2) ** 2;
    this.windowPower += channelPower;
    if (this.frames % this.windowFrames === 0) {
      this.windows.push(db(Math.sqrt(this.windowPower / this.windowFrames)));
      this.windowPower = 0;
    }
  }
  finish(): PhysicalFacts {
    const rms = Math.sqrt(this.channelPower / this.frames);
    this.windows.sort((a, b) => a - b);
    const quantile = (p: number) => this.windows[Math.floor(p * (this.windows.length - 1))] ?? db(rms);
    return {
      peak_dbfs: db(this.peak), rms_dbfs: db(rms), approx_lufs_estimate: db(rms) - 0.691,
      crest_factor_db: db(this.peak) - db(rms), dynamic_range_db: quantile(0.95) - quantile(0.1),
      stereo_width: this.side / Math.max(1e-24, this.mid + this.side),
      stereo_balance_db: db(Math.sqrt(this.rightPower / this.frames)) - db(Math.sqrt(this.leftPower / this.frames)),
      non_silent: rms > 1e-5, has_clipping: this.peak >= 0.999,
    };
  }
}

async function wavSegment(wav: WavSource, range: AudioRange, signal?: AbortSignal) {
  const start = Math.floor(range.start * wav.rate);
  const end = Math.min(wav.frames, start + MAX_SECONDS * wav.rate, Math.ceil(range.end * wav.rate));
  const length = Math.max(1, Math.floor((end - start) * AUDIO_SAMPLE_RATE / wav.rate));
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const mono = new Float32Array(length);
  const stats = new SampleStats(Math.ceil(wav.rate * 0.1));
  const first = wav.floating ? 0 : start;
  const last = wav.floating ? wav.frames : end;
  const step = wav.rate / AUDIO_SAMPLE_RATE;
  let outputIndex = 0;
  let accumL = 0;
  let accumR = 0;
  let prevL = 0;
  let prevR = 0;
  for (let i = first; i < last; i++) {
    if ((i & 0x3ffff) === 0) { await yieldLoop(); checkAbort(signal); }
    let l = 0;
    let r = 0;
    let peak = 0;
    let power = 0;
    let leftChannels = 0;
    let rightChannels = 0;
    for (let channel = 0; channel < wav.channels; channel++) {
      const sample = wav.sample(i, channel);
      if (!Number.isFinite(sample)) throw invalid('audio_wav_non_finite_sample');
      if (i < start || i >= end) continue;
      if (channel % 2 === 0) { l += sample; leftChannels++; }
      else { r += sample; rightChannels++; }
      power += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
    }
    if (i < start || i >= end) continue;
    l /= leftChannels;
    r = rightChannels ? r / rightChannels : l;
    stats.add(l, r, peak, power / wav.channels);
    const frame = i - start;
    if (step >= 1) {
      // Integrate each source sample across the output sampling interval.
      const covered = Math.max(0, Math.min(1, (outputIndex + 1) * step - frame));
      accumL += l * covered;
      accumR += r * covered;
      if (outputIndex < length && (covered < 1 || (outputIndex + 1) * step <= frame + 1 || i === end - 1)) {
        left[outputIndex] = accumL / step;
        right[outputIndex++] = accumR / step;
        accumL = l * (1 - covered);
        accumR = r * (1 - covered);
      }
    } else {
      while (outputIndex < length && outputIndex * step <= frame) {
        const fraction = Math.min(1, 1 + outputIndex * step - frame);
        left[outputIndex] = frame ? prevL + (l - prevL) * fraction : l;
        right[outputIndex++] = frame ? prevR + (r - prevR) * fraction : r;
      }
      prevL = l;
      prevR = r;
    }
  }
  while (outputIndex < length) { left[outputIndex] = prevL; right[outputIndex++] = prevR; }
  for (let i = 0; i < length; i++) mono[i] = left[i] / 2 + right[i] / 2;
  return { left, right, mono, facts: stats.finish(), range: { start: start / wav.rate, end: end / wav.rate } };
}

export async function ingestAudio(
  snapshot: AuthorizedAudioSnapshot, registry: AudioDecodeProcessRegistry, options: AudioRangeOptions = {},
): Promise<IngestedAudio> {
  checkAbort(options.signal);
  const format = detectFormat(snapshot);
  const identity = { format, sha256: snapshot.sha256, source_ref: snapshot.source_ref };
  if (format === 'wav') {
    const wav = parseStrictWav(snapshot.bytes);
    const duration = wav.frames / wav.rate;
    const range = requestedRange(options, duration);
    const segment = await wavSegment(wav, range, options.signal);
    const reason = range.end < Math.min(duration, options.endSeconds ?? Infinity) ? 'analysis_duration_limit' :
      options.endSeconds !== undefined && options.endSeconds > duration ? 'source_ended' : undefined;
    return { ...identity, ...segment, sample_rate: wav.rate, channels: wav.channels, source_duration_seconds: duration,
      truncated: Boolean(reason), truncation_reason: reason };
  }

  const requested = requestedRange(options, null);
  const capacity = Math.min(MAX_SECONDS * AUDIO_SAMPLE_RATE, Math.ceil((requested.end - requested.start) * AUDIO_SAMPLE_RATE));
  const mono = new Float32Array(capacity);
  const stats = new SampleStats(AUDIO_SAMPLE_RATE / 10);
  const pcm = stereoCollector(capacity, (index, l, r) => {
    mono[index] = l / 2 + r / 2;
    stats.add(l, r, Math.max(Math.abs(l), Math.abs(r)), (l * l + r * r) / 2);
  });
  const { duration, rate, channels } = await decodeCompressedAudio(snapshot.bytes, format, registry, { ...options, onPcm: pcm.consume });
  const range = requestedRange(options, duration);
  const { left, right } = pcm.finish();
  const length = left.length;
  const end = range.start + length / AUDIO_SAMPLE_RATE;
  const limit = range.start + MAX_SECONDS;
  // Compressed seeks can produce slightly fewer samples than requested within the recording.
  const reason = range.end === limit && (duration !== null || length === MAX_SECONDS * AUDIO_SAMPLE_RATE) &&
      Math.min(duration ?? Infinity, options.endSeconds ?? Infinity) > limit
    ? 'analysis_duration_limit' : options.endSeconds !== undefined && (duration ?? end) < options.endSeconds - 1 / AUDIO_SAMPLE_RATE
      ? 'source_ended' : undefined;
  return {
    ...identity, left, right, mono: mono.subarray(0, length), facts: stats.finish(), sample_rate: rate, channels,
    source_duration_seconds: duration, range: { start: range.start, end }, truncated: Boolean(reason), truncation_reason: reason,
  };
}
