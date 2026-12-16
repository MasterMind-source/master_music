import { randomUUID } from "node:crypto";
import type { CapabilityPort } from "../../integration-port/src/index.ts";
import { activeGlueRoles, defaultMelodyDirective, isDelegatableArrangerStage, normalizeGlueRoles, type ActiveArranger, type ArrangementMode, type MelodyDirective, type MotifAnchor, type MusicInvariantsMemory,
  type MusicInvariantsSnapshot, type SectionAnchor, sectionNeedsLead } from "./music-memory.ts";
import { canAuditSections, SectionChunkPlanner, type RecommendedChunkStep } from "./section-planner.ts";

type SpecializedMode = Exclude<ArrangementMode, "generic">;
type Order = "anchor_first" | "linear";
type Stage = "accompaniment" | "lead_melody" | "glue" | "transition";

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
  readonly action: RecommendedChunkStep["recommended_action"] | "apply_arranger_stage" | "edit_midi" | "apply_transition";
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

const ENSEMBLE_GUIDANCE = "Choose entrances, releases and register by the function of each voice and its articulation. Honor the requested instruments.";

function motifGuidance(section: SectionAnchor, motifs: readonly MotifAnchor[]): string {
  if (!motifs.length) {
    return "Let the material determine the phrase length and entry of the core motif (pitch contour and rhythm hook). The opening phrase will be recorded as the motif anchor when you write the Lead.";
  }
  const relation = section.relation_to;
  const anchor = motifs.find((motif) => motif.section_id === relation?.source_section_id) ?? motifs[0]!;
  const variation = "Use the source gesture and the section's function to decide what stays recognizable and what changes.";
  return `You can keep or develop motif ${anchor.motif_id} from ${anchor.section_id}. ${variation}${
    relation ? ` Relate this phrase to ${relation.source_section_id}${relation.variation_hint ? ` (${relation.variation_hint})` : ""}.` : ""
  }`;
}

export class GenericArrangementStrategy implements ArrangementStrategy {
  readonly arranger_id: string = GENERIC_ARRANGER.arranger_id;
  readonly mode: ArrangementMode = "generic";
  readonly delegatable_stages: readonly string[] = [];

  planNextStep(memory: MusicInvariantsMemory, order: Order = "linear"): ArrangementStep | undefined {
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
      const leadOpen = sectionNeedsLead(section) && !section.lead_done;
      // A user-specified lead can start the section without a backing sketch.
      if (!section.accompaniment_done && !(leadOpen && section.active_roles?.[0] === "lead")) {
        const step = this.planAccompaniment(section, next, snap);
        const sectionId = section.id ?? section.name;
        const spec = snap.arrangement_spec;
        const budget = spec?.section_budgets.find((item) => item.section_id === sectionId);
        let guidance = step.guidance + " " + ENSEMBLE_GUIDANCE;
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
      if (leadOpen) {
        const guidance = `Lead is an option here, with or without backing. ${motifGuidance(section, snap.motifs)} Choose breathing space from the actual phrase and meter. A supporting voice can take the foreground at a handoff.`;
        return {
          stage: "lead_melody", section, action: "edit_midi", melody_directive: melody, motifs: snap.motifs,
          guidance,
        };
      }
    }
    if (!canAuditSections(snap.sections)) return undefined;
    const section = snap.sections.find((item, index) => item.status !== "locked" &&
      item.transition_out && item.transition_out !== "none" && item.end_bar === snap.sections[index + 1]?.start_bar && !snap.transition_boundaries?.includes(item.end_bar));
    if (!section) return undefined;
    return {
      stage: "transition", section, action: "apply_transition",
      params: { action: "apply_transition", boundary_bar: section.end_bar, ...(section.transition_out ? { kind: section.transition_out } : {}) },
      guidance: "The planned transition is optional. The boundary may stay unchanged.",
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
      guidance: canCopy ? "You can reuse the accompaniment while preserving Lead."
        : "Accompaniment is optional. You may start with Lead, leave space or keep the section unchanged.",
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
      guidance: "If delegating accompaniment, use a unique operation_id. Lead can be written independently at any time.",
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
      guidance: "If adding a glue layer, use a unique operation_id. " + ENSEMBLE_GUIDANCE,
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
    return strategy.planNextStep(memory, order);
  }
}
