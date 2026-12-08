import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Eip001FaultSimulator } from "../packages/integration-port/src/simulator.ts";
import { projectTaskViewModel, renderTask } from "../packages/runtime-core/src/tui.ts";
import { renderTaskWithPiTui } from "../packages/runtime-core/src/pi-tui.ts";
import { PROTECTION_SCOPES, LocalRevisionOrchestrator, adoptRevisionCandidate, auditionPlayback, checkSevenScopeProtection, createRevisionCandidates, createRevisionPlan, analysisFeedback, type RevisionPlan } from "../packages/music-domain/src/revision.ts";

async function seeded(): Promise<Eip001FaultSimulator> {
  const sim = new Eip001FaultSimulator("a05-session");
  for (const track of [["strings", "strings"], ["piano", "piano"], ["bass", "bass"]] as const) await sim.execute({ request_id: `create:${track[0]}`, op: "create_track", track_id: track[0], input: track[1] });
  await sim.execute({ request_id: "notes:strings", op: "midi_edit", track_id: "strings", notes: [{ pitch: 48, start: 1, length: 1, velocity: 88 }, { pitch: 52, start: 10, length: 1, velocity: 90 }, { pitch: 55, start: 20, length: 1, velocity: 80 }, { pitch: 57, start: 8, length: 3, velocity: 75 }] });
  await sim.execute({ request_id: "notes:piano", op: "midi_edit", track_id: "piano", notes: [{ pitch: 72, start: 10, length: 1, velocity: 100 }] });
  await sim.execute({ request_id: "notes:bass", op: "midi_edit", track_id: "bass", notes: [{ pitch: 36, start: 10, length: 2, velocity: 80 }] });
  return sim;
}
function plan(sim: Eip001FaultSimulator, version: number, changes: Readonly<Record<string, unknown>>): RevisionPlan {
  return createRevisionPlan({ plan_id: `a05-plan-v${version}`, parent_plan_id: version === 1 ? null : `a05-plan-v${version - 1}`, plan_version: version, task_id: "a05-task", engine_session_id: sim.snapshot.session_id, engine_revision: sim.snapshot.revision, capability_snapshot_hash: "cap-a05", target_scope: { track_id: "strings", start_bar: 9, end_bar: 16 }, musical_context: { previous_bars: "bars 5-8: piano motif", next_bars: "bars 17-20: bass release", adjacent_voices: ["piano", "bass"], harmonic_anchor: "C major / predominant", motif_anchor: "ascending fourth", register_anchor: "strings above piano" }, intent: `round ${version} local revision`, requested_changes: changes });
}

test("A05 three rounds keep seven scopes, artifacts and append-only design records", async () => {
  const sim = await seeded(); const root = await mkdtemp(join(tmpdir(), "a05-records-")); const workflow = new LocalRevisionOrchestrator(sim, { designLogDirectory: root });
  const first = await workflow.apply(plan(sim, 1, { operation: "notes", notes: [{ pitch: 53, start: 10, length: 1, velocity: 70 }] }));
  assert.equal(first.status, "VERIFIED"); assert.equal(first.protection.passed, true); assert.deepEqual(Object.keys(first.protection.scopes), [...PROTECTION_SCOPES]); assert.equal(first.protection.scopes.expression.status, "unsupported"); assert.ok(first.artifact?.technical_rendered); assert.equal(first.artifact?.human_listened, false);
  const listened = workflow.recordFeedback({ schema_version: 1, feedback_id: "feedback-1", artifact_id: first.artifact!.artifact_id, plan_version: 1, engine_revision: first.artifact!.engine_revision, feedback_text: "第 9–16 小节弦乐太满，只调轻并简化织体，别动钢琴和低音", created_at: "2026-11-29T00:00:00.000Z" }); assert.equal(listened.status, "accepted"); assert.equal(listened.artifact?.human_listened, true);
  const second = await workflow.apply(plan(sim, 2, { operation: "sound", sound_id: "lv2.reasonablesynth" })); assert.equal(second.status, "VERIFIED");
  const third = await workflow.apply(plan(sim, 3, { operation: "mix", mix: { volume: -6, pan: -10 } })); assert.equal(third.status, "VERIFIED"); assert.equal(third.protection.scopes.mix.status, "passed");
  assert.equal(Object.keys(sim.snapshot.artifacts).length, 3);
  const records = await readdir(join(root, "a05-task")); assert.deepEqual(records.sort(), ["v1.md", "v2.md", "v3.md"]); const text = await readFile(join(root, "a05-task", "v3.md"), "utf8"); assert.match(text, /protection/); assert.match(text, /technical_rendered/); assert.doesNotMatch(text, /\/home\/master/);
});

test("A05 protection gate blocks injected non-target mutation", async () => {
  const sim = await seeded(); const before = sim.snapshot; await sim.execute({ request_id: "evil", op: "mix_set", track_id: "piano", input: { volume: -9, pan: 20 } }); const after = sim.snapshot; const report = checkSevenScopeProtection(before, after, plan(sim, 1, { operation: "notes", notes: [] })); assert.equal(report.passed, false); assert.equal(report.scopes.mix.status, "failed"); assert.ok(report.scopes.mix.changes.length > 0);
});

test("A05 stale artifact feedback waits for confirmation and candidate adoption is versioned", async () => {
  const sim = await seeded(); const workflow = new LocalRevisionOrchestrator(sim, { exportArtifact: true }); const first = await workflow.apply(plan(sim, 1, { operation: "notes", notes: [{ pitch: 53, start: 10, length: 1, velocity: 70 }] })); assert.equal(first.status, "VERIFIED"); await sim.execute({ request_id: "later", op: "mix_set", track_id: "piano", input: { volume: -3, pan: 0 } }); const stale = workflow.recordFeedback({ schema_version: 1, feedback_id: "stale", artifact_id: first.artifact!.artifact_id, plan_version: 1, engine_revision: first.artifact!.engine_revision, feedback_text: "旧版本听感", created_at: "2026-11-29T00:00:00.000Z" }); assert.equal(stale.status, "WAITING_USER"); assert.equal(stale.reason, "stale_artifact_version_offset");
  const branches = createRevisionCandidates(plan(sim, 2, { operation: "notes", notes: [] }), [{ candidate_id: "A", summary: "开放织体", rationale: "留出钢琴空间" }, { candidate_id: "B", summary: "短音型", rationale: "增强律动" }]); assert.equal(branches.length, 2); assert.notEqual(branches[0]!.branch_id, branches[1]!.branch_id); const adopted = adoptRevisionCandidate(branches, "B", sim.snapshot.revision); assert.equal(adopted.parent_plan_id, branches[1]!.plan.plan_id); assert.equal(adopted.plan_version, 3);
});

test("A05 audition and local analysis degrade clearly, then TUI projects candidate/protection/feedback flow", async () => {
  const sim = await seeded(); const dummy = await auditionPlayback(sim, { action: "play", artifact_id: "a05-task:artifact:v1", plan_version: 1, engine_revision: sim.snapshot.revision }); assert.equal(dummy.status, "unavailable"); assert.equal(dummy.fallback, "offline_wav"); sim.setRealtimeBackend("JACK"); const live = await auditionPlayback(sim, { action: "play", range: { start: 9, end: 16 }, artifact_id: "a05-task:artifact:v1", plan_version: 1, engine_revision: sim.snapshot.revision }); assert.equal(live.status, "playing"); await sim.execute({ request_id: "stop", op: "stop" }); sim.inject("analysis_unavailable"); const analysis = await analysisFeedback(sim, { start: 9, end: 16 }); assert.equal(analysis.status, "unavailable");
  const workflow = new LocalRevisionOrchestrator(sim); const p = plan(sim, 1, { operation: "notes", notes: [] }); const branches = workflow.candidates(p, [{ candidate_id: "A", summary: "A", rationale: "air" }, { candidate_id: "B", summary: "B", rationale: "pulse" }]); const events = workflow.runtime.eventLog; const view = projectTaskViewModel(events); const rendered = renderTask(view); assert.match(rendered, /CANDIDATE_BRANCHES/); const tui = await renderTaskWithPiTui(view, 100, join(process.cwd(), "build/pi-v1.7.0")); assert.equal(tui.available, true); assert.match(tui.snapshot, /CANDIDATE_BRANCHES/); console.log("TUI_CANDIDATE_DIFF_FEEDBACK_FLOW=PASS"); assert.equal(branches.length, 2);
});
