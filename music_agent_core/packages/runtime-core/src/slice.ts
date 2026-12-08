import type { CapabilityPort, DeterministicProvider } from "../../integration-port/src/index.ts";
import { executeTool } from "./tools.ts";
import { freezeApprovalRequest, makeEvent, type ApprovalRequest, type TaskEventEnvelope } from "./envelope.ts";

export interface SliceOptions { readonly taskId?: string; readonly sessionId?: string; readonly branchId?: string; readonly sandbox: string; readonly capability: CapabilityPort; readonly provider: DeterministicProvider; }

export class VerticalSlice {
  readonly taskId: string;
  readonly sessionId: string;
  readonly branchId: string;
  readonly sandbox: string;
  readonly capability: CapabilityPort;
  readonly provider: DeterministicProvider;
  private sequence = 0;
  private events: TaskEventEnvelope[] = [];
  private approval?: ApprovalRequest;
  private settled = false;

  constructor(options: SliceOptions) { this.taskId = options.taskId ?? "task-a01"; this.sessionId = options.sessionId ?? "session-a01"; this.branchId = options.branchId ?? "branch-main"; this.sandbox = options.sandbox; this.capability = options.capability; this.provider = options.provider; }
  get eventLog(): readonly TaskEventEnvelope[] { return Object.freeze([...this.events]); }
  get pendingApproval(): ApprovalRequest | undefined { return this.approval; }

  async run(): Promise<readonly TaskEventEnvelope[]> {
    if (this.events.some((event) => event.event_type === "task_waiting_user" || event.event_type === "task_settled" || event.event_type === "task_blocked")) return this.eventLog;
    this.emit("task_progress", "ACTIVE", { message: "task accepted" });
    const first = this.provider.next();
    if (first.kind !== "tool_call" || first.name !== "simulate.capability") throw new Error("provider script must start with simulate.capability");
    const result = await executeTool(first.name, { input: "deterministic probe", operationId: "op-a01", relativeArtifact: "artifacts/task-a01.json" }, this.capability, this.sandbox) as { status: string; summary: string; operationId: string; relativeArtifact?: string };
    this.emit("task_progress", "ACTIVE", { message: `capability ${result.status}: ${result.summary}` }, "op-a01");
    this.approval = freezeApprovalRequest({ approval_id: `${this.taskId}:approval:1`, task_id: this.taskId, plan_version: 1, expected_revision: 0, protection_scope: ["task-output"], side_effect_summary: "publish the deterministic capability artifact" });
    this.emit("task_waiting_user", "WAITING_USER", { approval_request: this.approval }, "op-a01");
    return this.eventLog;
  }

  async approve(approvalId: string): Promise<readonly TaskEventEnvelope[]> {
    if (!this.approval || this.approval.approval_id !== approvalId) throw new Error("approval rejected: unknown or stale approval");
    if (this.settled) return this.eventLog;
    this.emit("task_progress", "ACTIVE", { message: "approval accepted" }, "op-a01");
    const text = this.provider.next();
    if (text.kind !== "text") throw new Error("provider script missing approval continuation");
    this.emit("artifact_ready", "ACTIVE", { artifact_id: "artifact-a01", relative_path: "artifacts/task-a01.json", summary: text.text ?? "" }, "op-a01");
    const stop = this.provider.next();
    if (stop.kind !== "stop") throw new Error("provider script missing stop");
    this.emit("task_settled", "DELIVERED", { summary: text.text ?? "deterministic settled" }, "op-a01", "VERIFIED");
    this.settled = true;
    return this.eventLog;
  }

  abort(reason = "user abort"): readonly TaskEventEnvelope[] { if (this.settled) return this.eventLog; this.emit("abort_requested", "BLOCKED", { reason }); this.emit("task_blocked", "BLOCKED", { reason }); return this.eventLog; }
  steer(instruction: string): readonly TaskEventEnvelope[] { if (this.settled) return this.eventLog; this.emit("steer_queued", "ACTIVE", { instruction }); return this.eventLog; }

  private emit(eventType: TaskEventEnvelope["event_type"], status: TaskEventEnvelope["task_status"], payload: Record<string, unknown>, operationId = "", deliveryVerdict?: TaskEventEnvelope["delivery_verdict"]): void {
    this.sequence += 1;
    this.events.push(makeEvent({ event_id: `${this.taskId}:${this.sequence}`, task_id: this.taskId, session_id: this.sessionId, branch_id: this.branchId, sequence: this.sequence, event_type: eventType, task_status: status, plan_version: 1, operation_id: operationId, expected_revision: 0, payload, delivery_verdict: deliveryVerdict }));
  }
}
