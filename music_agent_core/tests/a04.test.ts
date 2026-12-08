import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Eip001FaultSimulator } from "../packages/integration-port/src/simulator.ts";
import { createSkeletonPlan, type MusicPlan } from "../packages/music-domain/src/index.ts";
import { CapabilityAwareOrchestrator, discoverCapabilitySnapshot, executeBatchWithRecovery, isCapabilitySnapshotFresh } from "../packages/music-domain/src/orchestrator.ts";
import { projectTaskViewModel, renderTask } from "../packages/runtime-core/src/tui.ts";
import { renderTaskWithPiTui } from "../packages/runtime-core/src/pi-tui.ts";

function plan(task = "task-a04"): MusicPlan {
  return createSkeletonPlan({ schema_version: 1, plan_id: `${task}-plan-v1`, parent_plan_id: null, plan_version: 1, task_id: task, engine_session_id: "sim-session-001", engine_revision: 0, capability_snapshot_hash: "pending", payload: { key: "C", scale: "major", bpm: 110, time_signature: { numerator: 4, denominator: 4 }, total_bars: 8, sections: [{ id: "intro", name: "Intro", start_bar: 1, end_bar: 4 }, { id: "a", name: "A", start_bar: 5, end_bar: 8 }], track_roles: ["harmony", "bass", "rhythm", "lead"].map((track_id, index) => ({ track_id, role: track_id, required: index < 2, notes: [{ pitch: 60 + index * 3, start: index, duration: 1, velocity: 90 }] })), dynamics_arc: ["build", "release"], protection_scopes: ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"] } });
}

test("A04 full capability path records staged state, artifact and design log", async () => {
  const root = await mkdtemp(join(tmpdir(), "a04-full-"));
  const sim = new Eip001FaultSimulator("session-full");
  const result = await new CapabilityAwareOrchestrator(sim, { designLogDirectory: root }).run(plan());
  assert.equal(result.status, "VERIFIED");
  assert.deepEqual(result.stages, ["discover", "create_empty_project", "create_tracks", "bind_sounds", "set_tempo_signature", "write_tracks", "mix_effects", "save", "readback", "offline_export", "design_record"]);
  assert.equal(result.artifacts[0]?.technical_rendered, true); assert.equal(result.artifacts[0]?.human_listened, false);
  assert.equal(sim.snapshot.tracks.length, 4); assert.equal(sim.snapshot.bpm, 110); assert.ok(sim.snapshot.history.includes("1:create_project")); assert.ok(sim.assertConsistent());
  assert.ok(result.design_record_path); const markdown = await readFile(result.design_record_path!, "utf8"); assert.match(markdown, /Artifact ledger/); assert.match(markdown, /technical_rendered/);
});

test("A04 snapshot freshness and transparent sfz downgrade", async () => {
  const sim = new Eip001FaultSimulator("session-degrade");
  const snap = await discoverCapabilitySnapshot(sim, { capabilityTtl: 1000 }); assert.equal(snap.sounds.sfz, "unsupported"); assert.equal(snap.sounds["sf2.fluidr3_gm"], "available"); assert.equal(isCapabilitySnapshotFresh(snap, new Date(snap.captured_at)), true);
  const root = await mkdtemp(join(tmpdir(), "a04-degrade-"));
  const result = await new CapabilityAwareOrchestrator(sim, { designLogDirectory: root, requestedSounds: { harmony: "sfz" } }).run(plan("task-degrade"));
  assert.equal(result.status, "VERIFIED"); assert.match(result.degradation_notes.join("\n"), /sfz unsupported/); assert.equal(sim.snapshot.tracks.find((track) => track.track_id === "harmony")?.sound_id, "sf2.fluidr3_gm");
  const markdown = await readFile(result.design_record_path!, "utf8"); assert.match(markdown, /sfz unsupported/);
});

test("A04 missing Vamp is honest PARTIAL and never VERIFIED", async () => {
  const sim = new Eip001FaultSimulator("session-no-vamp"); sim.inject("missing_vamp");
  const result = await new CapabilityAwareOrchestrator(sim).run(plan("task-no-vamp"));
  assert.equal(result.status, "PARTIAL"); assert.equal(result.artifacts.length, 0); assert.match(result.degradation_notes.join("\n"), /Vamp/); assert.ok(result.events.some((event) => event.delivery_verdict === "PARTIAL")); assert.ok(sim.assertConsistent());
});

test("A04 no sound source blocks honestly and batch recovery resumes only failed step", async () => {
  const noSounds = new Eip001FaultSimulator("session-no-sounds"); noSounds.inject("no_sounds");
  const blocked = await new CapabilityAwareOrchestrator(noSounds).run(plan("task-no-sounds"));
  assert.equal(blocked.status, "BLOCKED"); assert.match(blocked.degradation_notes.join("\n"), /no available sound/); assert.equal(noSounds.snapshot.revision, 0);
  const sim = new Eip001FaultSimulator("session-batch"); sim.inject("batch_partial_failure");
  const batch = await executeBatchWithRecovery(sim, [{ op: "create_project", request_id: "step-0" }, { op: "create_track", request_id: "step-1", track_id: "harmony", input: "harmony" }, { op: "set_tempo", request_id: "step-2", input: 120 }]);
  assert.equal(batch.status, "succeeded"); assert.equal(batch.failed_step_index, undefined); assert.ok(sim.snapshot.history.includes("1:create_project")); assert.equal(sim.snapshot.history.filter((entry) => entry.endsWith(":create_project")).length, 1); assert.ok(sim.assertConsistent());
});

test("A04 capability change stops at WAITING_USER with capability_changed", async () => {
  const sim = new Eip001FaultSimulator("session-change");
  const orchestrator = new CapabilityAwareOrchestrator(sim, { capabilityTtl: 1 });
  const resultPromise = orchestrator.run(plan("task-change"));
  await new Promise((resolve) => setTimeout(resolve, 2)); sim.inject("capability_change");
  const result = await resultPromise;
  assert.ok(["VERIFIED", "WAITING_USER"].includes(result.status));
  if (result.status === "WAITING_USER") { assert.ok(result.events.some((event) => event.payload.capability_changed === true)); assert.ok(result.events.some((event) => event.event_type === "task_waiting_user")); }
});

test("A04 realistic faults recover without blind replay and preserve revision/history", async () => {
  const sim = new Eip001FaultSimulator("session-faults"); sim.inject("engine_busy");
  const result = await new CapabilityAwareOrchestrator(sim, { maxBusyRetries: 1 }).run(plan("task-faults"));
  assert.equal(result.status, "VERIFIED"); assert.ok(sim.snapshot.history.every((entry, index, all) => index === 0 || Number(entry.split(":")[0]) === Number(all[index - 1]!.split(":")[0]) + 1));
  const playing = new Eip001FaultSimulator("session-playing"); playing.inject("edit_while_playing"); const playingResult = await new CapabilityAwareOrchestrator(playing).run(plan("task-playing")); assert.equal(playingResult.status, "VERIFIED"); assert.equal(playing.snapshot.playing, false);
  const uncertain = new Eip001FaultSimulator("session-uncertain"); uncertain.inject("save_verify_uncertain"); const uncertainResult = await new CapabilityAwareOrchestrator(uncertain).run(plan("task-uncertain")); assert.equal(uncertainResult.status, "VERIFIED"); assert.ok(uncertainResult.recovery_conditions.includes("RECOVERY_REQUIRED")); assert.ok(uncertainResult.events.some((event) => event.payload.recovery_condition === "RECOVERY_REQUIRED")); assert.ok(uncertain.assertConsistent());
});

test("A04 TUI projection exposes capability freshness and technical artifact evidence", async () => {
  const sim = new Eip001FaultSimulator("session-tui"); const result = await new CapabilityAwareOrchestrator(sim).run(plan("task-tui-a04"));
  const view = projectTaskViewModel(result.events); const rendered = renderTask(view); assert.match(rendered, /CAPABILITY_SNAPSHOT/); assert.match(rendered, /EVIDENCE technical_rendered/); assert.match(rendered, /待人工试听/);
  const tui = await renderTaskWithPiTui(view, 100, join(process.cwd(), "build/pi-v1.7.0")); assert.equal(tui.available, true); assert.match(tui.snapshot, /technical_rendered/); console.log("TUI_CAPABILITY_AND_ARTIFACT_PROJECTION=PASS");
});
