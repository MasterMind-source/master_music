import { voiceChord, type GrooveGrid } from './arrangement-seam-core.js';
import type { StyleRecipe } from './style-recipe.js';
import type { StyleProfile } from './style-engine.js';
import { IntegrationError, Note, ControlChange } from './contracts.js';
import { FormSectionSpec, MelodyDirective } from './form-engine.js';
import { JAZZ_SWING_OFFSET, StyleBlueprint, StyleSectionBlueprint, resolveMelodyDirective } from './style-engine.js';
import { parseChordSymbol } from './music-transforms.js';
import { ArrangerPatternSpec, matchesArrangerFilter } from './arranger-pattern-spec.js';
import { compilePatternArranger } from './arranger-patterns.js';
import { leadRests, trimBedCollisions } from './arranger-phrasing.js';
import { compileGenericSeamArranger, GENERIC_SEAM_ARRANGER_ID } from './arrangement-spec.js';

export { compilePatternArranger, ArrangerLibrary };
export { validateArrangerPatternSpec } from './arranger-pattern-spec.js';
export type { ArrangerPatternSpec };
import { ArrangerLibrary } from './arranger-library.js';

export interface ArrangementRecipe {
  tracks: Array<{ track_id: string; notes: Note[]; cc?: ControlChange[] }>;
  section_ids: string[];
}

export interface ArrangerDescriptor {
  arranger_id: string;
  name: string;
  description: string;
  tags: string[];
  supported_modes: Array<'augment' | 'delegate_stage'>;
  delegatable_stages: Array<'accompaniment' | 'glue'>;
  supported_styles: string[];
  supported_forms: string[];
  source: 'builtin' | 'learned_midi' | 'user_saved';
  builtin: boolean;
  supported_meters: Array<{ numerator: number; denominator: number }>;
  glue_roles: string[];
  glue_pitch_range: [number, number];
  glue_cc_controllers: number[];
  enhanceBlueprint(blueprint: StyleBlueprint, overrides?: Record<string, Partial<FormSectionSpec>>): StyleBlueprint;
  planAccompaniment(
    blueprint: StyleBlueprint, tracks: readonly AccompanimentTrack[], range: BeatRange, leadNotes?: readonly Note[],
  ): ArrangementRecipe;
  planGlue(blueprint: StyleBlueprint, tracks: readonly AccompanimentTrack[], leadNotes: readonly Note[], range: BeatRange): ArrangementRecipe;
}

export interface AccompanimentTrack {
  track_id: string;
  role: string;
  channel: number;
}

const jazzDirectives: Record<string, MelodyDirective> = {
  intro: { melody_mode: 'tacet_rest', target_rest_ratio: 0.9, phrasing_hint: 'Leave the opening entirely to the rhythm section.' },
  head_a1: { melody_mode: 'new_theme', register_band: 'mid', target_rest_ratio: 0.35 },
  head_a2: { melody_mode: 'motif_variation', register_band: 'mid', target_rest_ratio: 0.4 },
  bridge_b: { melody_mode: 'improvised_solo', register_band: 'high', target_rest_ratio: 0.25 },
  solo_chorus: { melody_mode: 'improvised_solo', register_band: 'high', target_rest_ratio: 0.2 },
  head_a3: { melody_mode: 'question_answer', register_band: 'mid', target_rest_ratio: 0.45 },
  outro: { melody_mode: 'motif_variation', register_band: 'low', target_rest_ratio: 0.55 },
};

function enhanceJazzBlueprint(
  blueprint: StyleBlueprint,
  overrides?: Record<string, Partial<FormSectionSpec>>,
): StyleBlueprint {
  return {
    ...blueprint,
    swing_ratio: JAZZ_SWING_OFFSET,
    sections: blueprint.sections.map((section) => {
      const sectionId = section.id ?? '';
      const directive = section.melody_directive ?? jazzDirectives[sectionId];
      if (!directive) return section;
      const rolesOverridden = (overrides?.[sectionId] ?? overrides?.[section.name])?.active_roles !== undefined;
      const activeRoles = section.active_roles.filter((role) =>
        !(role === 'lead' && directive.melody_mode === 'tacet_rest') && !(role === 'strings' && sectionId === 'intro'));
      if (sectionId !== 'intro' && blueprint.role_profiles.strings && !rolesOverridden && !activeRoles.includes('strings')) {
        activeRoles.push('strings');
      }
      return {
        ...section,
        active_roles: activeRoles,
        melody_directive: resolveMelodyDirective(directive, blueprint.role_profiles.lead!.pitch_range),
      };
    }),
  };
}

type Chord = ReturnType<typeof parseChordSymbol>;
type BeatRange = { start: number; end: number };
const SWUNG_EIGHTH = 0.5 + JAZZ_SWING_OFFSET;

export function rootlessVoicing(chord: Chord, previous?: number[]): number[] {
  const upperTones = chord.intervals.slice(1, 4).filter((interval) => interval < 12);
  const extension = chord.intervals.find((interval) => interval >= 12);
  const suspended = chord.intervals.includes(2) || chord.intervals.includes(5);
  const tones = chord.intervals.length === 2 ? [upperTones[0]!, 0]
    : [...upperTones, ...(extension !== undefined ? [extension] : suspended ? [] : [14])];
  const inversions = tones.map((_, index) => [...tones.slice(index), ...tones.slice(0, index)]);
  const candidates = inversions.flatMap((inversion) => [36, 48, 60, 72].map((octave) => {
    const pitches: number[] = [];
    for (const interval of inversion) {
      let pitch = octave + (chord.rootPc + interval) % 12;
      while (pitch <= (pitches.at(-1) ?? 0)) pitch += 12;
      pitches.push(pitch);
    }
    return pitches;
  }));
  const score = (pitches: number[]) => pitches.reduce((motion, pitch, index) =>
    motion + Math.abs(pitch - (previous?.[index] ?? (56 + index * 4))), 0);
  const preferred = candidates.filter((pitches) => pitches[0]! >= 56 && pitches.at(-1)! <= 78)
    .sort((a, b) => score(a) - score(b))[0];
  if (preferred) return preferred;

  // Lift the most compact inversion by whole octaves, retaining its chord tones.
  const fallback = candidates.reduce((best, pitches) =>
    pitches.at(-1)! - pitches[0]! < best.at(-1)! - best[0]! ? pitches : best);
  const lift = 12 * Math.max(0, Math.ceil((56 - fallback[0]!) / 12));
  return fallback.map((pitch) => pitch + lift);
}

function jazzBars(blueprint: StyleBlueprint) {
  if (blueprint.meter.numerator !== 4 || blueprint.meter.denominator !== 4) {
    throw new IntegrationError('precondition', 'jazz_combo_requires_4_4');
  }
  return blueprint.sections.flatMap((section) => {
    if (!section.harmony_progression.length) throw new IntegrationError('precondition', 'arranger_section_harmony_missing');
    return Array.from({ length: section.end_bar - section.start_bar }, (_, index) => ({
      section,
      beat: (section.start_bar + index) * 4,
      chord: parseChordSymbol(section.harmony_progression[index % section.harmony_progression.length]!),
    }));
  });
}

function sectionsInRange(blueprint: StyleBlueprint, range: BeatRange) {
  return blueprint.sections.filter((section) => section.start_bar * 4 < range.end && section.end_bar * 4 > range.start);
}

function bassRoot(chord: Chord, bar: number, energy: number): number {
  const pitch = 36 + (chord.bassPc ?? chord.rootPc);
  return energy >= 0.42 && bar % 2 === 1 && pitch < 40 ? pitch + 12 : pitch;
}

function walkingPitches(root: number, target: number, direction: number): number[] {
  const step = root + direction * 2;
  const approach = target - direction >= 36 && target - direction <= 55 ? target - direction : target + direction;
  const neighbor = 2 * target - approach;
  const movement = approach - step;
  const passing = Math.abs(neighbor - step) <= 4 && neighbor >= 36 && neighbor <= 55 && neighbor !== step
    ? neighbor
    : step + Math.sign(movement) * Math.min(4, Math.max(0, Math.abs(movement) - 1));
  return [root, step, passing === step ? step + direction : passing, approach];
}

function planJazzAccompaniment(
  blueprint: StyleBlueprint,
  tracks: readonly AccompanimentTrack[],
  range: BeatRange,
): ArrangementRecipe {
  const selected = sectionsInRange(blueprint, range);
  const bars = jazzBars(blueprint);
  return {
    section_ids: selected.map((section) => section.id ?? section.name),
    tracks: tracks.flatMap(({ track_id, role, channel }) => {
      if (!['bass', 'harmony', 'drums'].includes(role) || !selected.some((section) => section.active_roles.includes(role))) return [];
      const notes: Note[] = [];
      const cc: ControlChange[] = [];
      const addNote = (pitch: number, start: number, length: number, velocity: number) => {
        if (start >= range.start && start + length <= range.end) notes.push({ pitch, start, length, velocity, channel });
      };
      let previousVoicing: number[] | undefined;
      for (const [index, { section, beat, chord }] of bars.entries()) {
        if (beat >= range.end || !section.active_roles.includes(role)) continue;
        const energy = section.energy_target;
        if (role === 'bass') {
          const root = bassRoot(chord, index, energy);
          if (energy < 0.42) {
            const fifth = root + (chord.intervals[2] ?? chord.intervals[1] ?? 7);
            addNote(root, beat, 1.85, Math.round(37 + energy * 20));
            addNote(fifth, beat + 2, 1.85, Math.round(34 + energy * 20));
          } else {
            const next = bars[index + 1] ?? bars[index]!;
            const target = bassRoot(next.chord, index + 1, next.section.energy_target);
            walkingPitches(root, target, index % 2 === 0 ? 1 : -1).forEach((pitch, offset) =>
              addNote(pitch, beat + offset, 0.91, Math.round(48 + energy * 22 + (offset % 2 ? 0 : 4))));
          }
        } else if (role === 'harmony') {
          const voicing = rootlessVoicing(chord, previousVoicing);
          previousVoicing = voicing;
          const headPattern = index % 2 ? [SWUNG_EIGHTH, 2 + SWUNG_EIGHTH] : [0, 1 + SWUNG_EIGHTH];
          const pattern = energy < 0.42 ? [0] : energy < 0.65 ? headPattern
            : index % 2 ? [SWUNG_EIGHTH, 1 + SWUNG_EIGHTH, 2 + SWUNG_EIGHTH, 3 + SWUNG_EIGHTH]
              : [0, SWUNG_EIGHTH, 1 + SWUNG_EIGHTH, 2 + SWUNG_EIGHTH];
          for (const offset of pattern) {
            const start = beat + offset;
            const length = energy < 0.42 ? 2.4 : Math.min(0.62, 3.95 - offset);
            if (start < range.start || start + length > range.end) continue;
            for (const pitch of voicing) addNote(pitch, start, length, Math.round((energy < 0.42 ? 38 : 47) + energy * 24));
            if (energy >= 0.42) {
              cc.push({ controller: 64, beat: start, value: 78, channel });
              cc.push({ controller: 64, beat: start + length - 0.04, value: 0, channel });
            }
          }
        } else {
          const barInSection = index - section.start_bar;
          const fill = energy >= 0.65 && barInSection % 8 === 7;
          const ride = energy < 0.42 ? [0, 2] : fill ? [0, 1, 1 + SWUNG_EIGHTH]
            : [0, 1, 1 + SWUNG_EIGHTH, 2, 3, 3 + SWUNG_EIGHTH];
          for (const offset of ride) {
            const accent = energy >= 0.42 && (offset === 1 || offset === 3) ? 7 : 0;
            addNote(51, beat + offset, 0.12, Math.round((energy < 0.42 ? 32 : 51) + energy * 22 + accent));
          }
          for (const offset of [1, 3]) {
            addNote(44, beat + offset, 0.11, Math.round((energy < 0.42 ? 26 : 37) + energy * 14));
          }
          if (energy >= 0.42) {
            for (let offset = 0; offset < (fill ? 2 : 4); offset += 1) {
              addNote(36, beat + offset, 0.1, Math.round(28 + Math.min(energy, 0.65) * 15));
            }
          }
          if (fill) {
            addNote(38, beat + 2, 0.11, 42);
            addNote(48, beat + 2 + SWUNG_EIGHTH, 0.11, 38);
            addNote(45, beat + 3 + SWUNG_EIGHTH, 0.11, 44);
          } else if (energy >= 0.65 && barInSection % 4 === 3) {
            addNote(38, beat + 2 + SWUNG_EIGHTH, 0.11, Math.round(27 + energy * 10));
          }
        }
      }
      notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      if (role === 'harmony') {
        if (cc[0]?.beat !== range.start) cc.unshift({ controller: 64, beat: range.start, value: 0, channel });
        cc.push({ controller: 64, beat: range.end - Math.min(0.02, (range.end - range.start) / 4), value: 0, channel });
      }
      return [{ track_id, notes, ...(role === 'harmony' ? { cc } : {}) }];
    }),
  };
}

const GLUE_PITCHES = Array.from({ length: 16 }, (_, index) => 57 + index);
const LEAD_CLEARANCE = 0.25;

function guidePitches(chord: Chord, previous: number[]): number[] {
  const [, first, second] = chord.intervals;
  const guide = second === undefined ? [first!, 0] : [first!, chord.intervals.find((tone) => tone >= 10 && tone <= 11) ??
    (chord.intervals.length === 4 && chord.intervals[3] === 9 && second === 6 ? 9 : second)];
  const pitches = guide.map((interval) => GLUE_PITCHES.filter((pitch) => pitch % 12 === (chord.rootPc + interval) % 12));
  const pairs = pitches[0]!.flatMap((low) => pitches[1]!.map((high) => [low, high].sort((a, b) => a - b)));
  const motion = ([low, high]: number[]) => Math.abs(low! - previous[0]!) + Math.abs(high! - previous[1]!);
  return pairs.sort((a, b) => motion(a) - motion(b) || a[0]! - b[0]! || a[1]! - b[1]!)[0]!;
}

function sectionPickup(nextChord: Chord, start: number, anchor: number): Note[] {
  const [, first, fifth] = nextChord.intervals;
  const targetIntervals = first === 3 || first === 4 ? [first, fifth!] : [fifth ?? first!];
  const targets = GLUE_PITCHES.filter((pitch) => targetIntervals.some((tone) => pitch % 12 === (nextChord.rootPc + tone) % 12))
    .sort((a, b) => Math.abs(a - anchor) - Math.abs(b - anchor) || a - b);
  const target = targets[0]!;
  const direction = target >= 59 ? 1 : -1;
  return [LEAD_CLEARANCE, LEAD_CLEARANCE + SWUNG_EIGHTH, 1 + LEAD_CLEARANCE].map((offset, index) => ({
    pitch: target - direction * (2 - index), start: start + offset, length: 0.3, velocity: 62,
  }));
}

function planJazzGlue(
  blueprint: StyleBlueprint,
  tracks: readonly AccompanimentTrack[],
  leadNotes: readonly Note[],
  range: BeatRange,
): ArrangementRecipe {
  const sections = sectionsInRange(blueprint, range).filter((section) => section.active_roles.includes('strings'));
  const bars = jazzBars(blueprint);
  const chordsByBeat = new Map(bars.map(({ beat, chord }) => [beat, chord]));
  const { gaps, sounding } = leadRests(leadNotes, range);
  const notes: Note[] = [];
  let previous = [60, 67];
  const guideBySection = new Map<StyleSectionBlueprint, Note[]>();
  for (const { section, beat, chord } of bars) {
    if (beat >= range.end) break;
    if (!section.active_roles.includes('strings')) continue;
    previous = guidePitches(chord, previous);
    const start = Math.max(beat, range.start);
    const end = Math.min(beat + 3.5, range.end);
    if (end - start < 0.125) continue;
    const guides = guideBySection.get(section) ?? [];
    guides.push(...previous.map((pitch) => ({
      pitch, start, length: end - start, velocity: Math.round(42 + section.energy_target * 14),
    })));
    guideBySection.set(section, guides);
  }

  for (const section of sections) {
    const sectionStart = section.start_bar * 4;
    const sectionEnd = section.end_bar * 4;
    const start = Math.max(range.start, sectionStart);
    const end = Math.min(range.end, sectionEnd);
    const guides = guideBySection.get(section) ?? [];
    const pickupStart = sectionEnd - 2;
    const nextChord = chordsByBeat.get(sectionEnd);
    const pickup = section.role !== 'outro' && section.id !== 'outro' && nextChord && start <= pickupStart && end === sectionEnd &&
      !sounding.some((span) => span.start < sectionEnd && span.end > pickupStart)
      ? sectionPickup(nextChord, pickupStart, guides.at(-1)?.pitch ?? 65) : [];
    const responses: Note[] = [];
    if (leadNotes.length) {
      for (const gap of gaps) {
        const responseStart = Math.max(start, gap.start) + LEAD_CLEARANCE;
        const responseEnd = Math.min(pickup.length ? pickupStart : end, gap.end) - LEAD_CLEARANCE;
        if (responseEnd - responseStart < 1) continue;
        const attacks: number[] = [];
        for (let beat = Math.floor(responseStart); beat < responseEnd && attacks.length < 3; beat += 1) {
          for (const offset of [0, SWUNG_EIGHTH]) {
            if (beat + offset >= responseStart && beat + offset + 0.24 <= responseEnd) attacks.push(beat + offset);
            if (attacks.length === 3) break;
          }
        }
        if (attacks.length < 2) {
          // A short rest can land between song-grid attacks. Anchor the same
          // swung subdivision to the rest so both notes retain their clearance.
          attacks.splice(0, attacks.length, responseStart, responseStart + SWUNG_EIGHTH);
        }
        const chord = chordsByBeat.get(Math.floor(attacks[0]! / 4) * 4)!;
        const pitches = GLUE_PITCHES.filter((pitch) => gap.lastPitch === undefined || Math.abs(pitch - gap.lastPitch) > 2);
        const ref = gap.lastPitch ?? 65;
        const candidates = pitches.sort((a, b) => {
          const chordTone = (pitch: number) => chord.intervals.some((interval) => (chord.rootPc + interval) % 12 === pitch % 12);
          return Number(chordTone(b)) - Number(chordTone(a)) || Math.abs(a - ref) - Math.abs(b - ref) || a - b;
        });
        responses.push(...attacks.map((attack, index) => ({
          pitch: candidates[index]!, start: attack, length: 0.24, velocity: 58 + index * 3,
        })));
      }
    }

    const phrases = [...responses, ...pickup];
    // Keep on-channel note-offs unambiguous when a phrase shares a guide pitch.
    notes.push(...trimBedCollisions(guides, phrases));
    notes.push(...phrases);
  }
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  return {
    section_ids: sections.map((section) => section.id ?? section.name),
    tracks: tracks.filter((track) => track.role === 'strings').map(({ track_id, channel }) => ({
      track_id,
      notes: notes.map((note) => ({ ...note, channel })),
      cc: [
        { controller: 11, beat: range.start, value: 55, channel },
        { controller: 11, beat: (range.start + range.end) / 2, value: 78, channel },
        { controller: 11, beat: range.end - Math.min(0.02, (range.end - range.start) / 4), value: 52, channel },
      ],
    })),
  };
}

export class ArrangerRegistry {
  private readonly descriptors: ArrangerDescriptor[] = [{
    arranger_id: 'jazz_combo',
    name: 'Jazz Combo',
    description: 'Acoustic small-group 4/4 swing with walking bass, rootless comping, and ride cymbal.',
    tags: ['jazz', 'swing', 'combo', 'acoustic'],
    supported_modes: ['augment', 'delegate_stage'],
    delegatable_stages: ['accompaniment', 'glue'],
    supported_styles: ['jazz_swing'],
    supported_forms: ['jazz_aaba'],
    source: 'builtin', builtin: true, supported_meters: [{ numerator: 4, denominator: 4 }],
    glue_roles: ['strings'], glue_pitch_range: [57, 72], glue_cc_controllers: [11],
    enhanceBlueprint: enhanceJazzBlueprint,
    planAccompaniment: planJazzAccompaniment,
    planGlue: planJazzGlue,
  }, compilePatternArranger({
    schema_version: 1, arranger_id: 'acoustic_folk', name: 'Acoustic Folk', description: 'Meter-generalized acoustic folk accompaniment and strings glue.',
    tags: ['folk', 'acoustic'], source: 'builtin', builtin: true,
    supported_styles: ['acoustic_folk', 'pop_ballad'], supported_forms: ['pop_standard', 'compact_6part'],
    supported_meters: [{ numerator: 4, denominator: 4 }, { numerator: 3, denominator: 4 }, { numerator: 6, denominator: 8 }], glue_roles: ['strings'], glue_pitch_range: [55, 76], glue_cc_controllers: [11],
    energy_tiers: { low_max: 0.4, mid_max: 0.68 },
    accompaniment: {
      low: { harmony: { mode: 'fingerpick_arp' }, bass: { mode: 'root_pedal' }, drums: { mode: 'tacet' } },
      mid: { harmony: { mode: 'fingerpick_arp' }, bass: { mode: 'folk_alternating' }, drums: { mode: 'tacet' } },
      high: { harmony: { mode: 'strum_groove' }, bass: { mode: 'root_fifth' }, drums: { mode: 'folk_light_perc', velocity: 52 } },
    }, glue: { bed_mode: 'sustained_pad', response_mode: 'lyrical_counter_fill', pickup_mode: 'diatonic_swell', onset_steps: [0] },
  }), compilePatternArranger({
    schema_version: 1, arranger_id: 'light_orchestral', name: 'Light Orchestral', description: 'Meter-generalized light orchestral accompaniment and strings glue.',
    tags: ['orchestral', 'cinematic'], source: 'builtin', builtin: true,
    supported_styles: ['light_orchestral', 'cinematic'], supported_forms: ['classical_aba', 'compact_6part', 'pop_standard'],
    supported_meters: [{ numerator: 4, denominator: 4 }, { numerator: 3, denominator: 4 }, { numerator: 6, denominator: 8 }], glue_roles: ['strings'], glue_pitch_range: [55, 79], glue_cc_controllers: [11],
    energy_tiers: { low_max: 0.4, mid_max: 0.68 },
    accompaniment: {
      low: { harmony: { mode: 'block_comp', onset_steps: [0] }, bass: { mode: 'cello_legato', onset_steps: [0] }, drums: { mode: 'tacet' } },
      mid: { harmony: { mode: 'orchestral_spread' }, bass: { mode: 'cello_legato' }, drums: { mode: 'tacet' } },
      high: { harmony: { mode: 'ostinato_pulse' }, bass: { mode: 'cello_legato' }, drums: { mode: 'orchestral_perc', velocity: 58 } },
    }, glue: { bed_mode: 'guide_tones', response_mode: 'lyrical_counter_fill', pickup_mode: 'diatonic_swell', onset_steps: [0] },
  })];
  private readonly library?: ArrangerLibrary;

  constructor(workspaceRoot?: string) { if (workspaceRoot) this.library = new ArrangerLibrary(workspaceRoot); }

  async list(filters: { style_id?: string; form_id?: string; tag?: string } = {}): Promise<ArrangerDescriptor[]> {
    const learned = this.library ? await this.library.list() : [];
    const all = [...this.descriptors, ...learned.map(compilePatternArranger)];
    return all.filter((item) =>
      (!filters.style_id || matchesArrangerFilter(item.supported_styles, filters.style_id)) &&
      (!filters.form_id || matchesArrangerFilter(item.supported_forms, filters.form_id)) &&
      (!filters.tag || item.tags.includes(filters.tag)),
    );
  }

  async get(arrangerId: string): Promise<ArrangerDescriptor> {
    // The wildcard generic arranger is explicitly selected by ID.
    if (arrangerId === GENERIC_SEAM_ARRANGER_ID) return compileGenericSeamArranger();
    const descriptor = this.descriptors.find((item) => item.arranger_id === arrangerId);
    if (descriptor) return descriptor;
    const spec = await this.library?.get(arrangerId);
    if (spec) return compilePatternArranger(spec);
    throw new IntegrationError('invalid_input', 'arranger_not_found');
  }

  async save(spec: ArrangerPatternSpec, overwrite = false) {
    if (!this.library) throw new IntegrationError('precondition', 'arranger_library_unavailable');
    return this.library.save(spec, overwrite);
  }

  async delete(arrangerId: string) {
    if (!this.library) throw new IntegrationError('precondition', 'arranger_library_unavailable');
    return this.library.delete(arrangerId);
  }
}

const PITCH_CLASSES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const pitchClass = (pitch: number) => pitch % 12;
const chordTones = (chord: Chord) => chord.intervals.map((interval) => pitchClass(chord.rootPc + interval));

/** Sustain is channel-local and can carry a released note into a later chord. */
export function sustainedMelody(notes: readonly Note[], cc: readonly ControlChange[], endBeat: number): Note[] {
  const pedals = new Map<number, ControlChange[]>();
  for (const event of cc.filter(({ controller }) => controller === 64).sort((a, b) => a.beat - b.beat)) {
    const channel = event.channel ?? 0;
    if (!pedals.has(channel)) pedals.set(channel, []);
    pedals.get(channel)!.push(event);
  }
  return notes.map((note) => {
    const release = note.start + note.length;
    const events = pedals.get(note.channel ?? 0) ?? [];
    let pedalAtRelease = -1;
    for (let index = 0; index < events.length; index += 1) if (events[index]!.beat <= release) pedalAtRelease = index;
    if (pedalAtRelease < 0 || events[pedalAtRelease]!.value < 64) return note;
    const pedalUp = events.slice(pedalAtRelease + 1).find(({ value }) => value < 64)?.beat ?? endBeat;
    return { ...note, length: Math.max(note.length, pedalUp - note.start) };
  });
}

export function rearrangeSectionHarmony(
  section: StyleSectionBlueprint, grid: GrooveGrid, mode: StyleRecipe['harmony_layer']['reharmonize_mode'],
  style: StyleProfile, melody: readonly Note[], targetProgression: readonly string[],
  tonality: { key: string; mode: StyleProfile['mode_hint'] } = { key: style.key_hint, mode: style.mode_hint },
): string[] {
  if (!mode || mode === 'keep') return [...section.harmony_progression];
  const isStyle = (...ids: string[]) => ids.includes(style.style_id) || style.tags.some((tag) => ids.includes(tag));
  const mandopop = isStyle('mandopop_ballad', 'mandopop');
  const pentatonic = !mandopop && isStyle('guofeng', 'pentatonic');
  const rock = isStyle('band_rock', 'rock');
  const electronic = isStyle('electronic');
  const jazz = !pentatonic && !rock && !electronic && isStyle('jazz', 'swing', 'jazz_swing', 'lofi_jazz');
  const checkMode = pentatonic || rock || electronic;
  const tonic = checkMode ? parseChordSymbol(tonality.key + ':I').rootPc : 0;
  const scaleIntervals = pentatonic ? (tonality.mode === 'minor' ? [0, 3, 5, 7, 10] : [0, 2, 4, 7, 9])
    : tonality.mode === 'minor' ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  const scale = scaleIntervals.map((interval) => pitchClass(tonic + interval));
  const cinematic = style.tags.some((tag) => tag === 'cinematic' || tag === 'orchestral');
  const beats = grid.beats_per_bar;
  let previous: number[] = [];
  let previousRoot: number | undefined;

  return Array.from({ length: section.end_bar - section.start_bar }, (_, index) => {
    const entry = section.harmony_progression[index % section.harmony_progression.length]!;
    const symbols = entry.split('|');
    const span = beats / symbols.length;
    return symbols.map((symbol, part) => {
      const original = parseChordSymbol(symbol);
      const start = (section.start_bar + index) * beats + part * span;
      const end = start + span;
      const strongBeats = [start, ...grid.primary_accents.map((step) =>
        (section.start_bar + index) * beats + step / grid.steps_per_beat).filter((beat) => start < beat && beat < end)];
      const important = melody.filter((note) => {
        const release = note.start + note.length;
        const overlap = Math.min(end, release) - Math.max(start, note.start);
        return overlap > 0 && (overlap >= Math.min(0.5, span / 2) ||
          strongBeats.some((beat) => note.start <= beat && beat < release));
      }).map(({ pitch }) => pitchClass(pitch));
      const compatible = (candidate: Chord) => {
        const tones = chordTones(candidate);
        if (!important.every((tone) => tones.includes(tone))) return false;
        if (original.bassPc !== undefined && candidate.bassPc !== original.bassPc) return false;
        if (pentatonic && pitchClass(candidate.rootPc + 6) === original.rootPc) return false;
        if (checkMode) {
          // Recoloring may keep existing chord tones while introducing only scale tones.
          const inherited = candidate.rootPc === original.rootPc ? chordTones(original) : [];
          if (tones.some((tone) => !inherited.includes(tone) && !scale.includes(tone))) return false;
          if (candidate.bassPc !== undefined && candidate.bassPc !== original.bassPc && !scale.includes(candidate.bassPc)) return false;
        }
        if (rock) return candidate.intervals.length <= 3 && candidate.intervals.includes(7);
        return true;
      };
      const root = PITCH_CLASSES[original.rootPc]!;
      const inversion = original.bassPc === undefined ? '' : '/' + PITCH_CLASSES[original.bassPc];
      const third = original.intervals[1];
      const minor = third === 3;
      const triad = original.intervals.length === 3 && original.intervals[2] === 7;
      const suffixes = mandopop ? minor ? ['m9', 'm7', 'madd9'] : ['add9', 'maj7', 'sus2']
        : pentatonic ? minor ? ['m7', 'madd9', 'sus2'] : ['sus2', 'add9', '6']
        : rock ? minor ? ['sus4', '5', 'm'] : ['sus4', '5', '']
        : electronic ? minor ? ['m7', 'madd9'] : ['add9', 'sus2', 'maj7']
        : jazz ? minor ? ['m9', 'm7'] : ['maj9', 'maj7']
        : cinematic ? minor ? ['madd9', 'm7'] : ['add9', 'sus2'] : minor ? ['m7', 'madd9'] : ['add9', 'sus4'];
      const color = triad ? suffixes.map((suffix) => root + suffix + inversion)
        .find((candidate) => compatible(parseChordSymbol(candidate))) : undefined;
      const baseline = color ?? symbol;
      const baseChord = parseChordSymbol(baseline);
      const motion = (chord: Chord) => {
        const pitches = voiceChord(chord, 58, previous);
        if (previousRoot === undefined || !previous.length) return 0;
        const bassMotion = Math.abs(chord.rootPc - previousRoot);
        return Math.min(bassMotion, 12 - bassMotion) +
          pitches.reduce((sum, pitch) => sum + Math.min(...previous.map((prior) => Math.abs(prior - pitch))), 0);
      };
      let selected = baseline;
      if (mode === 'reharmonize' && important.length) {
        const substitutes = targetProgression.flatMap((entry) => entry.split('|'));
        if (jazz && original.intervals.includes(4) && original.intervals.includes(10)) {
          substitutes.push(PITCH_CLASSES[(original.rootPc + 6) % 12]! + '7');
        }
        const options = [...new Set(substitutes)].filter((candidate) => {
          const chord = parseChordSymbol(candidate);
          const shared = chordTones(original).filter((tone) => chordTones(chord).includes(tone)).length;
          return chord.rootPc !== original.rootPc && shared >= 2 && compatible(chord) && motion(chord) <= motion(baseChord) + 4;
        });
        selected = options.sort((a, b) => motion(parseChordSymbol(a)) - motion(parseChordSymbol(b)))[0] ?? baseline;
      }
      const selectedChord = parseChordSymbol(selected);
      previous = voiceChord(selectedChord, 58, previous);
      previousRoot = selectedChord.bassPc ?? selectedChord.rootPc;
      return selected;
    }).join('|');
  });
}
