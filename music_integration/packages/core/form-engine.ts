import { assertReferenceAssetWritable, audioReferenceAssets } from './reference-bundle.js';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { IntegrationError, Note } from './contracts.js';
import { ParsedMidi, parseMidiBuffer } from './midi-io.js';
import { beatsPerBar, validateTimeline } from './time.js';

export type SectionRole =
  | 'intro'
  | 'verse'
  | 'pre_chorus'
  | 'chorus'
  | 'hook'
  | 'bridge'
  | 'breakdown'
  | 'solo'
  | 'build'
  | 'drop'
  | 'turnaround'
  | 'outro'
  | 'theme_a'
  | 'theme_b'
  | 'variation'
  | 'custom';

export type TransitionKind =
  | 'none'
  | 'drum_fill'
  | 'mute_drop'
  | 'cc11_swell'
  | 'cc11_fade'
  | 'turnaround_bass'
  | 'cymbal_crash';

export type CcExpressionCurve =
  | 'fade_in'
  | 'steady'
  | 'swell'
  | 'peak'
  | 'contrast'
  | 'fade_out';

export interface SectionRelation {
  source_section_id: string;
  variation_hint: string;
}

const MELODY_MODES = ['tacet_rest', 'new_theme', 'question_answer', 'motif_variation', 'improvised_solo'] as const;
const REGISTER_BANDS = ['low', 'mid', 'high', 'wide'] as const;

export interface MelodyDirective {
  melody_mode: typeof MELODY_MODES[number];
  register_band?: typeof REGISTER_BANDS[number];
  resolved_pitch_range?: [number, number];
  target_rest_ratio?: number;
  phrasing_hint?: string;
}

export function validateMelodyDirective(input: unknown): MelodyDirective {
  const directive = input as Partial<MelodyDirective> | null | undefined;
  if (!directive || typeof directive !== 'object' || !directive.melody_mode || !MELODY_MODES.includes(directive.melody_mode)) {
    throw new IntegrationError('invalid_input', 'invalid_melody_mode');
  }
  const { melody_mode, register_band, resolved_pitch_range, target_rest_ratio, phrasing_hint } = directive;
  if (register_band !== undefined && !REGISTER_BANDS.includes(register_band)) {
    throw new IntegrationError('invalid_input', 'invalid_melody_register_band');
  }
  if (resolved_pitch_range !== undefined && (!Array.isArray(resolved_pitch_range) ||
      resolved_pitch_range.length !== 2 || !Number.isInteger(resolved_pitch_range[0]) ||
      !Number.isInteger(resolved_pitch_range[1]) || resolved_pitch_range[0] < 0 ||
      resolved_pitch_range[1] > 127 || resolved_pitch_range[0] >= resolved_pitch_range[1])) {
    throw new IntegrationError('invalid_input', 'invalid_melody_pitch_range');
  }
  if (target_rest_ratio !== undefined && (!Number.isFinite(target_rest_ratio) || target_rest_ratio < 0 || target_rest_ratio > 0.9)) {
    throw new IntegrationError('invalid_input', 'invalid_melody_rest_ratio');
  }
  if (phrasing_hint !== undefined && (typeof phrasing_hint !== 'string' || [...phrasing_hint].length > 120)) {
    throw new IntegrationError('invalid_input', 'invalid_melody_phrasing_hint');
  }
  return {
    melody_mode,
    ...(register_band === undefined ? {} : { register_band }),
    ...(resolved_pitch_range === undefined ? {} : { resolved_pitch_range: [...resolved_pitch_range] }),
    ...(target_rest_ratio === undefined ? {} : { target_rest_ratio }),
    ...(phrasing_hint === undefined ? {} : { phrasing_hint }),
  };
}

export interface FormSectionSpec {
  id: string;
  name: string;
  role: SectionRole;
  bars?: number;
  bars_ratio?: number;
  energy_target: number;
  density_target: number;
  velocity_range?: [number, number];
  harmony_slot: string;
  active_roles: string[];
  relation_to?: SectionRelation;
  transition_out?: TransitionKind;
  cc_expression_curve?: CcExpressionCurve;
  melody_directive?: MelodyDirective;
}

export interface FormProfile {
  form_id: string;
  name: string;
  source: 'builtin' | 'learned_midi' | 'learned_audio' | 'user_saved';
  builtin: boolean;
  tags: string[];
  default_total_bars: number;
  anchor_section_id: string;
  sections: FormSectionSpec[];
  evidence_layer: 'curated' | 'heuristic';
  boundary_confidences?: number[];
  degradation_flags?: string[];
}

export interface AllocatedSection extends FormSectionSpec {
  start_bar: number;
  end_bar: number;
  bars: number;
}

export type StyleHarmonyLookup = Record<string, string[]>;

export interface MeasuredBarSummary {
  evidence_layer: 'fact';
  total_bars: number;
  beats_per_bar: number;
  meter: { numerator: number; denominator: number };
  active_channels: number;
  bar_densities: number[];
  bar_sounding_notes: number[];
  coverage: { source_total_bars: number; start_bar: number; end_bar: number; truncated: boolean };
  bar_mean_velocities: number[];
  bar_active_channels: number[];
}

export interface LearnedFormResult {
  profile: FormProfile;
  overall_confidence: number;
  confidence_level: 'heuristic_confident' | 'heuristic_low_confidence';
  boundary_confidences: number[];
  anacrusis_beats: number;
  degradation_flags: string[];
  evidence_layer: 'heuristic';
  measured_bar_summary: MeasuredBarSummary;
}

const VALID_ROLES = new Set<SectionRole>([
  'intro',
  'verse',
  'pre_chorus',
  'chorus',
  'hook',
  'bridge',
  'breakdown',
  'solo',
  'build',
  'drop',
  'turnaround',
  'outro',
  'theme_a',
  'theme_b',
  'variation',
  'custom',
]);

function round(n: number, digits = 3): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

export const BUILTIN_FORMS: FormProfile[] = [
  {
    form_id: 'compact_6part',
    name: 'Compact 6-Part (V2 Compatible)',
    source: 'builtin',
    builtin: true,
    tags: ['compact', 'pop', 'demo', 'compatible'],
    default_total_bars: 32,
    anchor_section_id: 'chorus',
    evidence_layer: 'curated',
    sections: [
      {
        id: 'intro',
        name: 'Intro',
        role: 'intro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.28,
        density_target: 0.30,
        harmony_slot: 'Intro',
        active_roles: ['harmony', 'strings'],
        transition_out: 'cc11_swell',
        cc_expression_curve: 'fade_in',
      },
      {
        id: 'verse',
        name: 'Verse',
        role: 'verse',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.48,
        density_target: 0.50,
        harmony_slot: 'Verse',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        transition_out: 'drum_fill',
        cc_expression_curve: 'steady',
      },
      {
        id: 'pre_chorus',
        name: 'Pre-Chorus',
        role: 'pre_chorus',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.68,
        density_target: 0.65,
        harmony_slot: 'Pre-Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        transition_out: 'mute_drop',
        cc_expression_curve: 'swell',
      },
      {
        id: 'chorus',
        name: 'Chorus',
        role: 'chorus',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.92,
        density_target: 0.85,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        transition_out: 'cymbal_crash',
        cc_expression_curve: 'peak',
      },
      {
        id: 'bridge',
        name: 'Bridge',
        role: 'bridge',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.62,
        density_target: 0.55,
        harmony_slot: 'Bridge',
        active_roles: ['bass', 'harmony', 'strings', 'lead'],
        transition_out: 'turnaround_bass',
        cc_expression_curve: 'contrast',
      },
      {
        id: 'outro',
        name: 'Outro',
        role: 'outro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.30,
        density_target: 0.32,
        harmony_slot: 'Outro',
        active_roles: ['harmony', 'strings', 'lead'],
        transition_out: 'cc11_fade',
        cc_expression_curve: 'fade_out',
      },
    ],
  },
  {
    form_id: 'pop_standard',
    name: 'Pop Standard Full Song',
    source: 'builtin',
    builtin: true,
    tags: ['pop', 'full-song', 'verse-chorus', 'commercial'],
    default_total_bars: 64,
    anchor_section_id: 'chorus_1',
    evidence_layer: 'curated',
    sections: [
      {
        id: 'intro',
        name: 'Intro',
        role: 'intro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.25,
        density_target: 0.28,
        harmony_slot: 'Intro',
        active_roles: ['harmony', 'strings'],
        transition_out: 'cc11_swell',
        cc_expression_curve: 'fade_in',
      },
      {
        id: 'verse_1',
        name: 'Verse 1',
        role: 'verse',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.45,
        density_target: 0.48,
        harmony_slot: 'Verse',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        transition_out: 'drum_fill',
        cc_expression_curve: 'steady',
      },
      {
        id: 'pre_chorus_1',
        name: 'Pre-Chorus 1',
        role: 'pre_chorus',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.66,
        density_target: 0.65,
        harmony_slot: 'Pre-Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        transition_out: 'mute_drop',
        cc_expression_curve: 'swell',
      },
      {
        id: 'chorus_1',
        name: 'Chorus 1',
        role: 'chorus',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.88,
        density_target: 0.82,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        transition_out: 'cymbal_crash',
        cc_expression_curve: 'peak',
      },
      {
        id: 'verse_2',
        name: 'Verse 2',
        role: 'verse',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.54,
        density_target: 0.56,
        harmony_slot: 'Verse',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        relation_to: {
          source_section_id: 'verse_1',
          variation_hint: 'keep_groove_add_counter_rhythm_and_richer_comping',
        },
        transition_out: 'drum_fill',
        cc_expression_curve: 'steady',
      },
      {
        id: 'pre_chorus_2',
        name: 'Pre-Chorus 2',
        role: 'pre_chorus',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.72,
        density_target: 0.70,
        harmony_slot: 'Pre-Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        relation_to: {
          source_section_id: 'pre_chorus_1',
          variation_hint: 'increase_velocity_and_string_swell',
        },
        transition_out: 'mute_drop',
        cc_expression_curve: 'swell',
      },
      {
        id: 'chorus_2',
        name: 'Chorus 2',
        role: 'chorus',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.92,
        density_target: 0.88,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        relation_to: {
          source_section_id: 'chorus_1',
          variation_hint: 'elevate_lead_register_and_thicken_harmony',
        },
        transition_out: 'turnaround_bass',
        cc_expression_curve: 'peak',
      },
      {
        id: 'bridge',
        name: 'Bridge',
        role: 'bridge',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.60,
        density_target: 0.52,
        harmony_slot: 'Bridge',
        active_roles: ['bass', 'harmony', 'strings', 'lead'],
        transition_out: 'drum_fill',
        cc_expression_curve: 'contrast',
      },
      {
        id: 'final_chorus',
        name: 'Final Chorus',
        role: 'chorus',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.96,
        density_target: 0.92,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        relation_to: {
          source_section_id: 'chorus_1',
          variation_hint: 'climax_double_octave_lead_and_full_dynamics',
        },
        transition_out: 'cymbal_crash',
        cc_expression_curve: 'peak',
      },
      {
        id: 'outro',
        name: 'Outro',
        role: 'outro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.28,
        density_target: 0.30,
        harmony_slot: 'Outro',
        active_roles: ['harmony', 'strings'],
        transition_out: 'cc11_fade',
        cc_expression_curve: 'fade_out',
      },
    ],
  },
  {
    form_id: 'hiphop_boom_bap',
    name: 'Hip-Hop / Jazz-Hop Boom Bap',
    source: 'builtin',
    builtin: true,
    tags: ['hiphop', 'jazz-hop', 'boom-bap', 'lofi', 'full-song'],
    default_total_bars: 56,
    anchor_section_id: 'hook_1',
    evidence_layer: 'curated',
    sections: [
      {
        id: 'intro',
        name: 'Intro',
        role: 'intro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.32,
        density_target: 0.35,
        harmony_slot: 'Intro',
        active_roles: ['harmony'],
        transition_out: 'drum_fill',
        cc_expression_curve: 'fade_in',
      },
      {
        id: 'verse_1',
        name: 'Verse 1',
        role: 'verse',
        bars: 12,
        bars_ratio: 12,
        energy_target: 0.56,
        density_target: 0.58,
        harmony_slot: 'Verse',
        active_roles: ['drums', 'bass', 'harmony'],
        transition_out: 'mute_drop',
        cc_expression_curve: 'steady',
      },
      {
        id: 'hook_1',
        name: 'Hook 1',
        role: 'hook',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.88,
        density_target: 0.84,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        transition_out: 'cymbal_crash',
        cc_expression_curve: 'peak',
      },
      {
        id: 'verse_2',
        name: 'Verse 2',
        role: 'verse',
        bars: 12,
        bars_ratio: 12,
        energy_target: 0.62,
        density_target: 0.64,
        harmony_slot: 'Verse',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        relation_to: {
          source_section_id: 'verse_1',
          variation_hint: 'add_ghost_snares_and_sparse_lead_fills',
        },
        transition_out: 'mute_drop',
        cc_expression_curve: 'steady',
      },
      {
        id: 'hook_2',
        name: 'Hook 2',
        role: 'hook',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.92,
        density_target: 0.88,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        relation_to: {
          source_section_id: 'hook_1',
          variation_hint: 'layer_warm_pad_and_accent_snare',
        },
        transition_out: 'turnaround_bass',
        cc_expression_curve: 'peak',
      },
      {
        id: 'breakdown',
        name: 'Breakdown',
        role: 'breakdown',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.42,
        density_target: 0.36,
        harmony_slot: 'Bridge',
        active_roles: ['bass', 'harmony'],
        transition_out: 'drum_fill',
        cc_expression_curve: 'contrast',
      },
      {
        id: 'final_hook',
        name: 'Final Hook',
        role: 'hook',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.95,
        density_target: 0.90,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        relation_to: {
          source_section_id: 'hook_1',
          variation_hint: 'punchy_final_return_higher_velocity',
        },
        transition_out: 'cc11_fade',
        cc_expression_curve: 'peak',
      },
      {
        id: 'outro',
        name: 'Outro',
        role: 'outro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.28,
        density_target: 0.26,
        harmony_slot: 'Outro',
        active_roles: ['harmony', 'bass'],
        transition_out: 'cc11_fade',
        cc_expression_curve: 'fade_out',
      },
    ],
  },
  {
    form_id: 'jazz_aaba',
    name: 'Jazz Standard AABA + Solo',
    source: 'builtin',
    builtin: true,
    tags: ['jazz', 'aaba', 'swing', 'standard'],
    default_total_bars: 48,
    anchor_section_id: 'head_a1',
    evidence_layer: 'curated',
    sections: [
      {
        id: 'intro',
        name: 'Intro',
        role: 'intro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.34,
        density_target: 0.36,
        harmony_slot: 'Intro',
        active_roles: ['drums', 'bass', 'harmony'],
        transition_out: 'turnaround_bass',
        cc_expression_curve: 'fade_in',
      },
      {
        id: 'head_a1',
        name: 'Head A1',
        role: 'theme_a',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.62,
        density_target: 0.60,
        harmony_slot: 'Verse',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        transition_out: 'turnaround_bass',
        cc_expression_curve: 'steady',
      },
      {
        id: 'head_a2',
        name: 'Head A2',
        role: 'theme_a',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.63,
        density_target: 0.65,
        harmony_slot: 'Verse',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        relation_to: {
          source_section_id: 'head_a1',
          variation_hint: 'embellish_melody_tail_and_walking_bass_variation',
        },
        transition_out: 'drum_fill',
        cc_expression_curve: 'swell',
      },
      {
        id: 'bridge_b',
        name: 'Bridge B',
        role: 'theme_b',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.78,
        density_target: 0.72,
        harmony_slot: 'Bridge',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        transition_out: 'turnaround_bass',
        cc_expression_curve: 'contrast',
      },
      {
        id: 'head_a3',
        name: 'Head A3',
        role: 'theme_a',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.64,
        density_target: 0.70,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        relation_to: {
          source_section_id: 'head_a1',
          variation_hint: 'restated_head_with_stronger_comping_voicings',
        },
        transition_out: 'drum_fill',
        cc_expression_curve: 'peak',
      },
      {
        id: 'solo_chorus',
        name: 'Solo Chorus',
        role: 'solo',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.86,
        density_target: 0.82,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        transition_out: 'cymbal_crash',
        cc_expression_curve: 'peak',
      },
      {
        id: 'outro',
        name: 'Outro',
        role: 'outro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.30,
        density_target: 0.32,
        harmony_slot: 'Outro',
        active_roles: ['drums', 'bass', 'harmony', 'lead'],
        transition_out: 'cc11_fade',
        cc_expression_curve: 'fade_out',
      },
    ],
  },
  {
    form_id: 'classical_aba',
    name: 'Classical Ternary ABA + Coda',
    source: 'builtin',
    builtin: true,
    tags: ['classical', 'ternary', 'piano', 'orchestral'],
    default_total_bars: 48,
    anchor_section_id: 'theme_a',
    evidence_layer: 'curated',
    sections: [
      {
        id: 'theme_a',
        name: 'Theme A',
        role: 'theme_a',
        bars: 16,
        bars_ratio: 16,
        energy_target: 0.56,
        density_target: 0.55,
        harmony_slot: 'Verse',
        active_roles: ['harmony', 'lead'],
        transition_out: 'cc11_swell',
        cc_expression_curve: 'steady',
      },
      {
        id: 'contrast_b',
        name: 'Contrast B',
        role: 'theme_b',
        bars: 12,
        bars_ratio: 12,
        energy_target: 0.82,
        density_target: 0.78,
        harmony_slot: 'Bridge',
        active_roles: ['bass', 'harmony', 'strings', 'lead'],
        transition_out: 'cc11_fade',
        cc_expression_curve: 'contrast',
      },
      {
        id: 'recap_a',
        name: "Recap A'",
        role: 'variation',
        bars: 16,
        bars_ratio: 16,
        energy_target: 0.68,
        density_target: 0.66,
        harmony_slot: 'Chorus',
        active_roles: ['bass', 'harmony', 'strings', 'lead'],
        relation_to: {
          source_section_id: 'theme_a',
          variation_hint: 'ornamented_recapitulation_with_string_counterline',
        },
        transition_out: 'cc11_fade',
        cc_expression_curve: 'peak',
      },
      {
        id: 'coda',
        name: 'Coda',
        role: 'outro',
        bars: 4,
        bars_ratio: 4,
        energy_target: 0.24,
        density_target: 0.28,
        harmony_slot: 'Outro',
        active_roles: ['harmony', 'strings'],
        transition_out: 'cc11_fade',
        cc_expression_curve: 'fade_out',
      },
    ],
  },
  {
    form_id: 'electronic_build_drop',
    name: 'Electronic Build-Drop Full Set',
    source: 'builtin',
    builtin: true,
    tags: ['electronic', 'edm', 'synthwave', 'build-drop'],
    default_total_bars: 64,
    anchor_section_id: 'drop_1',
    evidence_layer: 'curated',
    sections: [
      {
        id: 'intro',
        name: 'Intro',
        role: 'intro',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.30,
        density_target: 0.35,
        harmony_slot: 'Intro',
        active_roles: ['drums', 'harmony'],
        transition_out: 'cc11_swell',
        cc_expression_curve: 'fade_in',
      },
      {
        id: 'groove',
        name: 'Groove',
        role: 'verse',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.56,
        density_target: 0.60,
        harmony_slot: 'Verse',
        active_roles: ['drums', 'bass', 'harmony'],
        transition_out: 'drum_fill',
        cc_expression_curve: 'steady',
      },
      {
        id: 'build_1',
        name: 'Build 1',
        role: 'build',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.76,
        density_target: 0.78,
        harmony_slot: 'Pre-Chorus',
        active_roles: ['drums', 'harmony', 'strings', 'lead'],
        transition_out: 'mute_drop',
        cc_expression_curve: 'swell',
      },
      {
        id: 'drop_1',
        name: 'Drop 1',
        role: 'drop',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.94,
        density_target: 0.92,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        transition_out: 'cymbal_crash',
        cc_expression_curve: 'peak',
      },
      {
        id: 'breakdown',
        name: 'Breakdown',
        role: 'breakdown',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.38,
        density_target: 0.34,
        harmony_slot: 'Bridge',
        active_roles: ['harmony', 'strings', 'lead'],
        transition_out: 'cc11_swell',
        cc_expression_curve: 'contrast',
      },
      {
        id: 'build_2',
        name: 'Build 2',
        role: 'build',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.80,
        density_target: 0.82,
        harmony_slot: 'Pre-Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        relation_to: {
          source_section_id: 'build_1',
          variation_hint: 'intensify_riser_and_snare_roll',
        },
        transition_out: 'mute_drop',
        cc_expression_curve: 'swell',
      },
      {
        id: 'drop_2',
        name: 'Drop 2',
        role: 'drop',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.98,
        density_target: 0.96,
        harmony_slot: 'Chorus',
        active_roles: ['drums', 'bass', 'harmony', 'strings', 'lead'],
        relation_to: {
          source_section_id: 'drop_1',
          variation_hint: 'octave_lead_and_extra_percussion',
        },
        transition_out: 'cymbal_crash',
        cc_expression_curve: 'peak',
      },
      {
        id: 'outro',
        name: 'Outro',
        role: 'outro',
        bars: 8,
        bars_ratio: 8,
        energy_target: 0.28,
        density_target: 0.30,
        harmony_slot: 'Outro',
        active_roles: ['drums', 'harmony'],
        transition_out: 'cc11_fade',
        cc_expression_curve: 'fade_out',
      },
    ],
  },
];

export function validateFormProfile(input: FormProfile): FormProfile {
  if (!input || typeof input !== 'object') {
    throw new IntegrationError('invalid_input', 'invalid_form_profile', false, 'provide_a_valid_form_profile_object');
  }
  const formId = typeof input.form_id === 'string' ? input.form_id.trim() : '';
  if (!formId) {
    throw new IntegrationError('invalid_input', 'invalid_form_id', false, 'provide_a_non_empty_form_id');
  }
  if (!Array.isArray(input.sections) || input.sections.length === 0) {
    throw new IntegrationError('invalid_input', 'form_sections_required', false, 'provide_at_least_one_section');
  }

  const normalizedSections = validateFormSections(input.sections);
  const seenIds = new Set(normalizedSections.map((s) => s.id));
  // Resolve anchor_section_id cleanly if missing or invalid
  let anchorId = typeof input.anchor_section_id === 'string' ? input.anchor_section_id.trim() : '';
  if (!anchorId || !seenIds.has(anchorId)) {
    const highestEnergy = [...normalizedSections].sort((a, b) => b.energy_target - a.energy_target)[0];
    anchorId = highestEnergy?.id ?? normalizedSections[0]!.id;
  }

  const summedBars = normalizedSections.reduce((acc, s) => acc + (s.bars ?? 4), 0);
  const defaultTotalBars =
    Number.isInteger(input.default_total_bars) && input.default_total_bars >= 8 && input.default_total_bars <= 256
      ? input.default_total_bars
      : clamp(Math.max(normalizedSections.length * 2, summedBars), 8, 256);

  return {
    form_id: formId,
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : formId,
    source: input.source === 'builtin' || input.source === 'learned_midi' || input.source === 'learned_audio' || input.source === 'user_saved' ? input.source : 'user_saved',
    builtin: Boolean(input.builtin),
    tags: Array.isArray(input.tags) ? [...new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))] : [],
    default_total_bars: defaultTotalBars,
    anchor_section_id: anchorId,
    sections: normalizedSections,
    evidence_layer: input.evidence_layer === 'curated' ? 'curated' : 'heuristic',
    ...(Array.isArray(input.boundary_confidences) ? { boundary_confidences: [...input.boundary_confidences] } : {}),
    ...(Array.isArray(input.degradation_flags) ? { degradation_flags: [...input.degradation_flags] } : {}),
  };
}

function validateFormSections(sections: FormSectionSpec[]): FormSectionSpec[] {
  const seenIds = new Set<string>();
  const normalized = sections.map((sec, idx) => {
    if (!sec || typeof sec !== 'object') {
      throw new IntegrationError('invalid_input', `invalid_section_at_${idx}`);
    }
    const id = typeof sec.id === 'string' ? sec.id.trim() : '';
    const name = typeof sec.name === 'string' ? sec.name.trim() : '';
    if (!id || !name) {
      throw new IntegrationError('invalid_input', 'section_id_and_name_required', false, 'ensure_every_section_has_id_and_name');
    }
    if (seenIds.has(id)) {
      throw new IntegrationError('invalid_input', `duplicate_section_id:${id}`, false, 'make_section_ids_unique');
    }
    seenIds.add(id);

    const role = (VALID_ROLES.has(sec.role) ? sec.role : 'custom') as SectionRole;
    if (sec.bars !== undefined && (!Number.isInteger(sec.bars) || sec.bars < 2)) {
      throw new IntegrationError('invalid_input', 'section_bars_must_be_at_least_2', false, 'use_integer_bars_gte_2');
    }
    if (sec.bars_ratio !== undefined && (typeof sec.bars_ratio !== 'number' || !Number.isFinite(sec.bars_ratio) || sec.bars_ratio <= 0)) {
      throw new IntegrationError('invalid_input', 'invalid_bars_ratio');
    }
    if (typeof sec.energy_target !== 'number' || !Number.isFinite(sec.energy_target) || sec.energy_target < 0 || sec.energy_target > 1) {
      throw new IntegrationError('invalid_input', 'energy_target_out_of_range', false, 'use_energy_target_between_0_and_1');
    }
    if (typeof sec.density_target !== 'number' || !Number.isFinite(sec.density_target) || sec.density_target < 0 || sec.density_target > 1) {
      throw new IntegrationError('invalid_input', 'density_target_out_of_range', false, 'use_density_target_between_0_and_1');
    }
    if (sec.velocity_range !== undefined) {
      if (
        !Array.isArray(sec.velocity_range) ||
        sec.velocity_range.length !== 2 ||
        !sec.velocity_range.every(Number.isFinite) ||
        sec.velocity_range[0] < 1 ||
        sec.velocity_range[1] > 127 ||
        sec.velocity_range[0] > sec.velocity_range[1]
      ) {
        throw new IntegrationError('invalid_input', 'invalid_velocity_range');
      }
    }
    if (sec.active_roles !== undefined && (!Array.isArray(sec.active_roles) ||
        sec.active_roles.some((role) => typeof role !== 'string'))) {
      throw new IntegrationError('invalid_input', 'invalid_section_active_roles');
    }
    let relation: SectionRelation | undefined;
    if (sec.relation_to !== undefined) {
      const rel = sec.relation_to;
      if (!rel || typeof rel.source_section_id !== 'string' || !rel.source_section_id.trim() ||
          typeof rel.variation_hint !== 'string') {
        throw new IntegrationError('invalid_input', 'invalid_section_relation');
      }
      relation = { source_section_id: rel.source_section_id.trim(), variation_hint: rel.variation_hint };
    }
    if (sec.transition_out !== undefined && !['none', 'drum_fill', 'mute_drop', 'cc11_swell',
      'cc11_fade', 'turnaround_bass', 'cymbal_crash'].includes(sec.transition_out)) {
      throw new IntegrationError('invalid_input', 'invalid_section_transition');
    }
    if (sec.cc_expression_curve !== undefined && !['fade_in', 'steady', 'swell', 'peak', 'contrast', 'fade_out'].includes(sec.cc_expression_curve)) {
      throw new IntegrationError('invalid_input', 'invalid_section_expression_curve');
    }
    const harmonySlot = typeof sec.harmony_slot === 'string' && sec.harmony_slot.trim() ? sec.harmony_slot.trim() : name;
    const activeRoles = Array.isArray(sec.active_roles)
      ? sec.active_roles.map((r) => String(r).trim()).filter(Boolean)
      : [];

    return {
      ...sec,
      id,
      name,
      role,
      harmony_slot: harmonySlot,
      ...(relation ? { relation_to: relation } : {}),
      active_roles: activeRoles.length ? activeRoles : ['drums', 'bass', 'harmony', 'lead'],
      ...(sec.melody_directive === undefined ? {} : { melody_directive: validateMelodyDirective(sec.melody_directive) }),
      ...(sec.velocity_range ? { velocity_range: [sec.velocity_range[0], sec.velocity_range[1]] as [number, number] } : {}),
    };
  });

  const sources = new Map<string, string>();
  for (const section of normalized) {
    if (!section.relation_to) continue;
    const sourceId = section.relation_to.source_section_id;
    if (!seenIds.has(sourceId)) {
      throw new IntegrationError('invalid_input', 'section_relation_source_not_found', false,
        'use_an_existing_source_section_id', { section_id: section.id, source_section_id: sourceId });
    }
    sources.set(section.id, sourceId);
  }
  const checked = new Set<string>();
  for (const id of sources.keys()) {
    const visited = new Set<string>();
    for (let cursor: string | undefined = id; cursor && !checked.has(cursor); cursor = sources.get(cursor)) {
      if (visited.has(cursor)) throw new IntegrationError('invalid_input', 'section_relation_cycle');
      visited.add(cursor);
    }
    for (const member of visited) checked.add(member);
  }
  return normalized;
}

const formLibraryQueues = new Map<string, Promise<void>>();

export class FormLibrary {
  private readonly filePath: string;
  private readonly workspaceRoot: string;
  private custom = new Map<string, FormProfile>();
  constructor(workspaceRoot: string) {
    this.workspaceRoot = workspaceRoot;
    this.filePath = path.join(path.resolve(workspaceRoot), 'forms', 'library.json');
  }

  private async readLatest(): Promise<Map<string, FormProfile>> {
    const latest = new Map<string, FormProfile>();
    let raw: string;
    try {
      raw = await fs.readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return latest;
      throw error;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.forms)) throw new IntegrationError('invalid_input', 'invalid_form_library');
    for (const form of parsed.forms) {
      const valid = validateFormProfile({ ...form, builtin: false });
      if (latest.has(valid.form_id) || this.findBuiltin(valid.form_id)) {
        throw new IntegrationError('invalid_input', 'invalid_form_library');
      }
      latest.set(valid.form_id, valid);
    }
    return latest;
  }

  private async persist(forms: Map<string, FormProfile>, signal?: AbortSignal): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${randomUUID()}`;
    try {
      const body = JSON.stringify({ schema_version: 1, forms: [...forms.values()] }, null, 2) + '\n';
      await fs.writeFile(tmp, body, { encoding: 'utf8', flag: 'wx' });
      if (signal?.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
      await fs.rename(tmp, this.filePath);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private async transaction<T>(apply: (forms: Map<string, FormProfile>) => T | Promise<T>, write = false, signal?: AbortSignal): Promise<T> {
    const run = (formLibraryQueues.get(this.filePath) ?? Promise.resolve()).then(async () => {
      const latest = await this.readLatest();
      const result = await apply(latest);
      if (write) await this.persist(latest, signal);
      this.custom = latest;
      return result;
    });
    const settled = run.then(() => undefined, () => undefined);
    formLibraryQueues.set(this.filePath, settled);
    try {
      return await run;
    } finally {
      if (formLibraryQueues.get(this.filePath) === settled) formLibraryQueues.delete(this.filePath);
    }
  }

  private findBuiltin(formId: string): FormProfile | undefined {
    return BUILTIN_FORMS.find((f) => f.form_id === formId);
  }

  async list(filter?: { tag?: string; source?: string }): Promise<FormProfile[]> {
    return this.transaction(async (forms) => {
      for (const bundle of await audioReferenceAssets(this.workspaceRoot)) forms.set(bundle.form.form_id, bundle.form);
      const tag = filter?.tag?.toLowerCase();
      return [...BUILTIN_FORMS, ...forms.values()]
        .filter((form) => (!tag || form.tags.some((t) => t.toLowerCase().includes(tag))) &&
          (!filter?.source || form.source === filter.source))
        .map((form) => structuredClone(form));
    });
  }

  async get(formId: string): Promise<FormProfile> {
    const id = typeof formId === 'string' ? formId.trim() : '';
    if (!id) throw new IntegrationError('invalid_input', 'form_id_required', false, 'provide_a_valid_form_id');
    return this.transaction(async (forms) => {
      for (const bundle of await audioReferenceAssets(this.workspaceRoot)) forms.set(bundle.form.form_id, bundle.form);
      const form = forms.get(id) ?? this.findBuiltin(id);
      if (!form) throw new IntegrationError('invalid_input', 'form_not_found', false, 'list_forms_and_choose_a_valid_form_id');
      return structuredClone(form);
    });
  }

  async save(profile: FormProfile, overwrite = false, signal?: AbortSignal): Promise<FormProfile> {
    return this.transaction(async (forms) => {
      await assertReferenceAssetWritable(this.workspaceRoot, 'form', profile.form_id);
      const validated = validateFormProfile({ ...profile, builtin: false });
      if (this.findBuiltin(validated.form_id)) {
        throw new IntegrationError('invalid_input', 'builtin_form_protected', false, 'choose_a_new_custom_form_id');
      }
      if (forms.has(validated.form_id) && !overwrite) {
        throw new IntegrationError('conflict', 'form_exists', false, 'set_overwrite_true_or_use_form_update');
      }
      const stored: FormProfile = {
        ...validated,
        builtin: false,
        source: validated.source === 'builtin' ? 'user_saved' : validated.source,
      };
      forms.set(stored.form_id, stored);
      return structuredClone(stored);
    }, true, signal);
  }

  async update(formId: string, patch: Partial<FormProfile>): Promise<FormProfile> {
    return this.transaction(async (forms) => {
      await assertReferenceAssetWritable(this.workspaceRoot, 'form', formId);
      if (this.findBuiltin(formId)) {
        throw new IntegrationError('invalid_input', 'builtin_form_protected', false, 'save_as_new_custom_form_instead');
      }
      const existing = forms.get(formId);
      if (!existing) throw new IntegrationError('invalid_input', 'form_not_found', false, 'list_forms_and_choose_a_valid_form_id');
      const merged = validateFormProfile({ ...existing, ...patch, form_id: existing.form_id, builtin: false });
      forms.set(formId, merged);
      return structuredClone(merged);
    }, true);
  }

  async delete(formId: string): Promise<{ removed: true; form_id: string }> {
    return this.transaction(async (forms) => {
      await assertReferenceAssetWritable(this.workspaceRoot, 'form', formId);
      if (this.findBuiltin(formId)) {
        throw new IntegrationError('invalid_input', 'builtin_form_protected', false, 'builtin_forms_cannot_be_deleted');
      }
      if (!forms.delete(formId)) {
        throw new IntegrationError('invalid_input', 'form_not_found', false, 'list_forms_and_choose_a_valid_form_id');
      }
      return { removed: true, form_id: formId };
    }, true);
  }
}

export function allocateSectionBars(
  form: FormProfile,
  totalBars: number,
  sectionOverrides?: Record<string, Partial<FormSectionSpec>>,
): AllocatedSection[] {
  if (!Number.isInteger(totalBars) || totalBars < 8 || totalBars > 256) {
    throw new IntegrationError('invalid_input', 'invalid_total_bars', false, 'use_total_bars_between_8_and_256');
  }
  const base = validateFormProfile(form);
  const overrides = new Map<string, Partial<FormSectionSpec>>();
  for (const [key, override] of Object.entries(sectionOverrides ?? {})) {
    const section = base.sections.find((item) => item.id === key) ?? base.sections.find((item) => item.name === key);
    if (!section || !override || typeof override !== 'object' || Array.isArray(override) || overrides.has(section.id)) {
      throw new IntegrationError('invalid_input', 'invalid_section_override', false, 'use_one_override_per_existing_section');
    }
    overrides.set(section.id, override);
  }
  const mergedSpecs = validateFormSections(base.sections.map((section) => ({
    ...section, ...overrides.get(section.id), id: section.id,
  })));

  const n = mergedSpecs.length;
  if (n === 0) {
    throw new IntegrationError('invalid_input', 'form_sections_required');
  }
  if (totalBars < n * 2) {
    throw new IntegrationError(
      'invalid_input',
      'total_bars_too_small_for_form',
      false,
      'increase_total_bars_or_use_compact_form',
    );
  }

  // Exact match shortcut when all specs have explicit bars summing to totalBars
  const allHaveExplicitBars = mergedSpecs.every((s) => typeof s.bars === 'number' && s.bars >= 2);
  const explicitSum = allHaveExplicitBars ? mergedSpecs.reduce((acc, s) => acc + (s.bars ?? 0), 0) : -1;

  let barCounts: number[];
  if (allHaveExplicitBars && explicitSum === totalBars) {
    barCounts = mergedSpecs.map((s) => s.bars!);
  } else {
    // Base-2 floor guarantee + largest-remainder allocation of (totalBars - 2*N)
    const weights = mergedSpecs.map((s) => Math.max(0.01, s.bars_ratio ?? s.bars ?? 4));
    const maxWeight = Math.max(...weights);
    const scaledWeights = weights.map((weight) => weight / maxWeight);
    const totalWeight = scaledWeights.reduce((a, b) => a + b, 0);
    const extraPool = totalBars - n * 2;
    const rawExtras = scaledWeights.map((w) => (w / totalWeight) * extraPool);
    const floorExtras = rawExtras.map((x) => Math.floor(x));
    let remainder = extraPool - floorExtras.reduce((a, b) => a + b, 0);

    const order = rawExtras
      .map((val, idx) => ({ idx, frac: val - floorExtras[idx]!, weight: weights[idx]! }))
      .sort((a, b) => b.frac - a.frac || b.weight - a.weight || a.idx - b.idx);

    for (let i = 0; i < remainder; i += 1) {
      const targetIdx = order[i % order.length]!.idx;
      floorExtras[targetIdx] = (floorExtras[targetIdx] ?? 0) + 1;
    }
    barCounts = floorExtras.map((ex) => 2 + ex);
  }

  let cursor = 0;
  return mergedSpecs.map((spec, idx) => {
    const bars = barCounts[idx]!;
    const start_bar = cursor;
    const end_bar = start_bar + bars;
    cursor = end_bar;
    return {
      ...spec,
      bars,
      start_bar,
      end_bar,
    };
  });
}

const HARMONY_ROLE_CHAINS: Record<string, string[]> = {
  intro: ['Intro', 'Verse'],
  verse: ['Verse', 'Intro'],
  pre_chorus: ['Pre-Chorus', 'Verse', 'Bridge'],
  chorus: ['Chorus', 'Verse'],
  hook: ['Chorus', 'Verse'],
  bridge: ['Bridge', 'Pre-Chorus', 'Verse'],
  breakdown: ['Bridge', 'Verse', 'Intro'],
  solo: ['Chorus', 'Verse', 'Bridge'],
  build: ['Pre-Chorus', 'Bridge', 'Verse'],
  drop: ['Chorus', 'Verse'],
  turnaround: ['Bridge', 'Outro', 'Verse'],
  outro: ['Outro', 'Intro', 'Verse'],
  theme_a: ['Verse', 'Intro', 'Chorus'],
  theme_b: ['Bridge', 'Pre-Chorus', 'Chorus'],
  variation: ['Chorus', 'Verse'],
  custom: ['Verse', 'Chorus'],
};

const HARMONY_SLOT_ALIASES: Record<string, string[]> = {
  hook: ['Chorus', 'Verse'],
  drop: ['Chorus', 'Verse'],
  solo: ['Chorus', 'Verse'],
  groove: ['Verse', 'Intro'],
  theme_a: ['Verse', 'Intro'],
  theme_b: ['Bridge', 'Pre-Chorus', 'Verse'],
  contrast: ['Bridge', 'Pre-Chorus', 'Verse'],
  breakdown: ['Bridge', 'Verse'],
  build: ['Pre-Chorus', 'Verse'],
  coda: ['Outro', 'Verse'],
  pre_chorus: ['Pre-Chorus', 'Verse'],
  'pre-chorus': ['Pre-Chorus', 'Verse'],
};

export function resolveHarmonySlot(
  harmonyProgressions: StyleHarmonyLookup,
  slotName: string,
  role?: SectionRole | string,
): string[] {
  const entries = Object.entries(harmonyProgressions ?? {}).filter(([, v]) => Array.isArray(v) && v.length > 0);
  const findKey = (key: string): string[] | undefined => {
    if (!key) return undefined;
    const exact = harmonyProgressions[key];
    if (Array.isArray(exact) && exact.length > 0) return [...exact];
    const lower = key.toLowerCase();
    const hit = entries.find(([k]) => k.toLowerCase() === lower);
    return hit ? [...hit[1]!] : undefined;
  };

  const candidates: string[] = [];
  if (slotName) {
    candidates.push(slotName);
    const normalizedSlot = slotName.toLowerCase().replace(/\s+/g, '_');
    const aliasChain = HARMONY_SLOT_ALIASES[normalizedSlot] ?? HARMONY_SLOT_ALIASES[slotName.toLowerCase()];
    if (aliasChain) candidates.push(...aliasChain);
  }
  if (role) {
    const roleChain = HARMONY_ROLE_CHAINS[String(role).toLowerCase()];
    if (roleChain) candidates.push(...roleChain);
    candidates.push(String(role));
  }
  candidates.push('Verse', 'Chorus', 'Intro');

  for (const cand of candidates) {
    const found = findKey(cand);
    if (found) return found;
  }
  if (entries.length > 0) return [...entries[0]![1]!];
  return ['I', 'V', 'vi', 'IV'];
}

function cosineSim(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  if (na <= 1e-12 || nb <= 1e-12) return 0;
  return clamp(dot / (Math.sqrt(na) * Math.sqrt(nb)), 0, 1);
}

function normalizeVector(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0));
  if (norm <= 1e-12) return vec.map(() => 0);
  return vec.map((v) => v / norm);
}

function averageVectors(vecs: number[][]): number[] {
  if (vecs.length === 0) return [];
  const dim = vecs[0]!.length;
  const out = new Array<number>(dim).fill(0);
  for (const v of vecs) {
    for (let i = 0; i < dim; i += 1) out[i] = (out[i] ?? 0) + (v[i] ?? 0);
  }
  return out.map((x) => x / vecs.length);
}

function defaultCurveForRole(role: SectionRole): CcExpressionCurve {
  switch (role) {
    case 'intro':
      return 'fade_in';
    case 'pre_chorus':
    case 'build':
      return 'swell';
    case 'chorus':
    case 'hook':
    case 'drop':
    case 'solo':
      return 'peak';
    case 'bridge':
    case 'breakdown':
    case 'theme_b':
      return 'contrast';
    case 'outro':
      return 'fade_out';
    default:
      return 'steady';
  }
}

function defaultTransitionForRole(role: SectionRole, isLast: boolean): TransitionKind {
  if (isLast) return 'cc11_fade';
  switch (role) {
    case 'intro':
      return 'cc11_swell';
    case 'pre_chorus':
    case 'build':
      return 'mute_drop';
    case 'chorus':
    case 'hook':
    case 'drop':
      return 'cymbal_crash';
    case 'bridge':
    case 'breakdown':
      return 'drum_fill';
    default:
      return 'drum_fill';
  }
}

function harmonySlotForRole(role: SectionRole): string {
  switch (role) {
    case 'intro':
      return 'Intro';
    case 'pre_chorus':
    case 'build':
      return 'Pre-Chorus';
    case 'chorus':
    case 'hook':
    case 'drop':
    case 'solo':
      return 'Chorus';
    case 'bridge':
    case 'breakdown':
    case 'theme_b':
      return 'Bridge';
    case 'outro':
      return 'Outro';
    default:
      return 'Verse';
  }
}

export function learnFormFromParsedMidis(
  midis: ParsedMidi[],
  opts: { form_id?: string; name?: string; tags?: string[]; min_confidence?: number } = {},
): LearnedFormResult {
  if (!Array.isArray(midis) || midis.length === 0) {
    throw new IntegrationError('invalid_input', 'at_least_one_midi_required');
  }

  const minConfidence = opts.min_confidence ?? 0.45;
  const degradationFlags: string[] = [];

  // Choose primary reference (longest valid MIDI)
  const primary = [...midis].sort((a, b) => b.total_beats - a.total_beats)[0]!;
  const tl = validateTimeline({
    bpm: Number.isFinite(primary.bpm) && primary.bpm >= 20 && primary.bpm <= 300 ? primary.bpm : 120,
    numerator: primary.numerator || 4,
    denominator: primary.denominator || 4,
  });
  const bpb = beatsPerBar(tl);

  // Detect Rubato / tempo inconsistency or missing valid tempo across input MIDIs
  const bpms = midis.map((m) => m.bpm).filter((b) => Number.isFinite(b) && b > 0);
  if (bpms.length === 0 || !Number.isFinite(primary.bpm) || primary.bpm <= 0) {
    degradationFlags.push('rubato_bar_grid_only');
  } else if (bpms.length > 1) {
    const minBpm = Math.min(...bpms);
    const maxBpm = Math.max(...bpms);
    if (maxBpm - minBpm >= 8) degradationFlags.push('rubato_bar_grid_only');
  }

  type ReferenceNote = Note & { ch: number; is_drums: boolean };
  const allNotes: ReferenceNote[] = [];
  const maxAnalyzedBars = 256;
  let sourceEnd = primary.total_beats;
  let sourceNoteCount = 0;
  for (const track of primary.tracks) {
    for (const n of track.notes) {
      sourceEnd = Math.max(sourceEnd, n.start + n.length);
      sourceNoteCount += 1;
      // Keep one extra bar available for pickup alignment.
      if (n.start >= (maxAnalyzedBars + 1) * bpb) continue;
      const ch = n.channel ?? track.channel ?? 0;
      allNotes.push({ ...n, ch, is_drums: track.is_drums || ch === 9 });
    }
  }

  // Anacrusis (pickup bar) detection on bar 0
  let anacrusisBeats = 0;
  if (sourceNoteCount >= 8) {
    const bar0Notes = allNotes.filter((n) => n.start < bpb);
    const laterBarsCount = Math.max(1, Math.floor(sourceEnd / bpb) - 1);
    const avgLaterBarNotes = (sourceNoteCount - bar0Notes.length) / laterBarsCount;
    if (bar0Notes.length > 0 && bar0Notes.length <= Math.max(3, avgLaterBarNotes * 0.45)) {
      const earliestBar0 = Math.min(...bar0Notes.map((n) => n.start));
      if (earliestBar0 >= bpb * 0.4) {
        anacrusisBeats = round(bpb - earliestBar0, 3);
      }
    }
  }

  const startBar = anacrusisBeats > 0 ? 1 : 0;
  const sourceTotalBars = Math.max(1, Math.ceil(sourceEnd / bpb));
  const totalBars = Math.max(1, Math.min(maxAnalyzedBars, sourceTotalBars - startBar));
  const truncated = sourceTotalBars > startBar + totalBars;
  if (truncated) degradationFlags.push('reference_truncated_at_256_bars');

  const barDensities: number[] = [];
  const barSoundingNotes: number[] = [];
  const barMeanVelocities: number[] = [];
  const barActiveChannels: number[] = [];
  const barPitchClasses: number[][] = [];
  const barFeatureVecs: number[][] = [];
  const activeChannelSet = new Set<number>();
  const barBuckets: ReferenceNote[][] = Array.from({ length: totalBars }, () => []);
  const soundingBuckets: Array<Array<{ note: ReferenceNote; overlap: number }>> = Array.from({ length: totalBars }, () => []);
  for (const note of allNotes) {
    const start = note.start - startBar * bpb;
    const end = Math.min(totalBars * bpb, start + note.length);
    if (start >= end || end <= 0) continue;
    activeChannelSet.add(note.ch);
    const onsetBar = Math.floor(start / bpb);
    if (onsetBar >= 0) barBuckets[onsetBar]!.push(note);
    for (let bar = Math.max(0, onsetBar); bar < Math.ceil(end / bpb); bar += 1) {
      const overlap = Math.min(end, (bar + 1) * bpb) - Math.max(start, bar * bpb);
      if (overlap > 0) soundingBuckets[bar]!.push({ note, overlap });
    }
  }
  const singleTrackMode = activeChannelSet.size <= 1 || primary.tracks.length <= 1;
  if (singleTrackMode) degradationFlags.push('single_track_enhanced_features');

  const maxDensity = Math.max(1, ...barBuckets.map((b) => b.length));

  for (let b = 0; b < totalBars; b += 1) {
    const bn = barBuckets[b]!;
    const density = bn.length;
    barDensities.push(density);

    const sounding = soundingBuckets[b]!;
    barSoundingNotes.push(sounding.length);
    const totalOverlap = sounding.reduce((sum, event) => sum + event.overlap, 0);
    const meanVel = totalOverlap > 0
      ? sounding.reduce((sum, { note, overlap }) => sum + note.velocity * overlap, 0) / totalOverlap
      : 0;
    barMeanVelocities.push(round(meanVel, 1));

    const chSet = new Set<number>();
    const chMask = new Array<number>(16).fill(0);
    const pc = new Array<number>(12).fill(0);
    let pitchSum = 0;
    let pitchedCount = 0;

    // Single-track enhanced descriptors
    const rhythmBins = new Array<number>(8).fill(0);
    let lowReg = 0;
    let midReg = 0;
    let highReg = 0;

    for (const { note: n, overlap } of sounding) {
      const ch = clamp(Math.round(n.ch), 0, 15);
      chSet.add(ch);
      chMask[ch] = 1;
      if (!n.is_drums) {
        pc[((Math.round(n.pitch) % 12) + 12) % 12] += overlap;
        pitchSum += n.pitch * overlap;
        pitchedCount += overlap;
        if (n.pitch < 52) lowReg += 1;
        else if (n.pitch < 72) midReg += 1;
        else highReg += 1;
      }
    }
    for (const n of bn) {
      const posInBar = ((n.start % bpb) + bpb) % bpb;
      const bin = Math.min(7, Math.floor((posInBar / bpb) * 8));
      rhythmBins[bin] = (rhythmBins[bin] ?? 0) + 1;
    }

    barActiveChannels.push(chSet.size);
    const pcNorm = normalizeVector(pc);
    barPitchClasses.push(pcNorm);

    const normDensity = density / maxDensity;
    const normVel = meanVel / 127;
    const normCentroid = pitchedCount > 0 ? pitchSum / pitchedCount / 127 : 0;

    // Assemble feature vector (with single-track augmentation when activeChannels <= 1)
    const baseVec: number[] = [
      ...chMask.map((v) => v * 0.85),
      normDensity * 1.4,
      normVel * 1.1,
      normCentroid * 1.2,
      ...pcNorm.map((v) => v * 1.3),
    ];

    if (singleTrackMode) {
      const rhythmNorm = normalizeVector(rhythmBins);
      const regTotal = Math.max(1, lowReg + midReg + highReg);
      const prevPc = b > 0 ? barPitchClasses[b - 1]! : pcNorm;
      const pcShift = pcNorm.some(Boolean) && prevPc.some(Boolean) ? 1 - cosineSim(pcNorm, prevPc) : 0;
      baseVec.push(
        ...rhythmNorm.map((v) => v * 1.25),
        (lowReg / regTotal) * 1.1,
        (midReg / regTotal) * 1.1,
        (highReg / regTotal) * 1.1,
        pcShift * 1.2,
      );
    }

    barFeatureVecs.push(baseVec);
  }

  const measuredBarSummary: MeasuredBarSummary = {
    evidence_layer: 'fact',
    total_bars: totalBars,
    beats_per_bar: round(bpb, 3),
    meter: { numerator: tl.numerator, denominator: tl.denominator },
    active_channels: activeChannelSet.size,
    bar_densities: barDensities,
    bar_sounding_notes: barSoundingNotes,
    coverage: { source_total_bars: sourceTotalBars, start_bar: startBar, end_bar: startBar + totalBars, truncated },
    bar_mean_velocities: barMeanVelocities,
    bar_active_channels: barActiveChannels,
  };

  const formId = opts.form_id?.trim() || 'learned.midi_form';
  const formName = opts.name?.trim() || 'Learned MIDI Form';

  // Short-piece degradation (< 8 bars cannot be reliably segmented)
  if (totalBars < 8) {
    degradationFlags.push('too_short_for_segmentation');
    const singleBars = Math.max(2, totalBars);
    const lowProfile: FormProfile = {
      form_id: formId,
      name: formName,
      source: 'learned_midi',
      builtin: false,
      tags: [...new Set([...(opts.tags ?? []), 'learned', 'low-confidence'])],
      default_total_bars: clamp(singleBars, 8, 256),
      anchor_section_id: 'section_1',
      evidence_layer: 'heuristic',
      boundary_confidences: [],
      degradation_flags: degradationFlags,
      sections: [
        {
          id: 'section_1',
          name: 'Section 1',
          role: 'custom',
          bars: singleBars,
          bars_ratio: singleBars,
          energy_target: 0.55,
          density_target: 0.55,
          harmony_slot: 'Verse',
          active_roles: ['drums', 'bass', 'harmony', 'lead'],
          transition_out: 'none',
          cc_expression_curve: 'steady',
        },
      ],
    };
    return {
      profile: lowProfile,
      overall_confidence: 0.15,
      confidence_level: 'heuristic_low_confidence',
      boundary_confidences: [],
      anacrusis_beats: anacrusisBeats,
      degradation_flags: degradationFlags,
      evidence_layer: 'heuristic',
      measured_bar_summary: measuredBarSummary,
    };
  }

  // Compute Self-Similarity Matrix (SSM)
  const ssm: number[][] = Array.from({ length: totalBars }, () => new Array<number>(totalBars).fill(0));
  for (let i = 0; i < totalBars; i += 1) {
    ssm[i]![i] = barSoundingNotes[i] ? 1 : 0;
    for (let j = i + 1; j < totalBars; j += 1) {
      const sim = cosineSim(barFeatureVecs[i]!, barFeatureVecs[j]!);
      ssm[i]![j] = sim;
      ssm[j]![i] = sim;
    }
  }

  // Foote Checkerboard Novelty Curve
  const kernelHalf = totalBars <= 16 ? 2 : 4;
  const minSectionBars = totalBars <= 16 ? 2 : 4;
  const novelty = new Array<number>(totalBars).fill(0);

  for (let b = minSectionBars; b <= totalBars - minSectionBars; b += 1) {
    const L = Math.min(kernelHalf, b, totalBars - b);
    const minEvidence = Math.ceil(L / 2);
    if (barSoundingNotes.slice(b - L, b).filter(Boolean).length < minEvidence ||
        barSoundingNotes.slice(b, b + L).filter(Boolean).length < minEvidence) continue;
    let sameSum = 0;
    let crossSum = 0;
    let sameCnt = 0;
    let crossCnt = 0;

    for (let di = -L; di < L; di += 1) {
      if (!barSoundingNotes[b + di]) continue;
      for (let dj = -L; dj < L; dj += 1) {
        if (!barSoundingNotes[b + dj]) continue;
        const val = ssm[b + di]![b + dj]!;
        const sameSide = (di < 0 && dj < 0) || (di >= 0 && dj >= 0);
        if (sameSide) {
          sameSum += val;
          sameCnt += 1;
        } else {
          crossSum += val;
          crossCnt += 1;
        }
      }
    }
    const rawNov = Math.max(0, sameSum / Math.max(1, sameCnt) - crossSum / Math.max(1, crossCnt));
    // Gentle phrase-grid preference for 4/8-bar boundaries
    const gridWeight = b % 8 === 0 ? 1.15 : b % 4 === 0 ? 1.08 : 0.92;
    novelty[b] = rawNov * gridWeight;
  }

  const maxNovelty = Math.max(...novelty);
  const nonZeroNov = novelty.filter((v) => v > 0);
  const meanNovelty = nonZeroNov.length ? nonZeroNov.reduce((a, b) => a + b, 0) / nonZeroNov.length : 0;

  // Pick local peaks above dynamic threshold
  const rawThreshold = Math.max(0.06, meanNovelty + (maxNovelty - meanNovelty) * 0.35);
  const candidatePeaks: Array<{ bar: number; score: number }> = [];
  for (let b = minSectionBars; b <= totalBars - minSectionBars; b += 1) {
    const cur = novelty[b]!;
    if (cur < rawThreshold) continue;
    const prev = novelty[b - 1] ?? 0;
    const next = novelty[b + 1] ?? 0;
    if (cur >= prev && cur >= next) {
      candidatePeaks.push({ bar: b, score: cur });
    }
  }

  // Greedy non-maximum suppression enforcing minSectionBars and <= 12 total sections (<= 11 boundaries)
  candidatePeaks.sort((a, b) => b.score - a.score || a.bar - b.bar);
  const selectedPeaks: Array<{ bar: number; score: number }> = [];
  for (const peak of candidatePeaks) {
    if (selectedPeaks.length >= 11) break;
    if (selectedPeaks.some((s) => Math.abs(s.bar - peak.bar) < minSectionBars)) continue;
    selectedPeaks.push(peak);
  }
  selectedPeaks.sort((a, b) => a.bar - b.bar);

  const boundaries = [0, ...selectedPeaks.map((p) => p.bar), totalBars];
  const boundaryConfidences = selectedPeaks.map((p) => {
    // Map raw Foote novelty contrast (~0.05..0.55) cleanly into 0..1 confidence
    return round(clamp(p.score / 0.35, 0.05, 0.99), 3);
  });

  // Compute per-segment descriptors & energy
  interface RawSeg {
    start_bar: number;
    end_bar: number;
    bars: number;
    vec: number[];
    energy: number;
    density: number;
    avgChannels: number;
  }

  const rawSegs: RawSeg[] = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start_bar = boundaries[i]!;
    const end_bar = boundaries[i + 1]!;
    const sliceVecs = barFeatureVecs.slice(start_bar, end_bar);
    const sliceDens = barDensities.slice(start_bar, end_bar);
    const sliceVels = barMeanVelocities.slice(start_bar, end_bar);
    const sliceChs = barActiveChannels.slice(start_bar, end_bar);

    const avgDens = sliceDens.reduce((a, b) => a + b, 0) / Math.max(1, sliceDens.length);
    const avgVel = sliceVels.reduce((a, b) => a + b, 0) / Math.max(1, sliceVels.length);
    const avgCh = sliceChs.reduce((a, b) => a + b, 0) / Math.max(1, sliceChs.length);
    const normDens = avgDens / maxDensity;
    const energy = clamp(0.45 * normDens + 0.35 * (avgVel / 127) + 0.20 * (avgCh / Math.max(1, activeChannelSet.size)), 0.15, 0.98);

    rawSegs.push({
      start_bar,
      end_bar,
      bars: end_bar - start_bar,
      vec: averageVectors(sliceVecs),
      energy: round(energy, 2),
      density: round(clamp(normDens, 0.15, 0.98), 2),
      avgChannels: avgCh,
    });
  }

  // Cluster segments by cosine similarity to identify recurring sections (relation_to)
  const clusterIds: number[] = [];
  const clusterReps: number[][] = [];
  const clusterFirstIdx: number[] = [];
  for (let i = 0; i < rawSegs.length; i += 1) {
    const seg = rawSegs[i]!;
    let bestCluster = -1;
    let bestSim = -1;
    for (let c = 0; c < clusterReps.length; c += 1) {
      const sim = cosineSim(seg.vec, clusterReps[c]!);
      if (sim > bestSim) {
        bestSim = sim;
        bestCluster = c;
      }
    }
    if (bestCluster >= 0 && bestSim >= 0.78) {
      clusterIds.push(bestCluster);
    } else {
      clusterIds.push(clusterReps.length);
      clusterReps.push(seg.vec);
      clusterFirstIdx.push(i);
    }
  }

  // Infer roles heuristically from position, energy ranking, and recurrence
  const sortedByEnergy = rawSegs.map((s, idx) => ({ idx, energy: s.energy })).sort((a, b) => b.energy - a.energy);
  const peakIdx = sortedByEnergy[0]?.idx ?? 0;
  const maxEnergy = sortedByEnergy[0]?.energy ?? 0.5;
  const minEnergy = sortedByEnergy[sortedByEnergy.length - 1]?.energy ?? 0.5;
  const energySpan = maxEnergy - minEnergy;

  const clusterCounts = new Map<number, number>();
  for (const cid of clusterIds) clusterCounts.set(cid, (clusterCounts.get(cid) ?? 0) + 1);

  const labelCounters = new Map<string, number>();
  const nextLabel = (base: string): { id: string; name: string } => {
    const cnt = (labelCounters.get(base) ?? 0) + 1;
    labelCounters.set(base, cnt);
    const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    return {
      id: cnt === 1 && (base === 'Intro' || base === 'Outro' || base === 'Bridge') ? slug : `${slug}_${cnt}`,
      name: cnt === 1 && (base === 'Intro' || base === 'Outro' || base === 'Bridge') ? base : `${base} ${cnt}`,
    };
  };

  const sectionSpecs: FormSectionSpec[] = [];
  for (let i = 0; i < rawSegs.length; i += 1) {
    const seg = rawSegs[i]!;
    const cid = clusterIds[i]!;
    const firstIdx = clusterFirstIdx[cid]!;
    const isRepeat = firstIdx !== i;
    const isFirst = i === 0;
    const isLast = i === rawSegs.length - 1;

    let role: SectionRole;
    let labelBase: string;
    if (rawSegs.length === 1) {
      role = 'custom';
      labelBase = 'Section';
    } else if (isRepeat) {
      const src = sectionSpecs[firstIdx]!;
      role = src.role;
      labelBase = src.name.replace(/\s+\d+$/, '');
    } else if (isFirst && seg.energy <= minEnergy + energySpan * 0.35 && seg.bars <= 8 && rawSegs.length >= 3) {
      role = 'intro';
      labelBase = 'Intro';
    } else if (isLast && seg.energy <= minEnergy + energySpan * 0.35 && seg.bars <= 8 && rawSegs.length >= 3) {
      role = 'outro';
      labelBase = 'Outro';
    } else if (i === peakIdx || seg.energy >= maxEnergy - energySpan * 0.2) {
      role = (clusterCounts.get(cid) ?? 1) >= 2 ? 'chorus' : 'theme_b';
      labelBase = role === 'chorus' ? 'Chorus' : 'Contrast B';
    } else if ((clusterCounts.get(cid) ?? 1) >= 2) {
      role = singleTrackMode ? 'theme_a' : 'verse';
      labelBase = singleTrackMode ? 'Theme A' : 'Verse';
    } else {
      role = 'bridge';
      labelBase = 'Bridge';
    }

    const { id, name } = nextLabel(labelBase);
    const activeRoles =
      seg.energy < 0.42
        ? ['harmony', 'strings']
        : seg.energy < 0.72
          ? ['drums', 'bass', 'harmony', 'lead']
          : ['drums', 'bass', 'harmony', 'strings', 'lead'];

    const spec: FormSectionSpec = {
      id,
      name,
      role,
      bars: seg.bars,
      bars_ratio: seg.bars,
      energy_target: seg.energy,
      density_target: seg.density,
      harmony_slot: harmonySlotForRole(role),
      active_roles: singleTrackMode ? ['harmony', 'lead'] : activeRoles,
      transition_out: defaultTransitionForRole(role, isLast),
      cc_expression_curve: defaultCurveForRole(role),
      ...(isRepeat
        ? {
            relation_to: {
              source_section_id: sectionSpecs[firstIdx]!.id,
              variation_hint: 'learned_recurring_section_with_natural_variation',
            },
          }
        : {}),
    };
    sectionSpecs.push(spec);
  }

  // Compute overall confidence from boundary contrast + inter-segment distinctiveness
  let overallConfidence = 0;
  if (boundaryConfidences.length === 0) {
    degradationFlags.push('no_significant_section_boundaries');
    overallConfidence = round(clamp(maxNovelty * 1.2, 0.05, 0.35), 3);
  } else {
    const avgBoundaryConf = boundaryConfidences.reduce((a, b) => a + b, 0) / boundaryConfidences.length;
    const distinctiveness = clamp(energySpan * 1.1 + (clusterReps.length > 1 ? 0.2 : 0), 0, 1);
    overallConfidence = round(clamp(avgBoundaryConf * 0.75 + distinctiveness * 0.25, 0.05, 0.98), 3);
  }

  const enoughSoundingBars = barSoundingNotes.filter(Boolean).length >= Math.max(4, Math.ceil(totalBars / 2));
  if (!enoughSoundingBars) degradationFlags.push('insufficient_sounding_bars');
  const confidenceLevel: 'heuristic_confident' | 'heuristic_low_confidence' =
    !truncated && enoughSoundingBars && overallConfidence >= minConfidence && sectionSpecs.length >= 2
      ? 'heuristic_confident'
      : 'heuristic_low_confidence';

  if (confidenceLevel === 'heuristic_low_confidence' && !degradationFlags.includes('low_segmentation_confidence')) {
    degradationFlags.push('low_segmentation_confidence');
  }

  const anchorSpec = sectionSpecs[peakIdx] ?? sectionSpecs[0]!;
  const profile = validateFormProfile({
    form_id: formId,
    name: formName,
    source: 'learned_midi',
    builtin: false,
    tags: [...new Set([...(opts.tags ?? []), 'learned', confidenceLevel === 'heuristic_confident' ? 'segmented' : 'low-confidence'])],
    default_total_bars: clamp(totalBars, 8, 256),
    anchor_section_id: anchorSpec.id,
    sections: sectionSpecs,
    evidence_layer: 'heuristic',
    boundary_confidences: boundaryConfidences,
    degradation_flags: degradationFlags,
  });

  return {
    profile,
    overall_confidence: overallConfidence,
    confidence_level: confidenceLevel,
    boundary_confidences: boundaryConfidences,
    anacrusis_beats: anacrusisBeats,
    degradation_flags: degradationFlags,
    evidence_layer: 'heuristic',
    measured_bar_summary: measuredBarSummary,
  };
}

export function learnFormFromMidiBuffers(
  buffers: Buffer[],
  opts: { form_id?: string; name?: string; tags?: string[]; min_confidence?: number } = {},
): LearnedFormResult {
  const midis = buffers.map((b) => parseMidiBuffer(b));
  return learnFormFromParsedMidis(midis, opts);
}
