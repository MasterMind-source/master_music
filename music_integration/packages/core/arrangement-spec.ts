import { z } from 'zod';
import { V43_GROOVE_FEELS } from './arrangement-seam-core.js';
import type { AccompanimentTrack, ArrangementRecipe, ArrangerDescriptor } from './arranger-engine.js';
import {
  grooveProviders, instrumentRealizers, resolveSoundboxBalancePolicy, resolveTasteProfile,
  soundboxRoleBalance, soundboxRoleBalanceSchema,
} from './arrangement-seams.js';
import type { GrooveAndHarmonyProvider, SoundboxBalancePolicy, TasteProfile } from './arrangement-seams.js';
import type { GrooveGrid, SectionContext } from './arrangement-seams.js';
import { IntegrationError } from './contracts.js';
import type { Note } from './contracts.js';
import { parseChordSymbol } from './music-transforms.js';
import type { StyleBlueprint } from './style-engine.js';
import { quarterBeatsPerBar } from './arranger-pattern-spec.js';
import { leadRests, trimBedCollisions } from './arranger-phrasing.js';
import { listArrangementPresets, mandopopPianoBalladRealizer, multiStyleGrooveProvider, registerBuiltinIdiomSeams, resolveArrangementPreset } from './idiom-realizers.js';
import type { StyleRecipe } from './style-recipe.js';
import { compilePatternArranger, separateHarmonyRegister } from './arranger-patterns.js';
import { validateArrangerPatternSpec, type ArrangerPatternSpec } from './arranger-pattern-spec.js';
import { resolveRecipeSection, styleRecipeSchema, validateStyleRecipe } from './style-recipe.js';

registerBuiltinIdiomSeams();

const id = z.string().min(1);
const bar = z.number().int().nonnegative();
const midiPitch = z.number().int().min(0).max(127);
const pitchCorridor = z.tuple([midiPitch, midiPitch]).refine(([min, max]) => min <= max);
const increasing = (values: readonly number[]) => values.every((value, index) => !index || value > values[index - 1]!);
export const grooveGridSchema = z.object({
  beats_per_bar: z.number().finite().positive(),
  steps_per_beat: z.number().int().positive(),
  steps_per_bar: z.number().int().positive(),
  accent_steps: z.array(bar),
  swing_ratio: z.number().finite(),
  prioritize_extensions: z.boolean().optional(),
  feel: z.enum(['jazz_swing', 'modern_groove', ...V43_GROOVE_FEELS]).optional(),
  primary_accents: z.array(bar).min(1),
  secondary_accents: z.array(bar),
  harmonic_change_beats: z.array(z.number().finite().nonnegative()).min(1),
  phrase_breath_bars: z.array(bar),
}).strict().refine((grid) => {
  const accents = [...grid.primary_accents, ...grid.secondary_accents].sort((a, b) => a - b);
  return Math.abs(grid.steps_per_bar - grid.steps_per_beat * grid.beats_per_bar) < 1e-8 &&
    grid.primary_accents[0] === 0 && increasing(grid.primary_accents) && increasing(grid.secondary_accents) &&
    increasing(accents) && accents.at(-1)! < grid.steps_per_bar &&
    grid.accent_steps.length === accents.length && grid.accent_steps.every((step, index) => step === accents[index]) &&
    grid.harmonic_change_beats[0] === 0 && increasing(grid.harmonic_change_beats) &&
    grid.harmonic_change_beats.at(-1)! < grid.beats_per_bar && increasing(grid.phrase_breath_bars);
}, 'invalid_groove_grid');

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const jsonValue: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(), z.array(jsonValue), z.record(jsonValue),
]));

const sectionPlanSchema = z.object({
  section_id: id,
  name: id,
  role: id,
  start_bar: bar,
  end_bar: bar,
  functional_layers: z.object({
    foreground: z.array(id).max(1),
    midground: z.array(id),
    background: z.array(id),
    foundation: z.array(id),
  }).strict(),
  max_active_layers: z.number().int().nonnegative(),
  effective_active_roles: z.array(id),
  groove_grid: grooveGridSchema,
}).strict();

export const arrangementSpecSchema = z.object({
  schema_version: z.literal(1),
  policy_id: id,
  taste_profile_id: id,
  arrangement_preset: id.optional(),
  groove_provider_id: id,
  realizer_ids: z.record(id, id),
  section_realizer_overrides: z.record(id, z.record(id, id)).optional(),
  groove_grid: grooveGridSchema,
  soundbox_budget: z.record(id, soundboxRoleBalanceSchema.extend({ pitch_corridor: pitchCorridor })),
  section_plans: z.array(sectionPlanSchema).min(1),
  motif_seed: z.record(jsonValue).optional(),
  style_recipe: styleRecipeSchema.optional(),
  pattern_arrangers: z.record(z.unknown().transform((value) => validateArrangerPatternSpec(value))).optional(),
}).strict().superRefine((spec, ctx) => {
  const issue = (path: Array<string | number>, message: string) => ctx.addIssue({ code: 'custom', path, message });
  for (const [id, pattern] of Object.entries(spec.pattern_arrangers ?? {})) {
    if (id !== pattern.arranger_id) issue(['pattern_arrangers', id], 'pattern_arranger_id_mismatch');
  }
  if (spec.soundbox_budget.lead && spec.soundbox_budget.lead.target_relative_rms_db !== 0) {
    issue(['soundbox_budget', 'lead'], 'invalid_lead_reference');
  }
  for (const role of Object.keys(spec.realizer_ids)) {
    if (!Object.hasOwn(spec.soundbox_budget, role)) issue(['realizer_ids', role], 'unbudgeted_realizer_role');
  }
  const sectionsById = new Set(spec.section_plans.map((section) => section.section_id));
  for (const [sectionId, overrides] of Object.entries(spec.section_realizer_overrides ?? {})) {
    if (!sectionsById.has(sectionId)) issue(['section_realizer_overrides', sectionId], 'unknown_override_section');
    for (const [role, realizerId] of Object.entries(overrides)) {
      if (!Object.hasOwn(spec.soundbox_budget, role)) issue(['section_realizer_overrides', sectionId, role], 'unbudgeted_override_role');
      try {
        if (!spec.pattern_arrangers?.[realizerId] && !instrumentRealizers.get(realizerId).supported_roles.includes(role)) {
          issue(['section_realizer_overrides', sectionId, role], 'override_realizer_role_unsupported');
        }
      } catch {
        issue(['section_realizer_overrides', sectionId, role], 'unknown_override_realizer');
      }
    }
  }
  let endBar = 0;
  const ids = new Set<string>();
  for (const [index, section] of spec.section_plans.entries()) {
    const path = ['section_plans', index];
    const layers = Object.values(section.functional_layers).flat();
    const uniqueLayers = new Set(layers);
    const effective = new Set(section.effective_active_roles);
    if (section.start_bar !== endBar || section.end_bar <= section.start_bar || ids.has(section.section_id)) {
      issue(path, 'invalid_section_sequence');
    }
    if (uniqueLayers.size !== layers.length || layers.some((role) => !Object.hasOwn(spec.soundbox_budget, role)) ||
      effective.size !== section.effective_active_roles.length || [...effective].some((role) => !uniqueLayers.has(role)) ||
      effective.size > section.max_active_layers || section.max_active_layers > layers.length) {
      issue(path, 'invalid_subtractive_layers');
    }
    if (section.groove_grid.beats_per_bar !== spec.groove_grid.beats_per_bar ||
        section.groove_grid.steps_per_bar !== spec.groove_grid.steps_per_bar) {
      issue([...path, 'groove_grid'], 'inconsistent_section_meter');
    }
    endBar = section.end_bar;
    ids.add(section.section_id);
  }
});

export type ArrangementSpec = z.infer<typeof arrangementSpecSchema>;

export function validateArrangementSpec(spec: unknown): ArrangementSpec {
  const parsed = arrangementSpecSchema.safeParse(spec);
  if (!parsed.success) {
    throw new IntegrationError('invalid_input', 'invalid_arrangement_spec', false, undefined, { issues: parsed.error.issues });
  }
  return parsed.data;
}

export interface CompileOptions {
  style_recipe?: StyleRecipe;
  pattern_arrangers?: Readonly<Record<string, ArrangerPatternSpec>>;
  arrangement_preset?: string;
  taste_profile?: string | TasteProfile;
  policy_id?: string;
  balance_policy?: string | SoundboxBalancePolicy;
  groove_provider?: string | GrooveAndHarmonyProvider;
  realizer_ids?: Readonly<Record<string, string>>;
  section_realizer_overrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  motif_seed?: ArrangementSpec['motif_seed'];
}

const ROLE_PRIORITY = ['lead', 'bass', 'harmony', 'drums', 'strings'];

function supportsMeter(
  seam: { readonly supported_meters?: readonly StyleBlueprint['meter'][] }, meter: StyleBlueprint['meter'],
) {
  return !seam.supported_meters?.length || seam.supported_meters.some(({ numerator, denominator }) =>
    numerator === meter.numerator && denominator === meter.denominator);
}

export function resolveRecipeGrooveProvider(recipe: StyleRecipe, sectionId?: string, meter?: StyleBlueprint['meter'],
  patterns?: Readonly<Record<string, ArrangerPatternSpec>>): GrooveAndHarmonyProvider {
  const selected = sectionId ? resolveRecipeSection(recipe, sectionId).arrangement_layers.drums_groove
    : recipe.arrangement_layers.drums_groove;
  if (patterns?.[selected]) return grooveProviders.get();
  const preset = listArrangementPresets().find(({ preset_id }) => preset_id === selected);
  const provider = grooveProviders.get(preset?.provider_id ?? selected);
  return !meter || supportsMeter(provider, meter) ? provider : grooveProviders.get();
}

export function compileArrangementSpec(blueprint: StyleBlueprint, opts: CompileOptions = {}): ArrangementSpec {
  const recipe = opts.style_recipe === undefined ? undefined : validateStyleRecipe(opts.style_recipe);
  const selectedPreset = opts.arrangement_preset ?? listArrangementPresets().find((preset) =>
    preset.preset_id === recipe?.arrangement_layers.drums_groove)?.preset_id;
  const preset = selectedPreset === undefined ? undefined : resolveArrangementPreset(selectedPreset);
  const taste = resolveTasteProfile(opts.taste_profile ?? preset?.default_taste_profile_id);
  const policy = resolveSoundboxBalancePolicy(opts.balance_policy ?? opts.policy_id ?? preset?.default_policy_id);
  const presetProvider = grooveProviders.get(preset?.provider_id);
  const recipePreset = (id: string) => listArrangementPresets().find((preset) => preset.preset_id === id);
  const provider = recipe ? resolveRecipeGrooveProvider(recipe, undefined, blueprint.meter, opts.pattern_arrangers)
    : typeof opts.groove_provider === 'object' ? opts.groove_provider
      : opts.groove_provider !== undefined ? grooveProviders.get(opts.groove_provider)
        : supportsMeter(presetProvider, blueprint.meter) ? presetProvider : grooveProviders.get();
  const changesFor = (section: StyleBlueprint['sections'][number]) => [...new Set([0, ...section.harmony_progression.flatMap((entry) => {
    const parts = entry.split('|').length;
    return Array.from({ length: parts }, (_, part) => part * quarterBeatsPerBar(blueprint.meter) / parts);
  })])].sort((a, b) => a - b);
  const grid = (energy: number, section?: StyleBlueprint['sections'][number]) => {
    const selected = section && recipe
      ? resolveRecipeGrooveProvider(recipe, section.id ?? section.name, blueprint.meter, opts.pattern_arrangers) : provider;
    const groove = selected.buildGrooveGrid(blueprint.meter, blueprint.style_id, energy, section ? changesFor(section) : [0]);
    return recipe ? { ...groove, prioritize_extensions: true } : groove;
  };
  const recipeRealizers = (layers: StyleRecipe['arrangement_layers']) => {
    const source = (id: string, role: string) => opts.pattern_arrangers?.[id] ? id : recipePreset(id)?.realizer_ids[role] ?? id;
    return budgetedRealizers({
      drums: opts.pattern_arrangers?.[layers.drums_groove] ? layers.drums_groove : recipePreset(layers.drums_groove)?.realizer_ids.drums ??
        (layers.drums_groove === 'generic_default' ? 'generic_default' : 'multi_bar_drums_realizer'),
      bass: source(layers.bass, 'bass'), harmony: source(layers.harmony_comping, 'harmony'),
      strings: source(layers.strings_pad, 'strings'),
    });
  };
  const soundbox = Object.fromEntries(Object.entries(blueprint.role_profiles).map(([role, profile]) => [
    role, { ...soundboxRoleBalance(policy, role), pitch_corridor: profile.pitch_range },
  ]));
  const budgetedRealizers = (ids: Readonly<Record<string, string>> = {}) =>
    Object.fromEntries(Object.entries(ids).filter(([role]) => Object.hasOwn(soundbox, role)));
  const defaultRealizer = instrumentRealizers.get();
  const realizerIds = {
    ...Object.fromEntries(defaultRealizer.supported_roles.filter((role) => Object.hasOwn(soundbox, role))
      .map((role) => [role, defaultRealizer.realizer_id])),
    ...budgetedRealizers(preset?.realizer_ids),
    ...opts.realizer_ids,
    ...(recipe ? recipeRealizers(recipe.arrangement_layers) : {}),
  };
  for (const [role, realizerId] of Object.entries(realizerIds)) {
    const pattern = opts.pattern_arrangers?.[realizerId];
    if (pattern) {
      if (!supportsMeter(pattern, blueprint.meter)) throw new IntegrationError('precondition', 'arranger_meter_unsupported');
      continue;
    }
    if (!instrumentRealizers.get(realizerId).supported_roles.includes(role)) {
      throw new IntegrationError('invalid_input', 'arrangement_realizer_role_unsupported');
    }
  }

  const presetOverrides = Object.fromEntries(blueprint.sections.flatMap((section) => {
    const sectionId = section.id ?? section.name;
    const overrides = budgetedRealizers(preset?.section_realizer_overrides?.[sectionId]);
    return Object.keys(overrides).length ? [[sectionId, overrides]] : [];
  }));
  const sectionOverrides = {
    ...presetOverrides,
    ...Object.fromEntries(Object.entries(opts.section_realizer_overrides ?? {}).map(([sectionId, overrides]) =>
      [sectionId, { ...presetOverrides[sectionId], ...overrides }])),
  };
  for (const sectionId of Object.keys(recipe?.section_overrides ?? {})) {
    if (!blueprint.sections.some((section) => (section.id ?? section.name) === sectionId)) {
      throw new IntegrationError('invalid_input', 'unknown_style_recipe_section');
    }
    sectionOverrides[sectionId] = { ...sectionOverrides[sectionId],
      ...recipeRealizers(resolveRecipeSection(recipe!, sectionId).arrangement_layers) };
  }
  const songEnergy = blueprint.sections.reduce((sum, section) =>
    sum + section.energy_target * (section.end_bar - section.start_bar), 0) / blueprint.total_bars;
  return validateArrangementSpec({
    schema_version: 1,
    policy_id: policy.policy_id,
    taste_profile_id: taste.profile_id,
    ...(preset ? { arrangement_preset: preset.preset_id } : {}),
    groove_provider_id: provider.provider_id,
    realizer_ids: realizerIds,
    groove_grid: grid(songEnergy),
    soundbox_budget: soundbox,
    section_plans: blueprint.sections.map((section) => {
      const active = new Set(section.active_roles.filter((role) => Object.hasOwn(soundbox, role)));
      if (section.melody_directive?.melody_mode === 'tacet_rest') active.delete('lead');
      const ordered = [...ROLE_PRIORITY.filter((role) => active.delete(role)), ...active];
      const sectionRole = (section.role ?? '').toLowerCase();
      const roleFactor = ['intro', 'outro'].includes(sectionRole) ? 1.12
        : ['chorus', 'hook', 'drop'].includes(sectionRole) ? 0.85 : 1;
      const maxActive = Math.ceil(ordered.length * (1 - taste.subtraction_bias * roleFactor * (1 - section.energy_target / 2)));
      const restrainQuietStrings = !['cinematic', 'light_orchestral'].includes(blueprint.style_id) &&
        taste.profile_id !== 'cinematic_dramatic' && ['intro', 'verse', 'outro'].includes(sectionRole) &&
        section.energy_target < 0.6 && ordered.length > 2 && taste.subtraction_bias > 0;
      const effectiveOrder = restrainQuietStrings ? ordered.filter((role) => role !== 'strings') : ordered;
      return {
        section_id: section.id ?? section.name,
        name: section.name,
        role: section.role ?? 'custom',
        start_bar: section.start_bar,
        end_bar: section.end_bar,
        functional_layers: {
          foreground: ordered.filter((role) => role === 'lead'),
          midground: ordered.filter((role) => role === 'harmony'),
          background: ordered.filter((role) => !['lead', 'harmony', 'bass', 'drums'].includes(role)),
          foundation: ordered.filter((role) => role === 'bass' || role === 'drums'),
        },
        max_active_layers: maxActive,
        effective_active_roles: effectiveOrder.slice(0, maxActive),
        groove_grid: grid(section.energy_target, section),
      };
    }),
    ...(opts.motif_seed === undefined ? {} : { motif_seed: opts.motif_seed }),
    ...(recipe ? { style_recipe: recipe } : {}),
    ...(opts.pattern_arrangers && Object.keys(opts.pattern_arrangers).length ? { pattern_arrangers: opts.pattern_arrangers } : {}),
    ...(opts.section_realizer_overrides === undefined && !Object.keys(sectionOverrides).length
      ? {} : { section_realizer_overrides: sectionOverrides }),
  });
}

type BeatRange = { start: number; end: number };
export type HumanizeOptions = boolean | { seed?: number; max_offset_ms?: number };
export function applyDeterministicHumanize(
  notes: readonly Note[], groove: GrooveGrid, bpm: number, range: BeatRange,
  opts: Exclude<HumanizeOptions, boolean> = {},
): Note[] {
  const requestedMs = opts.max_offset_ms ?? 4;
  const maxMs = Number.isFinite(requestedMs) ? Math.min(6, Math.max(0, requestedMs)) : 0;
  const maxBeats = Number.isFinite(bpm) && bpm > 0 ? maxMs * bpm / 60000 : 0;
  let state = (opts.seed ?? 1) >>> 0;
  const random = () => { state = (1664525 * state + 1013904223) >>> 0; return state / 0x100000000; };
  return notes.map((note) => {
    const offset = (random() * 2 - 1) * maxBeats;
    const start = Math.max(range.start, Math.min(range.end - Number.EPSILON, note.start + offset));
    const length = Math.max(Number.EPSILON, Math.min(note.length, range.end - start));
    const step = Math.round((note.start % groove.beats_per_bar) * groove.steps_per_beat);
    const accent = groove.primary_accents.includes(step) ? 1 : groove.secondary_accents.includes(step) ? 0.5 : 0;
    const velocity = Math.max(1, Math.min(127, Math.round(note.velocity + (accent ? 2 : -1))));
    return { ...note, start, length, velocity };
  });
}

type RenderOptions = { stage?: 'accompaniment' | 'glue'; leadNotes?: readonly Note[]; humanize?: HumanizeOptions };

export function resolveSectionRealizer(spec: ArrangementSpec, sectionId: string, role: string, meter: StyleBlueprint['meter']) {
  const id = spec.section_realizer_overrides?.[sectionId]?.[role] ?? spec.realizer_ids[role];
  const realizer = instrumentRealizers.get(id);
  return supportsMeter(realizer, meter) ? realizer : instrumentRealizers.get();
}

export function renderGenericSeamSection(
  spec: ArrangementSpec, blueprint: StyleBlueprint, tracks: readonly AccompanimentTrack[],
  range: BeatRange, opts: RenderOptions = {},
): ArrangementRecipe {
  const beats = spec.groove_grid.beats_per_bar;
  if (Math.abs(beats - quarterBeatsPerBar(blueprint.meter)) > 1e-8) {
    throw new IntegrationError('invalid_input', 'arrangement_spec_meter_mismatch');
  }
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 ||
      range.end <= range.start || range.end > blueprint.total_bars * beats) {
    throw new IntegrationError('invalid_input', 'arrangement_range_outside_blueprint');
  }
  const provider = grooveProviders.get(spec.style_recipe ? undefined : spec.groove_provider_id);
  const patternArrangers = new Map(Object.entries(spec.pattern_arrangers ?? {}).map(([id, pattern]) => [id, compilePatternArranger(pattern)]));
  const sectionIds: string[] = [];
  const recipes = new Map<string, ArrangementRecipe['tracks'][number]>();
  const sourceSections = new Map(blueprint.sections.map((section) => [section.id ?? section.name, section]));
  const occurrencesByRole = new Map<string, number>();
  const occurrenceIndexBySectionId = new Map<string, number>();
  for (const plan of spec.section_plans) {
    const role = plan.role.trim().toLowerCase();
    const baseRole = (role && role !== 'custom' ? role : plan.section_id.trim().toLowerCase())
      .replace(/[\s-]+/g, '_').replace(/_\d+$/, '');
    const index = occurrencesByRole.get(baseRole) ?? 0;
    occurrenceIndexBySectionId.set(plan.section_id, index);
    occurrencesByRole.set(baseRole, index + 1);
  }
  const preservesPianoRegister = (plan: ArrangementSpec['section_plans'][number]) =>
    plan.groove_grid.feel === 'mandopop_ballad' ||
    (spec.section_realizer_overrides?.[plan.section_id]?.harmony ?? spec.realizer_ids.harmony) ===
      mandopopPianoBalladRealizer.realizer_id;
  const legacyOnly = spec.section_plans.every((plan) =>
    !multiStyleGrooveProvider(plan.groove_grid.feel) && !preservesPianoRegister(plan));
  for (const plan of spec.section_plans) {
    const start = Math.max(range.start, plan.start_bar * beats);
    const end = Math.min(range.end, plan.end_bar * beats);
    if (end <= start) continue;
    const section = sourceSections.get(plan.section_id);
    if (!section || section.start_bar !== plan.start_bar || section.end_bar !== plan.end_bar) {
      throw new IntegrationError('invalid_input', 'arrangement_spec_section_mismatch');
    }
    sectionIds.push(plan.section_id);
    const eligible = tracks.filter(({ role }) => Object.hasOwn(spec.realizer_ids, role) &&
      (opts.stage === undefined || (opts.stage === 'glue') === (role === 'strings')));
    const active = eligible.filter(({ role }) => plan.effective_active_roles.includes(role));
    for (const track of eligible) {
      if (!recipes.has(track.track_id)) recipes.set(track.track_id, { track_id: track.track_id, notes: [], cc: [] });
    }
    if (!active.length) continue;
    const dedicated = multiStyleGrooveProvider(plan.groove_grid.feel);
    const sectionProvider = spec.style_recipe && dedicated ? dedicated : provider;
    const voicings = sectionProvider.voiceSectionHarmony(section, plan.groove_grid, 55);
    const lead = opts.leadNotes ?? [];
    const leadGaps = lead.length ? leadRests(lead, { start, end }).gaps : [];
    const guofeng = plan.groove_grid.feel === 'guofeng_pentatonic';
    const tonic = guofeng ? parseChordSymbol(blueprint.key + ':I').rootPc : 0;
    const sectionContext: SectionContext = {
      ...(guofeng ? { pentatonic_pitch_classes: (blueprint.mode === 'minor' ? [0, 3, 5, 7, 10] : [0, 2, 4, 7, 9])
        .map((interval) => (tonic + interval) % 12) } : {}),
      section_id: plan.section_id, section_role: plan.role, active_roles: plan.effective_active_roles,
      occurrence_index: occurrenceIndexBySectionId.get(plan.section_id),
      bass_present: plan.effective_active_roles.includes('bass'),
      harmony_dense: plan.effective_active_roles.includes('harmony') && plan.effective_active_roles.length >= 3,
      lead_gaps: leadGaps, bpm: blueprint.bpm,
    };
    const sectionTracks: ArrangementRecipe['tracks'] = [];
    for (const track of active) {
      const sourceId = spec.section_realizer_overrides?.[plan.section_id]?.[track.role] ?? spec.realizer_ids[track.role]!;
      const arranger = patternArrangers.get(sourceId);
      if (arranger) {
        // Select each role independently, retaining the confirmed section's chords and timing.
        const sectionBlueprint = { ...blueprint, sections: blueprint.sections.map((item) =>
          item === section ? { ...item, active_roles: [track.role] } : item) };
        const rendered = track.role === 'strings'
          ? arranger.planGlue(sectionBlueprint, [track], lead, { start, end })
          : arranger.planAccompaniment(sectionBlueprint, [track], { start, end });
        const events = rendered.tracks.find((item) => item.track_id === track.track_id);
        if (events) {
          sectionTracks.push({ track_id: track.track_id, notes: events.notes });
          recipes.get(track.track_id)!.cc!.push(...(events.cc ?? []).filter((event) => event.beat < end));
        }
        continue;
      }
      const realizer = resolveSectionRealizer(spec, plan.section_id, track.role, blueprint.meter);
      const events = realizer.realize({
        track, voicings, groove: plan.groove_grid, range: { start, end },
        pitch_corridor: spec.soundbox_budget[track.role]!.pitch_corridor, leadNotes: opts.leadNotes,
        section_context: sectionContext,
      });
      const recipe = recipes.get(track.track_id)!;
      let safeNotes = events.notes.map((note) => {
        if (track.role === 'drums' || realizer === mandopopPianoBalladRealizer) return note;
        const [low, high] = spec.soundbox_budget[track.role]!.pitch_corridor;
        return { ...note, pitch: Math.max(low, Math.min(high, note.pitch)) };
      });
      if (track.role === 'strings' && lead.length) safeNotes = trimBedCollisions(safeNotes, lead);
      if (opts.humanize) safeNotes = applyDeterministicHumanize(safeNotes, plan.groove_grid, blueprint.bpm, { start, end },
        typeof opts.humanize === 'object' ? opts.humanize : {});
      sectionTracks.push({ track_id: track.track_id, notes: safeNotes });
      // The instrument can reset at the exact end. MIDI range replacement is half-open.
      recipe.cc!.push(...events.cc.filter((event) => event.beat < end));
    }
    if (!preservesPianoRegister(plan) && dedicated && lead.length) {
      separateHarmonyRegister(tracks, sectionTracks, lead, { start, end }, {
        preserveVoicing: true, bright: plan.groove_grid.feel === 'guofeng_pentatonic',
        pitchCorridor: spec.soundbox_budget.harmony?.pitch_corridor,
      });
    } else if (!preservesPianoRegister(plan) && !legacyOnly && spec.style_recipe && lead.length) {
      separateHarmonyRegister(tracks, sectionTracks, lead, { start, end });
    }
    for (const events of sectionTracks) recipes.get(events.track_id)!.notes.push(...events.notes);
  }
  const rendered = [...recipes.values()];
  if (legacyOnly && spec.style_recipe && opts.leadNotes?.length) separateHarmonyRegister(tracks, rendered, opts.leadNotes, range);
  return { section_ids: sectionIds, tracks: rendered };
}

export const GENERIC_SEAM_ARRANGER_ID = 'generic_seam';

export function compileGenericSeamArranger(spec?: ArrangementSpec): ArrangerDescriptor {
  return {
    arranger_id: GENERIC_SEAM_ARRANGER_ID,
    name: 'Generic Arrangement Seams',
    description: 'Meter-aware accompaniment and strings using the arrangement specification.',
    tags: ['generic'],
    supported_modes: ['augment', 'delegate_stage'],
    delegatable_stages: ['accompaniment', 'glue'],
    supported_styles: ['*'], supported_forms: ['*'], supported_meters: [],
    source: 'builtin', builtin: true,
    glue_roles: ['strings'], glue_pitch_range: [55, 127], glue_cc_controllers: [11],
    enhanceBlueprint: (blueprint) => blueprint,
    planAccompaniment: (blueprint, tracks, range, leadNotes) =>
      renderGenericSeamSection(spec ?? compileArrangementSpec(blueprint), blueprint, tracks, range, { stage: 'accompaniment', leadNotes }),
    planGlue: (blueprint, tracks, leadNotes, range) =>
      renderGenericSeamSection(spec ?? compileArrangementSpec(blueprint), blueprint, tracks, range, { stage: 'glue', leadNotes }),
  };
}
