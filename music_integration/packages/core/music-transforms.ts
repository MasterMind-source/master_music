import { assertFiniteRange, ControlChange, IntegrationError, Note } from './contracts.js';

function roundBeat(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Deterministic Mulberry32 PRNG for reproducible humanize tests. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function chordOnsets(notes: Note[]) {
  const sorted = notes.map((n, idx) => ({ n, idx })).sort((a, b) => a.n.start - b.n.start || a.n.pitch - b.n.pitch);
  const groups: (typeof sorted)[] = [];
  for (const item of sorted) {
    const last = groups.at(-1);
    if (last && item.n.start - last[0]!.n.start <= 0.01) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

export const envelopeShapes = ['linear', 'crescendo', 'diminuendo', 'arch', 'swell', 'fade_out'] as const;
type EnvelopeShape = typeof envelopeShapes[number];

export type PerformanceEdit =
  | { action: 'strum'; direction?: 'down' | 'up' | 'alternate'; spread_beats?: number; spread_ms?: number; velocity_taper?: number }
  | { action: 'velocity_curve'; shape?: EnvelopeShape; start_velocity?: number; end_velocity?: number }
  | { action: 'groove_shift'; shift_beats?: number; shift_ms?: number; pitches?: number[] };

export function performanceNotes<T extends Note>(notes: T[], edit: PerformanceEdit,
  range: { start_beat: number; end_beat: number }, shiftMs: (beat: number, ms: number) => number): T[] {
  const velocity = (value: number) => clamp(Math.round(value), 1, 127);
  if (edit.action === 'groove_shift') {
    return notes.map(note => !edit.pitches || edit.pitches.includes(note.pitch)
      ? { ...note, start: edit.shift_ms === undefined ? note.start + (edit.shift_beats ?? 0) : shiftMs(note.start, edit.shift_ms) }
      : note);
  }
  if (edit.action === 'velocity_curve') {
    const shape = edit.shape === 'swell' ? 'arch' : edit.shape === 'fade_out' ? 'diminuendo' : edit.shape;
    const from = edit.start_velocity ?? (shape === 'diminuendo' ? 100 : 64);
    const to = edit.end_velocity ?? (shape === 'diminuendo' ? 64 : 100);
    return notes.map(note => {
      const progress = clamp((note.start - range.start_beat) / (range.end_beat - range.start_beat), 0, 1);
      const weight = shape === 'arch' ? 4 * progress * (1 - progress) :
        shape === 'crescendo' || shape === 'diminuendo' ? progress ** 2 : progress;
      return { ...note, velocity: velocity(from + (to - from) * weight) };
    });
  }
  const result = [...notes];
  let chord = 0;
  for (const group of chordOnsets(notes)) {
    if (group.length < 2) continue;
    const reverse = edit.direction === 'up' || (edit.direction === 'alternate' && chord % 2 === 1);
    chord++;
    group.sort((a, b) => (reverse ? -1 : 1) * (a.n.pitch - b.n.pitch));
    group.forEach(({ idx }, i) => {
      const note = notes[idx]!;
      const fraction = i / (group.length - 1);
      result[idx] = { ...note,
        start: edit.spread_ms === undefined ? note.start + fraction * (edit.spread_beats ?? 0) : shiftMs(note.start, fraction * edit.spread_ms),
        velocity: velocity(note.velocity * (1 - fraction * (edit.velocity_taper ?? 0))) };
    });
  }
  return result;
}

const humanizeDefaults = { timing_jitter_beats: 0.025, velocity_jitter: 8, seed: 20261201 };
export const maxTimingJitter = 0.15;
export const maxVelocityJitter = 30;
export const defaultSwingRatio = 0.16;
export const maxSwingRatio = 0.35;

export interface HumanizeOptions {
  shared_pocket?: boolean;
  timing_jitter_beats?: number;
  velocity_jitter?: number;
  strum_beats?: number;
  seed?: number;
  start_beat?: number;
  end_beat?: number;
}

export function humanizeNotes(notes: Note[], opts: HumanizeOptions = {}): Note[] {
  const timingJitter = opts.timing_jitter_beats ?? humanizeDefaults.timing_jitter_beats;
  const velJitter = opts.velocity_jitter ?? humanizeDefaults.velocity_jitter;
  const strum = opts.strum_beats ?? 0;
  const seed = opts.seed ?? humanizeDefaults.seed;
  assertFiniteRange(timingJitter, 'timing_jitter_beats', 0, maxTimingJitter);
  assertFiniteRange(velJitter, 'velocity_jitter', 0, maxVelocityJitter);
  assertFiniteRange(strum, 'strum_beats', 0, 0.08);
  if (!Number.isInteger(seed)) throw new IntegrationError('invalid_input', 'invalid_seed');
  const rng = mulberry32(seed);
  const loBeat = opts.start_beat ?? 0;
  const hiBeat = opts.end_beat ?? Number.POSITIVE_INFINITY;

  const strumOffsets = new Map<number, number>();
  if (strum > 0) {
    for (const group of chordOnsets(notes)) {
      group.sort((a, b) => a.n.pitch - b.n.pitch);
      group.forEach(({ idx }, i) => strumOffsets.set(idx, i * strum));
    }
  }

  const shifted = notes.map((n, idx) => {
    // Key timing by absolute onset, independent of voicing and track order.
    const jitter = opts.shared_pocket
      ? mulberry32(seed ^ Math.round(n.start * 10000))() : rng();
    const dt = (jitter * 2 - 1) * timingJitter + (strumOffsets.get(idx) ?? 0);
    const dv = Math.round((rng() * 2 - 1) * velJitter);
    const maxStart = Number.isFinite(hiBeat) ? Math.max(loBeat, hiBeat - Math.min(n.length, 0.05)) : Number.POSITIVE_INFINITY;
    const newStart = roundBeat(clamp(n.start + dt, Math.max(0, loBeat), maxStart));
    const maxLen = Number.isFinite(hiBeat) ? Math.max(0.05, hiBeat - newStart) : n.length;
    const newLen = roundBeat(Math.min(n.length, maxLen));
    const newVel = clamp(Math.round(n.velocity + dv), 1, 127);
    return { ...n, start: newStart, length: newLen, velocity: newVel };
  });

  if (!timingJitter && !strum) return shifted;
  // Keep the original attack order even when jitter/strum would swap two
  // repeats. Reserve a short gate for each, then trim only colliding tails.
  const voices = new Map<number, number[]>();
  for (const [i, note] of notes.entries()) {
    const key = (note.channel ?? 0) * 128 + note.pitch;
    if (!voices.has(key)) voices.set(key, []);
    voices.get(key)!.push(i);
  }
  const ticks = (beats: number) => Math.round(beats * 1920);
  for (const voice of voices.values()) {
    voice.sort((a, b) => notes[a].start - notes[b].start);
    for (let i = 0; i < voice.length; i++) {
      const index = voice[i], note = shifted[index];
      const original = ticks(notes[index].start);
      if (i + 1 < voice.length) {
        const next = ticks(notes[voice[i + 1]].start);
        const gate = Math.min(ticks(0.04), ticks(note.length), next - original);
        note.start = Math.min(note.start, (next - gate) / 1920);
      }
      if (!i) continue;
      const previous = shifted[voice[i - 1]];
      const start = ticks(previous.start);
      const earliest = Math.min(original, start + Math.min(ticks(0.04), ticks(previous.length)));
      note.start = Math.max(note.start, earliest / 1920);
      const gap = ticks(note.start) - start;
      if (gap > 0 && ticks(previous.length) >= gap) {
        // Leave one tick of clearance when possible, including after rounding.
        if (gap === 1) previous.start = start / 1920;
        previous.length = Math.max(1, gap - 1) / 1920;
      }
      note.length = Math.min(note.length, hiBeat - note.start);
    }
  }
  return shifted;
}

export interface SwingOptions {
  swing_ratio?: number; // 0.0 = straight, 0.1667 = triplet swing, up to 0.35
  grid_beats?: number; // 0.5 = 8th-note swing (default), 0.25 = 16th-note swing
  start_beat?: number;
  end_beat?: number;
}

export function applySwing(notes: Note[], opts: SwingOptions = {}): Note[] {
  const ratio = opts.swing_ratio ?? defaultSwingRatio;
  assertFiniteRange(ratio, 'swing_ratio', 0, maxSwingRatio);
  const grid = opts.grid_beats ?? 0.5;
  if (!Number.isFinite(grid) || grid <= 0) throw new IntegrationError('invalid_input', 'invalid_swing_grid');
  const pair = grid * 2;
  const hiBeat = opts.end_beat ?? Number.POSITIVE_INFINITY;

  return notes.map((n) => {
    const phase = ((n.start % pair) + pair) % pair;
    // Off-beat sits near 1 * grid (e.g. 0.5 in 8th-note swing)
    const distFromOffbeat = Math.abs(phase - grid);
    if (distFromOffbeat <= grid * 0.22) {
      const shift = grid * ratio;
      const newStart = roundBeat(Math.min(n.start + shift, Number.isFinite(hiBeat) ? Math.max(n.start, hiBeat - 0.05) : n.start + shift));
      const newLen = Number.isFinite(hiBeat) ? roundBeat(Math.max(0.05, Math.min(n.length, hiBeat - newStart))) : n.length;
      return { ...n, start: newStart, length: newLen };
    }
    return { ...n };
  });
}

export interface TransposeOptions {
  semitones: number;
  min_pitch?: number;
  max_pitch?: number;
  skip_drums?: boolean;
}

export function transposeNotes(notes: Note[], opts: TransposeOptions): Note[] {
  const semi = Math.round(opts.semitones);
  const minP = opts.min_pitch ?? 0;
  const maxP = opts.max_pitch ?? 127;
  const skipDrums = opts.skip_drums !== false;

  return notes.map((n) => {
    if (skipDrums && n.channel === 9) return { ...n };
    let p = Math.round(n.pitch + semi);
    while (p < minP && p + 12 <= maxP) p += 12;
    while (p > maxP && p - 12 >= minP) p -= 12;
    p = clamp(p, minP, maxP);
    return { ...n, pitch: p };
  });
}

export function demudNotes(notes: Note[], opts: {
  min_mud_pitch?: number; lift_semitones?: number; min_pitch?: number; max_pitch?: number;
} = {}): { notes: Note[]; lifted_count: number } {
  if (opts.min_pitch !== undefined && opts.min_mud_pitch !== undefined)
    throw new IntegrationError('invalid_input', 'ambiguous_demud_threshold');
  const minPitch = opts.min_mud_pitch ?? opts.min_pitch ?? 55;
  const maxPitch = opts.max_pitch ?? 127;
  const lift = opts.lift_semitones ?? 12;
  if (!Number.isInteger(minPitch) || !Number.isInteger(maxPitch) || minPitch < 0 || maxPitch > 127 ||
      !Number.isInteger(lift) || lift < 1 || lift > 24 || maxPitch < minPitch)
    throw new IntegrationError('invalid_input', 'invalid_demud_range');
  let lifted = 0;
  const out = notes.map((n) => {
    if (n.channel === 9) return { ...n };
    if (n.pitch < minPitch) {
      let p = n.pitch;
      while (p < minPitch && p + lift <= maxPitch) p += lift;
      if (p !== n.pitch) lifted += 1;
      return { ...n, pitch: clamp(p, 0, 127) };
    }
    return { ...n };
  });
  return { notes: out, lifted_count: lifted };
}

export function doubleOctave(notes: Note[], opts: { octave_shift?: number; velocity_scale?: number } = {}): Note[] {
  const shift = opts.octave_shift ?? 12;
  if (!Number.isInteger(shift) || shift < -24 || shift > 24)
    throw new IntegrationError('invalid_input', 'invalid_octave_shift');
  const velScale = opts.velocity_scale ?? 0.78;
  assertFiniteRange(velScale, 'velocity_scale', 0.2, 1.2);
  const out: Note[] = [];
  for (const n of notes) {
    out.push({ ...n });
    if (n.channel === 9) continue;
    const p2 = n.pitch + shift;
    if (p2 >= 0 && p2 <= 127) {
      out.push({ ...n, pitch: p2, velocity: clamp(Math.round(n.velocity * velScale), 1, 127) });
    }
  }
  out.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return out;
}

const NOTE_TO_PC: Record<string, number> = {
  C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6,
  G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11,
};

const ROMAN_DEGREE_SEMITONES: Record<string, number> = {
  I: 0,
  II: 2,
  III: 4,
  IV: 5,
  V: 7,
  VI: 9,
  VII: 11,
};

const MINOR_ROMAN_SEMITONES: Record<string, number> = {
  i: 0,
  ii: 2,
  iii: 3,
  iv: 5,
  v: 7,
  vi: 8,
  vii: 10,
};

function parseQualitySuffix(quality: string, defaultMinor: boolean, originalSymbol: string): number[] {
  const q = quality.trim();
  if (q === '') return defaultMinor ? [0, 3, 7] : [0, 4, 7];
  if (/^(m7b5|ø7?|halfdim)$/i.test(q)) return [0, 3, 6, 10];
  if (/^(dim7|o7|°7)$/i.test(q)) return [0, 3, 6, 9];
  if (/^(dim|o|°)$/i.test(q)) return [0, 3, 6];
  if (/^(aug7|\+7)$/i.test(q)) return [0, 4, 8, 10];
  if (/^(aug|\+)$/i.test(q)) return [0, 4, 8];
  if (/^(maj13|M13|Δ13)$/.test(q)) return [0, 4, 7, 11, 14, 21];
  if (/^(maj9|M9|Δ9)$/.test(q)) return [0, 4, 7, 11, 14];
  if (/^(maj7|M7|Δ7|Δ)$/.test(q)) return [0, 4, 7, 11];
  if (/^(m13|min13|-13)$/i.test(q)) return [0, 3, 7, 10, 14, 21];
  if (/^(m11|min11|-11)$/i.test(q)) return [0, 3, 7, 10, 14, 17];
  if (/^(m9|min9|-9)$/i.test(q)) return [0, 3, 7, 10, 14];
  if (/^(madd9|minadd9|-add9)$/i.test(q)) return [0, 3, 7, 14];
  if (/^(m7|min7|-7)$/i.test(q)) return [0, 3, 7, 10];
  if (/^(m6|min6|-6)$/i.test(q)) return [0, 3, 7, 9];
  if (/^(m|min|-)$/i.test(q)) return [0, 3, 7];
  if (/^7alt$/i.test(q)) return [0, 4, 6, 10, 13];
  if (/^7b9$/i.test(q)) return [0, 4, 7, 10, 13];
  if (/^7#9$/i.test(q)) return [0, 4, 7, 10, 15];
  if (/^7#11$/i.test(q)) return [0, 4, 7, 10, 18];
  if (/^7sus4$/i.test(q)) return [0, 5, 7, 10];
  if (/^13$/.test(q)) return defaultMinor ? [0, 3, 7, 10, 14, 21] : [0, 4, 7, 10, 14, 21];
  if (/^11$/.test(q)) return defaultMinor ? [0, 3, 7, 10, 14, 17] : [0, 4, 7, 10, 14, 17];
  if (/^9$/.test(q)) return defaultMinor ? [0, 3, 7, 10, 14] : [0, 4, 7, 10, 14];
  if (/^7$/.test(q)) return defaultMinor ? [0, 3, 7, 10] : [0, 4, 7, 10];
  if (/^sus4$/i.test(q)) return [0, 5, 7];
  if (/^sus2$/i.test(q)) return [0, 2, 7];
  if (/^6$/.test(q)) return defaultMinor ? [0, 3, 7, 9] : [0, 4, 7, 9];
  if (/^add9$/i.test(q)) return defaultMinor ? [0, 3, 7, 14] : [0, 4, 7, 14];
  if (/^5$/.test(q)) return [0, 7];
  throw new IntegrationError('invalid_input', `invalid_chord_symbol:${originalSymbol}`);
}

function parseRomanDegreeOffset(token: string): { semitones: number; isLower: boolean } | null {
  const m = token.match(/^([b#]?)(VII|VI|IV|V|III|II|I|vii|vi|iv|v|iii|ii|i)$/);
  if (!m) return null;
  const acc = m[1] === 'b' ? -1 : m[1] === '#' ? 1 : 0;
  const deg = m[2]!;
  const isLower = deg === deg.toLowerCase();
  const base = ROMAN_DEGREE_SEMITONES[deg.toUpperCase()];
  if (base === undefined) return null;
  return { semitones: (((base + acc) % 12) + 12) % 12, isLower };
}

export function parseChordSymbol(symbol: string): { rootPc: number; intervals: number[]; bassPc?: number } {
  const raw = symbol.trim();
  if (!raw) throw new IntegrationError('invalid_input', `invalid_chord_symbol:${symbol}`);

  // Support "Key:Degree" Roman numeral notation produced by generateStyleBlueprint (e.g. "C:vi", "F:Imaj7", "F:V7/V", "A:VI")
  const colonIdx = raw.indexOf(':');
  if (colonIdx > 0) {
    const keyPart = raw.slice(0, colonIdx).trim();
    const degreePart = raw.slice(colonIdx + 1).trim();
    const keyMatch = keyPart.match(/^([A-G][#b]?)(m|min|minor|maj|major)?$/i);
    if (!keyMatch || NOTE_TO_PC[keyMatch[1]!] === undefined) {
      throw new IntegrationError('invalid_input', `invalid_chord_symbol:${symbol}`);
    }
    const tonicPc = NOTE_TO_PC[keyMatch[1]!]!;
    const minorKey = Boolean(keyMatch[2] && /^m/i.test(keyMatch[2]));

    // Handle secondary dominant (e.g. "V7/V") or slash bass (e.g. "Imaj7/E")
    const slashParts = degreePart.split('/');
    if (slashParts.length > 2) {
      throw new IntegrationError('invalid_input', `invalid_chord_symbol:${symbol}`);
    }
    const primaryDeg = slashParts[0]!.trim();
    const secondary = slashParts[1]?.trim();

    let effectiveTonic = tonicPc;
    let bassPc: number | undefined;
    if (secondary) {
      const secRoman = parseRomanDegreeOffset(secondary);
      if (secRoman) {
        effectiveTonic = (tonicPc + secRoman.semitones) % 12;
      } else if (NOTE_TO_PC[secondary] !== undefined) {
        bassPc = NOTE_TO_PC[secondary]!;
      } else {
        throw new IntegrationError('invalid_input', `invalid_chord_symbol:${symbol}`);
      }
    }

    const dm = primaryDeg.match(/^([b#]?)(VII|VI|IV|V|III|II|I|vii|vi|iv|v|iii|ii|i)(.*)$/);
    if (!dm) throw new IntegrationError('invalid_input', `invalid_chord_symbol:${symbol}`);
    const acc = dm[1] === 'b' ? -1 : dm[1] === '#' ? 1 : 0;
    const roman = dm[2]!;
    const suffix = dm[3] ?? '';
    const isLower = roman === roman.toLowerCase();
    // In minor-key progressions (like i-VI-III-VII), uppercase III/VI/VII default to natural minor scale degrees if un-prefixed,
    // while in major-key progressions uppercase I..VII use major scale degrees.
    const baseSemi = minorKey && !acc
      ? (MINOR_ROMAN_SEMITONES[roman.toLowerCase()] ?? ROMAN_DEGREE_SEMITONES[roman.toUpperCase()]!)
      : ROMAN_DEGREE_SEMITONES[roman.toUpperCase()]!;
    const rootPc = (((effectiveTonic + baseSemi + acc) % 12) + 12) % 12;
    const intervals = parseQualitySuffix(suffix, isLower, symbol);
    return bassPc !== undefined ? { rootPc, intervals, bassPc } : { rootPc, intervals };
  }

  // Standard chord symbol with optional slash bass (e.g. "Cm11", "G/B", "Fmaj7", "D7alt")
  const slashParts = raw.split('/');
  if (slashParts.length > 2) {
    throw new IntegrationError('invalid_input', `invalid_chord_symbol:${symbol}`);
  }
  const clean = slashParts[0]!.trim();
  const slashBass = slashParts[1]?.trim();
  let bassPc: number | undefined;
  if (slashBass !== undefined) {
    if (!slashBass || NOTE_TO_PC[slashBass] === undefined) {
      throw new IntegrationError('invalid_input', `invalid_chord_symbol:${symbol}`);
    }
    bassPc = NOTE_TO_PC[slashBass]!;
  }

  const m = clean.match(/^([A-G][#b]?)(.*)$/);
  if (!m || NOTE_TO_PC[m[1]!] === undefined) {
    throw new IntegrationError('invalid_input', `invalid_chord_symbol:${symbol}`);
  }
  const rootPc = NOTE_TO_PC[m[1]!]!;
  const intervals = parseQualitySuffix(m[2] ?? '', false, symbol);
  return bassPc !== undefined ? { rootPc, intervals, bassPc } : { rootPc, intervals };
}

/** Generate smooth voice-led chord voicings minimizing semitone motion from previous voicing. */
function voiceLeadChord(
  symbol: string,
  prevVoicing: number[] | null,
  minPitch: number,
  maxPitch: number,
): number[] {
  const { rootPc, intervals, bassPc } = parseChordSymbol(symbol);
  const pcs = [...new Set(intervals.map((iv) => (((rootPc + iv) % 12) + 12) % 12))];
  const center = prevVoicing && prevVoicing.length > 0
    ? prevVoicing.reduce((a, b) => a + b, 0) / prevVoicing.length
    : (minPitch + maxPitch) / 2;

  const chosen: number[] = [];
  for (const pc of pcs) {
    let best = minPitch;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let oct = 1; oct <= 8; oct += 1) {
      const candidate = oct * 12 + pc;
      if (candidate < minPitch || candidate > maxPitch) continue;
      let dist = Math.abs(candidate - center);
      if (prevVoicing && prevVoicing.length > 0) {
        const nearestPrev = Math.min(...prevVoicing.map((p) => Math.abs(candidate - p)));
        dist = nearestPrev * 0.75 + dist * 0.25;
      }
      if (dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
    chosen.push(best);
  }
  if (bassPc !== undefined) {
    // Ensure the slash bass pitch class is the lowest pitch in the voicing.
    let bassPitch: number | undefined;
    for (let oct = 1; oct <= 8; oct += 1) {
      const cand = oct * 12 + bassPc;
      if (cand >= minPitch && cand <= maxPitch) {
        bassPitch = cand;
        break;
      }
    }
    if (bassPitch !== undefined) {
      const lowestCurrent = chosen.length ? Math.min(...chosen) : maxPitch;
      if (bassPitch > lowestCurrent && bassPitch - 12 >= Math.max(24, minPitch - 12)) {
        bassPitch -= 12;
      }
      if (!chosen.includes(bassPitch)) chosen.push(bassPitch);
    }
  }
  chosen.sort((a, b) => a - b);
  return chosen;
}

export interface ExpandChordsOptions {
  chords: string[];
  start_beat: number;
  beats_per_chord?: number;
  end_beat?: number;
  pattern?: 'block' | 'arpeggio' | 'syncopated';
  min_pitch?: number;
  max_pitch?: number;
  velocity?: number;
  channel?: number;
}

export function expandChords(opts: ExpandChordsOptions): Note[] {
  if (!opts.chords.length) throw new IntegrationError('invalid_input', 'chords_empty');
  const minPitch = opts.min_pitch ?? 55;
  const maxPitch = opts.max_pitch ?? 76;
  const velocity = opts.velocity ?? 78;
  if (!Number.isInteger(velocity) || velocity < 1 || velocity > 127)
    throw new IntegrationError('invalid_input', 'invalid_velocity');
  if (minPitch > maxPitch) throw new IntegrationError('invalid_input', 'invalid_pitch_range');
  const channel = opts.channel ?? 0;
  const pattern = opts.pattern ?? 'block';
  const totalSpan = opts.end_beat !== undefined ? Math.max(0.5, opts.end_beat - opts.start_beat) : undefined;
  const beatsPerChord = opts.beats_per_chord ?? (totalSpan !== undefined ? totalSpan / opts.chords.length : 4);

  const notes: Note[] = [];
  let prevVoicing: number[] | null = null;

  for (let i = 0; i < opts.chords.length; i += 1) {
    const chordStart = opts.start_beat + i * beatsPerChord;
    const chordEnd = opts.end_beat !== undefined ? Math.min(opts.end_beat, chordStart + beatsPerChord) : chordStart + beatsPerChord;
    const dur = chordEnd - chordStart;
    if (dur <= 0.05) break;

    const voicing = voiceLeadChord(opts.chords[i]!, prevVoicing, minPitch, maxPitch);
    prevVoicing = voicing;

    if (pattern === 'block') {
      const nLen = roundBeat(Math.max(0.1, dur - 0.05));
      for (const p of voicing) {
        notes.push({ pitch: p, start: roundBeat(chordStart), length: nLen, velocity, channel });
      }
    } else if (pattern === 'arpeggio') {
      const step = 0.5;
      const count = Math.max(1, Math.floor(dur / step));
      for (let k = 0; k < count; k += 1) {
        const p = voicing[k % voicing.length]!;
        const s = roundBeat(chordStart + k * step);
        const l = roundBeat(Math.min(step * 0.9, chordEnd - s));
        if (l > 0.04) {
          notes.push({ pitch: p, start: s, length: l, velocity: clamp(velocity + (k % voicing.length === 0 ? 6 : -4), 1, 127), channel });
        }
      }
    } else {
      // syncopated pop/lofi comping pattern: beat 0 (1.5b), beat 1.5 (1.0b), beat 2.5 (1.25b)
      const hits: Array<[number, number, number]> = [
        [0, 1.4, velocity],
        [1.5, 0.9, Math.max(1, velocity - 10)],
        [2.5, 1.3, Math.max(1, velocity - 5)],
      ];
      for (const [off, len, vel] of hits) {
        const s = chordStart + off;
        if (s >= chordEnd - 0.05) continue;
        const l = roundBeat(Math.min(len, chordEnd - s - 0.02));
        if (l <= 0.04) continue;
        for (const p of voicing) {
          notes.push({ pitch: p, start: roundBeat(s), length: l, velocity: vel, channel });
        }
      }
    }
  }

  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return notes;
}

export interface CcEnvelopeOptions {
  controller?: number;
  start_beat: number;
  end_beat: number;
  start_value?: number;
  end_value?: number;
  shape?: EnvelopeShape;
  step_beats?: number;
  curve?: 'linear' | 'crescendo' | 'decrescendo' | 'swell';
  steps?: number;
  channel?: number;
}

export function generateCcEnvelope(opts: CcEnvelopeOptions): ControlChange[] {
  const controller = clamp(Math.round(opts.controller ?? 11), 0, 127);
  const startBeat = Math.max(0, opts.start_beat);
  const endBeat = opts.end_beat;
  if (opts.shape !== undefined && opts.curve !== undefined || opts.step_beats !== undefined && opts.steps !== undefined)
    throw new IntegrationError('invalid_input', 'ambiguous_cc_envelope');
  const shape = opts.shape ?? opts.curve ?? 'linear';
  const curve = shape === 'arch' ? 'swell' : shape === 'fade_out' || shape === 'diminuendo' ? 'decrescendo' : shape;
  const startVal = clamp(Math.round(opts.start_value ?? (curve === 'decrescendo' ? 108 : 68)), 0, 127);
  const endVal = clamp(Math.round(opts.end_value ?? (curve === 'decrescendo' ? 56 : 112)), 0, 127);
  // A beat grid is half-open. Put the requested final value on its last in-range point.
  const spacing = opts.step_beats;
  const steps = spacing === undefined
    ? opts.steps ?? clamp(Math.round((endBeat - startBeat) * 2), 4, 128)
    : Math.ceil((endBeat - startBeat) / spacing - 1e-10);
  if (!(endBeat > startBeat) || !Number.isInteger(steps) || steps < 2 || steps > 128)
    throw new IntegrationError('invalid_input', 'invalid_cc_envelope_grid');
  const channel = clamp(Math.round(opts.channel ?? 0), 0, 15);

  const out: ControlChange[] = [];
  const safeEnd = endBeat - Math.min(0.01, (endBeat - startBeat) / steps);
  for (let i = 0; i < steps; i += 1) {
    const t = i / (steps - 1);
    const beat = spacing === undefined
      ? startBeat + t * (safeEnd - startBeat)
      : startBeat + i * spacing;
    if (beat < startBeat || beat >= endBeat || (i > 0 && beat <= out[i - 1]!.beat))
      throw new IntegrationError('invalid_input', 'invalid_cc_envelope_grid');
    let val: number;
    if (curve === 'swell') {
      const peak = Math.max(startVal, endVal);
      const base = Math.min(startVal, endVal);
      val = base + (peak - base) * Math.sin(Math.PI * t);
    } else if (curve === 'crescendo') {
      val = startVal + (endVal - startVal) * (t * t);
    } else if (curve === 'decrescendo') {
      val = startVal + (endVal - startVal) * Math.sqrt(t);
    } else {
      val = startVal + (endVal - startVal) * t;
    }
    out.push({ controller, beat, value: clamp(Math.round(val), 0, 127), channel });
  }
  return out;
}

export type OverhangPolicy = 'clip' | 'drop' | 'reject';

export interface CopySectionTrackInput {
  notes: Note[];
  cc: ControlChange[];
  src_start_beat: number;
  src_end_beat: number;
  dst_start_beat: number;
  is_drums?: boolean;
  include_cc?: boolean;
  overhang_policy?: OverhangPolicy;
  close_sustain_cc64?: boolean;
  transpose_semitones?: number;
  velocity_scale?: number;
  density_scale?: number;
  double_octave?: boolean;
  default_channel?: number;
}

export interface CopySectionTrackResult {
  notes: Note[];
  cc: ControlChange[];
  dst_start_beat: number;
  dst_end_beat: number;
  clipped_overhang_count: number;
  dropped_overhang_count: number;
  sustain_closed: boolean;
}

function beatPriorityScore(beatInSection: number): number {
  const frac4 = Math.abs(beatInSection - Math.round(beatInSection));
  if (frac4 < 0.04) {
    return Math.round(beatInSection) % 4 === 0 ? 4 : Math.round(beatInSection) % 2 === 0 ? 3 : 2;
  }
  const frac8 = Math.abs(beatInSection * 2 - Math.round(beatInSection * 2));
  if (frac8 < 0.08) return 1;
  return 0;
}

/**
 * Pure half-open section copy with overhanging note handling, CC64 sustain closure,
 * and deterministic arrangement variations (transpose skipping drums, velocity/density scale, octave doubling).
 */
export function copySectionEvents(opts: CopySectionTrackInput): CopySectionTrackResult {
  const srcStart = opts.src_start_beat;
  const srcEnd = opts.src_end_beat;
  const dstStart = opts.dst_start_beat;
  if (!Number.isFinite(srcStart) || !Number.isFinite(srcEnd) || !Number.isFinite(dstStart) || srcEnd <= srcStart || srcStart < 0 || dstStart < 0) {
    throw new IntegrationError('invalid_input', 'invalid_copy_section_range', false, 'ensure_src_end_gt_src_start_and_non_negative');
  }
  const span = srcEnd - srcStart;
  const dstEnd = roundBeat(dstStart + span);
  // Reject overlapping source and destination half-open intervals
  if (dstStart < srcEnd - 1e-6 && dstEnd > srcStart + 1e-6) {
    throw new IntegrationError('invalid_input', 'overlapping_copy_range', false, 'choose_a_destination_range_that_does_not_overlap_source');
  }

  const policy: OverhangPolicy = opts.overhang_policy ?? 'clip';
  const shift = dstStart - srcStart;
  const eps = 1 / 480;
  let clippedCount = 0;
  let droppedCount = 0;

  let copiedNotes: Note[] = [];
  for (const n of opts.notes ?? []) {
    const nStart = Number(n.start);
    const nLen = Number(n.length);
    if (!Number.isFinite(nStart) || !Number.isFinite(nLen) || nLen <= 0) continue;
    const nEnd = nStart + nLen;
    // Check overlap with half-open [srcStart, srcEnd)
    if (nEnd <= srcStart + 1e-6 || nStart >= srcEnd - 1e-6) continue;

    const overhangsStart = nStart < srcStart - 1e-6;
    const overhangsEnd = nEnd > srcEnd + 1e-6;
    if (overhangsStart || overhangsEnd) {
      if (policy === 'reject') {
        throw new IntegrationError(
          'invalid_input',
          'overhanging_source_notes',
          false,
          'use_overhang_policy_clip_or_drop_or_trim_source_notes',
        );
      }
      if (policy === 'drop') {
        droppedCount += 1;
        continue;
      }
      clippedCount += 1;
    }

    const clippedSrcStart = Math.max(srcStart, nStart);
    const clippedSrcEnd = Math.min(srcEnd - eps, nEnd);
    const newLen = roundBeat(clippedSrcEnd - clippedSrcStart);
    if (newLen <= 0.01) continue;

    const newStart = roundBeat(clippedSrcStart + shift);
    // Guarantee strictly inside [dstStart, dstEnd)
    const boundedLen = roundBeat(Math.min(newLen, Math.max(0.01, dstEnd - eps - newStart)));
    if (boundedLen <= 0.01 || newStart < dstStart - 1e-6 || newStart + boundedLen >= dstEnd + 1e-6) continue;

    const ch = n.channel ?? opts.default_channel;
    copiedNotes.push({
      ...n,
      start: newStart,
      length: boundedLen,
      ...(ch !== undefined ? { channel: ch } : {}),
    });
  }

  // Deterministic density thinning keeping strong rhythmic beats
  if (opts.density_scale !== undefined && opts.density_scale < 0.999 && copiedNotes.length > 1) {
    const scale = clamp(opts.density_scale, 0.25, 1.0);
    const targetCount = Math.max(1, Math.round(copiedNotes.length * scale));
    const ranked = copiedNotes
      .map((n, idx) => ({
        n,
        idx,
        score: beatPriorityScore(n.start - dstStart) * 10 + n.velocity / 127,
      }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx);
    const keepSet = new Set(ranked.slice(0, targetCount).map((x) => x.idx));
    copiedNotes = copiedNotes.filter((_, idx) => keepSet.has(idx));
  }

  // Transpose (skip drums / Ch10)
  const transpose = opts.transpose_semitones ?? 0;
  if (transpose !== 0 && !opts.is_drums) {
    copiedNotes = copiedNotes.map((n) => {
      if ((n.channel ?? opts.default_channel) === 9) return n;
      return { ...n, pitch: clamp(Math.round(n.pitch + transpose), 0, 127) };
    });
  }

  // Velocity scaling
  if (opts.velocity_scale !== undefined && Math.abs(opts.velocity_scale - 1) > 1e-4) {
    const vScale = clamp(opts.velocity_scale, 0.2, 2.0);
    copiedNotes = copiedNotes.map((n) => ({
      ...n,
      velocity: clamp(Math.round(n.velocity * vScale), 1, 127),
    }));
  }

  // Optional octave doubling (skip drums)
  if (opts.double_octave && !opts.is_drums) {
    copiedNotes = doubleOctave(copiedNotes, { octave_shift: 12, velocity_scale: 0.78 });
  }

  copiedNotes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);

  const copiedCc: ControlChange[] = [];
  let sustainClosed = false;
  if (opts.include_cc !== false) {
    const sourcePedal = new Map<number, ControlChange>();
    const destinationPedal = new Map<number, ControlChange>();
    const pedalAtStart = new Set<number>();
    const finalPedal = new Map<number, ControlChange>();
    for (const c of [...(opts.cc ?? [])].sort((a, b) => a.beat - b.beat)) {
      if (!Number.isFinite(c.beat)) continue;
      const channel = c.channel ?? opts.default_channel ?? 0;
      if (c.controller === 64) {
        if (c.beat < srcStart - 1e-6) sourcePedal.set(channel, c);
        if (c.beat < dstStart - 1e-6) destinationPedal.set(channel, c);
      }
      if (c.beat < srcStart - 1e-6 || c.beat >= srcEnd - 1e-6) continue;
      const event = { ...c, beat: roundBeat(Math.max(dstStart, Math.min(dstEnd - eps, c.beat + shift))), channel };
      copiedCc.push(event);
      if (c.controller === 64) {
        if (event.beat === roundBeat(dstStart)) pedalAtStart.add(channel);
        finalPedal.set(channel, event);
      }
    }

    for (const channel of new Set([...sourcePedal.keys(), ...destinationPedal.keys()])) {
      if (pedalAtStart.has(channel)) continue;
      const sourceValue = sourcePedal.get(channel)?.value ?? 0;
      if (sourceValue < 64 && (destinationPedal.get(channel)?.value ?? 0) < 64) continue;
      const event = { controller: 64, beat: roundBeat(dstStart), value: sourceValue, channel };
      copiedCc.push(event);
      if (!finalPedal.has(channel)) finalPedal.set(channel, event);
    }

    if (opts.close_sustain_cc64 !== false) {
      for (const [channel, last] of finalPedal) {
        if (last.value < 64) continue;
        const closeBeat = roundBeat(Math.min(dstEnd - eps / 2,
          Math.max(last.beat + eps / 2, dstEnd - Math.min(0.05, span * 0.1))));
        if (closeBeat <= last.beat || closeBeat >= dstEnd) {
          throw new IntegrationError('invalid_input', 'copy_section_sustain_window_too_short');
        }
        copiedCc.push({ controller: 64, beat: closeBeat, value: 0, channel });
        sustainClosed = true;
      }
    }
  }

  copiedCc.sort((a, b) => a.beat - b.beat || a.controller - b.controller);

  return {
    notes: copiedNotes,
    cc: copiedCc,
    dst_start_beat: roundBeat(dstStart),
    dst_end_beat: dstEnd,
    clipped_overhang_count: clippedCount,
    dropped_overhang_count: droppedCount,
    sustain_closed: sustainClosed,
  };
}

export type TransitionPrimitiveKind =
  | 'drum_fill'
  | 'mute_drop'
  | 'cc11_swell'
  | 'cc11_fade'
  | 'turnaround_bass'
  | 'cymbal_crash';

export interface GenerateTransitionOptions {
  kind: TransitionPrimitiveKind;
  boundary_beat: number;
  window_beats: number;
  channel?: number;
  target_root_pitch?: number;
  seed?: number;
}

export interface GeneratedTransitionEvents {
  window_start_beat: number;
  window_end_beat: number;
  notes: Note[];
  cc: ControlChange[];
  clear_existing_notes: boolean;
}

export function mergeTransitionNotes(
  existing: Note[],
  generated: GeneratedTransitionEvents,
  kind: TransitionPrimitiveKind,
  defaultChannel: number,
  trackNotes: Note[],
): Note[] {
  if (generated.clear_existing_notes) return generated.notes;
  const additions = kind === 'cymbal_crash'
    ? generated.notes.filter((crash) => !trackNotes.some((n) =>
        n.pitch === crash.pitch && (n.channel ?? defaultChannel) === crash.channel &&
        Math.abs(n.start - crash.start) < 1 / 1920))
    : generated.notes;
  return [...existing, ...additions].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}

/** Deterministic musical transition event generator strictly bounded to its target window. */
export function generateTransitionEvents(opts: GenerateTransitionOptions): GeneratedTransitionEvents {
  const boundary = Math.max(0, opts.boundary_beat);
  const winLen = Math.max(0.5, opts.window_beats);
  const eps = 1 / 480;
  const rng = mulberry32(opts.seed ?? 42);

  if (opts.kind === 'cymbal_crash') {
    const ch = opts.channel ?? 9;
    return {
      window_start_beat: roundBeat(boundary),
      window_end_beat: roundBeat(boundary + 1.0),
      notes: [
        {
          pitch: 49, // GM Crash Cymbal 1
          start: roundBeat(boundary),
          length: 0.9,
          velocity: 108,
          channel: ch,
        },
      ],
      cc: [],
      clear_existing_notes: false,
    };
  }

  const winStart = roundBeat(Math.max(0, boundary - winLen));
  const winEnd = roundBeat(boundary);
  if (winEnd <= winStart) {
    throw new IntegrationError('invalid_input', 'invalid_transition_window', false, 'boundary_bar_must_be_positive_for_pre_boundary_transitions');
  }

  if (opts.kind === 'mute_drop') {
    return {
      window_start_beat: winStart,
      window_end_beat: winEnd,
      notes: [],
      cc: [],
      clear_existing_notes: true,
    };
  }

  if (opts.kind === 'cc11_swell' || opts.kind === 'cc11_fade') {
    const isSwell = opts.kind === 'cc11_swell';
    const cc = generateCcEnvelope({
      controller: 11,
      start_beat: winStart,
      end_beat: winEnd,
      start_value: isSwell ? 62 : 108,
      end_value: isSwell ? 116 : 48,
      curve: isSwell ? 'crescendo' : 'decrescendo',
      steps: Math.max(4, Math.round((winEnd - winStart) * 2)),
      channel: opts.channel ?? 0,
    });
    return {
      window_start_beat: winStart,
      window_end_beat: winEnd,
      notes: [],
      cc,
      clear_existing_notes: false,
    };
  }

  if (opts.kind === 'turnaround_bass') {
    const targetRoot = clamp(Math.round(opts.target_root_pitch ?? 36), 28, 55);
    const ch = opts.channel ?? 0;
    const stepLen = (winEnd - winStart) / 4;
    // Classic V -> bVII/approach -> leading tone -> target resolution lead-in
    const walkPitches = [
      clamp(targetRoot + 7, 28, 55),
      clamp(targetRoot + 5, 28, 55),
      clamp(targetRoot + 2, 28, 55),
      clamp(targetRoot - 1, 28, 55),
    ];
    const notes: Note[] = walkPitches.map((p, idx) => {
      const s = roundBeat(winStart + idx * stepLen);
      const l = roundBeat(Math.max(0.1, Math.min(stepLen * 0.88, winEnd - eps - s)));
      return {
        pitch: p,
        start: s,
        length: l,
        velocity: clamp(82 + idx * 6, 1, 127),
        channel: ch,
      };
    });
    return {
      window_start_beat: winStart,
      window_end_beat: winEnd,
      notes,
      cc: [],
      clear_existing_notes: true,
    };
  }

  // drum_fill: deterministic descending snare/tom crescendo fill on Ch10
  const ch = opts.channel ?? 9;
  const fillSteps = Math.max(4, Math.min(16, Math.round((winEnd - winStart) * 4)));
  const stepDur = (winEnd - winStart) / fillSteps;
  const tomCycle = [38, 48, 47, 45, 43, 38]; // Snare -> Hi/Mid/Low Toms -> Snare
  const notes: Note[] = [];
  for (let i = 0; i < fillSteps; i += 1) {
    const s = roundBeat(winStart + i * stepDur);
    const l = roundBeat(Math.max(0.05, Math.min(stepDur * 0.85, winEnd - eps - s)));
    const progress = i / Math.max(1, fillSteps - 1);
    const pitch = i === fillSteps - 1 ? 38 : tomCycle[Math.floor(progress * (tomCycle.length - 1))]!;
    const vel = clamp(Math.round(76 + progress * 36 + (rng() - 0.5) * 6), 50, 122);
    notes.push({ pitch, start: s, length: l, velocity: vel, channel: ch });
    if (i === 0 || i === fillSteps - 1) {
      notes.push({ pitch: 36, start: s, length: l, velocity: clamp(vel + 4, 60, 124), channel: ch });
    }
  }
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return {
    window_start_beat: winStart,
    window_end_beat: winEnd,
    notes,
    cc: [],
    clear_existing_notes: true,
  };
}
