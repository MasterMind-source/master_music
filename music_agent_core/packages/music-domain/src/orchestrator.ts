import { createHash } from "node:crypto";
import type { DeliveryVerdict, TaskEventEnvelope } from "../../runtime-core/src/envelope.ts";
import { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import type { CapabilityEngine, EngineNote, SimulatorResponse, SimulatorSnapshot } from "../../integration-port/src/index.ts";
import { MusicDesignLogWriter, hashCapabilitySnapshot, validateMusicPlan, type MusicPlan, type Note } from "./index.ts";

export type CapabilityAvailability = "available" | "unavailable" | "unsupported";
export interface CapabilitySnapshot {
  readonly provider_version: string;
  readonly captured_at: string;
  readonly ttl: number;
  readonly engine_session_id: string;
  readonly backend_mode: string;
  readonly capability_fingerprint: string;
  readonly capabilities: Readonly<Record<string, CapabilityAvailability>>;
  readonly sounds: Readonly<Record<string, CapabilityAvailability>>;
  readonly effects: Readonly<Record<string, CapabilityAvailability>>;
}
export interface ArtifactLedgerEntry {
  readonly artifact_id: string;
  readonly relative_path: string;
  readonly engine_session_id: string;
  readonly engine_revision: number;
  readonly sha256: string;
  readonly created_by: "Agent Core";
  readonly availability: "available" | "unavailable";
  readonly technical_rendered: boolean;
  readonly human_listened: boolean;
}
export type OrchestrationStage = "discover" | "create_empty_project" | "create_tracks" | "bind_sounds" | "set_tempo_signature" | "write_tracks" | "mix_effects" | "save" | "readback" | "offline_export" | "design_record";
export interface OrchestrationOptions {
  readonly runtime?: RuntimeEngine;
  readonly designLogDirectory?: string;
  readonly capabilityTtl?: number;
  readonly now?: () => Date;
  readonly autoRecoverBusy?: boolean;
  readonly maxBusyRetries?: number;
  readonly replanOnCapabilityChange?: boolean;
  readonly requestedSounds?: Readonly<Record<string, string>>;
  readonly effects?: Readonly<Record<string, string>>;
  readonly initialCapabilitySnapshot?: CapabilitySnapshot;
}
export interface OrchestrationResult {
  readonly status: "VERIFIED" | "PARTIAL" | "BLOCKED" | "WAITING_USER";
  readonly stages: readonly OrchestrationStage[];
  readonly events: readonly TaskEventEnvelope[];
  readonly capability_snapshot: CapabilitySnapshot;
  readonly artifacts: readonly ArtifactLedgerEntry[];
  readonly design_record_path?: string;
  readonly degradation_notes: readonly string[];
  readonly recovery_conditions: readonly string[];
  readonly state: SimulatorSnapshot;
}

function capabilityFingerprint(payload: unknown): string { return createHash("sha256").update(JSON.stringify(payload)).digest("hex"); }
function asRecord(value: unknown): Record<string, unknown> { return value && typeof value === "object" ? value as Record<string, unknown> : {}; }
function noteToEngine(note: Note): EngineNote { return { pitch: note.pitch, start: note.start, length: note.duration, velocity: note.velocity }; }
let discoverySequence = 0;

export function isCapabilitySnapshotFresh(snapshot: CapabilitySnapshot, now = new Date()): boolean {
  return now.getTime() - new Date(snapshot.captured_at).getTime() <= snapshot.ttl;
}

export async function discoverCapabilitySnapshot(simulator: CapabilityEngine, options: Pick<OrchestrationOptions, "capabilityTtl" | "now"> = {}): Promise<CapabilitySnapshot> {
  const response = await simulator.execute({ request_id: `discover:${++discoverySequence}`, op: "discover" });
  if (response.status !== "succeeded") throw new Error(`capability discovery failed: ${response.error_code ?? response.status}`);
  const result = asRecord(response.result);
  const capabilitiesRaw = asRecord(result.capabilities);
  const soundsRaw = asRecord(asRecord(result.sounds).available);
  const availableSounds = Array.isArray(asRecord(result.sounds).available) ? asRecord(result.sounds).available as string[] : (simulator.availableSounds ?? []);
  const unsupportedSounds = Array.isArray(asRecord(result.sounds).unsupported) ? asRecord(result.sounds).unsupported as string[] : ["sfz", "sf3"];
  const capabilities: Record<string, CapabilityAvailability> = {};
  for (const [name, value] of Object.entries(capabilitiesRaw)) capabilities[name] = value === "available" ? "available" : "unavailable";
  const sounds: Record<string, CapabilityAvailability> = {};
  for (const id of availableSounds) sounds[id] = "available";
  for (const id of unsupportedSounds) sounds[id] = "unsupported";
  if (availableSounds.length === 0) sounds["*any_sound*"] = "unavailable";
  const effects: Record<string, CapabilityAvailability> = { "lv2.reasonablesynth": "available", vamp: capabilities["analysis.vamp"] === "available" ? "available" : "unavailable" };
  const now = (options.now ?? (() => new Date()))();
  const base = { provider_version: String(result.provider_version ?? result.engine_version ?? "unknown"), captured_at: now.toISOString(), ttl: options.capabilityTtl ?? 30_000, engine_session_id: String(result.session_id ?? simulator.snapshot.session_id), backend_mode: String(asRecord(result.backend).mode ?? simulator.snapshot.backend), capabilities, sounds, effects };
  const stable = { provider_version: base.provider_version, engine_session_id: base.engine_session_id, backend_mode: base.backend_mode, capabilities: base.capabilities, sounds: base.sounds, effects: base.effects };
  return Object.freeze({ ...base, capability_fingerprint: capabilityFingerprint(stable) });
}

export class CapabilityAwareOrchestrator {
  readonly simulator: CapabilityEngine;
  readonly runtime: RuntimeEngine;
  private readonly options: OrchestrationOptions;
  private sequence = 0;
  private snapshot?: CapabilitySnapshot;
  private readonly stageLog: OrchestrationStage[] = [];
  private readonly artifacts: ArtifactLedgerEntry[] = [];
  private readonly degradationNotes: string[] = [];
  private readonly recoveryConditions: string[] = [];
  private readonly events: TaskEventEnvelope[] = [];
  private readonly completedStages = new Set<OrchestrationStage>();

  constructor(simulator: CapabilityEngine, options: OrchestrationOptions = {}) {
    this.simulator = simulator;
    this.options = options;
    this.runtime = options.runtime ?? new RuntimeEngine("task-a04", simulator.snapshot.session_id, "branch-main");
    this.snapshot = options.initialCapabilitySnapshot;
  }
  get capabilitySnapshot(): CapabilitySnapshot | undefined { return this.snapshot; }
  get eventLog(): readonly TaskEventEnvelope[] { return Object.freeze([...this.runtime.eventLog, ...this.events]); }
  get artifactLedger(): readonly ArtifactLedgerEntry[] { return Object.freeze([...this.artifacts]); }

  private emit(type: TaskEventEnvelope["event_type"], status: TaskEventEnvelope["task_status"], payload: Record<string, unknown>, verdict?: DeliveryVerdict): void {
    this.runtime.emit(type, status, payload, `a04:${this.sequence++}`, this.simulator.snapshot.revision, verdict);
  }
  private async discover(): Promise<CapabilitySnapshot> {
    const next = await discoverCapabilitySnapshot(this.simulator, this.options);
    if (this.snapshot && this.snapshot.capability_fingerprint !== next.capability_fingerprint) {
      this.recoveryConditions.push("capability_changed");
      this.emit("capability_changed", "ACTIVE", { message: "provider/backend capability snapshot changed", capability_changed: true, capability_snapshot: next, recovery_condition: "capability_changed" });
      this.emit("task_progress", "ACTIVE", { message: "capability_changed: provider/backend snapshot differs", capability_changed: true, capability_snapshot: next, recovery_condition: "capability_changed" });
      if (!this.options.replanOnCapabilityChange) {
        const approval = { approval_id: `${this.runtime.taskId}:capability-change`, task_id: this.runtime.taskId, plan_version: 1, expected_revision: this.simulator.snapshot.revision, protection_scope: ["sound", "mix", "project_meta"], side_effect_summary: "能力变化后需重规划或批准继续", capability_snapshot_hash: next.capability_fingerprint, engine_session_id: this.simulator.snapshot.session_id, engine_revision: this.simulator.snapshot.revision };
        this.emit("task_waiting_user", "WAITING_USER", { approval_request: approval, reason: "capability_changed", capability_changed: true, capability_snapshot: next });
        throw new CapabilityChangeError("capability_changed");
      }
      this.degradationNotes.push("capability_changed: snapshot refreshed and plan re-evaluated");
    }
    this.snapshot = next;
    return next;
  }
  private async ensureFresh(stage: OrchestrationStage): Promise<void> {
    // Re-discover at every high-risk boundary. TTL is still enforced, but a fresh
    // snapshot alone cannot hide a backend/provider change that happened mid-run.
    if (!this.snapshot || !isCapabilitySnapshotFresh(this.snapshot, (this.options.now ?? (() => new Date()))())) this.degradationNotes.push(`capability snapshot refreshed before ${stage}`);
    await this.discover();
    if (!this.snapshot || !isCapabilitySnapshotFresh(this.snapshot, (this.options.now ?? (() => new Date()))())) throw new CapabilityChangeError("capability_snapshot_expired");
    this.emit("task_progress", "ACTIVE", { message: `capability snapshot fresh before ${stage}`, stage, capability_snapshot: this.snapshot });
  }
  private async call(op: string, input?: unknown, trackId?: string, notes?: EngineNote[], artifact?: string): Promise<SimulatorResponse> {
    let attempt = 0;
    while (true) {
      const response = await this.simulator.execute({ request_id: `a04:${op}:${++this.sequence}:${attempt}`, op, input, track_id: trackId, notes, artifact });
      if (response.status === "succeeded") return response;
      if (response.error_code === "ENGINE_BUSY" && (this.options.autoRecoverBusy ?? true) && attempt < (this.options.maxBusyRetries ?? 1)) { attempt++; this.simulator.restart?.(); continue; }
      if (response.error_code === "edit_while_playing" && op !== "stop") { await this.simulator.execute({ request_id: `a04:stop:${++this.sequence}`, op: "stop" }); attempt++; continue; }
      if (response.error_code === "save_verify_uncertain" && op === "save") {
        this.recoveryConditions.push("RECOVERY_REQUIRED");
        this.emit("task_blocked", "BLOCKED", { reason: "save_verify_uncertain", recovery_condition: "RECOVERY_REQUIRED", stage: "save" });
        const readback = await this.simulator.execute({ request_id: `a04:recovery-summary:${++this.sequence}`, op: "session_summary" });
        if (readback.status === "succeeded") { this.emit("task_progress", "ACTIVE", { message: "read-only session_summary verified before save retry", stage: "readback", recovery_condition: "RECOVERY_REQUIRED" }); attempt++; continue; }
      }
      throw new OperationFailure(response);
    }
  }
  private markStage(stage: OrchestrationStage): void { if (!this.completedStages.has(stage)) { this.completedStages.add(stage); this.stageLog.push(stage); } }
  private planTracks(plan: MusicPlan): readonly { track_id: string; role: string; notes: readonly Note[]; required: boolean }[] {
    const payload = plan.payload;
    if (payload.kind === "Skeleton") return payload.track_roles.map((track) => ({ track_id: track.track_id, role: track.role, notes: track.notes ?? [], required: track.required === true }));
    return payload.tracks.map((track) => ({ track_id: track.track_id, role: track.role, notes: track.notes ?? [], required: track.required === true }));
  }
  async run(plan: MusicPlan): Promise<OrchestrationResult> {
    const validation = validateMusicPlan(plan);
    if (!validation.fact.passed) return this.finish("BLOCKED", plan, "MusicPlan fact validation failed");
    try {
      await this.discover(); this.markStage("discover");
      const tracks = this.planTracks(plan);
      if (!this.snapshot || Object.values(this.snapshot.sounds).every((value) => value !== "available")) return this.finish("BLOCKED", plan, "no available sound source");
      await this.ensureFresh("create_empty_project"); await this.call("create_project"); this.markStage("create_empty_project");
      await this.ensureFresh("create_tracks");
      for (const track of tracks) { await this.call("create_track", track.role, track.track_id); }
      this.markStage("create_tracks");
      await this.ensureFresh("bind_sounds");
      for (const track of tracks) {
        const requested = this.options.requestedSounds?.[track.track_id] ?? "sf2.fluidr3_gm";
        const supported: boolean = this.snapshot !== undefined && this.snapshot.sounds[requested] === "available";
        const fallback = supported ? requested : (this.snapshot?.sounds["sf2.fluidr3_gm"] === "available" ? "sf2.fluidr3_gm" : "lv2.reasonablesynth");
        if (!supported) this.degradationNotes.push(`${track.track_id}: ${requested} unsupported; transparently downgraded to ${fallback}`);
        if (this.snapshot?.sounds[fallback] !== "available") throw new OperationFailure({ request_id: "sound", op: "sound_bind", status: "failed", error_code: "no_available_sound", error_category: "unavailable" });
        await this.call("sound_bind", fallback, track.track_id);
      }
      this.markStage("bind_sounds");
      await this.ensureFresh("set_tempo_signature");
      const tempo = plan.payload.kind === "Skeleton" ? plan.payload.bpm : 120;
      const signature = plan.payload.kind === "Skeleton" ? plan.payload.time_signature : { numerator: 4, denominator: 4 };
      await this.call("set_tempo", tempo); await this.call("set_time_signature", signature); this.markStage("set_tempo_signature");
      await this.ensureFresh("write_tracks");
      for (const track of tracks) { await this.call("midi_edit", undefined, track.track_id, track.notes.map(noteToEngine)); }
      this.markStage("write_tracks");
      await this.ensureFresh("mix_effects");
      for (const track of tracks) { await this.call("mix_set", { volume: 0, pan: 0 }, track.track_id); const effect = this.options.effects?.[track.track_id]; if (effect) await this.call("effect_set", effect, track.track_id); }
      this.markStage("mix_effects");
      await this.ensureFresh("save"); await this.call("save"); this.markStage("save");
      const readback = await this.call("session_summary"); this.markStage("readback");
      if (asRecord(readback.result).revision !== this.simulator.snapshot.revision) throw new Error("readback revision mismatch");
      await this.ensureFresh("offline_export");
      const exportResponse = await this.call("export_wav", undefined, undefined, undefined, `artifacts/${plan.task_id}-v${plan.plan_version}.wav`);
      if (exportResponse.status !== "succeeded") {
        if (exportResponse.error_code === "missing_vamp") { this.degradationNotes.push("offline export unavailable: Vamp capability missing"); this.emit("task_blocked", "BLOCKED", { reason: "offline export unavailable", missing_capability: "Vamp", stage: "offline_export" }, "PARTIAL"); return this.finish("PARTIAL", plan); }
        throw new OperationFailure(exportResponse);
      }
      const exportResult = asRecord(exportResponse.result); const relativePath = String(exportResult.artifact ?? `artifacts/${plan.task_id}.wav`); const sha256 = String(exportResult.sha256 ?? this.simulator.snapshot.artifacts[relativePath] ?? "");
      const ledger: ArtifactLedgerEntry = Object.freeze({ artifact_id: `${plan.task_id}:render:${plan.plan_version}`, relative_path: relativePath, engine_session_id: this.simulator.snapshot.session_id, engine_revision: this.simulator.snapshot.revision, sha256, created_by: "Agent Core", availability: "available", technical_rendered: true, human_listened: false });
      this.artifacts.push(ledger); this.emit("artifact_ready", "ACTIVE", { artifact_id: ledger.artifact_id, relative_path: ledger.relative_path, sha256: ledger.sha256, engine_revision: ledger.engine_revision, availability: ledger.availability, evidence_status: "technical_rendered", summary: "离线导出技术核对通过，待人工试听" }); this.markStage("offline_export");
      const design = await this.writeDesignLog(plan, validation); this.markStage("design_record");
      this.runtime.registerProofObligations([{ id: "engine-revision-readback", description: "engine revision and history are consistent", verify: () => this.simulator.assertConsistent?.() ?? true }, { id: "artifact-ledger", description: "technical artifact is registered", verify: () => this.artifacts.every((artifact) => artifact.technical_rendered && !artifact.human_listened) }]);
      const settled = await this.runtime.settle();
      return Object.freeze({ status: settled.verdict, stages: Object.freeze([...this.stageLog]), events: this.eventLog, capability_snapshot: this.snapshot!, artifacts: Object.freeze([...this.artifacts]), design_record_path: design, degradation_notes: Object.freeze([...this.degradationNotes]), recovery_conditions: Object.freeze([...this.recoveryConditions]), state: this.simulator.snapshot });
    } catch (error) {
      if (error instanceof CapabilityChangeError) return this.finish("WAITING_USER", plan);
      if (error instanceof OperationFailure) {
        if (error.response.error_code === "missing_vamp") this.degradationNotes.push("offline export unavailable: Vamp capability missing");
        return this.finish(error.response.error_category === "unavailable" ? "PARTIAL" : "BLOCKED", plan, error.response.error_code);
      }
      return this.finish("BLOCKED", plan, String(error));
    }
  }
  private async writeDesignLog(plan: MusicPlan, validation: ReturnType<typeof validateMusicPlan>): Promise<string | undefined> {
    if (!this.options.designLogDirectory) return undefined;
    return new MusicDesignLogWriter(this.options.designLogDirectory).write({ task_id: plan.task_id, plan_version: plan.plan_version, intent: "capability-aware staged orchestration", assumptions: ["external effects only through integration-port", "technical_rendered is not human_listened"], rationale: ["discover before planning and refresh before risky writes"], diff: this.degradationNotes.join("; ") || "none", validation, artifact_refs: this.artifacts.map((artifact) => artifact.relative_path), degradations: this.degradationNotes, artifact_ledger: this.artifacts, evidence: { technical_rendered: this.artifacts.length ? "verified" : "unavailable", human_listened: "pending" } });
  }
  private finish(status: OrchestrationResult["status"], plan: MusicPlan, reason?: string): OrchestrationResult {
    if (reason) {
      this.degradationNotes.push(reason);
      const waiting = status === "WAITING_USER";
      const payload: Record<string, unknown> = { reason, stage: this.stageLog.at(-1) ?? "discover" };
      if (waiting) payload.approval_request = { approval_id: `${this.runtime.taskId}:review`, task_id: this.runtime.taskId, plan_version: plan.plan_version, expected_revision: this.simulator.snapshot.revision, protection_scope: ["sound", "mix", "artifact"], side_effect_summary: "能力变化或缺口需人工决定", capability_snapshot_hash: this.snapshot?.capability_fingerprint, engine_session_id: this.simulator.snapshot.session_id, engine_revision: this.simulator.snapshot.revision };
      else payload.missing_capability = reason;
      this.emit(waiting ? "task_waiting_user" : "task_blocked", waiting ? "WAITING_USER" : "BLOCKED", payload, status === "PARTIAL" ? "PARTIAL" : status === "BLOCKED" ? "BLOCKED" : "WAITING_USER");
    }
    return Object.freeze({ status, stages: Object.freeze([...this.stageLog]), events: this.eventLog, capability_snapshot: this.snapshot ?? { provider_version: "unknown", captured_at: new Date(0).toISOString(), ttl: 0, engine_session_id: this.simulator.snapshot.session_id, backend_mode: this.simulator.snapshot.backend, capability_fingerprint: "", capabilities: {}, sounds: {}, effects: {} }, artifacts: Object.freeze([...this.artifacts]), degradation_notes: Object.freeze([...this.degradationNotes]), recovery_conditions: Object.freeze([...this.recoveryConditions]), state: this.simulator.snapshot });
  }
}

export class CapabilityChangeError extends Error { constructor(reason: string) { super(reason); this.name = "CapabilityChangeError"; } }
export class OperationFailure extends Error { readonly response: SimulatorResponse; constructor(response: SimulatorResponse) { super(response.error_code ?? `${response.op}:${response.status}`); this.name = "OperationFailure"; this.response = response; } }

/** Execute a batch with explicit readback and resume from the first failed index. Completed steps are never replayed. */
export async function executeBatchWithRecovery(simulator: CapabilityEngine, steps: readonly { readonly op: string; readonly request_id?: string; readonly input?: unknown; readonly track_id?: string; readonly operation_id?: string; readonly expected_revision?: number }[]): Promise<{ readonly status: "succeeded" | "partial_failure" | "blocked"; readonly failed_step_index?: number; readonly recovered_from_step?: number; readonly responses: readonly SimulatorResponse[]; readonly readback: SimulatorSnapshot }> {
  const first = await simulator.execute({ request_id: `batch:${Date.now()}`, op: "batch", input: steps, stop_on_error: true });
  const result = asRecord(first.result);
  const rawSteps = Array.isArray(result.steps) ? result.steps as { index: number; response: SimulatorResponse }[] : [];
  const responses = rawSteps.map((entry) => entry.response);
  const failed = typeof result.failed_step_index === "number" ? result.failed_step_index : undefined;
  if (failed === undefined) return { status: "succeeded", responses: Object.freeze(responses), readback: simulator.snapshot };
  const readbackResponse = await simulator.execute({ request_id: `batch:readback:${Date.now()}`, op: "session_summary" });
  if (readbackResponse.status !== "succeeded") return { status: "blocked", failed_step_index: failed, responses: Object.freeze(responses), readback: simulator.snapshot };
  for (let index = failed; index < steps.length; index++) {
    const step = steps[index]!;
    const resumed = await simulator.execute({ request_id: step.operation_id ?? step.request_id ?? `batch:step:${index}`, operation_id: step.operation_id ?? step.request_id ?? `batch:step:${index}`, expected_revision: step.expected_revision ?? simulator.snapshot.revision, resume: true, ...step });
    responses.push(resumed);
    if (resumed.status !== "succeeded") return { status: "blocked", failed_step_index: index, responses: Object.freeze(responses), readback: simulator.snapshot };
  }
  return { status: "succeeded", recovered_from_step: failed, responses: Object.freeze(responses), readback: simulator.snapshot };
}
