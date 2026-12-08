import { Note } from './contracts.js';

type BeatRange = { start: number; end: number };

export function leadRests(leadNotes: readonly Note[], range: BeatRange) {
  const ordered = [...leadNotes].sort((a, b) =>
    a.start - b.start || a.start + a.length - b.start - b.length || a.pitch - b.pitch);
  const merged: Array<BeatRange & { lastPitch: number }> = [];
  for (const note of ordered) {
    const end = note.start + note.length;
    const last = merged.at(-1);
    if (!last || note.start > last.end) {
      merged.push({ start: note.start, end, lastPitch: note.pitch });
    } else if (end >= last.end) {
      last.end = end;
      last.lastPitch = note.pitch;
    }
  }

  const gaps: Array<BeatRange & { lastPitch?: number }> = [];
  let previous: (typeof merged)[number] | undefined;
  for (const sounding of merged) {
    const start = Math.max(range.start, previous?.end ?? range.start);
    const end = Math.min(range.end, sounding.start);
    if (end - start >= 1.5) gaps.push({ start, end, lastPitch: previous?.lastPitch });
    if (sounding.start >= range.end) return { gaps, sounding: merged };
    previous = sounding;
  }
  const start = Math.max(range.start, previous?.end ?? range.start);
  if (range.end - start >= 1.5) gaps.push({ start, end: range.end, lastPitch: previous?.lastPitch });
  return { gaps, sounding: merged };
}

export function trimBedCollisions(bed: readonly Note[], phrases: readonly Note[]): Note[] {
  return bed.flatMap((guide) => {
    const collision = phrases.find((note) => note.pitch === guide.pitch &&
      note.start < guide.start + guide.length && guide.start < note.start + note.length);
    const length = collision ? collision.start - guide.start : guide.length;
    return length >= 0.125 ? [{ ...guide, length }] : [];
  });
}
