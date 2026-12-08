import { z } from 'zod';
import { IntegrationError } from './contracts.js';

export const ACCOMPANIMENT_ROLES = ['drums', 'bass', 'harmony'] as const;
export const ARRANGER_TRACK_ROLES = [...ACCOMPANIMENT_ROLES, 'strings', 'lead'] as const;
export type ArrangerTrackRole = typeof ARRANGER_TRACK_ROLES[number];

const midiNumber = z.number().int().min(0).max(127);
const pitchRange = z.tuple([midiNumber, midiNumber]).refine(([min, max]) => min <= max);
const meterId = (meter: Meter) => `${meter.numerator}/${meter.denominator}`;
const identifier = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const assetIdentifier = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/);
const supports = z.array(z.union([assetIdentifier, z.literal('*')])).min(1);
export const arrangerMeterSchema = z.object({
  numerator: z.number().int().min(1).max(32),
  denominator: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8), z.literal(16), z.literal(32)]),
}).strict();

export type Meter = { numerator: number; denominator: number };
export const STEPS_PER_BEAT = 4;
export const quarterBeatsPerBar = (meter: Meter) => meter.numerator * (4 / meter.denominator);
export const stepsInBar = (meter: Meter) => Math.round(quarterBeatsPerBar(meter) * STEPS_PER_BEAT);
export const supportsMeter = (meters: readonly Meter[], meter: Meter) =>
  !meters.length || meters.some((entry) => meterId(entry) === meterId(meter));
export const matchesArrangerFilter = (ids: readonly string[], id: string) => ids.includes(id) || ids.includes('*');

const gridStep = z.number().int().nonnegative();
const onsetSteps = z.array(gridStep).min(1)
  .refine((steps) => steps.every((step, index) => index === 0 || step > steps[index - 1]!));
const notePattern = z.object({
  onset_steps: onsetSteps.optional(),
  gate: z.number().gt(0).max(1).optional(),
  velocity: midiNumber.min(1).optional(),
  pitch_range: pitchRange.optional(),
  chord_degrees: z.array(z.number().int().min(0).max(11)).min(1).optional(),
});
const harmony = notePattern.extend({
  mode: z.enum(['fingerpick_arp', 'strum_groove', 'block_comp', 'sustained_pad', 'ostinato_pulse', 'orchestral_spread', 'tacet']),
  pitch_range: pitchRange.refine(([min]) => min >= 55).optional(),
}).strict();
const bass = notePattern.extend({
  mode: z.enum(['root_pedal', 'root_fifth', 'folk_alternating', 'walking_stepwise', 'cello_legato', 'grid_pattern', 'tacet']),
}).strict();
const drums = z.object({
  mode: z.enum(['tacet', 'folk_light_perc', 'orchestral_perc', 'pattern_grid']),
  velocity: midiNumber.min(1).optional(),
  hits: z.array(z.object({ step: gridStep, pitch: midiNumber, velocity: midiNumber.min(1) }).strict()).min(1).optional(),
  fill_every_bars: z.number().int().positive().optional(),
}).strict().refine((pattern) => pattern.mode !== 'pattern_grid' || Boolean(pattern.hits?.length));
const glue = z.object({
  bed_mode: z.enum(['guide_tones', 'sustained_pad', 'arp_shimmer', 'none']),
  response_mode: z.enum(['swung_call_response', 'lyrical_counter_fill', 'rhythmic_echo', 'none']),
  pickup_mode: z.enum(['chromatic_approach', 'diatonic_swell', 'none']),
  chord_degrees: notePattern.shape.chord_degrees,
  onset_steps: notePattern.shape.onset_steps,
  expression: z.tuple([midiNumber, midiNumber, midiNumber])
    .refine(([start, peak, end]) => peak >= Math.max(start, end)).optional(),
}).strict();

const tier = z.object({ harmony, bass, drums }).strict();
export type PatternTier = z.infer<typeof tier>;
export type EnergyTier = 'low' | 'mid' | 'high';
const unique = <T>(values: T[]) => new Set(values).size === values.length;
const patternSpec = z.object({
  schema_version: z.literal(1),
  arranger_id: assetIdentifier.refine((id) => id !== 'generic'),
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  tags: z.array(z.string().trim().min(1)),
  source: z.enum(['builtin', 'learned_midi', 'user_saved']),
  builtin: z.boolean(),
  supported_styles: supports,
  supported_forms: supports,
  supported_meters: z.array(arrangerMeterSchema).default([]),
  glue_roles: z.array(identifier).min(1)
    .refine((roles) => unique(roles) && roles.every((role) => ![...ACCOMPANIMENT_ROLES, 'lead'].includes(role)))
    .default(['strings']),
  glue_pitch_range: pitchRange.default([57, 72]),
  glue_cc_controllers: z.array(midiNumber).refine(unique).default([11]),
  energy_tiers: z.object({ low_max: z.number().gt(0), mid_max: z.number().lt(1) }).strict()
    .refine(({ low_max, mid_max }) => low_max < mid_max),
  accompaniment: z.object({ low: tier, mid: tier, high: tier }).strict(),
  glue,
}).strict().superRefine((spec, ctx) => {
  if (spec.builtin !== (spec.source === 'builtin')) {
    ctx.addIssue({ code: 'custom', path: ['source'], message: 'builtin_source_mismatch' });
  }
  if (!unique(spec.supported_meters.map(meterId))) {
    ctx.addIssue({ code: 'custom', path: ['supported_meters'], message: 'duplicate_meter' });
  }
  // With unrestricted meters, authored steps are clipped to each actual bar.
  const limit = spec.supported_meters.length ? Math.min(...spec.supported_meters.map(stepsInBar)) : stepsInBar({ numerator: 32, denominator: 1 });
  const check = (steps: number[] | undefined, path: string[]) => {
    if (steps && steps.some((step) => step >= limit)) {
      ctx.addIssue({ code: 'custom', path, message: 'step_outside_supported_bar' });
    }
  };
  for (const energy of ['low', 'mid', 'high'] as const) {
    const pattern = spec.accompaniment[energy];
    check(pattern.harmony.onset_steps, ['accompaniment', energy, 'harmony', 'onset_steps']);
    check(pattern.bass.onset_steps, ['accompaniment', energy, 'bass', 'onset_steps']);
    check(pattern.drums.hits?.map((hit) => hit.step), ['accompaniment', energy, 'drums', 'hits']);
  }
  check(spec.glue.onset_steps, ['glue', 'onset_steps']);
});

export type ArrangerPatternSpec = z.infer<typeof patternSpec>;

export function validateArrangerPatternSpec(input: unknown): ArrangerPatternSpec {
  const result = patternSpec.safeParse(input);
  if (!result.success) {
    throw new IntegrationError('invalid_input', 'invalid_arranger_pattern_spec', false, 'check_arranger_pattern_fields',
      result.error.issues.map(({ path, code, message }) => ({ path, code, message })));
  }
  return result.data;
}
