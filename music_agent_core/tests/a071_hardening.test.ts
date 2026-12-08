import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Eip001FaultSimulator } from "../packages/integration-port/src/simulator.ts";
import { CompletionGate, RuntimeEngine, submitExternalWrite } from "../packages/runtime-core/src/runtime.ts";
import { redactJsonLine } from "../packages/runtime-core/src/security.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { createRevisionPlan, checkSevenScopeProtection } from "../packages/music-domain/src/revision.ts";
import { createRealPiSession, MUSIC_TOOL_NAMES } from "../packages/pi-core/src/real-pi.ts";
import { InteractiveMusicTui } from "../packages/runtime-core/src/pi-tui.ts";

test("A07.1 redaction covers bearer, JSON, JWT, query and userinfo", () => {
  const token = "sk-" + "A".repeat(32); const line = redactJsonLine({ h: `Authorization: Bearer ${token}`, json: `{"apiKey":"${token}"}`, url: `https://u:${token}@example.test/?token=${token}`, jwt: `eyJ${"A".repeat(12)}.${"B".repeat(12)}.${"C".repeat(12)}` });
  assert.doesNotMatch(line, /sk-|Bearer [A-Za-z0-9]/u); assert.match(line, /\[REDACTED\]/u);
});
test("A07.1 completion gate never verifies an empty obligation set", async () => { const result = await new CompletionGate().evaluate([]); assert.equal(result.verdict, "BLOCKED"); assert.deepEqual(result.missing, ["proof_obligations_required"]); });
test("A07.1 simulator enforces revision fence and writes relative artifact", async () => { const root = await mkdtemp(join(tmpdir(), "a071-artifact-")); const sim = new Eip001FaultSimulator("a071", { artifactRoot: root }); const first = await sim.execute({ request_id: "p", op: "create_project" }); assert.equal(first.status, "succeeded"); const stale = await sim.execute({ request_id: "stale", op: "create_track", expected_revision: 0, track_id: "x" }); assert.equal(stale.error_code, "stale_revision"); const exported = await sim.execute({ request_id: "e", op: "export_wav", artifact: "artifacts/a.wav", expected_revision: sim.snapshot.revision }); assert.equal(exported.status, "succeeded"); });
test("A07.1 scan distinguishes orphan tmp recovery from corruption", async () => { const dir = await mkdtemp(join(tmpdir(), "a071-scan-")); await writeFile(join(dir, "orphan.events.json.tmp-1"), "partial"); const report = await TaskEventLog.scan(dir); assert.equal(report[0]?.status, "needs_recovery"); });
test("A07.1 interactive TUI actions stay in typed event projection", () => { const runtime = new RuntimeEngine("tui", "s", "b"); runtime.emit("task_progress", "ACTIVE", { message: "ready" }); const tui = new InteractiveMusicTui(runtime); const state = tui.dispatch({ type: "steer", instruction: "keep harmony" }); assert.equal(state.view.queuedSteers, 1); assert.equal(state.mode, "running"); });

function waitForLine(child: ReturnType<typeof spawn>, wanted: RegExp): Promise<string> { return new Promise((resolve, reject) => { let data = ""; child.stdout?.setEncoding("utf8"); child.stdout?.on("data", (chunk: string) => { data += chunk; const line = data.split(/\r?\n/u).find((item) => wanted.test(item)); if (line) resolve(line); }); child.once("error", reject); child.once("exit", (code) => { if (code !== 0) reject(new Error(`child exited ${code}: ${data}`)); }); }); }

test("A07.2 flock lease rejects a concurrent process and survives SIGKILL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a072-flock-")); const eventLogPath = `${process.cwd()}/packages/runtime-core/src/event-log.ts`;
  const source = `import { TaskEventLog } from ${JSON.stringify(eventLogPath)}; const log=await TaskEventLog.open({directory:process.env.LOG_DIR,taskId:'same'}); console.log('OPEN'); process.stdin.resume();`;
  const first = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", source], { env: { ...process.env, LOG_DIR: dir }, stdio: ["pipe", "pipe", "pipe"] }); await waitForLine(first, /^OPEN$/u);
  const secondSource = `import { TaskEventLog } from ${JSON.stringify(eventLogPath)}; try { await TaskEventLog.open({directory:process.env.LOG_DIR,taskId:'same'}); console.log('OPEN'); } catch (e) { console.log(String(e)); process.exit(2); }`;
  const second = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", secondSource], { env: { ...process.env, LOG_DIR: dir }, stdio: ["pipe", "pipe", "pipe"] });
  const secondResult = await new Promise<string>((resolve) => { let output = ""; second.stdout?.setEncoding("utf8"); second.stdout?.on("data", (chunk: string) => { output += chunk; }); second.on("exit", () => resolve(output)); }); assert.match(secondResult, /owner lease unavailable/u); first.kill("SIGKILL"); await new Promise((resolve) => first.once("exit", resolve));
  const recovered = await TaskEventLog.open({ directory: dir, taskId: "same" }); await recovered.close();
});

test("A07.2 preserve declarations and half-open boundary notes are independently checked", async () => {
  const sim = new Eip001FaultSimulator("protection"); await sim.execute({ request_id: "p", op: "create_project" }); await sim.execute({ request_id: "t", op: "create_track", track_id: "target" }); await sim.execute({ request_id: "n", op: "midi_edit", track_id: "target", notes: [{ pitch: 60, start: 0.5, length: 1, velocity: 90 }, { pitch: 64, start: 2, length: 1, velocity: 90 }] }); const before = sim.snapshot;
  const plan = createRevisionPlan({ plan_id: "p", parent_plan_id: null, plan_version: 1, task_id: "t", engine_session_id: before.session_id, engine_revision: before.revision, capability_snapshot_hash: "h", target_scope: { track_id: "target", start_bar: 1, end_bar: 2 }, musical_context: { previous_bars: "fixture", next_bars: "fixture", adjacent_voices: [], harmonic_anchor: "fixture", motif_anchor: "fixture", register_anchor: "fixture" }, intent: "notes", requested_changes: {} });
  const changedSound = await sim.execute({ request_id: "s", op: "sound_bind", track_id: "target", input: "sf2.fluidr3_gm" }); const afterSound = sim.snapshot; assert.equal(checkSevenScopeProtection(before, afterSound, plan).passed, false); void changedSound;
  const removedBoundary = { ...before, revision: before.revision + 1, tracks: before.tracks.map((track) => ({ ...track, notes: track.notes.filter((note) => note.pitch !== 60) })) }; assert.equal(checkSevenScopeProtection(before, removedBoundary, plan).passed, false);
});

test("A07.2 RuntimeEngine settle and uncertain external writes are durable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a072-runtime-")); const log = await TaskEventLog.open({ directory: dir, taskId: "runtime", sessionId: "s", branchId: "b" }); const runtime = await RuntimeEngine.create("runtime", "s", "b", log); runtime.emit("task_progress", "ACTIVE", { message: "before" });
  const uncertain = await submitExternalWrite({ operation_id: "write-1", expected_revision: 0, intent: { kind: "save" }, status: "intent" }, async () => { throw new Error("simulated crash"); }, async () => false, (entry) => runtime.emit("task_progress", "BLOCKED", { message: `journal ${entry.status}`, evidence_status: entry.status === "terminal" ? "terminal" : "intent" })); assert.equal(uncertain.recovery_required, true); await runtime.settle([{ id: "blocked", description: "never", verify: () => false }]); await log.close();
  const restored = await TaskEventLog.open({ directory: dir, taskId: "runtime", sessionId: "s", branchId: "b" }); assert.ok(restored.entries.length >= 3); await restored.close();
});

test("A07.4 default isolated Pi declares all music tools and records gate/compaction hooks", async () => {
  const root = await mkdtemp(join(process.cwd(), "build", "isolation", "a072-pi-")); const sim = new Eip001FaultSimulator("pi"); const runtime = new RuntimeEngine("pi-task", "pi", "b"); runtime.emit("task_progress", "ACTIVE", { message: "ready" }); runtime.registerProofObligations([{ id: "pending", description: "force one remediation", verify: () => false }]); const handle = await createRealPiSession(root, runtime, { capabilityPort: sim, fauxScenario: "probe" });
  const codingTools = ["bash", "read", "edit", "write", "grep", "find", "ls"];
  const active = ((handle.session.getActiveTools?.() ?? handle.session.getActiveToolNames?.() ?? handle.probe.activeTools) as Array<string | { name: string }>).map((tool) => typeof tool === "string" ? tool : tool.name);
  const declared = ((handle.session as any).agent?.state?.tools ?? []).map((tool: { name: string }) => tool.name);
  assert.deepEqual([...active].sort(), [...MUSIC_TOOL_NAMES].sort());
  assert.deepEqual([...declared].sort(), [...MUSIC_TOOL_NAMES].sort());
  assert.equal(active.filter((name) => codingTools.includes(name)).length, 0);
  assert.equal(declared.filter((name: string) => codingTools.includes(name)).length, 0);
  const probe = await handle.exercise("Use the music discover tool once and then stop."); assert.equal(probe.modelToolCalls.length, 1); assert.equal(probe.modelToolCalls[0], "music_discover"); assert.equal(probe.settleContinuationCount >= 1, true); assert.equal(probe.compactionHook || probe.contextHook, true); await handle.close();
});
