import path from 'node:path';
import { collectDecoder, type AudioDecodeProcessRegistry } from './audio-ingest.js';
import { IntegrationError } from './contracts.js';

export type LoudnessReading =
  | { status: 'ok'; integrated_lufs: number; true_peak_dbtp: number }
  | { status: 'too_short' | 'silence' | 'below_gate'; integrated_lufs: null; true_peak_dbtp: number | null }
  | { status: 'unavailable'; integrated_lufs: null; true_peak_dbtp: null; reason: 'decoder_unavailable' | 'measurement_failed' };

type MeasuredRange = { start_sample: number; end_sample: number; sample_rate: number };
const truePeakCeiling = -1;

function readLoudness(log: Buffer, range: MeasuredRange): LoudnessReading {
  // These are the input statistics. FFmpeg's normalized output goes to the null muxer.
  const json = /\{\s*"input_i"\s*:[^{}]+\}/u.exec(log.toString())?.[0];
  if (!json) throw Error('missing_loudness_summary');
  const summary = JSON.parse(json) as { input_i?: unknown; input_tp?: unknown };
  const readLevel = (value: unknown) => {
    if (value === '-inf') return null;
    if (typeof value === 'string' && /^-?\d+\.\d+$/.test(value) && Number.isFinite(Number(value))) return Number(value);
    throw Error('invalid_loudness_level');
  };
  const integrated = readLevel(summary.input_i);
  const peak = readLevel(summary.input_tp);
  if (range.end_sample - range.start_sample < Math.round(0.4 * range.sample_rate)) {
    return { status: 'too_short', integrated_lufs: null, true_peak_dbtp: peak };
  }
  if (peak === null) return { status: 'silence', integrated_lufs: null, true_peak_dbtp: null };
  if (integrated === null) return { status: 'below_gate', integrated_lufs: null, true_peak_dbtp: peak };
  return { status: 'ok', integrated_lufs: integrated, true_peak_dbtp: peak };
}

async function measureRenderedWav(
  file: string, range: MeasuredRange, registry: AudioDecodeProcessRegistry, signal?: AbortSignal,
): Promise<LoudnessReading> {
  try {
    const log = await registry.run(shutdown => collectDecoder('ffmpeg', [
      '-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-max_alloc', '67108864',
      '-filter_threads', '1', '-protocol_whitelist', 'file', '-f', 'wav',
      '-codec_whitelist', 'pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le',
      '-threads', '1', '-i', file, '-map', '0:a:0', '-af', 'loudnorm=print_format=json',
      '-f', 'null', '-',
    ], registry, signal ? AbortSignal.any([signal, shutdown]) : shutdown,
    performance.now() + 3500, 8192, path.dirname(file), 'stderr'));
    return readLoudness(log, range);
  } catch (error) {
    return { status: 'unavailable', integrated_lufs: null, true_peak_dbtp: null,
      reason: error instanceof IntegrationError && error.code === 'audio_decoder_unavailable' ? 'decoder_unavailable' : 'measurement_failed' };
  }
}

export async function measureAuditionPair(
  files: { original: string; candidate: string }, range: MeasuredRange,
  registry: AudioDecodeProcessRegistry, signal?: AbortSignal,
) {
  const [original, candidate] = await Promise.all([
    measureRenderedWav(files.original, range, registry, signal),
    measureRenderedWav(files.candidate, range, registry, signal),
  ]);
  let match = null;
  if (original.status === 'ok' && candidate.status === 'ok') {
    const ceilingTarget = (meter: typeof original) =>
      meter.integrated_lufs + Math.min(0, truePeakCeiling - meter.true_peak_dbtp);
    const target = Math.min(ceilingTarget(original), ceilingTarget(candidate));
    match = {
      target_lufs: Number(target.toFixed(2)), true_peak_ceiling_dbtp: truePeakCeiling,
      original_gain_db: Number((target - original.integrated_lufs).toFixed(2)),
      candidate_gain_db: Number((target - candidate.integrated_lufs).toFixed(2)),
    };
  }
  return { method: 'ffmpeg_loudnorm' as const, range, original, candidate, match };
}
