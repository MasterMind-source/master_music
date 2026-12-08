import { randomUUID } from "node:crypto";
import type { CapabilityPort } from "../../integration-port/src/index.ts";
import { activeGlueRoles, defaultMelodyDirective, isDelegatableArrangerStage, normalizeGlueRoles, type ActiveArranger, type ArrangementMode, type MelodyDirective, type MotifAnchor, type MusicInvariantsMemory,
  type MusicInvariantsSnapshot, type SectionAnchor, sectionNeedsLead } from "./music-memory.ts";
import { canAuditSections, SectionChunkPlanner, type RecommendedChunkStep } from "./section-planner.ts";

type SpecializedMode = Exclude<ArrangementMode, "generic">;
type Order = "anchor_first" | "linear";
type Stage = "accompaniment" | "lead_melody" | "glue" | "transition" | "anchor_verification";

export interface ArrangerDescriptor {
  readonly arranger_id: string;
  readonly supported_modes: readonly SpecializedMode[];
  readonly delegatable_stages: readonly string[];
  readonly supported_styles: readonly string[];
  readonly supported_forms: readonly string[];
  readonly glue_roles?: readonly string[];
  readonly source?: string;
  readonly supported_meters?: readonly { readonly numerator: number; readonly denominator: number }[];
}

export interface ArrangementStep {
  readonly stage: Stage;
  readonly section: SectionAnchor;
  readonly action: RecommendedChunkStep["recommended_action"] | "apply_arranger_stage" | "edit_midi" | "apply_transition" | "stem_audit";
  readonly guidance: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly melody_directive?: MelodyDirective;
  readonly motifs?: readonly MotifAnchor[];
}

export interface ArrangementStrategy {
  readonly arranger_id: string;
  readonly mode: ArrangementMode;
  readonly delegatable_stages: readonly string[];
  readonly glue_roles?: readonly string[];
  planNextStep(memory: MusicInvariantsMemory, order?: Order): ArrangementStep | undefined;
}

export const GENERIC_ARRANGER: ActiveArranger = { arranger_id: "generic", mode: "generic", delegated_stages: [] };
export const GENERIC_SEAM_ARRANGER_ID = "generic_seam";

const SLOW_STRINGS_GUIDANCE = "Unless the user explicitly requests an orchestral, cinematic, or strings-forward texture, keep slow strings and pads soft and sparse, primarily for Chorus or other climax lift. Keep them light or tacet in quiet Intro, Verse, and Outro sections to avoid muddying the mix.";

const motifVariations: ReadonlyMap<string, string> = new Map([
  ["verse", "State the motif sparsely in a lower register."],
  ["pre_chorus", "Build tension by shortening and lifting fragments of the motif."],
  ["chorus", "Expand the motif in a higher register and repeat its rhythmic hook for payoff."],
  ["hook", "Expand the motif in a higher register and repeat its rhythmic hook for payoff."],
  ["bridge", "Use a contrasting contour and leave extra breathing space."],
  ["outro", "Call back to the motif and taper down in register and density."],
]);

function motifGuidance(section: SectionAnchor, motifs: readonly MotifAnchor[]): string {
  if (!motifs.length) {
    return "First establish a concise 2–4 bar core motif (pitch contour and rhythm hook) at the start of the Lead. The opening phrase will be recorded as the motif anchor when you write the Lead.";
  }
  const relation = section.relation_to;
  const anchor = motifs.find((motif) => motif.section_id === relation?.source_section_id) ?? motifs[0]!;
  const variation = motifVariations.get(section.role?.toLowerCase() ?? "") ??
    "Vary the contour or rhythm to fit this section's energy.";
  return `Develop motif ${anchor.motif_id} from ${anchor.section_id}. ${variation}${
    relation ? ` Relate this phrase to ${relation.source_section_id}${relation.variation_hint ? ` (${relation.variation_hint})` : ""}.` : ""
  }`;
}

export class GenericArrangementStrategy implements ArrangementStrategy {
  readonly arranger_id: string = GENERIC_ARRANGER.arranger_id;
  readonly mode: ArrangementMode = "generic";
  readonly delegatable_stages: readonly string[] = [];

  planNextStep(memory: MusicInvariantsMemory, order: Order = "anchor_first"): ArrangementStep | undefined {
    const snap = memory.snapshot();
    if (snap.recovery_required || snap.total_bars < 4 || !snap.sections.length) return undefined;
    const planner = new SectionChunkPlanner(snap.total_bars, snap.sections, memory, { anchorSectionId: snap.anchor_section_id });
    const glue = this.planGlue(snap, order === "anchor_first" ? planner.anchorSectionId : undefined);
    if (glue) return glue;
    for (const [index, section] of snap.sections.entries()) {
      if (section.status === "drafted" || section.status === "verified") planner.markStatus(index, section.status);
    }
    const next = planner.nextRecommendedChunk(order);
    if (next) {
      const section = snap.sections[next.chunk.index]!;
      const melody = section.melody_directive ?? defaultMelodyDirective(section);
      if (!section.accompaniment_done) {
        const step = this.planAccompaniment(section, next, snap);
        const sectionId = section.id ?? section.name;
        const spec = snap.arrangement_spec;
        const budget = spec?.section_budgets.find((item) => item.section_id === sectionId);
        let guidance = step.guidance + " " + SLOW_STRINGS_GUIDANCE;
        if (budget) {
          guidance += ` Use only the section's effective active roles (${budget.effective_active_roles.join(", ") || "none"}) and keep at most ${budget.max_active_layers} active layers, including Lead if present.`;
        }
        const overrides = spec?.section_realizer_overrides;
        if (spec?.arrangement_preset || overrides) {
          const hybrid: string[] = [];
          if (spec?.arrangement_preset) hybrid.push(`preset ${spec.arrangement_preset}`);
          if (overrides) {
            const local = Object.hasOwn(overrides, sectionId) ? Object.entries(overrides[sectionId]!) : [];
            if (local.length) hybrid.push(`${sectionId} overrides ${local.map(([role, realizer]) => `${role}=${realizer}`).join(", ")}`);
            else hybrid.push(`override sections ${Object.keys(overrides).join(", ") || "none"}`);
          }
          guidance += ` Hybrid arrangement: ${hybrid.join(" | ")}.`;
        }
        return { ...step, guidance };
      }
      if (sectionNeedsLead(section) && !section.lead_done) {
        let guidance = `Compose Lead independently on the Lead track with MIDI notes guided by the melody directive. ${motifGuidance(section, snap.motifs)}`;
        guidance += " Leave a clear 1–2 beat breathing rest or longer in each 4-bar phrase. Let piano or guitar briefly take the foreground at intro, bridge, and interlude openings before Lead enters. Feature strings in these openings when the user explicitly requests an orchestral, cinematic, or strings-forward texture.";
        const grid = snap.arrangement_spec?.groove_grid;
        if (grid) {
          guidance += ` Align Lead phrasing with primary accents at steps ${grid.primary_accents.join(", ")} (zero-based, ${grid.steps_per_bar} steps per bar).`;
          const positions = grid.phrase_breath_bar_positions;
          if (positions?.length) guidance += ` Leave phrase breathing rests at the grid's bar positions ${positions.join(", ")}.`;
          else if (grid.phrase_breath_bars > 0) guidance += ` Leave phrase breathing rests every ${grid.phrase_breath_bars} bars.`;
        }
        return {
          stage: "lead_melody", section, action: "edit_midi", melody_directive: melody, motifs: snap.motifs,
          guidance,
        };
      }
    }
    if (!canAuditSections(snap.sections)) return undefined;
    const section = snap.sections.find((item, index) => item.status !== "locked" &&
      item.end_bar === snap.sections[index + 1]?.start_bar && !snap.transition_boundaries?.includes(item.end_bar));
    if (!section) return undefined;
    return {
      stage: "transition", section, action: "apply_transition",
      params: { action: "apply_transition", boundary_bar: section.end_bar, ...(section.transition_out ? { kind: section.transition_out } : {}) },
      guidance: "Connect the adjacent sections with a transition appropriate to the accompaniment.",
    };
  }

  protected planGlue(_snap: MusicInvariantsSnapshot, _anchorSectionId?: string): ArrangementStep | undefined {
    return undefined;
  }

  protected planAccompaniment(section: SectionAnchor, next: RecommendedChunkStep, _snap: MusicInvariantsSnapshot): ArrangementStep {
    const source = next.source_section;
    const canCopy = next.recommended_action === "copy_and_vary" && source && source.bars === next.chunk.bars;
    return {
      stage: "accompaniment", section, action: canCopy || !source ? next.recommended_action : "compose_new",
      guidance: canCopy ? "Copy and vary accompaniment only. Develop the Lead independently."
        : "Compose the accompaniment on the active non-Lead tracks.",
      ...(canCopy ? { params: { action: "copy_section", src_start_bar: source.start_bar, src_end_bar: source.end_bar,
        dst_start_bar: section.start_bar, exclude_roles: ["lead"] } } : {}),
    };
  }
}

class SpecializedArrangementStrategy extends GenericArrangementStrategy {
  override readonly arranger_id: string;
  override readonly mode: SpecializedMode;
  override readonly delegatable_stages: readonly string[];
  readonly glue_roles?: readonly string[];

  constructor(descriptor: ArrangerDescriptor, mode: SpecializedMode) {
    super();
    this.arranger_id = descriptor.arranger_id;
    this.mode = mode;
    this.delegatable_stages = descriptor.delegatable_stages;
    this.glue_roles = descriptor.glue_roles;
  }

  protected override planAccompaniment(section: SectionAnchor, next: RecommendedChunkStep, snap: MusicInvariantsSnapshot): ArrangementStep {
    if (this.mode !== "delegate_stage" || !this.delegatable_stages.includes("accompaniment") ||
        snap.revision === undefined || !Object.keys(snap.role_map ?? {}).length) return super.planAccompaniment(section, next, snap);
    return {
      stage: "accompaniment", section, action: "apply_arranger_stage",
      params: {
        action: "apply_arranger_stage", arranger_id: this.arranger_id, stage: "accompaniment",
        ...(section.id ? { section_id: section.id } : { start_bar: section.start_bar, end_bar: section.end_bar }),
        exclude_roles: ["lead"], expected_revision: snap.revision,
      },
      guidance: "Delegate the accompaniment skeleton. Use a unique operation_id and compose Lead independently in the next step.",
    };
  }

  protected override planGlue(snap: MusicInvariantsSnapshot, anchorSectionId?: string): ArrangementStep | undefined {
    if (this.mode !== "delegate_stage" || !this.delegatable_stages.includes("glue") ||
      snap.revision === undefined) return undefined;
    const glueRoles = activeGlueRoles(this);
    const mappedRoles = new Set(Object.values(snap.role_map ?? {}));
    const ready = snap.sections.filter((section) => {
      if (section.status === "locked" || !section.accompaniment_done || !section.lead_done || section.glue_done) return false;
      const requiredGlueRoles = (section.active_roles ?? []).filter((role) => glueRoles.includes(role));
      return requiredGlueRoles.length > 0 && requiredGlueRoles.every((role) => mappedRoles.has(role));
    });
    const section = ready.find((item) => item.id === anchorSectionId && anchorSectionId !== undefined) ?? ready[0];
    if (!section) return undefined;
    return {
      stage: "glue", section, action: "apply_arranger_stage",
      params: {
        action: "apply_arranger_stage", arranger_id: this.arranger_id, stage: "glue",
        ...(section.id ? { section_id: section.id } : { start_bar: section.start_bar, end_bar: section.end_bar }),
        expected_revision: snap.revision,
      },
      guidance: "Delegate the glue layer against the completed accompaniment and Lead. Use a unique operation_id. " + SLOW_STRINGS_GUIDANCE,
    };
  }
}

export type ArrangerDiscovery = Pick<CapabilityPort, "invoke">;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function isSupportedMeter(value: unknown): value is { numerator: number; denominator: number } {
  if (!value || typeof value !== "object") return false;
  const { numerator, denominator } = value as Record<string, unknown>;
  return typeof numerator === "number" && Number.isSafeInteger(numerator) && numerator > 0 &&
    typeof denominator === "number" && Number.isSafeInteger(denominator) && denominator > 0;
}

export async function discoverArrangers(port?: ArrangerDiscovery, signal?: AbortSignal,
  arrangerId?: string): Promise<ArrangerDescriptor[]> {
  if (!port) return [];
  const action = arrangerId ? "arranger_get" : "arranger_list";
  const result = await port.invoke({
    operation: "style", operation_id: `${action}:${randomUUID()}`,
    input: { action, ...(arrangerId ? { arranger_id: arrangerId } : {}) },
  }, signal);
  if (result.status !== "succeeded") return [];
  const body = result.result as { arrangers?: Record<string, unknown>[]; arranger?: Record<string, unknown> } | undefined;
  const entries = arrangerId ? [body?.arranger] : body?.arrangers;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    if (typeof entry?.arranger_id !== "string" || !entry.arranger_id || entry.arranger_id === "generic") return [];
    const modes = strings(entry.supported_modes).filter((mode): mode is SpecializedMode => mode === "augment" || mode === "delegate_stage");
    let glueRoles: readonly string[] | undefined;
    if (entry.glue_roles !== undefined) {
      try {
        glueRoles = normalizeGlueRoles(entry.glue_roles) ?? activeGlueRoles();
      } catch {
        return [];
      }
    }
    return [{
      arranger_id: entry.arranger_id, supported_modes: modes, delegatable_stages: strings(entry.delegatable_stages),
      supported_styles: strings(entry.supported_styles), supported_forms: strings(entry.supported_forms),
      ...(glueRoles ? { glue_roles: glueRoles } : {}),
      ...(typeof entry.source === "string" ? { source: entry.source } : {}),
      ...(Array.isArray(entry.supported_meters)
        ? { supported_meters: entry.supported_meters.filter(isSupportedMeter).map(({ numerator, denominator }) => ({ numerator, denominator })) }
        : {}),
    }];
  });
}

export interface ArrangementSelection {
  readonly arranger_id?: string;
  readonly mode?: SpecializedMode;
  readonly style_id?: string;
  readonly form_id?: string;
  readonly allow_delegation?: boolean;
}

export async function resolveArrangementStrategy(port: ArrangerDiscovery | undefined, selection: ArrangementSelection = {},
  signal?: AbortSignal): Promise<ArrangementStrategy> {
  if (selection.arranger_id === "generic") return new GenericArrangementStrategy();
  let arrangers: ArrangerDescriptor[];
  try {
    // Integration exposes the preset arranger through arranger_get, outside its legacy arranger_list.
    arrangers = await discoverArrangers(port, signal, selection.arranger_id === GENERIC_SEAM_ARRANGER_ID
      ? GENERIC_SEAM_ARRANGER_ID : undefined);
  } catch (error) {
    if (signal?.aborted) throw error;
    return new GenericArrangementStrategy();
  }
  const { arranger_id, style_id, form_id } = selection;
  let matches: ArrangerDescriptor[] = [];
  if (arranger_id !== undefined) {
    matches = arrangers.filter((entry) => entry.arranger_id === arranger_id);
  } else if (style_id !== undefined && form_id !== undefined) {
    matches = arrangers.filter((entry) => entry.supported_styles.includes(style_id) && entry.supported_forms.includes(form_id));
    if (!matches.length) {
      matches = arrangers.filter((entry) => (entry.supported_styles.includes(style_id) || entry.supported_styles.includes("*")) &&
        (entry.supported_forms.includes(form_id) || entry.supported_forms.includes("*")));
    }
  }
  const descriptor = matches.length === 1 ? matches[0] : undefined;
  if (!descriptor) return new GenericArrangementStrategy();
  const canDelegate = selection.allow_delegation !== false && descriptor.supported_modes.includes("delegate_stage") &&
    descriptor.delegatable_stages.some(isDelegatableArrangerStage);
  const mode = selection.mode ?? (canDelegate ? "delegate_stage" : "augment");
  if ((mode === "delegate_stage" && !canDelegate) || !descriptor.supported_modes.includes(mode)) return new GenericArrangementStrategy();
  return new SpecializedArrangementStrategy(descriptor, mode);
}

export function activeArrangerOf(strategy: ArrangementStrategy): ActiveArranger {
  const glueRoles = normalizeGlueRoles(strategy.glue_roles);
  return {
    arranger_id: strategy.arranger_id,
    mode: strategy.mode,
    delegated_stages: strategy.mode === "delegate_stage" ? strategy.delegatable_stages.filter(isDelegatableArrangerStage) : [],
    ...(glueRoles ? { glue_roles: glueRoles } : {}),
  };
}

export class FullSongOrchestrator {
  planNextStep(memory: MusicInvariantsMemory, order?: Order): ArrangementStep | undefined {
    const snap = memory.snapshot();
    const active = snap.active_arranger;
    const strategy = active && active.mode !== "generic"
      ? new SpecializedArrangementStrategy({
        arranger_id: active.arranger_id, delegatable_stages: active.delegated_stages,
        supported_modes: [active.mode], supported_styles: [], supported_forms: [],
        glue_roles: activeGlueRoles(active),
      }, active.mode)
      : new GenericArrangementStrategy();
    const planned = strategy.planNextStep(memory, order);
    const gate = snap.anchor_gate;
    if (!gate || snap.recovery_required) return planned;
    const sectionId = snap.anchor_section_id ?? gate.section_id;
    const anchor = snap.sections.find((section) => (section.id ?? section.name) === sectionId);
    const staleMidi = snap.revision !== undefined && gate.midi_revision !== undefined && gate.midi_revision !== snap.revision;
    const stale = !gate.passed || gate.session_id !== snap.session_id || gate.section_id !== sectionId ||
      (anchor && (gate.start_bar !== anchor.start_bar || gate.end_bar !== anchor.end_bar)) ||
      (snap.revision !== undefined && (gate.audio_revision !== snap.revision ||
        staleMidi));
    if (!stale || (planned && planned.stage !== "transition" && (planned.section.id ?? planned.section.name) === sectionId)) return planned;
    return {
      stage: "anchor_verification",
      section: anchor ?? { id: sectionId, name: sectionId, start_bar: gate.start_bar, end_bar: gate.end_bar },
      action: "stem_audit",
      params: { mode: "stem_audit", ...(anchor?.id ? { section_id: anchor.id } :
        { start_bar: anchor?.start_bar ?? gate.start_bar, end_bar: anchor?.end_bar ?? gate.end_bar }),
        ...(gate.policy_id ? { policy_id: gate.policy_id } : {}) },
      guidance: [
        gate.blocking_flags.length ? `Resolve Anchor blocking flags: ${gate.blocking_flags.join(", ")}.` : "Verify the whole Anchor section.",
        ...(staleMidi ? ['Refresh the Anchor MIDI evidence with music_analyze(mode="midi").'] : []),
        'Run music_analyze(mode="stem_audit") before advancing.',
      ].join(" "),
    };
  }
}
