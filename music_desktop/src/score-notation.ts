// Source positions are absolute quarter beats. Bar ticks start at the export
// range, event ticks at the measure. Reuse the bar boundaries from score.ts.
export const divisions = 1920;
export type NotationBar = {
  number: number; start: number; end: number; tick: number; size: number;
  numerator: number; denominator: number;
};
type SourceNote = { pitch: number; start: number; length: number; channel?: number };
export type NotationPart = {
  name: string; kind?: string; track_id?: string; role?: string; role_hint?: string;
  sound_binding?: { preset_id?: string; midi_channel?: number } | null;
  notes: readonly SourceNote[];
};
export type KeyInput = { key?: string; mode?: string; key_unspecified?: boolean };
export type NotationInput = KeyInput & {
  bars: readonly NotationBar[]; parts: readonly NotationPart[]; grid?: "1/8" | "1/16" | "1/32";
};
export type KeyContext =
  | { key_unspecified: true; fifths: null }
  | { key_unspecified: false; key: string; mode: "major" | "minor"; fifths: number };

export type ClefKind = "treble" | "bass" | "alto" | "percussion";
export type StaffSpec = { number: number; clef: ClefKind };
type Alter = -1 | 0 | 1;
type Spelling = { step: string; octave: number; alter: Alter };
export type PreparedNote = Spelling & {
  sourceIndex: number; pitch: number; accidental?: "sharp" | "flat" | "natural";
};
export const durationTypes = ["whole", "half", "quarter", "eighth", "16th", "32nd", "64th", "128th", "256th", "512th"] as const;
type Rhythm = { tick: number; duration: number; type: typeof durationTypes[number]; dotted: boolean };
export type PreparedChord = Rhythm & {
  kind: "chord"; notes: PreparedNote[]; tieStart: boolean; tieStop: boolean;
};
export type PreparedRest = Rhythm & { kind: "rest"; fullMeasure: boolean };
export type PreparedVoice = { staff: number; voice: number; events: (PreparedChord | PreparedRest)[] };
export type PreparedMeasure = NotationBar & { groupTicks: number; voices: PreparedVoice[] };
type StaffPlan = { staves: 1 | 2; staffSpecs: StaffSpec[]; writtenOctaves: 0 | 1 };
export type PreparedPart = StaffPlan & { name: string; measures: PreparedMeasure[] };
export type PreparedScore = { divisions: number; key: KeyContext; parts: PreparedPart[] };

const circle = {
  major: ["Cb","Gb","Db","Ab","Eb","Bb","F","C","G","D","A","E","B","F#","C#"],
  minor: ["Ab","Eb","Bb","F","C","G","D","A","E","B","F#","C#","G#","D#","A#"],
};
export function keyContext({ key, mode, key_unspecified }: KeyInput): KeyContext {
  const tonic = key?.trim().replace("♭", "b").replace("♯", "#");
  if (!key_unspecified && tonic && (mode === "major" || mode === "minor")) {
    const index = circle[mode].indexOf(tonic);
    if (index >= 0) return { key_unspecified: false, key: tonic, mode, fifths: index - 7 };
  }
  return { key_unspecified: true, fifths: null };
}

const steps = "CDEFGAB";
const natural = [0, 2, 4, 5, 7, 9, 11];
function signature(step: string, fifths: number): Alter {
  if (fifths > 0 && "FCGDAEB".slice(0, fifths).includes(step)) return 1;
  if (fifths < 0 && "BEADGCF".slice(0, -fifths).includes(step)) return -1;
  return 0;
}

export function spellPitch(pitch: number, key: KeyContext): Spelling {
  const fifths = key.fifths ?? 0;
  const pc = pitch % 12;
  // Prefer scale degrees, including Cb and E#. A raised minor seventh
  // takes priority over the chromatic fallback (e.g. C# in D minor).
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i], alter = signature(step, fifths);
    const base = natural[i] + alter;
    const leading = !key.key_unspecified && key.mode === "minor" && steps[(i + 1) % 7] === key.key[0];
    if ((base + 12) % 12 === pc || (leading && alter < 1 && (base + 1) % 12 === pc)) {
      const written = (base + 12) % 12 === pc ? alter : (alter + 1) as Alter;
      return { step, alter: written, octave: (pitch - natural[i] - written) / 12 - 1 };
    }
  }
  const flat = fifths < 0;
  const step = (flat ? "CDDEEFGGAABB" : "CCDDEFFGGAAB")[pc];
  return { step, alter: (pc - natural[steps.indexOf(step)]) as Alter, octave: Math.floor(pitch / 12) - 1 };
}

// GM percussion uses display positions, independent of the key signature.
const drumPositions = new Map([[35, "F3"], [36, "F3"], [37, "C4"], [38, "C4"], [39, "D4"], [40, "C4"],
  [41, "A3"], [43, "B3"], [45, "D4"], [47, "E4"], [48, "F4"], [50, "G4"], [44, "D3"],
  [42, "G4"], [46, "G4"], [49, "A4"], [51, "F4"]]);
function drumPosition(pitch: number): Spelling {
  const [step, octave] = drumPositions.get(pitch) ?? "E4";
  return { step, octave: Number(octave), alter: 0 };
}

export function staffPlan(part: NotationPart): StaffPlan {
  const { notes, sound_binding: sound } = part;
  const preset = sound?.preset_id ?? "";
  // Prefer a recognized binding over the track label and arrangement role.
  function instrument(text: string) {
    if (/drums?|percussion|鼓组|打击乐|^sf2\.b128\./i.test(text)) return "drums";
    if (/bass|cello|tuba|trombone|贝斯|低音提琴|大提琴|大号|长号/i.test(text)) return "bass";
    if (/guitar|吉他/i.test(text)) return "guitar";
    if (/piano|钢琴/i.test(text)) return "piano";
    if (/viola|中提琴/i.test(text)) return "alto";
    if (/violin|flute|clarinet|oboe|trumpet|sax|小提琴|长笛|单簧管|双簧管|小号|萨克斯/i.test(text)) return "treble";
  }
  const family = instrument(preset) ?? instrument(part.name) ?? instrument(part.role_hint ?? "") ?? instrument(part.role ?? "");
  const drums = sound?.midi_channel === 9 || family === "drums" || notes.some(n => n.channel === 9) ||
    [part.role_hint, part.role].some(r => r === "drums" || r === "percussion");
  let min = Infinity, max = -Infinity, total = 0;
  for (const { pitch } of notes) {
    min = Math.min(min, pitch);
    max = Math.max(max, pitch);
    total += pitch;
  }
  const writtenOctaves = !drums && (family === "guitar" || min < 12) ? 1 : 0;
  if (writtenOctaves && max >= 120) throw Error("音轨音域超出 MusicXML 3.1 八度范围。");
  if (!drums && family === "piano" && min <= 52 && max >= 67 && max - min >= 24)
    return { staves: 2, staffSpecs: [{ number: 1, clef: "treble" }, { number: 2, clef: "bass" }], writtenOctaves };
  const low = family === "bass" || (!family && total < 60 * notes.length);
  const clef = drums ? "percussion" : low ? "bass" : family === "alto" ? "alto" : "treble";
  return { staves: 1, staffSpecs: [{ number: 1, clef }], writtenOctaves };
}

export function beatGroup(bar: Pick<NotationBar, "numerator" | "denominator">, quarter = divisions) {
  const compound = bar.denominator === 8 && bar.numerator >= 6 && bar.numerator % 3 === 0;
  return (compound ? 3 : 1) * quarter * 4 / bar.denominator;
}

// Keep aligned long values. Otherwise expose compound beats, the midpoint
// of 4/4, and the next beat for a syncopated attack.
export function splitRhythm(bar: NotationBar, from: number, until: number): Rhythm[] {
  const group = beatGroup(bar), unit = 4 * divisions / bar.denominator;
  const result: Rhythm[] = [];
  for (let tick = from; tick < until;) {
    let available = until - tick;
    if (tick % group) available = Math.min(available, group - tick % group);
    else if (group > unit && !(tick === 0 && available === 2 * group))
      available = Math.min(available, group);
    else if (bar.numerator === 4 && tick < 2 * group && !(tick === 0 && [3, 4].includes(available / group)))
      available = Math.min(available, 2 * group - tick);
    let index = durationTypes.findIndex((_, i) => 4 * divisions / 2 ** i <= available);
    if (index < 0) index = durationTypes.length - 1; // irregular meter change shorter than a 512th
    const base = 4 * divisions / 2 ** index;
    const dotted = base * 1.5 <= available && Number.isInteger(base * 1.5);
    const duration = Math.min(available, dotted ? base * 1.5 : base);
    result.push({ tick, duration, type: durationTypes[index], dotted });
    tick += duration;
  }
  return result;
}

type Attack = { pitch: number; sourceIndex: number; start: number; end: number };
type Chord = { start: number; end: number; tones: Attack[] };

function quantize(notes: readonly SourceNote[], bars: readonly NotationBar[], step: number) {
  const last = bars.at(-1)!, limit = last.tick + last.size;
  const attacks = [];
  for (const [sourceIndex, n] of notes.entries()) {
    const onset = Math.max(bars[0].start, n.start), release = Math.min(last.end, n.start + n.length);
    if (release <= onset) continue;
    let lo = 0, hi = bars.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].start <= onset) lo = mid;
      else hi = mid;
    }
    const bar = bars[lo];
    const local = Math.round((onset - bar.start) * divisions / step) * step;
    const snapped = bar.tick + Math.min(bar.size, local);
    const start = snapped < limit ? snapped : last.tick + Math.floor((last.size - 1) / step) * step;
    attacks.push({ sourceIndex, pitch: n.pitch, onset, release, start, end: 0 });
  }
  attacks.sort((a, b) => a.start - b.start || a.pitch - b.pitch || a.onset - b.onset);
  // Subdivide just the colliding cell, without pushing subsequent attacks
  // down the timeline. Quantize the played length relative to the new onset.
  for (let i = 0; i < attacks.length;) {
    const { start, pitch } = attacks[i];
    let stop = i + 1;
    while (stop < attacks.length && attacks[stop].start === start && attacks[stop].pitch === pitch) stop++;
    const slots = 2 ** Math.ceil(Math.log2(stop - i));
    const width = Math.min(step, limit - start);
    const quantum = Math.max(1, Math.floor(width / slots));
    for (let j = i; j < stop; j++) {
      const a = attacks[j];
      a.start += Math.floor((j - i) * width / slots);
      const length = Math.max(1, Math.round((a.release - a.onset) * divisions / quantum)) * quantum;
      a.end = a.release === last.end ? limit : Math.min(limit, a.start + length);
    }
    i = stop;
  }
  attacks.sort((a, b) => a.start - b.start || a.onset - b.onset || a.pitch - b.pitch);
  const nextPitch = new Map<number, Attack>();
  let next: typeof attacks[number] | undefined;
  for (let i = attacks.length - 1; i >= 0; i--) {
    const a = attacks[i];
    if (attacks[i + 1]?.start > a.start) next = attacks[i + 1];
    if (next && Math.abs(next.onset - a.release) * divisions <= step / 2) a.end = next.start;
    const repeat = nextPitch.get(a.pitch);
    if (repeat && repeat.start > a.start) a.end = Math.min(a.end, repeat.start);
    nextPitch.set(a.pitch, a);
  }
  return attacks;
}

function voices(attacks: Attack[]) {
  const chords: Chord[] = [];
  for (const tone of attacks.sort((a, b) => a.start - b.start || b.end - a.end || a.pitch - b.pitch)) {
    const prev = chords.at(-1);
    if (prev && prev.start === tone.start && prev.end === tone.end && prev.tones.at(-1)!.pitch !== tone.pitch)
      prev.tones.push(tone);
    else chords.push({ start: tone.start, end: tone.end, tones: [tone] });
  }
  const lanes: Chord[][] = [[]];
  for (const chord of chords) {
    let lane = lanes.find(v => !v.length || v.at(-1)!.end <= chord.start);
    if (!lane) {
      if (lanes.length >= 32) throw Error("曲谱事件超限，请缩短区间或减少音轨。");
      lanes.push(lane = []);
    }
    lane.push(chord);
  }
  return lanes;
}

export function accidentalMemory(fifths: number) {
  const memory = new Map<string, number>();
  return (staff: number, step: string, octave: number, alter: number): PreparedNote["accidental"] => {
    const id = staff + ":" + step + octave;
    if ((memory.get(id) ?? signature(step, fifths)) === alter) return;
    memory.set(id, alter);
    return alter === 0 ? "natural" : alter > 0 ? "sharp" : "flat";
  };
}

function markAccidentals(voices: PreparedVoice[], key: KeyContext) {
  const recall = accidentalMemory(key.fifths ?? 0);
  // Accidentals apply in time order across voices, independently per staff
  // and octave. A tie continuation is not a fresh attack in the new bar.
  const attacks = voices.flatMap(({ staff, events }) => events.flatMap(e =>
    e.kind === "chord" && !e.tieStop ? [{ staff, tick: e.tick, notes: e.notes }] : []));
  for (const { staff, notes } of attacks.sort((a, b) => a.tick - b.tick)) {
    for (const n of notes) {
      const accidental = recall(staff, n.step, n.octave, n.alter);
      if (accidental) n.accidental = accidental;
    }
  }
}

export function prepareNotation(input: NotationInput): PreparedScore {
  const { bars, grid = "1/16" } = input;
  const step = divisions * 4 / Number(grid.slice(2));
  const key = keyContext(input);
  if (!bars.length || bars.some(b => !Number.isSafeInteger(b.size) || b.size <= 0 || !(beatGroup(b) > 0)))
    throw Error("invalid_score_measure");
  let remaining = 40000;
  const parts = input.parts.map(part => {
    const plan = staffPlan(part);
    const attacks = quantize(part.notes, bars, step);
    const drums = plan.staffSpecs[0].clef === "percussion";
    const lanes = plan.staffSpecs.flatMap(({ number: staff }) => {
      const selected = attacks.filter(a => plan.staves === 1 || (a.pitch < 60 ? 2 : 1) === staff);
      return voices(selected).map((chords, index) => ({ staff, voice: index + 1, chords, cursor: 0 }));
    });
    const measures = bars.map(bar => {
      const { tick, size } = bar;
      const active: PreparedVoice[] = [];
      for (const lane of lanes) {
        const { staff, voice, chords } = lane;
        if (voice > 1 && (!chords[lane.cursor] || chords[lane.cursor].start >= tick + size)) continue;
        const events: PreparedVoice["events"] = [];
        let pos = 0;
        function fill(until: number, chord?: Chord) {
          if (pos >= until) return;
          const fullMeasure = !chord && pos === 0 && until === size;
          const segments: Rhythm[] = fullMeasure
            ? [{ tick: 0, duration: size, type: "whole", dotted: false }] : splitRhythm(bar, pos, until);
          for (const segment of segments) {
            remaining -= chord?.tones.length ?? 1;
            if (remaining < 0) throw Error("曲谱事件超限，请缩短区间或减少音轨。");
            if (!chord) events.push({ ...segment, kind: "rest", fullMeasure });
            else {
              const notes = chord.tones.map(({ pitch, sourceIndex }) => ({
                pitch, sourceIndex, ...(drums ? drumPosition(pitch) : spellPitch(pitch + 12 * plan.writtenOctaves, key)),
              }));
              const start = tick + segment.tick;
              events.push({ ...segment, kind: "chord", notes, tieStop: chord.start < start,
                tieStart: chord.end > start + segment.duration });
            }
          }
          pos = until;
        }
        while (lane.cursor < chords.length) {
          const chord = chords[lane.cursor];
          if (chord.start >= tick + size) break;
          fill(chord.start - tick);
          fill(Math.min(size, chord.end - tick), chord);
          if (chord.end > tick + size) break;
          lane.cursor++;
        }
        fill(size);
        active.push({ staff, voice, events });
      }
      if (!drums) markAccidentals(active, key);
      return { ...bar, groupTicks: beatGroup(bar), voices: active };
    });
    return { ...plan, name: part.name, measures };
  });
  return { divisions, key, parts };
}
