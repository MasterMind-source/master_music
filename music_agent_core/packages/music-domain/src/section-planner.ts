import type { CapabilityPort } from "../../integration-port/src/index.ts";
import type { FullSongStage, MelodyDirective, MusicInvariantsMemory, SectionAnchor, SectionRelationAnchor } from "./music-memory.ts";

export const SECTION_REUSE_GUIDANCE = 'For accompaniment reuse via copy_section, pass exclude_roles: ["lead"] or explicitly list accompaniment track_ids. Develop the Lead melody independently in each section, using motif variation where appropriate.';

export function sectionProgressStage(sections: readonly SectionAnchor[], anchor: string | undefined, transitions: number): FullSongStage {
  const drafted = sections.filter((section) => ["drafted", "verified"].includes(section.progress ?? section.status ?? ""));
  if (!drafted.length) return "blueprint_loaded";
  if (drafted.length === sections.length && transitions > 0) return "form_audit_required";
  if (drafted.length === 1 && (drafted[0]!.id ?? drafted[0]!.name) === anchor) return "anchor_drafted";
  return "sections_progressing";
}

export function canAuditSections(sections: readonly SectionAnchor[]): boolean {
  return sections.length > 0 && sections.every((section) => ["drafted", "verified"].includes(section.progress ?? section.status ?? ""));
}

export type SectionChunkStatus = "pending" | "drafted" | "verified" | "locked";

export interface BlueprintSectionInput {
  readonly id?: string;
  readonly name: string;
  readonly role?: string;
  readonly start_bar: number;
  readonly end_bar: number;
  readonly energy?: number;
  readonly energy_target?: number;
  readonly active_roles?: readonly string[];
  readonly harmony_progression?: readonly string[];
  readonly cc_expression_hint?: string;
  readonly relation_to?: SectionRelationAnchor;
  readonly transition_out?: string;
  readonly melody_directive?: MelodyDirective;
  readonly accompaniment_done?: boolean;
  readonly lead_done?: boolean;
}

export interface SectionChunk extends BlueprintSectionInput {
  readonly id: string;
  readonly index: number;
  readonly bars: number;
  readonly status: SectionChunkStatus;
}

export interface RecommendedChunkStep {
  readonly chunk: SectionChunk;
  readonly recommended_action: "compose_anchor" | "copy_and_vary" | "compose_new";
  readonly source_section?: SectionChunk;
}

export interface SectionContinuityReport {
  readonly passed: boolean;
  readonly total_bars: number;
  readonly issues: readonly string[];
}

export interface RemoteStyleBlueprint {
  readonly style_id: string;
  readonly style_name?: string;
  readonly form_id?: string;
  readonly form_name?: string;
  readonly anchor_section_id?: string;
  readonly total_bars: number;
  readonly key: string;
  readonly mode?: "major" | "minor";
  readonly bpm: number;
  readonly meter?: { readonly numerator: number; readonly denominator: number };
  readonly swing_ratio?: number;
  readonly sections: readonly BlueprintSectionInput[];
  readonly role_profiles?: Readonly<Record<string, unknown>>;
}

/**
 * Dynamically fetches an orthogonal Style x Form blueprint from music_integration (`music_style` tool),
 * decoupling Agent Core from hardcoded genre progressions and form templates.
 */
export async function fetchStyleBlueprint(
  port: CapabilityPort,
  input: {
    readonly style_id: string;
    readonly form_id?: string;
    readonly arranger_id?: string;
    readonly total_bars: number;
    readonly key?: string;
    readonly bpm?: number;
    readonly roles?: readonly string[];
    readonly section_overrides?: Readonly<Record<string, unknown>>;
  },
  signal?: AbortSignal,
): Promise<RemoteStyleBlueprint> {
  const res = await port.invoke(
    {
      operation: "style",
      operation_id: `style:blueprint:${input.style_id}:${Date.now()}`,
      input: {
        action: "blueprint",
        style_id: input.style_id,
        ...(input.form_id ? { form_id: input.form_id } : {}),
        ...(input.arranger_id ? { arranger_id: input.arranger_id } : {}),
        total_bars: input.total_bars,
        ...(input.key ? { key: input.key } : {}),
        ...(input.bpm ? { bpm: input.bpm } : {}),
        ...(input.roles?.length ? { roles: [...input.roles] } : {}),
        ...(input.section_overrides ? { section_overrides: input.section_overrides } : {}),
      },
    },
    signal,
  );
  if (res.status !== "succeeded") {
    throw new Error(`fetchStyleBlueprint failed (${res.error_code ?? res.summary})`);
  }
  const body = (res.result ?? {}) as Record<string, any>;
  const bp = (body.blueprint ?? body) as RemoteStyleBlueprint;
  if (!bp || !Array.isArray(bp.sections) || bp.sections.length === 0) {
    throw new Error("fetchStyleBlueprint: integration returned empty blueprint sections");
  }
  return bp;
}

function slugId(name: string, index: number): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || `section_${index + 1}`;
}

/**
 * Style-agnostic and form-agnostic section chunk orchestrator for 16-256 bar compositions.
 * Enforces strict bar-order/non-overlap invariants at construction time, supports Anchor-First
 * scheduling, tracks per-section progress, and skips locked sections.
 */
export class SectionChunkPlanner {
  readonly totalBars: number;
  readonly anchorSectionId?: string;
  private readonly chunks: SectionChunk[];

  constructor(
    totalBars: number,
    sections: readonly BlueprintSectionInput[],
    memory?: MusicInvariantsMemory,
    opts?: { readonly anchorSectionId?: string },
  ) {
    if (!Number.isInteger(totalBars) || totalBars < 4) {
      throw new Error("SectionChunkPlanner: totalBars must be an integer >= 4");
    }
    if (!Array.isArray(sections) || sections.length === 0) {
      throw new Error("SectionChunkPlanner: sections must be a non-empty array");
    }

    // Strict structural validation on ingest (reject negative, out-of-bounds, reversed, or overlapping ranges)
    let prevEnd = -1;
    for (let i = 0; i < sections.length; i += 1) {
      const sec = sections[i]!;
      if (!Number.isFinite(sec.start_bar) || !Number.isFinite(sec.end_bar)) {
        throw new Error(`SectionChunkPlanner: non-finite bar range on section ${sec.name}`);
      }
      if (sec.start_bar < 0 || sec.end_bar <= sec.start_bar) {
        throw new Error(`SectionChunkPlanner: invalid bar range [${sec.start_bar}, ${sec.end_bar}) on section ${sec.name}`);
      }
      if (sec.end_bar > totalBars) {
        throw new Error(`SectionChunkPlanner: section ${sec.name} end_bar=${sec.end_bar} exceeds totalBars=${totalBars}`);
      }
      if (prevEnd >= 0 && sec.start_bar < prevEnd) {
        throw new Error(`SectionChunkPlanner: overlapping or out-of-order section ${sec.name} (start_bar=${sec.start_bar} < prev end_bar=${prevEnd})`);
      }
      prevEnd = sec.end_bar;
    }

    this.totalBars = totalBars;
    this.chunks = sections.map((sec, index) => {
      const id = sec.id?.trim() || slugId(sec.name, index);
      const locked = memory?.isSectionLocked(sec.start_bar, sec.end_bar) ?? false;
      return {
        ...sec,
        id,
        index,
        bars: sec.end_bar - sec.start_bar,
        status: locked ? "locked" : "pending",
      };
    });

    const reqAnchor = opts?.anchorSectionId?.trim();
    if (reqAnchor && this.chunks.some((c) => c.id === reqAnchor || c.name === reqAnchor)) {
      this.anchorSectionId = this.chunks.find((c) => c.id === reqAnchor || c.name === reqAnchor)!.id;
    } else {
      const highest = [...this.chunks].sort((a, b) => (b.energy ?? b.energy_target ?? 0) - (a.energy ?? a.energy_target ?? 0))[0];
      this.anchorSectionId = highest?.id ?? this.chunks[0]!.id;
    }
  }

  get allChunks(): readonly SectionChunk[] {
    return Object.freeze(this.chunks.map((c) => Object.freeze({ ...c })));
  }

  nextPendingChunk(): SectionChunk | undefined {
    const found = this.chunks.find((c) => c.status === "pending");
    return found ? Object.freeze({ ...found }) : undefined;
  }

  /**
   * Recommends the next section to compose using Anchor-First (establish core hook/motif first,
   * then propagate variations via copy_section once source section is drafted/verified) or linear order.
   */
  nextRecommendedChunk(strategy: "anchor_first" | "linear" = "anchor_first"): RecommendedChunkStep | undefined {
    const pending = this.chunks.filter((c) => c.status === "pending");
    if (pending.length === 0) return undefined;

    const findById = (id: string | undefined) =>
      id ? this.chunks.find((c) => c.id === id || c.name === id) : undefined;

    if (strategy === "linear") {
      const chunk = pending[0]!;
      const source = findById(chunk.relation_to?.source_section_id);
      return source && source.status !== "pending"
        ? { chunk: Object.freeze({ ...chunk }), recommended_action: "copy_and_vary", source_section: Object.freeze({ ...source }) }
        : { chunk: Object.freeze({ ...chunk }), recommended_action: "compose_new" };
    }

    if (strategy === "anchor_first" && this.anchorSectionId) {
      const anchor = pending.find((c) => c.id === this.anchorSectionId);
      if (anchor) {
        return Object.freeze({
          chunk: Object.freeze({ ...anchor }),
          recommended_action: "compose_anchor",
        });
      }
    }

    // Prefer sections whose relation_to source is already drafted/verified/locked, or independent sections in bar order
    for (const candidate of pending) {
      const srcId = candidate.relation_to?.source_section_id;
      if (srcId) {
        const src = findById(srcId);
        if (src && src.status !== "pending") {
          return Object.freeze({
            chunk: Object.freeze({ ...candidate }),
            recommended_action: "copy_and_vary",
            source_section: Object.freeze({ ...src }),
          });
        }
        // Source not drafted yet -> skip for now if another independent section is ready
        continue;
      }
      return Object.freeze({
        chunk: Object.freeze({ ...candidate }),
        recommended_action: "compose_new",
      });
    }

    // Fallback to earliest pending chunk
    const fallback = pending[0]!;
    const src = findById(fallback.relation_to?.source_section_id);
    return Object.freeze({
      chunk: Object.freeze({ ...fallback }),
      recommended_action: src && src.status !== "pending" ? "copy_and_vary" : "compose_new",
      ...(src ? { source_section: Object.freeze({ ...src }) } : {}),
    });
  }

  markStatus(sectionNameOrIndex: string | number, status: SectionChunkStatus): SectionChunk {
    const idx =
      typeof sectionNameOrIndex === "number"
        ? sectionNameOrIndex
        : this.chunks.findIndex((c) => c.id === sectionNameOrIndex || c.name === sectionNameOrIndex);
    if (idx < 0 || idx >= this.chunks.length) {
      throw new Error(`SectionChunkPlanner: unknown section ${String(sectionNameOrIndex)}`);
    }
    const prev = this.chunks[idx]!;
    if (prev.status === "locked" && status !== "locked") {
      throw new Error(`SectionChunkPlanner: section ${prev.name} is locked and cannot be mutated`);
    }
    const updated: SectionChunk = { ...prev, status };
    this.chunks[idx] = updated;
    return Object.freeze({ ...updated });
  }

  progress(): { readonly total: number; readonly completed: number; readonly locked: number; readonly pending: number } {
    let completed = 0;
    let locked = 0;
    let pending = 0;
    for (const c of this.chunks) {
      if (c.status === "verified" || c.status === "drafted") completed += 1;
      else if (c.status === "locked") locked += 1;
      else pending += 1;
    }
    return Object.freeze({ total: this.chunks.length, completed, locked, pending });
  }

  verifyContinuity(): SectionContinuityReport {
    const issues: string[] = [];
    if (this.chunks.length === 0) {
      return Object.freeze({ passed: false, total_bars: this.totalBars, issues: Object.freeze(["no_sections"]) });
    }
    if (this.chunks[0]!.start_bar !== 0) {
      issues.push(`first section ${this.chunks[0]!.name} starts at bar ${this.chunks[0]!.start_bar}, expected 0`);
    }
    for (let i = 0; i < this.chunks.length; i += 1) {
      const cur = this.chunks[i]!;
      if (cur.end_bar <= cur.start_bar) {
        issues.push(`section ${cur.name} has non-positive bar range [${cur.start_bar}, ${cur.end_bar})`);
      }
      if (i > 0) {
        const prev = this.chunks[i - 1]!;
        if (cur.start_bar !== prev.end_bar) {
          issues.push(`discontinuity between ${prev.name}(end=${prev.end_bar}) and ${cur.name}(start=${cur.start_bar})`);
        }
      }
    }
    const last = this.chunks[this.chunks.length - 1]!;
    if (last.end_bar !== this.totalBars) {
      issues.push(`last section ${last.name} ends at bar ${last.end_bar}, expected ${this.totalBars}`);
    }
    return Object.freeze({
      passed: issues.length === 0,
      total_bars: this.totalBars,
      issues: Object.freeze(issues),
    });
  }

  syncToMemory(memory: MusicInvariantsMemory): void {
    memory.setSections(
      this.chunks.map((c) => ({
        id: c.id,
        name: c.name,
        ...(c.role ? { role: c.role } : {}),
        start_bar: c.start_bar,
        end_bar: c.end_bar,
        ...(typeof (c.energy ?? c.energy_target) === "number" ? { energy_target: c.energy ?? c.energy_target } : {}),
        ...(c.relation_to ? { relation_to: c.relation_to } : {}),
        ...(c.active_roles ? { active_roles: c.active_roles } : {}),
        ...(c.melody_directive ? { melody_directive: c.melody_directive } : {}),
        ...(c.transition_out ? { transition_out: c.transition_out } : {}),
        ...(c.accompaniment_done !== undefined ? { accompaniment_done: c.accompaniment_done } : {}),
        ...(c.lead_done !== undefined ? { lead_done: c.lead_done } : {}),
        status: c.status,
      })),
    );
  }
}

export interface FullSongStateSnapshot {
  readonly stage: FullSongStage;
  readonly transitions_applied: number;
  readonly last_audit_flags: readonly string[];
  readonly export_verified: boolean;
  readonly next_step?: RecommendedChunkStep;
  readonly progress?: { readonly total: number; readonly completed: number; readonly locked: number; readonly pending: number };
}

/**
 * Semi-automatic, fact-driven full-song orchestration state machine:
 * idle -> blueprint_loaded -> anchor_drafted -> sections_progressing
 *      -> transitions_applied -> form_audit_required -> repair_pending -> locked_export
 * Allows human/agent intervention or targeted repair at any point.
 */
export class FullSongStateMachine {
  private stage: FullSongStage = "idle";
  private planner?: SectionChunkPlanner;
  private transitionsApplied = 0;
  private lastAuditFlags: string[] = [];
  private exportVerified = false;

  get currentStage(): FullSongStage {
    return this.stage;
  }

  get currentPlanner(): SectionChunkPlanner | undefined {
    return this.planner;
  }

  onBlueprintLoaded(blueprint: RemoteStyleBlueprint, memory?: MusicInvariantsMemory): FullSongStateSnapshot {
    this.planner = new SectionChunkPlanner(blueprint.total_bars, blueprint.sections, memory, {
      anchorSectionId: blueprint.anchor_section_id,
    });
    this.stage = "blueprint_loaded";
    this.transitionsApplied = 0;
    this.lastAuditFlags = [];
    this.exportVerified = false;
    if (memory) {
      memory.setActiveForm(blueprint.form_id, this.planner.anchorSectionId);
      memory.setSongStage(this.stage);
      this.planner.syncToMemory(memory);
    }
    return this.snapshot();
  }

  onSectionEdited(sectionIdOrBar: string | number, opts?: { verified?: boolean; memory?: MusicInvariantsMemory }): FullSongStateSnapshot {
    if (!this.planner) return this.snapshot();
    const status: SectionChunkStatus = opts?.verified ? "verified" : "drafted";

    let matchedId: string | undefined;
    if (typeof sectionIdOrBar === "string") {
      const hit = this.planner.allChunks.find((c) => c.id === sectionIdOrBar || c.name === sectionIdOrBar);
      matchedId = hit?.id;
    } else {
      const hit = this.planner.allChunks.find((c) => sectionIdOrBar >= c.start_bar && sectionIdOrBar < c.end_bar);
      matchedId = hit?.id;
    }

    if (matchedId) {
      const cur = this.planner.allChunks.find((c) => c.id === matchedId)!;
      if (cur.status !== "locked") {
        this.planner.markStatus(matchedId, status);
      }
      const prog = this.planner.progress();
      if (matchedId === this.planner.anchorSectionId && this.stage === "blueprint_loaded") {
        this.stage = "anchor_drafted";
      } else if (prog.pending === 0) {
        this.stage = this.transitionsApplied > 0 ? "form_audit_required" : "sections_progressing";
      } else {
        this.stage = "sections_progressing";
      }
      if (opts?.memory) {
        this.planner.syncToMemory(opts.memory);
        opts.memory.setSongStage(this.stage);
      }
    }
    return this.snapshot();
  }

  onTransitionApplied(memory?: MusicInvariantsMemory): FullSongStateSnapshot {
    this.transitionsApplied += 1;
    const prog = this.planner?.progress();
    if (prog && prog.pending === 0) {
      this.stage = "form_audit_required";
    } else if (this.stage !== "idle") {
      this.stage = "transitions_applied";
    }
    memory?.setSongStage(this.stage);
    return this.snapshot();
  }

  onFormAudited(flagCodes: readonly string[], memory?: MusicInvariantsMemory): FullSongStateSnapshot {
    if (!this.planner || !canAuditSections(memory?.snapshot().sections ?? this.planner.allChunks)) return this.snapshot();
    this.lastAuditFlags = [...new Set(flagCodes)];
    this.stage = flagCodes.length > 0 ? "repair_pending" : "locked_export";
    if (flagCodes.length === 0 && this.planner) {
      for (const c of this.planner.allChunks) {
        if (c.status === "drafted") this.planner.markStatus(c.id, "verified");
      }
      if (memory) this.planner.syncToMemory(memory);
    }
    memory?.setSongStage(this.stage);
    return this.snapshot();
  }

  requestRepair(sectionIds?: readonly string[], memory?: MusicInvariantsMemory): FullSongStateSnapshot {
    this.stage = "repair_pending";
    if (sectionIds?.length && this.planner) {
      for (const sid of sectionIds) {
        const chunk = this.planner.allChunks.find((c) => c.id === sid || c.name === sid);
        if (!chunk) continue;
        const lockedInMemory = memory?.isSectionLocked(chunk.start_bar, chunk.end_bar) ?? false;
        if (lockedInMemory) {
          this.planner.markStatus(chunk.id, "locked");
        } else if (chunk.status !== "locked") {
          this.planner.markStatus(chunk.id, "pending");
        }
      }
      if (memory) this.planner.syncToMemory(memory);
    }
    memory?.setSongStage(this.stage);
    return this.snapshot();
  }

  onExportVerified(safe: boolean, memory?: MusicInvariantsMemory): FullSongStateSnapshot {
    this.exportVerified = safe && this.stage === "locked_export";
    if (this.exportVerified) {
      this.stage = "locked_export";
      memory?.setSongStage(this.stage);
    }
    return this.snapshot();
  }

  snapshot(): FullSongStateSnapshot {
    const nextStep = this.planner?.nextRecommendedChunk("anchor_first");
    const progress = this.planner?.progress();
    return Object.freeze({
      stage: this.stage,
      transitions_applied: this.transitionsApplied,
      last_audit_flags: Object.freeze([...this.lastAuditFlags]),
      export_verified: this.exportVerified,
      ...(nextStep ? { next_step: nextStep } : {}),
      ...(progress ? { progress } : {}),
    });
  }

  toGuidanceLine(): string | undefined {
    if (!this.planner || this.stage === "idle") return undefined;
    const snap = this.snapshot();
    const prog = snap.progress;
    const next = snap.next_step;
    const parts = [`full_song_stage=${snap.stage}`];
    if (prog) parts.push(`sections_done=${prog.completed + prog.locked}/${prog.total}`);
    if (next) {
      parts.push(
        `next=${next.chunk.name}[${next.chunk.start_bar}-${next.chunk.end_bar}](${next.recommended_action}${next.source_section ? ` from ${next.source_section.name}[${next.source_section.start_bar}-${next.source_section.end_bar}]` : ""})`,
      );
    }
    if (snap.stage === "form_audit_required") {
      parts.push(`action_required=run music_analyze(mode="form_audit")`);
    } else if (snap.stage === "repair_pending" && snap.last_audit_flags.length > 0) {
      parts.push(`repair_flags=[${snap.last_audit_flags.join(",")}]`);
    }
    return parts.join(" | ");
  }
}
