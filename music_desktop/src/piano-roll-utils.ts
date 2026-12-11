import type { Note } from "./desktop-types";

export const pitchClasses = [
  "C",
  "C♯",
  "D",
  "D♯",
  "E",
  "F",
  "F♯",
  "G",
  "G♯",
  "A",
  "A♯",
  "B",
];

export const snapOptions = [
  [1, "1/4"],
  [0.5, "1/8"],
  [0.25, "1/16"],
  [0.125, "1/32"],
  [1 / 3, "1/8T"],
  [1 / 6, "1/16T"],
] as const;

export function snapBeat(beat: number, grid: number) {
  return Math.round(beat / grid) * grid;
}

const scaleIntervals = {
  off: [],
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  majorPentatonic: [0, 2, 4, 7, 9],
  minorPentatonic: [0, 3, 5, 7, 10],
  blues: [0, 3, 5, 6, 7, 10],
};
export type RollScale = keyof typeof scaleIntervals;

export function rootFromKey(key: string) {
  const match =
    /^([a-g])([#♯b♭]?)(?:\s*(?:major|minor|maj|min|m|大调|小调))?$/iu.exec(
      key.trim(),
    );
  if (!match) return 0;
  const natural = pitchClasses.indexOf(match[1].toUpperCase());
  const accidental = match[2];
  return (
    (natural + (/[#♯]/u.test(accidental) ? 1 : accidental ? -1 : 0) + 12) % 12
  );
}

export function inScale(pitch: number, root: number, scale: RollScale) {
  return (
    scale === "off" ||
    scaleIntervals[scale].includes((((pitch - root) % 12) + 12) % 12)
  );
}

export function legatoNotes(
  notes: readonly Note[],
  selectedIds: readonly number[],
  clipEnd: number,
) {
  const selected = new Set(selectedIds);
  const ordered = notes
    .slice()
    .sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  const previousEnds = new Map<number, number>();
  const updates: Note[] = [];
  for (let first = 0; first < ordered.length;) {
    let next = first + 1;
    while (ordered[next]?.start === ordered[first].start) next++;
    const end = Math.min(ordered[next]?.start ?? -Infinity, clipEnd);
    for (let i = first; i < next; i++) {
      const note = ordered[i];
      const previousEnd = previousEnds.get(note.pitch) ?? -Infinity;
      const overlaps =
        previousEnd > note.start ||
        (i + 1 < next && ordered[i + 1].pitch === note.pitch);
      previousEnds.set(
        note.pitch,
        Math.max(previousEnd, note.start + note.length),
      );
      const length = end - note.start;
      if (selected.has(note.note_id) && !overlaps && length > note.length)
        updates.push({ ...note, length });
    }
    first = next;
  }
  return updates;
}

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function humanizeNotes(
  notes: readonly Note[],
  clipStart: number,
  clipEnd: number,
  random = Math.random,
) {
  return notes
    .map((note) => {
      const shift = (random() * 2 - 1) * 0.03;
      const latestStart = clipEnd - note.length;
      // A cropped note keeps its source timing so it stays cropped the same way.
      const start =
        note.start >= clipStart && note.start <= latestStart
          ? clamp(note.start + shift, clipStart, latestStart)
          : note.start;
      const velocity = clamp(
        note.velocity + Math.round(random() * 12) - 6,
        1,
        127,
      );
      return { ...note, start, velocity };
    })
    .filter(
      (note, i) =>
        note.start !== notes[i].start || note.velocity !== notes[i].velocity,
    );
}

export type Point = { x: number; y: number };
export type VelocityStem = { noteId: number; x: number };

export function velocityAt(y: number) {
  return clamp(Math.round(((75 - y) * 127) / 70), 1, 127);
}

export function interpolateVelocityBrush(
  stems: readonly VelocityStem[],
  from: Point,
  to: Point,
) {
  const left = Math.min(from.x, to.x);
  const right = Math.max(from.x, to.x);
  const values = new Map<number, number>();
  for (const { noteId, x } of stems) {
    if (x < left || x > right) continue;
    const fraction = from.x === to.x ? 1 : (x - from.x) / (to.x - from.x);
    values.set(noteId, velocityAt(from.y + (to.y - from.y) * fraction));
  }
  return values;
}
