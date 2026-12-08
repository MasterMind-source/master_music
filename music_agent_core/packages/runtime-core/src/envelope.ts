import { redactSecretsAndHostPaths } from "./security.ts";
export type TaskStatus = "ACTIVE" | "WAITING_USER" | "WAITING_EXTERNAL" | "BLOCKED" | "DELIVERED";
export type TaskEventType = "task_progress" | "task_waiting_user" | "artifact_ready" | "task_blocked" | "task_settled" | "abort_requested" | "steer_queued" | "capability_changed";
export type DeliveryVerdict = "VERIFIED" | "PARTIAL" | "BLOCKED" | "WAITING_USER";

export interface ApprovalRequest {
  readonly approval_id: string;
  readonly task_id: string;
  readonly plan_version: number;
  readonly expected_revision: number;
  readonly protection_scope: readonly string[];
  readonly side_effect_summary: string;
  readonly capability_snapshot_hash?: string;
  readonly engine_session_id?: string;
  readonly engine_revision?: number;
  readonly candidate_summary?: string;
  readonly protection_summary?: string;
  readonly artifact_id?: string;
}

export interface TaskEventEnvelope {
  readonly schema_version: 1;
  readonly event_id: string;
  readonly task_id: string;
  readonly session_id: string;
  readonly branch_id: string;
  readonly sequence: number;
  readonly event_type: TaskEventType;
  readonly task_status: TaskStatus;
  readonly plan_version: number;
  readonly operation_id: string;
  readonly expected_revision: number;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly delivery_verdict?: DeliveryVerdict;
  readonly created_at: string;
}

const EVENT_FIELDS = new Set(["schema_version","event_id","task_id","session_id","branch_id","sequence","event_type","task_status","plan_version","operation_id","expected_revision","payload","delivery_verdict","created_at"]);
const EVENT_TYPES = new Set<TaskEventType>(["task_progress","task_waiting_user","artifact_ready","task_blocked","task_settled","abort_requested","steer_queued","capability_changed"]);
const STATUSES = new Set<TaskStatus>(["ACTIVE","WAITING_USER","WAITING_EXTERNAL","BLOCKED","DELIVERED"]);
const PAYLOAD_FIELDS: Record<TaskEventType, readonly string[]> = {
  task_progress: ["message", "proof_hash", "provider_id", "profile_hash", "recovery_condition", "stage", "capability_snapshot", "capability_changed", "degradation", "evidence_status", "revision_plan", "candidate_branch", "candidate_diff", "protection_diff", "feedback", "audition", "analysis", "stale_artifact", "engine_revision", "artifact_id"],
  task_waiting_user: ["approval_request", "recovery_condition", "reason", "capability_snapshot", "capability_changed", "revision_plan", "candidate_branch", "candidate_diff", "protection_diff", "feedback", "stale_artifact", "engine_revision", "artifact_id"],
  artifact_ready: ["artifact_id", "relative_path", "summary", "recovery_condition", "sha256", "engine_revision", "evidence_status", "availability", "plan_version", "revision_plan"],
  task_blocked: ["reason", "recovery_condition", "missing_capability", "stage", "protection_diff", "revision_plan", "stale_artifact", "engine_revision"],
  task_settled: ["summary", "proof_gap", "reason", "recovery_condition", "evidence_status", "protection_diff", "feedback", "artifact_id"],
  abort_requested: ["reason", "recovery_condition"],
  steer_queued: ["instruction", "recovery_condition"],
  capability_changed: ["message", "capability_snapshot", "capability_changed", "recovery_condition", "revision_plan", "candidate_branch"],
};
const APPROVAL_FIELDS = new Set(["approval_id", "task_id", "plan_version", "expected_revision", "protection_scope", "side_effect_summary", "capability_snapshot_hash", "engine_session_id", "engine_revision", "candidate_summary", "protection_summary", "artifact_id"]);

function strictObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}: expected object`);
  return value as Record<string, unknown>;
}

export function freezeApprovalRequest(request: ApprovalRequest): ApprovalRequest {
  return Object.freeze({ ...request, protection_scope: Object.freeze([...request.protection_scope]) });
}

function isIsoTime(value: unknown): value is string { return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value) && Number.isFinite(Date.parse(value)); }
function validatePayload(value: unknown, depth = 0): void {
  if (depth > 8) throw new Error("TaskEventEnvelope.payload: maximum depth exceeded");
  if (typeof value === "string") { if (value.length > 16_384) throw new Error("TaskEventEnvelope.payload: string too long"); if (/^(?:\/|[A-Za-z]:[\\/])/u.test(value) && value !== "[HOST_PATH]") throw new Error("TaskEventEnvelope.payload: absolute paths are not allowed"); return; }
  if (Array.isArray(value)) { if (value.length > 512) throw new Error("TaskEventEnvelope.payload: array too long"); value.forEach((child) => validatePayload(child, depth + 1)); return; }
  if (value && typeof value === "object") { for (const [key, child] of Object.entries(value)) { if (key.length > 128) throw new Error("TaskEventEnvelope.payload: key too long"); validatePayload(child, depth + 1); } }
}
export function assertValidTaskEventEnvelope(value: unknown): asserts value is TaskEventEnvelope {
  const object = strictObject(value, "TaskEventEnvelope");
  for (const fieldName of Object.keys(object)) if (!EVENT_FIELDS.has(fieldName)) throw new Error(`TaskEventEnvelope: unknown field ${fieldName}`);
  if (object.schema_version !== 1) throw new Error("TaskEventEnvelope: unsupported schema_version");
  for (const field of ["event_id", "task_id", "session_id", "branch_id", "operation_id"] as const) if (typeof object[field] !== "string" || !(object[field] as string).trim()) throw new Error(`TaskEventEnvelope: invalid ${field}`);
  if (!Number.isInteger(object.sequence) || (object.sequence as number) < 1) throw new Error("TaskEventEnvelope: invalid sequence");
  if (!EVENT_TYPES.has(object.event_type as TaskEventType)) throw new Error("TaskEventEnvelope: invalid event_type");
  if (!STATUSES.has(object.task_status as TaskStatus)) throw new Error("TaskEventEnvelope: invalid task_status");
  if (!Number.isInteger(object.plan_version) || (object.plan_version as number) < 1 || !Number.isInteger(object.expected_revision) || (object.expected_revision as number) < 0) throw new Error("TaskEventEnvelope: invalid operation metadata");
  const payload = strictObject(object.payload, "TaskEventEnvelope.payload");
  for (const fieldName of Object.keys(payload)) if (!PAYLOAD_FIELDS[object.event_type as TaskEventType].includes(fieldName)) throw new Error(`TaskEventEnvelope.payload: unknown field ${fieldName}`);
  validatePayload(payload);
  if (object.event_type === "task_waiting_user") {
    const approval = strictObject(payload.approval_request, "approval_request");
    for (const fieldName of Object.keys(approval)) if (!APPROVAL_FIELDS.has(fieldName)) throw new Error(`approval_request: unknown field ${fieldName}`);
    for (const field of ["approval_id", "task_id", "side_effect_summary"] as const) if (typeof approval[field] !== "string" || !(approval[field] as string).trim()) throw new Error(`approval_request.${field}: required`);
    if (!Number.isInteger(approval.plan_version) || (approval.plan_version as number) < 1 || !Number.isInteger(approval.expected_revision) || (approval.expected_revision as number) < 0) throw new Error("approval_request: invalid revision");
    if (!Array.isArray(approval.protection_scope) || approval.protection_scope.length === 0 || approval.protection_scope.some((x) => typeof x !== "string" || !x)) throw new Error("approval_request.protection_scope: required");
  }
  if (object.delivery_verdict !== undefined && !["VERIFIED", "PARTIAL", "BLOCKED", "WAITING_USER"].includes(object.delivery_verdict as string)) throw new Error("TaskEventEnvelope: invalid delivery_verdict");
  if (!isIsoTime(object.created_at)) throw new Error("TaskEventEnvelope: invalid created_at");
}
export function makeEvent(input: Omit<TaskEventEnvelope, "schema_version" | "created_at" | "operation_id"> & { created_at?: string; operation_id?: string; clock?: () => Date }): TaskEventEnvelope {
  const { clock, ...rest } = input;
  const payload = redactSecretsAndHostPaths(rest.payload) as Readonly<Record<string, unknown>>;
  const event = Object.freeze({ schema_version: 1 as const, created_at: rest.created_at ?? (clock ?? (() => new Date()))().toISOString(), ...rest, operation_id: rest.operation_id || `${rest.task_id}:${rest.sequence}`, payload: Object.freeze(payload) });
  assertValidTaskEventEnvelope(event);
  return event;
}
