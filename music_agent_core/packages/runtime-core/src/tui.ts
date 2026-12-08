import type { ApprovalRequest, TaskEventEnvelope, TaskStatus } from "./envelope.ts";
import { redactSecretsAndHostPaths } from "./security.ts";

export interface TaskViewModel {
  readonly taskId: string;
  readonly status: TaskStatus;
  readonly progress: readonly string[];
  readonly memorySummary: string;
  readonly approvalRequest?: ApprovalRequest;
  readonly artifactId?: string;
  readonly artifactEvidence?: string;
  readonly capabilityFreshness?: string;
  readonly capabilityChanged?: boolean;
  readonly lastEventType?: string;
  readonly queuedSteers: number;
  readonly deliveryVerdict?: string;
  readonly recoveryAction?: "PARTIAL_CONTINUE" | "BLOCKED_RECOVER";
  readonly candidateBranches: readonly string[];
  readonly protectionDiff?: string;
  readonly feedbackStatus?: string;
  readonly auditionStatus?: string;
  readonly analysisStatus?: string;
  readonly recoveryHint?: string;
  readonly planSummary?: string;
}

export function projectTaskViewModel(events: readonly TaskEventEnvelope[]): TaskViewModel {
  if (events.length === 0) throw new Error("TaskViewModel requires at least one event");
  const progress: string[] = [];
  let approvalRequest: ApprovalRequest | undefined;
  let artifactId: string | undefined;
  let status = events[events.length - 1].task_status;
  let queuedSteers = 0;
  let deliveryVerdict: string | undefined;
  let recoveryAction: TaskViewModel["recoveryAction"];
  const candidateBranches: string[] = [];
  let protectionDiff: string | undefined;
  let feedbackStatus: string | undefined;
  let auditionStatus: string | undefined;
  let analysisStatus: string | undefined;
  let recoveryHint: string | undefined;
  let artifactEvidence: string | undefined;
  let capabilityFreshness: string | undefined;
  let capabilityChanged = false;
  for (const event of events) {
    if (event.event_type === "task_progress") progress.push(String(event.payload.message ?? ""));
    if (event.event_type === "task_waiting_user") approvalRequest = event.payload.approval_request as ApprovalRequest;
    if (event.event_type === "artifact_ready") { artifactId = String(event.payload.artifact_id ?? ""); artifactEvidence = String(event.payload.evidence_status ?? ""); }
    if (event.payload.capability_snapshot && typeof event.payload.capability_snapshot === "object") {
      const snapshot = event.payload.capability_snapshot as { captured_at?: string; ttl?: number };
      capabilityFreshness = snapshot.captured_at && snapshot.ttl !== undefined ? `${snapshot.captured_at} ttl=${snapshot.ttl}ms` : "captured";
    }
    if (event.payload.capability_changed === true || event.payload.recovery_condition === "capability_changed") capabilityChanged = true;
    if (event.event_type === "steer_queued") queuedSteers += 1;
    if (event.payload.candidate_branch) candidateBranches.push(String(event.payload.candidate_branch));
    if (event.payload.candidate_diff) candidateBranches.push(`diff:${String(event.payload.candidate_diff)}`);
    if (event.payload.protection_diff) { const diff = event.payload.protection_diff as { passed?: boolean }; protectionDiff = diff.passed === true ? "PASS" : diff.passed === false ? "FAIL" : "PENDING"; }
    if (event.payload.feedback) feedbackStatus = String((event.payload.feedback as { status?: string }).status ?? event.payload.feedback);
    if (event.payload.audition) auditionStatus = String((event.payload.audition as { status?: string }).status ?? event.payload.audition);
    if (event.payload.analysis) analysisStatus = String((event.payload.analysis as { status?: string }).status ?? event.payload.analysis);
    if (event.payload.recovery_condition || event.delivery_verdict === "PARTIAL" || event.task_status === "BLOCKED") recoveryHint = "先只读核对 session_summary，再 /recover";
    if (event.delivery_verdict) deliveryVerdict = event.delivery_verdict;
    if (event.delivery_verdict === "PARTIAL") recoveryAction = "PARTIAL_CONTINUE";
    if (event.delivery_verdict === "BLOCKED" || event.payload.recovery_condition === "RECOVERY_REQUIRED") recoveryAction = "BLOCKED_RECOVER";
    status = event.task_status;
  }
  const model: TaskViewModel = Object.freeze({ taskId: events[0].task_id, status, progress: Object.freeze(progress), memorySummary: progress.at(-1) ?? "", approvalRequest, artifactId, artifactEvidence, capabilityFreshness, capabilityChanged, lastEventType: events.at(-1)?.event_type, queuedSteers, deliveryVerdict, recoveryAction, candidateBranches: Object.freeze(candidateBranches), protectionDiff, feedbackStatus, auditionStatus, analysisStatus, recoveryHint });
  return model;
}

function charDisplayWidth(cp: number): number {
  if (cp === 0 || (cp >= 0x0300 && cp <= 0x036f)) return 0;
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charDisplayWidth(ch.codePointAt(0) ?? 0);
  return width;
}

function truncateDisplay(text: string, maxWidth: number): string {
  let width = 0;
  let out = "";
  for (const ch of text) {
    const cw = charDisplayWidth(ch.codePointAt(0) ?? 0);
    if (width + cw > maxWidth) break;
    out += ch;
    width += cw;
  }
  return out;
}

function padEndDisplay(text: string, targetWidth: number): string {
  const pad = Math.max(0, targetWidth - displayWidth(text));
  return `${text}${" ".repeat(pad)}`;
}

function wrap(text: string, width: number): string[] {
  const lim = Math.max(8, width);
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const source = raw || "-";
    let cur = "";
    let curW = 0;
    for (const ch of source) {
      const cw = charDisplayWidth(ch.codePointAt(0) ?? 0);
      if (curW + cw > lim && cur.length > 0) {
        out.push(cur);
        cur = ch;
        curW = cw;
      } else {
        cur += ch;
        curW += cw;
      }
    }
    out.push(cur || "-");
  }
  return out;
}
/** Human-readable, secret/path-redacted workbench view. */
export function renderWorkbenchPanel(model: TaskViewModel, width = 100): string {
  const w = Math.max(32, width);
  const inner = w - 4;
  const card = (rawTitle: string, rawBody: string) => {
    const title = truncateDisplay(String(redactSecretsAndHostPaths(rawTitle)), Math.max(4, w - 6));
    const body = String(redactSecretsAndHostPaths(rawBody || "-"));
    return [
      `┌─ ${title} ${"─".repeat(Math.max(1, w - displayWidth(title) - 5))}┐`,
      ...wrap(body, inner).map((x) => `│ ${padEndDisplay(x, inner)} │`),
      `└${"─".repeat(w - 2)}┘`,
    ].join("\n");
  };
  const approval = model.approvalRequest ? `approval=${model.approvalRequest.approval_id} plan=${model.approvalRequest.plan_version} rev=${model.approvalRequest.expected_revision}\n保护范围: ${model.approvalRequest.protection_scope.join(", ")}\n副作用: ${model.approvalRequest.side_effect_summary}` : "暂无待审批计划";
  const value = [
    card("状态与版本", `TASK ${model.taskId} | STATUS ${model.status} | EVENT ${model.lastEventType ?? "-"}${model.deliveryVerdict ? ` | VERDICT ${model.deliveryVerdict}` : ""}`),
    card("进度与最近动作", `${model.progress.slice(-3).join(" > ") || "-"}\nSTEER_QUEUED=${model.queuedSteers}`),
    card("MusicPlan 审批", `APPROVAL\n${approval}`),
    card("候选 A/B", `CANDIDATE_BRANCHES\n${model.candidateBranches.join(" | ") || "暂无候选"}`),
    card("Artifact 试听与反馈", `ARTIFACT=${model.artifactId ?? "-"} EVIDENCE=${model.artifactEvidence ?? "-"}\nAUDITION=${model.auditionStatus ?? "-"} FEEDBACK=${model.feedbackStatus ?? "-"}`),
    card("Protection Diff (7 类)", model.protectionDiff ?? "待检查"),
    card("恢复与命令", model.recoveryHint ?? "命令: /approve /reject /revise /adopt /audition /feedback /steer /abort /recover /summary /help /quit"),
  ].join("\n");
  return String(redactSecretsAndHostPaths(value));
}

export function renderTask(model: TaskViewModel): string {
  const lines = [`TASK ${model.taskId}`, `STATUS ${model.status}`, `PROGRESS ${model.progress.join(" > ") || "-"}`, `MEMORY ${model.memorySummary || "-"}`, `STEER_QUEUED ${model.queuedSteers}`];
  if (model.approvalRequest) lines.push(`APPROVAL ${model.approvalRequest.approval_id} plan=${model.approvalRequest.plan_version} revision=${model.approvalRequest.expected_revision}`);
  if (model.approvalRequest?.candidate_summary) lines.push(`CANDIDATE ${model.approvalRequest.candidate_summary}`);
  if (model.approvalRequest?.protection_summary) lines.push(`PROTECTION ${model.approvalRequest.protection_summary}`);
  if (model.approvalRequest?.side_effect_summary) lines.push(`SIDE_EFFECT ${model.approvalRequest.side_effect_summary}`);
  if (model.recoveryAction === "PARTIAL_CONTINUE") lines.push("RECOVERY PARTIAL: 保留已验证成果，补齐缺口后续做");
  if (model.recoveryAction === "BLOCKED_RECOVER") lines.push("RECOVERY BLOCKED: 核对状态恢复，解除阻塞或分支重入");
  if (model.artifactId) lines.push(`ARTIFACT ${model.artifactId}`);
  if (model.artifactEvidence) lines.push(`EVIDENCE ${model.artifactEvidence}${model.artifactEvidence === "technical_rendered" ? " (待人工试听)" : ""}`);
  if (model.capabilityFreshness) lines.push(`CAPABILITY_SNAPSHOT ${model.capabilityFreshness}`);
  if (model.capabilityChanged) lines.push("CAPABILITY_CHANGED: 需重规划或人工审批");
  if (model.candidateBranches.length) lines.push(`CANDIDATE_BRANCHES ${model.candidateBranches.join(" | ")}`);
  if (model.protectionDiff) lines.push(`SEVEN_SCOPE_DIFF ${model.protectionDiff}`);
  if (model.auditionStatus) lines.push(`AUDITION ${model.auditionStatus}`);
  if (model.analysisStatus) lines.push(`ANALYSIS ${model.analysisStatus}`);
  if (model.feedbackStatus) lines.push(`FEEDBACK ${model.feedbackStatus}`);
  return lines.join("\n");
}
