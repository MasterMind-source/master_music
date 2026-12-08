import { z } from 'zod';
import { IntegrationError } from './contracts.js';

const id = z.string().trim().min(1);
export const harmonyModes = ['keep', 'colorize', 'reharmonize'] as const;
export const recipeMixPresets = ['v32_glued', 'dry_lofi', 'wide_cinematic', 'live_jazz'] as const;
const layers = z.object({
  drums_groove: id, bass: id, harmony_comping: id, strings_pad: id, lead_phrasing: id,
}).strict();
const mix = z.object({
  preset: z.enum(recipeMixPresets), balance_from_bundle_id: id.optional(),
  calibrate_band: z.boolean().optional(), reverb_scale: z.number().finite().min(0).max(4).optional(),
  width_scale: z.number().finite().min(0).max(2).optional(),
}).strict();
const binding = z.union([id, z.object({ sound_id: id, preset_id: id.optional() }).strict()]);
const sounds = z.object({
  drums: binding.optional(), bass: binding.optional(), harmony: binding.optional(),
  strings: binding.optional(), lead: binding.optional(),
}).strict();
export const recipeSkeletonSchema = z.object({
  key: id,
  sections: z.array(z.object({
    section_id: id, start_bar: z.number().int().min(0).max(255), end_bar: z.number().int().min(1).max(256),
    chords: z.array(id).min(1).max(256),
  }).strict()).min(1).max(256),
}).strict().refine(({ sections }) => new Set(sections.map(({ section_id }) => section_id)).size === sections.length &&
  sections.every((section, index) => section.start_bar === (sections[index - 1]?.end_bar ?? 0) &&
    section.end_bar - section.start_bar === section.chords.length), 'expected_one_chord_entry_per_bar');
export const styleRecipeSchema = z.object({
  form_layer: z.object({ form_id: id }).strict(),
  harmony_layer: z.object({ style_id: id, reharmonize_mode: z.enum(harmonyModes).optional() }).strict(),
  arrangement_layers: layers,
  instrument_layer: z.object({ pack_id: id.optional(), role_sound_overrides: sounds.optional() }).strict(),
  mix_layer: mix,
  section_overrides: z.record(id, z.object({
    style_id: id.optional(), reharmonize_mode: z.enum(harmonyModes).optional(),
    arrangement_layers: layers.partial().optional(), mix_layer: mix.pick({ width_scale: true }).optional(),
  }).strict()).optional(),
}).strict();

export type StyleRecipe = z.infer<typeof styleRecipeSchema>;

export function validateStyleRecipe(value: unknown): StyleRecipe {
  const parsed = styleRecipeSchema.safeParse(value);
  if (!parsed.success) {
    throw new IntegrationError('invalid_input', 'invalid_style_recipe', false, undefined, { issues: parsed.error.issues });
  }
  return parsed.data;
}

export function resolveRecipeSection(recipe: StyleRecipe, sectionId: string) {
  const override = Object.hasOwn(recipe.section_overrides ?? {}, sectionId) ? recipe.section_overrides![sectionId] : undefined;
  return {
    style_id: override?.style_id ?? recipe.harmony_layer.style_id,
    reharmonize_mode: override?.reharmonize_mode ?? recipe.harmony_layer.reharmonize_mode ?? 'keep',
    arrangement_layers: { ...recipe.arrangement_layers, ...override?.arrangement_layers },
    mix_layer: { ...recipe.mix_layer, ...override?.mix_layer },
  };
}
