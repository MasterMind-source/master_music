import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Eip001FaultSimulator } from "../packages/integration-port/src/simulator.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { TaskEventLog, deriveWorkingMemory, checkConsistency, CompletionGate, RuntimeEngine, submitExternalWrite, OFFLINE_PROVIDER_CATALOG, ProviderRegistry, projectTaskViewModel, renderTaskWithPiTui } from "../packages/runtime-core/src/index.ts";
import { makeEvent } from "../packages/runtime-core/src/envelope.ts";

function event(task: string, sequence: number, branch = "branch-main") { return makeEvent({ event_id: `${task}:${sequence}`, task_id: task, session_id: "session-a02", branch_id: branch, sequence, event_type: sequence === 1 ? "task_progress" : "task_settled", task_status: sequence === 1 ? "ACTIVE" : "DELIVERED", plan_version: 1, operation_id: "", expected_revision: 0, payload: sequence === 1 ? { message: "accepted" } : { summary: "done" } }); }

test("durable TaskEventLog lease, checksum, recovery and no split brain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a02-log-"));
  const log = await TaskEventLog.open({ directory: dir, taskId: "task-a02", sessionId: "session-a02", branchId: "branch-main" });
  await log.append(event("task-a02", 1));
  await assert.rejects(() => TaskEventLog.open({ directory: dir, taskId: "task-a02" }), /owner lease/);
  await log.close();
  const reopened = await TaskEventLog.open({ directory: dir, taskId: "task-a02", sessionId: "session-a02", branchId: "branch-main" });
  await reopened.append(event("task-a02", 2));
  assert.equal(deriveWorkingMemory(reopened.entries, "branch-main").sequence, 2);
  assert.equal(checkConsistency(reopened.entries, { sessionId: "session-a02", branchId: "branch-main", leafSequence: 2 }, { revision: 0 }).consistent, true);
  await reopened.close();
  const raw = JSON.parse(await readFile(join(dir, "task-a02.events.json"), "utf8")); raw.checksum = "bad"; await writeFile(join(dir, "task-a02.events.json"), JSON.stringify(raw));
  await assert.rejects(() => TaskEventLog.open({ directory: dir, taskId: "task-a02" }), /corrupt/);
});

test("Completion Gate allows one remediation then loop-guards", async () => {
  const gate = new CompletionGate({ maxRemediation: 1, maxSteps: 5, allowedTools: [] });
  const missing = [{ id: "proof", description: "proof", verify: () => false }];
  assert.equal((await gate.evaluate(missing)).decision.continue, true);
  const second = await gate.evaluate(missing, "same-error");
  assert.equal(second.decision.continue, false); assert.equal(second.verdict, "PARTIAL");
  const runtime = new RuntimeEngine("t", "s", "b"); runtime.abort(); assert.equal(runtime.state, "BLOCKED");
});

test("external write uncertain/partial failure never replays automatically", async () => {
  let calls = 0;
  const result = await submitExternalWrite({ operation_id: "op", expected_revision: 0, intent: { value: 1 }, status: "intent" }, async () => { calls++; return { status: "uncertain", error_code: "save_verify_uncertain" }; }, async () => true);
  assert.equal(calls, 1); assert.equal(result.recovery_required, true); assert.equal(result.readback_proof, undefined);
});

test("ProviderProfile catalog switches and EIP-001 simulator reproduces boundaries", async () => {
  const registry = new ProviderRegistry(); OFFLINE_PROVIDER_CATALOG.forEach((profile) => registry.register(profile)); assert.equal(registry.list().length, 2);
  const sim = new Eip001FaultSimulator();
  assert.equal((await sim.execute({ request_id: "1", op: "discover" })).status, "succeeded");
  sim.inject("engine_busy"); assert.equal((await sim.execute({ request_id: "2", op: "midi_edit", notes: [] })).error_code, "ENGINE_BUSY"); sim.clearFaults();
  sim.inject("edit_while_playing"); assert.equal((await sim.execute({ request_id: "3", op: "midi_edit", notes: [] })).error_code, "edit_while_playing"); sim.clearFaults();
  assert.equal((await sim.execute({ request_id: "4", op: "midi_edit", notes: [{ pitch: 128, start: 0, length: 1, velocity: 80 }] })).error_category, "invalid_input");
  sim.inject("save_verify_uncertain"); assert.equal((await sim.execute({ request_id: "5", op: "save" })).error_code, "save_verify_uncertain");
  sim.inject("restart"); assert.equal((await sim.execute({ request_id: "6", op: "session_summary" })).status, "succeeded");
});

test("real isolated Pi SessionManager + Extension hooks + offline provider are wired", async () => {
  const root = join(process.cwd(), "build/isolation");
  const runtime = new RuntimeEngine("pi-task", "pi-session", "branch-main"); runtime.emit("task_progress", "ACTIVE", { message: "pi runtime probe" });
  const handle = await createRealPiSession(root, runtime, { exposeBaitBashForSecurityTest: true });
  assert.equal(handle.probe.available, true);
  assert.equal(handle.probe.sessionCreated, true);
  assert.equal(handle.probe.providerRegistered, true);
  const probe = await handle.exercise();
  assert.equal(probe.activeTools.filter((name) => name.startsWith("music_")).length, 18);
  assert.ok(probe.activeTools.includes("bash"));
  assert.ok(probe.blockedToolCalls.includes("bash"));
  assert.equal(probe.contextHook, true);
  assert.equal(probe.compactionHook, true);
  await handle.close();
});

test("real Pi TuiBase projection renders recovery state offline", async () => {
  const view = projectTaskViewModel([event("tui-task", 1), makeEvent({ event_id: "tui-task:2", task_id: "tui-task", session_id: "session-a02", branch_id: "branch-main", sequence: 2, event_type: "task_blocked", task_status: "BLOCKED", plan_version: 1, operation_id: "", expected_revision: 0, payload: { reason: "RECOVERY_REQUIRED", recovery_condition: "RECOVERY_REQUIRED" } })]);
  const result = await renderTaskWithPiTui(view, 80, join(process.cwd(), "build/pi-v1.7.0"));
  assert.equal(result.available, true); assert.equal(result.usedTuiBase, true); assert.match(result.snapshot, /BLOCKED/);
});

test("runtime-core has no music-domain hard-coded concepts", async () => {
  const source = await readFile(join(process.cwd(), "packages/runtime-core/src/runtime.ts"), "utf8");
  assert.doesNotMatch(source, /\b(track|bar|key|soundfont|MusicPlan)\b/u);
});
