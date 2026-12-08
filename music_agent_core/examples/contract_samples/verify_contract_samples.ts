import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Eip001FaultSimulator, type SimulatorResponse } from "../../packages/integration-port/src/simulator.ts";
import { makeEvent, assertValidTaskEventEnvelope, type ApprovalRequest, type TaskEventEnvelope } from "../../packages/runtime-core/src/envelope.ts";
import { projectTaskViewModel, renderTask } from "../../packages/runtime-core/src/tui.ts";
import { renderTaskWithPiTui } from "../../packages/runtime-core/src/pi-tui.ts";
import { LocalRevisionOrchestrator, createRevisionPlan } from "../../packages/music-domain/src/revision.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "fixtures");
const reports = join(here, "reports");
const now = "2026-11-29T08:00:00.000Z";
const protocol = "aip-001/stdio-jsonl/0.1";

function request(request_id: string, operation_id: string, operation: string, payload: unknown, expected_revision: number | null): Record<string, unknown> {
  return { protocol_version: protocol, request_id, operation_id, operation, payload, expected_revision, cancel: { requested: false }, deadline: { timeout_ms: 5000 } };
}
function response(r: SimulatorResponse, operation_id: string, errorClass?: string, retryHint = "none"): Record<string, unknown> {
  return { protocol_version: protocol, request_id: r.request_id, operation_id, operation: r.op, status: r.status, result: r.result ?? null, error_class: errorClass ?? (r.error_category ?? null), retry_hint: retryHint, ...(r.status === "uncertain" ? { recovery_condition: "RECOVERY_REQUIRED" } : {}) };
}
function lines(values: readonly unknown[]): string { return values.map((value) => JSON.stringify(value)).join("\n") + "\n"; }
function eventBase(event_id: string, sequence: number, event_type: TaskEventEnvelope["event_type"], task_status: TaskEventEnvelope["task_status"], operation_id: string, expected_revision: number, payload: Record<string, unknown>, verdict?: TaskEventEnvelope["delivery_verdict"]): TaskEventEnvelope {
  return makeEvent({ event_id, task_id: "task-a06-samples", session_id: "sess-a06", branch_id: "main", sequence, event_type, task_status, plan_version: 1, operation_id, expected_revision, payload, ...(verdict ? { delivery_verdict: verdict } : {}), created_at: now });
}
function approval(): ApprovalRequest { return Object.freeze({ approval_id: "approval-a06", task_id: "task-a06-samples", plan_version: 1, expected_revision: 2, protection_scope: Object.freeze(["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"]), side_effect_summary: "只更新目标范围并追加新 artifact", engine_session_id: "sess-a06", engine_revision: 2 }); }

async function runSevenCategories(): Promise<readonly string[]> {
  await mkdir(fixtures, { recursive: true }); await mkdir(reports, { recursive: true });
  const written: string[] = [];
  const write = async (name: string, values: readonly unknown[]) => { await writeFile(join(fixtures, name), lines(values), "utf8"); written.push(name); };

  const success = new Eip001FaultSimulator("sess-success");
  const d = await success.execute({ request_id: "success-discover", op: "discover" });
  const track = await success.execute({ request_id: "success-track", op: "create_track", track_id: "trk-strings", input: "strings" });
  const edit = await success.execute({ request_id: "success-edit", op: "midi_edit", track_id: "trk-strings", notes: [{ pitch: 53, start: 10, length: 1, velocity: 70 }] });
  const exportResult = await success.execute({ request_id: "success-export", op: "export_wav", artifact: "artifacts/success-v1.wav" });
  await write("01_success.jsonl", [request("success-discover", "op-success-discover", "capability.discover", {}, null), response(d, "op-success-discover"), request("success-edit", "op-success-edit", "arrangement.write", { session_id: "sess-success", track_id: "trk-strings", notes: [{ pitch: 53, start: 10, length: 1, velocity: 70 }] }, 1), response(track, "op-success-track"), response(edit, "op-success-edit"), response(exportResult, "op-success-export")]);

  const unavailable = new Eip001FaultSimulator("sess-unavailable");
  const unavailableResult = await unavailable.execute({ request_id: "unavailable-play", op: "play" });
  await write("02_unavailable.jsonl", [request("unavailable-play", "op-unavailable-play", "transport.play", { session_id: "sess-unavailable" }, 0), response(unavailableResult, "op-unavailable-play", "unavailable", "use_offline_artifact_or_bind_a_realtime_backend")]);

  const invalid = new Eip001FaultSimulator("sess-invalid");
  const invalidResult = await invalid.execute({ request_id: "invalid-midi", op: "midi_edit", track_id: "trk-invalid", notes: [{ pitch: 128, start: 0, length: 1, velocity: 90 }] });
  await write("03_invalid_input.jsonl", [request("invalid-midi", "op-invalid-midi", "arrangement.write", { session_id: "sess-invalid", track_id: "trk-invalid", notes: [{ pitch: 128, start: 0, length: 1, velocity: 90 }] }, 0), response(invalidResult, "op-invalid-midi", "invalid_input", "correct_pitch_and_retry_with_same_revision")]);

  const conflict = new Eip001FaultSimulator("sess-conflict"); conflict.setRealtimeBackend("JACK");
  await conflict.execute({ request_id: "conflict-play", op: "play" });
  const conflictResult = await conflict.execute({ request_id: "conflict-mix", op: "mix_set", track_id: "trk-strings", input: { volume: -6, pan: 0 } });
  await write("04_playback_conflict.jsonl", [request("conflict-mix", "op-conflict-mix", "mix.set", { session_id: "sess-conflict", track_id: "trk-strings", volume_db: -6 }, 1), response(conflictResult, "op-conflict-mix", "precondition", "stop_transport_then_read_summary_before_retry")]);

  const partial = new Eip001FaultSimulator("sess-partial"); partial.inject("batch_partial_failure");
  const partialResult = await partial.execute({ request_id: "partial-batch", op: "batch", stop_on_error: true, input: [{ op: "create_project", request_id: "partial-step-0" }, { op: "midi_edit", request_id: "partial-step-1", track_id: "trk-b", notes: [{ pitch: 128, start: 0, length: 1, velocity: 90 }] }, { op: "save", request_id: "partial-step-2" }] });
  await write("05_partial_failure.jsonl", [request("partial-batch", "op-partial-batch", "batch", { stop_on_error: true, steps: [{ operation: "session.create" }, { operation: "arrangement.write" }, { operation: "session.save" }] }, 0), response(partialResult, "op-partial-batch", "partial_failure", "read_summary_and_resume_from_failed_step")]);

  const uncertain = new Eip001FaultSimulator("sess-uncertain"); uncertain.inject("save_verify_uncertain");
  const uncertainResult = await uncertain.execute({ request_id: "uncertain-save", op: "save" });
  const recoveryEvent = eventBase("evt-recovery", 1, "task_blocked", "BLOCKED", "op-uncertain-save", 0, { reason: "save终态无法确认", recovery_condition: "RECOVERY_REQUIRED", stage: "session.save" }, "BLOCKED");
  await write("06_uncertain_recovery_required.jsonl", [request("uncertain-save", "op-uncertain-save", "session.save", { session_id: "sess-uncertain" }, 0), response(uncertainResult, "op-uncertain-save", "uncertain", "run_session_summary_before_any_write_retry"), recoveryEvent]);

  const protectedSim = new Eip001FaultSimulator("sess-protected");
  await protectedSim.execute({ request_id: "protected-track", op: "create_track", track_id: "trk-strings", input: "strings" });
  await protectedSim.execute({ request_id: "protected-notes", op: "midi_edit", track_id: "trk-strings", notes: [{ pitch: 48, start: 1, length: 1, velocity: 88 }, { pitch: 57, start: 8, length: 3, velocity: 75 }] });
  const plan = createRevisionPlan({ plan_id: "a06-plan-v1", parent_plan_id: null, plan_version: 1, task_id: "task-a06-protected", engine_session_id: protectedSim.snapshot.session_id, engine_revision: protectedSim.snapshot.revision, capability_snapshot_hash: "cap-a06", target_scope: { track_id: "trk-strings", start_bar: 9, end_bar: 16 }, musical_context: { previous_bars: "bars 5-8: piano motif", next_bars: "bars 17-20: bass release", adjacent_voices: ["piano", "bass"], harmonic_anchor: "C major", motif_anchor: "ascending fourth", register_anchor: "strings above piano" }, intent: "protected local revision", requested_changes: { operation: "notes", notes: [{ pitch: 53, start: 10, length: 1, velocity: 70 }] } });
  const protectedResult = await new LocalRevisionOrchestrator(protectedSim).apply(plan);
  const protectedResponse = { protocol_version: protocol, request_id: "protected-revision", operation_id: "op-protected-revision", operation: "revision.replace_range", status: protectedResult.status === "VERIFIED" ? "succeeded" : "failed", result: { target_range: plan.target_scope, protection: protectedResult.protection, artifact: protectedResult.artifact ?? null }, error_class: null, retry_hint: "none" };
  await write("07_protected_local_revision.jsonl", [request("protected-revision", "op-protected-revision", "revision.replace_range", { session_id: "sess-protected", track_id: "trk-strings", target_scope: plan.target_scope, protection_scope: ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"], boundary_note_policy: "preserve" }, protectedSim.snapshot.revision - 1), protectedResponse, ...protectedResult.events]);

  const publicEvents: TaskEventEnvelope[] = [
    eventBase("evt-progress", 1, "task_progress", "ACTIVE", "op-tui", 0, { message: "能力快照已刷新", stage: "discover", capability_snapshot: { captured_at: now, ttl: 30000 } }),
    eventBase("evt-waiting", 2, "task_waiting_user", "WAITING_USER", "op-tui", 1, { approval_request: approval(), reason: "等待计划审批" }),
    eventBase("evt-artifact", 3, "artifact_ready", "ACTIVE", "op-tui", 2, { artifact_id: "art-tui-v1", relative_path: "artifacts/tui-v1.wav", engine_revision: 2, sha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", evidence_status: "technical_rendered", availability: "available" }),
    eventBase("evt-blocked", 4, "task_blocked", "BLOCKED", "op-tui", 2, { reason: "需要恢复核对", recovery_condition: "RECOVERY_REQUIRED", stage: "session.save" }, "BLOCKED"),
    eventBase("evt-settled", 5, "task_settled", "DELIVERED", "op-tui", 2, { summary: "恢复后完成", artifact_id: "art-tui-v1" }, "PARTIAL"),
    eventBase("evt-abort", 6, "abort_requested", "BLOCKED", "op-tui-abort", 2, { reason: "用户取消" }),
    eventBase("evt-steer", 7, "steer_queued", "ACTIVE", "op-tui-steer", 2, { instruction: "保留已验证成果并等待下一步" }),
  ];
  for (const event of publicEvents) assertValidTaskEventEnvelope(event);
  await write("tui_public_events.jsonl", publicEvents);
  const view = projectTaskViewModel(publicEvents);
  const rendered = renderTask(view);
  assert.match(rendered, /APPROVAL approval-a06/);
  assert.match(rendered, /ARTIFACT art-tui-v1/);
  assert.match(rendered, /STEER_QUEUED 1/);
  const tui = await renderTaskWithPiTui(view, 100, resolve(here, "../../build/pi-v1.7.0"));
  assert.equal(tui.available, true, tui.error);
  assert.equal(tui.usedTuiBase, true);
  assert.match(tui.snapshot, /art-tui-v1/);
  await writeFile(join(reports, "tui_snapshot.txt"), tui.snapshot + "\n", "utf8");
  await writeFile(join(reports, "tui_mapping.txt"), "TUI_PUBLIC_EVENT_MAPPING=PASS\n", "utf8");
  await writeFile(join(reports, "state_digest.txt"), createHash("sha256").update(JSON.stringify({ success: success.snapshot, protected: protectedSim.snapshot })).digest("hex") + "\n", "utf8");
  return written;
}

async function scanForLeaks(files: readonly string[]): Promise<void> {
  const forbidden = [
    /route_pbd_id/i,
    /\.headless_/i,
    /(?:^|["'`])\/home\//,
    /(?:^|["'`])\/usr\//,
    /(?:api[_ -]?key|token|password|secret)\s*[:=]\s*["'][^"']+/i,
    /TaskEventLog[\\/]/,
  ];
  const violations: string[] = [];
  for (const file of files) {
    const content = await readFile(file, "utf8");
    for (const pattern of forbidden) if (pattern.test(content)) violations.push(`${file}:${pattern}`);
  }
  assert.deepEqual(violations, [], `public leakage detected: ${violations.join(", ")}`);
}

const names = await runSevenCategories();
const allFiles = [...names.map((name) => join(fixtures, name)), join(fixtures, "tui_public_events.jsonl"), resolve(here, "../../../contracts/integration-agent/AIP-001_agent_core_capability_needs.md"), resolve(here, "../../docs/adr/ADR-004_integration_port_and_contract_proposal.md")];
await scanForLeaks(allFiles);
const report = { sample_count: 7, fixtures: names, leakage_scan: "PASS", tui_public_event_mapping: "PASS", generated_at: now };
await writeFile(join(reports, "verification.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
console.log("SEVEN_CONTRACT_SAMPLES_PASS=PASS");
console.log("NO_INTERNAL_LEAKAGE_CHECK=PASS");
console.log("TUI_PUBLIC_EVENT_MAPPING=PASS");
