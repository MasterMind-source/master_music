import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ProofObligation, RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import type { ApprovalRequest } from "../../runtime-core/src/envelope.ts";
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";

export const MUSIC_BRIEF_SCHEMA_VERSION = 1 as const;
export const MUSIC_PLAN_SCHEMA_VERSION = 1 as const;
export const PROTECTION_SCOPES = ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"] as const;
export type ProtectionScope = (typeof PROTECTION_SCOPES)[number];
export type IntentType = "create" | "arrange" | "revise" | "analyze" | "mix";
export type BriefStatus = "READY" | "WAITING_USER";

export interface MusicBrief {
  readonly schema_version: 1;
  readonly brief_id: string;
  readonly task_id: string;
  readonly intent_type: IntentType;
  readonly target_duration_bars?: number;
  readonly target_duration_seconds?: number;
  readonly style?: string;
  readonly mood?: string;
  readonly tempo?: { readonly bpm: number; readonly numerator: number; readonly denominator: number };
  readonly instrumentation?: readonly string[];
  readonly hard_constraints: readonly string[];
  readonly protection_preferences: Readonly<Record<ProtectionScope, string>>;
  readonly audited_defaults: readonly string[];
}

export interface ClarificationQuestion { readonly id: string; readonly prompt: string; readonly impact: "high" | "medium" | "low"; readonly reason: string; }
export interface BriefClarificationDecision { readonly status: BriefStatus; readonly brief?: MusicBrief; readonly questions: readonly ClarificationQuestion[]; readonly defaults: readonly string[]; }

const BRIEF_FIELDS = new Set(["schema_version", "brief_id", "task_id", "intent_type", "target_duration_bars", "target_duration_seconds", "style", "mood", "tempo", "instrumentation", "hard_constraints", "protection_preferences", "audited_defaults"]);
const TEMPO_FIELDS = new Set(["bpm", "numerator", "denominator"]);
const INTENTS = new Set<IntentType>(["create", "arrange", "revise", "analyze", "mix"]);
const PROTECTION_FIELD_SET = new Set<string>(PROTECTION_SCOPES);

function objectOf(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}: expected object`);
  return value as Record<string, unknown>;
}
function rejectUnknown(value: Record<string, unknown>, allowed: Set<string>, label: string): void {
  for (const key of Object.keys(value)) if (!allowed.has(key)) throw new Error(`${label}: unknown field ${key}`);
}
function requireString(value: unknown, label: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`${label}: expected non-empty string`); return value; }
function requireInt(value: unknown, label: string, min = 0): number { if (!Number.isInteger(value) || (value as number) < min) throw new Error(`${label}: expected integer >= ${min}`); return value as number; }

export function parseMusicBrief(input: unknown): MusicBrief {
  const raw = objectOf(input, "MusicBrief"); rejectUnknown(raw, BRIEF_FIELDS, "MusicBrief");
  if (raw.schema_version !== 1) throw new Error("MusicBrief: unsupported schema_version");
  requireString(raw.brief_id, "brief_id"); requireString(raw.task_id, "task_id");
  if (!INTENTS.has(raw.intent_type as IntentType)) throw new Error("MusicBrief: invalid intent_type");
  if (raw.target_duration_bars !== undefined) requireInt(raw.target_duration_bars, "target_duration_bars", 1);
  if (raw.target_duration_seconds !== undefined && (typeof raw.target_duration_seconds !== "number" || raw.target_duration_seconds <= 0)) throw new Error("target_duration_seconds: expected positive number");
  for (const field of ["style", "mood"] as const) if (raw[field] !== undefined) requireString(raw[field], field);
  if (raw.tempo !== undefined) {
    const tempo = objectOf(raw.tempo, "tempo"); rejectUnknown(tempo, TEMPO_FIELDS, "tempo");
    requireInt(tempo.bpm, "tempo.bpm", 1); requireInt(tempo.numerator, "tempo.numerator", 1); requireInt(tempo.denominator, "tempo.denominator", 1);
  }
  for (const field of ["instrumentation", "hard_constraints", "audited_defaults"] as const) {
    if (raw[field] !== undefined && (!Array.isArray(raw[field]) || raw[field].some((item) => typeof item !== "string"))) throw new Error(`${field}: expected string[]`);
  }
  const protections = objectOf(raw.protection_preferences, "protection_preferences"); rejectUnknown(protections, PROTECTION_FIELD_SET, "protection_preferences");
  for (const scope of PROTECTION_SCOPES) if (typeof protections[scope] !== "string") throw new Error(`protection_preferences.${scope}: expected string`);
  return Object.freeze({ ...raw, hard_constraints: Object.freeze([...(raw.hard_constraints as string[] | undefined ?? [])]), instrumentation: Object.freeze([...(raw.instrumentation as string[] | undefined ?? [])]), audited_defaults: Object.freeze([...(raw.audited_defaults as string[] | undefined ?? [])]), protection_preferences: Object.freeze({ ...(protections as Record<ProtectionScope, string>) }), ...(raw.tempo ? { tempo: Object.freeze({ ...(raw.tempo as object) }) } : {}) }) as MusicBrief;
}

export function decideMusicBriefClarification(input: Partial<Omit<MusicBrief, "schema_version" | "protection_preferences" | "hard_constraints" | "audited_defaults">> & { protection_preferences?: Partial<Record<ProtectionScope, string>>; hard_constraints?: string[]; request_text?: string; target_objects?: readonly string[] }): BriefClarificationDecision {
  const intent = input.intent_type;
  if (!intent) return { status: "WAITING_USER", questions: [{ id: "intent_type", prompt: "这次是新建、编曲、修订、分析还是混音？", impact: "high", reason: "意图决定可执行范围和副作用" }], defaults: [] };
  const questions: ClarificationQuestion[] = [];
  if ((intent === "create" || intent === "arrange") && input.target_duration_bars === undefined && input.target_duration_seconds === undefined) questions.push({ id: "target_length", prompt: "请确认目标长度（小节数或秒数）。", impact: "high", reason: "长度错误会导致曲式与后续工程反复返工" });
  const vagueRevision = typeof input.request_text === "string" && /(处理|这些轨|多个对象|全部)/u.test(input.request_text);
  if (intent === "revise" && (vagueRevision || !input.target_objects?.length || !input.protection_preferences || Object.keys(input.protection_preferences).length === 0)) questions.push({ id: "revision_scope", prompt: "请说明要修改的对象与范围，并确认哪些内容必须保护。", impact: "high", reason: "模糊的多对象修改不能安全猜测覆盖范围" });
  if (intent === "create" && !input.instrumentation) questions.push({ id: "instrumentation", prompt: "请确认主要配器角色；也可接受默认小编制。", impact: "medium", reason: "配器会影响声部安排与后续返工" });
  const defaults: string[] = [];
  if (!input.style) defaults.push("style=未指定，采用中性流派占位并在骨架审批时确认");
  if (!input.mood) defaults.push("mood=未指定，采用平衡动态弧线");
  if (!input.tempo) defaults.push("tempo=120 BPM, 4/4");
  if (questions.length > 0) return { status: "WAITING_USER", questions: Object.freeze(questions), defaults: Object.freeze(defaults) };
  const protections = Object.fromEntries(PROTECTION_SCOPES.map((scope) => [scope, input.protection_preferences?.[scope] ?? "preserve"])) as Record<ProtectionScope, string>;
  const brief = parseMusicBrief({ schema_version: 1, brief_id: input.brief_id ?? `brief:${input.task_id ?? "unassigned"}`, task_id: input.task_id ?? "task:unassigned", intent_type: intent, target_duration_bars: input.target_duration_bars, target_duration_seconds: input.target_duration_seconds, style: input.style ?? "neutral", mood: input.mood ?? "balanced", tempo: input.tempo ?? { bpm: 120, numerator: 4, denominator: 4 }, instrumentation: input.instrumentation ?? ["harmony", "bass", "rhythm"], hard_constraints: input.hard_constraints ?? [], protection_preferences: protections, audited_defaults: defaults });
  return { status: "READY", brief, questions: [], defaults: Object.freeze(defaults) };
}
export const clarifyMusicBrief = decideMusicBriefClarification;
export const evaluateBriefClarification = decideMusicBriefClarification;

export interface Section { readonly id: string; readonly name: string; readonly start_bar: number; readonly end_bar: number; readonly role?: string; }
export interface TrackRole { readonly track_id: string; readonly role: string; readonly register?: { readonly min: number; readonly max: number }; readonly required?: boolean; readonly notes?: readonly Note[]; }
export interface Note { readonly pitch: number; readonly start: number; readonly duration: number; readonly velocity: number; }
export interface SkeletonPayload { readonly kind: "Skeleton"; readonly key: string; readonly scale: string; readonly bpm: number; readonly time_signature: { readonly numerator: number; readonly denominator: number }; readonly total_bars: number; readonly sections: readonly Section[]; readonly track_roles: readonly TrackRole[]; readonly dynamics_arc: readonly string[]; readonly protection_scopes: readonly ProtectionScope[]; }
export interface Candidate { readonly candidate_id: string; readonly summary: string; readonly rationale: string; }
export interface ElaborationPayload { readonly kind: "Elaboration"; readonly sections: readonly { readonly section_id: string; readonly harmony_progression: readonly string[]; readonly texture_density: number; readonly voice_ranges: Readonly<Record<string, { readonly min: number; readonly max: number }>>; readonly mix_space_intent: string }[]; readonly candidates: readonly Candidate[]; readonly tracks: readonly TrackRole[]; }
export interface MusicPlanEnvelope<P extends SkeletonPayload | ElaborationPayload = SkeletonPayload | ElaborationPayload> { readonly schema_version: 1; readonly plan_id: string; readonly parent_plan_id: string | null; readonly plan_version: number; readonly task_id: string; readonly engine_session_id: string; readonly engine_revision: number; readonly capability_snapshot_hash: string; readonly payload: P; }
export type MusicPlan = MusicPlanEnvelope;

const ENVELOPE_FIELDS = new Set(["schema_version", "plan_id", "parent_plan_id", "plan_version", "task_id", "engine_session_id", "engine_revision", "capability_snapshot_hash", "payload"]);
const SKELETON_FIELDS = new Set(["kind", "key", "scale", "bpm", "time_signature", "total_bars", "sections", "track_roles", "dynamics_arc", "protection_scopes"]);
const ELAB_FIELDS = new Set(["kind", "sections", "candidates", "tracks"]);
const SECTION_FIELDS = new Set(["id", "name", "start_bar", "end_bar", "role"]);
const TRACK_FIELDS = new Set(["track_id", "role", "register", "required", "notes"]);
const NOTE_FIELDS = new Set(["pitch", "start", "duration", "velocity"]);

function parseNote(value: unknown, label: string): Note { const raw = objectOf(value, label); rejectUnknown(raw, NOTE_FIELDS, label); requireInt(raw.pitch, `${label}.pitch`, 0); if ((raw.pitch as number) > 127) throw new Error(`${label}.pitch: expected <= 127`); if (typeof raw.start !== "number" || !Number.isFinite(raw.start) || raw.start < 0) throw new Error(`${label}.start: expected >= 0`); if (typeof raw.duration !== "number" || !Number.isFinite(raw.duration) || raw.duration <= 0) throw new Error(`${label}.duration: expected > 0`); requireInt(raw.velocity, `${label}.velocity`, 0); if ((raw.velocity as number) > 127) throw new Error(`${label}.velocity: expected <= 127`); return Object.freeze({ pitch: raw.pitch as number, start: raw.start as number, duration: raw.duration as number, velocity: raw.velocity as number }); }
function parseTrack(value: unknown, label: string): TrackRole { const raw = objectOf(value, label); rejectUnknown(raw, TRACK_FIELDS, label); requireString(raw.track_id, `${label}.track_id`); requireString(raw.role, `${label}.role`); if (raw.register !== undefined) { const reg = objectOf(raw.register, `${label}.register`); rejectUnknown(reg, new Set(["min", "max"]), `${label}.register`); requireInt(reg.min, `${label}.register.min`, 0); requireInt(reg.max, `${label}.register.max`, 0); if ((reg.min as number) > 127 || (reg.max as number) > 127 || (reg.min as number) > (reg.max as number)) throw new Error(`${label}.register: invalid range`); } if (raw.required !== undefined && typeof raw.required !== "boolean") throw new Error(`${label}.required: expected boolean`); if (raw.notes !== undefined && (!Array.isArray(raw.notes) || raw.notes.some((n) => { parseNote(n, label + ".notes"); return false; }))) throw new Error(`${label}.notes: expected Note[]`); return Object.freeze({ ...raw, ...(raw.notes ? { notes: Object.freeze((raw.notes as unknown[]).map((n, i) => parseNote(n, `${label}.notes[${i}]`))) } : {}) }) as TrackRole; }
function parseSection(value: unknown, label: string): Section { const raw = objectOf(value, label); rejectUnknown(raw, SECTION_FIELDS, label); requireString(raw.id, `${label}.id`); requireString(raw.name, `${label}.name`); requireInt(raw.start_bar, `${label}.start_bar`, 1); requireInt(raw.end_bar, `${label}.end_bar`, 1); if ((raw.end_bar as number) < (raw.start_bar as number)) throw new Error(`${label}: end_bar before start_bar`); if (raw.role !== undefined) requireString(raw.role, `${label}.role`); return Object.freeze({ id: raw.id as string, name: raw.name as string, start_bar: raw.start_bar as number, end_bar: raw.end_bar as number, ...(raw.role !== undefined ? { role: raw.role as string } : {}) }); }

function parsePayload(value: unknown): SkeletonPayload | ElaborationPayload {
  const raw = objectOf(value, "MusicPlan.payload");
  if (raw.kind === "Skeleton") { rejectUnknown(raw, SKELETON_FIELDS, "Skeleton"); requireString(raw.key, "Skeleton.key"); requireString(raw.scale, "Skeleton.scale"); requireInt(raw.bpm, "Skeleton.bpm", 1); const time = objectOf(raw.time_signature, "Skeleton.time_signature"); rejectUnknown(time, new Set(["numerator", "denominator"]), "time_signature"); requireInt(time.numerator, "time_signature.numerator", 1); requireInt(time.denominator, "time_signature.denominator", 1); if (![1, 2, 4, 8, 16, 32].includes(time.denominator as number)) throw new Error("time_signature.denominator: unsupported denominator"); requireInt(raw.total_bars, "Skeleton.total_bars", 1); if (!Array.isArray(raw.sections) || raw.sections.length === 0) throw new Error("Skeleton.sections: expected non-empty array"); if (!Array.isArray(raw.track_roles) || raw.track_roles.length === 0) throw new Error("Skeleton.track_roles: expected non-empty array"); if (!Array.isArray(raw.dynamics_arc) || raw.dynamics_arc.some((x) => typeof x !== "string")) throw new Error("Skeleton.dynamics_arc: expected string[]"); if (!Array.isArray(raw.protection_scopes) || raw.protection_scopes.some((x) => !PROTECTION_SCOPES.includes(x as ProtectionScope))) throw new Error("Skeleton.protection_scopes: invalid scope"); return Object.freeze({ kind: "Skeleton", key: raw.key as string, scale: raw.scale as string, bpm: raw.bpm as number, time_signature: Object.freeze({ ...(time as { numerator: number; denominator: number }) }), total_bars: raw.total_bars as number, sections: Object.freeze((raw.sections as unknown[]).map((x, i) => parseSection(x, `Skeleton.sections[${i}]`))), track_roles: Object.freeze((raw.track_roles as unknown[]).map((x, i) => parseTrack(x, `Skeleton.track_roles[${i}]`))), dynamics_arc: Object.freeze([...(raw.dynamics_arc as string[])]), protection_scopes: Object.freeze([...(raw.protection_scopes as ProtectionScope[])]) }); }
  if (raw.kind === "Elaboration") { rejectUnknown(raw, ELAB_FIELDS, "Elaboration"); if (!Array.isArray(raw.sections) || raw.sections.length === 0) throw new Error("Elaboration.sections: expected non-empty array"); if (!Array.isArray(raw.candidates)) throw new Error("Elaboration.candidates: expected array"); if (!Array.isArray(raw.tracks) || raw.tracks.length === 0) throw new Error("Elaboration.tracks: expected non-empty array"); const sections = (raw.sections as unknown[]).map((x, i) => { const s = objectOf(x, `Elaboration.sections[${i}]`); rejectUnknown(s, new Set(["section_id", "harmony_progression", "texture_density", "voice_ranges", "mix_space_intent"]), `Elaboration.sections[${i}]`); requireString(s.section_id, "section_id"); if (!Array.isArray(s.harmony_progression) || s.harmony_progression.some((x) => typeof x !== "string")) throw new Error("harmony_progression: expected string[]"); if (typeof s.texture_density !== "number" || !Number.isFinite(s.texture_density) || s.texture_density < 0 || s.texture_density > 1) throw new Error("texture_density: expected 0..1"); const ranges = objectOf(s.voice_ranges, "voice_ranges"); for (const [role, range] of Object.entries(ranges)) { const r = objectOf(range, `voice_ranges.${role}`); rejectUnknown(r, new Set(["min", "max"]), `voice_ranges.${role}`); requireInt(r.min, `voice_ranges.${role}.min`, 0); requireInt(r.max, `voice_ranges.${role}.max`, 0); if ((r.min as number) > (r.max as number) || (r.max as number) > 127) throw new Error(`voice_ranges.${role}: invalid range`); } requireString(s.mix_space_intent, "mix_space_intent"); return Object.freeze({ section_id: s.section_id as string, harmony_progression: Object.freeze([...(s.harmony_progression as string[])]), texture_density: s.texture_density as number, voice_ranges: Object.freeze(ranges as Record<string, { min: number; max: number }>), mix_space_intent: s.mix_space_intent as string }); }); const candidates = (raw.candidates as unknown[]).map((x, i) => { const c = objectOf(x, `candidate[${i}]`); rejectUnknown(c, new Set(["candidate_id", "summary", "rationale"]), `candidate[${i}]`); return Object.freeze({ candidate_id: requireString(c.candidate_id, "candidate_id"), summary: requireString(c.summary, "summary"), rationale: requireString(c.rationale, "rationale") }); }); return Object.freeze({ kind: "Elaboration", sections: Object.freeze(sections), candidates: Object.freeze(candidates), tracks: Object.freeze((raw.tracks as unknown[]).map((x, i) => parseTrack(x, `Elaboration.tracks[${i}]`))) }); }
  throw new Error("MusicPlan.payload.kind: expected Skeleton or Elaboration");
}

export function parseMusicPlan(input: unknown): MusicPlan {
  const raw = objectOf(input, "MusicPlan"); rejectUnknown(raw, ENVELOPE_FIELDS, "MusicPlan"); if (raw.schema_version !== 1) throw new Error("MusicPlan: unsupported schema_version"); requireString(raw.plan_id, "plan_id"); if (raw.parent_plan_id !== null && typeof raw.parent_plan_id !== "string") throw new Error("parent_plan_id: expected string|null"); requireInt(raw.plan_version, "plan_version", 1); requireString(raw.task_id, "task_id"); requireString(raw.engine_session_id, "engine_session_id"); requireInt(raw.engine_revision, "engine_revision", 0); requireString(raw.capability_snapshot_hash, "capability_snapshot_hash"); return Object.freeze({ schema_version: 1, plan_id: raw.plan_id as string, parent_plan_id: raw.parent_plan_id as string | null, plan_version: raw.plan_version as number, task_id: raw.task_id as string, engine_session_id: raw.engine_session_id as string, engine_revision: raw.engine_revision as number, capability_snapshot_hash: raw.capability_snapshot_hash as string, payload: parsePayload(raw.payload) });
}
export const validateMusicPlanEnvelope = parseMusicPlan;
export type PlanMigration = (input: unknown) => unknown;
const migrations = new Map<string, PlanMigration>();
export function registerMusicPlanMigration(from: number, to: number, migration: PlanMigration): void { migrations.set(`${from}->${to}`, migration); }
export function migrateMusicPlan(input: unknown, targetVersion = 1): MusicPlan { let value = input; const initial = objectOf(value, "MusicPlan").schema_version; if (typeof initial !== "number") throw new Error("MusicPlan: missing schema_version"); let version = initial; while (version < targetVersion) { const migration = migrations.get(`${version}->${version + 1}`); if (!migration) throw new Error(`MusicPlan: missing migration ${version}->${version + 1}`); value = migration(value); version += 1; } return parseMusicPlan(value); }

export function createSkeletonPlan(input: Omit<MusicPlanEnvelope<SkeletonPayload>, "payload"> & { payload: Omit<SkeletonPayload, "kind"> }): MusicPlanEnvelope<SkeletonPayload> { return parseMusicPlan({ ...input, payload: { kind: "Skeleton", ...input.payload } }) as MusicPlanEnvelope<SkeletonPayload>; }
export function createElaborationPlan(input: Omit<MusicPlanEnvelope<ElaborationPayload>, "payload"> & { payload: Omit<ElaborationPayload, "kind"> }): MusicPlanEnvelope<ElaborationPayload> { return parseMusicPlan({ ...input, payload: { kind: "Elaboration", ...input.payload } }) as MusicPlanEnvelope<ElaborationPayload>; }

export interface ValidationFinding { readonly category: "fact" | "heuristic" | "human_required"; readonly code: string; readonly passed: boolean; readonly message: string; }
export interface ThreeWayValidationResult { readonly fact: { readonly passed: boolean; readonly findings: readonly ValidationFinding[] }; readonly heuristic: { readonly findings: readonly ValidationFinding[] }; readonly human_required: { readonly status: "unverified"; readonly human_listened: false; readonly findings: readonly ValidationFinding[] }; readonly proof_obligations: readonly ProofObligation[]; }

export function validateMusicPlan(planInput: unknown): ThreeWayValidationResult {
  let plan: MusicPlan; try { plan = parseMusicPlan(planInput); } catch (error) { const finding = { category: "fact" as const, code: "invalid_envelope", passed: false, message: String(error) }; const invalidProof: ProofObligation = { id: "music-plan-facts:invalid", description: "MusicPlan envelope must parse", verify: () => false }; return { fact: { passed: false, findings: [finding] }, heuristic: { findings: [] }, human_required: { status: "unverified", human_listened: false, findings: [{ category: "human_required", code: "audition_pending", passed: false, message: "人工试听尚未完成" }] }, proof_obligations: [invalidProof] }; }
  const facts: ValidationFinding[] = []; const heuristic: ValidationFinding[] = [];
  const payload = plan.payload; const sections = payload.kind === "Skeleton" ? payload.sections : [];
  if (sections.length > 0) { let cursor = sections[0]!.start_bar; for (const section of sections) { const continuous = section.start_bar === cursor && (cursor !== sections[0]!.start_bar || section.start_bar === 1); facts.push({ category: "fact", code: "section_continuity", passed: continuous, message: continuous ? `${section.id} continuous` : `${section.id} has a gap or overlap` }); cursor = section.end_bar + 1; } const total = payload.kind === "Skeleton" ? payload.total_bars : cursor - 1; facts.push({ category: "fact", code: "section_bounds", passed: cursor - 1 <= total, message: cursor - 1 <= total ? "sections within total bars" : "sections exceed total bars" }); }
  const tracks = payload.kind === "Skeleton" ? payload.track_roles : payload.tracks;
  const required = tracks.filter((track) => track.required === true);
  facts.push({ category: "fact", code: "required_tracks", passed: tracks.some((track) => track.required !== false), message: tracks.some((track) => track.required !== false) ? "required track present" : "no required track" });
  const specifiedRequired = required.filter((track) => track.notes !== undefined);
  facts.push({ category: "fact", code: "required_track_content", passed: specifiedRequired.every((track) => (track.notes?.length ?? 0) > 0), message: specifiedRequired.every((track) => (track.notes?.length ?? 0) > 0) ? "specified required tracks are non-empty" : "a specified required track is empty" });
  const maxBars = payload.kind === "Skeleton" ? payload.total_bars : undefined;
  for (const track of tracks) for (const note of track.notes ?? []) { facts.push({ category: "fact", code: "pitch_range", passed: note.pitch >= 0 && note.pitch <= 127, message: note.pitch >= 0 && note.pitch <= 127 ? "pitch in MIDI range" : "pitch out of range" }); facts.push({ category: "fact", code: "velocity_range", passed: note.velocity >= 0 && note.velocity <= 127, message: note.velocity >= 0 && note.velocity <= 127 ? "velocity in range" : "velocity out of range" }); facts.push({ category: "fact", code: "note_time_bounds", passed: maxBars === undefined || note.start + note.duration <= maxBars * 4, message: maxBars === undefined || note.start + note.duration <= maxBars * 4 ? "note within planned timeline" : "note exceeds planned timeline" }); }
  if (payload.kind === "Skeleton") facts.push({ category: "fact", code: "tempo_time_consistency", passed: payload.bpm > 0 && payload.time_signature.numerator > 0 && payload.time_signature.denominator > 0, message: "tempo and time signature are positive and consistent" });
  if (payload.kind === "Skeleton") { const ranges = tracks.flatMap((track) => track.register ? [{ track, register: track.register }] : []); if (ranges.length > 1) heuristic.push({ category: "heuristic", code: "voice_range_overlap", passed: true, message: "声部音域可能重叠，请人工检查织体清晰度" }); if (payload.sections.length > 1) heuristic.push({ category: "heuristic", code: "density_contrast", passed: true, message: "段落密度对比为启发式提示" }); }
  const human = [{ category: "human_required" as const, code: "audition_pending", passed: false, message: "人工试听尚未完成" }];
  const proof_obligations: ProofObligation[] = [{ id: `music-plan-facts:${plan.plan_id}:v${plan.plan_version}`, description: "MusicPlan deterministic fact validation", verify: () => facts.every((finding) => finding.passed) }];
  return { fact: { passed: facts.every((finding) => finding.passed), findings: Object.freeze(facts) }, heuristic: { findings: Object.freeze(heuristic) }, human_required: { status: "unverified", human_listened: false, findings: Object.freeze(human) }, proof_obligations: Object.freeze(proof_obligations) };
}
export function registerMusicPlanProofObligations(runtime: RuntimeEngine, plan: unknown): ThreeWayValidationResult { const result = validateMusicPlan(plan); runtime.registerProofObligations(result.proof_obligations); return result; }

export function buildMusicPlanApprovalRequest(planInput: unknown, expectedRevision: number, sideEffectSummary: string): ApprovalRequest {
  const plan = parseMusicPlan(planInput); const protection = plan.payload.kind === "Skeleton" ? plan.payload.protection_scopes : PROTECTION_SCOPES;
  return Object.freeze({ approval_id: `${plan.task_id}:plan:${plan.plan_version}`, task_id: plan.task_id, plan_version: plan.plan_version, expected_revision: expectedRevision, protection_scope: Object.freeze([...protection]), side_effect_summary: sideEffectSummary, capability_snapshot_hash: plan.capability_snapshot_hash, engine_session_id: plan.engine_session_id, engine_revision: plan.engine_revision, candidate_summary: plan.payload.kind === "Elaboration" ? plan.payload.candidates.map((candidate) => candidate.summary).join(" | ") : "skeleton approval", protection_summary: protection.join(", ") });
}

export interface DesignRecordInput { readonly task_id: string; readonly plan_version: number; readonly intent: string; readonly assumptions: readonly string[]; readonly rationale: readonly string[]; readonly diff: string; readonly validation: ThreeWayValidationResult; readonly artifact_refs?: readonly string[]; readonly degradations?: readonly string[]; readonly artifact_ledger?: readonly unknown[]; readonly evidence?: Readonly<Record<string, string>>; }
function sanitize(value: unknown): string { return JSON.stringify(redactSecretsAndHostPaths(value), null, 2); }
export class MusicDesignLogWriter {
  readonly directory: string;
  constructor(directory: string) { if (!isAbsolute(directory)) throw new Error("design log directory must be absolute"); this.directory = resolve(directory); }
  private safeTask(taskId: string): string { if (!/^[A-Za-z0-9._-]+$/u.test(taskId)) throw new Error("task_id rejected for controlled design log path"); return taskId; }
  async write(input: DesignRecordInput): Promise<string> { const task = this.safeTask(input.task_id); if (!Number.isInteger(input.plan_version) || input.plan_version < 1) throw new Error("plan_version must be positive"); const taskDir = join(this.directory, task); await mkdir(taskDir, { recursive: true }); const file = join(taskDir, `v${input.plan_version}.md`); const rel = relative(this.directory, file); if (rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("design log path escaped controlled directory"); const body = `# Music Design Decision Record\n\n- task_id: ${task}\n- plan_version: ${input.plan_version}\n- record_owner: Agent Core\n\n## Intent and audited assumptions\n\n${sanitize({ intent: input.intent, assumptions: input.assumptions })}\n\n## Musical concept and selection rationale\n\n${sanitize(input.rationale)}\n\n## Version evolution diff\n\n${sanitize(input.diff)}\n\n## Three-way evaluation\n\n### fact\n\n${sanitize(input.validation.fact)}\n\n### heuristic (advisory only)\n\n${sanitize(input.validation.heuristic)}\n\n### human_required\n\n${sanitize(input.validation.human_required)}\n\n## Artifact references\n\n${sanitize(input.artifact_refs ?? [])}\n\n## Capability degradations and refusal reasons\n\n${sanitize(input.degradations ?? [])}\n\n## Artifact ledger (technical evidence is separate from human listening)\n\n${sanitize(input.artifact_ledger ?? [])}\n\n## Evidence status\n\n${sanitize(input.evidence ?? { technical_rendered: "not_rendered", human_listened: "unverified" })}\n`; await writeFile(file, body, { encoding: "utf8", mode: 0o600, flag: "wx" }); return file; }
  async read(taskId: string, planVersion: number): Promise<string> { return readFile(join(this.directory, this.safeTask(taskId), `v${planVersion}.md`), "utf8"); }
}
export function hashCapabilitySnapshot(snapshot: unknown): string { return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"); }

export * from "./orchestrator.ts";

export * from "./revision.ts";

export * from "./composition.ts";
export * from "./self-check.ts";
export * from "./music-memory.ts";
export * from "./section-planner.ts";

export * from "./full-song-orchestrator.ts";
