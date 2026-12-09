import { swingGridBeat } from './arrangement-seam-core.js';
import {
  GenericGrooveAndHarmonyProvider, grooveProviders, instrumentRealizers, nearestOctave, voiceChord, V43_GROOVE_FEELS,
  type MultiStyleGrooveFeel,
} from './arrangement-seam-core.js';
import type {
  GrooveGrid, InstrumentIdiomRealizer, RealizerInput, VoicingPlan,
} from './arrangement-seams.js';
import { IntegrationError } from './contracts.js';
import type { ControlChange, Note } from './contracts.js';
import { parseChordSymbol } from './music-transforms.js';
import { JAZZ_SWING_OFFSET } from './style-engine.js';
import type { StyleBlueprint } from './style-engine.js';

const simpleMeters = [{ numerator: 4, denominator: 4 }, { numerator: 3, denominator: 4 }] as const;
const idiomMeters = [...simpleMeters, { numerator: 6, denominator: 8 }] as const;
const UPPER_FLOOR = 58;
const PHRASE_BARS = 4;
const MIDI_TICK = 1 / 960;
const pc = (pitch: number) => ((pitch % 12) + 12) % 12;

type Chord = ReturnType<typeof parseChordSymbol>;

function guideIntervals({ intervals }: Chord): [number, number] {
  const third = intervals[1] ?? 7;
  const seventh = intervals.find((interval) => interval === 10 || interval === 11)
    ?? (intervals.includes(6) && intervals.includes(9) ? 9 : third === 3 ? 10 : 11);
  return [third, seventh];
}

function ninthInterval({ intervals }: Chord): number {
  return intervals.find((interval) => [13, 14, 15].includes(interval)) ?? 14;
}

class JazzSwingProvider extends GenericGrooveAndHarmonyProvider {
  readonly provider_id = 'jazz_swing_provider';
  readonly supported_meters = simpleMeters;

  buildGrooveGrid(meter: StyleBlueprint['meter'], styleId: string, energy: number, changes?: readonly number[]): GrooveGrid {
    return {
      ...super.buildGrooveGrid(meter, styleId, energy, changes),
      feel: 'jazz_swing', swing_ratio: meter.numerator === 4 && meter.denominator === 4 ? JAZZ_SWING_OFFSET : 0,
    };
  }

  protected voiceHarmonyChord(chord: Chord, low: number, previous: readonly number[], previousChord?: Chord): number[] {
    const [third, seventh] = guideIntervals(chord);
    const fifth = chord.intervals[2] ?? 7;
    const tones = [...new Set([third, fifth, seventh, ninthInterval(chord)].map((interval) => pc(chord.rootPc + interval)))];
    const thirdGuide = pc(chord.rootPc + third);
    const seventhGuide = pc(chord.rootPc + seventh);
    const previousGuides = previousChord ? guideIntervals(previousChord)
      .map((interval) => previous.find((pitch) => pc(pitch) === pc(previousChord.rootPc + interval))) : [];
    const high = Math.min(127, Math.max(76, low + 24));
    let best: number[] = [];
    let bestCost = Infinity;
    if (tones.length === 4) {
      const ordered = tones.sort((a, b) => a - b);
      for (const [i, root] of ordered.entries()) {
        // Make each closed inversion first, then lower its second-highest voice by an octave.
        const inversion = [...ordered.slice(i), ...ordered.slice(0, i).map((pitch) => pitch + 12)];
        const dropped = [inversion[2]! - 12, root, inversion[1]!, inversion[3]!];
        for (let octave = Math.ceil((low - dropped[0]!) / 12) * 12; dropped[3]! + octave <= high; octave += 12) {
          const pitches = dropped.map((pitch) => pitch + octave);
          const motion = pitches.reduce((sum, pitch, index) =>
            sum + Math.abs(pitch - (previous[index] ?? (low + index * 5))), 0);
          const thirdPitch = pitches.find((pitch) => pc(pitch) === thirdGuide)!;
          const seventhPitch = pitches.find((pitch) => pc(pitch) === seventhGuide)!;
          const [priorThird = low + 4, priorSeventh = low + 13] = previousGuides;
          const guideMotion = Math.min(
            Math.abs(thirdPitch - priorThird) + Math.abs(seventhPitch - priorSeventh),
            Math.abs(thirdPitch - priorSeventh) + Math.abs(seventhPitch - priorThird),
          );
          const cost = motion + 2 * guideMotion;
          if (cost < bestCost) {
            best = pitches;
            bestCost = cost;
          }
        }
      }
    }
    return best.length ? best : voiceChord({ ...chord, intervals: [third, seventh, ninthInterval(chord), fifth] }, low, previous);
  }
}

class ModernGrooveProvider extends GenericGrooveAndHarmonyProvider {
  readonly provider_id = 'modern_groove_provider';
  readonly supported_meters = [simpleMeters[0]];

  buildGrooveGrid(meter: StyleBlueprint['meter'], styleId: string, energy: number, changes?: readonly number[]): GrooveGrid {
    const grid = super.buildGrooveGrid(meter, styleId, energy, changes);
    const primary = [0, 7, 10, 14];
    const secondary = [2, 4, 6, 8, 12, 15];
    return {
      ...grid, feel: 'modern_groove', swing_ratio: 0,
      primary_accents: primary, secondary_accents: secondary,
      accent_steps: [...primary, ...secondary].sort((a, b) => a - b),
    };
  }

  protected voiceHarmonyChord(chord: Chord, low: number, previous: readonly number[]): number[] {
    const [third, seventh] = guideIntervals(chord);
    return voiceChord({ ...chord, intervals: [0, third, seventh, ninthInterval(chord)] }, low, previous);
  }
}

class MultiStyleGrooveProvider extends GenericGrooveAndHarmonyProvider {
  readonly provider_id: string;
  readonly supported_meters;

  constructor(readonly feel: MultiStyleGrooveFeel) {
    super();
    this.provider_id = `${feel}_provider`;
    this.supported_meters = feel === 'electronic_four_on_floor' ? [simpleMeters[0]] : idiomMeters;
  }

  buildGrooveGrid(meter: StyleBlueprint['meter'], styleId: string, energy: number, changes?: readonly number[]): GrooveGrid {
    const grid = super.buildGrooveGrid(meter, styleId, energy, changes);
    const driving = this.feel === 'electronic_four_on_floor' || this.feel === 'rock_driving';
    return {
      ...grid, feel: this.feel,
      ...(driving ? { primary_accents: grid.accent_steps, secondary_accents: [], phrase_breath_bars: [] } : {}),
      ...(this.feel === 'orchestral_cinematic' && energy < 0.85 ? { phrase_breath_bars: [3] } : {}),
    };
  }

  protected voiceHarmonyChord(chord: Chord, low: number, previous: readonly number[]): number[] {
    const root = nearestOctave(chord.rootPc, low, 127, low);
    const third = chord.intervals[1] ?? 7;
    switch (this.feel) {
      case 'rock_driving':
        return root !== undefined && root + 12 <= 127 ? [root, root + 7, root + 12] : voiceChord(chord, low, previous);
      case 'guofeng_pentatonic':
        return root !== undefined && root + 14 <= 127 ? [root, root + 7, root + 14] : voiceChord(chord, low, previous);
      case 'orchestral_cinematic':
        return root !== undefined && root + 24 <= 127
          ? [root, root + (chord.intervals[2] ?? 7), root + 12 + third, root + 24]
          : voiceChord(chord, low, previous);
      case 'mandopop_ballad': {
        const triad = chord.intervals.length === 3 && chord.intervals[2] === 7;
        const intervals = triad ? [...chord.intervals, ...(third === 3 ? [10] : []), 14] : chord.intervals;
        const prioritized = [...intervals.filter((interval) => interval !== 7), ...intervals.filter((interval) => interval === 7)];
        return voiceChord({ ...chord, intervals: prioritized }, low, previous);
      }
      case 'electronic_four_on_floor': {
        const intervals = [...new Set([...chord.intervals, ninthInterval(chord), 7, 12 + 9].map(pc))];
        return voiceChord({ ...chord, intervals }, low, previous);
      }
    }
  }
}

const multiStyleProviders = new Map(V43_GROOVE_FEELS.map((feel) => [feel, new MultiStyleGrooveProvider(feel)]));

export function multiStyleGrooveProvider(feel: GrooveGrid['feel']) {
  return feel && feel !== 'jazz_swing' && feel !== 'modern_groove' ? multiStyleProviders.get(feel) : undefined;
}

type BeatRange = { start: number; end: number };
type IdiomPlan = Omit<VoicingPlan, 'symbol'> & { symbol?: string };

function planInput(input: RealizerInput) {
  const voicings: readonly IdiomPlan[] = 'voicings' in input ? input.voicings : input.texture.map((item) => ({
    ...item, bar: Math.floor(item.start_beat / input.groove.beats_per_bar), bass_pitch: item.pitches[0] ?? 43,
  }));
  const range = input.range ?? { start: voicings[0]?.start_beat ?? 0, end: voicings.at(-1)?.end_beat ?? 0 };
  return { voicings, range, channel: input.track.channel, bpm: input.section_context?.bpm ?? 100 };
}

function chordPitchClasses(plan: IdiomPlan): readonly number[] {
  if (!plan.symbol) return [...new Set(plan.pitches.map(pc))];
  const chord = parseChordSymbol(plan.symbol);
  return [...new Set(chord.intervals.map((interval) => pc(chord.rootPc + interval)))];
}

function sortedNotes(notes: Note[]): Note[] {
  return notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}

function noteInRange(pitch: number, start: number, end: number, velocity: number, channel: number, range: BeatRange): Note | undefined {
  const onset = Math.max(start, range.start);
  const release = Math.min(end, range.end);
  if (release > onset) return { pitch, start: onset, length: release - onset, velocity, channel };
}

function fitVoicing(pitches: readonly number[], low: number, high: number): number[] {
  return [...new Set(pitches.flatMap((pitch) => nearestOctave(pitch, low, high, pitch) ?? []))].sort((a, b) => a - b);
}

function patternOnsets(plan: IdiomPlan, groove: GrooveGrid, steps: readonly number[]): number[] {
  const barStart = plan.bar * groove.beats_per_bar;
  return [plan.start_beat, ...steps.map((step) => barStart + step / groove.steps_per_beat)
    .filter((beat) => beat > plan.start_beat && beat < plan.end_beat)];
}


const GUITAR_TUNING = [40, 45, 50, 55, 59, 64] as const;
type GuitarFret = { string: number; fret: number; pitch: number };

function guitarSpacing(pitch: number): number {
  return pitch < 50 ? 7 : pitch < 53 ? 5 : pitch < UPPER_FLOOR ? 3 : 1;
}

function guitarShape(
  tones: readonly number[], low: number, high: number, firstString: number, stringsPresent: boolean,
): GuitarFret[] {
  let best: GuitarFret[] = [];
  let bestScore = -Infinity;
  const stringOptions = GUITAR_TUNING.map((open, string) => Array.from({ length: 20 }, (_, fret) => ({
    string, fret, pitch: open + fret,
  })).filter(({ pitch }) => pitch >= low && pitch <= high && tones.includes(pc(pitch)) &&
    (!stringsPresent || pitch <= 52 || pitch >= UPPER_FLOOR)));
  for (let position = 1; position <= 19; position += 1) {
    const choices = stringOptions.map((options) => options.filter(({ fret }) =>
      fret === 0 || (fret >= position && fret < position + 4)));
    const visit = (string: number, shape: GuitarFret[]) => {
      if (string === GUITAR_TUNING.length) {
        const distinct = new Set(shape.map(({ pitch }) => pc(pitch))).size;
        const score = 12 * distinct + 5 * shape.length - position -
          shape.reduce((sum, { fret }) => sum + 0.22 * fret, 0);
        if (score > bestScore) {
          best = [...shape];
          bestScore = score;
        }
        return;
      }
      visit(string + 1, shape);
      for (const candidate of choices[string]!) {
        if (shape.some(({ pitch }) => candidate.pitch - pitch < guitarSpacing(pitch))) continue;
        shape.push(candidate);
        visit(string + 1, shape);
        shape.pop();
      }
    };
    visit(firstString, []);
  }
  return best;
}

export const guitarFingerstyleRealizer: InstrumentIdiomRealizer = {
  realizer_id: 'guitar_fingerstyle_realizer', supported_roles: ['harmony'], supported_meters: idiomMeters,
  realize(input) {
    const { voicings, range, channel, bpm } = planInput(input);
    const bassPresent = input.section_context?.bass_present === true;
    const stringsPresent = input.section_context?.active_roles.includes('strings') === true;
    const repeated = (input.section_context?.occurrence_index ?? 0) >= 1;
    const [low, high] = input.pitch_corridor ?? [40, 79];
    const shapes = new Map<string, GuitarFret[]>();
    type Pluck = GuitarFret & { start: number; end: number; velocity: number };
    const plucks: Pluck[] = [];
    const active = new Map<number, Pluck>();
    const eighths = Array.from({ length: input.groove.beats_per_bar * 2 }, (_, index) => index * input.groove.steps_per_beat / 2);

    for (const plan of voicings) {
      if (plan.start_beat >= range.end) break;
      const tones = chordPitchClasses(plan);
      for (const held of active.values()) {
        if (held.fret === 0 && held.end === plan.start_beat && tones.includes(pc(held.pitch))) {
          held.end = plan.end_beat;
        }
      }
      const shapeKey = tones.join(',');
      let shape = shapes.get(shapeKey);
      if (!shape) {
        shape = guitarShape(tones, Math.max(low, bassPresent ? UPPER_FLOOR : 40), high, bassPresent ? 3 : 0, stringsPresent);
        shapes.set(shapeKey, shape);
      }
      if (!shape.length) continue;
      const intensity = plan.intensity;
      const strum = intensity >= 0.72;
      const steps = strum ? (input.groove.beats_per_bar === 3 && input.groove.primary_accents.includes(6)
        ? [0, 4, 6, 10] : eighths.filter((_, index) => index % 4 !== 2)) : eighths;
      const onsets = patternOnsets(plan, input.groove, steps);
      const pickup = plan.end_beat - 0.25;
      const hasPickup = repeated && pickup - onsets.at(-1)! >= 0.2;
      if (hasPickup) onsets.push(pickup);
      for (const [index, beat] of onsets.entries()) {
        const embellishment = hasPickup && beat === pickup;
        const strings = embellishment ? [shape.at(-1)!]
          : strum ? (index % 2 ? [...shape].reverse() : shape) : [shape[index % shape.length]!];
        for (const [stroke, fret] of strings.entries()) {
          const delay = strum ? 5 + 10 * stroke / Math.max(1, strings.length - 1) : 5 + 5 * (index % 3);
          const start = beat + delay * bpm / 60000;
          if (start >= plan.end_beat || start >= range.end) continue;
          for (const held of active.values()) {
            // Leave a tick before same-pitch attacks so MIDI rounding cannot turn a release into an overlap.
            if (held.pitch === fret.pitch) held.end = Math.min(held.end, start - MIDI_TICK);
            else if (held.string === fret.string ||
                Math.abs(held.pitch - fret.pitch) < guitarSpacing(Math.min(held.pitch, fret.pitch))) {
              held.end = Math.min(held.end, start);
            }
          }
          const thumb = fret.string <= 2;
          const velocity = Math.round(embellishment ? 41 + 18 * intensity : thumb ? 85 + 15 * intensity : 45 + 25 * intensity);
          const end = fret.fret === 0 ? plan.end_beat : Math.min(plan.end_beat, start + (strum ? 0.6 : 1.15));
          const pluck = { ...fret, start, end, velocity };
          active.set(fret.string, pluck);
          plucks.push(pluck);
        }
      }
    }
    const notes = plucks.flatMap(({ pitch, start, end, velocity }) => noteInRange(pitch, start, end, velocity, channel, range) ?? []);
    return { notes: sortedNotes(notes), cc: [] };
  },
};

export const popPianoCompRealizer: InstrumentIdiomRealizer = {
  realizer_id: 'pop_piano_comp_realizer', supported_roles: ['harmony'], supported_meters: idiomMeters,
  cc_controllers: [64],
  realize(input) {
    const { voicings, range, channel } = planInput(input);
    const [low, high] = input.pitch_corridor ?? [UPPER_FLOOR, 84];
    const gaps = input.section_context?.lead_gaps ?? [];
    const dense = input.section_context?.harmony_dense;
    const sparse = dense || gaps.length > 0;
    const repeated = (input.section_context?.occurrence_index ?? 0) >= 1;
    const notes: Note[] = [];
    const cc: ControlChange[] = [];
    for (const plan of voicings) {
      const start = Math.max(plan.start_beat, range.start);
      const end = Math.min(plan.end_beat, range.end);
      if (start >= end) continue;
      const pitches = fitVoicing(plan.pitches, Math.max(low, UPPER_FLOOR), high);
      if (!pitches.length) continue;
      const velocity = Math.round(52 + 20 * plan.intensity);
      const groove = input.groove;
      const steps = groove.feel === 'modern_groove' ? groove.primary_accents
        : groove.feel === 'jazz_swing' ? [2, groove.steps_per_bar - 2] : groove.primary_accents;
      const hits = patternOnsets(plan, groove, steps);
      const add = (pitchesToPlay: readonly number[], beat: number, release: number, strength: number) => {
        for (const pitch of pitchesToPlay) {
          const note = noteInRange(pitch, beat, Math.min(end, release), strength, channel, range);
          if (note) notes.push(note);
        }
      };
      const before = notes.length;
      if (sparse) {
        // Use rests for high answers. Dense sections still need a light chord pickup under a sounding lead.
        const pickup = plan.start_beat + (plan.end_beat - plan.start_beat) * 0.65;
        const windows = gaps.length ? gaps : [{ start: pickup, end }];
        const top = pitches.at(-1)!;
        const fill = top - 12 >= Math.max(low, 64) ? [top - 12, top] : [top];
        for (const gap of windows) {
          const windowStart = Math.max(gap.start, start);
          const windowEnd = Math.min(gap.end, end);
          if (windowStart >= windowEnd) continue;
          const pick = groove.feel === 'modern_groove' ? hits[1] : groove.feel === 'jazz_swing' ? hits.at(-1) : undefined;
          const swungPick = pick === undefined ? undefined : swingGridBeat(pick, groove);
          const beat = swungPick !== undefined && swungPick >= windowStart && swungPick + 0.12 < windowEnd
            ? swungPick : Math.max(gap.start + 0.1, start);
          const release = Math.min(windowEnd, beat + 0.36);
          if (input.leadNotes?.some((note) => note.start < release && note.start + note.length > beat)) continue;
          add(fill, beat, release, velocity - 7);
        }
        if (dense && notes.length === before) {
          const beat = Math.max(start, pickup);
          const release = Math.min(end, beat + 0.36);
          const pitch = pitches.find((pitch) => !input.leadNotes?.some((note) =>
            note.pitch === pitch && note.start < release && note.start + note.length > beat));
          if (pitch !== undefined) add([pitch], beat, release, velocity - 7);
        }
      } else {
        const [left, ...right] = pitches;
        for (const [index, beat] of hits.entries()) {
          const onset = swingGridBeat(beat, groove);
          const next = swingGridBeat(hits[index + 1] ?? end, groove);
          if (!index || groove.feel !== 'modern_groove') add([left!], onset, onset + 0.75 * (next - onset), velocity - 6);
          add(right, onset + (right.length && next - onset >= 0.1 ? 0.016 : 0),
            onset + (groove.feel === 'modern_groove' ? 0.48 : 0.78) * (next - onset), velocity);
        }
      }
      if (repeated) {
        const top = pitches.at(-1)!;
        const pitch = top + 12 <= high ? top + 12 : top;
        const windows = gaps.length ? gaps : [{ start: plan.start_beat, end: plan.end_beat }];
        for (const gap of windows) {
          const stop = Math.min(plan.end_beat, gap.end);
          const beat = stop - 0.25;
          const release = stop - 0.06;
          if (beat < Math.max(plan.start_beat, gap.start)) continue;
          if (notes.slice(before).some((note) => note.pitch === pitch && note.start < release && note.start + note.length > beat)) continue;
          if (input.leadNotes?.some((note) => note.start < release && note.start + note.length > beat)) continue;
          add([pitch], beat, release, velocity - 12);
        }
      }
      if (notes.length > before && end - start > MIDI_TICK * 2) {
        cc.push({ controller: 64, beat: start, value: 95, channel });
        cc.push({ controller: 64, beat: end - MIDI_TICK, value: 0, channel });
      }
    }
    if (cc.length) cc.push({ controller: 64, beat: range.end, value: 0, channel });
    return { notes: sortedNotes(notes), cc };
  },
};

function mandopopDynamics(input: RealizerInput, intensity: number): 'tacet' | 'build' | 'full' {
  const role = input.section_context?.section_role;
  if (role === 'intro' || role === 'outro' ||
      (role === 'verse' && input.section_context?.occurrence_index === 0 && intensity < 0.55)) return 'tacet';
  if (role === 'pre_chorus') return 'build';
  if (role === 'chorus' || role === 'bridge' || intensity >= 0.68) return 'full';
  return intensity >= 0.42 ? 'build' : 'tacet';
}

export const mandopopPianoBalladRealizer: InstrumentIdiomRealizer = {
  realizer_id: 'mandopop_piano_ballad_realizer', supported_roles: ['harmony'], supported_meters: idiomMeters,
  cc_controllers: [64],
  realize(input) {
    const { voicings, range, channel } = planInput(input);
    const { groove } = input;
    const [low, high] = input.pitch_corridor ?? [55, 86];
    const rightLow = Math.max(62, low);
    const rightHigh = Math.min(86, high);
    const eighthSteps = groove.steps_per_beat / 2;
    const steps = Array.from({ length: groove.steps_per_bar / eighthSteps }, (_, index) => index * eighthSteps);
    const notes: Note[] = [];
    const cc: ControlChange[] = [];
    for (const plan of voicings) {
      const start = Math.max(plan.start_beat, range.start);
      const end = Math.min(plan.end_beat, range.end);
      if (start >= end) continue;
      const before = notes.length;
      const velocity = Math.round(56 + 19 * plan.intensity);
      const add = (pitch: number, onset: number, release: number, strength: number) => {
        const note = noteInRange(pitch, onset, release, strength, channel, range);
        if (note) notes.push(note);
      };
      const chord = plan.symbol ? parseChordSymbol(plan.symbol) : undefined;
      const root = chord?.rootPc ?? plan.pitches[0] ?? plan.bass_pitch;
      const fifth = root + (chord?.intervals[2] ?? 7);
      const support = nearestOctave(root, low, Math.min(66, high), 55);
      const upperSupport = support === undefined ? undefined
        : nearestOctave(fifth, support + 1, Math.min(66, high), support + 7);
      if (support !== undefined) add(support, start, end, velocity - 12);
      if (upperSupport !== undefined) add(upperSupport, start, end, velocity - 15);

      const right = [...new Set(plan.pitches.map((pitch, index) =>
        nearestOctave(pitch, rightLow, rightHigh, 70 + index * 3))
        .filter((pitch): pitch is number => pitch !== undefined && pitch !== support && pitch !== upperSupport))]
        .sort((a, b) => a - b);
      const octaveTop = mandopopDynamics(input, plan.intensity) === 'full' ? [...right].reverse().find((pitch) =>
        pitch - 12 >= rightLow && pitch - 12 !== support && pitch - 12 !== upperSupport) : undefined;
      if (right.length) {
        for (const [index, onset] of patternOnsets(plan, groove, steps).entries()) {
          if (onset < start || onset >= end) continue;
          const step = (onset - plan.bar * groove.beats_per_bar) * groove.steps_per_beat;
          const accent = groove.primary_accents.includes(step);
          const arp = right[index % right.length]!;
          const pitches = accent && octaveTop !== undefined ? [...new Set([arp, octaveTop - 12, octaveTop])] : [arp];
          for (const pitch of pitches) add(pitch, onset, Math.min(end, onset + 0.44), velocity - (accent ? 0 : 7));
        }
      }
      if (notes.length > before && end - start > MIDI_TICK) {
        cc.push({ controller: 64, beat: start, value: 88, channel });
        cc.push({ controller: 64, beat: end - MIDI_TICK, value: 0, channel });
      }
    }
    return { notes: sortedNotes(notes), cc };
  },
};

const MODERN_KICKS = [
  [0, 6, 10], [0, 7, 11], [0, 3, 10, 14], [0, 6, 9],
] as const;

export const walkingAndGrooveBassRealizer: InstrumentIdiomRealizer = {
  realizer_id: 'walking_and_groove_bass_realizer', supported_roles: ['bass'], supported_meters: idiomMeters,
  realize(input) {
    const { voicings, range, channel } = planInput(input);
    const { groove } = input;
    const low = Math.max(28, input.pitch_corridor?.[0] ?? 28);
    // Seven semitones below the minimum upper-voice pitch keeps the foundation LIL-safe.
    const high = Math.min(UPPER_FLOOR - 7, input.pitch_corridor?.[1] ?? 51);
    const phraseStart = voicings[0]?.bar ?? 0;
    const compound = groove.beats_per_bar === 3 && groove.primary_accents.includes(6);
    const notes: Note[] = [];
    let previous = 43;
    for (const [index, plan] of voicings.entries()) {
      const root = nearestOctave(plan.bass_pitch, low, high, previous);
      if (root === undefined) continue;
      if (groove.feel === 'mandopop_ballad') {
        const dynamics = mandopopDynamics(input, plan.intensity);
        if (dynamics === 'tacet') continue;
        const accents = dynamics === 'full'
          ? [...groove.primary_accents, groove.steps_per_bar - groove.steps_per_beat / 2] : [0];
        const hits = patternOnsets(plan, groove, accents);
        const chord = plan.symbol ? parseChordSymbol(plan.symbol) : undefined;
        const fifth = (chord?.rootPc ?? root) + (chord?.intervals[2] ?? 7);
        for (const [hit, start] of hits.entries()) {
          const pitch = hit % 2 ? nearestOctave(fifth, low, high, root + 5) ?? root : root;
          const end = hits[hit + 1] ?? plan.end_beat;
          const note = noteInRange(pitch, start, start + (end - start) * 0.93,
            Math.round(58 + 22 * plan.intensity - hit * 4), channel, range);
          if (note) notes.push(note);
          previous = pitch;
        }
        continue;
      }
      const modern = groove.feel === 'modern_groove';
      const walk = !modern && !compound && (groove.feel === 'jazz_swing' || groove.swing_ratio > 0);
      const electronic = groove.feel === 'electronic_four_on_floor';
      const rock = groove.feel === 'rock_driving';
      const guofeng = groove.feel === 'guofeng_pentatonic';
      const orchestral = groove.feel === 'orchestral_cinematic';
      const energetic = plan.intensity >= 0.72;
      const pulses = (divisions: number) => Array.from({ length: groove.beats_per_bar * divisions },
        (_, i) => i * groove.steps_per_beat / divisions);
      const kick = MODERN_KICKS[(plan.bar - phraseStart) % PHRASE_BARS]!;
      const steps = modern ? [0, ...[3, 7, 10, 14].filter((step) => !kick.some((k) => k === step))]
        : walk ? pulses(1)
        : electronic ? pulses(energetic ? 4 : 2)
        : rock || (orchestral && energetic) ? pulses(2)
        : orchestral ? [0]
        : guofeng || compound ? (groove.primary_accents.length > 1 ? groove.primary_accents : [0, 2 * groove.steps_per_beat])
        : energetic ? (groove.beats_per_bar === 3 ? [0, 4, 8, 10] : [0, 6, 8, 14])
        : groove.beats_per_bar === 3 ? [0, 4, 8] : [0, 8];
      const hits = patternOnsets(plan, groove, steps);
      const next = voicings[index + 1];
      const target = next ? nearestOctave(next.bass_pitch, low, high, root) ?? root : root;
      const approach = [target - 1, target + 1].filter((pitch) => pitch >= low && pitch <= high)
        .sort((a, b) => Math.abs(a - root) - Math.abs(b - root))[0] ?? target;
      const tones = chordPitchClasses(plan);
      const fifth = plan.symbol ? parseChordSymbol(plan.symbol).rootPc + 7 : root + 7;
      let pitch = root;
      for (const [hit, start] of hits.entries()) {
        if (hit > 0) {
          if (walk) {
            if (hit === hits.length - 1) {
              pitch = approach;
            } else {
              const direction = Math.sign(approach - pitch) || (pitch >= high - 2 ? -1 : 1);
              const stepwise = [pitch + direction * 2, pitch + direction, pitch - direction, pitch - direction * 2]
                .filter((p) => p >= low && p <= high);
              const remaining = hits.length - hit - 1;
              const reachable = stepwise.filter((p) => p !== approach && Math.abs(approach - p) <= remaining * 2);
              const options = reachable.length ? reachable : stepwise;
              pitch = options.find((p) => tones.includes(pc(p))) ?? options[0] ?? pitch;
            }
          } else if (rock && next && hit === hits.length - 1) {
            pitch = approach;
          } else {
            const popPulse = energetic && !compound && !modern && !rock && !guofeng && !orchestral;
            const useOctave = electronic ? hit % 2 === 1 : popPulse && hit % 4 === 2;
            const useFifth = rock || orchestral ? hit % 4 === 3 : !electronic && !modern && hit % 2 === 1;
            if (useOctave) {
              const octave = root < (low + high) / 2 ? root + 12 : root - 12;
              pitch = nearestOctave(root, low, high, octave) ?? root;
            } else {
              pitch = useFifth ? nearestOctave(fifth, low, high, root + 4) ?? root : root;
            }
          }
        }
        const end = hits[hit + 1] ?? plan.end_beat;
        const velocity = Math.round(65 + 20 * plan.intensity - (hit ? 6 : 0));
        const gate = electronic ? 0.58 : rock ? 0.77 : modern ? 0.64
          : walk || guofeng || orchestral ? 0.95 : 0.84;
        const onset = walk ? swingGridBeat(start, groove) : start;
        const note = noteInRange(pitch, onset, Math.min(plan.end_beat, onset + (end - start) * gate), velocity, channel, range);
        if (note) notes.push(note);
      }
      previous = pitch;
    }
    return { notes, cc: [] };
  },
};

export const orchestralStringsRealizer: InstrumentIdiomRealizer = {
  realizer_id: 'orchestral_strings_realizer', supported_roles: ['strings'], supported_meters: idiomMeters,
  realize(input) {
    const { voicings, range, channel, bpm } = planInput(input);
    const [low, high] = input.pitch_corridor ?? [UPPER_FLOOR, 88];
    const floor = Math.max(low, UPPER_FLOOR);
    const notes: Note[] = [];
    const cc = new Map<number, ControlChange>();
    const lead = input.leadNotes ?? [];
    const gaps = input.section_context?.lead_gaps ?? [];
    const repeated = (input.section_context?.occurrence_index ?? 0) >= 1;
    const divisi = voicings.map((plan) => {
      const pitches = fitVoicing(plan.pitches, floor, high);
      if (!pitches.length) return pitches;
      const lower = pitches[0]!;
      const upper = pitches.filter((pitch) => pitch - lower >= 7).slice(plan.intensity >= 0.55 ? -3 : -1);
      if (repeated) {
        const tones = chordPitchClasses(plan);
        const top = upper.at(-1) ?? lower;
        for (let pitch = high; pitch >= Math.max(lower + 7, top - 5); pitch -= 1) {
          if (tones.includes(pc(pitch)) && !upper.includes(pitch)) {
            upper.push(pitch);
            break;
          }
        }
      }
      return [lower, ...upper];
    });
    for (const [index, plan] of voicings.entries()) {
      const pitches = divisi[index]!;
      const start = Math.max(range.start, plan.start_beat);
      const end = Math.min(range.end, plan.end_beat);
      if (!pitches.length || start >= end) continue;
      const next = voicings[index + 1];
      const legato = next && next.start_beat === plan.end_beat ? (8 + index % 3) * bpm / 60000 : 0;
      const intensity = Math.max(0, Math.min(1, plan.intensity));
      const velocity = intensity < 0.72
        ? Math.round(50 + 14 * intensity / 0.72)
        : Math.round(70 + 8 * (intensity - 0.72) / 0.28);
      const lowEnergy = intensity < 0.72;
      const archStart = lowEnergy ? 44 + 12 * intensity / 0.72 : 60;
      const archPeak = lowEnergy ? 68 + 5 * intensity / 0.72 : 88;
      const archEnd = lowEnergy ? archStart : 62;
      for (const pitch of pitches) {
        const reattack = next?.start_beat === plan.end_beat && divisi[index + 1]?.includes(pitch);
        const release = plan.end_beat + (reattack ? -Math.min(MIDI_TICK, (end - start) / 10) : legato);
        const note = noteInRange(pitch, start, release, velocity, channel, range);
        if (note) notes.push(note);
      }

      const beforeEnd = end - Math.min(MIDI_TICK, (end - start) / 10);
      const times = [start, start + 0.25 * (end - start), (start + end) / 2, start + 0.75 * (end - start), beforeEnd];
      for (const gap of gaps) {
        const inside = Math.min(beforeEnd, gap.end) - Math.max(start, gap.start);
        if (inside > 0) times.push(Math.max(start, gap.start) + inside / 2);
      }
      for (const beat of times) {
        const phase = Math.max(0, Math.min(1, (beat - plan.start_beat) / (plan.end_beat - plan.start_beat)));
        const breath = phase <= 0.5
          ? archStart + (archPeak - archStart) * phase * 2
          : archPeak + (archEnd - archPeak) * (phase - 0.5) * 2;
        const underLead = lead.some((note) => note.start <= beat && note.start + note.length > beat);
        const inGap = gaps.some((gap) => gap.start <= beat && beat < gap.end);
        const value = Math.round(Math.min(lowEnergy ? 76 : 88, breath + (underLead ? -12 : inGap ? 3 : 0)));
        cc.set(beat, { controller: 11, beat, value, channel });
      }
    }
    return { notes: sortedNotes(notes), cc: [...cc.values()].sort((a, b) => a.beat - b.beat) };
  },
};

export const multiBarDrumsRealizer: InstrumentIdiomRealizer = {
  realizer_id: 'multi_bar_drums_realizer', supported_roles: ['drums'], supported_meters: idiomMeters,
  realize(input) {
    const { voicings, range, channel, bpm } = planInput(input);
    const { groove } = input;
    const [low, high] = input.pitch_corridor ?? [35, 81];
    const bars = [...new Map(voicings.map((plan) => [plan.bar, plan])).values()];
    const notes: Note[] = [];
    const beats = groove.beats_per_bar;
    const compound = beats === 3 && groove.primary_accents.includes(6);
    const modern = groove.feel === 'modern_groove';
    const jazz = groove.feel === 'jazz_swing' || groove.swing_ratio > 0;
    const repeated = (input.section_context?.occurrence_index ?? 0) >= 1;
    for (const [index, plan] of bars.entries()) {
      const position = index % PHRASE_BARS;
      const start = plan.bar * beats;
      const end = start + beats;
      const strength = Math.round(55 + 23 * plan.intensity);
      const turnaround = position === PHRASE_BARS - 1 || index === bars.length - 1;
      const add = (pitch: number, beat: number, velocity: number, layback = 0) => {
        if (pitch < low || pitch > high) return;
        const onset = start + beat + layback;
        const note = noteInRange(pitch, onset, Math.min(end, onset + 0.1), velocity, channel, range);
        if (note) notes.push(note);
      };
      if (groove.feel === 'mandopop_ballad') {
        const dynamics = mandopopDynamics(input, plan.intensity);
        if (dynamics === 'tacet') continue;
        const full = dynamics === 'full';
        const primary = groove.primary_accents.map((step) => step / groove.steps_per_beat);
        const backbeats = compound ? primary.slice(1)
          : groove.secondary_accents.map((step) => step / groove.steps_per_beat).filter((beat) => beat % 2 === 1);
        const fillStart = turnaround ? beats - (full ? 1 : 0.5) : beats;
        for (const beat of full && !compound ? primary : [0]) add(36, beat, strength - (full ? 0 : 14));
        for (const beat of backbeats.filter((beat) => beat < fillStart)) add(full ? 38 : 37, beat, strength - (full ? 5 : 19));
        if (full) {
          if (index === 0) add(49, 0, strength);
          for (let beat = 0; beat < fillStart; beat += 0.5) add(42, beat, strength - (primary.includes(beat) ? 18 : 25));
        }
        if (turnaround) {
          if (full) add(45, beats - 1, strength - 12);
          add(41, beats - 0.5, strength - (full ? 7 : 17));
        }
        continue;
      }
      if (groove.feel === 'guofeng_pentatonic' || groove.feel === 'orchestral_cinematic') {
        const guofeng = groove.feel === 'guofeng_pentatonic';
        if (plan.intensity >= 0.48) {
          for (const [hit, step] of groove.primary_accents.entries()) {
            add(hit ? 41 : 36, step / groove.steps_per_beat, strength - (guofeng ? 14 : 5));
          }
        }
        if (guofeng && (plan.intensity >= 0.32 || position === 0)) {
          add(76, compound ? 0.5 : 1, strength - 21);
          if (plan.intensity >= 0.6 && !groove.phrase_breath_bars.includes(position)) add(77, beats - 0.5, strength - 19);
        }
        if (!guofeng && plan.intensity >= 0.75 && (position === 0 || turnaround)) add(49, 0, strength);
        continue;
      }
      if (groove.feel === 'electronic_four_on_floor' || groove.feel === 'rock_driving') {
        const electronic = groove.feel === 'electronic_four_on_floor';
        const backbeats = compound ? [1.5] : beats === 3 ? [1, 2] : [1, 3];
        const kicks = electronic ? [0, 1, 2, 3] : [0, compound ? 1.5 : 2, beats - 0.5];
        for (const beat of kicks) add(36, beat, strength + 7);
        for (const beat of backbeats) {
          add(38, beat, strength + 4);
          if (electronic) add(39, beat, strength - 2);
        }
        const division = electronic ? 4 : 2;
        for (let hit = 0; hit < beats * division; hit += 1) {
          const open = electronic ? hit % 4 === 2 : hit === beats * division - 1 && position % 2 === 1;
          add(open ? 46 : 42, hit / division, strength - (open ? 10 : 21));
        }
        if (index === 0 && !electronic) add(49, 0, strength + 4);
        if (position === PHRASE_BARS - 1) {
          add(electronic ? 39 : 47, beats - 0.75, strength - 7);
          add(electronic ? 38 : 45, beats - 0.5, strength - 3);
          add(electronic ? 39 : 41, beats - 0.25, strength);
        }
        continue;
      }
      const kicks = modern ? MODERN_KICKS[position]!.map((step) => step / 4)
        : [0, beats / 2, ...(position % 2 ? [beats - 0.5] : [])];
      for (const [hit, beat] of kicks.entries()) add(36, beat, strength + 6 - 6 * (hit > 0 ? 1 : 0));
      const backbeats = beats === 4 ? [1, 3] : compound ? [1.5] : jazz ? [1, 2] : [2];
      const layback = modern ? (3 + position * 1.5) * bpm / 60000 : 0;
      for (const beat of backbeats) {
        add(38, beat, strength, layback);
        if (jazz) add(44, beat, strength - 17);
      }
      for (let eighth = 0; eighth < beats * 2; eighth += 1) {
        if (repeated && turnaround && eighth === beats * 2 - 1 && low <= 46 && high >= 46) {
          add(46, swingGridBeat(eighth / 2, groove), strength - 13);
          continue;
        }
        if (eighth % 2 && eighth === 2 * position + 1) continue;
        const pitch = jazz ? 51 : position % 2 && eighth === beats * 2 - 1 ? 46 : 42;
        add(pitch, swingGridBeat(eighth / 2, groove), strength - (eighth % 2 ? 21 : 14));
      }
      add(38, backbeats[0]! - 0.375 + position * 0.0625, 28 + position * 3, layback);
      if (repeated && turnaround) add(38, beats - 0.375, 34, layback);
      if (plan.intensity >= 0.48 && turnaround) {
        add(47, beats - 0.75, strength - 7);
        add(45, beats - 0.5, strength - 3);
        add(41, beats - 0.25, strength);
      }
    }
    return { notes: sortedNotes(notes), cc: [] };
  },
};

type HarmonyIdiom = 'rock' | 'synth' | 'guofeng' | 'orchestral';

function multiStyleHarmonyRealizer(realizer_id: string, idiom: HarmonyIdiom): InstrumentIdiomRealizer {
  return {
    realizer_id, supported_roles: ['harmony'], supported_meters: idiom === 'synth' ? [simpleMeters[0]] : idiomMeters,
    ...(idiom === 'orchestral' ? { cc_controllers: [11] } : {}),
    realize(input) {
      const { voicings, range, channel, bpm } = planInput(input);
      const [low, high] = input.pitch_corridor ?? [55, 88];
      const notes: Note[] = [];
      const cc: ControlChange[] = [];
      for (const plan of voicings) {
        if (plan.end_beat <= range.start || plan.start_beat >= range.end) continue;
        const energetic = plan.intensity >= 0.72;
        let pitches = fitVoicing(plan.pitches, low, high);
        if (idiom === 'rock') {
          const rootPc = plan.symbol ? parseChordSymbol(plan.symbol).rootPc : plan.pitches[0] ?? plan.bass_pitch;
          const root = nearestOctave(rootPc, low, high - 12, low + 3);
          pitches = root !== undefined ? [root, root + 7, root + 12] : fitVoicing([rootPc, rootPc + 7], low, high);
        }
        if (idiom === 'guofeng' && input.section_context?.pentatonic_pitch_classes) {
          const scale = input.section_context.pentatonic_pitch_classes;
          pitches = pitches.filter((pitch) => scale.includes(pc(pitch)));
          const root = plan.pitches[0] ?? low;
          for (const tone of scale) {
            if (pitches.length >= 4) break;
            if (pitches.some((pitch) => pc(pitch) === tone)) continue;
            const pitch = nearestOctave(tone, low, high, root + 12);
            if (pitch !== undefined) pitches.push(pitch);
          }
          pitches.sort((a, b) => a - b);
        }
        if (!pitches.length) continue;
        const subdivision = idiom === 'synth' && energetic ? 4 : 2;
        const pulsing = idiom === 'guofeng' || (idiom === 'rock' ? !energetic : energetic);
        const steps = pulsing ? Array.from({ length: input.groove.beats_per_bar * subdivision },
          (_, i) => i * input.groove.steps_per_beat / subdivision) : [];
        const hits = patternOnsets(plan, input.groove, steps);
        const phrasePosition = (plan.bar - voicings[0]!.bar) % PHRASE_BARS;
        const breath = input.groove.phrase_breath_bars.includes(phrasePosition);
        for (const [index, beat] of hits.entries()) {
          const next = hits[index + 1] ?? plan.end_beat;
          const gap = input.section_context?.lead_gaps.some(({ start, end }) => start <= beat && beat < end);
          if (idiom === 'guofeng' && index % 2 && !gap &&
              (input.leadNotes?.length || !energetic || breath)) continue;
          const cycle = Math.max(1, 2 * (pitches.length - 1));
          const phase = index % cycle;
          const arp = idiom === 'guofeng' || (idiom === 'synth' && pulsing);
          const tones = arp ? [pitches[Math.min(phase, cycle - phase)] ?? pitches[0]!] : pitches;
          const gate = idiom === 'rock' && pulsing ? 0.48 : idiom === 'synth' && pulsing ? 0.66
            : idiom === 'orchestral' && breath && index === hits.length - 1 ? 0.72 : 0.94;
          for (const [voice, pitch] of tones.entries()) {
            const delay = idiom === 'guofeng' && index ? 6 * bpm / 60000 : idiom === 'rock' && energetic ? voice * 0.015 : 0;
            const note = noteInRange(pitch, beat + delay, beat + (next - beat) * gate,
              Math.round(58 + 30 * plan.intensity + (gap ? 4 : 0) - voice * 3), channel, range);
            if (note) notes.push(note);
          }
        }
        if (idiom === 'orchestral') {
          const start = Math.max(range.start, plan.start_beat);
          const end = Math.min(range.end, plan.end_beat);
          cc.push({ controller: 11, beat: start, value: Math.round(63 + 21 * plan.intensity), channel },
            { controller: 11, beat: (start + end) / 2, value: Math.round(81 + 29 * plan.intensity), channel },
            { controller: 11, beat: start + (end - start) * 0.9, value: Math.round(67 + 20 * plan.intensity), channel });
        }
      }
      return { notes: sortedNotes(notes), cc };
    },
  };
}

const rockPowerChord = multiStyleHarmonyRealizer('rock_power_chord_realizer', 'rock');
const synthArpPulse = multiStyleHarmonyRealizer('synth_arp_pulse_realizer', 'synth');
const guofengPluckArp = multiStyleHarmonyRealizer('guofeng_pluck_arp_realizer', 'guofeng');
const orchestralHarmony = multiStyleHarmonyRealizer('orchestral_harmony_realizer', 'orchestral');

export interface ArrangementPreset {
  readonly preset_id: string;
  readonly provider_id: string;
  readonly realizer_ids: Readonly<Record<string, string>>;
  readonly section_realizer_overrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly default_policy_id: string;
  readonly default_taste_profile_id: string;
}

const pianoBand = Object.freeze({
  harmony: popPianoCompRealizer.realizer_id, bass: walkingAndGrooveBassRealizer.realizer_id,
  strings: orchestralStringsRealizer.realizer_id, drums: multiBarDrumsRealizer.realizer_id,
});
const guitarBand = Object.freeze({ ...pianoBand, harmony: guitarFingerstyleRealizer.realizer_id });
const balanced = { default_policy_id: 'default_balanced', default_taste_profile_id: 'balanced_default' };
const jazzSwingProvider = new JazzSwingProvider();
const modernGrooveProvider = new ModernGrooveProvider();

function multiStylePreset(
  preset_id: string, feel: MultiStyleGrooveFeel, harmony: InstrumentIdiomRealizer,
  default_policy_id: string, default_taste_profile_id = balanced.default_taste_profile_id,
): ArrangementPreset {
  return Object.freeze({
    preset_id, provider_id: multiStyleProviders.get(feel)!.provider_id, default_policy_id, default_taste_profile_id,
    realizer_ids: Object.freeze({ ...pianoBand, harmony: harmony.realizer_id }),
  });
}

export const ARRANGEMENT_PRESETS = Object.freeze({
  pop_ballad_band: Object.freeze({
    preset_id: 'pop_ballad_band', provider_id: 'generic_default', realizer_ids: guitarBand, ...balanced,
    section_realizer_overrides: Object.freeze({ chorus: Object.freeze({ harmony: popPianoCompRealizer.realizer_id }) }),
  }),
  acoustic_folk_idiom: Object.freeze({
    preset_id: 'acoustic_folk_idiom', provider_id: 'generic_default', realizer_ids: guitarBand,
    default_policy_id: 'folk_intimate', default_taste_profile_id: 'intimate_acoustic',
  }),
  jazz_combo_modular: Object.freeze({
    preset_id: 'jazz_combo_modular', provider_id: jazzSwingProvider.provider_id, realizer_ids: pianoBand, ...balanced,
  }),
  cinematic_orchestral: Object.freeze({
    preset_id: 'cinematic_orchestral', provider_id: 'generic_default', realizer_ids: pianoBand,
    default_policy_id: 'orchestral_wide', default_taste_profile_id: 'cinematic_dramatic',
  }),
  modern_groove_rnb: Object.freeze({
    preset_id: 'modern_groove_rnb', provider_id: modernGrooveProvider.provider_id, realizer_ids: pianoBand, ...balanced,
  }),
  electronic_synthwave: multiStylePreset('electronic_synthwave', 'electronic_four_on_floor', synthArpPulse, 'electronic_punch'),
  band_rock_anthem: multiStylePreset('band_rock_anthem', 'rock_driving', rockPowerChord, 'rock_driving'),
  guofeng_ensemble: multiStylePreset('guofeng_ensemble', 'guofeng_pentatonic', guofengPluckArp, 'guofeng_airy'),
  orchestral_symphonic: multiStylePreset('orchestral_symphonic', 'orchestral_cinematic', orchestralHarmony, 'orchestral_wide', 'cinematic_dramatic'),
  mandopop_ballad_ensemble: multiStylePreset('mandopop_ballad_ensemble', 'mandopop_ballad', mandopopPianoBalladRealizer, 'mandopop_ballad'),
} satisfies Record<string, ArrangementPreset>);

export function resolveArrangementPreset(id: string): ArrangementPreset {
  if (Object.hasOwn(ARRANGEMENT_PRESETS, id)) return ARRANGEMENT_PRESETS[id as keyof typeof ARRANGEMENT_PRESETS];
  throw new IntegrationError('invalid_input', 'unknown_arrangement_preset');
}

export function listArrangementPresets(): readonly ArrangementPreset[] {
  return Object.values(ARRANGEMENT_PRESETS);
}

let registered = false;

export function registerBuiltinIdiomSeams(): void {
  if (registered) return;
  grooveProviders.register(jazzSwingProvider);
  grooveProviders.register(modernGrooveProvider);
  for (const provider of multiStyleProviders.values()) grooveProviders.register(provider);
  for (const realizer of [guitarFingerstyleRealizer, popPianoCompRealizer, walkingAndGrooveBassRealizer,
    orchestralStringsRealizer, multiBarDrumsRealizer, mandopopPianoBalladRealizer, rockPowerChord, synthArpPulse, guofengPluckArp, orchestralHarmony]) instrumentRealizers.register(realizer);
  registered = true;
}

registerBuiltinIdiomSeams();
