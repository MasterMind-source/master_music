import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { renderTask, renderWorkbenchPanel, projectTaskViewModel, type TaskViewModel } from "./tui.ts";

export { renderTask, renderWorkbenchPanel } from "./tui.ts";

export interface TuiProjectionResult { readonly available: boolean; readonly snapshot: string; readonly usedTuiBase: boolean; readonly error?: string; }

/** Render through the isolated Pi TUI component tree without opening a terminal. */
export async function renderTaskWithPiTui(model: TaskViewModel, width = 100, buildRoot?: string): Promise<TuiProjectionResult> {
  const root = resolve(buildRoot ?? join(process.cwd(), "build/pi-v1.7.0"));
  const tuiPath = join(root, "packages/tui/dist/index.js");
  const basePath = join(root, "packages/tui/dist/tui.js");
  if (!existsSync(tuiPath) || !existsSync(basePath)) return { available: false, snapshot: "", usedTuiBase: false, error: "isolated Pi TUI build missing" };
  try {
    const tui = { ...(await import(pathToFileURL(tuiPath).href) as any), ...(await import(pathToFileURL(basePath).href) as any) };
    const fakeTerminal = { columns: width, rows: 80, write: () => {}, drain: async () => {}, start: () => {}, stop: () => {}, getSize: () => ({ columns: width, rows: 80 }) };
    class SnapshotTui extends tui.TuiBase {
      readonly mode = "regular";
      constructor() { super(fakeTerminal, false); this.addChild(new tui.Text(renderModel(model, width), 0, 0)); }
      protected doRender(): void {}
    }
    const instance = new SnapshotTui();
    return { available: true, snapshot: instance.render(width).join("\n"), usedTuiBase: true };
  } catch (error) { return { available: false, snapshot: "", usedTuiBase: false, error: String(error) }; }
}
function renderModel(model: TaskViewModel, width: number): string { return renderWorkbenchPanel(model, width); }

export type TuiAction =
  | { readonly type: "approve"; readonly approval_id: string }
  | { readonly type: "reject"; readonly reason?: string }
  | { readonly type: "revise"; readonly instruction: string }
  | { readonly type: "candidate_adopt"; readonly candidate_id: string }
  | { readonly type: "audition"; readonly artifact_id: string; readonly feedback?: string; readonly audition_args?: Record<string, unknown> }
  | { readonly type: "feedback"; readonly artifact_id: string; readonly text: string }
  | { readonly type: "abort"; readonly reason?: string }
  | { readonly type: "steer"; readonly instruction: string }
  | { readonly type: "recovery" };
export interface TuiInteractionState { readonly events: readonly import("./envelope.ts").TaskEventEnvelope[]; readonly view: TaskViewModel; readonly mode: "running" | "waiting_user" | "blocked" | "delivered"; }
/** Typed, event driven interaction controller used by the isolated TUI entrypoint. */
export interface RecoveryScanSummary {
  readonly taskId: string;
  readonly status: "fresh" | "ok" | "locked" | "needs_recovery" | "corrupt" | "missing";
  readonly requiresReadback: boolean;
  readonly reason?: string;
}

export async function scanWorkbenchRecovery(eventsDir: string, taskId: string): Promise<RecoveryScanSummary> {
  const { TaskEventLog } = await import("./event-log.ts");
  const entries = await TaskEventLog.scan(eventsDir);
  const matching = entries.filter((entry) => entry.taskId === taskId);
  if (matching.length === 0) return { taskId, status: "fresh", requiresReadback: false };
  const problem = matching.find((entry) => entry.status === "needs_recovery" || entry.status === "corrupt" || entry.status === "locked");
  if (problem) return { taskId, status: problem.status, requiresReadback: true, reason: problem.reason };
  return { taskId, status: "ok", requiresReadback: false };
}

export type WorkbenchParsedInput =
  | TuiAction
  | { readonly type: "prompt"; readonly text: string }
  | { readonly type: "help" | "summary" | "quit" };

export class InteractiveMusicTui {
  private events: import("./envelope.ts").TaskEventEnvelope[] = [];
  private readonly runtime: import("./runtime.ts").RuntimeEngine;
  private listeners = new Set<(state: TuiInteractionState) => void>();
  constructor(runtime: import("./runtime.ts").RuntimeEngine) { this.runtime = runtime; this.events = [...runtime.eventLog]; }
  subscribe(listener: (state: TuiInteractionState) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  syncFromRuntime(): TuiInteractionState {
    this.events = [...this.runtime.eventLog];
    const state = this.state;
    for (const listener of this.listeners) listener(state);
    return state;
  }
  parseWorkbenchInput(line: string): WorkbenchParsedInput {
    const text = line.trim(); if (!text) throw new Error("empty input");
    if (text.startsWith("{")) { const parsed = JSON.parse(text) as Record<string, unknown>; if (typeof parsed.type !== "string") throw new Error("invalid JSONL action"); return parsed as TuiAction; }
    if (!text.startsWith("/")) return { type: "prompt", text };
    const [command, ...parts] = text.slice(1).split(/\s+/u); const rest = parts.join(" ").trim();
    switch (command) {
      case "approve": return { type: "approve", approval_id: parts[0] ?? this.state.view.approvalRequest?.approval_id ?? "approval" };
      case "reject": return { type: "reject", reason: rest || undefined };
      case "revise": if (!rest) throw new Error("revise requires instruction"); return { type: "revise", instruction: rest };
      case "adopt": if (!parts[0]) throw new Error("adopt requires candidate_id"); return { type: "candidate_adopt", candidate_id: parts[0] };
      case "audition": {
        const mode = parts[0] ?? "offline";
        if (!["play", "pause", "stop", "loop", "seek", "status", "offline"].includes(mode)) throw new Error(`invalid audition mode: ${mode}`);
        const currentArtifact = this.state.view.artifactId ?? "current";
        if (mode === "seek") {
          const beat = Number(parts[1] ?? "0");
          if (!Number.isFinite(beat) || beat < 0) throw new Error("seek requires non-negative beat");
          return { type: "audition", artifact_id: currentArtifact, feedback: "seek", audition_args: { start_beat: beat } };
        }
        if (mode === "loop") {
          if (parts[1] === "off" || parts[1] === "false") {
            return { type: "audition", artifact_id: currentArtifact, feedback: "loop", audition_args: { enabled: false } };
          }
          if (parts[1] !== undefined && parts[2] !== undefined) {
            const startBeat = Number(parts[1]);
            const endBeat = Number(parts[2]);
            if (!Number.isFinite(startBeat) || !Number.isFinite(endBeat) || startBeat < 0 || endBeat <= startBeat) {
              throw new Error("loop requires valid start_beat < end_beat");
            }
            return { type: "audition", artifact_id: currentArtifact, feedback: "loop", audition_args: { enabled: true, start_beat: startBeat, end_beat: endBeat } };
          }
          return { type: "audition", artifact_id: currentArtifact, feedback: "loop", audition_args: { enabled: true } };
        }
        if (mode === "status") {
          return { type: "audition", artifact_id: currentArtifact, feedback: "status" };
        }
        return { type: "audition", artifact_id: parts[1] ?? currentArtifact, feedback: mode };
      }
      case "feedback": {
        const fbText = parts.slice(1).join(" ").trim();
        if (!parts[0] || !fbText) throw new Error("feedback requires artifact_id and text");
        return { type: "feedback", artifact_id: parts[0], text: fbText };
      }
      case "steer": if (!rest) throw new Error("steer requires instruction"); return { type: "steer", instruction: rest };
      case "abort": return { type: "abort", reason: rest || undefined };
      case "recover": return { type: "recovery" };
      case "summary": case "help": case "quit": return { type: command };
      default: throw new Error(`unknown command: /${command}`);
    }
  }
  get state(): TuiInteractionState { const view = projectTaskViewModel(this.events); return Object.freeze({ events: Object.freeze([...this.events]), view, mode: view.status === "WAITING_USER" ? "waiting_user" : view.status === "BLOCKED" ? "blocked" : view.status === "DELIVERED" ? "delivered" : "running" }); }
  dispatch(action: TuiAction): TuiInteractionState {
    switch (action.type) {
      case "abort": this.runtime.abort(action.reason ?? "user_abort"); break;
      case "steer": case "revise": this.runtime.steer(action.instruction); break;
      case "reject": this.runtime.emit("task_blocked", "BLOCKED", { reason: action.reason ?? "rejected" }, `tui:reject:${Date.now()}`, 0, "BLOCKED"); break;
      case "approve": this.runtime.emit("task_progress", "ACTIVE", { message: `approval accepted: ${action.approval_id}` }, `tui:approve:${action.approval_id}`, 0); break;
      case "candidate_adopt": this.runtime.emit("task_progress", "ACTIVE", { candidate_branch: `${action.candidate_id}:adopted` }, `tui:candidate:${action.candidate_id}`, 0); break;
      case "audition": this.runtime.emit("task_progress", "ACTIVE", { audition: { status: action.feedback ?? "submitted", artifact_id: action.artifact_id } }, `tui:audition:${action.artifact_id}`, 0); break;
      case "feedback": {
        const currentArtifact = this.state.view.artifactId;
        if (currentArtifact && action.artifact_id !== currentArtifact) {
          this.runtime.emit("task_waiting_user", "WAITING_USER", {
            approval_request: {
              approval_id: `stale-feedback:${action.artifact_id}`,
              task_id: this.runtime.taskId,
              plan_version: 1,
              expected_revision: 0,
              protection_scope: ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"],
              side_effect_summary: `反馈锚定旧 artifact (${action.artifact_id})，与当前 (${currentArtifact}) 存在版本偏移`,
            },
            feedback: { status: "stale_version_offset", artifact_id: action.artifact_id, current_artifact_id: currentArtifact, text: action.text },
          }, `tui:feedback-stale:${action.artifact_id}`, 0, "WAITING_USER");
        } else {
          this.runtime.emit("task_progress", "ACTIVE", { feedback: { status: "submitted", artifact_id: action.artifact_id, text: action.text } }, `tui:feedback:${action.artifact_id}`, 0);
        }
        break;
      }
      case "recovery": this.runtime.markRecovery("RECOVERY_REQUIRED"); break;
    }
    return this.syncFromRuntime();
  }
}
