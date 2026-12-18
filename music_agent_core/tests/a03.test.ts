import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildMusicPlanApprovalRequest, createElaborationPlan, createSkeletonPlan, decideMusicBriefClarification, MusicDesignLogWriter, parseMusicPlan, registerMusicPlanProofObligations, validateMusicPlan, type MusicPlan } from "../packages/music-domain/src/index.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { makeEvent } from "../packages/runtime-core/src/envelope.ts";
import { projectTaskViewModel, renderTask } from "../packages/runtime-core/src/tui.ts";
import { renderTaskWithPiTui } from "../packages/runtime-core/src/pi-tui.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";

function skeleton(task = "task-a03"): MusicPlan {
  return createSkeletonPlan({ schema_version: 1, plan_id: "plan-a03-v1", parent_plan_id: null, plan_version: 1, task_id: task, engine_session_id: "opaque-session-1", engine_revision: 0, capability_snapshot_hash: "cap-hash-1", payload: { key: "C", scale: "major", bpm: 120, time_signature: { numerator: 4, denominator: 4 }, total_bars: 8, sections: [{ id: "intro", name: "Intro", start_bar: 1, end_bar: 4 }, { id: "a", name: "A", start_bar: 5, end_bar: 8 }], track_roles: [{ track_id: "harmony", role: "harmony", required: true, notes: [{ pitch: 60, start: 0, duration: 1, velocity: 90 }] }, { track_id: "bass", role: "bass", required: false }], dynamics_arc: ["build", "release"], protection_scopes: ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"] } });
}

test("adaptive MusicBrief asks only for high impact ambiguity and records defaults", () => {
  const waiting = decideMusicBriefClarification({ task_id: "t", brief_id: "b", intent_type: "revise", request_text: "处理一下这些轨" });
  assert.equal(waiting.status, "WAITING_USER");
  assert.equal(waiting.questions[0]?.id, "revision_scope");
  const ready = decideMusicBriefClarification({ task_id: "t", brief_id: "b", intent_type: "analyze" });
  assert.equal(ready.status, "READY");
  assert.ok(ready.brief?.audited_defaults.length);
});

test("progressive MusicPlan envelope rejects unknown fields and supports Elaboration parent", () => {
  const first = skeleton();
  assert.throws(() => parseMusicPlan({ ...first, extra: true }), /unknown field/);
  assert.throws(() => parseMusicPlan({ ...first, schema_version: 99 }), /unsupported/);
  const second = createElaborationPlan({ schema_version: 1, plan_id: "plan-a03-v2", parent_plan_id: first.plan_id, plan_version: 2, task_id: first.task_id, engine_session_id: first.engine_session_id, engine_revision: 0, capability_snapshot_hash: first.capability_snapshot_hash, payload: { sections: [{ section_id: "intro", harmony_progression: ["I", "V"], texture_density: 0.4, voice_ranges: { harmony: { min: 48, max: 84 } }, mix_space_intent: "center" }], candidates: [{ candidate_id: "cand-a", summary: "open voicing", rationale: "more air" }], tracks: [{ track_id: "harmony", role: "harmony", required: true }] } });
  assert.equal(second.parent_plan_id, first.plan_id);
  assert.equal(second.payload.kind, "Elaboration");
});

test("three-way validator separates deterministic facts, advisory heuristics, and audition", () => {
  const plan = skeleton();
  const result = validateMusicPlan(plan);
  assert.equal(result.fact.passed, true);
  assert.ok(result.proof_obligations.length);
  assert.equal(result.human_required.status, "unverified");
  assert.equal(result.human_required.human_listened, false);
  const invalid = validateMusicPlan({ ...plan, payload: { ...(plan.payload as object), track_roles: [{ track_id: "bad", role: "bad", required: true, notes: [{ pitch: 128, start: 0, duration: 1, velocity: 90 }] }] } });
  assert.equal(invalid.fact.passed, false);
  assert.ok(invalid.fact.findings.some((finding) => finding.code === "invalid_envelope" || finding.code === "pitch_range"));
  assert.ok(validateMusicPlan({ ...plan, unknown: true }).proof_obligations.length);
  const runtime = new RuntimeEngine("t", "s", "b"); runtime.emit("task_progress", "ACTIVE", { message: "plan" });
  registerMusicPlanProofObligations(runtime, plan);
  assert.equal(runtime.registeredProofObligations.length, 1);
});

test("Agent-owned design log is controlled, redacted, and complete", async () => {
  const root = await mkdtemp(join(tmpdir(), "a03-design-"));
  const plan = skeleton("task-design");
  const validation = validateMusicPlan(plan);
  const writer = new MusicDesignLogWriter(root);
  const path = await writer.write({ task_id: "task-design", plan_version: 1, intent: "create token=sk-live-secret at /home/example/.pi/session", assumptions: ["default tempo"], rationale: ["leave headroom"], diff: "Skeleton -> Elaboration", validation, artifact_refs: ["artifacts/render-1.wav"] });
  const text = await readFile(path, "utf8");
  assert.match(text, /Three-way evaluation/);
  assert.doesNotMatch(text, /sk-live-secret|\/home\/example|\/usr\//);
  assert.throws(() => new MusicDesignLogWriter("relative-dir"), /absolute/);
});

test("MusicPlan approval card renders through real Pi TUI path offline", async () => {
  const plan = skeleton("task-tui");
  const approval = buildMusicPlanApprovalRequest(plan, 0, "仅创建计划候选，不写入工程");
  const events = [makeEvent({ event_id: "task-tui:1", task_id: "task-tui", session_id: "s", branch_id: "b", sequence: 1, event_type: "task_waiting_user", task_status: "WAITING_USER", plan_version: 1, operation_id: "", expected_revision: 0, payload: { approval_request: approval } })];
  const view = projectTaskViewModel(events);
  assert.match(renderTask(view), /PROTECTION/);
  const result = await renderTaskWithPiTui(view, 100, join(process.cwd(), "build/pi-v1.7.0"));
  assert.equal(result.available, true);
  assert.match(result.snapshot, /APPROVAL/);
  assert.match(result.snapshot, /CANDIDATE|PROTECTION/);
  console.log("TUI_MUSICPLAN_APPROVAL_SNAPSHOT=PASS");
});

test("real isolated Pi hooks execute runtime completion gate and compaction invariant summary", async () => {
  const root = join(process.cwd(), "build/isolation");
  const runtime = new RuntimeEngine("pi-a03", "session-a03", "branch-main", { maxRemediation: 1, maxSteps: 32, allowedTools: [] });
  runtime.emit("task_progress", "ACTIVE", { message: "pi a03 hook probe" });
  let satisfied = false;
  runtime.registerProofObligations([{ id: "a03-proof", description: "test proof", verify: () => satisfied }]);
  const handle = await createRealPiSession(root, runtime);
  assert.equal(handle.probe.available, true);
  const first = await handle.exercise();
  assert.equal(first.settleHook, true);
  assert.ok(first.settleContinuationCount >= 1);
  assert.match(first.compactionSummary ?? "", /working memory invariants/);
  const fuse = await runtime.settle();
  assert.equal(fuse.decision.continue, false);
  assert.equal(fuse.verdict, "PARTIAL");
  satisfied = true;
  await handle.close();
});
