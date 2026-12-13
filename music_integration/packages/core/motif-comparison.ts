import { IntegrationError, type Note, type SessionSummary } from './contracts.js';
import { barsToBeats, validateTimeline } from './time.js';

type MotifRange = { track_id: string; start_bar: number; end_bar: number };
const rounded = (x: number) => Math.round(x * 1000) / 1000;

export function compareLines(left: Note[], right: Note[]) {
  const [a, b] = [left, right].map(notes => [...notes].sort((x, y) => x.start - y.start)) as [Note[], Note[]];
  if (Math.min(a.length, b.length) < 2) return { status: 'insufficient_attacks' };
  if ([a,b].some(line => line.some((n, i) => i && n.start < line[i-1]!.start + line[i-1]!.length - 1e-6)))
    return { status: 'overlapping_notes' };
  const shape = (line: Note[]) => {
    const span = line.at(-1)!.start - line[0]!.start;
    const intervals = line.slice(1).map((n, i) => n.pitch - line[i]!.pitch);
    return { intervals, contour: intervals.map(Math.sign),
      rhythm: line.slice(1).map((n, i) => rounded((n.start - line[i]!.start) / span)),
      durations: line.map(n => rounded(n.length / span)) };
  };
  const x = shape(a), y = shape(b);
  // Positional agreement, with unmatched tails in the denominator. Not a perceptual score.
  const agreement = (u: number[], v: number[]) =>
    rounded(u.filter((n, i) => n === v[i]).length / Math.max(u.length, v.length));
  return { status: 'compared', attacks: [a.length, b.length], first_beat: [a[0]!.start, b[0]!.start],
    first_pitch_shift: b[0]!.pitch - a[0]!.pitch, landing_shift: b.at(-1)!.pitch - a.at(-1)!.pitch,
    intervals: agreement(x.intervals,y.intervals), contour: agreement(x.contour,y.contour),
    rhythm: agreement(x.rhythm,y.rhythm), durations: agreement(x.durations,y.durations) };
}

export function compareMotifs(summary: SessionSummary, pair: [MotifRange, MotifRange]) {
  const timeline = validateTimeline(summary.timeline);
  const lines = pair.map(r => {
    const track = summary.tracks.find(t => t.track_id === r.track_id && t.kind === 'midi');
    if (!track || r.end_bar <= r.start_bar) throw new IntegrationError('invalid_input','invalid_motif_range');
    const start = barsToBeats(timeline, r.start_bar), end = barsToBeats(timeline, r.end_bar);
    return (track.notes ?? []).filter(n => n.start >= start && n.start < end);
  });
  return { ranges: pair, ...compareLines(lines[0]!, lines[1]!) };
}
