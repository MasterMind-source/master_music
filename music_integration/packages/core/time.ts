import { assertFiniteRange, Timeline } from './contracts.js';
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
  start_seconds?: number;
  end_seconds?: number;
};
export function rangeToSamples(t: Timeline, range: Range) {
  const beat = (bars?: number, beats?: number, seconds = 0) =>
    beats ??
    (bars === undefined ? secondsBeat(t, seconds) : barsToBeats(t, bars));
  const start_beat = beat(
    range.start_bar,
    range.start_beat,
    range.start_seconds,
  );
  const end_beat = beat(range.end_bar, range.end_beat, range.end_seconds);
  const start_samples = secondsToSamples(
    range.start_seconds ?? beatsToSeconds(t, start_beat),
    t.sample_rate,
  );
  const end_samples = secondsToSamples(
    range.end_seconds ?? beatsToSeconds(t, end_beat),
    t.sample_rate,
  );
  if (end_samples <= start_samples) throw new Error('invalid_half_open_range');
  return { start_samples, end_samples, start_beat, end_beat };
}

/** Keep the existing MIDI release allowance and include the last audio frame. */
export function defaultExportRange(t: Timeline, tracks: ReadonlyArray<{
  beat_range?: { end: number } | null; sample_range?: { end: number } | null;
}>) {
  let beatEnd = 4, sampleEnd = 0;
  for (const track of tracks) {
    beatEnd = Math.max(beatEnd, track.beat_range?.end ?? 0);
    sampleEnd = Math.max(sampleEnd, track.sample_range?.end ?? 0);
  }
  return { start_samples: 0, end_samples: Math.max(sampleEnd, beatsToSamples(t, beatEnd + 2)) };
}
