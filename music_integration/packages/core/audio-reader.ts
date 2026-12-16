import { setImmediate as yieldLoop } from 'node:timers/promises';
import { AUDIO_SAMPLE_RATE as RATE, type IngestedAudio } from './audio-ingest.js';
import { IntegrationError } from './contracts.js';

export type AudioMeter = { numerator: 2 | 3 | 4 | 5; denominator: 4 } | { numerator: 6 | 7 | 12; denominator: 8 };
export interface AudioReadingOptions {
  bpm_hint?: number;
  meter_hint?: AudioMeter;
  calibrated_bar_grid?: { bpm: number; meter: AudioMeter; downbeat_seconds?: number };
  detail_level?: 'compact' | 'standard';
  signal?: AbortSignal;
}
const VERSION = 'v3.5.2';
export const AUDIO_FFT_SIZE = 2048;
export const AUDIO_HOP_SIZE = 512;
const N = AUDIO_FFT_SIZE;
const H = AUDIO_HOP_SIZE;
const FPS = RATE / H;
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
export const AUDIO_PITCH_CLASSES: readonly string[] = Object.freeze(['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']);
const HANN = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
const COS = Float64Array.from({ length: N / 2 }, (_, i) => Math.cos(2 * Math.PI * i / N));
const SIN = Float64Array.from({ length: N / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / N));
const REVERSED = Uint16Array.from({ length: N }, (_, i) => {
  let reverse = 0;
  for (let mask = N; mask > 1; mask >>= 1, i >>= 1) reverse = (reverse << 1) | (i & 1);
  return reverse;
});
const BAND = Uint8Array.from({ length: N / 2 + 1 }, (_, k) => {
  const hz = k * RATE / N;
  return hz < 80 ? 0 : hz < 250 ? 1 : hz < 1000 ? 2 : hz < 4000 ? 3 : 4;
});
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const mean = (numbers: ArrayLike<number>) => {
  let sum = 0;
  for (let i = 0; i < numbers.length; i++) sum += numbers[i];
  return sum / Math.max(1, numbers.length);
};
const round = (x: number) => Number(x.toFixed(4));
const unknown = (abstain_reason: string) => ({ status: 'unknown' as const, abstain_reason });
const checkAbort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
};

function fft(re: Float64Array, im: Float64Array): void {
  for (let size = 2; size <= N; size *= 2) {
    const half = size / 2;
    const stride = N / size;
    for (let base = 0; base < N; base += size) {
      for (let k = 0, w = 0; k < half; k++, w += stride) {
        const a = base + k;
        const b = a + half;
        const real = re[b] * COS[w] - im[b] * SIN[w];
        const imaginary = re[b] * SIN[w] + im[b] * COS[w];
        re[b] = re[a] - real;
        im[b] = im[a] - imaginary;
        re[a] += real;
        im[a] += imaginary;
      }
    }
  }
}

/** Read one centered Hann-windowed frame into reusable FFT scratch. */
export class AudioSpectrum {
  private readonly re = new Float64Array(N);
  private readonly im = new Float64Array(N);
  readonly magnitudes = new Float64Array(N / 2 + 1);

  read(mono: Float32Array, center: number, rmsThreshold = 0): number {
    const { re, im, magnitudes } = this;
    const offset = center - N / 2;
    let power = 0;
    for (let i = 0; i < N; i++) {
      const sample = mono[offset + i] ?? 0;
      re[REVERSED[i]] = sample * HANN[i];
      power += sample * sample;
    }
    const rms = Math.sqrt(power / N);
    if (rms <= rmsThreshold || power <= 1e-15) {
      magnitudes.fill(0);
    } else {
      im.fill(0);
      fft(re, im);
      for (let k = 1; k <= N / 2; k++) magnitudes[k] = Math.sqrt(re[k] ** 2 + im[k] ** 2);
    }
    return rms;
  }
}

async function extractFeatures(mono: Float32Array, signal?: AbortSignal) {
  const count = Math.ceil(mono.length / H);
  const rms = new Float32Array(count);
  const flux = new Float32Array(count);
  const perc = new Float32Array(count);
  const chroma = new Float32Array(count * 12);
  const bass = new Float32Array(count * 12);
  const bands = new Float32Array(count * 5);
  const centroid = new Float32Array(count);
  const spectrum = new AudioSpectrum();
  const prevLog = new Float64Array(N / 2 + 1);
  const mag = spectrum.magnitudes;
  const bandEnergy = new Float64Array(5);
  let totalEnergy = 0;
  let tonalEnergy = 0;

  for (let t = 0; t < count; t++) {
    if (t % 512 === 0) { checkAbort(signal); await yieldLoop(); checkAbort(signal); }
    bandEnergy.fill(0);
    rms[t] = spectrum.read(mono, t * H);
    let energy = 0;
    let weightedHz = 0;
    let percussive = 0;
    let onset = 0;
    for (let k = 1; k <= N / 2; k++) {
      const hz = k * RATE / N;
      const squared = mag[k] ** 2;
      const log = Math.log1p(mag[k] * 8);
      const positive = Math.max(0, log - prevLog[k]);
      prevLog[k] = log;
      onset += positive;
      if (hz >= 2000 && hz <= 10000) percussive += positive;
      energy += squared;
      weightedHz += hz * squared;
      bandEnergy[BAND[k]] += squared;
    }
    totalEnergy += energy;
    flux[t] = onset;
    perc[t] = percussive;
    centroid[t] = weightedHz / Math.max(1e-20, energy);
    for (let j = 0; j < 5; j++) bands[t * 5 + j] = bandEnergy[j] / Math.max(1e-20, energy);

    for (let k = 6; k <= 196; k++) {
      if (mag[k] <= mag[k - 1] || mag[k] <= mag[k + 1] || mag[k] < 0.0001) continue;
      const left = Math.log(Math.max(1e-20, mag[k - 1]));
      const center = Math.log(mag[k]);
      const right = Math.log(Math.max(1e-20, mag[k + 1]));
      const hz = (k + 0.5 * (left - right) / (left - 2 * center + right)) * RATE / N;
      if (hz < 65 || hz > 2100) continue;
      const squared = mag[k] ** 2;
      if (squared < energy * 0.003) continue;
      const note = Math.round(69 + 12 * Math.log2(hz / 440)) % 12;
      chroma[t * 12 + note] += mag[k];
      if (hz < 330) bass[t * 12 + note] += mag[k];
      tonalEnergy += squared;
    }
  }

  // Median smoothing needs only one previous raw frame per pitch class.
  for (let pitch = 0; pitch < 12; pitch++) {
    let before = chroma[pitch];
    for (let t = 0; t < count; t++) {
      const i = t * 12 + pitch;
      const value = chroma[i];
      const after = chroma[i + 12] ?? value;
      chroma[i] = Math.max(Math.min(before, value), Math.min(Math.max(before, value), after));
      before = value;
    }
  }
  return { rms, flux, perc, chroma, bass, bands, centroid, tonality: tonalEnergy / Math.max(1e-20, totalEnergy) };
}
type Features = Awaited<ReturnType<typeof extractFeatures>>;

interface TempoCandidate { bpm: number; confidence: number }
function inferTempo(flux: Float32Array, duration: number, nonSilent: boolean, hint?: number) {
  const noPulse = { ...unknown('insufficient_rhythmic_pulse'), candidates: [] as TempoCandidate[] };
  const envelope = new Float32Array(flux.length);
  const peaks: number[] = [];
  const beats: number[] = [];
  if (!nonSilent || duration < 3) return { tempo: noPulse, peaks, beats };
  const threshold = mean(flux);
  for (let i = 1; i < flux.length - 1; i++) {
    if (flux[i] > flux[i - 1] && flux[i] >= flux[i + 1] && flux[i] > threshold * 1.2) {
      peaks.push(i);
      envelope[i] = Math.sqrt(flux[i] - threshold);
    }
  }
  if (peaks.length < 4 || envelope.every((x) => x < 0.001)) return { tempo: noPulse, peaks, beats };

  // Smoothing by two neighboring frames makes autocorrelation robust to timing quantization.
  const pulse = envelope.map((x, i) => x + 0.45 * ((envelope[i - 1] ?? 0) + (envelope[i + 1] ?? 0)));
  const autocorrelation = new Float64Array(132);
  for (let lag = 8; lag < autocorrelation.length; lag++) {
    let dot = 0;
    let a = 0;
    let b = 0;
    for (let i = lag; i < pulse.length; i++) {
      dot += pulse[i] * pulse[i - lag];
      a += pulse[i] ** 2;
      b += pulse[i - lag] ** 2;
    }
    autocorrelation[lag] = dot / Math.sqrt(Math.max(1e-12, a * b));
  }
  const scoreAt = (lag: number) => {
    const i = Math.floor(lag);
    const fraction = lag - i;
    return (autocorrelation[i] ?? 0) * (1 - fraction) + (autocorrelation[i + 1] ?? 0) * fraction;
  };
  const scores: Array<TempoCandidate & { rank: number }> = [];
  const low = 40;
  const high = 240;
  for (let bpm = low; bpm <= high; bpm += 0.5) {
    const lag = 60 * FPS / bpm;
    const score = 0.67 * scoreAt(lag) + 0.23 * scoreAt(lag * 2) + 0.1 * scoreAt(lag * 3);
    const prior = Math.exp(-0.5 * (Math.log2(bpm / (hint ?? 120)) / (hint ? 0.15 : 0.65)) ** 2);
    const primary = bpm >= 60 && bpm <= 200;
    const weight = hint ? 0.58 + 0.42 * prior : (primary ? 0.8 : 0.71) + 0.2 * prior;
    scores.push({ bpm, confidence: score, rank: score * weight });
  }
  const maxima = scores.filter((item, i) => item.rank > (scores[i - 1]?.rank ?? -1) &&
    item.rank >= (scores[i + 1]?.rank ?? -1) &&
    (item.bpm !== low && item.bpm !== high || scoreAt(60 * FPS / item.bpm) >= 0.24));
  maxima.sort((a, b) => b.rank - a.rank);
  const best = maxima[0];
  if (!best || best.confidence < 0.3) return { tempo: noPulse, peaks, beats };
  const candidates = [best, ...maxima.slice(1).filter((item) => Math.abs(best.bpm - item.bpm) > best.bpm * 0.05)];
  for (const bpm of [best.bpm / 2, best.bpm * 2]) {
    if (bpm >= 40 && bpm <= 240 && !candidates.some((item) => Math.abs(item.bpm - bpm) < bpm * 0.06)) {
      const confidence = scoreAt(60 * FPS / bpm);
      if (confidence > 0.15) candidates.push({ bpm, confidence, rank: confidence * 0.8 });
    }
  }
  candidates.splice(1, candidates.length - 1, ...candidates.slice(1).sort((a, b) => b.rank - a.rank));

  let expected = 60 * FPS / best.bpm;
  const path = new Float64Array(flux.length);
  const previous = new Int32Array(flux.length).fill(-1);
  const normalization = mean(peaks.map((i) => envelope[i]));
  // Ellis-style dynamic programming combines onset evidence with log period deviation.
  for (let i = 0; i < path.length; i++) {
    let prior = 0;
    for (let lag = Math.floor(expected * 0.65); lag <= expected * 1.6 && lag <= i; lag++) {
      const score = path[i - lag] - 5 * Math.log(lag / expected) ** 2;
      if (score > prior) { prior = score; previous[i] = i - lag; }
    }
    path[i] = prior + Math.min(2, pulse[i] / normalization) - 0.12;
  }
  let last = Math.max(0, path.length - Math.ceil(expected));
  for (let i = last + 1; i < path.length; i++) if (path[i] > path[last]) last = i;
  const beatFrames: number[] = [];
  for (let i = last; i >= 0; i = previous[i]) beatFrames.push(i);
  beatFrames.reverse();
  if (beatFrames.length >= 4) {
    const period = (beatFrames.at(-1)! - beatFrames[0]) / (beatFrames.length - 1);
    if (Math.abs(period / expected - 1) < 0.07) expected = period;
  }
  const intervals = beatFrames.slice(1).map((frame, i) => frame - beatFrames[i]);
  const stability = pulseStability(intervals, expected);
  for (const frame of beatFrames) beats.push(frame / FPS);
  if (beats.length < 4 || stability < 0.4) return { tempo: noPulse, peaks, beats: [] };
  const bpm = Math.round(60 * FPS / expected * 10) / 10;
  return { tempo: {
    status: 'estimated' as const, bpm, confidence: round(clamp(best.confidence * stability)),
    candidates: candidates.slice(0, 3).map(({ bpm: candidate, confidence }, i) =>
      ({ bpm: i ? candidate : bpm, confidence: round(clamp(confidence)) })),
    beat_offset_seconds: round(beats[0]), tempo_stability: round(stability), beat_count: beats.length,
    beat_times_summary: { first_seconds: round(beats[0]), last_seconds: round(beats.at(-1)!),
      median_interval_seconds: round([...intervals].sort((a, b) => a - b)[intervals.length >> 1] / FPS),
      anchors_seconds: beats.filter((_, i) => i % Math.max(1, Math.ceil(beats.length / 16)) === 0).map(round) },
  }, peaks, beats, beatConfidence: beatFrames.map((frame) => clamp(pulse[frame] / normalization)) };
}

export interface BeatGrid {
  readonly source?: 'manual';
  readonly originSeconds: number;
  readonly beats: readonly { seconds: number; quarter: number; confidence: number; observed: boolean }[];
  readonly anacrusisBeats: number;
  readonly confidence: number;
  readonly secondsPerBeatBefore: number;
  readonly secondsPerBeatAfter: number;
}

function buildBeatGrid(
  originSeconds: number, times: number[], evidence: number[], bpm: number, confidence: number, downbeat: number,
): BeatGrid {
  const period = 60 / bpm;
  const beats = times.map((time, i) => ({
    seconds: originSeconds + time, quarter: i - downbeat, confidence: evidence[i], observed: evidence[i] > 0,
  }));
  const intervals = times.slice(1).map((time, i) => time - times[i]);
  const boundaryPeriod = (values: number[]) => {
    values.sort((a, b) => a - b);
    return Math.min(period * 1.5, Math.max(period * 0.67, values[values.length >> 1] ?? period));
  };
  const secondsPerBeatBefore = boundaryPeriod(intervals.slice(0, 4));
  const secondsPerBeatAfter = boundaryPeriod(intervals.slice(-4));
  return {
    originSeconds, beats, confidence: confidence * (0.5 + 0.5 * mean(evidence)),
    anacrusisBeats: downbeat + times[0] / secondsPerBeatBefore,
    secondsPerBeatBefore, secondsPerBeatAfter,
  };
}

export function hasReliableBeatGrid(grid?: BeatGrid): grid is BeatGrid {
  return !!grid && grid.confidence >= 0.38 && Number.isFinite(grid.originSeconds) &&
    Number.isFinite(grid.secondsPerBeatBefore) && grid.secondsPerBeatBefore > 0 &&
    Number.isFinite(grid.secondsPerBeatAfter) && grid.secondsPerBeatAfter > 0 &&
    (grid.source === 'manual' ? grid.beats.length > 0 : grid.beats.filter((beat) => beat.observed).length >= 3) &&
    grid.beats.every((beat, i) => Number.isFinite(beat.seconds) && Number.isFinite(beat.quarter) &&
      (!i || beat.seconds > grid.beats[i - 1].seconds && beat.quarter > grid.beats[i - 1].quarter));
}

function pulseStability(intervals: number[], period: number) {
  if (!intervals.length || !Number.isFinite(period) || period <= 0) return 0;
  const pauses = intervals.map(gap => gap > period * 2.5);
  const pauseCount = pauses.filter(Boolean).length;
  let run = 0, longest = 0;
  for (const pause of pauses) {
    run = pause ? 0 : run + 1;
    longest = Math.max(longest, run);
  }
  // Only sparse, isolated long gaps can separate otherwise regular pulse segments.
  const segmented = pauseCount > 0 && pauseCount <= Math.max(2, Math.floor(intervals.length * 0.05)) &&
    pauseCount <= intervals.length / 5 &&
    longest >= 4 && !pauses.some((pause, i) => pause && pauses[i - 1]);
  const pulse = segmented ? intervals.filter((_, i) => !pauses[i]) : intervals;
  return clamp(1 - Math.sqrt(mean(pulse.map(gap => (gap / period - 1) ** 2))) * 3);
}

function trackedPulse(raw: import('./amt-protocol.js').RawSeconds) {
  if (raw.beat_source !== 'beat_this' || raw.beats_sec.length < 3 || raw.downbeats_sec.length < 2) return;
  const times = raw.beats_sec.map(({ time_sec }) => time_sec);
  const downbeats = raw.downbeats_sec.map(({ time_sec }) =>
    times.findIndex((time) => Math.abs(time - time_sec) < 0.025));
  if (downbeats.includes(-1)) return;
  const spans = downbeats.slice(1).map((beat, i) => beat - downbeats[i]);
  if (spans.some(span => span < 1)) return;
  const duple = spans.length >= 2 && spans.filter(span => span === 2).length / spans.length >= 0.6;
  if (!duple && spans.some(span => span !== spans[0])) return;
  const gaps = times.slice(1).map((time, i) => time - times[i]);
  if (gaps.some(gap => !Number.isFinite(gap) || gap <= 0)) return;
  const period = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
  const pulseTimes = [times[0]];
  // Collapse adjacent subdivisions only when they reunite at the prevailing
  // pulse. The majority of original intervals must already support that pulse.
  const directSupport = gaps.filter(gap => Math.abs(gap / period - 1) <= 0.2).length / gaps.length;
  if (directSupport < 0.6) return;
  const phaseTime = times[downbeats[0]];
  for (let i = 1; i < times.length; i++) {
    const previous = pulseTimes.at(-1)!;
    if (duple && times[i] !== phaseTime && times[i] - previous < period * 0.75 &&
        Math.abs((times[i + 1] - previous) / period - 1) <= 0.2) i++;
    pulseTimes.push(times[i]);
  }
  const intervals = pulseTimes.slice(1).map((time, i) => time - pulseTimes[i]);
  const confidence = pulseStability(intervals, period);
  if (confidence < 0.38) return;
  return { times: pulseTimes, pulses: duple ? 2 : spans[0], period, confidence, downbeat: pulseTimes.indexOf(phaseTime), duple };
}

export function trackedDupleMeter(raw: import('./amt-protocol.js').RawSeconds): AudioMeter | undefined {
  if (trackedPulse(raw)?.duple) return { numerator: 2, denominator: 4 };
}

export function gridFromTrackedBeats(raw: import('./amt-protocol.js').RawSeconds, origin: number,
  bpm: number, meter: { numerator: number; denominator: number }): BeatGrid | undefined {
  const tracked = trackedPulse(raw);
  if (!tracked) return;
  const { times, pulses, period, confidence, downbeat } = tracked;
  const quarterPerPulse = meter.numerator * 4 / meter.denominator / pulses;
  const grid = buildBeatGrid(origin, times, times.map(() => 1), bpm / quarterPerPulse, confidence, downbeat);
  // Use the tracked main pulse when a boundary itself falls across a fermata.
  const boundary = (seconds: number) => Math.max(period * 0.67, Math.min(period * 1.5, seconds));
  const scaled = { ...grid, beats: grid.beats.map((beat) => ({ ...beat, quarter: beat.quarter * quarterPerPulse })),
    anacrusisBeats: grid.anacrusisBeats * quarterPerPulse,
    secondsPerBeatBefore: boundary(grid.secondsPerBeatBefore) / quarterPerPulse,
    secondsPerBeatAfter: boundary(grid.secondsPerBeatAfter) / quarterPerPulse };
  if (hasReliableBeatGrid(scaled)) return scaled;
}

/** Maps elapsed source seconds to quarter-note beats relative to the analyzed range start. */
export function normalizedBeatMapper(bpm: number, grid?: BeatGrid): (elapsedSeconds: number) => number {
  if (!hasReliableBeatGrid(grid)) {
    return (seconds) => seconds * bpm / 60;
  }
  if (grid.source === 'manual') return (seconds) => seconds / grid.secondsPerBeatBefore;
  const first = grid.beats[0];
  const last = grid.beats[grid.beats.length - 1];
  const originQuarter = first.quarter + (grid.originSeconds - first.seconds) / grid.secondsPerBeatBefore;
  return (seconds) => {
    const time = seconds + grid.originSeconds;
    if (time <= first.seconds) return (time - grid.originSeconds) / grid.secondsPerBeatBefore;
    if (time >= last.seconds) return last.quarter + (time - last.seconds) / grid.secondsPerBeatAfter - originQuarter;
    let low = 0, high = grid.beats.length - 1;
    while (high - low > 1) {
      const mid = (high + low) >> 1;
      if (grid.beats[mid].seconds <= time) low = mid;
      else high = mid;
    }
    const a = grid.beats[low], b = grid.beats[high];
    return a.quarter + (time - a.seconds) / (b.seconds - a.seconds) * (b.quarter - a.quarter) - originQuarter;
  };
}

/** Invert the normalized beat grid for draft events generated on that grid. */
export function normalizedSecondsMapper(bpm: number, grid?: BeatGrid): (beat: number) => number {
  if (!hasReliableBeatGrid(grid)) return (beat) => beat * 60 / bpm;
  const first = grid.beats[0], last = grid.beats[grid.beats.length - 1];
  const originQuarter = first.quarter + (grid.originSeconds - first.seconds) / grid.secondsPerBeatBefore;
  return (beat) => {
    const quarter = beat + originQuarter;
    if (quarter <= first.quarter) return beat * grid.secondsPerBeatBefore;
    if (quarter >= last.quarter) return last.seconds - grid.originSeconds + (quarter - last.quarter) * grid.secondsPerBeatAfter;
    let low = 0, high = grid.beats.length - 1;
    while (high - low > 1) {
      const mid = (high + low) >> 1;
      if (grid.beats[mid].quarter <= quarter) low = mid;
      else high = mid;
    }
    const a = grid.beats[low], b = grid.beats[high];
    return a.seconds - grid.originSeconds + (quarter - a.quarter) / (b.quarter - a.quarter) * (b.seconds - a.seconds);
  };
}

function inferMeter(beats: number[], features: Features, hint?: AudioMeter) {
  const accents = beats.map((time) => {
    const i = Math.round(time * FPS);
    return Math.max(features.rms[i] ?? 0, features.rms[i + 1] ?? 0, features.rms[i + 2] ?? 0);
  });
  const accentMean = mean(accents);
  const score = (size: number) => {
    const phases = Array.from({ length: size }, (_, phase) => mean(accents.filter((_, i) => i % size === phase)));
    const phase = phases.indexOf(Math.max(...phases));
    const contrast = accentMean > 0 ? (phases[phase] - accentMean) / accentMean : 0;
    const within = phases.map((level, p) => mean(accents.filter((_, i) => i % size === p).map((x) => (x - level) ** 2)));
    const confidence = clamp(contrast) * clamp(1 - Math.sqrt(mean(within)) / Math.max(1e-8, accentMean));
    return { size, phase, confidence };
  };
  if (hint) {
    const quarters = hint.numerator * 4 / hint.denominator;
    return { meter: { status: 'estimated' as const, ...hint, source: 'hint' as const, confidence: 1 },
      phase: Number.isInteger(quarters) ? score(quarters).phase : 0 };
  }
  const possibilities = [4, 3, 2].map(score);
  const [four, , two] = possibilities;
  // Alternating accents also fit a four-beat template. Prefer two unless
  // a distinct four-beat accent gives that template materially more support.
  const ranked = possibilities.filter(({ size }) => size !== 4 || four.confidence - two.confidence >= 0.04);
  const [best, next] = ranked.sort((a, b) => b.confidence - a.confidence);
  if (beats.length < best.size * 3 || best.confidence < 0.1 || best.confidence - next.confidence < 0.04) {
    return { meter: unknown('insufficient_downbeat_evidence'), phase: 0 };
  }
  return { meter: { status: 'estimated' as const, numerator: best.size, denominator: 4,
    source: 'inferred' as const, confidence: round(best.confidence) }, phase: best.phase };
}

function pitchProfile(chroma: Float32Array, from: number, to: number): number[] {
  const profile = new Array<number>(12).fill(0);
  for (let t = from; t < to; t++) {
    let energy = 0;
    for (let p = 0; p < 12; p++) energy += chroma[t * 12 + p];
    if (energy < 1e-6) continue;
    for (let p = 0; p < 12; p++) profile[p] += chroma[t * 12 + p] / energy;
  }
  const sum = profile.reduce((a, b) => a + b, 0);
  return profile.map((value) => sum ? value / sum : 0);
}

function cadenceStrength(previous: string, root: number) {
  const dominant = AUDIO_PITCH_CLASSES[(root + 7) % 12];
  if (previous === dominant + '7' || previous === dominant + '9') return 1;
  if (previous === AUDIO_PITCH_CLASSES[(root + 11) % 12] + 'dim') return 0.8;
  return 0;
}

function inferKey(features: Features, nonSilent: boolean, duration: number, bars: BarFeatures[], chords: number[], confidences: number[]) {
  const profile = pitchProfile(features.chroma, 0, features.rms.length);
  const entropy = -profile.reduce((sum, x) => sum + (x > 0 ? x * Math.log(x) : 0), 0) / Math.log(12);
  if (!nonSilent || duration < 2 || features.tonality < 0.16 || entropy > 0.965) {
    return { ...unknown('atonal_or_percussive_only'), candidates: [] };
  }
  const candidates = AUDIO_PITCH_CLASSES.flatMap((tonic, root) => ([['major', MAJOR], ['minor', MINOR]] as const).map(([mode, template]) => {
    const average = mean(template);
    let dot = 0;
    let a2 = 0;
    let b2 = 0;
    for (let p = 0; p < 12; p++) {
      const a = profile[(p + root) % 12] - 1 / 12;
      const b = template[p] - average;
      dot += a * b;
      a2 += a * a;
      b2 += b * b;
    }
    return { root, tonic, mode, key_string: `${tonic} ${mode}`, score: round(dot / Math.sqrt(Math.max(1e-20, a2 * b2))) };
  })).sort((a, b) => b.score - a.score);
  const staticBest = candidates[0];
  if (staticBest.score >= 0.42) {
    const weights = CHORDS.map(() => 0);
    let coverage = 0;
    let count = 0;
    bars.forEach((bar, i) => {
      if (chords[i] === NO_CHORD || confidences[i] < 0.5) return;
      const length = bar.end - bar.start;
      weights[chords[i]] += length * confidences[i];
      coverage += length;
      count++;
    });
    const total = weights.reduce((sum, value) => sum + value, 0);
    if (count >= 3 && coverage >= duration * 0.5 && total > 0) {
      const qualityWeight = (root: number, minor: boolean) => CHORDS.reduce((sum, chord, i) =>
        sum + (chord.root === root && chord.suffix !== 'dim' && (chord.suffix === 'm' || chord.suffix === 'm7') === minor ? weights[i] : 0), 0);
      const evidence = (candidate: typeof staticBest) => {
        const minor = candidate.mode === 'minor';
        const tonic = qualityWeight(candidate.root, minor);
        const subdominant = qualityWeight((candidate.root + 5) % 12, minor);
        // A major dominant is compatible with both major and harmonic minor.
        const dominant = qualityWeight((candidate.root + 7) % 12, false) +
          (minor ? qualityWeight((candidate.root + 7) % 12, true) : 0);
        const contrary = qualityWeight(candidate.root, !minor) + qualityWeight((candidate.root + 5) % 12, !minor);
        return { support: (tonic + 0.75 * subdominant + 0.25 * dominant) / total,
          clear: tonic >= total * 0.15 && subdominant >= total * 0.1 && contrary <= (tonic + subdominant) * 0.25 };
      };
      const initial = evidence(staticBest);
      // Restrict the correction to close parallel/relative keys. Strong chroma
      // decisions and clips without clear tonic/subdominant evidence stay intact.
      const alternatives = candidates.filter((candidate) => {
        const relative = staticBest.mode === 'major' ? (staticBest.root + 9) % 12 : (staticBest.root + 3) % 12;
        if (candidate.mode === staticBest.mode || (candidate.root !== staticBest.root && candidate.root !== relative) ||
            staticBest.score - candidate.score > 0.15) return false;
        const other = evidence(candidate);
        return other.clear && other.support - initial.support >= 0.2;
      });
      const adjusted = [staticBest, ...alternatives].map((candidate) => ({ ...candidate,
        score: round(clamp(candidate.score + 0.25 * evidence(candidate).support)) })).sort((a, b) => b.score - a.score);
      if (adjusted[0].key_string !== staticBest.key_string) {
        for (const candidate of candidates) {
          const fused = adjusted.find(({ key_string }) => key_string === candidate.key_string);
          if (fused) candidate.score = fused.score;
        }
        candidates.sort((a, b) => b.score - a.score);
      }
    }
  }
  // Repeated resolutions can distinguish a tonic from its dominant in a
  // mixed-key excerpt even when individual bar-level chords are uncertain.
  const resolutions = new Map<string, { count: number; strength: number }>();
  chords.forEach((index, i) => {
    const tonic = CHORDS[index];
    const dominant = CHORDS[chords[i - 1]];
    if (!tonic || !dominant || (tonic.suffix !== '' && tonic.suffix !== 'm')) return;
    const evidence = Math.min(confidences[i], confidences[i - 1]);
    const strength = cadenceStrength(dominant.label, tonic.root);
    if (evidence < 0.2 || !strength) return;
    const match = resolutions.get(tonic.label) ?? { count: 0, strength: 0 };
    resolutions.set(tonic.label, { count: match.count + 1, strength: match.strength + evidence * strength });
  });
  const leader = candidates[0].score;
  for (const candidate of candidates) {
    const resolution = resolutions.get(candidate.tonic + (candidate.mode === 'minor' ? 'm' : ''));
    if (resolution && resolution.count >= 2 && candidate.score >= Math.max(0.42, leader - 0.15)) {
      candidate.score = round(clamp(candidate.score + Math.min(0.1, 0.12 * resolution.strength)));
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const [best, second] = candidates;
  const top = candidates.slice(0, 3).map(({ tonic, mode, key_string, score }) => ({ tonic, mode, key_string, score }));
  if (best.score < 0.42) return { ...unknown('weak_tonal_evidence'), candidates: top };
  return { status: 'estimated' as const, tonic: best.tonic, mode: best.mode, key_string: best.key_string,
    confidence: round(clamp(0.7 * best.score + 1.2 * (best.score - second.score))), candidates: top };
}

function inferGroove(beats: number[], peaks: number[], percussive: number) {
  if (beats.length < 4) return unknown('insufficient_rhythmic_pulse');
  const offbeats: number[] = [];
  let beat = 0;
  let displaced = 0;
  let count = 0;
  for (const peak of peaks) {
    const time = peak / FPS;
    while (beat + 1 < beats.length && time >= beats[beat + 1]) beat++;
    if (beat + 1 >= beats.length || time < beats[beat]) continue;
    const phase = (time - beats[beat]) / (beats[beat + 1] - beats[beat]);
    if (phase >= 0.33 && phase <= 0.8) offbeats.push(phase);
    if (phase > 0.16 && phase < 0.86) displaced++;
    count++;
  }
  if (offbeats.length < 3) return unknown('insufficient_subdivision_evidence');
  offbeats.sort((a, b) => a - b);
  const median = offbeats[offbeats.length >> 1];
  const spread = mean(offbeats.map((phase) => Math.abs(phase - median)));
  if (spread > 0.15) return unknown('inconsistent_subdivision_evidence');
  return { status: 'estimated' as const, swing_offset: round(Math.abs(median - 0.5) < 0.045 ? 0 : median - 0.5),
    syncopation: round(clamp(displaced / Math.max(1, count))),
    onset_density_per_beat: round(count / (beats.length - 1)), percussive_strength: round(clamp(percussive)),
    confidence: round(clamp(1 - spread * 4)) };
}

const CHORDS = AUDIO_PITCH_CLASSES.flatMap((note, root) =>
  ([['', [0, 4, 7]], ['m', [0, 3, 7]], ['7', [0, 4, 7, 10]],
    ['maj7', [0, 4, 7, 11]], ['m7', [0, 3, 7, 10]], ['dim', [0, 3, 6]]] as const).map(([suffix, intervals]) => ({
    root, suffix, intervals, label: note + suffix, pitches: intervals.map((interval) => (root + interval) % 12),
  })));
const ABSOLUTE_CHORDS = new Map(CHORDS.map((chord) => [chord.label, chord]));
export function findAudioChord(label: string) {
  return ABSOLUTE_CHORDS.get(label) ?? EXTENDED_CHORDS.get(label);
}

const NO_CHORD = CHORDS.length;
interface BarFeatures {
  start: number;
  end: number;
  profile: number[];
  bands: number[];
  energy: number;
  perc: number;
  scores: number[];
}

function aggregateBars(features: Features, starts: number[], duration: number, tonal: boolean): BarFeatures[] {
  return starts.map((start, index) => {
    const end = starts[index + 1] ?? duration;
    const from = Math.floor(start * FPS);
    const to = Math.min(features.rms.length, Math.max(from + 1, Math.floor(end * FPS)));
    const profile = pitchProfile(features.chroma, from, to);
    const bass = pitchProfile(features.bass, from, to);
    const energy = mean(features.rms.subarray(from, to));
    const bands = Array.from({ length: 5 }, (_, b) => {
      let sum = 0;
      for (let t = from; t < to; t++) sum += features.bands[t * 5 + b];
      return sum / (to - from);
    });
    const perc = mean(features.perc.subarray(from, to)) / Math.max(1e-8, mean(features.flux.subarray(from, to)));
    const scores = CHORDS.map(({ root, pitches, suffix }) => {
      if (!tonal || energy < 1e-5) return 0;
      const capture = pitches.reduce((sum, pitch) => sum + profile[pitch], 0);
      const missingTone = Math.max(0, 0.12 - profile[pitches[1]]) + Math.max(0, 0.08 - profile[pitches[2]]);
      return capture + bass[root] * 0.22 + profile[root] * 0.17 - missingTone * 2 -
        (pitches.length === 4 ? (suffix === '7' ? 0.06 : 0.09) + Math.max(0, 0.08 - profile[pitches[3]]) : 0);
    });
    scores.push(0.56);
    return { start, end, profile, bands, energy, perc, scores };
  });
}

function smoothChords(bars: BarFeatures[]) {
  const traces: Uint8Array[] = [];
  let prior = new Float64Array(NO_CHORD + 1);
  for (const bar of bars) {
    const trace = new Uint8Array(prior.length);
    const scores = new Float64Array(prior.length);
    let best = 0;
    for (let i = 1; i < prior.length; i++) if (prior[i] > prior[best]) best = i;
    for (let i = 0; i < scores.length; i++) {
      const stay = prior[i] >= prior[best] - 0.09;
      trace[i] = stay ? i : best;
      scores[i] = bar.scores[i] + prior[trace[i]] - (stay ? 0 : 0.09);
    }
    prior = scores;
    traces.push(trace);
  }
  let chord = prior.indexOf(Math.max(...prior));
  const result = new Array<number>(bars.length);
  for (let i = bars.length - 1; i >= 0; i--) { result[i] = chord; chord = traces[i][chord]; }
  return result;
}

function chordConfidence(bar: BarFeatures, chord: number): number {
  if (chord === NO_CHORD) return 0;
  const score = bar.scores[chord];
  const competitor = Math.max(...bar.scores.filter((_, i) => i !== chord));
  return round(clamp((score - 0.5) * 0.9 + Math.max(0, score - competitor)));
}

export function audioChordRomanNumeral(chord: NonNullable<ReturnType<typeof findAudioChord>>, tonic: string): string {
  const degree = ['I', 'bII', 'II', 'bIII', 'III', 'IV', 'bV', 'V', 'bVI', 'VI', 'bVII', 'VII'];
  const roman = degree[(chord.root - AUDIO_PITCH_CLASSES.indexOf(tonic) + 12) % 12];
  if (chord.suffix === 'maj7') return roman + 'maj7';
  if (chord.suffix === 'm7') return roman.toLowerCase() + '7';
  return chord.suffix === 'm' ? roman.toLowerCase() : roman + chord.suffix;
}

function similarity(a: BarFeatures, b: BarFeatures, energyScale: number) {
  const distance = (x: number[], y: number[]) => x.reduce((sum, value, i) => sum + Math.abs(value - y[i]), 0);
  return 1 - clamp(0.22 * distance(a.profile, b.profile) + 0.18 * distance(a.bands, b.bands) +
    0.43 * Math.abs(a.energy - b.energy) / energyScale + 0.17 * Math.abs(a.perc - b.perc));
}

function segmentBars(bars: BarFeatures[], sourceStart: number, chords: number[]) {
  const radius = 4;
  if (bars.length < radius) return [];
  const energyScale = Math.max(1e-8, ...bars.map((bar) => bar.energy));
  const novelty = new Float32Array(bars.length);
  // This computes the diagonal strip of the SSM used by the checkerboard kernel.
  for (let i = radius; i <= bars.length - radius; i++) {
    let score = 0;
    for (let a = -radius; a < radius; a++) for (let b = -radius; b < radius; b++) {
      const weight = (a < 0) === (b < 0) ? 1 : -1;
      score += weight * similarity(bars[i + a], bars[i + b], energyScale);
    }
    novelty[i] = score / (2 * radius * radius);
  }
  const candidates = [...novelty.keys()].filter((i) =>
    novelty[i] >= 0.08 && novelty[i] > (novelty[i - 1] ?? 0) && novelty[i] >= (novelty[i + 1] ?? 0));
  const boundaries = [0, bars.length];
  for (const i of candidates.sort((a, b) => novelty[b] - novelty[a])) {
    if (boundaries.every((boundary) => Math.abs(boundary - i) >= radius)) boundaries.push(i);
  }
  boundaries.sort((a, b) => a - b);
  const groupCentroids: BarFeatures[] = [];
  const averageEnergy = mean(bars.map((bar) => bar.energy));
  return boundaries.slice(0, -1).map((start, i) => {
    const end = boundaries[i + 1];
    const slice = bars.slice(start, end);
    const centroid: BarFeatures = {
      start: bars[start].start, end: bars[end - 1].end,
      profile: slice[0].profile.map((_, p) => mean(slice.map((bar) => bar.profile[p]))),
      bands: slice[0].bands.map((_, b) => mean(slice.map((bar) => bar.bands[b]))),
      energy: mean(slice.map((bar) => bar.energy)), perc: mean(slice.map((bar) => bar.perc)), scores: [],
    };
    let group = groupCentroids.findIndex((previous) => similarity(centroid, previous, energyScale) >= 0.86);
    if (group === -1) { group = groupCentroids.length; groupCentroids.push(centroid); }
    const relative = centroid.energy / Math.max(1e-8, averageEnergy);
    const role = relative > 1.18 ? 'higher_energy' : relative < 0.82 ? 'lower_energy' : 'undetermined';
    return {
      start_bar: start, end_bar: end, start_seconds: round(sourceStart + centroid.start), end_seconds: round(sourceStart + centroid.end),
      energy: round(clamp(centroid.energy / energyScale)), similarity_group: group, role_hint: role,
      boundary_confidence: i === 0 ? 1 : round(clamp(novelty[start] * 2)),
      role_confidence: round(clamp(Math.abs(relative - 1) * 0.65)),
      representative_chords: [...new Set(chords.slice(start, end).filter((chord) => chord !== NO_CHORD))].slice(0, 8)
        .map((chord) => CHORDS[chord].label),
    };
  });
}

function audioReport(audio: IngestedAudio, options: AudioReadingOptions, features: Features) {
  const duration = audio.mono.length / RATE;
  const start = audio.range.start;
  const totalFlux = mean(features.flux);
  const percussive = mean(features.perc) / Math.max(1e-8, totalFlux);
  const { tempo, beats, peaks, beatConfidence } = inferTempo(features.flux, duration, audio.facts.non_silent, options.bpm_hint);
  const fixed = options.calibrated_bar_grid;
  const { meter, phase } = inferMeter(beats, features, fixed?.meter ?? options.meter_hint);
  const groove = inferGroove(beats, peaks, percussive);
  const beatsPerBar = meter.status === 'estimated' ? meter.numerator * 4 / meter.denominator : 4;
  const downbeat = fixed?.downbeat_seconds ?? start;
  const gridStart = downbeat - start;
  let beatGrid = !fixed && tempo.status === 'estimated' && beatConfidence
    ? buildBeatGrid(start, beats, beatConfidence, tempo.bpm, tempo.confidence, phase) : undefined;
  if (fixed) {
    const secondsPerBeat = 60 / fixed.bpm;
    const step = 4 / fixed.meter.denominator;
    const count = Math.max(1, Math.ceil((duration - gridStart) / (secondsPerBeat * step)));
    beatGrid = {
      source: 'manual', originSeconds: start, anacrusisBeats: gridStart / secondsPerBeat, confidence: 1,
      secondsPerBeatBefore: secondsPerBeat, secondsPerBeatAfter: secondsPerBeat,
      beats: Array.from({ length: count }, (_, index) => ({
        seconds: downbeat + index * step * secondsPerBeat, quarter: index * step, confidence: 1, observed: false,
      })),
    };
  }
  const secondsPerBar = fixed ? 60 / fixed.bpm * beatsPerBar : undefined;
  const starts: number[] = [];
  if (secondsPerBar && audio.facts.non_silent) {
    const count = Math.max(0, Math.floor((duration - gridStart) / secondsPerBar + 1e-9));
    for (let bar = 0; bar < count; bar++) starts.push(gridStart + bar * secondsPerBar);
  } else if (!fixed) {
    for (let pulse = phase; pulse < beats.length; pulse += beatsPerBar) {
      const index = Math.floor(pulse);
      const from = beats[index];
      const to = beats[index + 1] ?? duration;
      starts.push(from + (pulse - index) * (to - from));
    }
  }
  const barEnd = secondsPerBar ? Math.min(duration, gridStart + starts.length * secondsPerBar) : duration;
  // A downbeat sensed a frame or two into the clip belongs to the first bar.
  if (!fixed && starts[0] < 0.12) starts[0] = 0;
  const barFeatures = aggregateBars(features, starts, barEnd, features.tonality > 0.16);
  const chordPath = smoothChords(barFeatures);
  const confidences = barFeatures.map((bar, i) => chordConfidence(bar, chordPath[i]));
  const key = inferKey(features, audio.facts.non_silent, duration, barFeatures, chordPath, confidences);
  const sections = segmentBars(barFeatures, start, chordPath);
  const originalBars = barFeatures.map((bar, i) => {
    const chord = CHORDS[chordPath[i]];
    const confidence = confidences[i];
    return {
      index: i, start_seconds: round(start + bar.start), end_seconds: round(start + bar.end),
      chord: chord?.label ?? 'N', confidence, energy: round(bar.energy),
      ...(chord && key.status === 'estimated' && key.confidence >= 0.5 && confidence >= 0.4
        ? { roman_numeral: audioChordRomanNumeral(chord, key.tonic) } : {}),
    };
  });
  const bars = originalBars.slice(0, 256);
  const warnings: string[] = [];
  if (tempo.status === 'unknown') warnings.push(tempo.abstain_reason);
  if (fixed) warnings.push('fixed_bar_grid_from_calibration');
  if (meter.status === 'unknown') warnings.push('meter_unknown_default_four_beat_bar_grid');
  if (key.status === 'unknown') warnings.push(key.abstain_reason);
  else if (key.confidence < 0.55) warnings.push('ambiguous_key_candidates');
  if (groove.status === 'unknown') warnings.push(groove.abstain_reason);
  if (!sections.length) warnings.push('insufficient_bars_for_section_analysis');
  if (!audio.facts.non_silent) warnings.push('silent_audio');
  if (!audio.source_duration_seconds) warnings.push('source_duration_unknown');

  const range = { start: audio.range.start, end: audio.range.end };
  const sha256 = audio.sha256;
  const reportTempo = tempo.status === 'estimated' ? {
    ...tempo, beat_offset_seconds: round(start + tempo.beat_offset_seconds),
    beat_times_summary: {
      first_seconds: round(start + tempo.beat_times_summary.first_seconds),
      last_seconds: round(start + tempo.beat_times_summary.last_seconds),
      median_interval_seconds: tempo.beat_times_summary.median_interval_seconds,
      anchors_seconds: tempo.beat_times_summary.anchors_seconds.map((second) => round(start + second)),
    },
  } : tempo;
  const analyzerVersion = fixed ? VERSION + '+manual-grid' : VERSION;
  const report = {
    report_kind: 'audio_reading' as const, schema_version: 1 as const, analyzer_version: analyzerVersion, human_audition_required: true as const,
    sha256, audio_id: sha256.slice(0, 16),
    reading_key: [sha256, range.start, range.end, options.bpm_hint ?? '',
      options.meter_hint ? `${options.meter_hint.numerator}/${options.meter_hint.denominator}` : '', analyzerVersion,
      ...(fixed ? [fixed.bpm, `${fixed.meter.numerator}/${fixed.meter.denominator}`, downbeat] : [])].join(':'),
    source_ref: audio.source_ref, source_format: audio.format,
    source_duration_seconds: audio.source_duration_seconds, analyzed_range_seconds: range,
    truncated: audio.truncated, ...(audio.truncation_reason ? { truncation_reason: audio.truncation_reason } : {}),
    facts: {
      evidence_layer: 'fact' as const, source_sample_rate: audio.sample_rate, source_channels: audio.channels,
      analysis_sample_rate: RATE, physical_statistics_basis: audio.format === 'wav' ? 'source_pcm' as const : 'decoded_pcm' as const,
      peak_dbfs: round(audio.facts.peak_dbfs), rms_dbfs: round(audio.facts.rms_dbfs),
      approx_lufs_estimate: round(audio.facts.approx_lufs_estimate), crest_factor_db: round(audio.facts.crest_factor_db),
      dynamic_range_db: round(audio.facts.dynamic_range_db), stereo_width: round(audio.facts.stereo_width),
      stereo_balance_db: round(audio.facts.stereo_balance_db), non_silent: audio.facts.non_silent, has_clipping: audio.facts.has_clipping,
      band_energy_ratios: Array.from({ length: 5 }, (_, band) => {
        let total = 0;
        let weight = 0;
        for (let t = 0; t < features.rms.length; t++) {
          const energy = features.rms[t] ** 2;
          total += features.bands[t * 5 + band] * energy;
          weight += energy;
        }
        return round(total / Math.max(1e-20, weight));
      }),
      spectral_centroid_hz: round(mean(features.centroid)), percussive_energy_ratio: round(clamp(percussive)),
    },
    musical: {
      evidence_layer: 'inferred' as const, tempo: reportTempo, meter, key, groove, sections,
      sections_status: sections.length ? 'estimated' as const : 'unknown' as const,
      ...(!sections.length ? { sections_abstain_reason: 'insufficient_bars_for_section_analysis' as const } : {}),
      ...(options.detail_level !== 'compact' ? { bars,
        ...(barFeatures.length > bars.length ? { bars_omitted_count: barFeatures.length - bars.length } : {}) } : {}),
      low_confidence_warnings: [...new Set(warnings)],
    },
    transcription: { status: 'not_requested' as const, available_providers: [] as string[] },
  };
  return { report, beatGrid, originalBars };
}

export type AudioReadingReport = ReturnType<typeof audioReport>['report'];

export async function readAudioWithBeatGrid(audio: IngestedAudio, options: AudioReadingOptions = {}) {
  checkAbort(options.signal);
  const features = await extractFeatures(audio.mono, options.signal);
  checkAbort(options.signal);
  return audioReport(audio, options, features);
}

export async function readAudio(audio: IngestedAudio, options: AudioReadingOptions = {}): Promise<AudioReadingReport> {
  return (await readAudioWithBeatGrid(audio, options)).report;
}

const HARMONIC_QUALITIES = [
  ['maj', '', [0, 4, 7]], ['min', 'm', [0, 3, 7]], ['dim', 'dim', [0, 3, 6]],
  ['aug', 'aug', [0, 4, 8]], ['sus2', 'sus2', [0, 2, 7]], ['sus4', 'sus4', [0, 5, 7]],
  ['7', '7', [0, 4, 7, 10]], ['maj7', 'maj7', [0, 4, 7, 11]], ['min7', 'm7', [0, 3, 7, 10]],
  ['m7b5', 'm7b5', [0, 3, 6, 10]], ['add9', 'add9', [0, 4, 7, 2]],
  ['add9', '9', [0, 4, 7, 10, 2]],
] as const;
const HARMONIC_TEMPLATES = AUDIO_PITCH_CLASSES.flatMap((tonic, root) =>
  HARMONIC_QUALITIES.map(([quality, suffix, intervals]) => ({
    root, quality, suffix, intervals, label: tonic + suffix, tones: intervals.map((interval) => (root + interval) % 12),
  })));
const EXTENDED_CHORDS = new Map(HARMONIC_TEMPLATES.map((chord) => [chord.label, chord]));

const MODE_SCALES = {
  ionian: [0, 2, 4, 5, 7, 9, 11], aeolian: [0, 2, 3, 5, 7, 8, 10],
  harmonic_minor: [0, 2, 3, 5, 7, 8, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10], mixolydian: [0, 2, 4, 5, 7, 9, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11], phrygian: [0, 1, 3, 5, 7, 8, 10],
  major_pentatonic: [0, 2, 4, 7, 9], minor_pentatonic: [0, 3, 5, 7, 10],
} as const;

export function rankAudioModes(profile: readonly number[],
  chords: readonly { chord: string; confidence: number }[] = []) {
  if (profile.filter((energy) => energy > 0).length < 3) return [];
  const center = mean(profile);
  const cadences = new Map<string, number>();
  chords.forEach(({ chord, confidence }, i) => {
    if (!i || confidence < 0.5 || chords[i - 1].confidence < 0.5) return;
    const tonic = EXTENDED_CHORDS.get(chord);
    if (tonic?.quality !== 'min' && tonic?.quality !== 'maj') return;
    const strength = cadenceStrength(chords[i - 1].chord, tonic.root);
    if (strength) cadences.set(chord, (cadences.get(chord) ?? 0) + strength);
  });
  return AUDIO_PITCH_CLASSES.flatMap((tonic, root) => Object.entries(MODE_SCALES).map(([mode, scale]) => {
    const template = AUDIO_PITCH_CLASSES.map((_, pitch) => {
      const interval = (pitch - root + 12) % 12;
      return interval === 0 ? 1.4 : (scale as readonly number[]).includes(interval) ? 1 : 0;
    });
    const average = mean(template);
    let dot = 0, energy = 0, norm = 0;
    for (let i = 0; i < 12; i++) {
      const a = profile[i] - center, b = template[i] - average;
      dot += a * b;
      energy += a * a;
      norm += b * b;
    }
    const cadence = mode === 'harmonic_minor' ? cadences.get(tonic + 'm') : mode === 'ionian' ? cadences.get(tonic) : undefined;
    const boost = Math.min(0.12, 0.035 * (cadence ?? 0));
    return { tonic, mode, score: round(Math.min(1, dot / Math.sqrt(Math.max(1e-20, energy * norm)) + boost)),
      evidence_layer: 'fact' as const };
  })).sort((a, b) => b.score - a.score);
}

/** Use simultaneous pitch evidence from separated stems; a bass line alone cannot imply a chord. */
export function analyzeHarmonicStems(tracks: import('./amt-protocol.js').RawSeconds['tracks'],
  beatSeconds: readonly number[], duration: number) {
  const stems = tracks.filter(({ stem_name }) => ['piano', 'guitar', 'other', 'bass'].includes(stem_name ?? ''));
  if (!stems.length) return undefined;
  const boundaries = [...new Set([0, ...beatSeconds.filter((time) => time > 0 && time < duration), duration])].sort((a, b) => a - b);
  const notes = stems.flatMap(({ notes }) => notes).sort((a, b) => a.start_sec - b.start_sec);
  const total = Array<number>(12).fill(0);
  if (beatSeconds.length < 2) {
    for (const note of notes) total[note.pitch % 12] += note.duration_sec;
    return { schema_version: 1 as const, evidence_layer: 'fact' as const, chords: [], mode_candidates: rankAudioModes(total) };
  }
  let active: typeof notes = [];
  let cursor = 0;
  const chords = boundaries.slice(0, -1).map((start_sec, index) => {
    const end_sec = boundaries[index + 1];
    const profile = Array<number>(12).fill(0);
    const bass = Array<number>(12).fill(0);
    for (let frame = 0; frame < 8; frame++) {
      const time = start_sec + (end_sec - start_sec) * (frame + 0.5) / 8;
      while (cursor < notes.length && notes[cursor].start_sec <= time) active.push(notes[cursor++]);
      active = active.filter((note) => note.start_sec + note.duration_sec > time);
      const pitches = new Set(active.map(({ pitch }) => pitch % 12));
      for (const pitch of pitches) total[pitch] += (end_sec - start_sec) / 8;
      if (pitches.size < 3) continue;
      for (const pitch of pitches) profile[pitch]++;
      bass[active.reduce((lowest, note) => Math.min(lowest, note.pitch), 128) % 12]++;
    }
    const sum = profile.reduce((a, b) => a + b, 0);
    const ranked = HARMONIC_TEMPLATES.flatMap((template) => {
      if (template.tones.some((pitch) => profile[pitch] < 2)) return [];
      const capture = template.tones.reduce((acc, pitch) => acc + profile[pitch], 0) / sum;
      if (capture < 0.8) return [];
      return [{ template, score: capture + bass[template.root] / 40 }];
    }).sort((a, b) => b.score - a.score);
    const best = ranked[0];
    return { start_sec, end_sec, chord: best?.template.label ?? 'N', quality: best?.template.quality ?? 'none',
      confidence: best ? round(Math.min(1, best.score) * (ranked[1] && best.score - ranked[1].score < 0.02 ? 0.7 : 1)) : 0 };
  });
  return { schema_version: 1 as const, evidence_layer: 'fact' as const, chords, mode_candidates: rankAudioModes(total, chords) };
}
