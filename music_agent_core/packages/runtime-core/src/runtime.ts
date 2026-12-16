import { createHash } from "node:crypto";
import { makeEvent, type DeliveryVerdict, type TaskEventEnvelope, type TaskStatus } from "./envelope.ts";
import { deriveWorkingMemory, type WorkingMemory, type TaskEventLog } from "./event-log.ts";

export type RecoveryCondition = "RECOVERY_REQUIRED" | "capability_changed" | "disconnect" | "crash";
export type ErrorCategory = "precondition" | "conflict" | "invalid_input" | "unavailable" | "execution_failed" | "uncertain" | "partial_failure";
export interface ProofObligation { readonly id: string; readonly description: string; readonly verify: () => boolean | Promise<boolean>; }
export interface TaskPolicy { readonly maxRemediation: number; readonly maxSteps: number; readonly allowedTools: readonly string[]; readonly allowReplayAfterRecovery?: boolean; readonly taskType?: "orchestration" | "revision" | "security"; }
export interface RuntimeOptions { readonly eventLog?: TaskEventLog; readonly clock?: () => Date; }
export interface ContinuationDecision { readonly continue: boolean; readonly reason?: string; readonly proof_hash?: string; }
export interface EffectJournal { readonly operation_id: string; readonly expected_revision: number; readonly intent: unknown; status: "intent" | "call" | "terminal" | "readback_proof"; }
export const DEFAULT_TASK_POLICY: TaskPolicy = Object.freeze({ maxRemediation: 1, maxSteps: 32, allowedTools: Object.freeze([]) });

export interface ExternalWriteResult { readonly status: "succeeded" | "rejected" | "failed" | "uncertain"; readonly error_category?: ErrorCategory; readonly error_code?: string; readonly revision?: number; readonly result?: unknown; }
export function mapExternalError(errorCode: string): { category: ErrorCategory; recovery: boolean; retry: boolean } {
  const table: Record<string, { category: ErrorCategory; recovery: boolean; retry: boolean }> = {
    ENGINE_BUSY: { category: "conflict", recovery: false, retry: true }, edit_while_playing: { category: "precondition", recovery: false, retry: false },
    realtime_backend_unavailable: { category: "unavailable", recovery: false, retry: true }, sound_unsupported: { category: "unavailable", recovery: false, retry: false },
    missing_vamp: { category: "unavailable", recovery: false, retry: false }, save_verify_uncertain: { category: "uncertain", recovery: true, retry: false },
    partial_failure: { category: "partial_failure", recovery: true, retry: false }, timeout: { category: "uncertain", recovery: true, retry: false },
  };
  return table[errorCode] ?? { category: "execution_failed", recovery: false, retry: false };
}

export class CompletionGate {
  private remediations = 0;
  private lastProofHash?: string;
  private lastErrorFingerprint?: string;
  private readonly policy: TaskPolicy;
  constructor(policy: TaskPolicy = DEFAULT_TASK_POLICY) { this.policy = policy; }
  async evaluate(obligations: readonly ProofObligation[], errorFingerprint?: string): Promise<{ verdict: DeliveryVerdict; decision: ContinuationDecision; missing: readonly string[] }> {
    if (obligations.length === 0) return { verdict: "BLOCKED", decision: { continue: false, reason: "proof_obligations_required", proof_hash: createHash("sha256").update("proof_obligations_required").digest("hex") }, missing: ["proof_obligations_required"] };
    const missing: string[] = [];
    for (const obligation of obligations) if (!(await obligation.verify())) missing.push(obligation.id);
    const proofHash = createHash("sha256").update(JSON.stringify(missing)).digest("hex");
    const repeated = proofHash === this.lastProofHash || (errorFingerprint !== undefined && errorFingerprint === this.lastErrorFingerprint);
    this.lastProofHash = proofHash; this.lastErrorFingerprint = errorFingerprint;
    if (missing.length === 0) return { verdict: "VERIFIED", decision: { continue: false, proof_hash: proofHash }, missing };
    if (repeated || this.remediations >= this.policy.maxRemediation) return { verdict: "PARTIAL", decision: { continue: false, reason: repeated ? "loop_guard" : "remediation_budget_exhausted", proof_hash: proofHash }, missing };
    this.remediations += 1;
    return { verdict: "WAITING_USER", decision: { continue: true, reason: "proof_gap", proof_hash: proofHash }, missing };
  }
}

export class RuntimeEngine {
  private status: TaskStatus = "ACTIVE";
  private readonly gate: CompletionGate;
  private readonly events: TaskEventEnvelope[] = [];
  private sequence = 0;
  private businessSteps = 0;
  private recovery?: RecoveryCondition;
  readonly taskId: string;
  readonly sessionId: string;
  readonly branchId: string;
  private readonly policy: TaskPolicy;
  private proofObligations: ProofObligation[] = [];
  private readonly diskLog?: TaskEventLog;
  private readonly clock: () => Date;
  persistenceGap = false;
  private persisted = 0;
  private persistQueue: Promise<void> = Promise.resolve();
  constructor(taskId: string, sessionId: string, branchId: string, policy: TaskPolicy = DEFAULT_TASK_POLICY, options: RuntimeOptions = {}) { this.taskId = taskId; this.sessionId = sessionId; this.branchId = branchId; this.policy = policy; this.diskLog = options.eventLog; this.clock = options.clock ?? (() => new Date()); this.gate = new CompletionGate(policy); if (this.diskLog) { this.events.push(...this.diskLog.entries); this.businessSteps = this.events.filter(e => e.event_type === "task_progress" && e.payload.evidence_status === "intent").length; this.persisted = this.events.length; this.sequence = this.diskLog.entries.at(-1)?.sequence ?? 0; this.status = this.diskLog.entries.at(-1)?.task_status ?? this.status; } }
  static async create(taskId: string, sessionId: string, branchId: string, eventLog: TaskEventLog, policy: TaskPolicy = DEFAULT_TASK_POLICY, clock?: () => Date): Promise<RuntimeEngine> { return new RuntimeEngine(taskId, sessionId, branchId, policy, { eventLog, clock }); }
  async flush(): Promise<void> { await this.persistQueue; }
  get state(): TaskStatus { return this.status; }
  get eventLog(): readonly TaskEventEnvelope[] { return Object.freeze([...this.events]); }
  get recoveryCondition(): RecoveryCondition | undefined { return this.recovery; }
  registerProofObligations(obligations: readonly ProofObligation[]): void { this.proofObligations = [...obligations]; }
  get registeredProofObligations(): readonly ProofObligation[] { return Object.freeze([...this.proofObligations]); }
  emit(eventType: TaskEventEnvelope["event_type"], status: TaskStatus, payload: Record<string, unknown>, operationId = "", expectedRevision = 0, verdict?: DeliveryVerdict, planVersion = 1): TaskEventEnvelope {
    if (eventType === "task_progress" && payload.evidence_status === "intent" && ++this.businessSteps > this.policy.maxSteps) { status = "BLOCKED"; eventType = "task_blocked"; payload = { reason: "step_budget_exhausted" }; }
    const nextSequence = this.sequence + 1;
    const event = makeEvent({ event_id: `${this.taskId}:${nextSequence}`, task_id: this.taskId, session_id: this.sessionId, branch_id: this.branchId, sequence: nextSequence, event_type: eventType, task_status: status, plan_version: planVersion, operation_id: operationId, expected_revision: expectedRevision, payload: this.recovery ? { ...payload, recovery_condition: this.recovery } : payload, delivery_verdict: verdict, clock: this.clock });
    this.status = status; this.sequence = nextSequence;
    this.events.push(event);
    if (this.diskLog) this.persistQueue = this.persistQueue.then(async () => {
      // This legacy business journal requires contiguous sequence numbers.
      // Resume at the first unacknowledged fact after a transient failure.
      while (this.persisted < nextSequence) {
        await this.diskLog!.append(this.events[this.persisted]!);
        this.persisted++;
      }
    }).catch(() => { this.persistenceGap = true; });
    return event;
  }
  async settle(obligations: readonly ProofObligation[] = this.proofObligations, errorFingerprint?: string): Promise<{ verdict: DeliveryVerdict; decision: ContinuationDecision; missing: readonly string[] }> {
    const result = await this.gate.evaluate(obligations, errorFingerprint);
    if (result.verdict === "VERIFIED") { this.emit("task_settled", "DELIVERED", { summary: "proof obligations verified" }, "", 0, "VERIFIED"); }
    else if (result.decision.continue) this.emit("task_progress", "ACTIVE", { message: `remediation required: ${result.missing.join(",")}`, proof_hash: result.decision.proof_hash });
    else { this.emit("task_settled", "DELIVERED", { summary: `delivery ${result.verdict}`, proof_gap: result.missing, reason: result.decision.reason }, "", 0, result.verdict); }
    await this.flush();
    return result;
  }
  abort(reason = "user_abort"): void { this.emit("abort_requested", "BLOCKED", { reason }); this.emit("task_blocked", "BLOCKED", { reason }); }
  steer(instruction: string): void { this.emit("steer_queued", this.status === "WAITING_USER" ? "WAITING_USER" : "ACTIVE", { instruction }); }
  disconnect(): void { this.recovery = "disconnect"; this.emit("task_blocked", "BLOCKED", { reason: "disconnect" }); }
  crash(): void { this.recovery = "crash"; this.emit("task_blocked", "BLOCKED", { reason: "crash", recovery_condition: "RECOVERY_REQUIRED" }); }
  branchFork(branchId: string): RuntimeEngine { const fork = new RuntimeEngine(this.taskId, this.sessionId, branchId, this.policy); fork.emit("task_progress", "ACTIVE", { message: "branch fork" }); return fork; }
  markRecovery(condition: RecoveryCondition): void { this.recovery = condition; this.emit("task_blocked", "BLOCKED", { reason: condition, recovery_condition: "RECOVERY_REQUIRED" }); }
  projectWorkingMemory(piBranchId = this.branchId): WorkingMemory { return deriveWorkingMemory(this.events, piBranchId); }
}

export async function submitExternalWrite(intent: EffectJournal, call: () => Promise<ExternalWriteResult>, readback: () => Promise<boolean>, onJournal?: (entry: EffectJournal & { terminal?: ExternalWriteResult; readback_proof?: boolean; recovery_required?: boolean }) => void): Promise<EffectJournal & { terminal: ExternalWriteResult; readback_proof?: boolean; recovery_required?: boolean }> {
  const journal: EffectJournal = { ...intent, status: "intent" }; onJournal?.(Object.freeze({ ...journal }));
  journal.status = "call"; onJournal?.(Object.freeze({ ...journal }));
  let terminal: ExternalWriteResult; try { terminal = await call(); } catch (error) { terminal = { status: "uncertain", error_category: "uncertain", error_code: "exception" }; onJournal?.(Object.freeze({ ...journal, terminal, recovery_required: true })); return Object.freeze({ ...journal, status: "terminal" as const, terminal, recovery_required: true }); }
  journal.status = "terminal"; onJournal?.(Object.freeze({ ...journal, terminal }));
  const mapped = terminal.error_code ? mapExternalError(terminal.error_code) : undefined;
  if (mapped?.recovery || terminal.status === "uncertain" || terminal.error_category === "partial_failure") { const recoveryProof = await readback().catch(() => false); onJournal?.(Object.freeze({ ...journal, terminal, readback_proof: recoveryProof, recovery_required: true })); return Object.freeze({ ...journal, terminal, recovery_required: true }); }
  journal.status = "readback_proof"; const proof = terminal.status === "succeeded" ? await readback() : false; onJournal?.(Object.freeze({ ...journal, terminal, readback_proof: proof }));
  return Object.freeze({ ...journal, terminal, readback_proof: proof });
}
