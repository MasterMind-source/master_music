import { hasReliableBeatGrid, type BeatGrid } from './audio-reader.js';
import { beatSeconds, secondsBeat } from './transport.js';
import { IntegrationError, type Timeline } from './contracts.js';
import type { RawSeconds } from './amt-protocol.js';

const MAX_POINTS = 128;
const boundedBpm = (bpm: number) => Math.min(1000, Math.max(1, bpm));

/** Grid positions are quarter notes, including in compound meter. */
export function compressTempoMap(grid: BeatGrid, bpm: number, insertBeat = 0): NonNullable<Timeline['tempo_map']> {
  if (!Number.isFinite(bpm) || bpm < 1 || bpm > 1000) throw new IntegrationError('invalid_input', 'invalid_bpm');
  const points = [{ beat: 0, bpm }];
  if (grid.source === 'manual' || !hasReliableBeatGrid(grid)) return points;
  const anchors = grid.beats.filter((point) => point.seconds >= grid.originSeconds);
  if (anchors.length < 2) return points;
  const stride = Math.ceil((anchors.length - 1) / (MAX_POINTS - 1));
  let beat = insertBeat + (anchors[0].seconds - grid.originSeconds) * bpm / 60;
  for (let i = 0; i < anchors.length - 1; i += stride) {
    const first = anchors[i];
    const last = anchors[Math.min(i + stride, anchors.length - 1)];
    const seconds = last.seconds - first.seconds;
    const localBpm = boundedBpm(60 * (last.quarter - first.quarter) / seconds);
    if (beat === 0) points[0].bpm = localBpm;
    else if (Math.abs(localBpm - points.at(-1)!.bpm) > 1e-8) points.push({ beat, bpm: localBpm });
    beat += seconds * points.at(-1)!.bpm / 60;
  }
  return points;
}

export function timelineSecondsMapper(timeline: Timeline, insertBeat: number) {
  const origin = beatSeconds(timeline, insertBeat);
  return (seconds: number) => seconds === 0 ? insertBeat : secondsBeat(timeline, origin + seconds);
}

export function planTranscriptionImport(raw: RawSeconds, target: Timeline, options: {
  emptyLite: boolean; useTempoMap?: boolean; insertBeat: number; grid?: BeatGrid;
  bpm: number; meter: Pick<Timeline, 'numerator' | 'denominator'>; originSeconds: number;
  sections: readonly { start_seconds: number; end_seconds: number }[];
}) {
  const { grid, insertBeat, originSeconds } = options;
  const bpm = options.bpm;
  const timeline = options.emptyLite && options.useTempoMap && hasReliableBeatGrid(grid)
    ? { ...target, ...(target.meter_map?.length ? {} : options.meter), bpm, tempo_map: compressTempoMap(grid, bpm, insertBeat) }
    : undefined;
  const map = timelineSecondsMapper(timeline ?? target, insertBeat);
  return {
    timeline,
    tracks: raw.tracks.filter((track) => track.notes.length).map((track) => ({
      name: track.name,
      channel: track.channel,
      notes: track.notes.map(({ start_sec, duration_sec, pitch, velocity }) => ({
        start: map(start_sec), length: map(start_sec + duration_sec) - map(start_sec), pitch, velocity,
      })),
      cc: (track.cc ?? []).map(({ time_sec, ...event }) => ({ ...event, beat: map(time_sec) })),
      pitch_bend: (track.pitch_bend ?? []).map(({ time_sec, ...event }) => ({ ...event, beat: map(time_sec) })),
    })),
    sections: options.sections.map(({ start_seconds, end_seconds }) => ({
      start_beat: map(Math.max(0, start_seconds - originSeconds)),
      end_beat: map(Math.max(0, end_seconds - originSeconds)),
    })),
    ...(timeline ? { midi_export: 'single_tempo_source_preview' as const,
      warnings: ['Project events use the compressed tempo map. The MIDI preview uses one source tempo and does not encode the project tempo map.'] } : {}),
  };
}
