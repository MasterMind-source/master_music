import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { MusicInvariantsMemory } from "../../packages/music-domain/src/music-memory.ts";
import { PROTECTION_SCOPES } from "../../packages/music-domain/src/index.ts";
import { createMusicToolExecutor, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../../packages/pi-core/src/v2-tools-contract.ts";
import { TaskEventLog } from "../../packages/runtime-core/src/event-log.ts";
import { makeEvent } from "../../packages/runtime-core/src/envelope.ts";
import { redactJsonLine } from "../../packages/runtime-core/src/security.ts";

assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
assert.deepEqual(Object.keys(v2ToolSchemas), [...V2_MUSIC_TOOL_NAMES]);
const memory = new MusicInvariantsMemory();
memory.lockScope({ target: "all", start_bar: 1, end_bar: 5, reason: "approved boundary" });
memory.setRecoveryRequired(true);
assert.equal(memory.snapshot().locked_scopes.length, 1);
assert.equal(memory.snapshot().recovery_required, true);
memory.setRecoveryRequired(false);
assert.equal(memory.snapshot().recovery_required, undefined);
const legacy = { schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
  song_stage: "anchor_drafted", checkpoints: [], sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
  motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [] };
const p1 = { ...legacy, anchor_section_id: "anchor", active_form_id: "form", session_id: "session-a", revision: 7,
  song_stage: "idle", sections: [{ id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4, accompaniment_done: true, lead_done: true }, { id: "later", name: "Later", start_bar: 4, end_bar: 8 }],
  calibration_evidence: { session_id: "session-a", revision: 7, policy_id: "default_balanced", binding_fingerprint: "test-bindings" },
  anchor_gate: { session_id: "session-a", section_id: "anchor", start_bar: 0, end_bar: 4, policy_id: "default_balanced", passed: true, blocking_flags: [] } };
const p25 = { ...legacy, anchor_section_id: "anchor", session_id: "session-a", revision: 7,
  sections: [{ id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4, status: "verified", accompaniment_done: true, lead_done: true }, { id: "later", name: "Later", start_bar: 4, end_bar: 8, status: "pending" }],
  active_arranger: { arranger_id: "light_orchestral", mode: "delegate_stage", delegated_stages: ["glue"], glue_roles: ["winds"] } };
for (const [raw, hash] of [[legacy, "3505439e6a9f5b85"], [p25, "ff5876b7fb803e6f"], [p1, "990e256c1b1dc005"]] as const) {
  assert.equal(MusicInvariantsMemory.fromSnapshot(raw).snapshot().hash, hash);
}
const legacySpec = { policy_id: "default_balanced", taste_profile_id: "sparse", groove_provider_id: "default_groove",
  groove_grid: { beats_per_bar: 4, steps_per_bar: 16, primary_accents: [0, 8], secondary_accents: [4, 12], phrase_breath_bars: 4 },
  section_budgets: [{ section_id: "anchor", max_active_layers: 2, foreground: ["lead"], effective_active_roles: ["lead", "bass"] },
    { section_id: "later", max_active_layers: 1, foreground: [], effective_active_roles: ["harmony"] }] };
assert.equal(MusicInvariantsMemory.fromSnapshot({ arrangement_spec: legacySpec }).snapshot().hash, "a020d70c9271d9d4");
const execute = createMusicToolExecutor(memory);
const query = await execute("music_inspect", { view: "discover" }, { operation: "inspect_view", operation_id: "samples-discover", input: { view: "discover" } }, async () => ({ operation_id: "samples-discover", operationId: "samples-discover", status: "succeeded", summary: "offline", result: {} }));
assert.equal(query.status, "succeeded");
memory.setRecoveryRequired(true);
const gatedWrite = await execute("music_project", { action: "create" }, { operation: "project", operation_id: "samples-write", input: { action: "create" } }, async () => {
  throw new Error("recovery gate must prevent writes");
});
assert.equal(gatedWrite.error_code, "recovery_required");
const line = redactJsonLine({ token: "sk-" + "A".repeat(32), path: "/home/example/.pi/session.json" });
assert.doesNotMatch(line, /sk-|\/home\/example/u);
await mkdir(join(process.cwd(), "build"), { recursive: true });
const eventDirectory = await mkdtemp(join(process.cwd(), "build", "contract-samples-events-"));
const log = await TaskEventLog.open({ directory: eventDirectory, taskId: "samples", sessionId: "samples-session", branchId: "main" });
await log.append(makeEvent({ event_id: "samples:1", task_id: "samples", session_id: "samples-session", branch_id: "main", sequence: 1,
  event_type: "task_progress", task_status: "ACTIVE", plan_version: 1, operation_id: "samples:1", expected_revision: 0,
  payload: { message: "sample verifier recovery record" } }));
await log.close();
const recovered = await TaskEventLog.open({ directory: eventDirectory, taskId: "samples", sessionId: "samples-session", branchId: "main" });
assert.equal(recovered.entries.length, 1);
await recovered.close();
for (const file of ["01_success.jsonl", "02_unavailable.jsonl", "03_invalid_input.jsonl", "04_playback_conflict.jsonl", "05_partial_failure.jsonl", "06_uncertain_recovery_required.jsonl", "07_protected_local_revision.jsonl"]) {
  await readFile(join(process.cwd(), "examples/contract_samples/fixtures", file), "utf8");
}
assert.deepEqual(PROTECTION_SCOPES, ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"]);
console.log("CONTRACT_SAMPLES_V2=PASS");
