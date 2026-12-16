import { assertReferenceAssetWritable, audioReferenceAssets } from './reference-bundle.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { IntegrationError, Note } from './contracts.js';
import {
  BUILTIN_FORMS,
  CcExpressionCurve,
  FormProfile,
  FormSectionSpec,
  MelodyDirective,
  SectionRelation,
  SectionRole,
  TransitionKind,
  allocateSectionBars,
  resolveHarmonySlot,
  validateMelodyDirective,
} from './form-engine.js';
import { ParsedMidi, ParsedMidiTrack, parseMidiBuffer } from './midi-io.js';
import { validateTimeline } from './time.js';
import { parseChordSymbol } from './music-transforms.js';

export interface RoleProfile {
  pitch_range: [number, number];
  preset_id: string;
  sound_id: string;
  midi_channel: number;
  volume_db: number;
  pan: number;
  effect: string;
}

export const STYLE_SOURCES = ['builtin', 'learned_midi', 'learned_audio', 'blended', 'user_saved'] as const;

export interface StyleProfile {
  style_id: string;
  name: string;
  source: typeof STYLE_SOURCES[number];
  builtin: boolean;
  tags: string[];
  bpm_range: [number, number];
  default_bpm: number;
  meter: { numerator: number; denominator: number };
  key_hint: string;
  mode_hint: 'major' | 'minor';
  swing_ratio: number;
  drum_pattern: {
    kick_steps: number[];
    snare_steps: number[];
    hihat_steps: number[];
    density: number;
  };
  bass_pattern: {
    syncopation: number;
    kick_lock_ratio: number;
    pitch_range: [number, number];
  };
  role_profiles: Record<string, RoleProfile>;
  velocity_profile: {
    mean: number;
    std: number;
    min: number;
    max: number;
  };
  cc_profile: {
    uses_sustain: boolean;
    uses_expression: boolean;
    cc_per_bar: number;
  };
  harmony_progressions: Record<string, string[]>;
  evidence_layer: 'fact' | 'curated' | 'heuristic';
}

const text = z.string().trim().min(1);
const number = z.number().finite();
const ratio = number.min(0).max(1);
const boundedInteger = (min: number, max: number) => number.int().min(min).max(max);
const orderedPair = (value: z.ZodNumber) => z.tuple([value, value]).refine(([lo, hi]) => lo <= hi);
const pitchRange = orderedPair(boundedInteger(0, 127));
const bpm = number.min(1).max(1000);
const drumSteps = z.array(boundedInteger(0, 511));

const styleProfileSchema = z.object({
  style_id: text,
  name: text,
  source: z.enum(STYLE_SOURCES),
  builtin: z.boolean(),
  tags: z.array(z.string()),
  bpm_range: orderedPair(bpm),
  default_bpm: bpm,
  meter: z.object({ numerator: boundedInteger(1, 32), denominator: boundedInteger(1, 32) }),
  key_hint: text.regex(/^[A-G][#b]?$/),
  mode_hint: z.enum(['major', 'minor']),
  swing_ratio: ratio,
  drum_pattern: z.object({ kick_steps: drumSteps, snare_steps: drumSteps, hihat_steps: drumSteps, density: ratio }),
  bass_pattern: z.object({ syncopation: ratio, kick_lock_ratio: ratio, pitch_range: pitchRange }),
  role_profiles: z.record(text, z.object({
    pitch_range: pitchRange,
    preset_id: text,
    sound_id: text,
    midi_channel: boundedInteger(0, 15),
    volume_db: number,
    pan: number.min(-1).max(1),
    effect: z.string(),
  })).refine((roles) => Object.keys(roles).length > 0),
  velocity_profile: z.object({
    mean: number.min(1).max(127), std: number.min(0).max(127),
    min: boundedInteger(1, 127), max: boundedInteger(1, 127),
  }).refine(({ min, mean, max }) => min <= mean && mean <= max),
  cc_profile: z.object({ uses_sustain: z.boolean(), uses_expression: z.boolean(), cc_per_bar: number.nonnegative() }),
  harmony_progressions: z.record(text, z.array(text).min(1)),
  evidence_layer: z.enum(['fact', 'curated', 'heuristic']),
}).superRefine((profile, ctx) => {
  if (profile.default_bpm < profile.bpm_range[0] || profile.default_bpm > profile.bpm_range[1]) {
    ctx.addIssue({ code: 'custom', path: ['default_bpm'] });
  }
  if (profile.source !== 'learned_audio' && Object.keys(profile.harmony_progressions).length === 0) {
    ctx.addIssue({ code: 'custom', path: ['harmony_progressions'] });
  }
  for (const [slot, progression] of Object.entries(profile.harmony_progressions)) {
    for (const [index, symbol] of progression.entries()) {
      try {
        parseChordSymbol(symbol.includes(':') ? symbol : `${profile.key_hint}:${symbol}`);
      } catch {
        ctx.addIssue({ code: 'custom', path: ['harmony_progressions', slot, index] });
      }
    }
  }
});

export function validateStyleProfile(input: unknown): StyleProfile {
  const result = styleProfileSchema.safeParse(input);
  if (!result.success) {
    throw new IntegrationError('invalid_input', 'invalid_style_profile', false, undefined,
      result.error.issues.map(({ path, code }) => ({ path, code })));
  }
  return result.data;
}

export interface StyleSectionBlueprint {
  id?: string;
  name: string;
  role?: SectionRole;
  start_bar: number;
  end_bar: number;
  energy: number;
  energy_target: number;
  active_roles: string[];
  harmony_progression: string[];
  density_target: number;
  dynamic_velocity_range: [number, number];
  cc_expression_hint: string;
  cc_expression_curve?: CcExpressionCurve;
  relation_to?: SectionRelation;
  transition_out?: TransitionKind;
  melody_directive?: MelodyDirective;
}

export interface StyleBlueprint {
  style_id: string;
  style_name: string;
  form_id: string;
  form_name: string;
  anchor_section_id: string;
  total_bars: number;
  key: string;
  mode: 'major' | 'minor';
  bpm: number;
  meter: { numerator: number; denominator: number };
  swing_ratio: number;
  sections: StyleSectionBlueprint[];
  role_profiles: Record<string, RoleProfile>;
  drum_pattern: StyleProfile['drum_pattern'];
  bass_pattern: StyleProfile['bass_pattern'];
  kick_bass_separation: string;
  evidence_layer: 'heuristic';
}

export const JAZZ_SWING_OFFSET = 0.1667;

const DEFAULT_ROLES: Record<string, RoleProfile> = {
  drums: { pitch_range: [35, 81], sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.drums_standard', midi_channel: 9, volume_db: -8, pan: 0, effect: 'subtle room reverb' },
  bass: { pitch_range: [28, 55], sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.electric_bass_finger', midi_channel: 0, volume_db: -7, pan: 0, effect: 'clean low-end anchor' },
  harmony: { pitch_range: [55, 74], sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.electric_piano', midi_channel: 0, volume_db: -11, pan: -0.25, effect: 'light chorus/reverb' },
  strings: { pitch_range: [55, 76], sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.string_ensemble', midi_channel: 0, volume_db: -13, pan: 0.25, effect: 'warm hall reverb' },
  lead: { pitch_range: [65, 86], sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.flute', midi_channel: 0, volume_db: -8, pan: 0.15, effect: 'medium plate reverb' },
};

export function cloneStyleRoles(overrides: Partial<Record<string, Partial<RoleProfile>>> = {}): Record<string, RoleProfile> {
  const out: Record<string, RoleProfile> = {};
  for (const [k, v] of Object.entries(DEFAULT_ROLES)) {
    const ov = overrides[k] ?? {};
    out[k] = { ...v, ...ov, pitch_range: [...(ov.pitch_range ?? v.pitch_range)] as [number, number] };
  }
  return out;
}

/** Built-in curated styles migrated from music_agent_core/packages/music-domain/src/composition.ts */
export const BUILTIN_STYLES: StyleProfile[] = [
  {
    style_id: 'guofeng', name: '国风 / Chinese Traditional', source: 'builtin', builtin: true,
    tags: ['guofeng', 'chinese', 'pentatonic', 'traditional', 'world'],
    bpm_range: [68, 98], default_bpm: 82, meter: { numerator: 4, denominator: 4 },
    key_hint: 'C', mode_hint: 'major', swing_ratio: 0,
    drum_pattern: { kick_steps: [0, 8], snare_steps: [], hihat_steps: [], density: 0.2 },
    bass_pattern: { syncopation: 0.05, kick_lock_ratio: 0.9, pitch_range: [36, 51] },
    role_profiles: cloneStyleRoles({
      harmony: { preset_id: 'sf2.b0.p107', pitch_range: [58, 91], volume_db: -8, pan: -0.25 },
      lead: { preset_id: 'gm.flute', pitch_range: [65, 88] },
      drums: { volume_db: -13 },
      bass: { pitch_range: [36, 51] },
      strings: { volume_db: -12 },
    }),
    velocity_profile: { mean: 68, std: 12, min: 38, max: 100 },
    cc_profile: { uses_sustain: false, uses_expression: true, cc_per_bar: 3 },
    harmony_progressions: {
      Intro: ['I', 'vi', 'IV', 'I'], Verse: ['I', 'vi', 'iii', 'IV', 'I', 'ii', 'V', 'I'],
      'Pre-Chorus': ['ii', 'IV', 'vi', 'V'], Chorus: ['I', 'V', 'vi', 'IV'],
      Bridge: ['iii', 'vi', 'ii', 'V'], Outro: ['IV', 'I'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'mandopop_ballad', name: 'Mandopop Ballad (华语流行抒情)', source: 'builtin', builtin: true,
    tags: ['mandopop', 'pop', 'ballad', 'chinese', 'guofeng', 'emotional', 'piano'],
    bpm_range: [62, 84], default_bpm: 68, meter: { numerator: 4, denominator: 4 },
    key_hint: 'B', mode_hint: 'minor', swing_ratio: 0,
    drum_pattern: { kick_steps: [0, 8, 10], snare_steps: [4, 12], hihat_steps: [0, 2, 4, 6, 8, 10, 12, 14], density: 0.45 },
    bass_pattern: { syncopation: 0.15, kick_lock_ratio: 0.85, pitch_range: [28, 51] },
    role_profiles: cloneStyleRoles({
      harmony: { preset_id: 'gm.piano', pitch_range: [55, 86], volume_db: 0 },
      bass: { preset_id: 'gm.electric_bass_finger', pitch_range: [28, 51], volume_db: -2 },
      strings: { preset_id: 'gm.slow_strings', volume_db: -8 },
      drums: { preset_id: 'gm.drums_room', volume_db: -4 },
      lead: { preset_id: 'gm.flute', volume_db: -12 },
    }),
    velocity_profile: { mean: 70, std: 12, min: 40, max: 104 },
    cc_profile: { uses_sustain: true, uses_expression: true, cc_per_bar: 3 },
    harmony_progressions: {
      Intro: ['i', 'bVI', 'bVII', 'i'],
      Verse: ['i', 'iv', 'bVII', 'bIII', 'bVI', 'iv', 'v', 'i'],
      'Pre-Chorus': ['iv', 'bVI', 'bVII', 'V'],
      Chorus: ['bVI', 'bVII', 'v', 'i', 'iv', 'bVII', 'bIII', 'V'],
      Bridge: ['bVI', 'bVII', 'i', 'v'],
      Outro: ['bVI', 'bVII', 'i', 'i'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'pop_ballad',
    name: 'Pop Ballad',
    source: 'builtin',
    builtin: true,
    tags: ['pop', 'ballad', 'warm', 'vocal-friendly'],
    bpm_range: [72, 96],
    default_bpm: 84,
    meter: { numerator: 4, denominator: 4 },
    key_hint: 'C',
    mode_hint: 'major',
    swing_ratio: 0,
    drum_pattern: { kick_steps: [0, 6, 10], snare_steps: [4, 12], hihat_steps: [0, 2, 4, 6, 8, 10, 12, 14], density: 0.55 },
    bass_pattern: { syncopation: 0.25, kick_lock_ratio: 0.78, pitch_range: [33, 52] },
    role_profiles: cloneStyleRoles({
      // Lite's short piano responses need more gain than the sustained flute.
      harmony: { preset_id: 'gm.piano', volume_db: 5, pan: -0.2 },
      bass: { volume_db: -1 },
      drums: { volume_db: -2 },
      strings: { volume_db: -7 },
      lead: { preset_id: 'gm.flute', volume_db: -13, pan: 0.1 },
    }),
    velocity_profile: { mean: 78, std: 14, min: 48, max: 112 },
    cc_profile: { uses_sustain: true, uses_expression: true, cc_per_bar: 4 },
    harmony_progressions: {
      Intro: ['I', 'V', 'vi', 'IV'],
      Verse: ['I', 'V', 'vi', 'iii', 'IV', 'I', 'IV', 'V'],
      'Pre-Chorus': ['ii', 'IV', 'vi', 'V'],
      Chorus: ['I', 'V', 'vi', 'IV', 'I', 'V', 'IV', 'V'],
      Bridge: ['vi', 'IV', 'I', 'V'],
      Outro: ['IV', 'I', 'V', 'I'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'cinematic',
    name: 'Cinematic Orchestral',
    source: 'builtin',
    builtin: true,
    tags: ['cinematic', 'orchestral', 'dramatic', 'wide'],
    bpm_range: [70, 110],
    default_bpm: 90,
    meter: { numerator: 4, denominator: 4 },
    key_hint: 'A',
    mode_hint: 'minor',
    swing_ratio: 0,
    drum_pattern: { kick_steps: [0, 8, 12], snare_steps: [4, 12], hihat_steps: [0, 4, 8, 12], density: 0.42 },
    bass_pattern: { syncopation: 0.15, kick_lock_ratio: 0.85, pitch_range: [28, 48] },
    role_profiles: cloneStyleRoles({
      drums: { preset_id: 'gm.drums_room', volume_db: -7 },
      bass: { preset_id: 'gm.cello', pitch_range: [36, 55], volume_db: -8 },
      harmony: { preset_id: 'gm.string_ensemble', volume_db: -9, pan: -0.2 },
      strings: { preset_id: 'gm.slow_strings', volume_db: -10, pan: 0.25 },
      lead: { preset_id: 'gm.trumpet', volume_db: -7, pan: 0.08 },
    }),
    velocity_profile: { mean: 84, std: 20, min: 42, max: 120 },
    cc_profile: { uses_sustain: true, uses_expression: true, cc_per_bar: 6 },
    harmony_progressions: {
      Intro: ['i', 'VI', 'III', 'VII'],
      Verse: ['i', 'VII', 'VI', 'v', 'i', 'III', 'VI', 'VII'],
      'Pre-Chorus': ['iv', 'VI', 'VII', 'V'],
      Chorus: ['i', 'VI', 'III', 'VII', 'iv', 'i', 'V', 'i'],
      Bridge: ['VI', 'VII', 'i', 'V'],
      Outro: ['VI', 'VII', 'i', 'i'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'lofi_jazz',
    name: 'Lo-Fi Jazz',
    source: 'builtin',
    builtin: true,
    tags: ['lofi', 'jazz', 'chill', 'swing', 'rhodes'],
    bpm_range: [74, 94],
    default_bpm: 84,
    meter: { numerator: 4, denominator: 4 },
    key_hint: 'F',
    mode_hint: 'major',
    swing_ratio: 0.16,
    drum_pattern: { kick_steps: [0, 7, 10], snare_steps: [4, 12], hihat_steps: [0, 2, 4, 6, 8, 10, 12, 14], density: 0.58 },
    bass_pattern: { syncopation: 0.38, kick_lock_ratio: 0.65, pitch_range: [33, 55] },
    role_profiles: cloneStyleRoles({
      drums: { preset_id: 'gm.drums_room', volume_db: -9 },
      bass: { preset_id: 'gm.acoustic_bass', volume_db: -7 },
      harmony: { preset_id: 'gm.electric_piano', volume_db: -10, pan: -0.22 },
      strings: { preset_id: 'gm.warm_pad', volume_db: -14, pan: 0.22 },
      lead: { preset_id: 'gm.alto_sax', volume_db: -8, pan: 0.15 },
    }),
    velocity_profile: { mean: 72, std: 12, min: 48, max: 102 },
    cc_profile: { uses_sustain: true, uses_expression: true, cc_per_bar: 4 },
    harmony_progressions: {
      Intro: ['Imaj7', 'vi7', 'ii7', 'V7'],
      Verse: ['Imaj7', 'vi7', 'ii7', 'V7', 'iii7', 'vi7', 'ii7', 'V9'],
      'Pre-Chorus': ['IVmaj7', 'iv7', 'iii7', 'VI7'],
      Chorus: ['ii9', 'V13', 'Imaj9', 'vi7', 'ii9', 'V13', 'Imaj9', 'V7alt'],
      Bridge: ['IVmaj7', 'V7/V', 'iii7', 'vi7'],
      Outro: ['ii9', 'V13', 'Imaj9', 'Imaj9'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'jazz_swing',
    name: 'Jazz Combo Swing',
    source: 'builtin',
    builtin: true,
    tags: ['jazz', 'swing', 'acoustic', 'combo'],
    bpm_range: [96, 176],
    default_bpm: 128,
    meter: { numerator: 4, denominator: 4 },
    key_hint: 'Bb',
    mode_hint: 'major',
    swing_ratio: JAZZ_SWING_OFFSET,
    drum_pattern: { kick_steps: [0, 4, 8, 12], snare_steps: [10], hihat_steps: [4, 12], density: 0.55 },
    bass_pattern: { syncopation: 0, kick_lock_ratio: 1, pitch_range: [36, 55] },
    role_profiles: cloneStyleRoles({
      bass: { preset_id: 'gm.acoustic_bass', pitch_range: [36, 55] },
      harmony: { preset_id: 'gm.piano' },
      strings: { preset_id: 'gm.warm_pad', pitch_range: [57, 74], volume_db: -11, pan: 0.22 },
      lead: { preset_id: 'gm.alto_sax' },
    }),
    velocity_profile: { mean: 76, std: 14, min: 32, max: 108 },
    cc_profile: { uses_sustain: true, uses_expression: true, cc_per_bar: 2 },
    harmony_progressions: {
      Intro: ['ii7', 'V7', 'Imaj7', 'VI7'],
      Verse: ['ii7', 'V7', 'Imaj7', 'VI7', 'ii7', 'V7', 'Imaj7', 'V7'],
      Bridge: ['III7', 'VI7', 'II7', 'V7'],
      Chorus: ['ii9', 'V13', 'Imaj9', 'VI7', 'ii7', 'V7', 'Imaj7', 'VI7'],
      Outro: ['ii7', 'V7', 'Imaj7', 'Imaj7'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'electronic',
    name: 'Electronic Synthwave',
    source: 'builtin',
    builtin: true,
    tags: ['electronic', 'synth', 'dance', 'four-on-the-floor'],
    bpm_range: [116, 132],
    default_bpm: 124,
    meter: { numerator: 4, denominator: 4 },
    key_hint: 'D',
    mode_hint: 'minor',
    swing_ratio: 0.04,
    drum_pattern: { kick_steps: [0, 4, 8, 12], snare_steps: [4, 12], hihat_steps: [2, 6, 10, 14], density: 0.72 },
    bass_pattern: { syncopation: 0.45, kick_lock_ratio: 0.72, pitch_range: [30, 52] },
    role_profiles: cloneStyleRoles({
      drums: { preset_id: 'gm.drums_electronic', volume_db: -6 },
      bass: { preset_id: 'gm.synth_bass', volume_db: -6 },
      harmony: { preset_id: 'gm.warm_pad', volume_db: -11, pan: -0.3 },
      strings: { preset_id: 'gm.warm_pad', volume_db: -12, pan: 0.3 },
      lead: { preset_id: 'gm.synth_lead', volume_db: -7, pan: 0.1 },
    }),
    velocity_profile: { mean: 92, std: 10, min: 68, max: 118 },
    cc_profile: { uses_sustain: false, uses_expression: true, cc_per_bar: 4 },
    harmony_progressions: {
      Intro: ['i', 'i', 'VI', 'VII'],
      Verse: ['i', 'VI', 'III', 'VII', 'i', 'VI', 'iv', 'V'],
      'Pre-Chorus': ['VI', 'VII', 'VI', 'V'],
      Chorus: ['i', 'VI', 'III', 'VII', 'i', 'VI', 'VII', 'i'],
      Bridge: ['iv', 'VI', 'i', 'V'],
      Outro: ['i', 'VI', 'VII', 'i'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'band_rock',
    name: 'Band Rock',
    source: 'builtin',
    builtin: true,
    tags: ['rock', 'band', 'guitar', 'energetic'],
    bpm_range: [108, 138],
    default_bpm: 120,
    meter: { numerator: 4, denominator: 4 },
    key_hint: 'E',
    mode_hint: 'major',
    swing_ratio: 0,
    drum_pattern: { kick_steps: [0, 6, 8, 14], snare_steps: [4, 12], hihat_steps: [0, 2, 4, 6, 8, 10, 12, 14], density: 0.75 },
    bass_pattern: { syncopation: 0.3, kick_lock_ratio: 0.82, pitch_range: [28, 52] },
    role_profiles: cloneStyleRoles({
      drums: { preset_id: 'gm.drums_standard', volume_db: -6 },
      bass: { preset_id: 'gm.electric_bass_pick', volume_db: -6 },
      harmony: { preset_id: 'gm.clean_electric_guitar', volume_db: -10, pan: -0.35 },
      strings: { preset_id: 'gm.drawbar_organ', volume_db: -12, pan: 0.3 },
      lead: { preset_id: 'gm.overdriven_guitar', volume_db: -7, pan: 0.2 },
    }),
    velocity_profile: { mean: 96, std: 12, min: 70, max: 122 },
    cc_profile: { uses_sustain: false, uses_expression: true, cc_per_bar: 2 },
    harmony_progressions: {
      Intro: ['I', 'IV', 'V', 'IV'],
      Verse: ['I', 'I', 'IV', 'IV', 'vi', 'V', 'IV', 'V'],
      'Pre-Chorus': ['ii', 'IV', 'V', 'V'],
      Chorus: ['I', 'V', 'vi', 'IV', 'I', 'V', 'IV', 'I'],
      Bridge: ['vi', 'IV', 'ii', 'V'],
      Outro: ['IV', 'V', 'I', 'I'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'acoustic_folk',
    name: 'Acoustic Folk',
    source: 'builtin',
    builtin: true,
    tags: ['folk', 'acoustic', 'fingerpicking'],
    bpm_range: [70, 96],
    default_bpm: 78,
    meter: { numerator: 4, denominator: 4 },
    key_hint: 'G',
    mode_hint: 'major',
    swing_ratio: 0,
    drum_pattern: { kick_steps: [0], snare_steps: [8], hihat_steps: [], density: 0.125 },
    bass_pattern: { syncopation: 0.12, kick_lock_ratio: 0.85, pitch_range: [36, 55] },
    role_profiles: cloneStyleRoles({
      drums: { preset_id: 'gm.drums_room', volume_db: -12 },
      bass: { preset_id: 'gm.acoustic_bass', pitch_range: [36, 55] },
      harmony: { preset_id: 'gm.nylon_guitar', pitch_range: [55, 76] },
      strings: { preset_id: 'gm.slow_strings', pitch_range: [55, 76] },
      lead: { preset_id: 'gm.nylon_guitar', pitch_range: [60, 84] },
    }),
    velocity_profile: { mean: 69, std: 12, min: 41, max: 108 },
    cc_profile: { uses_sustain: false, uses_expression: true, cc_per_bar: 1 },
    harmony_progressions: {
      Intro: ['I', 'IV'], Verse: ['I', 'V', 'vi', 'IV'], 'Pre-Chorus': ['ii', 'IV', 'V', 'V'],
      Chorus: ['I', 'IV', 'vi', 'V'], Bridge: ['vi', 'iii', 'IV', 'V'], Outro: ['IV', 'I'],
    },
    evidence_layer: 'curated',
  },
  {
    style_id: 'light_orchestral',
    name: 'Light Orchestral',
    source: 'builtin',
    builtin: true,
    tags: ['orchestral', 'cinematic', 'chamber'],
    bpm_range: [70, 104],
    default_bpm: 84,
    meter: { numerator: 4, denominator: 4 },
    key_hint: 'D',
    mode_hint: 'major',
    swing_ratio: 0,
    drum_pattern: { kick_steps: [0], snare_steps: [], hihat_steps: [], density: 0.15 },
    bass_pattern: { syncopation: 0.08, kick_lock_ratio: 0.6, pitch_range: [36, 55] },
    role_profiles: cloneStyleRoles({
      drums: { preset_id: 'gm.drums_room', volume_db: -13 },
      bass: { preset_id: 'gm.cello', pitch_range: [36, 55] },
      harmony: { preset_id: 'gm.piano', pitch_range: [55, 76] },
      strings: { preset_id: 'gm.slow_strings', pitch_range: [55, 79] },
      lead: { preset_id: 'gm.flute', pitch_range: [62, 86] },
    }),
    velocity_profile: { mean: 67, std: 15, min: 37, max: 110 },
    cc_profile: { uses_sustain: false, uses_expression: true, cc_per_bar: 2 },
    harmony_progressions: {
      Intro: ['I', 'IV'], Verse: ['I', 'vi', 'ii', 'V'], 'Pre-Chorus': ['ii', 'IV', 'V', 'V'],
      Chorus: ['I', 'iii', 'IV', 'I'], Bridge: ['vi', 'iv', 'ii', 'V7'], Outro: ['IV', 'I'],
    },
    evidence_layer: 'curated',
  },
];

// Krumhansl-Schmuckler pitch-class key profiles
const KS_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KS_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const PC_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

function round(v: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function estimateKeyAndMode(melodicNotes: Note[]): { key: string; mode: 'major' | 'minor'; confidence: number } {
  const hist = new Array<number>(12).fill(0);
  for (const n of melodicNotes) {
    const pc = ((Math.round(n.pitch) % 12) + 12) % 12;
    hist[pc] = (hist[pc] ?? 0) + Math.max(0.25, n.length) * (n.velocity / 100);
  }
  const total = hist.reduce((a, b) => a + b, 0);
  if (total <= 0) return { key: 'C', mode: 'major', confidence: 0 };

  const meanH = total / 12;
  const corr = (profile: number[], shift: number): number => {
    const meanP = profile.reduce((a, b) => a + b, 0) / 12;
    let num = 0;
    let dH = 0;
    let dP = 0;
    for (let i = 0; i < 12; i += 1) {
      const a = (hist[(i + shift) % 12] ?? 0) - meanH;
      const b = (profile[i] ?? 0) - meanP;
      num += a * b;
      dH += a * a;
      dP += b * b;
    }
    return dH > 0 && dP > 0 ? num / Math.sqrt(dH * dP) : 0;
  };

  let bestScore = -2;
  let bestKey = 'C';
  let bestMode: 'major' | 'minor' = 'major';
  for (let shift = 0; shift < 12; shift += 1) {
    const maj = corr(KS_MAJOR, shift);
    if (maj > bestScore) {
      bestScore = maj;
      bestKey = PC_NAMES[shift]!;
      bestMode = 'major';
    }
    const min = corr(KS_MINOR, shift);
    if (min > bestScore) {
      bestScore = min;
      bestKey = PC_NAMES[shift]!;
      bestMode = 'minor';
    }
  }
  return { key: bestKey, mode: bestMode, confidence: round(Math.max(0, bestScore), 3) };
}

function classifyTrackRole(t: ParsedMidiTrack): 'drums' | 'bass' | 'harmony' | 'lead' {
  if (t.is_drums || t.channel === 9) return 'drums';
  const name = t.name.toLowerCase();
  if (/bass/.test(name)) return 'bass';
  if (/lead|melody|vocal|flute|sax|solo/.test(name)) return 'lead';
  if (/piano|ep|rhodes|chord|pad|guitar|organ|strings|harm/.test(name)) return 'harmony';

  // Use GM program number when present in the MIDI file
  if (typeof t.program === 'number') {
    if (t.program >= 32 && t.program <= 39) return 'bass';
    if (t.program >= 0 && t.program <= 31) return 'harmony';
    if (t.program >= 48 && t.program <= 55) return 'harmony';
    if (t.program >= 56 && t.program <= 87) return 'lead';
  }

  if (!t.notes.length) return 'harmony';

  const pitches = t.notes.map((n) => n.pitch).sort((a, b) => a - b);
  const median = pitches[Math.floor(pitches.length / 2)]!;
  // Detect polyphony ratio (notes starting within 0.05 beats of each other)
  let simultaneous = 0;
  for (let i = 1; i < t.notes.length; i += 1) {
    if (Math.abs(t.notes[i]!.start - t.notes[i - 1]!.start) <= 0.05) simultaneous += 1;
  }
  const polyRatio = simultaneous / Math.max(1, t.notes.length);
  if (median <= 52 && polyRatio < 0.2) return 'bass';
  if (polyRatio >= 0.22) return 'harmony';
  return median >= 64 ? 'lead' : 'harmony';
}

function gmProgramToPreset(program: number | null): string | undefined {
  if (typeof program !== 'number') return undefined;
  if (program >= 0 && program <= 3) return 'gm.piano';
  if (program >= 4 && program <= 7) return 'gm.electric_piano';
  if (program >= 16 && program <= 23) return 'gm.drawbar_organ';
  if (program >= 24 && program <= 28) return 'gm.clean_electric_guitar';
  if (program >= 29 && program <= 31) return 'gm.overdriven_guitar';
  if (program === 32) return 'gm.acoustic_bass';
  if (program === 33) return 'gm.electric_bass_finger';
  if (program === 34) return 'gm.electric_bass_pick';
  if (program >= 38 && program <= 39) return 'gm.synth_bass';
  if (program === 42) return 'gm.cello';
  if (program >= 48 && program <= 51) return 'gm.string_ensemble';
  if (program === 56) return 'gm.trumpet';
  if (program >= 64 && program <= 67) return 'gm.alto_sax';
  if (program >= 72 && program <= 75) return 'gm.flute';
  if (program >= 80 && program <= 87) return 'gm.synth_lead';
  if (program >= 88 && program <= 95) return 'gm.warm_pad';
  return undefined;
}

const MAJOR_ROMAN_BY_INTERVAL = ['I', 'bII', 'II', 'bIII', 'III', 'IV', '#IV', 'V', 'bVI', 'VI', 'bVII', 'VII'] as const;
const MINOR_ROMAN_BY_INTERVAL = ['i', 'bii', 'ii', 'biii', 'iii', 'iv', '#iv', 'v', 'bvi', 'vi', 'bvii', 'vii'] as const;

const CHORD_TEMPLATES: Array<{ quality: 'maj' | 'min' | 'dom7' | 'maj7' | 'min7' | 'dim' | 'sus2' | 'sus4'; suffix: string; minor: boolean; intervals: number[] }> = [
  { quality: 'maj', suffix: '', minor: false, intervals: [0, 4, 7] },
  { quality: 'min', suffix: '', minor: true, intervals: [0, 3, 7] },
  { quality: 'dom7', suffix: '7', minor: false, intervals: [0, 4, 7, 10] },
  { quality: 'maj7', suffix: 'maj7', minor: false, intervals: [0, 4, 7, 11] },
  { quality: 'min7', suffix: '7', minor: true, intervals: [0, 3, 7, 10] },
  { quality: 'dim', suffix: 'dim', minor: true, intervals: [0, 3, 6] },
  { quality: 'sus2', suffix: 'sus2', minor: false, intervals: [0, 2, 7] },
  { quality: 'sus4', suffix: 'sus4', minor: false, intervals: [0, 5, 7] },
];

/**
 * Extract bar-level chord progressions from melodic/harmonic notes via pitch-class template matching.
 * Returns relative Roman numerals (e.g. ["I", "V", "vi", "IV"]) when measurable evidence exists.
 */
function extractBarChordProgression(
  notes: Note[],
  beatsPerBar: number,
  keyPc: number,
): string[] {
  if (!notes.length || beatsPerBar <= 0) return [];
  const maxBeat = Math.max(...notes.map((n) => n.start + n.length));
  const barCount = Math.min(32, Math.max(1, Math.ceil(maxBeat / beatsPerBar)));
  const chords: string[] = [];

  for (let bar = 0; bar < barCount; bar += 1) {
    const barStart = bar * beatsPerBar;
    const barEnd = (bar + 1) * beatsPerBar;
    const hist = new Array<number>(12).fill(0);
    let totalWeight = 0;

    for (const n of notes) {
      const ovStart = Math.max(barStart, n.start);
      const ovEnd = Math.min(barEnd, n.start + n.length);
      if (ovEnd <= ovStart) continue;
      const pc = ((Math.round(n.pitch) % 12) + 12) % 12;
      const weight = (ovEnd - ovStart) * (0.5 + n.velocity / 200) * (n.pitch < 52 ? 1.25 : 1.0);
      hist[pc] = (hist[pc] ?? 0) + weight;
      totalWeight += weight;
    }

    if (totalWeight <= 0) continue;
    const activePcs = hist.filter((w) => w > totalWeight * 0.08).length;
    if (activePcs < 2) continue;

    let bestScore = -Infinity;
    let bestRoot = 0;
    let bestTpl = CHORD_TEMPLATES[0]!;
    for (let root = 0; root < 12; root += 1) {
      for (const tpl of CHORD_TEMPLATES) {
        const chordSet = new Set(tpl.intervals.map((iv) => (root + iv) % 12));
        if (tpl.quality === 'sus2' || tpl.quality === 'sus4') {
          if ([...chordSet].some((tone) => hist[tone]! <= totalWeight * 0.08) ||
              [3, 4].some((third) => hist[(root + third) % 12]! > totalWeight * 0.08)) continue;
        }
        let inWeight = 0;
        let outWeight = 0;
        let hitCount = 0;
        for (let pc = 0; pc < 12; pc += 1) {
          const w = hist[pc] ?? 0;
          if (chordSet.has(pc)) {
            inWeight += w;
            if (w > totalWeight * 0.08) hitCount += 1;
          } else {
            outWeight += w;
          }
        }
        // Slight preference for root presence and parsimony (triads unless 7th clearly present)
        const rootBonus = (hist[root] ?? 0) * 0.25;
        const sizePenalty = tpl.intervals.length > 3 ? 0.04 * totalWeight : 0;
        const coverageBonus = (hitCount / tpl.intervals.length) * 0.15 * totalWeight;
        const score = inWeight - outWeight * 0.85 + rootBonus + coverageBonus - sizePenalty;
        if (score > bestScore) {
          bestScore = score;
          bestRoot = root;
          bestTpl = tpl;
        }
      }
    }

    const relInterval = (((bestRoot - keyPc) % 12) + 12) % 12;
    const numeral = bestTpl.minor
      ? MINOR_ROMAN_BY_INTERVAL[relInterval]!
      : MAJOR_ROMAN_BY_INTERVAL[relInterval]!;
    chords.push(`${numeral}${bestTpl.suffix}`);
  }
  return chords;
}

function estimateSwingRatio(notes: Note[]): number {
  const offsets: number[] = [];
  for (const n of notes) {
    const frac = ((n.start % 1) + 1) % 1;
    // Near off-beat eighth note (0.50 .. 0.72)
    if (frac >= 0.45 && frac <= 0.72) {
      const shift = (frac - 0.5) / 0.5;
      offsets.push(Math.max(0, Math.min(0.35, shift)));
    }
  }
  if (offsets.length < 3) return 0;
  offsets.sort((a, b) => a - b);
  const median = offsets[Math.floor(offsets.length / 2)]!;
  return median < 0.03 ? 0 : round(median, 3);
}

export interface LearnedStyleResult {
  evidence_layer: 'fact';
  reference_count: number;
  measured_facts: {
    bpms: number[];
    meter: { numerator: number; denominator: number };
    estimated_key: string;
    estimated_mode: 'major' | 'minor';
    key_confidence: number;
    swing_ratio: number;
    total_notes: number;
    total_cc: number;
    detected_roles: string[];
    harmony_source: 'measured' | 'heuristic';
    extracted_bar_chords: string[];
    steps_per_bar: number;
  };
  profile: StyleProfile;
}

export function extractStyleProfileFromParsedMidis(
  midis: ParsedMidi[],
  opts: { style_id?: string; name?: string; tags?: string[] } = {},
): LearnedStyleResult {
  if (!midis.length) throw new IntegrationError('invalid_input', 'no_reference_midi_provided');

  const bpms = midis.map((m) => m.bpm).filter((b) => Number.isFinite(b) && b > 0);
  const avgBpm = Math.round(bpms.reduce((a, b) => a + b, 0) / Math.max(1, bpms.length));
  const minBpm = Math.max(40, Math.round(Math.min(...bpms) - 8));
  const maxBpm = Math.min(220, Math.round(Math.max(...bpms) + 8));
  const meter = { numerator: midis[0]!.numerator || 4, denominator: midis[0]!.denominator || 4 };
  const beatsPerBar = meter.numerator * (4 / meter.denominator);
  const stepsPerBar = Math.max(4, Math.round(beatsPerBar * 4));

  const allNotes: Note[] = [];
  const melodicNotes: Note[] = [];
  const drumNotes: Note[] = [];
  const bassNotes: Note[] = [];
  const roleNotes: Record<string, Note[]> = { drums: [], bass: [], harmony: [], lead: [] };
  const roleProgram: Partial<Record<'drums' | 'bass' | 'harmony' | 'lead', number>> = {};
  let totalCc = 0;
  let usesSustain = false;
  let usesExpression = false;
  let totalBars = 0;

  for (const midi of midis) {
    const bpb = (midi.numerator || 4) * (4 / (midi.denominator || 4));
    totalBars += Math.max(1, Math.ceil((midi.total_beats || bpb) / bpb));
    for (const tr of midi.tracks) {
      const role = classifyTrackRole(tr);
      if (roleProgram[role] === undefined && typeof tr.program === 'number') {
        roleProgram[role] = tr.program;
      }
      roleNotes[role]!.push(...tr.notes);
      allNotes.push(...tr.notes);
      if (role === 'drums') drumNotes.push(...tr.notes);
      else melodicNotes.push(...tr.notes);
      if (role === 'bass') bassNotes.push(...tr.notes);
      totalCc += tr.cc.length;
      for (const c of tr.cc) {
        if (c.controller === 64) usesSustain = true;
        if (c.controller === 11 || c.controller === 1) usesExpression = true;
      }
    }
  }

  const keyEst = estimateKeyAndMode(melodicNotes);
  const keyPc = Math.max(0, PC_NAMES.indexOf(keyEst.key));
  const swing = estimateSwingRatio(drumNotes.length >= 4 ? drumNotes : allNotes);

  // Dynamic 16th-note drum pattern analysis across actual meter bar length (stepsPerBar)
  const kickCounts = new Array<number>(stepsPerBar).fill(0);
  const snareCounts = new Array<number>(stepsPerBar).fill(0);
  const hhCounts = new Array<number>(stepsPerBar).fill(0);
  const drumBars = Math.max(1, totalBars);
  for (const n of drumNotes) {
    const step = ((Math.round(n.start * 4) % stepsPerBar) + stepsPerBar) % stepsPerBar;
    if (n.pitch === 35 || n.pitch === 36) kickCounts[step] = (kickCounts[step] ?? 0) + 1;
    else if (n.pitch === 38 || n.pitch === 40 || n.pitch === 37) snareCounts[step] = (snareCounts[step] ?? 0) + 1;
    else if ([42, 44, 46, 51, 53].includes(n.pitch)) hhCounts[step] = (hhCounts[step] ?? 0) + 1;
  }
  const activeSteps = (counts: number[]) => {
    const maxC = Math.max(0, ...counts);
    if (maxC === 0) return [];
    const thresh = Math.max(1, maxC * 0.35);
    const steps: number[] = [];
    for (let i = 0; i < counts.length; i += 1) if ((counts[i] ?? 0) >= thresh) steps.push(i);
    return steps;
  };
  const kickSteps = activeSteps(kickCounts);
  const snareSteps = activeSteps(snareCounts);
  const hihatSteps = activeSteps(hhCounts);
  const drumDensity = round(Math.min(1, drumNotes.length / Math.max(1, drumBars * stepsPerBar)), 3);

  // Bass syncopation & kick-lock ratio
  let bassSync = 0;
  let bassKickLocked = 0;
  const kickSet = new Set(kickSteps);
  for (const n of bassNotes) {
    const step = ((Math.round(n.start * 4) % stepsPerBar) + stepsPerBar) % stepsPerBar;
    if (step % 4 !== 0) bassSync += 1;
    if (kickSet.has(step)) bassKickLocked += 1;
  }
  const bassPitches = bassNotes.map((n) => n.pitch);
  const bassRange: [number, number] = bassPitches.length
    ? [Math.min(...bassPitches), Math.max(...bassPitches)]
    : [32, 52];

  // Velocity profile
  const vels = allNotes.map((n) => n.velocity);
  const velMean = vels.length ? vels.reduce((a, b) => a + b, 0) / vels.length : 80;
  const velStd = vels.length
    ? Math.sqrt(vels.reduce((a, v) => a + (v - velMean) ** 2, 0) / vels.length)
    : 12;

  const roleProfiles = cloneStyleRoles();
  const detectedRoles: string[] = [];
  for (const role of ['drums', 'bass', 'harmony', 'lead'] as const) {
    const ns = roleNotes[role]!;
    if (ns.length > 0) {
      detectedRoles.push(role);
      const ps = ns.map((n) => n.pitch);
      roleProfiles[role]!.pitch_range = [Math.min(...ps), Math.max(...ps)];
      const mappedPreset = gmProgramToPreset(roleProgram[role] ?? null);
      if (mappedPreset && role !== 'drums') {
        roleProfiles[role]!.preset_id = mappedPreset;
      }
    }
  }

  // Extract bar-level chords from measured harmonic + bass notes (first reference MIDI as primary phrase template)
  const primaryHarmonyNotes = [
    ...(roleNotes.harmony ?? []),
    ...(roleNotes.bass ?? []),
  ];
  const extractedBarChords = extractBarChordProgression(
    primaryHarmonyNotes.length >= 3 ? primaryHarmonyNotes : melodicNotes,
    beatsPerBar,
    keyPc,
  );

  const fallbackProg = keyEst.mode === 'minor'
    ? BUILTIN_STYLES.find((s) => s.style_id === 'cinematic')!.harmony_progressions
    : swing >= 0.08
      ? BUILTIN_STYLES.find((s) => s.style_id === 'lofi_jazz')!.harmony_progressions
      : BUILTIN_STYLES.find((s) => s.style_id === 'pop_ballad')!.harmony_progressions;

  const harmonySource: 'measured' | 'heuristic' = extractedBarChords.length >= 2 ? 'measured' : 'heuristic';
  const learnedHarmonyProgressions: Record<string, string[]> =
    harmonySource === 'measured'
      ? {
          Intro: extractedBarChords.slice(0, Math.min(4, extractedBarChords.length)),
          Verse: extractedBarChords.slice(0, Math.min(8, extractedBarChords.length)),
          'Pre-Chorus': extractedBarChords.slice(0, Math.min(4, extractedBarChords.length)),
          Chorus: extractedBarChords.slice(0, Math.min(8, extractedBarChords.length)),
          Bridge: [...extractedBarChords.slice(0, Math.min(4, extractedBarChords.length))].reverse(),
          Outro: extractedBarChords.slice(0, Math.min(4, extractedBarChords.length)),
        }
      : structuredClone(fallbackProg);

  const defaultSnare = stepsPerBar >= 12 ? [4, Math.min(stepsPerBar - 4, 12)] : [Math.floor(stepsPerBar / 2)];
  const defaultKick = stepsPerBar >= 8 ? [0, Math.floor(stepsPerBar / 2)] : [0];
  const defaultHh = Array.from({ length: Math.ceil(stepsPerBar / 2) }, (_, i) => i * 2);

  const slug = (opts.style_id ?? `learned.${keyEst.key.toLowerCase().replace('#', 's')}_${keyEst.mode}_${avgBpm}bpm`)
    .replace(/[^a-zA-Z0-9._-]+/g, '_');

  const tags = opts.tags?.length ? [...opts.tags] : ['learned', keyEst.mode, swing >= 0.08 ? 'swing' : 'straight'];
  const pentatonic = new Set((keyEst.mode === 'minor' ? [0, 3, 5, 7, 10] : [0, 2, 4, 7, 9])
    .map((interval) => (keyPc + interval) % 12));
  const pitchWeights = new Map<number, number>();
  for (const note of melodicNotes) {
    const pitch = note.pitch % 12;
    pitchWeights.set(pitch, (pitchWeights.get(pitch) ?? 0) + note.length * note.velocity);
  }
  const totalWeight = [...pitchWeights.values()].reduce((sum, weight) => sum + weight, 0);
  const covered = [...pitchWeights].filter(([pitch, weight]) => weight > 0 && pentatonic.has(pitch));
  if (covered.length >= 4 && covered.reduce((sum, [, weight]) => sum + weight, 0) >= 0.85 * totalWeight &&
      !tags.includes('pentatonic')) tags.push('pentatonic');

  const profile: StyleProfile = {
    style_id: slug,
    name: opts.name?.trim() || `Learned ${keyEst.key} ${keyEst.mode} (${avgBpm} BPM)`,
    source: 'learned_midi',
    builtin: false,
    tags,
    bpm_range: [Math.min(minBpm, avgBpm), Math.max(maxBpm, avgBpm)],
    default_bpm: avgBpm,
    meter,
    key_hint: keyEst.key,
    mode_hint: keyEst.mode,
    swing_ratio: swing,
    drum_pattern: {
      kick_steps: kickSteps.length ? kickSteps : defaultKick,
      snare_steps: snareSteps.length ? snareSteps : defaultSnare,
      hihat_steps: hihatSteps.length ? hihatSteps : defaultHh,
      density: drumDensity,
    },
    bass_pattern: {
      syncopation: round(bassSync / Math.max(1, bassNotes.length), 3),
      kick_lock_ratio: round(bassKickLocked / Math.max(1, bassNotes.length), 3),
      pitch_range: bassRange,
    },
    role_profiles: roleProfiles,
    velocity_profile: {
      mean: round(velMean, 1),
      std: round(velStd, 1),
      min: vels.length ? Math.min(...vels) : 50,
      max: vels.length ? Math.max(...vels) : 110,
    },
    cc_profile: {
      uses_sustain: usesSustain,
      uses_expression: usesExpression,
      cc_per_bar: round(totalCc / Math.max(1, totalBars), 2),
    },
    harmony_progressions: learnedHarmonyProgressions,
    evidence_layer: harmonySource === 'measured' ? 'fact' : 'heuristic',
  };

  return {
    evidence_layer: 'fact',
    reference_count: midis.length,
    measured_facts: {
      bpms,
      meter,
      estimated_key: keyEst.key,
      estimated_mode: keyEst.mode,
      key_confidence: keyEst.confidence,
      swing_ratio: swing,
      total_notes: allNotes.length,
      total_cc: totalCc,
      detected_roles: detectedRoles,
      harmony_source: harmonySource,
      extracted_bar_chords: extractedBarChords,
      steps_per_bar: stepsPerBar,
    },
    profile: validateStyleProfile(profile),
  };
}

export function extractStyleProfileFromMidi(
  buffers: Buffer[],
  opts: { style_id?: string; name?: string; tags?: string[] } = {},
): LearnedStyleResult {
  const midis = buffers.map((b) => parseMidiBuffer(b));
  return extractStyleProfileFromParsedMidis(midis, opts);
}

function expressionHintForCurve(curve: CcExpressionCurve | undefined, role: SectionRole): string {
  switch (curve) {
    case 'fade_in':
      return 'CC11 gentle fade-in (55->80); CC64 clean chord changes';
    case 'swell':
      return 'CC11 pre-chorus/build swell (75->105)';
    case 'peak':
      return 'CC11 full climax phrasing (90->118)';
    case 'contrast':
      return 'CC11 expressive contrast phrasing (65->98)';
    case 'fade_out':
      return 'CC11 gradual outro decrescendo (85->45)';
    default:
      if (role === 'intro') return 'CC11 gentle fade-in (55->80); CC64 clean chord changes';
      if (role === 'outro') return 'CC11 gradual outro decrescendo (85->45)';
      return 'CC11 conversational verse phrasing (65->92)';
  }
}

function selectDefaultFormForBars(totalBars: number): FormProfile {
  const compact = BUILTIN_FORMS.find((f) => f.form_id === 'compact_6part') ?? BUILTIN_FORMS[0]!;
  const popStd = BUILTIN_FORMS.find((f) => f.form_id === 'pop_standard') ?? compact;
  if (totalBars < 12) {
    // Keep 8..11 bars compatible with >= 2 bars per section by trimming to 4 core sections
    return {
      ...structuredClone(compact),
      form_id: 'compact_4part_auto',
      name: 'Compact 4-Part (Short Auto)',
      default_total_bars: totalBars,
      anchor_section_id: 'chorus',
      sections: compact.sections.filter((s) => ['intro', 'verse', 'chorus', 'outro'].includes(s.id)),
    };
  }
  if (totalBars <= 32) return compact;
  return popStd;
}

export function resolveMelodyDirective(input: MelodyDirective, leadRange: [number, number]): MelodyDirective {
  const directive = validateMelodyDirective(input);
  if (directive.melody_mode === 'tacet_rest' && !directive.resolved_pitch_range && !directive.register_band) return directive;
  const low = Math.min(126, Math.max(0, Math.ceil(leadRange[0])));
  const high = Math.min(127, Math.max(low + 1, Math.floor(leadRange[1])));
  const span = high - low;
  const bands = {
    low: [low, low + Math.ceil(span / 2)],
    mid: [low + Math.floor(span / 4), high - Math.floor(span / 4)],
    high: [high - Math.ceil(span / 2), high],
    wide: [low, high],
  };
  const range = directive.resolved_pitch_range ?? bands[directive.register_band ?? 'wide'];
  return validateMelodyDirective({
    ...directive, resolved_pitch_range: [Math.max(low, range[0]!), Math.min(high, range[1]!)],
  });
}

export function generateStyleBlueprint(
  profile: StyleProfile,
  opts: {
    total_bars?: number;
    key?: string;
    bpm?: number;
    meter?: StyleProfile['meter'];
    roles?: string[];
    form?: FormProfile;
    section_overrides?: Record<string, Partial<FormSectionSpec>>;
  } = {},
): StyleBlueprint {
  const activeForm = opts.form ?? (profile.style_id === 'jazz_swing'
    ? BUILTIN_FORMS.find((form) => form.form_id === 'jazz_aaba')!
    : selectDefaultFormForBars(opts.total_bars ?? 32));
  const total = opts.total_bars ?? activeForm.default_total_bars ?? 32;
  if (!Number.isInteger(total) || total < 8 || total > 256) {
    throw new IntegrationError('invalid_input', 'invalid_total_bars', false, 'use_total_bars_between_8_and_256');
  }

  const key = opts.key?.trim() || profile.key_hint || 'C';
  const bpm = opts.bpm ?? profile.default_bpm ?? 100;
  const timeline = validateTimeline({ ...(opts.meter ?? profile.meter), bpm });
  const availableRoles = opts.roles?.length ? [...opts.roles] : Object.keys(profile.role_profiles);
  const allocated = allocateSectionBars(activeForm, total, opts.section_overrides);

  const velBase = profile.velocity_profile.mean || 80;
  const sections: StyleSectionBlueprint[] = allocated.map((sec) => {
    const filteredRoles = sec.active_roles.filter((r) => availableRoles.includes(r));
    const activeRoles = filteredRoles.length > 0 || profile.style_id === 'jazz_swing' ? filteredRoles : [...availableRoles];
    const rawProg = Object.keys(profile.harmony_progressions).length
      ? resolveHarmonySlot(profile.harmony_progressions, sec.harmony_slot, sec.role) : [];
    const harmony_progression = rawProg.map((deg) => (deg.includes(':') ? deg : `${key}:${deg}`));
    const velLo = sec.velocity_range?.[0] ?? Math.max(30, Math.round(velBase - 24 + sec.energy_target * 18));
    const velHi = sec.velocity_range?.[1] ?? Math.min(122, Math.round(velBase - 4 + sec.energy_target * 30));

    return {
      id: sec.id,
      name: sec.name,
      role: sec.role,
      start_bar: sec.start_bar,
      end_bar: sec.end_bar,
      energy: sec.energy_target,
      energy_target: sec.energy_target,
      active_roles: activeRoles,
      harmony_progression,
      density_target: sec.density_target,
      dynamic_velocity_range: [velLo, velHi],
      cc_expression_hint: expressionHintForCurve(sec.cc_expression_curve, sec.role),
      ...(sec.cc_expression_curve ? { cc_expression_curve: sec.cc_expression_curve } : {}),
      ...(sec.relation_to ? { relation_to: { ...sec.relation_to } } : {}),
      ...(sec.transition_out ? { transition_out: sec.transition_out } : {}),
      ...(sec.melody_directive === undefined ? {} : {
        melody_directive: resolveMelodyDirective(sec.melody_directive, (profile.role_profiles.lead ?? DEFAULT_ROLES.lead!).pitch_range),
      }),
    };
  });

  return {
    style_id: profile.style_id,
    style_name: profile.name,
    form_id: activeForm.form_id,
    form_name: activeForm.name,
    anchor_section_id: activeForm.anchor_section_id,
    total_bars: total,
    key,
    mode: profile.mode_hint,
    bpm,
    meter: { numerator: timeline.numerator, denominator: timeline.denominator },
    swing_ratio: profile.swing_ratio,
    sections,
    role_profiles: structuredClone(profile.role_profiles),
    drum_pattern: structuredClone(profile.drum_pattern),
    bass_pattern: structuredClone(profile.bass_pattern),
    kick_bass_separation: 'Keep Kick (Ch10 pitch 36) anchored on transient beats; keep Bass below E3 (MIDI 52) and keep non-bass harmony voicings at or above G3 (MIDI 55).',
    evidence_layer: 'heuristic',
  };
}

const styleLibraryQueues = new Map<string, Promise<void>>();

export class StyleLibrary {
  private readonly filePath: string;
  private readonly workspaceRoot: string;

  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
    this.filePath = path.join(path.resolve(workspaceRoot), 'styles', 'library.json');
  }

  private async readLatest(): Promise<Map<string, StyleProfile>> {
    const styles = new Map<string, StyleProfile>();
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as { styles?: StyleProfile[] };
      if (!Array.isArray(parsed?.styles)) throw new IntegrationError('invalid_input', 'invalid_style_library');
      for (const style of parsed.styles) {
        if (style.style_id && !style.builtin) styles.set(style.style_id, style);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return styles;
  }

  private async persist(styles: Map<string, StyleProfile>, signal?: AbortSignal): Promise<void> {
    const directory = path.dirname(this.filePath);
    await fs.mkdir(directory, { recursive: true });
    const tmp = path.join(directory, `.styles.${randomUUID()}.tmp`);
    const file = await fs.open(tmp, 'wx', 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify({ schema_version: 1, styles: [...styles.values()] }, null, 2) + '\n');
      } finally {
        await file.close();
      }
      if (signal?.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
      await fs.rename(tmp, this.filePath);
    } finally {
      await fs.rm(tmp, { force: true });
    }
  }

  private async transaction<T>(apply: (styles: Map<string, StyleProfile>) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = (styleLibraryQueues.get(this.filePath) ?? Promise.resolve()).then(async () => {
      const latest = await this.readLatest();
      const result = await apply(latest);
      await this.persist(latest, signal);
      return result;
    });
    const settled = run.then(() => undefined, () => undefined);
    styleLibraryQueues.set(this.filePath, settled);
    try {
      return await run;
    } finally {
      if (styleLibraryQueues.get(this.filePath) === settled) styleLibraryQueues.delete(this.filePath);
    }
  }

  private findBuiltin(styleId: string): StyleProfile | undefined {
    return BUILTIN_STYLES.find((style) => style.style_id === styleId);
  }

  async list(filter?: { tag?: string; source?: string }): Promise<StyleProfile[]> {
    const styles = await this.readLatest();
    for (const bundle of await audioReferenceAssets(this.workspaceRoot)) styles.set(bundle.style.style_id, bundle.style);
    const tag = filter?.tag?.toLowerCase();
    return [...BUILTIN_STYLES, ...styles.values()]
      .filter((style) => (!tag || style.tags.some((value) => value.toLowerCase().includes(tag))) &&
        (!filter?.source || style.source === filter.source))
      .map((style) => structuredClone(style));
  }

  async get(styleId: string): Promise<StyleProfile> {
    const styles = await this.readLatest();
    for (const bundle of await audioReferenceAssets(this.workspaceRoot)) styles.set(bundle.style.style_id, bundle.style);
    const hit = styles.get(styleId) ?? this.findBuiltin(styleId);
    if (!hit) throw new IntegrationError('invalid_input', 'style_not_found', false, 'list_styles_and_choose_a_valid_style_id');
    return structuredClone(hit);
  }

  async save(profile: StyleProfile, overwrite = false, signal?: AbortSignal): Promise<StyleProfile> {
    const stored = validateStyleProfile({ ...profile, builtin: false });
    return this.transaction(async (styles) => {
      await assertReferenceAssetWritable(this.workspaceRoot, 'style', stored.style_id);
      if (this.findBuiltin(stored.style_id)) {
        throw new IntegrationError('invalid_input', 'builtin_style_protected', false, 'choose_a_new_custom_style_id');
      }
      if (styles.has(stored.style_id) && !overwrite) {
        throw new IntegrationError('conflict', 'style_exists', false, 'set_overwrite_true_or_use_update');
      }
      styles.set(stored.style_id, stored);
      return stored;
    }, signal);
  }

  async update(styleId: string, patch: Partial<StyleProfile>): Promise<StyleProfile> {
    return this.transaction(async (styles) => {
      await assertReferenceAssetWritable(this.workspaceRoot, 'style', styleId);
      if (this.findBuiltin(styleId)) {
        throw new IntegrationError('invalid_input', 'builtin_style_protected', false, 'save_as_new_custom_style_instead');
      }
      const existing = styles.get(styleId);
      if (!existing) throw new IntegrationError('invalid_input', 'style_not_found');
      const stored = validateStyleProfile({ ...existing, ...patch, style_id: styleId, builtin: false });
      styles.set(styleId, stored);
      return stored;
    });
  }

  async delete(styleId: string): Promise<{ removed: true; style_id: string }> {
    return this.transaction(async (styles) => {
      await assertReferenceAssetWritable(this.workspaceRoot, 'style', styleId);
      if (this.findBuiltin(styleId)) {
        throw new IntegrationError('invalid_input', 'builtin_style_protected', false, 'builtin_styles_cannot_be_deleted');
      }
      if (!styles.delete(styleId)) throw new IntegrationError('invalid_input', 'style_not_found');
      return { removed: true, style_id: styleId };
    });
  }

  async blend(opts: {
    style_a: string;
    style_b: string;
    weight_a?: number;
    new_style_id: string;
    name?: string;
    save?: boolean;
  }): Promise<StyleProfile> {
    const a = await this.get(opts.style_a);
    const b = await this.get(opts.style_b);
    const wA = Math.max(0.05, Math.min(0.95, opts.weight_a ?? 0.5));
    const wB = 1 - wA;
    const lerp = (x: number, y: number) => x * wA + y * wB;

    const blendSteps = (sa: number[], sb: number[]) => {
      const scores = new Map<number, number>();
      for (const s of sa) scores.set(s, (scores.get(s) ?? 0) + wA);
      for (const s of sb) scores.set(s, (scores.get(s) ?? 0) + wB);
      return [...scores.entries()]
        .filter(([, sc]) => sc >= 0.45)
        .map(([s]) => s)
        .sort((x, y) => x - y);
    };

    const primary = wA >= 0.5 ? a : b;
    const secondary = wA >= 0.5 ? b : a;
    const roleProfiles = cloneStyleRoles();
    for (const role of Object.keys(roleProfiles)) {
      const ra = a.role_profiles[role] ?? roleProfiles[role]!;
      const rb = b.role_profiles[role] ?? roleProfiles[role]!;
      const dom = wA >= 0.5 ? ra : rb;
      roleProfiles[role] = {
        ...dom,
        pitch_range: [Math.round(lerp(ra.pitch_range[0], rb.pitch_range[0])), Math.round(lerp(ra.pitch_range[1], rb.pitch_range[1]))],
        volume_db: round(lerp(ra.volume_db, rb.volume_db), 1),
        pan: round(lerp(ra.pan, rb.pan), 2),
      };
    }

    const blended: StyleProfile = {
      style_id: opts.new_style_id,
      name: opts.name?.trim() || `${Math.round(wA * 100)}% ${a.name} + ${Math.round(wB * 100)}% ${b.name}`,
      source: 'blended',
      builtin: false,
      tags: [...new Set([...a.tags, ...b.tags, 'blended'])],
      bpm_range: [Math.round(lerp(a.bpm_range[0], b.bpm_range[0])), Math.round(lerp(a.bpm_range[1], b.bpm_range[1]))],
      default_bpm: Math.round(lerp(a.default_bpm, b.default_bpm)),
      meter: { ...primary.meter },
      key_hint: primary.key_hint,
      mode_hint: primary.mode_hint,
      swing_ratio: round(lerp(a.swing_ratio, b.swing_ratio), 3),
      drum_pattern: {
        kick_steps: blendSteps(a.drum_pattern.kick_steps, b.drum_pattern.kick_steps),
        snare_steps: blendSteps(a.drum_pattern.snare_steps, b.drum_pattern.snare_steps),
        hihat_steps: blendSteps(a.drum_pattern.hihat_steps, b.drum_pattern.hihat_steps),
        density: round(lerp(a.drum_pattern.density, b.drum_pattern.density), 3),
      },
      bass_pattern: {
        syncopation: round(lerp(a.bass_pattern.syncopation, b.bass_pattern.syncopation), 3),
        kick_lock_ratio: round(lerp(a.bass_pattern.kick_lock_ratio, b.bass_pattern.kick_lock_ratio), 3),
        pitch_range: [
          Math.round(lerp(a.bass_pattern.pitch_range[0], b.bass_pattern.pitch_range[0])),
          Math.round(lerp(a.bass_pattern.pitch_range[1], b.bass_pattern.pitch_range[1])),
        ],
      },
      role_profiles: roleProfiles,
      velocity_profile: {
        mean: round(lerp(a.velocity_profile.mean, b.velocity_profile.mean), 1),
        std: round(lerp(a.velocity_profile.std, b.velocity_profile.std), 1),
        min: Math.round(lerp(a.velocity_profile.min, b.velocity_profile.min)),
        max: Math.round(lerp(a.velocity_profile.max, b.velocity_profile.max)),
      },
      cc_profile: {
        uses_sustain: a.cc_profile.uses_sustain || b.cc_profile.uses_sustain,
        uses_expression: a.cc_profile.uses_expression || b.cc_profile.uses_expression,
        cc_per_bar: round(lerp(a.cc_profile.cc_per_bar, b.cc_profile.cc_per_bar), 2),
      },
      harmony_progressions: {
        ...secondary.harmony_progressions,
        ...primary.harmony_progressions,
        Bridge: secondary.harmony_progressions.Bridge ?? primary.harmony_progressions.Bridge ?? ['vi', 'IV', 'I', 'V'],
      },
      evidence_layer: 'heuristic',
    };

    if (opts.save !== false) {
      return await this.save(blended, true);
    }
    return validateStyleProfile(blended);
  }
}
