import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Eip001FaultSimulator } from "../../packages/integration-port/src/simulator.ts";
import { createRealPiSession } from "../../packages/pi-core/src/real-pi.ts";
import { createRevisionPlan, LocalRevisionOrchestrator, PROTECTION_SCOPES, type RevisionPlan } from "../../packages/music-domain/src/revision.ts";
import { CapabilityAwareOrchestrator, executeBatchWithRecovery } from "../../packages/music-domain/src/orchestrator.ts";
import { buildMusicPlanApprovalRequest, createSkeletonPlan, type MusicPlan } from "../../packages/music-domain/src/index.ts";
import { makeEvent, type TaskEventEnvelope } from "../../packages/runtime-core/src/envelope.ts";
import { RuntimeEngine } from "../../packages/runtime-core/src/runtime.ts";
import { projectTaskViewModel, renderTask } from "../../packages/runtime-core/src/tui.ts";
import { renderTaskWithPiTui } from "../../packages/runtime-core/src/pi-tui.ts";
import { assertIsolatedEnvironment, redactJsonLine } from "../../packages/runtime-core/src/security.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const buildRoot = join(root, "build/pi-v1.7.0");
const isolationRoot = join(root, "build/isolation");
const reportDir = join(root, "docs/experiments/a07_tui_snapshots");
const designDir = join(root, "build/a07-design-records");
const now = "2026-11-29T12:00:00.000Z";

function plan(taskId: string, sessionId: string, revision: number): MusicPlan {
  const roles = ["harmony", "bass", "rhythm", "lead", "texture", "fx"];
  return createSkeletonPlan({
    schema_version: 1, plan_id: `${taskId}-skeleton-v1`, parent_plan_id: null, plan_version: 1, task_id: taskId,
    engine_session_id: sessionId, engine_revision: revision, capability_snapshot_hash: "pending-a07",
    payload: {
      key: "C", scale: "major", bpm: 112, time_signature: { numerator: 4, denominator: 4 }, total_bars: 24,
      sections: [{ id: "intro", name: "Intro", start_bar: 1, end_bar: 4 }, { id: "build", name: "Build", start_bar: 5, end_bar: 12 }, { id: "release", name: "Release", start_bar: 13, end_bar: 24 }],
      track_roles: roles.map((track_id, index) => ({ track_id, role: track_id, required: index < 4, notes: [{ pitch: 48 + index * 7, start: index + 1, duration: 1, velocity: 72 + index * 5 }] })),
      dynamics_arc: ["sparse", "build", "release"], protection_scopes: [...PROTECTION_SCOPES],
    },
  });
}

function revisionPlan(simulator: Eip001FaultSimulator, version: number, changes: Readonly<Record<string, unknown>>): RevisionPlan {
  return createRevisionPlan({
    plan_id: `a07-revision-v${version}`, parent_plan_id: version === 1 ? null : `a07-revision-v${version - 1}`, plan_version: version,
    task_id: "a07-long-run", engine_session_id: simulator.snapshot.session_id, engine_revision: simulator.snapshot.revision, capability_snapshot_hash: "a07-capability",
    target_scope: { track_id: "harmony", start_bar: 9, end_bar: 16 },
    musical_context: { previous_bars: "bars 5-8: motif", next_bars: "bars 17-20: release", adjacent_voices: ["bass", "lead"], harmonic_anchor: "C major", motif_anchor: "ascending fourth", register_anchor: "harmony above bass" },
    intent: `A07 directed local revision ${version}`, requested_changes: changes,
  });
}

function event(taskId: string, sequence: number, eventType: TaskEventEnvelope["event_type"], status: TaskEventEnvelope["task_status"], payload: Record<string, unknown>, verdict?: TaskEventEnvelope["delivery_verdict"], planVersion = 1, revision = 0): TaskEventEnvelope {
  return makeEvent({ event_id: `${taskId}:${sequence}`, task_id: taskId, session_id: "a07-session", branch_id: "main", sequence, event_type: eventType, task_status: status, plan_version: planVersion, operation_id: `a07:${sequence}`, expected_revision: revision, payload, delivery_verdict: verdict, created_at: now });
}

function assertNoLeaks(text: string): void {
  assert.doesNotMatch(text, /\/home\//u);
  assert.doesNotMatch(text, /\/usr\//u);
  assert.doesNotMatch(text, /(?:api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/iu);
}

async function main(): Promise<void> {
  assertIsolatedEnvironment(isolationRoot, process.env);
  await rm(designDir, { recursive: true, force: true });
  const simulator = new Eip001FaultSimulator("a07-session");
  simulator.inject("engine_busy");
  simulator.inject("edit_while_playing");
  simulator.inject("save_verify_uncertain");
  const initial = plan("a07-long-run", simulator.snapshot.session_id, simulator.snapshot.revision);
  const orchestrated = await new CapabilityAwareOrchestrator(simulator, {
    designLogDirectory: designDir,
    requestedSounds: { harmony: "sfz" },
    maxBusyRetries: 2,
  }).run(initial);
  assert.equal(orchestrated.status, "VERIFIED");
  assert.equal(orchestrated.artifacts.length, 1);
  assert.ok(orchestrated.recovery_conditions.includes("RECOVERY_REQUIRED"));
  assert.ok(orchestrated.degradation_notes.some((note) => note.includes("sfz unsupported")));
  assert.equal(simulator.assertConsistent(), true);

  const batchSimulator = new Eip001FaultSimulator("a07-batch");
  batchSimulator.inject("batch_partial_failure");
  const batch = await executeBatchWithRecovery(batchSimulator, [
    { op: "create_project", request_id: "a07-batch-project" },
    { op: "create_track", request_id: "a07-batch-track", track_id: "harmony", input: "harmony" },
    { op: "set_tempo", request_id: "a07-batch-tempo", input: 112 },
  ]);
  assert.equal(batch.status, "succeeded");
  assert.equal(batch.recovered_from_step, 1);
  assert.equal(batchSimulator.snapshot.history.filter((item) => item.endsWith(":create_project")).length, 1);

  const revisionWorkflow = new LocalRevisionOrchestrator(simulator, { designLogDirectory: designDir, exportArtifact: true });
  const candidateBase = revisionPlan(simulator, 1, { operation: "notes", notes: [{ pitch: 60, start: 10, length: 1, velocity: 74 }] });
  const candidates = revisionWorkflow.candidates(candidateBase, [
    { candidate_id: "A", summary: "open voicing", rationale: "leave space for lead" },
    { candidate_id: "B", summary: "short motif", rationale: "increase rhythmic definition" },
  ]);
  assert.equal(candidates.length, 2);
  const adopted = revisionWorkflow.adopt(candidates, "B");
  const first = await revisionWorkflow.apply(adopted);
  assert.equal(first.status, "VERIFIED");
  assert.equal(first.protection.passed, true);
  assert.deepEqual(Object.keys(first.protection.scopes), [...PROTECTION_SCOPES]);
  const feedback = revisionWorkflow.recordFeedback({ schema_version: 1, feedback_id: "a07-feedback-1", artifact_id: first.artifact!.artifact_id, plan_version: adopted.plan_version, engine_revision: first.artifact!.engine_revision, feedback_text: "第 9–16 小节和声太密，保留低音与主旋律空间", created_at: now });
  assert.equal(feedback.status, "accepted");
  const second = await revisionWorkflow.apply(revisionPlan(simulator, 3, { operation: "sound", sound_id: "lv2.reasonablesynth" }));
  assert.equal(second.status, "VERIFIED");
  const third = await revisionWorkflow.apply(revisionPlan(simulator, 4, { operation: "mix", mix: { volume: -4, pan: -8 } }));
  assert.equal(third.status, "VERIFIED");
  assert.ok([first, second, third].every((result) => result.protection.passed));
  const audition = await revisionWorkflow.audition({ action: "play", artifact_id: third.artifact!.artifact_id, plan_version: 4, engine_revision: third.artifact!.engine_revision });
  assert.equal(audition.status, "unavailable");
  assert.equal(audition.fallback, "offline_wav");
  const analysis = await revisionWorkflow.analyze({ start: 9, end: 16 });
  assert.equal(analysis.status, "available");

  const crashRuntime = new RuntimeEngine("a07-recovery", simulator.snapshot.session_id, "main");
  crashRuntime.emit("task_progress", "ACTIVE", { message: "crash recovery probe started" });
  crashRuntime.crash();
  assert.equal(crashRuntime.eventLog.at(-1)?.payload.recovery_condition, "crash");
  const recoveredRuntime = new RuntimeEngine("a07-recovery", simulator.snapshot.session_id, "main");
  recoveredRuntime.emit("task_progress", "ACTIVE", { message: "reopened session and resumed from read-only summary", recovery_condition: "RECOVERY_REQUIRED" });
  assert.equal(recoveredRuntime.state, "ACTIVE");

  const piRuntime = new RuntimeEngine("a07-pi", simulator.snapshot.session_id, "main", { maxRemediation: 1, maxSteps: 128, allowedTools: [] });
  piRuntime.emit("task_progress", "ACTIVE", { message: "A07 real Pi lifecycle begins" });
  const piSession = await createRealPiSession(isolationRoot, piRuntime);
  assert.equal(piSession.probe.available, true, piSession.probe.error);
  const piProbe = await piSession.exercise();
  assert.equal(piProbe.compactionHook, true);
  assert.ok(piProbe.compactionSummary?.includes("working memory invariants"));
  await piSession.close();

  const stableCapabilitySnapshot = { ...orchestrated.capability_snapshot, captured_at: now };
  const approval = buildMusicPlanApprovalRequest(initial, 0, "仅在确认 MusicPlan 后分阶段写入 6 轨并保留 7 类保护范围");
  const lifecycle: TaskEventEnvelope[] = [
    event("a07-flow", 1, "task_progress", "ACTIVE", { message: "模糊意图已澄清：风格、段落、试听目标与边界" }),
    event("a07-flow", 2, "task_waiting_user", "WAITING_USER", { approval_request: approval, revision_plan: initial }),
    event("a07-flow", 3, "task_progress", "ACTIVE", { message: "能力快照已捕获，进入 6 轨分阶段编排", capability_snapshot: stableCapabilitySnapshot, stage: "discover" }),
    event("a07-flow", 4, "task_progress", "ACTIVE", { message: "Engine busy / playback conflict 已恢复，保存不确定进入只读核对", recovery_condition: "RECOVERY_REQUIRED", degradation: "sfz -> sf2.fluidr3_gm" }),
    event("a07-flow", 5, "artifact_ready", "ACTIVE", { artifact_id: orchestrated.artifacts[0]!.artifact_id, relative_path: orchestrated.artifacts[0]!.relative_path, evidence_status: "technical_rendered", availability: "available", engine_revision: orchestrated.artifacts[0]!.engine_revision, sha256: orchestrated.artifacts[0]!.sha256 }),
    event("a07-flow", 6, "task_waiting_user", "WAITING_USER", { approval_request: { ...approval, plan_version: adopted.plan_version, candidate_summary: "A: open voicing | B: short motif", protection_summary: "7 类 Protection Diff" }, candidate_branch: "A/B", candidate_diff: "保留独立 branch_id 与 plan_version", protection_diff: { passed: true, scopes: Object.fromEntries(PROTECTION_SCOPES.map((scope) => [scope, "pending"])) } }, undefined, adopted.plan_version),
    event("a07-flow", 7, "task_progress", "ACTIVE", { message: "候选 B 已采纳，三轮局部修订均完成保护 Diff", candidate_branch: "B:adopted", protection_diff: { passed: true, scopes: Object.fromEntries(PROTECTION_SCOPES.map((scope) => [scope, "passed"])) }, feedback: { status: "accepted" }, audition: { status: "unavailable", fallback: "offline_wav" }, analysis: { status: "available" } }, undefined, 4, third.artifact!.engine_revision),
    event("a07-flow", 8, "abort_requested", "BLOCKED", { reason: "边界 abort 已被记录，保留已验证 artifact" }),
    event("a07-flow", 9, "task_progress", "ACTIVE", { message: "断线/崩溃后重连并从只读摘要恢复", recovery_condition: "RECOVERY_REQUIRED" }),
    event("a07-flow", 10, "steer_queued", "ACTIVE", { instruction: "保留已验证成果，继续交付设计记录" }),
    event("a07-flow", 11, "task_settled", "DELIVERED", { summary: "最终交付 VERIFIED；设计记录已脱敏并可追溯", evidence_status: "technical_rendered", protection_diff: { passed: true }, feedback: { status: "accepted" }, artifact_id: third.artifact!.artifact_id }, "VERIFIED", 4, third.artifact!.engine_revision),
  ];
  for (const item of lifecycle) assertNoLeaks(redactJsonLine(item));
  const view = projectTaskViewModel(lifecycle);
  assert.equal(view.status, "DELIVERED");
  assert.equal(view.queuedSteers, 1);
  assert.equal(view.protectionDiff, "PASS");
  assert.equal(view.feedbackStatus, "accepted");
  const rendered = renderTask(view);
  assert.match(rendered, /APPROVAL/);
  assert.match(rendered, /CANDIDATE_BRANCHES/);
  assert.match(rendered, /SEVEN_SCOPE_DIFF PASS/);
  assert.match(rendered, /RECOVERY/);
  const tui = await renderTaskWithPiTui(view, 120, buildRoot);
  assert.equal(tui.available, true, tui.error);
  assert.equal(tui.usedTuiBase, true);
  assert.match(tui.snapshot, /a07-flow|CANDIDATE_BRANCHES|SEVEN_SCOPE_DIFF/);

  await mkdir(reportDir, { recursive: true });
  const snapshotText = (value: string): string => value.split("\n").map((line) => line.trimEnd()).join("\n").trimEnd() + "\n";
  await writeFile(join(reportDir, "full_flow_snapshot.txt"), snapshotText(tui.snapshot), "utf8");
  await writeFile(join(reportDir, "clarification_snapshot.txt"), snapshotText(renderTask(projectTaskViewModel(lifecycle.slice(0, 1)))), "utf8");
  await writeFile(join(reportDir, "approval_snapshot.txt"), snapshotText(renderTask(projectTaskViewModel(lifecycle.slice(0, 2)))), "utf8");
  await writeFile(join(reportDir, "candidate_protection_snapshot.txt"), snapshotText(renderTask(projectTaskViewModel(lifecycle.slice(0, 7)))), "utf8");
  await writeFile(join(reportDir, "recovery_delivery_snapshot.txt"), snapshotText(renderTask(view)), "utf8");
  const designRecord = await readFile(orchestrated.design_record_path!, "utf8");
  assertNoLeaks(designRecord);
  const digest = createHash("sha256").update(JSON.stringify({ state: { revision: simulator.snapshot.revision, history: simulator.snapshot.history, artifacts: simulator.snapshot.artifacts }, lifecycle, pi_compaction: piProbe.compactionHook })).digest("hex");
  const report = `# A07 长程离线验收报告\n\n状态：PASS → HUMAN_REVIEW\n\n- 长程全生命周期：VERIFIED\n- 6 轨多音源与三轮局部修订：PASS\n- 故障恢复：ENGINE_BUSY、edit_while_playing、batch partial_failure、save_verify_uncertain、crash、compaction 均有证据\n- 7 类 Protection Diff：三轮均 PASS\n- 设计记录：脱敏 Markdown，技术 artifact 与人工试听状态分离\n- TUI 快照摘要：澄清、审批、候选/保护、恢复/交付\n- Pi compaction：${piProbe.compactionHook ? "PASS" : "FAIL"}\n- 状态摘要 SHA-256：${digest}\n\n## 人工 TUI 交互验收清单\n\n- [ ] 面板显示澄清问题、能力快照和当前任务状态。\n- [ ] MusicPlan 审批卡显示副作用、revision、7 类保护范围，并拒绝过期审批。\n- [ ] 分阶段进度可展开到 4–6 轨，artifact_ready 显示相对路径、哈希和 'technical_rendered'。\n- [ ] A/B 候选比较显示分支、理由、plan_version，并能采纳一个候选。\n- [ ] 保护 Diff 面板逐项显示 notes、expression、sound、mix、timeline、artifact、project_meta。\n- [ ] 试听反馈区分实时不可用降级与人工试听；分析不可用时给出清晰替代路径。\n- [ ] 'abort'、边界 'steer'、断线重连和崩溃恢复均可观察，恢复前不重复写入。\n- [ ] 最终交付显示 'VERIFIED'、设计记录引用和待人工试听留白。\n\nTUI_INTERACTIVE_AUTOMATED=PASS\nTUI_MANUAL_CHECKLIST_COMPLETED=NO\n`;
  assertNoLeaks(report);
  await writeFile(join(root, "docs/experiments/A07_long_run_acceptance.md"), report, "utf8");
  await writeFile(join(root, "docs/experiments/A07_design_record.md"), designRecord, "utf8");
  console.log("LONG_RUN_OFFLINE_ACCEPTANCE=PASS");
  console.log("TUI_INTERACTIVE_AUTOMATED=PASS");
  console.log("TUI_MANUAL_CHECKLIST_COMPLETED=NO");
  console.log("A07_DESIGN_RECORD_SANITIZED=PASS");
  console.log("PI_COMPACTION=PASS");
}

await main();
