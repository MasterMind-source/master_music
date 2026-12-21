import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import { z } from "zod";

export type FullSongStage =
  | "idle"
  | "blueprint_loaded"
  | "anchor_drafted"
  | "sections_progressing"
  | "transitions_applied"
  | "form_audit_required"
  | "repair_pending"
  | "locked_export";

export interface LockedMusicScope {
  readonly scope_id: string;
  readonly target: string; // track_id, role, or "all"
  readonly start_bar: number;
  readonly end_bar: number;
  readonly reason: string;
}

export interface SectionRelationAnchor {
  readonly source_section_id: string;
  readonly variation_hint?: string;
}

export interface SectionAnchor {
  readonly id?: string;
  readonly name: string;
  readonly role?: string;
  readonly start_bar: number;
  readonly end_bar: number;
  readonly energy_target?: number;
  readonly relation_to?: SectionRelationAnchor;
  readonly status?: "pending" | "drafted" | "verified" | "locked";
  readonly progress?: "pending" | "drafted" | "verified";
  readonly accompaniment_done?: boolean;
  readonly lead_done?: boolean;
  readonly glue_done?: boolean;
  readonly melody_directive?: MelodyDirective;
  readonly active_roles?: readonly string[];
  readonly transition_out?: string;
}

export interface MelodyDirective {
  readonly melody_mode: "tacet_rest" | "improvised_solo" | "new_theme" | "motif_variation" | "question_answer";
  readonly register_band?: string;
  readonly resolved_pitch_range?: readonly [number, number];
  readonly target_rest_ratio?: number;
  readonly phrasing_hint?: string;
}

export type ArrangementMode = "generic" | "augment" | "delegate_stage";
export const DELEGATABLE_ARRANGER_STAGES = ["accompaniment", "glue"] as const;
export type DelegatableArrangerStage = (typeof DELEGATABLE_ARRANGER_STAGES)[number];

export function isDelegatableArrangerStage(value: unknown): value is DelegatableArrangerStage {
  return DELEGATABLE_ARRANGER_STAGES.some((stage) => stage === value);
}

export interface ActiveArranger {
  readonly arranger_id: string;
  readonly mode: ArrangementMode;
  readonly delegated_stages: readonly string[];
  readonly glue_roles?: readonly string[];
}

const DEFAULT_GLUE_ROLES = Object.freeze(["strings"] as const);
const NON_GLUE_ROLES = new Set(["drums", "bass", "harmony", "lead"]);

export function normalizeGlueRoles(roles: unknown): readonly string[] | undefined {
  if (roles === undefined) return undefined;
  if (!Array.isArray(roles)) throw new Error("glue_roles must be an array");
  const unique = new Set<string>();
  for (const role of roles) {
    const name = typeof role === "string" ? role.trim() : "";
    if (!name || NON_GLUE_ROLES.has(name.toLowerCase())) {
      throw new Error("glue_roles must contain only non-empty roles outside accompaniment and Lead");
    }
    unique.add(name);
  }
  if (!unique.size || (unique.size === 1 && unique.has(DEFAULT_GLUE_ROLES[0]))) return undefined;
  return Object.freeze([...unique]);
}

export function activeGlueRoles(active?: Pick<ActiveArranger, "glue_roles">): readonly string[] {
  return active?.glue_roles?.length ? active.glue_roles : DEFAULT_GLUE_ROLES;
}

export function defaultMelodyDirective(section: Pick<SectionAnchor, "role" | "name" | "relation_to">): MelodyDirective {
  const role = (section.role ?? section.name).toLowerCase();
  if (/^intro\b/u.test(role)) return { melody_mode: "tacet_rest", phrasing_hint: "Leave the opening to the accompaniment." };
  if (/bridge|solo/u.test(role)) return { melody_mode: "improvised_solo", phrasing_hint: "Develop a contrasting solo over the section's harmony." };
  if (section.relation_to) return { melody_mode: "motif_variation", phrasing_hint: "Transform a motif with new rhythm, contour or phrasing." };
  return { melody_mode: "new_theme", phrasing_hint: "Write a distinct Lead phrase that fits the section's harmony and energy." };
}

export function sectionNeedsLead(section: SectionAnchor): boolean {
  return (section.melody_directive ?? defaultMelodyDirective(section)).melody_mode !== "tacet_rest" &&
    section.active_roles?.includes("lead") !== false;
}

function sectionProgress(section: SectionAnchor): NonNullable<SectionAnchor["progress"]> {
  const previous = section.progress ?? section.status;
  if (section.accompaniment_done === undefined && section.lead_done === undefined) {
    return previous === "drafted" || previous === "verified" ? previous : "pending";
  }
  const leadOnly = section.active_roles?.length === 1 && section.active_roles[0] === "lead";
  if ((!leadOnly && !section.accompaniment_done) || (sectionNeedsLead(section) && !section.lead_done)) return "pending";
  return previous === "verified" ? "verified" : "drafted";
}

export interface MotifAnchor {
  readonly motif_id: string;
  readonly section_id: string;
  readonly role: string;
  readonly summary: string;
}

export interface FeedbackAnchor {
  readonly artifact_id: string;
  readonly summary: string;
  readonly recorded_at: string;
}

const vocalIndex = z.number().int().nonnegative();
const vocalId = z.string().min(1).regex(/\S/).regex(/^[^/\\\x00-\x1f]+$/);
const vocalRegionIdentity = z.object({
  track_id: vocalId, region_id: vocalId, source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const vocalFrameRange = z.object({ start_frame: vocalIndex, end_frame: vocalIndex })
  .refine(range => range.start_frame < range.end_frame);
const vocalAmount = z.number().min(0).max(1);
const vocalReceiptSchema = vocalRegionIdentity.extend({
  patch_op: z.enum(["set", "warp", "split", "merge", "reset"]),
  changed_note_ranges: z.array(vocalFrameRange),
  warp_anchor_count: vocalIndex.max(2048),
  global_settings: z.object({
    scale_root: vocalIndex.max(11).nullable(),
    scale_mode: z.enum(["chromatic", "major", "minor", "pentatonic_major", "pentatonic_minor"]).nullable(),
    strength: vocalAmount, stability: vocalAmount, vibrato_preserve: vocalAmount,
  }).nullable(),
  candidate_revision: vocalIndex,
});
const vocalReadHead = z.object({ revision: vocalIndex, candidate_revision: vocalIndex.optional() });
const vocalEditsState = vocalReadHead.extend({
  region_count: vocalIndex,
  regions: z.array(vocalRegionIdentity.extend({ edited: z.boolean() })).max(24),
});
const vocalNotesState = vocalReadHead.extend(vocalRegionIdentity.shape).extend({
  start_frame: vocalIndex, end_frame: vocalIndex, sample_rate: vocalIndex.positive(), total_frames: vocalIndex.positive(),
  note_count: vocalIndex.max(64), has_more: z.boolean(), next_start_frame: vocalIndex.nullable(),
}).refine(page => page.start_frame < page.end_frame && page.end_frame <= page.total_frames &&
  (page.has_more ? page.next_start_frame !== null && page.next_start_frame > page.start_frame &&
    page.next_start_frame < page.end_frame : page.next_start_frame === null));

export type VocalReceipt = z.infer<typeof vocalReceiptSchema>;
export type VocalEditsReadState = z.infer<typeof vocalEditsState>;
export type VocalNotesReadState = z.infer<typeof vocalNotesState>;

export function readVocalReceipt(value: unknown): VocalReceipt | undefined {
  return vocalReceiptSchema.safeParse(value).data;
}

export interface CalibrationEvidence {
  readonly session_id: string;
  readonly revision: number;
  readonly policy_id: string;
  readonly binding_fingerprint: string;
}

export interface AnchorGateEvidence {
  readonly session_id: string;
  readonly section_id: string;
  readonly start_bar: number;
  readonly end_bar: number;
  readonly midi_revision?: number;
  readonly audio_revision?: number;
  readonly policy_id?: string;
  readonly passed: boolean;
  readonly blocking_flags: readonly string[];
}

export interface ArrangementSpecSummary {
  readonly policy_id: string;
  readonly taste_profile_id: string;
  readonly groove_provider_id: string;
  readonly groove_grid: {
    readonly beats_per_bar: number;
    readonly steps_per_bar: number;
    readonly primary_accents: readonly number[];
    readonly secondary_accents: readonly number[];
    readonly phrase_breath_bars: number;
    /** Explicit breath cues from providers that supply bar positions. */
    readonly phrase_breath_bar_positions?: readonly number[];
  };
  readonly section_budgets: readonly {
    readonly section_id: string;
    readonly max_active_layers: number;
    readonly foreground: readonly string[];
    readonly effective_active_roles: readonly string[];
  }[];
  readonly arrangement_preset?: string;
  readonly section_realizer_overrides?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface MusicInvariantsSnapshot {
  readonly schema_version: 2;
  readonly project_group_id?: string;
  readonly project_operation_id?: string;
  readonly key: string;
  readonly key_unspecified?: boolean;
  readonly variable_meter?: boolean;
  readonly variable_tempo?: boolean;
  readonly mode: "major" | "minor";
  readonly bpm: number;
  readonly meter: { readonly numerator: number; readonly denominator: number };
  readonly total_bars: number;
  readonly active_style_id?: string;
  readonly active_form_id?: string;
  readonly anchor_section_id?: string;
  readonly song_stage: FullSongStage;
  readonly session_id?: string;
  readonly revision?: number;
  readonly audit_revision?: number;
  readonly export_revision?: number;
  readonly transition_ids?: readonly string[];
  readonly recovery_required?: boolean;
  readonly disk_reopen_required?: boolean;
  readonly snapshot_corrupt?: boolean;
  readonly active_checkpoint_id?: string;
  readonly checkpoints: readonly string[];
  readonly sections: readonly SectionAnchor[];
  readonly active_arranger?: ActiveArranger;
  readonly arranger_explicit?: boolean;
  readonly role_map?: Readonly<Record<string, string>>;
  readonly transition_boundaries?: readonly number[];
  readonly motifs: readonly MotifAnchor[];
  readonly track_roles: Readonly<Record<string, string>>;
  readonly locked_scopes: readonly LockedMusicScope[];
  readonly recent_feedback: readonly FeedbackAnchor[];
  readonly calibration_evidence?: CalibrationEvidence;
  readonly anchor_gate?: AnchorGateEvidence;
  readonly arrangement_spec?: ArrangementSpecSummary;
  readonly vocal_receipt?: VocalReceipt;
  readonly vocal_edits?: VocalEditsReadState;
  readonly vocal_notes?: VocalNotesReadState;
  readonly hash: string;
}

function invalidArrangementSpec(field: string): never {
  throw new Error(`invalid arrangement_spec.${field}`);
}

function arrangementId(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) return invalidArrangementSpec(field);
  return value.trim();
}

function arrangementRecord(value: unknown, field: string): [string, unknown][] {
  if (!value || typeof value !== "object" ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    return invalidArrangementSpec(field);
  }
  const entries = Object.entries(value);
  for (const [key] of entries) arrangementId(key, field);
  return entries;
}

function arrangementRoles(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) return invalidArrangementSpec(field);
  const roles = Array.from(value, (role) => arrangementId(role, field));
  if (new Set(roles).size !== roles.length) return invalidArrangementSpec(field);
  return Object.freeze(roles);
}

function arrangementPositions(value: unknown, field: string, limit = Infinity): readonly number[] {
  if (!Array.isArray(value)) return invalidArrangementSpec(field);
  const positions = [...value];
  if (!positions.every((position, index) => Number.isSafeInteger(position) && position >= 0 &&
    position < limit && (index === 0 || position > positions[index - 1]))) return invalidArrangementSpec(field);
  return Object.freeze(positions);
}

function normalizeArrangementSpec(spec: unknown): ArrangementSpecSummary {
  const input = spec as Partial<ArrangementSpecSummary> | undefined;
  const grid = input?.groove_grid;
  if (!input || !grid || !Number.isFinite(grid.beats_per_bar) || grid.beats_per_bar <= 0 ||
      !Number.isSafeInteger(grid.steps_per_bar) || grid.steps_per_bar <= 0 ||
      !Number.isSafeInteger(grid.phrase_breath_bars) || grid.phrase_breath_bars < 0) {
    return invalidArrangementSpec("groove_grid");
  }
  const primary = arrangementPositions(grid.primary_accents, "groove_grid.primary_accents", grid.steps_per_bar);
  const secondary = arrangementPositions(grid.secondary_accents, "groove_grid.secondary_accents", grid.steps_per_bar);
  if (primary[0] !== 0 || secondary.some((position) => primary.includes(position))) {
    return invalidArrangementSpec("groove_grid.accents");
  }
  if (!Array.isArray(input.section_budgets)) return invalidArrangementSpec("section_budgets");
  const budgets = Array.from(input.section_budgets, (budget: ArrangementSpecSummary["section_budgets"][number]) => {
    const sectionId = arrangementId(budget?.section_id, "section_budgets.section_id");
    const roles = arrangementRoles(budget.effective_active_roles, "section_budgets.effective_active_roles");
    if (!Number.isSafeInteger(budget.max_active_layers) || budget.max_active_layers < roles.length) {
      return invalidArrangementSpec("section_budgets.max_active_layers");
    }
    return Object.freeze({ section_id: sectionId, max_active_layers: budget.max_active_layers,
      foreground: arrangementRoles(budget.foreground, "section_budgets.foreground"), effective_active_roles: roles });
  });
  if (new Set(budgets.map((budget) => budget.section_id)).size !== budgets.length) {
    return invalidArrangementSpec("section_budgets.section_id");
  }
  return Object.freeze({
    policy_id: arrangementId(input.policy_id, "policy_id"),
    taste_profile_id: arrangementId(input.taste_profile_id, "taste_profile_id"),
    groove_provider_id: arrangementId(input.groove_provider_id, "groove_provider_id"),
    groove_grid: Object.freeze({ beats_per_bar: grid.beats_per_bar, steps_per_bar: grid.steps_per_bar,
      primary_accents: primary, secondary_accents: secondary, phrase_breath_bars: grid.phrase_breath_bars,
      ...(grid.phrase_breath_bar_positions === undefined ? {} : {
        phrase_breath_bar_positions: arrangementPositions(grid.phrase_breath_bar_positions, "groove_grid.phrase_breath_bar_positions"),
      }),
    }),
    section_budgets: Object.freeze(budgets),
    ...(input.arrangement_preset === undefined ? {} : {
      arrangement_preset: arrangementId(input.arrangement_preset, "arrangement_preset"),
    }),
    ...(input.section_realizer_overrides === undefined ? {} : {
      section_realizer_overrides: Object.freeze(Object.fromEntries(
        arrangementRecord(input.section_realizer_overrides, "section_realizer_overrides").map(([section, overrides]) => {
          const field = `section_realizer_overrides.${section}`;
          return [section, Object.freeze(Object.fromEntries(
            arrangementRecord(overrides, field).map(([role, realizer]) => [role, arrangementId(realizer, `${field}.${role}`)]),
          ))];
        }),
      )),
    }),
  });
}

const VALID_STAGES = new Set<FullSongStage>([
  "idle",
  "blueprint_loaded",
  "anchor_drafted",
  "sections_progressing",
  "transitions_applied",
  "form_audit_required",
  "repair_pending",
  "locked_export",
]);
const pendingSaves = new Map<string, Promise<unknown>>();
const snapshotHash = (core: object): string => createHash("sha256").update(JSON.stringify(core)).digest("hex").slice(0, 16);

/**
 * Long-run musical invariants memory designed specifically for multi-turn full-song creation.
 * Anchored in both `context_with_system` and `session_before_compact` so key, BPM, style,
 * form structure, core motifs, song stage, track roles, checkpoints, and user-locked ranges
 * never drift across 30+ rounds. Seamlessly migrates legacy schema_version 1 snapshots.
 */
export class MusicInvariantsMemory {
  private projectGroupId?: string;
  private projectOperationId?: string;
  /** Keep references held by the workbench and executor valid after coordinated publication. */
  adoptGroup(next: MusicInvariantsMemory): void {
    Object.assign(this, next);
  }
  private key = "C";
  private keyUnspecified = true;
  private variableMeter = false;
  private variableTempo = false;
  private mode: "major" | "minor" = "major";
  private bpm = 120;
  private meter = { numerator: 4, denominator: 4 };
  private totalBars = 0;
  private activeStyleId?: string;
  private activeFormId?: string;
  private anchorSectionId?: string;
  private songStage: FullSongStage = "idle";
  private sessionId?: string;
  private revision?: number;
  private auditRevision?: number;
  private exportRevision?: number;
  private readonly transitions = new Set<string>();
  private recoveryRequired = false;
  private diskReopenRequired = false;
  private snapshotCorrupt = false;
  private damagedSource?: string;
  private activeCheckpointId?: string;
  private readonly checkpoints: string[] = [];
  private sections: SectionAnchor[] = [];
  private activeArranger?: ActiveArranger;
  private arrangerExplicit = false;
  private roleMap: Readonly<Record<string, string>> = {};
  private readonly transitionBoundaries = new Set<number>();
  private readonly motifs: MotifAnchor[] = [];
  private readonly trackRoles = new Map<string, string>();
  private readonly lockedScopes = new Map<string, LockedMusicScope>();
  private readonly recentFeedback: FeedbackAnchor[] = [];
  private calibrationEvidence?: CalibrationEvidence;
  private anchorGate?: AnchorGateEvidence;
  private arrangementSpec?: ArrangementSpecSummary;
  private vocalReceipt?: VocalReceipt;
  private vocalEdits?: VocalEditsReadState;
  private vocalNotes?: VocalNotesReadState;

  private vocalCandidateRevision(): number {
    return Math.max(this.vocalReceipt?.candidate_revision ?? 0, this.vocalEdits?.candidate_revision ?? 0,
      this.vocalNotes?.candidate_revision ?? 0);
  }

  recordVocalReceipt(value: unknown): void {
    const receipt = readVocalReceipt(value);
    if (!receipt || receipt.candidate_revision < this.vocalCandidateRevision()) return;
    this.vocalReceipt = receipt;
    this.invalidateVocalReads(receipt.candidate_revision);
  }

  recordVocalRead(view: "vocal_edits" | "vocal_notes", value: unknown): void {
    const candidateRevision = this.vocalCandidateRevision();
    if (view === "vocal_edits") {
      const read = vocalEditsState.safeParse(value).data;
      if (read && read.revision === this.revision && (read.candidate_revision ?? 0) >= candidateRevision) {
        if (read.candidate_revision !== undefined) this.invalidateVocalReads(read.candidate_revision);
        this.vocalEdits = read;
      }
    } else {
      const read = vocalNotesState.safeParse(value).data;
      if (read && read.revision === this.revision && (read.candidate_revision ?? 0) >= candidateRevision) {
        if (read.candidate_revision !== undefined) this.invalidateVocalReads(read.candidate_revision);
        this.vocalNotes = read;
      }
    }
  }

  invalidateVocalReads(candidateRevision?: number): void {
    if (candidateRevision === undefined || (this.vocalEdits?.candidate_revision ?? -1) < candidateRevision) this.vocalEdits = undefined;
    if (candidateRevision === undefined || (this.vocalNotes?.candidate_revision ?? -1) < candidateRevision) this.vocalNotes = undefined;
  }

  clearVocalState(): void {
    this.vocalReceipt = undefined;
    this.invalidateVocalReads();
  }

  updateTimeline(input: {
    variable_meter?: boolean;
    variable_tempo?: boolean;
    key?: string;
    mode?: "major" | "minor";
    bpm?: number;
    numerator?: number;
    denominator?: number;
    total_bars?: number;
  }): this {
    if (typeof input.variable_tempo === "boolean") this.variableTempo = input.variable_tempo;
    if (typeof input.variable_meter === "boolean") this.variableMeter = input.variable_meter;
    if (typeof input.key === "string" && input.key.trim()) { this.key = input.key.trim(); this.keyUnspecified = false; }
    if (input.mode === "major" || input.mode === "minor") this.mode = input.mode;
    if (typeof input.bpm === "number" && Number.isFinite(input.bpm) && input.bpm > 0) this.bpm = input.bpm;
    if (typeof input.numerator === "number" && input.numerator >= 1 && typeof input.denominator === "number" && input.denominator >= 1) {
      this.meter = { numerator: Math.round(input.numerator), denominator: Math.round(input.denominator) };
    }
    if (typeof input.total_bars === "number" && input.total_bars >= 0) this.totalBars = Math.round(input.total_bars);
    return this;
  }

  setActiveStyle(styleId: string | undefined): this {
    this.activeStyleId = styleId?.trim() || undefined;
    return this;
  }

  setActiveForm(formId: string | undefined, anchorSectionId?: string): this {
    this.activeFormId = formId?.trim() || undefined;
    if (anchorSectionId !== undefined) {
      this.anchorSectionId = anchorSectionId.trim() || undefined;
    }
    return this;
  }

  setActiveArranger(arranger: ActiveArranger | undefined, explicit = false): this {
    if (arranger) {
      const roles = normalizeGlueRoles(arranger.glue_roles);
      this.activeArranger = Object.freeze({
        arranger_id: arranger.arranger_id,
        mode: arranger.mode,
        delegated_stages: Object.freeze([...arranger.delegated_stages]),
        ...(roles ? { glue_roles: roles } : {}),
      });
    } else {
      this.activeArranger = undefined;
    }
    this.arrangerExplicit = explicit && arranger !== undefined;
    return this;
  }

  setArrangementSpec(spec: unknown): this {
    this.arrangementSpec = normalizeArrangementSpec(spec);
    return this;
  }

  clearArrangementSpec(): this {
    this.arrangementSpec = undefined;
    return this;
  }

  removeTrackRole(trackId: string): void {
    this.trackRoles.delete(trackId);
    const roles = { ...this.roleMap };
    delete roles[trackId];
    this.roleMap = Object.freeze(roles);
  }

  setRoleMap(roleMap: Record<string, unknown>): this {
    this.roleMap = Object.freeze(Object.fromEntries(Object.entries(roleMap).flatMap(([track, role]) => {
      if (typeof role !== "string" || !role.trim()) return [];
      this.registerTrackRole(track, role);
      return [[track, role.toLowerCase()]];
    })));
    return this;
  }

  setSongStage(stage: FullSongStage): this {
    if (VALID_STAGES.has(stage)) this.songStage = stage;
    return this;
  }

  bindSession(sessionId: string | undefined, revision: number | undefined, switched = false): boolean {
    if (sessionId && this.sessionId && sessionId !== this.sessionId) {
      if (!switched) return false;
      this.clearLocks();
      this.keyUnspecified = true;
      this.variableMeter = false;
      this.variableTempo = false;
      this.projectGroupId = this.projectOperationId = undefined;
      this.trackRoles.clear();
      this.roleMap = {};
      this.transitions.clear();
      this.transitionBoundaries.clear();
      if (!this.arrangerExplicit) this.setActiveArranger(undefined);
      this.checkpoints.length = this.motifs.length = this.recentFeedback.length = 0;
      this.activeCheckpointId = this.activeStyleId = this.activeFormId = this.anchorSectionId = undefined;
      this.sections = [];
      this.totalBars = 0;
      this.songStage = "idle";
      this.revision = undefined;
      this.invalidateEvidence();
      this.invalidateCalibrationEvidence();
      this.anchorGate = undefined;
    }
    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0 ||
      (!switched && this.revision !== undefined && revision < this.revision))) return false;
    if (switched && sessionId) {
      this.clearArrangementSpec();
      this.clearVocalState();
    }
    if (sessionId) this.sessionId = sessionId;
    if (revision !== undefined && revision !== this.revision) {
      this.clearVocalState();
      this.invalidateEvidence();
      this.revision = revision;
    }
    return true;
  }

  /** Reattach an already verified project_ref with a freshly assigned MCP session ID. */
  resumeSession(sessionId: string, revision: number): void {
    if (!Number.isSafeInteger(revision) || revision < 0) return;
    if (sessionId !== this.sessionId) {
      this.clearVocalState();
      this.sessionId = sessionId;
      this.invalidateCalibrationEvidence();
      this.invalidateAnchorGate();
    }
    if (revision !== this.revision) {
      this.clearVocalState();
      this.invalidateEvidence();
      this.revision = revision;
    }
  }

  invalidateEvidence(): void {
    this.auditRevision = this.exportRevision = undefined;
    for (const section of this.sections) {
      if (section.status === "verified") this.updateSectionStatus(section.id ?? section.name, "drafted");
    }
    if (this.songStage === "locked_export") this.songStage = "form_audit_required";
  }

  recordEvidence(kind: "audit" | "export", revision: number | undefined): boolean {
    if (revision === undefined || revision !== this.revision) return false;
    if (kind === "audit") this.auditRevision = revision;
    else this.exportRevision = revision;
    return true;
  }

  recordTransition(id: string, boundary?: number): boolean {
    if (typeof boundary === "number" && Number.isFinite(boundary)) this.transitionBoundaries.add(boundary);
    if (this.transitions.has(id)) return false;
    this.transitions.add(id);
    return true;
  }

  clearTransitions(): void {
    this.transitions.clear();
    this.transitionBoundaries.clear();
  }

  reconcileDiskSession(sessionId: string, revision: number): void {
    if (!sessionId || !Number.isSafeInteger(revision) || revision < 0) throw Error("invalid_disk_session");
    this.resumeSession(sessionId, revision);
    this.diskReopenRequired = false;
    this.setRecoveryRequired(false);
  }

  setRecoveryRequired(required: boolean, disk = false): void {
    if (required && disk) this.diskReopenRequired = true;
    if (!required && this.diskReopenRequired) return;
    this.recoveryRequired = required;
    if (required) {
      this.invalidateVocalReads();
      this.invalidateEvidence();
      this.invalidateCalibrationEvidence();
      this.invalidateAnchorGate();
    }
  }

  setCalibrationEvidence(evidence: CalibrationEvidence): this {
    const { session_id, revision, policy_id, binding_fingerprint } = evidence;
    this.calibrationEvidence = Object.freeze({ session_id, revision, policy_id, binding_fingerprint });
    return this;
  }

  invalidateCalibrationEvidence(): void {
    this.calibrationEvidence = undefined;
  }

  setAnchorGate(evidence: AnchorGateEvidence): this {
    const { session_id, section_id, start_bar, end_bar, midi_revision, audio_revision, policy_id, passed, blocking_flags } = evidence;
    this.anchorGate = Object.freeze({
      session_id, section_id, start_bar, end_bar,
      ...(midi_revision !== undefined ? { midi_revision } : {}),
      ...(audio_revision !== undefined ? { audio_revision } : {}),
      ...(policy_id !== undefined ? { policy_id } : {}),
      passed, blocking_flags: Object.freeze([...blocking_flags]),
    });
    return this;
  }

  invalidateAnchorGate(): void {
    if (this.anchorGate) this.setAnchorGate({ ...this.anchorGate, midi_revision: undefined, audio_revision: undefined, passed: false });
  }

  invalidateAnchorAudioGate(): void {
    if (this.anchorGate) this.setAnchorGate({ ...this.anchorGate, audio_revision: undefined, passed: false });
  }

  setSections(sections: readonly SectionAnchor[]): this {
    this.sections = sections.map((s) =>
      Object.freeze({
        ...(s.id ? { id: s.id } : {}),
        name: s.name,
        ...(s.role ? { role: s.role } : {}),
        start_bar: s.start_bar,
        end_bar: s.end_bar,
        ...(typeof s.energy_target === "number" ? { energy_target: s.energy_target } : {}),
        ...(s.relation_to ? { relation_to: Object.freeze({ ...s.relation_to }) } : {}),
        ...(typeof s.accompaniment_done === "boolean" ? { accompaniment_done: s.accompaniment_done } : {}),
        ...(typeof s.lead_done === "boolean" ? { lead_done: s.lead_done } : {}),
        ...(typeof s.glue_done === "boolean" ? { glue_done: s.glue_done } : {}),
        ...(s.active_roles ? { active_roles: Object.freeze([...s.active_roles]) } : {}),
        ...(s.transition_out ? { transition_out: s.transition_out } : {}),
        ...(s.melody_directive ? { melody_directive: Object.freeze({ ...s.melody_directive,
          ...(s.melody_directive.resolved_pitch_range ? {
            resolved_pitch_range: Object.freeze([...s.melody_directive.resolved_pitch_range] as [number, number]),
          } : {}),
        }) } : {}),
        status: sectionProgress(s),
      }),
    );
    const maxEnd = this.sections.reduce((acc, s) => Math.max(acc, s.end_bar), 0);
    if (maxEnd > this.totalBars) this.totalBars = maxEnd;
    return this;
  }

  updateSectionStatus(nameOrId: string, status: "pending" | "drafted" | "verified"): boolean {
    const query = nameOrId.trim().toLowerCase();
    const idx = this.sections.findIndex(
      (s) => s.id?.toLowerCase() === query || s.name.toLowerCase() === query,
    );
    if (idx < 0) return false;
    const prev = this.sections[idx]!;
    const updated = status === "pending" && (prev.accompaniment_done !== undefined || prev.lead_done !== undefined || prev.glue_done !== undefined)
      ? { ...prev, status, accompaniment_done: false, lead_done: false,
        ...(prev.glue_done !== undefined ? { glue_done: false } : {}) }
      : { ...prev, status: sectionProgress({ ...prev, status }) };
    if (prev.status === updated.status && prev.accompaniment_done === updated.accompaniment_done &&
      prev.lead_done === updated.lead_done && prev.glue_done === updated.glue_done) return false;
    this.sections[idx] = Object.freeze(updated);
    return true;
  }

  markSectionPart(nameOrId: string, part: "accompaniment" | "lead" | "glue"): boolean {
    const query = nameOrId.trim().toLowerCase();
    const idx = this.sections.findIndex((s) => s.id?.toLowerCase() === query || s.name.toLowerCase() === query);
    if (idx < 0) return false;
    const section = this.sections[idx]!;
    const updated = { ...section, [`${part}_done`]: true };
    this.sections[idx] = Object.freeze({ ...updated, status: sectionProgress(updated) });
    return true;
  }

  upsertMotif(motif: MotifAnchor): this {
    const id = motif.motif_id.trim();
    if (!id) return this;
    const safeMotif: MotifAnchor = Object.freeze({
      motif_id: id.slice(0, 40),
      section_id: motif.section_id.trim().slice(0, 40),
      role: motif.role.trim().slice(0, 24),
      summary: String(redactSecretsAndHostPaths(motif.summary)).trim().slice(0, 120),
    });
    const idx = this.motifs.findIndex((m) => m.motif_id === safeMotif.motif_id);
    if (idx >= 0) this.motifs[idx] = safeMotif;
    else {
      this.motifs.push(safeMotif);
      if (this.motifs.length > 4) this.motifs.shift();
    }
    return this;
  }

  registerTrackRole(trackId: string, role: string): this {
    if (trackId.trim() && role.trim()) this.trackRoles.set(trackId.trim(), role.trim());
    return this;
  }

  recordCheckpoint(checkpointId: string, setActive = true): this {
    const id = checkpointId.trim();
    if (!id) return this;
    if (!this.checkpoints.includes(id)) this.checkpoints.push(id);
    if (setActive) this.activeCheckpointId = id;
    return this;
  }

  lockScope(input: { target: string; start_bar: number; end_bar: number; reason?: string; scope_id?: string }): LockedMusicScope {
    if (!Number.isFinite(input.start_bar) || !Number.isFinite(input.end_bar) || input.end_bar <= input.start_bar) {
      throw new Error("MusicInvariantsMemory: lock requires a finite increasing bar range");
    }
    const scopeId = input.scope_id ?? `${input.target}:${input.start_bar}-${input.end_bar}`;
    const lock: LockedMusicScope = Object.freeze({
      scope_id: scopeId,
      target: input.target.trim() || "all",
      start_bar: input.start_bar,
      end_bar: input.end_bar,
      reason: input.reason?.trim() || "user_confirmed_keep",
    });
    this.lockedScopes.set(scopeId, lock);
    return lock;
  }

  lockSection(nameOrId: string, reason?: string): LockedMusicScope | undefined {
    const q = nameOrId.trim().toLowerCase();
    const sec = this.sections.find((s) => s.id?.toLowerCase() === q || s.name.toLowerCase() === q);
    if (!sec) return undefined;
    const lock = this.lockScope({
      target: "all",
      start_bar: sec.start_bar,
      end_bar: sec.end_bar,
      reason: reason?.trim() || `section_locked:${sec.id ?? sec.name}`,
      scope_id: `section:${sec.id ?? sec.name}:${sec.start_bar}-${sec.end_bar}`,
    });
    return lock;
  }

  unlockScope(scopeId: string): boolean {
    return this.lockedScopes.delete(scopeId);
  }

  clearLocks(): void {
    this.lockedScopes.clear();
  }

  /** Returns matching locks if any locked scope overlaps [startBar, endBar) on the given track/role. */
  findOverlappingLocks(target: string, startBar: number, endBar: number, point = false): readonly LockedMusicScope[] {
    const role = this.trackRoles.get(target);
    const hits: LockedMusicScope[] = [];
    for (const lock of this.lockedScopes.values()) {
      const targetMatches =
        lock.target === "all" ||
        target === "all" ||
        lock.target === target ||
        // A legacy receipt may not distinguish roles. Keep possible role locks
        // until a summary or an explicit role map resolves the track.
        (role === "unknown" && !this.trackRoles.has(lock.target)) ||
        (role !== undefined && lock.target.toLowerCase() === role);
      const overlaps = startBar < lock.end_bar && (point ? startBar >= lock.start_bar : endBar > lock.start_bar);
      if (targetMatches && overlaps) hits.push(lock);
    }
    return Object.freeze(hits);
  }

  isSectionLocked(startBar: number, endBar: number): boolean {
    return [...this.lockedScopes.values()].some((lock) =>
      lock.target === "all" && lock.start_bar <= startBar && endBar <= lock.end_bar);
  }

  isRangeLocked(target: string, startBar: number, endBar: number): boolean {
    return this.findOverlappingLocks(target, startBar, endBar).length > 0;
  }

  addFeedback(artifactId: string, summary: string): this {
    const safeSummary = String(redactSecretsAndHostPaths(summary)).slice(0, 180);
    this.recentFeedback.push(
      Object.freeze({
        artifact_id: artifactId,
        summary: safeSummary,
        recorded_at: new Date().toISOString(),
      }),
    );
    if (this.recentFeedback.length > 6) this.recentFeedback.shift();
    return this;
  }

  snapshot(): MusicInvariantsSnapshot {
    const rolesObj = Object.fromEntries([...this.trackRoles.entries()].sort(([a], [b]) => a.localeCompare(b)));
    const locksArr = [...this.lockedScopes.values()].sort((a, b) => a.scope_id.localeCompare(b.scope_id));
    const core = {
      schema_version: 2 as const,
      ...(this.projectGroupId && { project_group_id: this.projectGroupId }),
      ...(this.projectOperationId && { project_operation_id: this.projectOperationId }),
      key: this.key,
      ...(this.keyUnspecified ? { key_unspecified: true } : {}),
      ...(this.variableTempo ? { variable_tempo: true } : {}),
      ...(this.variableMeter ? { variable_meter: true } : {}),
      mode: this.mode,
      bpm: this.bpm,
      meter: Object.freeze({ ...this.meter }),
      total_bars: this.totalBars,
      ...(this.activeStyleId ? { active_style_id: this.activeStyleId } : {}),
      ...(this.activeFormId ? { active_form_id: this.activeFormId } : {}),
      ...(this.anchorSectionId ? { anchor_section_id: this.anchorSectionId } : {}),
      song_stage: this.songStage,
      ...(this.sessionId !== undefined ? { session_id: this.sessionId } : {}),
      ...(this.revision !== undefined ? { revision: this.revision } : {}),
      ...(this.auditRevision !== undefined ? { audit_revision: this.auditRevision } : {}),
      ...(this.exportRevision !== undefined ? { export_revision: this.exportRevision } : {}),
      ...(this.transitions.size ? { transition_ids: Object.freeze([...this.transitions]) } : {}),
      ...(this.recoveryRequired ? { recovery_required: true } : {}),
      ...(this.diskReopenRequired ? { disk_reopen_required: true } : {}),
      ...(this.snapshotCorrupt ? { snapshot_corrupt: true } : {}),
      ...(this.activeCheckpointId ? { active_checkpoint_id: this.activeCheckpointId } : {}),
      checkpoints: Object.freeze([...this.checkpoints]),
      sections: Object.freeze(this.sections.map((s) => Object.freeze(this.isSectionLocked(s.start_bar, s.end_bar)
        ? { ...s, progress: s.status as SectionAnchor["progress"], status: "locked" as const }
        : { ...s }))),
      motifs: Object.freeze(this.motifs.map((m) => Object.freeze({ ...m }))),
      track_roles: Object.freeze(rolesObj),
      locked_scopes: Object.freeze(locksArr),
      recent_feedback: Object.freeze([...this.recentFeedback]),
      ...(this.calibrationEvidence ? { calibration_evidence: this.calibrationEvidence } : {}),
      ...(this.anchorGate ? { anchor_gate: this.anchorGate } : {}),
      ...(this.activeArranger ? { active_arranger: this.activeArranger } : {}),
      ...(this.arrangerExplicit ? { arranger_explicit: true } : {}),
      ...(Object.keys(this.roleMap).length ? { role_map: this.roleMap } : {}),
      ...(this.transitionBoundaries.size ? { transition_boundaries: Object.freeze([...this.transitionBoundaries]) } : {}),
      ...(this.arrangementSpec ? { arrangement_spec: this.arrangementSpec } : {}),
      ...(this.vocalReceipt && { vocal_receipt: structuredClone(this.vocalReceipt) }),
      ...(this.vocalEdits && { vocal_edits: structuredClone(this.vocalEdits) }),
      ...(this.vocalNotes && { vocal_notes: structuredClone(this.vocalNotes) }),
    };
    const hash = snapshotHash(core);
    return Object.freeze({ ...core, hash });
  }

  /** Compact single-line invariant anchor for Pi context injection and compaction survival. */
  toCompactAnchor(includeFormDetails = true): string {
    const snap = this.snapshot();
    const parts = [
      snap.key_unspecified ? "key=unspecified" : `key=${snap.key}_${snap.mode}`,
      `bpm=${snap.bpm}`,
      snap.variable_meter ? "meter=variable (read current timeline)" : `meter=${snap.meter.numerator}/${snap.meter.denominator}`,
      ...(snap.total_bars > 0 ? [`bars=${snap.total_bars}`] : []),
      ...(snap.active_style_id ? [`style=${snap.active_style_id}`] : []),
      ...(snap.active_form_id ? [`form_id=${snap.active_form_id}`] : []),
      ...(snap.arrangement_spec ? [`policy=${snap.arrangement_spec.policy_id} taste=${snap.arrangement_spec.taste_profile_id}`] : []),
      ...(snap.anchor_section_id ? [`anchor=${snap.anchor_section_id}`] : []),
      ...(snap.song_stage !== "idle" ? [`stage=${snap.song_stage}`] : []),
      ...(snap.active_checkpoint_id ? [`ckpt=${snap.active_checkpoint_id}`] : []),
      ...(snap.revision !== undefined ? [`revision=${snap.revision}`] : []),
      ...(snap.recovery_required ? [snap.disk_reopen_required ? "RECOVERY_REQUIRED=desktop_reopen" : "RECOVERY_REQUIRED=read_current_session_summary"] : []),
      ...(snap.snapshot_corrupt ? ["snapshot_corrupt=preserved_for_recovery"] : []),
    ];
    if (includeFormDetails && snap.sections.length > 0) {
      parts.push(
        `form=[${snap.sections
          .map((s) => `${s.name}:${s.start_bar}-${s.end_bar}${s.status ? `(${s.status})` : ""}`)
          .join(",")}]`,
      );
    }
    if (snap.vocal_receipt) {
      const { track_id, region_id, patch_op, changed_note_ranges, candidate_revision } = snap.vocal_receipt;
      parts.push(`vocal_edit=${patch_op} ${track_id}/${region_id} changed_ranges=${changed_note_ranges.length} candidate_revision=${candidate_revision}`);
    }
    if (snap.vocal_edits) parts.push(`vocal_regions=${snap.vocal_edits.region_count}`);
    if (snap.vocal_notes) {
      const { track_id, region_id, note_count, next_start_frame, end_frame, source_sha256 } = snap.vocal_notes;
      parts.push(`vocal_notes=${track_id}/${region_id} notes=${note_count} source_sha256=${source_sha256} end_frame=${end_frame}${next_start_frame === null ? "" : ` next_start_frame=${next_start_frame}`}`);
    }
    if (includeFormDetails && snap.motifs.length > 0) {
      parts.push(
        `motifs=[${snap.motifs
          .map((m) => `${m.motif_id}@${m.section_id}(${m.role}):${m.summary.slice(0, 48)}`)
          .join(";")}]`,
      );
    }
    const roleEntries = Object.entries(snap.track_roles);
    if (roleEntries.length > 0) {
      parts.push(`roles={${roleEntries.map(([id, r]) => `${id}:${r}`).join(",")}}`);
    }
    if (snap.locked_scopes.length > 0) {
      parts.push(`LOCKED_DO_NOT_MODIFY=[${snap.locked_scopes.map((l) => `${l.target}@${l.start_bar}-${l.end_bar}:${l.reason}`).join(";")}]`);
    }
    if (snap.recent_feedback.length > 0) {
      const latest = snap.recent_feedback[snap.recent_feedback.length - 1]!;
      parts.push(`last_feedback(${latest.artifact_id})="${latest.summary}"`);
    }
    parts.push(`inv_hash=${snap.hash}`);
    return String(redactSecretsAndHostPaths(parts.join(" | ")));
  }

  /** Seamlessly loads both schema_version 2 and legacy schema_version 1 snapshots. */
  static fromSnapshot(raw: Partial<Record<string, any>> | undefined): MusicInvariantsMemory {
    const mem = new MusicInvariantsMemory();
    if (!raw || typeof raw !== "object") return mem;
    // Historical snapshots (including partial arrangement snapshots) predate key provenance.
    if (typeof raw.project_group_id === "string") mem.projectGroupId = raw.project_group_id;
    if (typeof raw.project_operation_id === "string") mem.projectOperationId = raw.project_operation_id;
    mem.keyUnspecified = raw.key_unspecified === true;
    mem.updateTimeline({
      variable_meter: raw.variable_meter === true,
      variable_tempo: raw.variable_tempo === true,
      key: !raw.key_unspecified && typeof raw.key === "string" ? raw.key : undefined,
      mode: raw.mode === "major" || raw.mode === "minor" ? raw.mode : undefined,
      bpm: typeof raw.bpm === "number" ? raw.bpm : undefined,
      numerator: typeof raw.meter?.numerator === "number" ? raw.meter.numerator : undefined,
      denominator: typeof raw.meter?.denominator === "number" ? raw.meter.denominator : undefined,
      total_bars: typeof raw.total_bars === "number" ? raw.total_bars : undefined,
    });
    if (raw.key_unspecified && typeof raw.key === "string") mem.key = raw.key;
    if (typeof raw.active_style_id === "string") mem.setActiveStyle(raw.active_style_id);
    if (typeof raw.active_form_id === "string" || typeof raw.anchor_section_id === "string") {
      mem.setActiveForm(
        typeof raw.active_form_id === "string" ? raw.active_form_id : undefined,
        typeof raw.anchor_section_id === "string" ? raw.anchor_section_id : undefined,
      );
    }
    if (typeof raw.song_stage === "string" && VALID_STAGES.has(raw.song_stage as FullSongStage)) {
      mem.setSongStage(raw.song_stage as FullSongStage);
    }
    if (Array.isArray(raw.sections)) mem.setSections(raw.sections);
    if (raw.arrangement_spec !== undefined) mem.setArrangementSpec(raw.arrangement_spec);
    if (raw.active_arranger && typeof raw.active_arranger.arranger_id === "string" &&
      ["generic", "augment", "delegate_stage"].includes(raw.active_arranger.mode)) {
      mem.setActiveArranger({ arranger_id: raw.active_arranger.arranger_id, mode: raw.active_arranger.mode,
        delegated_stages: Array.isArray(raw.active_arranger.delegated_stages)
          ? raw.active_arranger.delegated_stages.filter((stage: unknown) => typeof stage === "string") : [],
        glue_roles: raw.active_arranger.glue_roles }, raw.arranger_explicit === true);
    }
    if (raw.role_map && typeof raw.role_map === "object") mem.setRoleMap(raw.role_map);
    if (Array.isArray(raw.transition_boundaries)) {
      for (const boundary of raw.transition_boundaries) if (Number.isFinite(boundary)) mem.transitionBoundaries.add(boundary);
    }
    if (typeof raw.session_id === "string") mem.sessionId = raw.session_id;
    if (Number.isSafeInteger(raw.revision) && raw.revision >= 0) mem.revision = raw.revision;
    mem.recordVocalReceipt(raw.vocal_receipt);
    mem.recordVocalRead("vocal_edits", raw.vocal_edits);
    mem.recordVocalRead("vocal_notes", raw.vocal_notes);
    if (mem.revision !== undefined && raw.audit_revision === mem.revision) mem.auditRevision = mem.revision;
    if (mem.revision !== undefined && raw.export_revision === mem.revision) mem.exportRevision = mem.revision;
    if (Array.isArray(raw.transition_ids)) for (const id of raw.transition_ids) if (typeof id === "string") mem.recordTransition(id);
    mem.diskReopenRequired = raw.disk_reopen_required === true;
    mem.recoveryRequired = mem.diskReopenRequired || raw.recovery_required === true;
    mem.snapshotCorrupt = raw.snapshot_corrupt === true;
    if (mem.recoveryRequired || (mem.auditRevision === undefined && (mem.songStage === "locked_export" || raw.audit_revision !== undefined))) {
      mem.invalidateEvidence();
    }
    if (raw.calibration_evidence !== undefined) {
      const evidence = raw.calibration_evidence;
      if (!evidence || typeof evidence.session_id !== "string" || !evidence.session_id ||
        !Number.isSafeInteger(evidence.revision) || evidence.revision < 0 ||
        typeof evidence.policy_id !== "string" || !evidence.policy_id ||
        typeof evidence.binding_fingerprint !== "string" || !evidence.binding_fingerprint) {
        throw new Error("invalid calibration_evidence");
      }
      mem.setCalibrationEvidence(evidence);
    }
    if (raw.anchor_gate !== undefined) {
      const gate = raw.anchor_gate;
      if (!gate || typeof gate.session_id !== "string" || !gate.session_id ||
        typeof gate.section_id !== "string" || !gate.section_id ||
        !Number.isFinite(gate.start_bar) || gate.start_bar < 0 ||
        !Number.isFinite(gate.end_bar) || gate.end_bar <= gate.start_bar ||
        (gate.midi_revision !== undefined && (!Number.isSafeInteger(gate.midi_revision) || gate.midi_revision < 0)) ||
        (gate.audio_revision !== undefined && (!Number.isSafeInteger(gate.audio_revision) || gate.audio_revision < 0)) ||
        (gate.policy_id !== undefined && (typeof gate.policy_id !== "string" || !gate.policy_id)) ||
        typeof gate.passed !== "boolean" || !Array.isArray(gate.blocking_flags) ||
        !gate.blocking_flags.every((flag: unknown) => typeof flag === "string")) {
        throw new Error("invalid anchor_gate");
      }
      mem.setAnchorGate(gate);
    }
    if (Array.isArray(raw.motifs)) {
      for (const m of raw.motifs.slice(-4)) {
        if (m && typeof m.motif_id === "string" && typeof m.summary === "string") {
          mem.upsertMotif({
            motif_id: m.motif_id,
            section_id: typeof m.section_id === "string" ? m.section_id : "anchor",
            role: typeof m.role === "string" ? m.role : "lead",
            summary: m.summary,
          });
        }
      }
    }
    if (raw.track_roles && typeof raw.track_roles === "object") {
      for (const [tid, role] of Object.entries(raw.track_roles)) {
        if (typeof role === "string") mem.registerTrackRole(tid, role);
      }
    }
    if (Array.isArray(raw.checkpoints)) {
      for (const ck of raw.checkpoints) {
        if (typeof ck === "string") mem.recordCheckpoint(ck, false);
      }
    }
    if (typeof raw.active_checkpoint_id === "string") mem.recordCheckpoint(raw.active_checkpoint_id, true);
    if (Array.isArray(raw.locked_scopes)) {
      for (const l of raw.locked_scopes) {
        if (l && typeof l.target === "string" && typeof l.start_bar === "number" && typeof l.end_bar === "number" && l.end_bar > l.start_bar) {
          mem.lockScope({ target: l.target, start_bar: l.start_bar, end_bar: l.end_bar, reason: l.reason, scope_id: l.scope_id });
        }
      }
    }
    if (Array.isArray(raw.recent_feedback)) {
      for (const fb of raw.recent_feedback.slice(-6)) {
        if (fb && typeof fb.artifact_id === "string" && typeof fb.summary === "string") {
          mem.recentFeedback.push(
            Object.freeze({
              artifact_id: fb.artifact_id,
              summary: String(redactSecretsAndHostPaths(fb.summary)).slice(0, 180),
              recorded_at: typeof fb.recorded_at === "string" ? fb.recorded_at : new Date().toISOString(),
            }),
          );
        }
      }
    }
    if (mem.recoveryRequired) {
      mem.invalidateVocalReads();
      mem.invalidateCalibrationEvidence();
      mem.invalidateAnchorGate();
    }
    return mem;
  }

  async saveToFile(filePath: string): Promise<MusicInvariantsSnapshot> {
    const snap = this.snapshot();
    const target = resolve(filePath);
    const save = Promise.resolve(pendingSaves.get(target)).catch(() => undefined).then(async () => {
      await mkdir(dirname(target), { recursive: true });
      if (this.damagedSource === target) {
        await copyFile(target, `${target}.corrupt.${randomUUID()}`, constants.COPYFILE_EXCL);
        this.damagedSource = undefined;
      }
      const tmp = `${target}.tmp.${randomUUID()}`;
      try {
        await writeFile(tmp, `${JSON.stringify(snap, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        await rename(tmp, target);
      } finally {
        await rm(tmp, { force: true });
      }
    });
    pendingSaves.set(target, save);
    try { await save; }
    finally { if (pendingSaves.get(target) === save) pendingSaves.delete(target); }
    return snap;
  }

  static async loadFromFile(filePath: string): Promise<MusicInvariantsMemory> {
    try {
      const text = await readFile(filePath, "utf8");
      const { hash, ...core } = JSON.parse(text);
      // Check the serialized v2 fields before applying defaults or deriving section progress.
      if (![1, 2].includes(core.schema_version) || (core.schema_version === 2 && (
        hash !== snapshotHash(core) || !Array.isArray(core.sections) || !Array.isArray(core.locked_scopes)))) {
        throw new Error("invalid music invariants snapshot");
      }
      return MusicInvariantsMemory.fromSnapshot(core);
    } catch (error) {
      const memory = new MusicInvariantsMemory();
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return memory;
      if ((error as NodeJS.ErrnoException).code) throw error;
      memory.snapshotCorrupt = true;
      memory.damagedSource = resolve(filePath);
      memory.setRecoveryRequired(true);
      return memory;
    }
  }
}
