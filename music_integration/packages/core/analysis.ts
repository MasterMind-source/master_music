import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pitchedNotes, reviewPhrases } from './phrase-review.js';
import { ControlChange, IntegrationError, Note, SessionSummary, TrackSummary } from './contracts.js';
import { MelodyDirective, validateMelodyDirective } from './form-engine.js';
import { parseChordSymbol } from './music-transforms.js';
import type { SoundboxRoleBalance } from './arrangement-seams.js';
import { setImmediate } from 'node:timers/promises';
import { TruePeakMeter } from './true-peak.js';
import { barAt } from './transport.js';
import { barsToBeats, beatsToSeconds, beatsPerBar, validateTimeline } from './time.js';

// Conservative estimate from the rendered peaks and available fader range.
export function safeBackingBoostDb(masterPeakDbfs: number, backingPeakDbtp: number, stemHeadroomDb: number[]) {
  const amplitude = (db: number) => 10 ** (db / 20);
  const masterRoom = Math.max(0, amplitude(-2) - amplitude(masterPeakDbfs));
  const mixBoost = 20 * Math.log10(1 + masterRoom / amplitude(backingPeakDbtp));
  return Math.max(0, Math.floor(Math.min(mixBoost, -2 - backingPeakDbtp, ...stemHeadroomDb) * 100) / 100);
}

export interface AudioAnalysisOptions {
  silenceThresholdDb?: number;
  minSilenceSeconds?: number;
  clipThreshold?: number;
}

export interface SilentSegment {
  start_seconds: number;
  end_seconds: number;
  duration_seconds: number;
}

export interface AudioAnalysisResult {
  evidence_layer: 'fact';
  human_audition_required: true;
  sample_rate: number;
  channels: number;
  bits_per_sample: number;
  frames: number;
  duration_seconds: number;
  sha256: string;
  peak_linear: number;
  peak_dbfs: number;
  rms_linear: number;
  rms_dbfs: number;
  crest_factor_db: number;
  dynamic_range_db: number;
  clipped_samples: number;
  clipped_ratio: number;
  has_clipping: boolean;
  non_silent: boolean;
  silent_ratio: number;
  silent_segments: SilentSegment[];
  stereo_balance_db: number;
  coarse_spectrum_energy: {
    low_ratio: number;
    mid_ratio: number;
    high_ratio: number;
  };
  approx_lufs: number;
  k_weighted_lufs: number | null;
  spectrum_bands: SpectrumBands;
  spectrum_bands_dbfs: SpectrumBands;
  spectral_tilt_db: number | null;
  spectral_centroid_hz: number | null;
  stereo_width: number;
  phase_correlation: number | null;
  headroom_db: number;
  export_readiness: {
    safe: boolean;
    warnings: string[];
  };
  technical_flags: string[];
}

export interface MidiTrackAnalysis {
  track_id: string;
  name: string;
  kind: string;
  preset_id: string | null;
  is_drum_ch10: boolean;
  note_count: number;
  cc_count: number;
  cc_controllers: number[];
  pitch_min: number | null;
  pitch_max: number | null;
  pitch_span: number;
  velocity_min: number | null;
  velocity_max: number | null;
  velocity_avg: number | null;
  velocity_range: number;
  notes_per_bar: number;
  active_beat_coverage: number;
  rest_ratio: number;
  avg_polyphony: number;
  sustain_pedal_coverage: number;
}

export interface RegisterOverlap {
  track_a: string;
  track_b: string;
  overlapping_beats: number;
  pitch_range: [number, number];
}

export interface LowEndCrowding {
  track_a: string;
  track_b: string;
  overlapping_beats: number;
  max_pitch: number;
}

export interface MidiAnalysisResult extends SymbolicAudit {
  session_id: string;
  revision: number;
  evidence_layer: 'fact';
  human_audition_required: true;
  timeline: { bpm: number; numerator: number; denominator: number };
  analyzed_bars: number;
  track_count: number;
  total_notes: number;
  total_cc: number;
  tracks: MidiTrackAnalysis[];
  concurrent_harmonic_tracks_avg: number;
  concurrent_harmonic_tracks_max: number;
  register_overlaps: RegisterOverlap[];
  low_end_crowding: LowEndCrowding[];
  technical_flags: string[];
}

function round(n: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function linearToDbfs(v: number): number {
  if (!Number.isFinite(v) || v <= 1e-6) return -120;
  return round(20 * Math.log10(v), 2);
}

/** Pure TypeScript iterative Radix-2 Cooley-Tukey FFT (in-place). */
function fftRadix2(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!; re[i] = re[j]!; re[j] = tr;
      const ti = im[i]!; im[i] = im[j]!; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (-2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let j = 0; j < half; j += 1) {
        const uRe = re[i + j]!;
        const uIm = im[i + j]!;
        const vRe = re[i + j + half]! * wRe - im[i + j + half]! * wIm;
        const vIm = re[i + j + half]! * wIm + im[i + j + half]! * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
}

function computeCoarseSpectrum(mono: Float32Array, sampleRate: number): { low_ratio: number; mid_ratio: number; high_ratio: number } {
  const n = 1024;
  if (mono.length < 32) return { low_ratio: 0, mid_ratio: 0, high_ratio: 0 };
  const maxWindows = 24;
  const totalWindows = Math.max(1, Math.floor(mono.length / n));
  const stepWindows = Math.max(1, Math.floor(totalWindows / maxWindows));
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const hann = new Float64Array(n);
  for (let i = 0; i < n; i += 1) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));

  let lowE = 0;
  let midE = 0;
  let highE = 0;
  let sampled = 0;
  for (let w = 0; w < totalWindows && sampled < maxWindows; w += stepWindows) {
    const start = w * n;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < n && start + i < mono.length; i += 1) {
      re[i] = mono[start + i]! * hann[i]!;
    }
    fftRadix2(re, im);
    const binHz = sampleRate / n;
    for (let k = 1; k < n / 2; k += 1) {
      const freq = k * binHz;
      const mag2 = re[k]! * re[k]! + im[k]! * im[k]!;
      if (freq < 250) lowE += mag2;
      else if (freq <= 4000) midE += mag2;
      else highE += mag2;
    }
    sampled += 1;
  }
  const total = lowE + midE + highE;
  if (total <= 1e-18) return { low_ratio: 0, mid_ratio: 0, high_ratio: 0 };
  return {
    low_ratio: round(lowE / total, 4),
    mid_ratio: round(midE / total, 4),
    high_ratio: round(highE / total, 4),
  };
}

function wavSamples(buf: Buffer) {
  return decodeWav(buf.length, (offset, length) => buf.subarray(offset, offset + length), offset => [buf, offset]);
}

function decodeWav(length: number, read: (offset: number, length: number) => Buffer,
  locate: (offset: number, bytesPerSample: number) => [Buffer, number]) {
  const buf = read(0, 12);
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new IntegrationError('execution_failed', 'invalid_wav_artifact');
  }
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let speakerMask = 0;
  let dataOffset = -1;
  let dataSize = 0;
  let cursor = 12;
  while (cursor + 8 <= length) {
    const header = read(cursor, 8);
    const id = header.toString('ascii', 0, 4);
    const size = header.readUInt32LE(4);
    const body = cursor + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= length) {
      const format = read(body, Math.min(size, length - body, 40));
      audioFormat = format.readUInt16LE(0);
      channels = format.readUInt16LE(2);
      sampleRate = format.readUInt32LE(4);
      bitsPerSample = format.readUInt16LE(14);
      if (audioFormat === 0xfffe && format.length >= 40) {
        speakerMask = format.readUInt32LE(20);
        audioFormat = format.readUInt16LE(24);
      }
    } else if (id === 'data') {
      dataOffset = body;
      dataSize = Math.min(size, length - body);
    }
    cursor = body + size + (size % 2);
  }
  if (dataOffset < 0 || channels < 1 || sampleRate < 1 || ![16, 24, 32].includes(bitsPerSample)) {
    throw new IntegrationError('execution_failed', 'invalid_wav_artifact');
  }

  const bytesPerSample = bitsPerSample / 8;
  const totalSamples = Math.floor(dataSize / bytesPerSample);
  const frames = Math.floor(totalSamples / channels);
  function sample(frame: number, channel: number): number {
    const [buf, pos] = locate(dataOffset + (frame * channels + channel) * bytesPerSample, bytesPerSample);
    if (audioFormat === 3 && bitsPerSample === 32) return buf.readFloatLE(pos);
    if (bitsPerSample === 16) return buf.readInt16LE(pos) / 32768;
    if (bitsPerSample === 24) return buf.readIntLE(pos, 3) / 8388608;
    return buf.readInt32LE(pos) / 2147483648;
  }
  return { sampleRate, channels, speakerMask, bitsPerSample, totalSamples, frames, sample };
}

type WavSamples = ReturnType<typeof wavSamples>;

// A seekable source for shared-window comparisons. Only one fixed-size page per file is resident.
function openWavSamples(path: string) {
  const fd = openSync(path, 'r');
  const close = () => closeSync(fd);
  try {
    const length = fstatSync(fd).size;
    const page = Buffer.allocUnsafe(64 * 1024);
    let pageStart = -1;
    let pageEnd = -1;
    const read = (offset: number, count: number) => {
      const target = Buffer.alloc(count);
      return target.subarray(0, readSync(fd, target, 0, count, offset));
    };
    const wav = decodeWav(length, read, (offset, bytes) => {
      if (offset < pageStart || offset + bytes > pageEnd) {
        pageStart = offset;
        pageEnd = offset + readSync(fd, page, 0, Math.min(page.length, length - offset), offset);
      }
      if (offset + bytes > pageEnd) throw new IntegrationError('execution_failed', 'invalid_wav_artifact');
      return [page, offset - pageStart];
    });
    return { wav, close };
  } catch (error) {
    close();
    throw error;
  }
}

// Re-read the delivered WAV in bounded pages, without requiring an external decoder.
export async function measureWavPeak(source: string | Buffer, signal?: AbortSignal) {
  const file = typeof source === 'string' ? openWavSamples(source) : undefined;
  try {
    const wav = typeof source === 'string' ? file!.wav : wavSamples(source);
    const meter = new TruePeakMeter(wav.sampleRate);
    for (let i = 0; i < wav.frames; i++) {
      if (i % 65536 === 0) {
        await setImmediate();
        signal?.throwIfAborted();
      }
      meter.add(wav.sample(i, 0), wav.sample(i, wav.channels > 1 ? 1 : 0));
    }
    return meter.finish();
  } finally { file?.close(); }
}

const SPECTRAL_EDGES = [20, 80, 250, 800, 2000, 6000, 20000];
const SPECTRAL_KEYS = ['sub', 'low', 'low_mid', 'mid', 'presence', 'air'] as const;
type SpectrumBands = Record<typeof SPECTRAL_KEYS[number], number>;

/** Shared spectral energy fraction, ranked independently within each band. */
export function stemBandOverlap(stems: ReadonlyArray<{ track_id: string; spectrum_bands: SpectrumBands; rms_dbfs: number }>) {
  return (['low_mid', 'presence'] as const).map(band => {
    const index = SPECTRAL_KEYS.indexOf(band);
    const pairs = stems.flatMap((left, i) => stems.slice(i + 1).map(right => ({
      track_ids: [left.track_id, right.track_id],
      energy_fractions: [left.spectrum_bands[band], right.spectrum_bands[band]],
      rms_dbfs: [left.rms_dbfs, right.rms_dbfs],
      overlap_fraction: Math.min(left.spectrum_bands[band], right.spectrum_bands[band]),
    })));
    pairs.sort((a, b) => b.overlap_fraction - a.overlap_fraction);
    return { evidence_layer: 'fact' as const, band, start_hz: SPECTRAL_EDGES[index],
      end_hz: SPECTRAL_EDGES[index + 1], pairs: pairs.slice(0, 5) };
  });
}

export function spectrumFftSize(sampleRate: number) {
  return sampleRate <= 48000 ? 4096 : sampleRate <= 96000 ? 8192 : 16384;
}

export interface AuditFrame { start_seconds: number; end_seconds: number; low: number; mid: number[] }

function spectrumMetrics(wav: WavSamples, windows: BeatWindow[], audit?: AuditFrame[]) {
  const size = spectrumFftSize(wav.sampleRate);
  const totalFrames = windows.reduce((sum, [start, end]) => sum + end - start, 0);
  const frameCount = Math.min(48, Math.ceil(totalFrames / size));
  const bands = SPECTRAL_KEYS.map(() => 0);
  const bandPower = SPECTRAL_KEYS.map(() => 0);
  let power = 0;
  let frequencyPower = 0;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  let windowIndex = 0;
  let windowOffset = 0;
  for (let i = 0; i < frameCount; i++) {
    const center = Math.floor((i + 0.5) * totalFrames / frameCount);
    while (center >= windowOffset + windows[windowIndex]![1] - windows[windowIndex]![0]) {
      const [start, end] = windows[windowIndex++]!;
      windowOffset += end - start;
    }
    const [start, end] = windows[windowIndex]!;
    const count = Math.min(size, end - start);
    const first = Math.max(start, Math.min(end - count, start + center - windowOffset - Math.floor(count / 2)));
    const frame = audit && { start_seconds: first / wav.sampleRate, end_seconds: (first + count) / wav.sampleRate,
      low: 0, mid: Array<number>(11).fill(0) };
    if (frame) audit!.push(frame);
    // Parseval for an unscaled FFT. The half-sample shifted Hann has sum(w²) = 3N/8.
    // Use the actual window length for short, zero-padded activity intervals.
    const windowEnergy = count < 3 ? count : count * 3 / 8;
    const normalization = size * windowEnergy * wav.channels;
    for (let ch = 0; ch < wav.channels; ch++) {
      re.fill(0);
      im.fill(0);
      for (let j = 0; j < count; j++) {
        const taper = count < 3 ? 1 : 0.5 - 0.5 * Math.cos(2 * Math.PI * (j + 0.5) / count);
        re[j] = wav.sample(first + j, ch) * taper;
      }
      fftRadix2(re, im);
      let band = 0;
      for (let k = 0; k <= size / 2; k++) {
        const hz = k * wav.sampleRate / size;
        const weight = (k === 0 || k === size / 2 ? 1 : 2) * (re[k]! ** 2 + im[k]! ** 2);
        power += weight;
        frequencyPower += weight * hz;
        if (frame && hz < 120) frame.low += weight / normalization;
        if (frame && hz >= 250 && hz < 3000) frame.mid[Math.floor(hz / 250) - 1] += weight / normalization;
        while (band < bands.length && hz >= SPECTRAL_EDGES[band + 1]!) band++;
        if (band < bands.length && hz >= SPECTRAL_EDGES[band]!) {
          bands[band]! += weight;
          bandPower[band]! += weight / normalization / frameCount;
        }
      }
    }
  }
  const total = bands.reduce((sum, band) => sum + band, 0);
  const exact = bands.map(band => total ? band / total * 10000 : 0);
  const units = exact.map(Math.floor);
  const residual = total ? 10000 - units.reduce((sum, value) => sum + value, 0) : 0;
  const order = exact.map((_, index) => index).sort((a, b) => (exact[b]! - units[b]!) - (exact[a]! - units[a]!));
  for (const index of order.slice(0, residual)) units[index]!++;
  // High (2–20 kHz) vs low (20–250 Hz), before rounding or applying the display floor.
  const low = bandPower[0]! + bandPower[1]!, high = bandPower[4]! + bandPower[5]!;
  return {
    spectrum_bands_dbfs: Object.fromEntries(SPECTRAL_KEYS.map((key, i) =>
      [key, round(10 * Math.log10(Math.max(1e-12, bandPower[i]!)), 2)])) as SpectrumBands,
    spectral_tilt_db: high > 0 && low > 0 ? round(10 * Math.log10(high / low), 2) : null,
    spectrum_bands: Object.fromEntries(SPECTRAL_KEYS.map((key, i) => [key, units[i]! / 10000])) as SpectrumBands,
    spectral_centroid_hz: power > 0 ? round(frequencyPower / power, 2) : null,
  };
}

// All stems use the same project-relative FFT windows, including silent gaps.
// Keep only 48 small power vectors per stem, never retain PCM across exports.
export function auditFrames(buffer: Buffer) {
  const wav = wavSamples(buffer);
  const frames: AuditFrame[] = [];
  spectrumMetrics(wav, [[0, wav.frames]], frames);
  return frames;
}

export function concurrentBands(stems: Map<string, AuditFrame[]>) {
  const entries = [...stems];
  function pairs(low: boolean) {
    const results = [];
    for (const [i, [left, frames]] of entries.entries()) {
      for (const [right, other] of entries.slice(i + 1)) {
        let peak = 0, band = 0, window: AuditFrame | undefined;
        for (const [j, a] of frames.entries()) {
          const b = other[j];
          if (!b || a.start_seconds !== b.start_seconds || a.end_seconds !== b.end_seconds) continue;
          for (let k = 0; k < (low ? 1 : a.mid.length); k++) {
            const common = Math.min(low ? a.low : a.mid[k], low ? b.low : b.mid[k]);
            if (common > peak) { peak = common; band = k; window = a; }
          }
        }
        if (window) results.push({ track_ids: [left, right], start_seconds: round(window.start_seconds, 4),
          end_seconds: round(window.end_seconds, 4), start_hz: low ? 0 : 250 * (band + 1),
          end_hz: low ? 120 : 250 * (band + 2), weaker_band_rms_dbfs: round(10 * Math.log10(peak), 2) });
      }
    }
    return results.sort((a, b) => b.weaker_band_rms_dbfs - a.weaker_band_rms_dbfs).slice(0, 8);
  }
  return { low_frequency_pairs: pairs(true), mid_masking_hotspots: pairs(false) };
}

export function sectionLoudness(buffer: Buffer, sections: { id: string; start: number; end: number }[]) {
  const wav = wavSamples(buffer);
  const weights = channelWeights(wav);
  const filters = weights.map(() => kWeighting(wav.sampleRate));
  const size = 3 * wav.sampleRate;
  const ring = new Float64Array(size);
  const rows = [];
  let position = 0;
  for (const section of sections) {
    const start = Math.max(0, section.start), end = Math.min(wav.frames, section.end);
    if (end <= start) continue;
    let power = 0, min = Infinity, max = -Infinity;
    for (; position < end; position++) {
      let energy = 0;
      for (let ch = 0; ch < wav.channels; ch++) energy += weights[ch] * filters[ch](wav.sample(position, ch)) ** 2;
      if (position < start) continue;
      const n = position - start + 1, slot = position % size;
      power += energy - (n > size ? ring[slot] : 0);
      ring[slot] = energy;
      if ((n >= size && n % wav.sampleRate === 0 || position + 1 === end) && power > 0) {
        const lu = -0.691 + 10 * Math.log10(power / Math.min(size, n));
        min = Math.min(min, lu);
        max = Math.max(max, lu);
      }
    }
    rows.push({ section_id: section.id, window_seconds: Math.min(3, (end - start) / wav.sampleRate),
      min_lufs: Number.isFinite(min) ? round(min, 2) : null, max_lufs: Number.isFinite(max) ? round(max, 2) : null,
      contrast_lu: Number.isFinite(max) ? round(max - min, 2) : null });
  }
  const peaks = rows.flatMap(row => row.max_lufs === null ? [] : [row.max_lufs]);
  return { sections: rows, peak_contrast_lu: peaks.length ? round(Math.max(...peaks) - Math.min(...peaks), 2) : null };
}

function kWeighting(sampleRate: number) {
  const shelf = Math.tan(Math.PI * 1681.974450955533 / sampleRate);
  const shelfQ = 0.7071752369554196;
  const high = 10 ** (3.999843853973347 / 20);
  const mid = high ** 0.4996667741545416;
  const shelfDen = 1 + shelf / shelfQ + shelf ** 2;
  const rlb = Math.tan(Math.PI * 38.13547087602444 / sampleRate);
  const rlbQ = 0.5003270373238773;
  const rlbDen = 1 + rlb / rlbQ + rlb ** 2;
  const biquad = (b0: number, b1: number, b2: number, a1: number, a2: number) => {
    let z1 = 0, z2 = 0;
    return (sample: number) => {
      const output = b0 * sample + z1;
      z1 = b1 * sample - a1 * output + z2;
      z2 = b2 * sample - a2 * output;
      return output;
    };
  };
  const stage1 = biquad((high + mid * shelf / shelfQ + shelf ** 2) / shelfDen,
    2 * (shelf ** 2 - high) / shelfDen, (high - mid * shelf / shelfQ + shelf ** 2) / shelfDen,
    2 * (shelf ** 2 - 1) / shelfDen, (1 - shelf / shelfQ + shelf ** 2) / shelfDen);
  // The RLB numerator uses the BS.1770 reference normalization.
  const stage2 = biquad(1, -2, 1, 2 * (rlb ** 2 - 1) / rlbDen, (1 - rlb / rlbQ + rlb ** 2) / rlbDen);
  return (sample: number) => stage2(stage1(sample));
}

function channelWeights(wav: WavSamples): number[] {
  if (wav.channels <= 2) return Array(wav.channels).fill(1);
  // Default WAV layouts follow channel order in WAVEFORMATEXTENSIBLE.
  const masks: Record<number, number> = { 3: 0x7, 4: 0x33, 5: 0x37, 6: 0x3f, 7: 0x70f, 8: 0x63f };
  const mask = wav.speakerMask || masks[wav.channels] || 0;
  const speakers = Array.from({ length: 32 }, (_, i) => 2 ** i).filter(bit => mask & bit);
  return Array.from({ length: wav.channels }, (_, i) => {
    const speaker = speakers[i] ?? 0;
    return speaker === 0x8 ? 0 : speaker & 0x730 ? 1.41 : 1;
  });
}

function signalMetrics(wav: WavSamples, active: BeatWindow[], allowShort: boolean) {
  const weights = channelWeights(wav);
  const filters = weights.map(() => kWeighting(wav.sampleRate));
  const hop = Math.max(1, Math.round(wav.sampleRate / 10));
  const block = Math.max(1, Math.round(wav.sampleRate * 0.4));
  const ring = new Float64Array(block);
  const gated: number[] = [];
  const gate = 10 ** ((-70 + 0.691) / 10);
  let window = 0, activeCount = 0, activePower = 0, blockPower = 0, runningPower = 0;
  let leftEnergy = 0, rightEnergy = 0, cross = 0;
  let leftRightPower = 0, sidePower = 0, peak = 0, rawPower = 0, activeRawPower = 0;
  for (let i = 0; i < wav.frames; i++) {
    let energy = 0, frameRawPower = 0;
    let l = 0, r = 0;
    for (let ch = 0; ch < wav.channels; ch++) {
      const sample = wav.sample(i, ch);
      energy += weights[ch]! * filters[ch]!(sample) ** 2;
      rawPower += sample ** 2;
      frameRawPower += sample ** 2;
      peak = Math.max(peak, Math.abs(sample));
      if (ch === 0) l = sample;
      if (ch === 1) r = sample;
    }
    const slot = i % block;
    blockPower += energy - ring[slot]!;
    ring[slot] = energy;
    runningPower += energy;
    if (i + 1 >= block && (i + 1 - block) % hop === 0 && blockPower / block >= gate) gated.push(blockPower / block);
    while (window < active.length && i >= active[window]![1]) window++;
    if (window < active.length && i >= active[window]![0]) {
      activeCount++;
      activePower += energy;
      activeRawPower += frameRawPower;
    }
    if (wav.channels >= 2) {
      leftEnergy += l * l;
      rightEnergy += r * r;
      cross += l * r;
      leftRightPower += (l ** 2 + r ** 2) / 2;
      sidePower += ((l - r) / 2) ** 2;
    }
  }
  const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  // Dynamics use the spread of audible 400 ms windows, distinct from 3 s EBU LRA.
  gated.sort((a, b) => a - b);
  const percentile = (p: number) => gated[Math.round((gated.length - 1) * p)]!;
  const relativeGate = mean(gated) / 10;
  const integrated = allowShort && wav.frames < block ? runningPower / Math.max(1, wav.frames)
    : mean(gated.filter(value => value >= relativeGate));
  const lufs = (energy: number) => energy > 0 ? round(-0.691 + 10 * Math.log10(energy), 2) : null;
  return {
    has_signal: peak > 0,
    peak_dbfs: linearToDbfs(peak),
    rms_dbfs: linearToDbfs(wav.totalSamples ? Math.sqrt(rawPower / wav.totalSamples) : 0),
    integrated_lufs: lufs(integrated),
    dynamic_range_db: gated.length > 1 ? round(10 * Math.log10(percentile(0.95) / percentile(0.1)), 2) : 0,
    phase_correlation: leftEnergy && rightEnergy ? round(Math.max(-1, Math.min(1, cross / Math.sqrt(leftEnergy * rightEnergy))), 4) : null,
    active_lufs: lufs(activeRawPower > 0 ? activePower / activeCount : 0),
    stereo_width: leftRightPower > 0 ? round(Math.min(1, Math.sqrt(sidePower / leftRightPower))) : 0,
  };
}

export function analyzeStemSignal(buffer: Buffer, activity: StemActivity) {
  const wav = wavSamples(buffer);
  const windows: BeatWindow[] = activity.windows_seconds.map(([start, end]) =>
    [Math.max(0, Math.floor(start * wav.sampleRate)), Math.min(wav.frames, Math.ceil(end * wav.sampleRate))]);
  const active = mergeIntervals(windows.filter(([start, end]) => end > start));
  const signal = signalMetrics(wav, active, false);
  return { ...signal, ...spectrumMetrics(wav, active),
    crest_factor_db: signal.has_signal ? round(signal.peak_dbfs - signal.rms_dbfs, 2) : null };
}

export function analyzeWavBuffer(buf: Buffer, opts: AudioAnalysisOptions = {}): AudioAnalysisResult {
  const wav = wavSamples(buf);
  const { sampleRate, channels, bitsPerSample, totalSamples, frames, sample } = wav;
  const durationSeconds = frames / sampleRate;
  const clipThreshold = opts.clipThreshold ?? 0.999;
  const silenceThresholdDb = opts.silenceThresholdDb ?? -55;
  const minSilenceSeconds = opts.minSilenceSeconds ?? 0.4;

  const mono = new Float32Array(frames);
  let peak = 0;
  let sumSq = 0;
  let clippedSamples = 0;
  let leftSq = 0;
  let rightSq = 0;

  for (let f = 0; f < frames; f += 1) {
    let monoSum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      const s = sample(f, ch);
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
      if (abs >= clipThreshold) clippedSamples += 1;
      sumSq += s * s;
      monoSum += s;
      if (ch === 0) leftSq += s * s;
      if (ch === 1) rightSq += s * s;
    }
    mono[f] = monoSum / channels;
  }

  const rms = totalSamples > 0 ? Math.sqrt(sumSq / totalSamples) : 0;
  const nonSilent = peak > 0.001 && rms > 0.0001;
  const peakDbfs = linearToDbfs(peak);
  const rmsDbfs = linearToDbfs(rms);
  const crestFactorDb = nonSilent ? round(peakDbfs - rmsDbfs, 2) : 0;
  const stereoBalanceDb =
    channels >= 2 && frames > 0 && nonSilent
      ? round(linearToDbfs(Math.sqrt(rightSq / frames)) - linearToDbfs(Math.sqrt(leftSq / frames)), 2)
      : 0;

  // 100ms window analysis for silent segments and dynamic range
  const winFrames = Math.max(1, Math.round(sampleRate * 0.1));
  const winCount = Math.max(1, Math.ceil(frames / winFrames));
  const activeWinDbs: number[] = [];
  let silentWindows = 0;
  const silentSegments: SilentSegment[] = [];
  let curSilentStart: number | null = null;

  for (let w = 0; w < winCount; w += 1) {
    const startF = w * winFrames;
    const endF = Math.min(frames, startF + winFrames);
    let wSq = 0;
    for (let i = startF; i < endF; i += 1) wSq += mono[i]! * mono[i]!;
    const wRms = endF > startF ? Math.sqrt(wSq / (endF - startF)) : 0;
    const wDb = linearToDbfs(wRms);
    if (wDb <= silenceThresholdDb) {
      silentWindows += 1;
      if (curSilentStart === null) curSilentStart = startF / sampleRate;
    } else {
      activeWinDbs.push(wDb);
      if (curSilentStart !== null) {
        const endSec = startF / sampleRate;
        const dur = endSec - curSilentStart;
        if (dur >= minSilenceSeconds) {
          silentSegments.push({
            start_seconds: round(curSilentStart, 3),
            end_seconds: round(endSec, 3),
            duration_seconds: round(dur, 3),
          });
        }
        curSilentStart = null;
      }
    }
  }
  if (curSilentStart !== null) {
    const endSec = durationSeconds;
    const dur = endSec - curSilentStart;
    if (dur >= minSilenceSeconds) {
      silentSegments.push({
        start_seconds: round(curSilentStart, 3),
        end_seconds: round(endSec, 3),
        duration_seconds: round(dur, 3),
      });
    }
  }

  let dynamicRangeDb = 0;
  if (activeWinDbs.length >= 2) {
    activeWinDbs.sort((a, b) => a - b);
    const p10 = activeWinDbs[Math.floor(activeWinDbs.length * 0.1)]!;
    const p95 = activeWinDbs[Math.min(activeWinDbs.length - 1, Math.floor(activeWinDbs.length * 0.95))]!;
    dynamicRangeDb = round(Math.max(0, p95 - p10), 2);
  }

  const spectrum = nonSilent ? computeCoarseSpectrum(mono, sampleRate) : { low_ratio: 0, mid_ratio: 0, high_ratio: 0 };
  const silentRatio = round(silentWindows / winCount, 4);
  const clippedRatio = totalSamples > 0 ? round(clippedSamples / totalSamples, 6) : 0;
  const hasClipping = clippedSamples > 0;

  const flags: string[] = [];
  if (!nonSilent) flags.push('all_silent');
  if (hasClipping) flags.push('clipping_detected');
  if (nonSilent && silentSegments.some((s) => s.duration_seconds >= 1.0)) flags.push('long_silence_gap');
  if (nonSilent && rmsDbfs < -36) flags.push('very_low_level');
  if (nonSilent && spectrum.low_ratio > 0.65) flags.push('low_end_heavy');
  if (nonSilent && spectrum.high_ratio > 0.55) flags.push('harsh_high_end');
  if (nonSilent && activeWinDbs.length >= 4 && dynamicRangeDb < 1.5 && crestFactorDb < 4) flags.push('narrow_dynamic_range');

  const approxLufs = nonSilent ? round(rmsDbfs - 0.691, 2) : -120;
  const headroomDb = peak > 1e-6 ? round(-20 * Math.log10(peak), 2) : 120;
  const readinessWarnings: string[] = [];
  if (!nonSilent) readinessWarnings.push('audio_is_silent');
  if (hasClipping) readinessWarnings.push('clipping_detected_reduce_master_or_track_gain');
  if (nonSilent && headroomDb < 1.0) readinessWarnings.push('headroom_below_1db_risk_of_intersample_clipping');
  if (nonSilent && approxLufs < -34) readinessWarnings.push('loudness_very_low');

  const { integrated_lufs, stereo_width, phase_correlation } = signalMetrics(wav, [], true);
  return {
    ...spectrumMetrics(wav, frames ? [[0, frames]] : []),
    k_weighted_lufs: integrated_lufs,
    stereo_width, phase_correlation,
    evidence_layer: 'fact',
    human_audition_required: true,
    sample_rate: sampleRate,
    channels,
    bits_per_sample: bitsPerSample,
    frames,
    duration_seconds: round(durationSeconds, 3),
    sha256: createHash('sha256').update(buf).digest('hex'),
    peak_linear: round(peak, 6),
    peak_dbfs: peakDbfs,
    rms_linear: round(rms, 6),
    rms_dbfs: rmsDbfs,
    crest_factor_db: crestFactorDb,
    dynamic_range_db: dynamicRangeDb,
    clipped_samples: clippedSamples,
    clipped_ratio: clippedRatio,
    has_clipping: hasClipping,
    non_silent: nonSilent,
    silent_ratio: silentRatio,
    silent_segments: silentSegments,
    stereo_balance_db: stereoBalanceDb,
    coarse_spectrum_energy: spectrum,
    approx_lufs: approxLufs,
    headroom_db: headroomDb,
    export_readiness: {
      safe: nonSilent && !hasClipping && headroomDb >= 0.5,
      warnings: readinessWarnings,
    },
    technical_flags: flags,
  };
}

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const [s, e] = sorted[i]!;
    const last = out[out.length - 1]!;
    if (s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

function overlapDuration(a: Array<[number, number]>, b: Array<[number, number]>): number {
  return sharedWindows(a, b).reduce((total, [start, end]) => total + end - start, 0);
}

function sharedWindows(a: BeatWindow[], b: BeatWindow[]): BeatWindow[] {
  let i = 0;
  let j = 0;
  const out: BeatWindow[] = [];
  while (i < a.length && j < b.length) {
    const start = Math.max(a[i]![0], b[j]![0]);
    const end = Math.min(a[i]![1], b[j]![1]);
    if (end > start) out.push([start, end]);
    if (a[i]![1] < b[j]![1]) i += 1;
    else j += 1;
  }
  return out;
}

export interface StemActivity {
  planned_tacet: boolean;
  note_count: number;
  windows_seconds: Array<[number, number]>;
}

export function stemActivityWindows(
  notes: readonly Note[],
  range: { start_beat: number; end_beat: number; bpm: number; timeline?: ReturnType<typeof validateTimeline> },
  kind: SoundboxRoleBalance['activity_kind'],
  expected?: Array<[number, number]>,
): StemActivity {
  const active = sharedWindows([[range.start_beat, range.end_beat]], mergeIntervals(expected ?? [[range.start_beat, range.end_beat]]));
  const seconds = (beat: number) => range.timeline ?
    beatsToSeconds(range.timeline,beat) - beatsToSeconds(range.timeline,range.start_beat) : (beat - range.start_beat) * 60 / range.bpm;
  const duration = seconds(range.end_beat);
  const windows: Array<[number, number]> = [];
  let count = 0;
  for (const note of notes) {
    if (!(note.length > 0 && note.velocity > 0)) continue;
    if (kind === 'transient') {
      if (!active.some(([start, end]) => note.start >= start && note.start < end)) continue;
      windows.push([Math.max(0, seconds(note.start) - 0.01), Math.min(duration, seconds(note.start) + 0.12)]);
    } else {
      const sounding = sharedWindows([[note.start, note.start + note.length]], active);
      if (!sounding.length) continue;
      for (const [start, end] of sounding) windows.push([seconds(start), Math.min(duration, seconds(end) + 0.08)]);
    }
    count += 1;
  }
  return { planned_tacet: !active.length, note_count: count, windows_seconds: mergeIntervals(windows) };
}

function measureWindows(wav: ReturnType<typeof wavSamples>, windows: Array<[number, number]>) {
  let peak = 0;
  let energy = 0;
  let samples = 0;
  let previousEnd = 0;
  for (const [start, end] of windows) {
    const first = Math.max(previousEnd, Math.floor(start * wav.sampleRate));
    const last = Math.min(wav.frames, Math.ceil(end * wav.sampleRate));
    for (let frame = first; frame < last; frame += 1) {
      for (let channel = 0; channel < wav.channels; channel += 1) {
        const sample = wav.sample(frame, channel);
        peak = Math.max(peak, Math.abs(sample));
        energy += sample ** 2;
        samples += 1;
      }
    }
    previousEnd = last;
  }
  const rms = samples ? Math.sqrt(energy / samples) : 0;
  return { rms_dbfs: linearToDbfs(rms), peak_dbfs: linearToDbfs(peak), silent: peak === 0 };
}

export interface StemAudibility {
  status: 'planned_tacet' | 'missing_events' | 'silent_signal' | 'under_target' | 'audible';
  note_count: number;
  activity_windows_seconds: StemActivity['windows_seconds'];
  active_rms_dbfs?: number;
  active_peak_dbfs?: number;
  comparison_status?: 'compared' | 'comparison_unavailable';
  reference_track_id?: string;
  relative_rms_db?: number;
  suggested_volume_delta_db?: number;
  shared_band_evidence?: { start_seconds: number; end_seconds: number; overlap: number;
    track: ReturnType<typeof computeCoarseSpectrum>; lead: ReturnType<typeof computeCoarseSpectrum> };
}

export function analyzeStemAudibility(
  activity: StemActivity,
  balance: SoundboxRoleBalance,
  wavBuffer?: Buffer,
  references?: ReadonlyArray<{ track_id: string; activity: StemActivity; wav: Buffer }>,
): StemAudibility {
  const sources = references?.map(({ wav, ...ref }) => ({ ...ref, load: () => ({ wav: wavSamples(wav), close() {} }) }));
  return measureStemAudibility(activity, balance, () => wavBuffer ? wavSamples(wavBuffer) : undefined, sources);
}

type StemReference = { track_id: string; activity: StemActivity };
export function analyzeStemAudibilityWithFiles(
  activity: StemActivity, balance: SoundboxRoleBalance, file: string,
  references?: ReadonlyArray<StemReference & { file: string }>,
) {
  if (activity.planned_tacet || !activity.note_count) return analyzeStemAudibility(activity, balance);
  const source = openWavSamples(file);
  try {
    return measureStemAudibility(activity, balance, () => source.wav,
      references?.map(ref => ({ ...ref, load: () => openWavSamples(ref.file) })));
  } finally {
    source.close();
  }
}

function measureStemAudibility(
  activity: StemActivity, balance: SoundboxRoleBalance, load: () => WavSamples | undefined,
  references?: ReadonlyArray<StemReference & { load: () => { wav: WavSamples; close(): void } }>,
): StemAudibility {
  const base = { note_count: activity.note_count, activity_windows_seconds: activity.windows_seconds };
  if (activity.planned_tacet) return { ...base, status: 'planned_tacet' };
  if (!activity.note_count) return { ...base, status: 'missing_events' };
  const wav = load();
  if (!wav) throw new IntegrationError('execution_failed', 'missing_stem_wav');
  const signal = measureWindows(wav, activity.windows_seconds);
  const measured = { ...base, active_rms_dbfs: signal.rms_dbfs, active_peak_dbfs: signal.peak_dbfs };
  if (signal.silent) return { ...measured, status: 'silent_signal' };
  if (!references) return { ...measured, status: 'audible' };

  let common: StemAudibility['shared_band_evidence'];
  let comparison: { track_id: string; referenceRms: number; relativeRms: number } | undefined;
  for (const reference of references) {
    const shared = sharedWindows(activity.windows_seconds, reference.activity.windows_seconds);
    if (!shared.length) continue;
    const source = reference.load();
    try {
      const referenceSignal = measureWindows(source.wav, shared);
      if (referenceSignal.silent || (comparison && referenceSignal.rms_dbfs <= comparison.referenceRms)) continue;
      // Longest shared gesture in the requested span. Compare the same time slice in both WAVs.
      const [from,to] = shared.reduce((a,b) => b[1]-b[0] > a[1]-a[0] ? b : a);
      const until = Math.min(to, from+1);
      const bands = (source: ReturnType<typeof wavSamples>) => {
        const first = Math.floor(from*source.sampleRate);
        const frames = Math.max(0,Math.min(source.frames,Math.floor(until*source.sampleRate))-first);
        const mono = new Float32Array(frames);
        for (let i=0;i<frames;i++) for (let c=0;c<source.channels;c++)
          mono[i] = mono[i]! + source.sample(i+first,c)/source.channels;
        return computeCoarseSpectrum(mono,source.sampleRate);
      };
      const track = bands(wav), lead = bands(source.wav);
      const overlap = Math.min(track.low_ratio,lead.low_ratio) + Math.min(track.mid_ratio,lead.mid_ratio) +
        Math.min(track.high_ratio,lead.high_ratio);
      common = Object.values(track).some(Boolean) && Object.values(lead).some(Boolean) ?
        {start_seconds:from,end_seconds:until,overlap:Math.min(1,round(overlap)),track,lead} : undefined;
      comparison = {
        track_id: reference.track_id,
        referenceRms: referenceSignal.rms_dbfs,
        relativeRms: round(measureWindows(wav, shared).rms_dbfs - referenceSignal.rms_dbfs, 2),
      };
    } finally {
      source.close();
    }
  }
  if (!comparison) return { ...measured, status: 'audible', comparison_status: 'comparison_unavailable' };
  const delta = balance.target_relative_rms_db - comparison.relativeRms;
  const compared = {
    ...measured, comparison_status: 'compared' as const,
    reference_track_id: comparison.track_id, relative_rms_db: comparison.relativeRms,
    ...(common ? { shared_band_evidence: common } : {}),
  };
  // Relative level is advisory, even when a part is far below the reference.
  return delta > balance.min_audibility_delta_db
    ? { ...compared, status: 'under_target', suggested_volume_delta_db: round(delta, 2) }
    : { ...compared, status: 'audible' };
}

function isDrumTrack(track: TrackSummary): boolean {
  if (track.sound_binding?.midi_channel === 9) return true;
  const preset = String(track.sound_binding?.preset_id ?? '').toLowerCase();
  const name = String(track.name ?? '').toLowerCase();
  return preset.includes('drum') || (name.includes('drum') && (track.notes ?? []).some((n) => n.channel === 9));
}

// Internal slice context keeps carry events out of the legacy CC counts and flag inputs.
const textureContext = Symbol('textureContext');
type TextureTrack = TrackSummary & { [textureContext]?: { pedalCarry: ControlChange[]; drum: boolean } };

function explicitDrumTrack(track: TrackSummary) {
  return track.sound_binding?.midi_channel === 9 || (track.notes ?? []).some(note => note.channel === 9);
}

function lastPedalEvents(track: TrackSummary, start: number) {
  const latest = new Map<number, ControlChange>();
  for (const event of track.cc ?? []) {
    if (event.controller !== 64 || event.beat >= start) continue;
    const channel = event.channel ?? track.sound_binding?.midi_channel ?? 0;
    if (!latest.has(channel) || event.beat >= latest.get(channel)!.beat) latest.set(channel, event);
  }
  return [...latest.values()];
}

export function sliceTrackEvents(track: TrackSummary, start: number, end: number): TextureTrack {
  return {
    ...track,
    notes: track.notes?.filter(note => note.start < end && note.start + note.length > start),
    cc: track.cc?.filter(event => event.beat >= start &&
      (event.beat < end || (event.beat === end && event.controller === 64 && event.value < 64))),
    ...(track.pitch_bend && { pitch_bend: track.pitch_bend.filter(event => event.beat >= start && event.beat < end) }),
    [textureContext]: { pedalCarry: lastPedalEvents(track, start), drum: explicitDrumTrack(track) },
  };
}

function concurrency(intervals: BeatWindow[]) {
  const edges = new Map<number, number>();
  for (const [start, end] of intervals) {
    edges.set(start, (edges.get(start) ?? 0) + 1);
    edges.set(end, (edges.get(end) ?? 0) - 1);
  }
  let count = 0, max = 0, active = 0, weighted = 0, previous = 0;
  for (const [beat, delta] of [...edges].sort(([a], [b]) => a - b)) {
    if (count > 0) {
      active += beat - previous;
      weighted += count * (beat - previous);
      max = Math.max(max, count);
    }
    count += delta;
    previous = beat;
  }
  return { average: active ? round(weighted / active) : 0, max, active };
}

function pedalCoverage(track: TextureTrack, notes: Note[], start: number, end: number, active: number) {
  if (!active) return 0;
  const defaultChannel = track.sound_binding?.midi_channel ?? 0;
  const carry = track[textureContext]?.pedalCarry ?? lastPedalEvents(track, start);
  const changes = (track.cc ?? []).filter(event => event.controller === 64 && event.beat >= start && event.beat < end)
    .sort((a, b) => a.beat - b.beat);
  const covered: BeatWindow[] = [];
  for (const channel of new Set(notes.map(note => note.channel ?? defaultChannel))) {
    const channelOf = (event: ControlChange) => event.channel ?? defaultChannel;
    let down = (carry.find(event => channelOf(event) === channel)?.value ?? 0) >= 64;
    let from = start;
    const pedal: BeatWindow[] = [];
    for (const event of changes) {
      if (channelOf(event) !== channel || down === (event.value >= 64)) continue;
      if (down && event.beat > from) pedal.push([from, event.beat]);
      from = event.beat;
      down = event.value >= 64;
    }
    if (down && end > from) pedal.push([from, end]);
    const sounding = mergeIntervals(clipSounds(notes.filter(note => (note.channel ?? defaultChannel) === channel), start, end));
    covered.push(...sharedWindows(sounding, pedal));
  }
  const beats = mergeIntervals(covered).reduce((sum, [from, to]) => sum + to - from, 0);
  return round(Math.min(1, beats / active));
}

export function analyzeMidiSummary(
  summary: SessionSummary,
  opts: SymbolicAuditOptions = {},
): MidiAnalysisResult {
  const timeline = validateTimeline(summary.timeline ?? {});
  const bpb = beatsPerBar(timeline);
  const tracks = Array.isArray(summary.tracks) ? summary.tracks : [];

  let maxBeat = opts.end_beat ?? 0;
  for (const t of tracks) {
    for (const n of t.notes ?? []) {
      const end = Number(n.start) + Number(n.length);
      if (end > maxBeat) maxBeat = end;
    }
    if (t.beat_range?.end && t.beat_range.end > maxBeat) maxBeat = t.beat_range.end;
  }
  const spanBeats = Math.max(bpb, (opts.end_beat ?? maxBeat) - (opts.start_beat ?? 0));
  const barPosition = (beat: number) => {
    const b = barAt(timeline, beat), start = barsToBeats(timeline,b);
    return b + (beat-start)/(barsToBeats(timeline,b+1)-start);
  };
  const analyzedBars = Math.max(1, round(barPosition(opts.end_beat ?? maxBeat) - barPosition(opts.start_beat ?? 0), 2));

  const trackAnalyses: MidiTrackAnalysis[] = [];
  const harmonicTrackMeta: Array<{
    id: string;
    pitchMin: number;
    pitchMax: number;
    allIntervals: Array<[number, number]>;
    lowIntervals: Array<[number, number]>;
    lowMaxPitch: number;
  }> = [];

  let totalNotes = 0;
  let totalCc = 0;
  const flags = new Set<string>();

  const winStart = opts.start_beat ?? 0, winEnd = opts.end_beat ?? maxBeat;
  const harmonicWindows: BeatWindow[] = [];
  for (const track of tracks as TextureTrack[]) {
    const notes = Array.isArray(track.notes) ? track.notes : [];
    const ccs = Array.isArray(track.cc) ? track.cc : [];
    const drum = isDrumTrack(track);
    totalNotes += notes.length;
    totalCc += ccs.length;

    const pitches = notes.map((n) => Number(n.pitch)).filter(Number.isFinite);
    const vels = notes.map((n) => Number(n.velocity)).filter(Number.isFinite);
    const pitchMin = pitches.length ? Math.min(...pitches) : null;
    const pitchMax = pitches.length ? Math.max(...pitches) : null;
    const velMin = vels.length ? Math.min(...vels) : null;
    const velMax = vels.length ? Math.max(...vels) : null;
    const velAvg = vels.length ? round(vels.reduce((a, b) => a + b, 0) / vels.length, 2) : null;
    const velRange = velMin !== null && velMax !== null ? velMax - velMin : 0;

    const merged = mergeIntervals(
      notes
        .filter((n) => Number.isFinite(n.start) && Number.isFinite(n.length) && n.length > 0)
        .map((n) => [Number(n.start), Number(n.start) + Number(n.length)]),
    );
    const coveredBeats = merged.reduce((acc, [s, e]) => acc + (e - s), 0);
    const coverage = round(Math.min(1, coveredBeats / spanBeats), 4);
    const restRatio = round(Math.max(0, 1 - coverage), 4);
    const controllers = [...new Set(ccs.map((c) => Number(c.controller)).filter(Number.isFinite))].sort((a, b) => a - b);

    if (notes.length === 0) flags.add('empty_track');
    if (notes.length >= 8 && velRange === 0) flags.add('static_velocity');
    if (!drum && notes.length >= 8 && coverage >= 0.98) flags.add('no_breathing_rests');

    if (!drum && pitchMin !== null && pitchMax !== null) {
      const lowNotes = notes.filter((n) => Number(n.pitch) < 55 && Number(n.length) > 0);
      const lowMerged = mergeIntervals(lowNotes.map((n) => [Number(n.start), Number(n.start) + Number(n.length)]));
      const lowMaxPitch = lowNotes.length ? Math.max(...lowNotes.map((n) => Number(n.pitch))) : 0;
      harmonicTrackMeta.push({
        id: track.track_id,
        pitchMin,
        pitchMax,
        allIntervals: merged,
        lowIntervals: lowMerged,
        lowMaxPitch,
      });
    }

    const soundingNotes = notes.filter(note => note.velocity > 0);
    const sounding = clipSounds(soundingNotes, winStart, winEnd);
    const polyphony = concurrency(sounding);
    if (track.kind === 'midi' && !(track[textureContext]?.drum ?? explicitDrumTrack(track))) {
      harmonicWindows.push(...mergeIntervals(sounding));
    }
    trackAnalyses.push({
      avg_polyphony: polyphony.average,
      sustain_pedal_coverage: pedalCoverage(track, soundingNotes, winStart, winEnd, polyphony.active),
      track_id: track.track_id,
      name: track.name ?? track.track_id,
      kind: track.kind,
      preset_id: track.sound_binding?.preset_id ?? null,
      is_drum_ch10: drum,
      note_count: notes.length,
      cc_count: ccs.length,
      cc_controllers: controllers,
      pitch_min: pitchMin,
      pitch_max: pitchMax,
      pitch_span: pitchMin !== null && pitchMax !== null ? pitchMax - pitchMin : 0,
      velocity_min: velMin,
      velocity_max: velMax,
      velocity_avg: velAvg,
      velocity_range: velRange,
      notes_per_bar: round(notes.length / analyzedBars, 2),
      active_beat_coverage: coverage,
      rest_ratio: restRatio,
    });
  }

  if (totalNotes > 0 && totalCc === 0) flags.add('zero_cc_expression');

  const registerOverlaps: RegisterOverlap[] = [];
  const lowEndCrowding: LowEndCrowding[] = [];
  for (let i = 0; i < harmonicTrackMeta.length; i += 1) {
    for (let j = i + 1; j < harmonicTrackMeta.length; j += 1) {
      const a = harmonicTrackMeta[i]!;
      const b = harmonicTrackMeta[j]!;
      const lo = Math.max(a.pitchMin, b.pitchMin);
      const hi = Math.min(a.pitchMax, b.pitchMax);
      if (hi >= lo) {
        const beats = round(overlapDuration(a.allIntervals, b.allIntervals), 3);
        if (beats > 0) {
          registerOverlaps.push({ track_a: a.id, track_b: b.id, overlapping_beats: beats, pitch_range: [lo, hi] });
          flags.add('register_overlap_detected');
        }
      }
      if (a.lowIntervals.length && b.lowIntervals.length) {
        const lowBeats = round(overlapDuration(a.lowIntervals, b.lowIntervals), 3);
        if (lowBeats > 0) {
          lowEndCrowding.push({
            track_a: a.id,
            track_b: b.id,
            overlapping_beats: lowBeats,
            max_pitch: Math.max(a.lowMaxPitch, b.lowMaxPitch),
          });
          flags.add('low_end_crowding');
        }
      }
    }
  }

  const harmonicConcurrency = concurrency(harmonicWindows);
  return {
    concurrent_harmonic_tracks_avg: harmonicConcurrency.average,
    concurrent_harmonic_tracks_max: harmonicConcurrency.max,
    evidence_layer: 'fact',
    human_audition_required: true,
    timeline: { bpm: timeline.bpm, numerator: timeline.numerator, denominator: timeline.denominator },
    session_id:summary.session_id, revision:summary.revision,
    analyzed_bars: analyzedBars,
    track_count: trackAnalyses.length,
    total_notes: totalNotes,
    total_cc: totalCc,
    tracks: trackAnalyses,
    register_overlaps: registerOverlaps,
    low_end_crowding: lowEndCrowding,
    technical_flags: [...flags].sort(),
    ...analyzeSymbolicAudit(summary, analysisTracks(tracks, opts), bpb, opts),
  };
}

export interface FormAuditSectionInput {
  id?: string;
  name: string;
  role?: string;
  start_bar: number;
  end_bar: number;
  energy_target?: number;
  active_roles?: string[];
  harmony_progression?: string[];
  relation_to?: { source_section_id: string; variation_hint?: string };
  melody_directive?: MelodyDirective;
}

type BeatWindow = [number, number];

interface SymbolicAuditOptions {
  start_beat?: number;
  end_beat?: number;
  sections?: readonly FormAuditSectionInput[];
  role_map?: ReadonlyMap<string, string>;
  phrase_roles?: Record<string, string>;
}

export interface LilWarning {
  code: 'lil_actual_warning' | 'lil_assumed_root_warning';
  evidence_layer: 'fact' | 'heuristic';
  beat: number;
  end_beat: number;
  bar: number;
  track_ids: [string, string];
  interval: string;
  semitones: number;
  pitches: [number, number];
  lower_pitch_limit: number;
  suggested_octave_lift: { track_id: string; pitch: number; semitones: 12 };
  bass_source_pitch?: number;
  chord_symbol?: string;
}

interface HarmonyMetrics {
  harmony_metrics_status: 'evaluated' | 'not_evaluable';
  ctnctr: number | null;
  pcs: number | null;
  chord_tones: number;
  non_chord_tones: number;
  passing_tones: number;
}

interface SymbolicAudit extends HarmonyMetrics {
  phrase_review: ReturnType<typeof reviewPhrases>;
  lil_warnings: LilWarning[];
  warnings: LilWarning[];
  harmony_metrics_by_section: Array<HarmonyMetrics & { section_id: string; start_bar: number; end_bar: number }>;
}

const MIN_LIL_OVERLAP = 0.25;
const LOW_INTERVAL_LIMITS = [
  undefined, ['m2', 58], ['M2', 58], ['m3', 53], ['M3', 53], ['P4', 50], ['TT', 50],
] as const;
// Unison through major seventh, by pitch class. The scores range from 0 to 1.
const INTERVAL_CONSONANCE = [1, 0.1, 0.35, 0.8, 0.85, 0.65, 0.15, 0.95, 0.7, 0.75, 0.4, 0.25];
const pitchClass = (pitch: number) => ((pitch % 12) + 12) % 12;

interface SoundingNote {
  note: Note;
  trackId: string;
  role: string | undefined;
  start: number;
  end: number;
  passingNeighbors?: [Note, Note];
}

export function inferRoleFromTrack(t: Pick<TrackSummary, 'name' | 'role'> & { sound_binding?: TrackSummary['sound_binding'] | null }): string {
  const role = knownRole(t.role);
  if (role) return role;
  const ch = t.sound_binding?.midi_channel ?? 0;
  const preset = String(t.sound_binding?.preset_id ?? '').toLowerCase();
  const name = String(t.name ?? '').toLowerCase();
  if (ch === 9 || /drum|perc|kit/.test(name) || /drum/.test(preset)) return 'drums';
  if (/lead|melody|flute|sax|trumpet|vocal|solo|主旋律|主奏/.test(name)) return 'lead';
  if (/bass|贝斯/.test(name)) return 'bass';
  if (/string|pad|弦乐/.test(name)) return 'strings';
  if (/harmony|chord|comping|accomp|和声|伴奏/.test(name)) return 'harmony';
  if (/flute|sax|trumpet|lead|vocal/.test(preset)) return 'lead';
  if (/bass/.test(preset)) return 'bass';
  if (/string|pad/.test(preset)) return 'strings';
  return 'unknown';
}

function knownRole(value?: string) {
  const role = value?.trim().toLowerCase();
  return role && role !== 'unknown' ? role : undefined;
}

// A query override is local. Prefer the live track over a cached project assignment.
function analysisTracks(tracks: TrackSummary[], opts: SymbolicAuditOptions) {
  return tracks.map(track => {
    const id = track.track_id;
    const explicit = opts.phrase_roles && Object.hasOwn(opts.phrase_roles, id) ? opts.phrase_roles[id] : undefined;
    const project = knownRole(track.role) ?? knownRole(opts.role_map?.get(id));
    const role = knownRole(explicit) ?? project ?? knownRole(track.role_hint) ??
      knownRole(inferRoleFromTrack(track));
    return { ...track, role };
  });
}

function soundingNotes(tracks: TrackSummary[], start: number, end: number, includeRhythm = false): SoundingNote[] {
  return tracks.flatMap((track) => {
    const role = track.role;
    const rhythm = track.is_drums || track.channel === 9 || track.sound_binding?.midi_channel === 9 ||
      role === 'drums' || role === 'rhythm';
    if (rhythm && !includeRhythm) return [];
    const notes = (track.notes ?? []).filter((note) => (includeRhythm || note.channel !== 9) && Number.isInteger(note.pitch) &&
      note.pitch >= 0 && note.pitch <= 127 && Number.isFinite(note.start) && Number.isFinite(note.length) &&
      note.length > 0 && note.velocity > 0).sort((a, b) => a.start - b.start);
    return notes.flatMap((note, index): SoundingNote[] => {
      if (note.start >= end || note.start + note.length <= start) return [];
      const previous = notes[index - 1];
      const next = notes[index + 1];
      const into = previous ? note.pitch - previous.pitch : 0;
      const out = next ? next.pitch - note.pitch : 0;
      const adjacent = previous && next && (previous.channel ?? track.channel) === (note.channel ?? track.channel) &&
        (next.channel ?? track.channel) === (note.channel ?? track.channel) &&
        Math.abs(previous.start + previous.length - note.start) <= 1 / 16 &&
        Math.abs(note.start + note.length - next.start) <= 1 / 16 && previous.start < note.start && next.start > note.start;
      return [{
        note, trackId: track.track_id, role: rhythm ? 'rhythm' : role, start: Math.max(start, note.start), end: Math.min(end, note.start + note.length),
        ...(adjacent && note.length <= 0.5 && into * out > 0 && Math.abs(into) <= 2 && Math.abs(out) <= 2
          ? { passingNeighbors: [previous, next] as [Note, Note] } : {}),
      }];
    });
  }).sort((a, b) => a.start - b.start);
}

function lilWarning(
  a: SoundingNote, b: SoundingNote, start: number, end: number, bpb: number,
  assumed?: { bass_source_pitch: number; chord_symbol: string },
): LilWarning | undefined {
  if (end - start < MIN_LIL_OVERLAP) return undefined;
  const [lower, upper] = a.note.pitch <= b.note.pitch ? [a, b] : [b, a];
  const semitones = upper.note.pitch - lower.note.pitch;
  // Keep the real interval size, so open fifths, octaves and compound intervals stay exempt.
  const limit = LOW_INTERVAL_LIMITS[semitones];
  if (!limit || lower.note.pitch >= limit[1]) return undefined;
  return {
    code: assumed ? 'lil_assumed_root_warning' : 'lil_actual_warning',
    evidence_layer: assumed ? 'heuristic' : 'fact',
    beat: start, end_beat: end, bar: Math.floor(start / bpb),
    track_ids: [lower.trackId, upper.trackId], interval: limit[0], semitones,
    pitches: [lower.note.pitch, upper.note.pitch], lower_pitch_limit: limit[1],
    suggested_octave_lift: { track_id: upper.trackId, pitch: upper.note.pitch, semitones: 12 },
    ...assumed,
  };
}

interface HarmonyCounts {
  chord: number;
  nonChord: number;
  passing: number;
  score: number;
  beatWeight: number;
}

function harmonyMetrics(counts: HarmonyCounts): HarmonyMetrics {
  const total = counts.chord + counts.nonChord;
  return {
    harmony_metrics_status: total ? 'evaluated' : 'not_evaluable',
    ctnctr: total ? round((counts.chord + counts.passing) / total) : null,
    pcs: counts.beatWeight ? round(counts.score / counts.beatWeight) : null,
    chord_tones: counts.chord, non_chord_tones: counts.nonChord, passing_tones: counts.passing,
  };
}

function analyzeSymbolicAudit(summary: SessionSummary, tracks: TrackSummary[], bpb: number, opts: SymbolicAuditOptions): SymbolicAudit {
  const start = opts.start_beat ?? 0;
  const timeline = validateTimeline(summary.timeline);
  const notes = soundingNotes(tracks, start, opts.end_beat ?? Infinity);
  const end = notes.reduce((latest, note) => Math.max(latest, note.end), start);
  const warnings: LilWarning[] = [];
  const warningKeys = new Set<string>();
  const recordWarning = (warning: LilWarning) => {
    const { code, beat, end_beat, track_ids, pitches, bass_source_pitch, chord_symbol } = warning;
    const key = JSON.stringify([code, beat, end_beat, track_ids, pitches, bass_source_pitch, chord_symbol]);
    if (warningKeys.has(key)) return;
    warningKeys.add(key);
    warnings.push(warning);
  };
  const sustained = notes.filter((note) => note.end - note.start >= MIN_LIL_OVERLAP);
  for (const [index, a] of sustained.entries()) {
    for (let j = index + 1; j < sustained.length && sustained[j]!.start <= a.end - MIN_LIL_OVERLAP; j += 1) {
      const b = sustained[j]!;
      const warning = lilWarning(a, b, b.start, Math.min(a.end, b.end), bpb);
      if (warning) recordWarning(warning);
    }
  }

  const bass = sustained.filter((note) => note.role === 'bass');
  const lead = notes.filter((note) => note.role === 'lead');
  const melody = lead.length ? lead : notes;
  const overall: HarmonyCounts = { chord: 0, nonChord: 0, passing: 0, score: 0, beatWeight: 0 };
  const sections = [...(opts.sections ?? [])].sort((a, b) => a.start_bar - b.start_bar);
  let lastHarmonyEnd = 0;
  const perSection = sections.map((section) => {
    const counts: HarmonyCounts = { chord: 0, nonChord: 0, passing: 0, score: 0, beatWeight: 0 };
    const progression = section.harmony_progression;
    if (progression?.length) {
      if (section.start_bar < lastHarmonyEnd || section.end_bar <= section.start_bar) {
        throw new IntegrationError('invalid_input', 'invalid_harmony_section_range');
      }
      lastHarmonyEnd = section.end_bar;
      const chords = progression.map(parseChordSymbol);
      const lastBar = Math.min(section.end_bar, barAt(timeline, Math.max(0,end-1e-7))+1);
      // Chords repeat once per bar, as in the existing blueprint arrangers.
      for (let index = Math.max(0, Math.floor(barAt(timeline,start) - section.start_bar)); section.start_bar + index < lastBar; index += 1) {
        const chord = chords[index % chords.length]!;
        const chordStart = Math.max(start, barsToBeats(timeline,section.start_bar + index));
        const chordEnd = Math.min(end,barsToBeats(timeline,Math.min(lastBar, section.start_bar + index + 1)));
        const pcs = [...new Set([...chord.intervals.map((interval) => pitchClass(chord.rootPc + interval)),
          ...(chord.bassPc === undefined ? [] : [chord.bassPc])])];
        for (const n of melody) {
          if (n.start >= chordEnd) break;
          const overlap = Math.min(chordEnd, n.end) - Math.max(chordStart, n.start);
          if (overlap <= 0) continue;
          const pc = pitchClass(n.note.pitch);
          if (pcs.includes(pc)) counts.chord += 1;
          else {
            counts.nonChord += 1;
            if (n.passingNeighbors?.every((neighbor) => pcs.includes(pitchClass(neighbor.pitch)))) counts.passing += 1;
          }
          const score = pcs.reduce((sum, tone) => sum + INTERVAL_CONSONANCE[pitchClass(pc - tone)]!, 0) / pcs.length;
          counts.score += score * overlap;
          counts.beatWeight += overlap;
        }

        for (const source of bass) {
          if (source.start >= chordEnd) break;
          if (source.end <= chordStart) continue;
          // Anchor a hypothetical chord root in the octave nearest the live bass note.
          const offset = pitchClass(chord.rootPc - source.note.pitch + 6) - 6;
          let root = source.note.pitch + offset;
          while (root > 55) root -= 12;
          if (!offset || root < 0) continue;
          const inferred = { ...source, note: { ...source.note, pitch: root } };
          for (const n of sustained) {
            if (n.start >= chordEnd || n.start >= source.end) break;
            if (n.trackId === source.trackId) continue;
            const overlapStart = Math.max(chordStart, n.start, source.start);
            const overlapEnd = Math.min(chordEnd, n.end, source.end);
            const warning = lilWarning(inferred, n, overlapStart, overlapEnd, bpb, {
              bass_source_pitch: source.note.pitch, chord_symbol: progression[index % chords.length]!,
            });
            if (warning && !sustained.some((actual) => actual.note.pitch === root &&
                actual.start <= overlapStart && actual.end >= overlapEnd)) recordWarning(warning);
          }
        }
      }
    }
    for (const key of Object.keys(counts) as Array<keyof HarmonyCounts>) overall[key] += counts[key];
    return { section_id: section.id ?? section.name, start_bar: section.start_bar, end_bar: section.end_bar, ...harmonyMetrics(counts) };
  });
  warnings.sort((a, b) => a.beat - b.beat || a.code.localeCompare(b.code));
  for (const warning of warnings) warning.bar = barAt(timeline, warning.beat);
  const phraseEvents = soundingNotes(tracks, start, opts.end_beat ?? Infinity, true);
  return { phrase_review: reviewPhrases({ ...summary, tracks }, phraseEvents, opts), ...harmonyMetrics(overall), harmony_metrics_by_section: perSection, lil_warnings: warnings, warnings };
}

export interface FormAuditThresholds {
  flat_energy_std_min: number;
  chorus_energy_margin_min: number;
  chorus_wav_delta_db_min: number;
  monotonous_similarity_max: number;
  motif_coherence_min: number;
  abrupt_energy_jump_min: number;
}

export interface FormAuditExportMeta {
  bpm?: number;
  numerator?: number;
  denominator?: number;
  start_sample_offset?: number;
  tail_exclude_seconds?: number;
}

export interface FormAuditSectionFact {
  texture: { start_beat: number; end_beat: number; attacks_per_beat: number; sustained_in: number;
    entering: string[]; leaving: string[] };
  id: string;
  name: string;
  role: string;
  start_bar: number;
  end_bar: number;
  bars: number;
  energy_target: number | null;
  active_tracks: string[];
  note_count: number;
  notes_per_bar: number;
  mean_velocity: number;
  pitch_centroid: number | null;
  cc_count: number;
  pitch_class_histogram: number[];
  wav_evidence_status?: 'available' | 'insufficient_evidence';
  wav_metrics?: {
    start_sample: number;
    end_sample: number;
    analyzed_seconds: number;
    tail_excluded_seconds: number;
    rms_dbfs: number;
    peak_dbfs: number;
    approx_lufs: number;
    silent_ratio: number;
  };
}

export interface LeadAuditCheck {
  code: 'pattern_repetition' | 'register_shift' | 'phrase_gaps';
  evidence_layer: 'fact';
  status: 'measured' | 'not_applicable';
  track_id: string | null;
  section_ids: string[];
  observations: Record<string, number | number[]>;
  reason?: string;
}

export interface FormAuditResult extends SymbolicAudit {
  evidence_layer: 'fact';
  human_audition_required: true;
  timeline: { bpm: number; numerator: number; denominator: number; beats_per_bar: number };
  session_id: string;
  revision: number;
  wav_timeline?: { bpm: number; numerator: number; denominator: number; beats_per_bar: number };
  section_profile?: Array<{ evidence_layer: 'fact'; name: string; start_bar: number; end_bar: number;
    k_weighted_lufs: number | null; spectral_centroid_hz: number | null }>;
  section_count: number;
  wav_analyzed: boolean;
  thresholds_used: Partial<FormAuditThresholds>;
  per_section: FormAuditSectionFact[];
  section_flow: ReturnType<typeof sectionFlow>["flow"];
  texture_contrast: ReturnType<typeof sectionFlow>["contrast"];
  midi_after_sections: ReturnType<typeof midiAfterSections>;
  macro_metrics: {
    evidence_layer: 'fact';
    chorus_vs_verse_delta_db: number | null;
    chorus_vs_verse_density_ratio: number | null;
    instrumentation_change_count: number;
    section_similarity_matrix: number[][];
  };
  lead_checks: LeadAuditCheck[];
  diagnostic_flags: Array<{ code: string; severity: 'error'; evidence_layer: 'fact'; message: string }>;
  flag_codes: string[];
}

export function compactFormAudit(audit: FormAuditResult) {
  const { warnings, lil_warnings, per_section, section_flow, macro_metrics, phrase_review, thresholds_used, ...evidence } = audit;
  const { section_similarity_matrix, ...macroMetrics } = macro_metrics;
  const { voices, ...phraseEvidence } = phrase_review;
  const anomalyCounts = { diagnostic_flags: audit.diagnostic_flags.length, lil_actual_warning: 0, lil_assumed_root_warning: 0 };
  const samples: LilWarning[] = [];
  for (const warning of lil_warnings) {
    if (++anomalyCounts[warning.code] <= 3) samples.push(warning);
  }
  return {
    ...evidence,
    per_section: per_section.map(({ pitch_class_histogram, ...metrics }) => metrics),
    section_flow: section_flow.map(({ voices, ...metrics }) => metrics),
    macro_metrics: macroMetrics,
    phrase_review: phraseEvidence,
    anomaly_counts: anomalyCounts,
    lil_warnings: samples,
    detail_hint: 'Use detail_level="standard" for full form_audit evidence.',
  };
}

function decodeWavToMono(wav: WavSamples): { sampleRate: number; channels: number; mono: Float32Array; peakAbs: Float32Array } {
  const { sampleRate, channels, frames, sample } = wav;
  const mono = new Float32Array(frames);
  const peakAbs = new Float32Array(frames);

  for (let f = 0; f < frames; f += 1) {
    let monoSum = 0;
    let framePeak = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      const s = sample(f, ch);
      monoSum += s;
      const abs = Math.abs(s);
      if (abs > framePeak) framePeak = abs;
    }
    mono[f] = monoSum / channels;
    peakAbs[f] = framePeak;
  }
  return { sampleRate, channels, mono, peakAbs };
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  if (na <= 1e-12 || nb <= 1e-12) return 0;
  return Math.max(0, Math.min(1, dot / (Math.sqrt(na) * Math.sqrt(nb))));
}

function inferRoleFromSectionName(name: string, role?: string): string {
  if (role && role.trim()) return role.trim().toLowerCase();
  const low = name.toLowerCase();
  if (low.includes('intro')) return 'intro';
  if (low.includes('pre-chorus') || low.includes('pre_chorus')) return 'pre_chorus';
  if (low.includes('chorus')) return 'chorus';
  if (low.includes('hook')) return 'hook';
  if (low.includes('drop')) return 'drop';
  if (low.includes('build')) return 'build';
  if (low.includes('bridge')) return 'bridge';
  if (low.includes('breakdown')) return 'breakdown';
  if (low.includes('outro') || low.includes('coda')) return 'outro';
  if (low.includes('verse')) return 'verse';
  if (low.includes('theme a') || low.includes('head a')) return 'theme_a';
  if (low.includes('theme b') || low.includes('contrast')) return 'theme_b';
  return 'custom';
}

type AuditSection = FormAuditSectionInput & { id: string; role: string; bars: number };

function clipSounds(notes: readonly Note[], start: number, end: number): Array<[number, number]> {
  return notes.flatMap((note) => {
    const left = Math.max(start, note.start);
    const right = Math.min(end, note.start + note.length);
    return right > left ? [[left, right]] : [];
  });
}

function weightedPitchQuantiles(notes: readonly Note[], start: number, end: number): number[] {
  const pitches = notes.flatMap((note) => {
    const duration = Math.min(end, note.start + note.length) - Math.max(start, note.start);
    return duration > 0 ? [{ pitch: note.pitch, duration }] : [];
  }).sort((a, b) => a.pitch - b.pitch);
  const total = pitches.reduce((sum, event) => sum + event.duration, 0);
  return pitches.length ? [0.25, 0.5, 0.75].map((quantile) => {
    let accumulated = 0;
    return pitches.find((event) => (accumulated += event.duration) >= quantile * total)!.pitch;
  }) : [];
}

function leadAudit(tracks: TrackSummary[], sections: AuditSection[], timeline: ReturnType<typeof validateTimeline>): LeadAuditCheck[] {
  const lead = tracks.filter(track => track.role === 'lead');
  const checks: LeadAuditCheck[] = [];
  const codes = ['pattern_repetition', 'register_shift', 'phrase_gaps'] as const;
  const record = (code: LeadAuditCheck['code'], trackId: string | null, sectionIds: string[], status: LeadAuditCheck['status'],
    observations: LeadAuditCheck['observations'] = {}, reason?: string) => {
    checks.push({ code, evidence_layer: 'fact', status, track_id: trackId, section_ids: sectionIds,
      observations, ...(reason ? { reason } : {}) });
  };
  if (!lead.length) {
    for (const code of codes) record(code, null, sections.map((section) => section.id), 'not_applicable', {}, 'no_lead_track');
    return checks;
  }
  for (const track of lead) {
    const notes = [...(track.notes ?? [])].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    const eligible = sections.filter((section) => section.melody_directive?.melody_mode !== 'tacet_rest');
    const registerEvidence = new Map<string, number[]>();
    const registerRank = { low: 0, mid: 1, high: 2 };
    for (const section of sections) {
      if (section.melody_directive?.melody_mode === 'tacet_rest') {
        for (const code of codes) record(code, track.track_id, [section.id], 'not_applicable', {}, 'tacet_rest');
        continue;
      }
      const start = barsToBeats(timeline,section.start_bar);
      const end = barsToBeats(timeline,section.end_bar);
      const sounding = mergeIntervals(clipSounds(notes, start, end));
      if (!sounding.length) {
        for (const code of codes) record(code, track.track_id, [section.id], 'not_applicable', {}, 'no_sounding_lead_notes');
        continue;
      }
      const patterns = new Map<string, number>();
      let patternCount = 0;
      for (let i = section.start_bar; i+1 <= section.end_bar; i++) {
        const bar = barsToBeats(timeline,i), bpb = barsToBeats(timeline,i+1)-bar;
        const attacks = notes.filter((note) => note.start >= bar && note.start < bar + bpb);
        if (attacks.length < 2) continue;
        const quantize = (beat: number) => Math.round(beat * 24);
        const key = JSON.stringify(attacks.map((note) =>
          [note.pitch - attacks[0]!.pitch, quantize(note.start - bar), quantize(Math.min(note.length, bar + bpb - note.start))]));
        patterns.set(key, (patterns.get(key) ?? 0) + 1);
        patternCount += 1;
      }
      const repeated = patternCount - patterns.size;
      const repetitionRatio = patternCount ? repeated / patternCount : 0;
      record(codes[0], track.track_id, [section.id], 'measured',
        { repeated_pattern_ratio: round(repetitionRatio), pattern_count: patternCount, repeated_pattern_count: repeated });

      const gaps: Array<[number, number]> = [];
      let cursor = start;
      for (const [left, right] of sounding) {
        if (left > cursor) gaps.push([cursor, left]);
        cursor = right;
      }
      if (cursor < end) gaps.push([cursor, end]);
      let longestWithoutRest = 0;
      let run = 0;
      for (let i = section.start_bar; i+1 <= section.end_bar; i++) {
        const bar = barsToBeats(timeline,i), bpb = barsToBeats(timeline,i+1)-bar;
        const hasRest = gaps.some(([left, right]) => Math.min(bar + bpb, right) > Math.max(bar, left));
        run = hasRest ? 0 : run + 1;
        longestWithoutRest = Math.max(longestWithoutRest, run);
      }
      record(codes[2], track.track_id, [section.id], 'measured', {
          rest_ratio: round(gaps.reduce((sum, [left, right]) => sum + right - left, 0) / (end - start)),
          longest_gap_beats: round(gaps.reduce((max, [left, right]) => Math.max(max, right - left), 0)),
          gap_count: gaps.length,
          longest_run_bars_without_rest: longestWithoutRest,
        });
      registerEvidence.set(section.id, weightedPitchQuantiles(notes, start, end));
    }
    const compared = new Set<string>();
    for (const [index, section] of eligible.entries()) {
      const band = section.melody_directive?.register_band;
      const lower = registerEvidence.get(section.id);
      if (!band || band === 'wide' || !lower) continue;
      const related = eligible.find((other) => other.id === section.relation_to?.source_section_id);
      const candidates = related ? [related] : [eligible[index - 1], eligible[index + 1]];
      for (const other of candidates) {
        const otherBand = other?.melody_directive?.register_band;
        const upper = other && registerEvidence.get(other.id);
        if (!other || !otherBand || otherBand === 'wide' || otherBand === band || !upper) continue;
        const pair = [section.id, other.id].sort();
        const key = JSON.stringify(pair);
        if (compared.has(key)) continue;
        compared.add(key);
        const direction = Math.sign(registerRank[otherBand] - registerRank[band]);
        const shifts = upper.map((pitch, i) => (pitch - lower[i]!) * direction);
        record(codes[1], track.track_id, [section.id, other.id],
          'measured',
          { first_pitch_quartiles: lower, second_pitch_quartiles: upper, directed_quartile_shifts: shifts });
      }
    }
    for (const section of eligible) {
      if (!registerEvidence.has(section.id) || checks.some((check) => check.code === codes[1] &&
          check.track_id === track.track_id && check.section_ids.includes(section.id))) continue;
      record(codes[1], track.track_id, [section.id], 'not_applicable', {}, 'no_register_contrast_intent');
    }
  }
  return checks;
}

// Compare actual sounding time, not just presence anywhere in a section.
// Union overlapping notes within a track so a chord is one active voice.
// A partial audit may intentionally have a later passage. Report scope, never trim.
function midiAfterSections(tracks: TrackSummary[], sections: FormAuditSectionFact[]) {
  const end = sections.reduce((last, s) => Math.max(last, s.texture.end_beat), 0);
  const voices = [];
  for (const t of tracks) {
    let attacks = 0, sustained = 0, last = end;
    for (const note of t.notes ?? []) {
      const release = note.start + note.length;
      if (release <= end + 1e-6) continue;
      last = Math.max(last, release);
      if (note.start >= end) attacks++;
      else sustained++;
    }
    if (attacks || sustained) voices.push({track_id:t.track_id, attacks, sustained, last_release:round(last,6)});
  }
  return {end_beat:end, voices};
}

function sectionFlow(tracks: TrackSummary[], sections: FormAuditSectionFact[]) {
  let previous: Map<string,number> | undefined;
  const trackIds = tracks.map(t => t.track_id);
  let alwaysActive = trackIds;
  let minActive = tracks.length, maxActive = 0, fullCast = 0;
  const flow = sections.map(s => {
    const {start_beat:start, end_beat:end} = s.texture;
    const duration = end-start;
    const coverage = new Map<string,number>();
    const changes = new Map<number,number>();
    const voices = [];
    let peakPitch: number | null = null;
    let velocityCount = 0, velocitySum = 0, velocityMin = Infinity, velocityMax = -Infinity;
    for (const t of tracks) {
      const notes = t.notes ?? [];
      const runs = mergeIntervals(clipSounds(notes,start,end));
      if (!runs.length) continue;
      let held = 0;
      for (const [a,b] of runs) {
        held += b-a;
        changes.set(a,(changes.get(a) ?? 0)+1);
        changes.set(b,(changes.get(b) ?? 0)-1);
      }
      const occupancy = held/duration;
      coverage.set(t.track_id,occupancy);
      const onsets = notes.filter(n => n.start >= start && n.start < end);
      for (const { velocity } of onsets) {
        velocityCount++;
        velocitySum += velocity;
        velocityMin = Math.min(velocityMin, velocity);
        velocityMax = Math.max(velocityMax, velocity);
      }
      const isPitched = pitchedNotes(t);
      for (const note of notes) {
        if (Math.min(end, note.start + note.length) > Math.max(start, note.start) && isPitched(note)) {
          peakPitch = Math.max(peakPitch ?? note.pitch, note.pitch);
        }
      }
      const attacks = new Set(onsets.map(n => n.start)).size;
      voices.push({track_id:t.track_id, occupancy:round(occupancy,3), attacks_per_beat:round(attacks/duration,3),
        median_pitch:isDrumTrack(t) ? null : weightedPitchQuantiles(notes,start,end)[1] ?? null});
    }
    let cursor=start, count=0, silent=0, sum=0;
    for (const [at,delta] of [...changes].sort(([a],[b])=>a-b)) {
      sum += (at-cursor)*count;
      if (!count) silent+=at-cursor;
      count+=delta;
      cursor=at;
    }
    silent+=end-cursor;
    const prior=previous;
    previous=coverage;
    const ids = new Set([...coverage.keys(),...prior?.keys() ?? []]);
    let shared=0, union=0;
    if (prior) for (const id of ids) {
      const a=prior.get(id) ?? 0,b=coverage.get(id) ?? 0;
      shared+=Math.min(a,b);
      union+=Math.max(a,b);
    }
    const active = coverage.size;
    minActive = Math.min(minActive, active);
    maxActive = Math.max(maxActive, active);
    if (tracks.length && active === tracks.length) fullCast++;
    alwaysActive = alwaysActive.filter(id => coverage.has(id));
    const silentIds = [];
    for (const id of trackIds) {
      if (!coverage.has(id)) silentIds.push(id);
      if (silentIds.length === 8) break;
    }
    return { start_bar:s.start_bar,end_bar:s.end_bar, attacks_per_beat:s.texture.attacks_per_beat,
      active_track_ratio: tracks.length ? round(active / tracks.length, 3) : null,
      silent_track_count: tracks.length - active, silent_track_ids: silentIds,
      mean_velocity: velocityCount ? round(velocitySum / velocityCount, 3) : null,
      velocity_span: velocityCount ? velocityMax - velocityMin : null,
      peak_pitch: peakPitch,
      mean_active_tracks:round(sum/duration,3), collective_rest:round(silent/duration,3),
      occupancy_change:union ? round(1-shared/union,3) : null, voices };
  });
  return { flow, contrast: {
    min_active_tracks: sections.length ? minActive : 0, max_active_tracks: maxActive,
    full_cast_sections: fullCast, total_sections: sections.length,
    always_active_track_ids: sections.length ? alwaysActive.slice(0, 16) : [],
  } };
}

export function analyzeFormAudit(
  summary: SessionSummary,
  opts: {
    sections: FormAuditSectionInput[];
    wavBuffer?: Buffer;
    export_meta?: FormAuditExportMeta;
    /** Legacy input accepted for compatibility. Form measurements have no aesthetic thresholds. */
    thresholds?: Partial<FormAuditThresholds>;
    role_map?: ReadonlyMap<string, string>;
    phrase_roles?: Record<string, string>;
  },
): FormAuditResult {
  if (!Array.isArray(opts.sections) || opts.sections.length === 0) {
    throw new IntegrationError('invalid_input', 'form_audit_sections_required', false, 'provide_sections_array_or_generate_blueprint_first');
  }

  const timeline = validateTimeline(summary.timeline ?? {});
  const bpb = beatsPerBar(timeline);
  const midiTracks = analysisTracks((summary.tracks ?? []).filter((t) => t.kind === 'midi'), opts);
  const wav = opts.wavBuffer ? wavSamples(opts.wavBuffer) : null;
  const decodedWav = wav ? decodeWavToMono(wav) : null;
  // Exporters also echo the initial values for variable timelines. Preserve
  // each map unless the export explicitly supplies a different time base.
  const exportBpm = opts.export_meta?.bpm ?? timeline.bpm;
  const exportNumerator = opts.export_meta?.numerator ?? timeline.numerator;
  const exportDenominator = opts.export_meta?.denominator ?? timeline.denominator;
  const wavTimeline = decodedWav ? validateTimeline({
    bpm: exportBpm, numerator: exportNumerator, denominator: exportDenominator,
    ...(exportBpm === timeline.bpm ? { tempo_map: timeline.tempo_map } : {}),
    ...(exportNumerator === timeline.numerator && exportDenominator === timeline.denominator
      ? { meter_map: timeline.meter_map } : {}),
  }) : undefined;
  const startSampleOffset = Math.max(0, Math.round(opts.export_meta?.start_sample_offset ?? 0));
  const tailExcludeCfg = Math.max(0, opts.export_meta?.tail_exclude_seconds ?? 0.35);

  const normalizedSections = opts.sections.map((s, idx) => {
    if (!Number.isFinite(s.start_bar) || !Number.isFinite(s.end_bar) || s.end_bar <= s.start_bar || s.start_bar < 0) {
      throw new IntegrationError('invalid_input', `invalid_section_range:${s.name ?? idx}`);
    }
    const id = (s.id?.trim() || s.name.toLowerCase().replace(/[^a-z0-9]+/g, '_') || `sec_${idx}`).trim();
    return {
      ...s,
      id,
      role: inferRoleFromSectionName(s.name, s.role),
      bars: s.end_bar - s.start_bar,
      ...(s.melody_directive === undefined ? {} : { melody_directive: validateMelodyDirective(s.melody_directive) }),
    };
  });

  // Keep MIDI activity and WAV measurements independent.
  interface RawSecData {
    texture: FormAuditSectionFact['texture'];
    sec: (typeof normalizedSections)[number];
    activeTracks: string[];
    noteCount: number;
    notesPerBar: number;
    meanVelocity: number;
    pitchCentroid: number | null;
    ccCount: number;
    pcNorm: number[];
    rhythmBins: number[];
    wavMetrics?: FormAuditSectionFact['wav_metrics'];
  }

  const rawData: RawSecData[] = [];

  for (const sec of normalizedSections) {
    const secStartBeat = barsToBeats(timeline,sec.start_bar);
    const secEndBeat = barsToBeats(timeline,sec.end_bar);
    const attacks = new Set<string>();
    let sustainedIn = 0;

    const activeTracks: string[] = [];
    const pc = new Array<number>(12).fill(0);
    const rhythmBins = new Array<number>(8).fill(0);
    let noteCount = 0;
    let velSum = 0;
    let pitchSum = 0;
    let pitchedCount = 0;
    let ccCount = 0;

    for (const tr of midiTracks) {
      const drum = isDrumTrack(tr);
      const secNotes = (tr.notes ?? []).filter((n) => {
        const s = Number(n.start);
        return Number.isFinite(s) && s >= secStartBeat - 1e-6 && s < secEndBeat - 1e-6;
      });
      const secCcs = (tr.cc ?? []).filter((c) => {
        const b = Number(c.beat);
        return Number.isFinite(b) && b >= secStartBeat - 1e-6 && b < secEndBeat - 1e-6;
      });

      const held = (tr.notes ?? []).filter(n => n.start < secStartBeat && n.start+n.length > secStartBeat).length;
      sustainedIn += held;
      if (secNotes.length > 0 || held) {
        activeTracks.push(tr.track_id);
      }

      for (const n of secNotes) {
        noteCount += 1;
        velSum += Number(n.velocity) || 0;
        attacks.add(tr.track_id + ':' + n.start);
        const bar = barAt(timeline,n.start);
        const barStart = barsToBeats(timeline,bar), bpb = barsToBeats(timeline,bar+1)-barStart;
        const posInBar = n.start - barStart;
        const bin = Math.min(7, Math.floor((posInBar / bpb) * 8));
        rhythmBins[bin] = (rhythmBins[bin] ?? 0) + 1;

        if (!drum) {
          pc[((Math.round(Number(n.pitch)) % 12) + 12) % 12] += Math.max(0.25, Number(n.length) || 0.25);
          pitchSum += Number(n.pitch);
          pitchedCount += 1;
        }

      }

      ccCount += secCcs.length;
    }

    const pcNormFactor = Math.sqrt(pc.reduce((acc, v) => acc + v * v, 0));
    const pcNorm = pcNormFactor > 1e-12 ? pc.map((v) => round(v / pcNormFactor, 4)) : pc.map(() => 0);

    const rbNormFactor = Math.sqrt(rhythmBins.reduce((acc, v) => acc + v * v, 0));
    const rbNorm = rbNormFactor > 1e-12 ? rhythmBins.map((v) => v / rbNormFactor) : rhythmBins.map(() => 0);

    let wavMetrics: FormAuditSectionFact['wav_metrics'];
    if (decodedWav && wavTimeline) {
      const startSec = beatsToSeconds(wavTimeline,barsToBeats(wavTimeline,sec.start_bar));
      const endSec = beatsToSeconds(wavTimeline,barsToBeats(wavTimeline,sec.end_bar));
      const rawDur = endSec - startSec;
      const tailExcluded = round(Math.min(tailExcludeCfg, rawDur * 0.2), 3);
      const sSample = startSampleOffset + Math.round(startSec * decodedWav.sampleRate);
      const nominalEnd = startSampleOffset + Math.round(endSec * decodedWav.sampleRate);
      const eSample = startSampleOffset + Math.round((endSec - tailExcluded) * decodedWav.sampleRate);
      if (nominalEnd <= decodedWav.mono.length && eSample > sSample) {
        const count = eSample - sSample;
        let sumSq = 0;
        let peak = 0;
        let silentFrames = 0;
        const silLin = 10 ** (-55 / 20);
        for (let f = sSample; f < eSample; f += 1) {
          const m = decodedWav.mono[f]!;
          const p = decodedWav.peakAbs[f]!;
          sumSq += m * m;
          if (p > peak) peak = p;
          if (p < silLin) silentFrames += 1;
        }
        const rmsDbfs = linearToDbfs(Math.sqrt(sumSq / count));
        wavMetrics = {
          start_sample: sSample,
          end_sample: eSample,
          analyzed_seconds: round(count / decodedWav.sampleRate, 3),
          tail_excluded_seconds: tailExcluded,
          rms_dbfs: rmsDbfs,
          peak_dbfs: linearToDbfs(peak),
          approx_lufs: round(rmsDbfs - 0.691, 2),
          silent_ratio: round(silentFrames / count, 4),
        };
      }
    }

    const previous = rawData.at(-1)?.activeTracks ?? [];
    rawData.push({
      texture: { start_beat: secStartBeat, end_beat: secEndBeat,
        attacks_per_beat: round(attacks.size / (secEndBeat-secStartBeat),3), sustained_in: sustainedIn,
        entering: activeTracks.filter(id => !previous.includes(id)), leaving: previous.filter(id => !activeTracks.includes(id)) },
      sec,
      activeTracks: activeTracks.sort(),
      noteCount,
      notesPerBar: round(noteCount / Math.max(1, sec.bars), 2),
      meanVelocity: noteCount > 0 ? round(velSum / noteCount, 1) : 0,
      pitchCentroid: pitchedCount > 0 ? round(pitchSum / pitchedCount, 1) : null,
      ccCount,
      pcNorm,
      rhythmBins: rbNorm,
      wavMetrics,
    });
  }

  const maxNotesPerBar = Math.max(1, ...rawData.map((r) => r.notesPerBar));

  const perSection: FormAuditSectionFact[] = rawData.map((r) => ({
      texture: r.texture,
      id: r.sec.id,
      name: r.sec.name,
      role: r.sec.role,
      start_bar: r.sec.start_bar,
      end_bar: r.sec.end_bar,
      bars: r.sec.bars,
      energy_target: r.sec.energy_target ?? null,
      active_tracks: r.activeTracks,
      note_count: r.noteCount,
      notes_per_bar: r.notesPerBar,
      mean_velocity: r.meanVelocity,
      pitch_centroid: r.pitchCentroid,
      cc_count: r.ccCount,
      pitch_class_histogram: r.pcNorm,
      ...(r.wavMetrics ? { wav_metrics: r.wavMetrics, wav_evidence_status: 'available' as const }
        : decodedWav ? { wav_evidence_status: 'insufficient_evidence' as const } : {}),
  }));

  // Similarity matrix across sections using combined PC + rhythm + normalized density vector
  const simVectors = rawData.map((r) => [...r.pcNorm, ...r.rhythmBins, r.notesPerBar / maxNotesPerBar]);
  const simMatrix: number[][] = perSection.map((_, i) =>
    perSection.map((__, j) => (i === j ? 1 : round(cosineSimilarity(simVectors[i]!, simVectors[j]!), 4))),
  );

  // Instrumentation change count across adjacent boundaries
  let instrumentationChangeCount = 0;
  for (let i = 0; i < perSection.length - 1; i += 1) {
    if (perSection[i]!.active_tracks.join(',') !== perSection[i + 1]!.active_tracks.join(',')) {
      instrumentationChangeCount += 1;
    }
  }

  // Chorus/Hook/Drop vs Verse contrast
  const chorusSecs = perSection.filter((s) => ['chorus', 'hook', 'drop'].includes(s.role));
  const verseSecs = perSection.filter((s) => s.role === 'verse');
  let chorusVsVerseDeltaDb: number | null = null;
  let chorusVsVerseDensityRatio: number | null = null;
  if (chorusSecs.length > 0 && verseSecs.length > 0) {
    const chorusDens = chorusSecs.reduce((a, s) => a + s.notes_per_bar, 0) / chorusSecs.length;
    const verseDens = verseSecs.reduce((a, s) => a + s.notes_per_bar, 0) / verseSecs.length;
    chorusVsVerseDensityRatio = round(chorusDens / Math.max(0.01, verseDens), 3);

    const chorusWav = chorusSecs.filter((s) => s.wav_metrics).map((s) => s.wav_metrics!.rms_dbfs);
    const verseWav = verseSecs.filter((s) => s.wav_metrics).map((s) => s.wav_metrics!.rms_dbfs);
    if (chorusWav.length > 0 && verseWav.length > 0) {
      const avgC = chorusWav.reduce((a, b) => a + b, 0) / chorusWav.length;
      const avgV = verseWav.reduce((a, b) => a + b, 0) / verseWav.length;
      chorusVsVerseDeltaDb = round(avgC - avgV, 2);
    }
  }

  // Only a completely silent render with expected notes is a technical failure.
  // A rest in one section or a quiet nonzero signal carries no verdict.
  const diagnosticFlags: FormAuditResult['diagnostic_flags'] = [];
  if (decodedWav && perSection.some(s => s.note_count > 0) && perSection.every(s => s.wav_metrics) &&
      !decodedWav.peakAbs.some(peak => peak > 0)) {
    diagnosticFlags.push({ code: 'all_silent', severity: 'error', evidence_layer: 'fact',
      message: 'The rendered audio contains no signal despite MIDI events.' });
  }

  const sectionProfile = wav && wavTimeline ? perSection.map(({ name, start_bar, end_bar }) => {
    const start = startSampleOffset + Math.round(beatsToSeconds(wavTimeline, barsToBeats(wavTimeline, start_bar)) * wav.sampleRate);
    const end = startSampleOffset + Math.round(beatsToSeconds(wavTimeline, barsToBeats(wavTimeline, end_bar)) * wav.sampleRate);
    const frames = end - start;
    const slice = frames > 0 && end <= wav.frames ? { ...wav, frames,
      totalSamples: frames * wav.channels, sample: (frame: number, channel: number) => wav.sample(start + frame, channel) } : null;
    return { evidence_layer: 'fact' as const, name, start_bar, end_bar,
      k_weighted_lufs: slice ? signalMetrics(slice, [], true).integrated_lufs : null,
      spectral_centroid_hz: slice ? spectrumMetrics(slice, [[0, frames]]).spectral_centroid_hz : null };
  }) : undefined;
  const { flow, contrast } = sectionFlow(midiTracks, perSection);
  return {
    evidence_layer: 'fact',
    human_audition_required: true,
    timeline: {
      bpm: timeline.bpm,
      numerator: timeline.numerator,
      denominator: timeline.denominator,
      beats_per_bar: round(bpb, 3),
    },
    session_id: summary.session_id,
    revision: summary.revision,
    ...(wavTimeline ? { wav_timeline: {
      bpm: wavTimeline.bpm,
      numerator: wavTimeline.numerator,
      denominator: wavTimeline.denominator,
      beats_per_bar: round(beatsPerBar(wavTimeline), 3),
    } } : {}),
    ...(sectionProfile ? { section_profile: sectionProfile } : {}),
    section_count: perSection.length,
    wav_analyzed: perSection.some((section) => section.wav_metrics !== undefined),
    thresholds_used: {},
    per_section: perSection,
    section_flow: flow,
    texture_contrast: contrast,
    midi_after_sections: midiAfterSections(midiTracks, perSection),
    macro_metrics: {
      evidence_layer: 'fact',
      chorus_vs_verse_delta_db: chorusVsVerseDeltaDb,
      chorus_vs_verse_density_ratio: chorusVsVerseDensityRatio,
      instrumentation_change_count: instrumentationChangeCount,
      section_similarity_matrix: simMatrix,
    },
    lead_checks: leadAudit(midiTracks, normalizedSections, timeline),
    diagnostic_flags: diagnosticFlags,
    flag_codes: [...new Set(diagnosticFlags.map((f) => f.code))],
    ...analyzeSymbolicAudit(summary, midiTracks, bpb, {
      sections: normalizedSections,
      start_beat: barsToBeats(timeline, Math.min(...normalizedSections.map((section) => section.start_bar))),
      end_beat: barsToBeats(timeline, Math.max(...normalizedSections.map((section) => section.end_bar))),
    }),
  };
}

// A window in the rendered stem cannot identify individual voices in a chord,
// distinguish a slow attack from silence, or establish audibility in the mix.
export function inspectNoteWindows(wav: Buffer, timeline: ReturnType<typeof validateTimeline>,
  range: { start_beat: number; end_beat: number }, notes: Note[], suspects: { start_beat?: number; pitch: number }[]) {
  const { frames, channels, sample, sampleRate } = wavSamples(wav);
  const origin = beatsToSeconds(timeline, range.start_beat);
  const frame = (beat: number) => Math.round((beatsToSeconds(timeline,beat)-origin)*sampleRate);
  const windows = new Map<number, number>();
  for (const n of notes) if (n.start >= range.start_beat && n.start < range.end_beat)
    windows.set(n.start, Math.max(windows.get(n.start) ?? 0, n.start+n.length));
  const examples = [];
  let below = 0, unavailable = 0;
  for (const [at, release] of windows) {
    const start = frame(at);
    const end = Math.min(frames,frame(release),start+Math.round(sampleRate*0.25));
    if (end <= start) { unavailable++; continue; }
    let peak = 0, first: number | undefined;
    for (let i=start; i<end; i++) {
      let framePeak = 0;
      for (let ch = 0; ch < channels; ch++) framePeak = Math.max(framePeak, Math.abs(sample(i, ch)));
      peak = Math.max(peak, Math.fround(framePeak));
      if (first === undefined && peak > 0.001) first=i;
    }
    if (first === undefined) below++;
    const anomaly = suspects.find(s => s.start_beat === at);
    if ((anomaly || first === undefined) && examples.length < 12) {
      examples.push({ start_beat:at, window_ms:round(1000*(end-start)/sampleRate,1),
        peak_dbfs:peak ? linearToDbfs(peak) : null, signal_offset_ms:first === undefined ? null : round(1000*(first-start)/sampleRate,1),
        ...(anomaly ? {mapping_suspect_pitch:anomaly.pitch} : {}) });
    }
  }
  return { attribution:'stem_window_only', threshold_dbfs:-60, windows:windows.size, below_threshold:below, unavailable, examples };
}
