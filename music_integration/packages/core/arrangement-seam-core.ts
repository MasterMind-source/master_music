import { z } from 'zod';
import type { ControlChange, Note } from './contracts.js';
import { IntegrationError } from './contracts.js';
import type { AccompanimentTrack, ArrangerDescriptor } from './arranger-engine.js';
import { quarterBeatsPerBar } from './arranger-pattern-spec.js';
import type { StyleBlueprint, StyleSectionBlueprint } from './style-engine.js';
import { parseChordSymbol } from './music-transforms.js';

export interface SoundboxRoleBalance {
  readonly pan: number;
  readonly depth: 'front' | 'mid' | 'back';
  readonly target_relative_rms_db: number;
  readonly min_audibility_delta_db: number;
  readonly activity_kind: 'sustained' | 'transient';
}

export interface SoundboxBalancePolicy {
  readonly schema_version: 1;
  readonly policy_id: string;
  readonly roles: Readonly<Record<string, SoundboxRoleBalance>>;
}

interface TastePreferences {
  readonly schema_version: 1;
  readonly profile_id: string;
  readonly dynamic_contrast: 'low' | 'mid' | 'high';
  readonly preferred_sounds: readonly { sound_id: string; preset_id?: string }[];
  readonly reference_ids: readonly string[];
}

export type TasteProfile = TastePreferences & (
  | { readonly subtraction_bias: number; readonly subtractive_space?: number }
  | { readonly subtraction_bias?: number; readonly subtractive_space: number }
);

export const V43_GROOVE_FEELS = [
  'electronic_four_on_floor', 'rock_driving', 'guofeng_pentatonic', 'orchestral_cinematic', 'mandopop_ballad',
] as const;
export type MultiStyleGrooveFeel = typeof V43_GROOVE_FEELS[number];

export interface GrooveGrid {
  readonly beats_per_bar: number;
  readonly steps_per_beat: number;
  readonly accent_steps: readonly number[];
  readonly swing_ratio: number;
  readonly feel?: 'jazz_swing' | 'modern_groove' | MultiStyleGrooveFeel;
  readonly prioritize_extensions?: boolean;
  readonly steps_per_bar: number;
  readonly primary_accents: readonly number[];
  readonly secondary_accents: readonly number[];
  readonly harmonic_change_beats: readonly number[];
  /** Zero-based breath positions in a four-bar phrase. */
  readonly phrase_breath_bars: readonly number[];
}

export function swingGridBeat(beat: number, grid: GrooveGrid): number {
  // The offbeat is selected on the straight quarter-note grid exactly once.
  return Math.abs(beat % 1 - 0.5) < 1e-8 ? beat + grid.swing_ratio : beat;
}

export interface VoicingPlan {
  readonly bar: number;
  readonly start_beat: number;
  readonly end_beat: number;
  readonly symbol: string;
  readonly pitches: readonly number[];
  readonly bass_pitch: number;
  readonly intensity: number;
}

type BeatRange = { start: number; end: number };

export interface GrooveAndHarmonyProvider {
  readonly provider_id: string;
  readonly supported_meters?: readonly StyleBlueprint['meter'][];
  buildGrooveGrid(meter: StyleBlueprint['meter'], styleId: string, energy: number, harmonicChangeBeats?: readonly number[]): GrooveGrid;
  voiceSectionHarmony(section: StyleSectionBlueprint, groove: GrooveGrid, lilFloor?: number): readonly VoicingPlan[];
  plan?(
    blueprint: StyleBlueprint,
    range: { start: number; end: number },
    arranger?: Pick<ArrangerDescriptor, 'arranger_id' | 'supported_meters'>,
  ): {
    grid: GrooveGrid;
    chords: readonly { start_beat: number; end_beat: number; symbol: string }[];
  };
}

export interface SectionContext {
  readonly section_id: string;
  readonly section_role: string;
  readonly occurrence_index?: number;
  readonly active_roles: readonly string[];
  readonly bass_present: boolean;
  readonly harmony_dense: boolean;
  readonly lead_gaps: readonly { start: number; end: number; lastPitch?: number }[];
  readonly bpm: number;
  readonly pentatonic_pitch_classes?: readonly number[];
}

export type RealizerInput = {
  track: AccompanimentTrack;
  groove: GrooveGrid;
  pitch_corridor?: readonly [number, number];
  leadNotes?: readonly Note[];
  section_context?: SectionContext;
} & (
  | { voicings: readonly VoicingPlan[]; range: BeatRange }
  | { texture: readonly Pick<VoicingPlan, 'start_beat' | 'end_beat' | 'pitches' | 'intensity'>[]; range?: BeatRange }
);

export interface InstrumentIdiomRealizer {
  readonly realizer_id: string;
  readonly supported_roles: readonly string[];
  readonly supported_meters?: readonly StyleBlueprint['meter'][];
  readonly cc_controllers?: readonly number[];
  realize(input: RealizerInput): { notes: Note[]; cc: ControlChange[] };
}

const policyId = z.string().regex(/^[a-z][a-z0-9_-]*$/);
export const soundboxRoleBalanceSchema = z.object({
  pan: z.number().finite().min(-1).max(1),
  depth: z.enum(['front', 'mid', 'back']),
  target_relative_rms_db: z.number().finite(),
  min_audibility_delta_db: z.number().finite().nonnegative(),
  activity_kind: z.enum(['sustained', 'transient']),
}).strict();

export const soundboxBalancePolicySchema = z.object({
  schema_version: z.literal(1),
  policy_id: policyId,
  roles: z.record(policyId, soundboxRoleBalanceSchema),
}).strict();

const bias = z.number().finite().min(0).max(1);
const tasteFields = z.object({
  schema_version: z.literal(1),
  profile_id: policyId,
  dynamic_contrast: z.enum(['low', 'mid', 'high']),
  preferred_sounds: z.array(z.object({ sound_id: z.string().min(1), preset_id: z.string().min(1).optional() }).strict()),
  reference_ids: z.array(z.string().min(1)),
}).strict();
export const tasteProfileSchema = z.union([
  tasteFields.extend({ subtraction_bias: bias, subtractive_space: bias.optional() }),
  tasteFields.extend({ subtraction_bias: bias.optional(), subtractive_space: bias }),
]);

function validateTaste(value: unknown): TastePreferences & { readonly subtraction_bias: number } {
  const result = tasteProfileSchema.safeParse(value);
  if (!result.success || (result.data.subtraction_bias !== undefined && result.data.subtractive_space !== undefined &&
      result.data.subtraction_bias !== result.data.subtractive_space)) {
    throw new IntegrationError('invalid_input', 'invalid_taste_profile');
  }
  const { subtraction_bias, subtractive_space, ...profile } = result.data;
  return Object.freeze({
    ...profile,
    subtraction_bias: (subtraction_bias ?? subtractive_space)!,
    preferred_sounds: Object.freeze(profile.preferred_sounds.map((sound) => Object.freeze(sound))),
    reference_ids: Object.freeze(profile.reference_ids),
  });
}

const tasteDefaults = { schema_version: 1, preferred_sounds: [], reference_ids: [] };
export const TASTE_PROFILES = Object.freeze({
  balanced_default: validateTaste({ ...tasteDefaults, profile_id: 'balanced_default', dynamic_contrast: 'mid', subtraction_bias: 0.25 }),
  intimate_acoustic: validateTaste({
    ...tasteDefaults, profile_id: 'intimate_acoustic', dynamic_contrast: 'low', subtraction_bias: 0.65,
    preferred_sounds: [{ sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.nylon_guitar' }],
  }),
  cinematic_dramatic: validateTaste({
    ...tasteDefaults, profile_id: 'cinematic_dramatic', dynamic_contrast: 'high', subtraction_bias: 0.05,
    preferred_sounds: [{ sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.slow_strings' }],
  }),
});

export function resolveTasteProfile(idOrObj?: string | TasteProfile) {
  if (idOrObj === undefined) return TASTE_PROFILES.balanced_default;
  if (typeof idOrObj !== 'string') return validateTaste(idOrObj);
  if (Object.hasOwn(TASTE_PROFILES, idOrObj)) return TASTE_PROFILES[idOrObj as keyof typeof TASTE_PROFILES];
  throw new IntegrationError('invalid_input', 'unknown_taste_profile');
}

function validatePolicy(value: unknown): SoundboxBalancePolicy {
  const parsed = soundboxBalancePolicySchema.safeParse(value);
  // Check raw keys too. Zod drops __proto__ when it constructs a parsed record.
  const rawRoles = (value as Partial<SoundboxBalancePolicy> | undefined)?.roles;
  if (!parsed.success || Object.keys(rawRoles ?? {}).some((key) => Object.hasOwn(Object.prototype, key)) ||
      parsed.data.roles.lead?.target_relative_rms_db !== 0) {
    throw new IntegrationError('invalid_input', 'invalid_soundbox_balance_policy');
  }
  for (const role of Object.values(parsed.data.roles)) Object.freeze(role);
  Object.freeze(parsed.data.roles);
  return Object.freeze(parsed.data);
}

function role(
  pan: number, depth: SoundboxRoleBalance['depth'], rms: number, activity: SoundboxRoleBalance['activity_kind'] = 'sustained',
): SoundboxRoleBalance {
  return { pan, depth, target_relative_rms_db: rms, min_audibility_delta_db: 8, activity_kind: activity };
}

const defaultBalanced = validatePolicy({
  schema_version: 1, policy_id: 'default_balanced',
  roles: {
    lead: role(0, 'front', 0),
    bass: role(0, 'mid', -3),
    harmony: role(-0.25, 'mid', -3.5),
    drums: role(0, 'back', -5, 'transient'),
    strings: role(0.25, 'back', -6),
    unknown: role(0, 'mid', -6),
  },
});

export const SOUNDBOX_BALANCE_POLICIES: Readonly<Record<string, SoundboxBalancePolicy>> = Object.freeze({
  default_balanced: defaultBalanced,
  folk_intimate: validatePolicy({
    schema_version: 1, policy_id: 'folk_intimate',
    roles: {
      ...defaultBalanced.roles,
      bass: role(0, 'mid', -5),
      harmony: role(-0.18, 'front', -4),
      drums: role(0.1, 'back', -11, 'transient'),
      strings: role(0.2, 'mid', -8),
    },
  }),
  orchestral_wide: validatePolicy({
    schema_version: 1, policy_id: 'orchestral_wide',
    roles: {
      ...defaultBalanced.roles,
      bass: role(-0.2, 'mid', -7),
      harmony: role(-0.5, 'mid', -8),
      drums: role(0.3, 'back', -9, 'transient'),
      strings: role(0.55, 'back', -7),
    },
  }),
  mandopop_ballad: validatePolicy({
    schema_version: 1, policy_id: 'mandopop_ballad',
    roles: { ...defaultBalanced.roles, harmony: role(-0.28, 'mid', -3.5),
      strings: role(0.32, 'back', -6.5), bass: role(0, 'mid', -5), drums: role(0, 'mid', -6.5, 'transient') },
  }),
  guofeng_airy: validatePolicy({
    schema_version: 1, policy_id: 'guofeng_airy',
    roles: { ...defaultBalanced.roles, drums: role(0.1, 'back', -12, 'transient'),
      bass: role(0, 'mid', -7), harmony: role(-0.3, 'front', -4), strings: role(0.35, 'back', -8) },
  }),
  electronic_punch: validatePolicy({
    schema_version: 1, policy_id: 'electronic_punch',
    roles: { ...defaultBalanced.roles, drums: role(0, 'mid', -0.5, 'transient'),
      bass: role(0, 'mid', -2), harmony: role(-0.35, 'mid', -5), strings: role(0.4, 'back', -9) },
  }),
  rock_driving: validatePolicy({
    schema_version: 1, policy_id: 'rock_driving',
    roles: { ...defaultBalanced.roles, drums: role(0, 'mid', -1, 'transient'),
      bass: role(0, 'mid', -3), harmony: role(-0.35, 'mid', -5), strings: role(0.25, 'back', -11) },
  }),
  band_glued: validatePolicy({
    schema_version: 1, policy_id: 'band_glued',
    roles: {
      lead: role(0, 'front', 0),
      bass: role(0, 'mid', -4.5),
      harmony: role(-0.22, 'mid', -4),
      drums: role(0, 'mid', -5.5, 'transient'),
      strings: role(0.24, 'back', -13.5),
      unknown: role(0, 'mid', -5),
    },
  }),
});

export function resolveSoundboxBalancePolicy(policyIdOrObj?: string | SoundboxBalancePolicy): SoundboxBalancePolicy {
  if (policyIdOrObj === undefined) return defaultBalanced;
  if (typeof policyIdOrObj !== 'string') return validatePolicy(policyIdOrObj);
  if (!Object.hasOwn(SOUNDBOX_BALANCE_POLICIES, policyIdOrObj)) {
    throw new IntegrationError('invalid_input', 'unknown_soundbox_balance_policy');
  }
  return SOUNDBOX_BALANCE_POLICIES[policyIdOrObj]!;
}

export function soundboxRoleBalance(policy: SoundboxBalancePolicy, role: string): SoundboxRoleBalance {
  if (Object.hasOwn(policy.roles, role)) return policy.roles[role]!;
  if (Object.hasOwn(defaultBalanced.roles, role)) return defaultBalanced.roles[role]!;
  return policy.roles.unknown ?? defaultBalanced.roles.unknown!;
}

const BASS_LOW = 36;
const BASS_HIGH = 55;
// All pitched accompaniment above bass starts at Bb3. This also makes seconds
// between independent harmony and strings tracks safe.
const UPPER_LOW = 58;
const UPPER_HIGH = 76;

export function nearestOctave(pitch: number, low: number, high: number, target: number): number | undefined {
  const first = Math.ceil((low - pitch) / 12);
  const last = Math.floor((high - pitch) / 12);
  if (first > last) return undefined;
  return pitch + 12 * Math.max(first, Math.min(last, Math.round((target - pitch) / 12)));
}

export function voiceChord(chord: ReturnType<typeof parseChordSymbol>, low: number, previous: readonly number[]): number[] {
  const tones = [...new Set(chord.intervals.map((interval) => (chord.rootPc + interval) % 12))].slice(0, 4);
  const high = Math.min(127, Math.max(UPPER_HIGH, low + 36));
  let best: number[] = [];
  let bestCost = Infinity;
  for (let inversion = 0; inversion < tones.length; inversion += 1) {
    const ordered = [...tones.slice(inversion), ...tones.slice(0, inversion)];
    const visit = (index: number, pitches: number[]) => {
      if (index === ordered.length) {
        const cost = pitches.reduce((sum, pitch, voice) => sum + Math.abs(pitch - (previous[voice] ?? (low + voice * 5))), 0);
        if (pitches.length > best.length || (pitches.length === best.length && cost < bestCost)) {
          best = [...pitches];
          bestCost = cost;
        }
        return;
      }
      const tone = ordered[index]!;
      const min = pitches.length ? pitches.at(-1)! + (pitches.at(-1)! < 72 ? 4 : 3) : low;
      const firstPitch = tone + Math.ceil((min - tone) / 12) * 12;
      for (let pitch = firstPitch; pitch <= high; pitch += 12) {
        visit(index + 1, [...pitches, pitch]);
      }
    };
    visit(0, []);
  }
  return best;
}

export class GenericGrooveAndHarmonyProvider implements GrooveAndHarmonyProvider {
  readonly provider_id: string = 'generic_default';

  buildGrooveGrid(meter: StyleBlueprint['meter'], _styleId: string, _energy: number, harmonicChangeBeats: readonly number[] = [0]): GrooveGrid {
    const beats = quarterBeatsPerBar(meter);
    const stepsPerBeat = Number.isInteger(16 / meter.denominator) ? 4 : meter.denominator;
    const stepsPerPulse = stepsPerBeat * 4 / meter.denominator;
    const compound = meter.denominator === 8 && meter.numerator >= 6 && meter.numerator % 3 === 0;
    const group = compound ? 3 : meter.numerator === 4 && meter.denominator === 4 ? 2 : meter.numerator;
    const primary: number[] = [];
    const secondary: number[] = [];
    for (let pulse = 0; pulse < meter.numerator; pulse += 1) {
      (pulse % group === 0 ? primary : secondary).push(pulse * stepsPerPulse);
    }
    return {
      beats_per_bar: beats, steps_per_beat: stepsPerBeat, steps_per_bar: meter.numerator * stepsPerPulse,
      accent_steps: [...primary, ...secondary].sort((a, b) => a - b),
      primary_accents: primary, secondary_accents: secondary,
      harmonic_change_beats: [...new Set([0, ...harmonicChangeBeats])].sort((a, b) => a - b), phrase_breath_bars: [],
      // Style identity does not imply swing. Providers resolve the groove feel explicitly.
      swing_ratio: 0,
    };
  }

  protected voiceHarmonyChord(
    chord: ReturnType<typeof parseChordSymbol>, low: number, previous: readonly number[],
    _previousChord: ReturnType<typeof parseChordSymbol> | undefined,
  ): number[] {
    return voiceChord(chord, low, previous);
  }

  voiceSectionHarmony(section: StyleSectionBlueprint, groove: GrooveGrid, lilFloor = UPPER_LOW): VoicingPlan[] {
    if (!Number.isFinite(lilFloor) || lilFloor > 127) throw new IntegrationError('invalid_input', 'invalid_lil_floor');
    const progression = section.harmony_progression;
    if (!progression.length) throw new IntegrationError('precondition', 'arranger_section_harmony_missing');
    const low = Math.max(UPPER_LOW, Math.ceil(lilFloor));
    let pitches: number[] = [];
    let previousChord: ReturnType<typeof parseChordSymbol> | undefined;
    let bassPitch = 43;
    return Array.from({ length: section.end_bar - section.start_bar }, (_, index) => {
      const bar = section.start_bar + index;
      const entryIndex = index % progression.length;
      const local = progression[entryIndex]!.split('|').map((part) => part.trim()).map((symbol) => ({ symbol, chord: parseChordSymbol(symbol) }));
      const span = groove.beats_per_bar / local.length;
      return local.map(({ symbol, chord }, part) => {
        const voicedChord = groove.prioritize_extensions && chord.intervals.length > 4 && chord.intervals.includes(7)
          ? { ...chord, intervals: chord.intervals.filter((interval) => interval !== 7) } : chord;
        pitches = this.voiceHarmonyChord(voicedChord, low, pitches, previousChord);
        previousChord = chord;
        bassPitch = nearestOctave(chord.bassPc ?? chord.rootPc, BASS_LOW, BASS_HIGH, bassPitch)!;
        return {
          bar, start_beat: bar * groove.beats_per_bar + part * span,
          end_beat: bar * groove.beats_per_bar + (part + 1) * span,
          symbol, pitches, bass_pitch: bassPitch, intensity: section.energy_target,
        };
      });
    }).flat();
  }

  plan(blueprint: StyleBlueprint, range: BeatRange) {
    const grid = this.buildGrooveGrid(blueprint.meter, blueprint.style_id, 0.5);
    const chords = blueprint.sections.filter((section) =>
      section.start_bar * grid.beats_per_bar < range.end && section.end_bar * grid.beats_per_bar > range.start)
      .flatMap((section) => this.voiceSectionHarmony(section, grid))
      .filter((voicing) => voicing.start_beat < range.end && voicing.end_beat > range.start)
      .map(({ start_beat, end_beat, symbol }) => ({
        start_beat: Math.max(start_beat, range.start), end_beat: Math.min(end_beat, range.end), symbol,
      }));
    return { grid, chords };
  }
}

export class GenericInstrumentIdiomRealizer implements InstrumentIdiomRealizer {
  readonly realizer_id = 'generic_default';
  readonly supported_roles = Object.freeze(['harmony', 'bass', 'strings', 'drums']);

  realize(input: RealizerInput): { notes: Note[]; cc: ControlChange[] } {
    const { track: { role, channel }, groove, pitch_corridor: corridor, leadNotes } = input;
    const notes: Note[] = [];
    if (!this.supported_roles.includes(role)) return { notes, cc: [] };
    const voicings = 'voicings' in input ? input.voicings : input.texture.map((item) => ({
      ...item, bar: Math.floor(item.start_beat / groove.beats_per_bar), bass_pitch: item.pitches[0],
    }));
    const phraseStart = voicings[0]?.bar ?? 0;
    const range = input.range;
    const drums = role === 'drums';
    const bass = role === 'bass';
    const strings = role === 'strings';
    const low = Math.max(corridor?.[0] ?? 0, drums ? 0 : bass ? BASS_LOW : UPPER_LOW);
    const high = Math.min(corridor?.[1] ?? 127, bass ? BASS_HIGH : 127);
    const expression = new Map<number, ControlChange>();
    const add = (pitch: number, start: number, end: number, velocity: number) => {
      const clippedStart = Math.max(start, range?.start ?? start);
      const clippedEnd = Math.min(end, range?.end ?? end);
      if (clippedStart >= clippedEnd) return;
      notes.push({ pitch, start: clippedStart, length: clippedEnd - clippedStart, velocity, channel });
    };

    let heldUntil = -Infinity;
    let lastResponseEnd = -Infinity;
    for (const [index, plan] of voicings.entries()) {
      const { start_beat: start, end_beat: end } = plan;
      // Preserve explicit style-grid instructions. Generic phrasing follows the
      // lead release or section end, with no implicit four-bar recurrence.
      const releaseGap = input.section_context?.lead_gaps.find(g =>
        g.start > start && g.start < end && g.end >= end && g.lastPitch !== undefined);
      const breath = groove.phrase_breath_bars.length
        ? groove.phrase_breath_bars.includes((plan.bar - phraseStart) % 4)
        : !!releaseGap || (index === voicings.length-1 && !leadNotes?.some(n => n.start < end && n.start+n.length > end));
      const velocity = Math.round((drums ? 47 : bass ? 60 : strings ? 64 : 55) + 18 * plan.intensity);
      const primary = groove.primary_accents;
      if (drums) {
        for (const step of [...primary, ...groove.secondary_accents]) {
          const accent = primary.includes(step);
          const pitch = accent ? 36 : step === groove.secondary_accents[0] ? 38 : 42;
          if (pitch < low || pitch > high) continue;
          const beat = start + step / groove.steps_per_beat;
          add(pitch, beat, Math.min(end, beat + 0.125), accent ? velocity : velocity - 10);
        }
        continue;
      }
      const source = bass ? (plan.bass_pitch === undefined ? [] : [plan.bass_pitch]) : plan.pitches;
      const pitches = [...new Set(source.flatMap((pitch) => nearestOctave(pitch, low, high, pitch) ?? []))];
      if (strings && leadNotes?.length && pitches.length) {
        if (start < heldUntil) continue;
        const next = voicings[index + 1];
        const legato = !releaseGap && next?.start_beat === end && next.pitches.includes(pitches.at(-1)!) &&
          leadNotes.some(note => note.start < end && note.start + note.length > end) &&
          next.end_beat <= (range?.end ?? next.end_beat);
        heldUntil = legato ? next.end_beat : end;
        const release = releaseGap ? releaseGap.start : start + (heldUntil - start) * (breath ? .83 : .96);
        add(pitches.at(-1)!, start, release, velocity);
        continue;
      }
      const melody = strings ? undefined : leadNotes?.filter(n => n.velocity > 0 && n.start < end && n.start + n.length > start).sort((a,b)=>a.start-b.start);
      if (melody && melody.length && pitches.length) {
        // Keep the harmonic anchor. Let only one of bass and comping answer a release.
        const span = end - start;
        const next = voicings[index + 1];
        const cadence = !next || melody.some(n => n.start + n.length >= end - span / 8) &&
          !leadNotes?.some(n => n.start >= end && n.start < end + span / 4);
        const lastLead = melody.at(-1)!;
        const responsePitch = pitches.at(-1)!;
        const answerBass = lastLead.length < span / 4 && lastLead.pitch - responsePitch < 18;
        const gap = input.section_context?.lead_gaps.find(g =>
          g.start > start && g.start < end && Math.min(end, g.end) - g.start >= 1.5);
        const pulse = 1 / groove.steps_per_beat;
        const answer = gap && !cadence && gap.start >= lastResponseEnd ?
          start + Math.ceil((gap.start - start + pulse / 4) / pulse) * pulse : undefined;
        const attacks = [...new Set(melody.filter(n => n.start >= start).map(n => n.start))];
        const busy = attacks.some(attack => attack <= start + pulse / 2);
        // Choose a subdivision suited to the actual lead accents and available space.
        const space = Array.from({ length: Math.min(32, Math.ceil(span / pulse)) }, (_, step) => (step + 1) * pulse)
          .find(offset => start + offset + pulse < (answer ?? end) &&
            attacks.every(attack => Math.abs(attack - start - offset) >= pulse * .45));
        const onset = bass || !busy ? start : start + (space ?? Math.min(pulse / 2, span / 4));
        // Keep a chord member when the entire voicing crowds the current melody.
        const clear = (p: number) => melody.every(n => Math.abs(n.pitch - p) > 2);
        const bed = bass ? pitches : pitches.filter(clear).slice(0, 2);
        if (!bed.length) {
          const alternate = pitches.flatMap(p => [p-12,p+12]).find(p => p >= low && p <= high && clear(p));
          if (alternate !== undefined) bed.push(alternate);
        }
        const articulate = (tones: number[], at: number, until: number, strength: number) => {
          if (!tones.length || at >= (range?.end ?? end) || until <= (range?.start ?? start)) return;
          for (const pitch of tones) add(pitch, at, until, strength);
          const beat = Math.max(at, range?.start ?? at);
          expression.set(beat, { controller: 11, beat, value: Math.round((bass ? 94 : 81) + 14 * plan.intensity), channel });
        };
        const nextAttack = attacks.find(attack => attack >= onset + span / 5);
        const motion = nextAttack && attacks.length >= 3 ? nextAttack - pulse / 6 : end;
        const release = Math.min(answer === undefined ? end : answer - pulse / 4,
          bass ? end : motion, onset + (end - onset) * (cadence ? .72 : bass ? .91 : .68));
        const heldLead = melody.find(n => n.start <= onset && n.start+n.length >= onset+span/2);
        if (!bass && heldLead && bed.length > 1 && release-onset > 2*pulse) {
          // Sustain one support tone while the other voice enters under the held line.
          const entry = onset + Math.min((release-onset)/2, heldLead.length/3);
          articulate(bed.slice(0,1),onset,release,velocity);
          articulate(bed.slice(1),entry,release,velocity);
        } else articulate(bed, onset, release, velocity - (busy ? bass ? 4 : 10 : 0));
        if (gap && answer !== undefined && bass === answerBass) {
          const stop = Math.min(end, gap.end) - 0.18;
          if (bass) {
            const tones = plan.pitches.flatMap(p => nearestOctave(p, low, high, pitches[0]!) ?? []);
            const pickup = tones.find(p => Math.abs(p - pitches[0]!) === 5 || Math.abs(p - pitches[0]!) === 7);
            articulate([pickup ?? pitches[0]!], answer, stop, velocity - 8);
          } else {
            const top = pitches.at(-1)!;
            const inner = pitches.at(-2) ?? top;
            const rising = melody.length > 1 && lastLead.pitch < melody[0]!.pitch;
            const split = top !== inner && stop - answer >= 2 * pulse;
            articulate([rising ? inner : top], answer, split ? answer + pulse * .85 : stop, velocity - 3);
            if (split) articulate([rising ? top : inner], answer + pulse, stop, velocity - 7);
          }
          lastResponseEnd = stop;
        }
        continue;
      }
      const stepOffsets = strings ? [0] : primary;
      for (const [index, step] of stepOffsets.entries()) {
        const onset = start + step / groove.steps_per_beat;
        const next = Math.min(end, start + (stepOffsets[index + 1] ?? groove.steps_per_bar) / groove.steps_per_beat);
        const release = onset + (next - onset) * (breath && index === stepOffsets.length - 1 ? 0.65 : strings ? 0.94 : 0.82);
        const activePitches = strings ? pitches.slice(-1) : pitches;
        for (const pitch of activePitches) add(pitch, onset, release, velocity - (index ? 5 : 0));
        if (!activePitches.length || onset >= (range?.end ?? end) || release <= (range?.start ?? start)) continue;
        const beat = Math.max(onset, range?.start ?? onset);
        const value = Math.round((strings ? 93 : 96) + 14 * plan.intensity);
        expression.set(beat, { controller: 11, beat, value, channel });
      }
    }
    return {
      notes: notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch),
      cc: [...expression.values()].sort((a, b) => a.beat - b.beat),
    };
  }
}

export class GrooveProviderRegistry {
  private readonly providers = new Map<string, GrooveAndHarmonyProvider>([['generic_default', new GenericGrooveAndHarmonyProvider()]]);

  register(provider: GrooveAndHarmonyProvider): void {
    if (!policyId.safeParse(provider.provider_id).success) throw new IntegrationError('invalid_input', 'invalid_groove_provider_id');
    if (this.providers.has(provider.provider_id)) throw new IntegrationError('conflict', 'groove_provider_exists');
    this.providers.set(provider.provider_id, provider);
  }

  get(id = 'generic_default'): GrooveAndHarmonyProvider {
    const provider = this.providers.get(id);
    if (!provider) throw new IntegrationError('invalid_input', 'unknown_groove_provider');
    return provider;
  }

  list(): readonly GrooveAndHarmonyProvider[] { return [...this.providers.values()]; }
}

export class InstrumentRealizerRegistry {
  private readonly realizers = new Map<string, InstrumentIdiomRealizer>([['generic_default', new GenericInstrumentIdiomRealizer()]]);

  register(realizer: InstrumentIdiomRealizer): void {
    if (!policyId.safeParse(realizer.realizer_id).success) throw new IntegrationError('invalid_input', 'invalid_instrument_realizer_id');
    if (this.realizers.has(realizer.realizer_id)) throw new IntegrationError('conflict', 'instrument_realizer_exists');
    this.realizers.set(realizer.realizer_id, realizer);
  }

  get(id = 'generic_default'): InstrumentIdiomRealizer {
    const realizer = this.realizers.get(id);
    if (!realizer) throw new IntegrationError('invalid_input', 'unknown_instrument_realizer');
    return realizer;
  }

  list(): readonly InstrumentIdiomRealizer[] { return [...this.realizers.values()]; }
}

export const grooveProviders = new GrooveProviderRegistry();
export const instrumentRealizers = new InstrumentRealizerRegistry();
