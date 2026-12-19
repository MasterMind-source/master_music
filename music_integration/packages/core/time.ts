import { assertFiniteRange, IntegrationError, Timeline } from './contracts.js';
import { barBeat, beatSeconds, secondsBeat } from './transport.js';

export const SAMPLE_RATE = 48000;

export function validateTimeline(t: Partial<Timeline>): Timeline {
  const {
    bpm = 120,
    numerator = 4,
    denominator = 4,
    sample_rate = SAMPLE_RATE,
  } = t;
  assertFiniteRange(bpm, 'bpm', 1, 1000);
  if (!Number.isInteger(numerator) || numerator < 1 || numerator > 64)
    throw new Error('invalid_numerator');
  if (!Number.isInteger(denominator) || denominator < 1 || denominator > 64)
    throw new Error('invalid_denominator');
  assertFiniteRange(sample_rate, 'sample_rate', 8000, 192000);
  return {
    bpm,
    numerator,
    denominator,
    sample_rate,
    ...(t.tempo_map?.length ? { tempo_map: t.tempo_map } : {}),
    ...(t.meter_map?.length ? { meter_map: t.meter_map } : {}),
  };
}

export function beatsPerBar(t: Timeline) {
  return (t.numerator * 4) / t.denominator;
}
export function barsToBeats(t: Timeline, bars: number) {
  assertFiniteRange(bars, 'bars', 0, 1e9);
  return barBeat(t, bars);
}
export function beatsToSeconds(t: Timeline, beats: number) {
  assertFiniteRange(beats, 'beats', 0, 1e12);
  return beatSeconds(t, beats);
}
export function secondsToSamples(seconds: number, sampleRate = SAMPLE_RATE) {
  assertFiniteRange(seconds, 'seconds', 0, 1e12);
  return Math.round(seconds * sampleRate);
}
export function beatsToSamples(t: Timeline, beats: number) {
  return secondsToSamples(beatsToSeconds(t, beats), t.sample_rate);
}
export function barsToSamples(t: Timeline, bars: number) {
  return beatsToSamples(t, barsToBeats(t, bars));
}

type Range = {
  start_bar?: number;
  end_bar?: number;
  start_beat?: number;
  end_beat?: number;
  start_sec?: number;
  end_sec?: number;
  start_seconds?: number;
  end_seconds?: number;
};
// Check the raw request before Zod can strip a boundary. Seek and audio windows
// may be open-ended, but an interval must always use exactly one unit.
export function rangeUnit(range: Range, paired = false) {
  const units = (['bar', 'beat', 'seconds', 'sec'] as const).filter(unit =>
    range[`start_${unit}`] !== undefined || range[`end_${unit}`] !== undefined);
  if (units.length > 1) throw new IntegrationError('invalid_input', 'mixed_time_units');
  const unit = units[0];
  if (paired) {
    const start = unit && range[`start_${unit}`];
    const end = unit && range[`end_${unit}`];
    if (start === undefined || end === undefined || !Number.isFinite(start) || !Number.isFinite(end) ||
        start < 0 || end <= start) throw new IntegrationError('invalid_input', 'invalid_half_open_range');
  }
  return unit;
}

export function rangeToSamples(t: Timeline, range: Range) {
  const unit = rangeUnit(range, true)!;
  const start = range[`start_${unit}`]!;
  const end = range[`end_${unit}`]!;
  const beat = (value: number) => unit === 'beat' ? value :
    unit === 'bar' ? barsToBeats(t, value) : secondsBeat(t, value);
  const start_beat = beat(start);
  const end_beat = beat(end);
  const samples = (value: number, beats: number) => unit === 'seconds' || unit === 'sec'
    ? secondsToSamples(value, t.sample_rate) : beatsToSamples(t, beats);
  const start_samples = samples(start, start_beat);
  const end_samples = samples(end, end_beat);
  if (end_samples <= start_samples) throw new IntegrationError('invalid_input', 'invalid_half_open_range');
  return { start_samples, end_samples, start_beat, end_beat };
}

/** Explicit common stem window. Whole Master exports delegate to the engine. */
export function defaultExportRange(t: Timeline, tracks: ReadonlyArray<{
  beat_range?: { end: number } | null; clip_end_beat?: number; sample_range?: { end: number } | null;
}>) {
  let beatEnd = 0, sampleEnd = 2 * t.sample_rate;
  for (const track of tracks) {
    beatEnd = Math.max(beatEnd, track.beat_range?.end ?? 0, track.clip_end_beat ?? 0);
    sampleEnd = Math.max(sampleEnd, track.sample_range?.end ?? 0);
  }
  return { start_samples: 0, end_samples: Math.max(sampleEnd, beatsToSamples(t, beatEnd)) };
}
