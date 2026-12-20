import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MusicInvariantsMemory } from "../../packages/music-domain/src/music-memory.ts";
import { PROTECTION_SCOPES } from "../../packages/music-domain/src/index.ts";
import { createMusicToolExecutor, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../../packages/pi-core/src/v2-tools-contract.ts";
import { TaskEventLog } from "../../packages/runtime-core/src/event-log.ts";
import { assertValidTaskEventEnvelope, makeEvent } from "../../packages/runtime-core/src/envelope.ts";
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
const event = makeEvent({ event_id: "samples:1", task_id: "samples", session_id: "samples-session", branch_id: "main", sequence: 1,
  event_type: "task_progress", task_status: "ACTIVE", plan_version: 1, operation_id: "samples:1", expected_revision: 0,
  payload: { message: "sample verifier recovery record" } });
const eventDirectory = await mkdtemp(join(tmpdir(), "contract-samples-events-"));
const logOptions = { directory: eventDirectory, taskId: "samples", sessionId: "samples-session", branchId: "main" };
try {
  const log = await TaskEventLog.open(logOptions);
  try { await log.append(event); }
  finally { await log.close(); }
  const recovered = await TaskEventLog.open(logOptions);
  try { assert.deepEqual(recovered.entries, [event]); }
  finally { await recovered.close(); }
} finally {
  await rm(eventDirectory, { recursive: true, force: true });
}

function record(value: unknown, label: string): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  return value as Record<string, unknown>;
}

async function verifyFixture(
  file: string,
  requestOperations: readonly string[],
  responseOutcomes: readonly (readonly [operation: string, status: string, errorClass: string | null])[],
  eventTypes: readonly string[] = [],
) {
  const content = await readFile(join(import.meta.dirname, "fixtures", file), "utf8");
  const requests: Record<string, unknown>[] = [];
  const responses: Record<string, unknown>[] = [];
  const events: Record<string, unknown>[] = [];
  for (const [index, line] of content.trimEnd().split(/\r?\n/u).entries()) {
    const label = `${file}:${index + 1}`;
    const row = record(JSON.parse(line), label);
    if (Object.hasOwn(row, "event_type")) {
      assert.equal(typeof row.operation_id, "string", label);
      // The archived artifact and settlement events carry an empty operation ID.
      assertValidTaskEventEnvelope({ ...row, operation_id: row.operation_id || requests[0]?.operation_id });
      events.push(row);
      continue;
    }
    assert.equal(row.protocol_version, "aip-001/stdio-jsonl/0.1", label);
    for (const id of [row.request_id, row.operation_id]) assert.ok(typeof id === "string" && id.length > 0, label);
    if (Object.hasOwn(row, "status")) {
      assert.ok(typeof row.retry_hint === "string" && row.retry_hint.length > 0, label);
      if (row.status === "succeeded") record(row.result, label);
      else assert.equal(row.result, null, label);
      responses.push(row);
    } else {
      record(row.payload, label);
      assert.ok(row.expected_revision === null ||
        (typeof row.expected_revision === "number" && Number.isSafeInteger(row.expected_revision) && row.expected_revision >= 0), label);
      assert.equal(typeof record(row.cancel, label).requested, "boolean", label);
      const timeout = record(row.deadline, label).timeout_ms;
      assert.ok(typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout > 0, label);
      requests.push(row);
    }
  }
  assert.deepEqual(requests.map(row => row.operation), requestOperations, file);
  assert.deepEqual(responses.map(row => [row.operation, row.status, row.error_class]), responseOutcomes, file);
  assert.deepEqual(events.map(row => row.event_type), eventTypes, file);
  assert.deepEqual(events.map(row => row.sequence), events.map((_, index) => index + 1), file);
  for (const request of requests) {
    const response = responses.find(row => row.request_id === request.request_id);
    assert.ok(response, `${file} must include a response for ${request.request_id}`);
    assert.equal(response.operation_id, request.operation_id, file);
  }
  return { requests, responses, events };
}

const success = await verifyFixture("01_success.jsonl", ["capability.discover", "arrangement.write"], [
  ["discover", "succeeded", null], ["create_track", "succeeded", null], ["midi_edit", "succeeded", null], ["export_wav", "succeeded", null],
]);
record(record(success.responses[0].result, "discovery result").capabilities, "discovered capabilities");
assert.equal(record(success.responses[2].result, "edit result").note_count, 1);
const exported = record(success.responses[3].result, "export result");
assert.match(String(exported.artifact), /^artifacts\/[^/]+\.wav$/u);
assert.match(String(exported.sha256), /^[a-f\d]{64}$/u);

await verifyFixture("02_unavailable.jsonl", ["transport.play"], [["play", "failed", "unavailable"]]);
await verifyFixture("03_invalid_input.jsonl", ["arrangement.write"], [["midi_edit", "failed", "invalid_input"]]);
await verifyFixture("04_playback_conflict.jsonl", ["mix.set"], [["mix_set", "rejected", "precondition"]]);

const partial = await verifyFixture("05_partial_failure.jsonl", ["batch"], [["batch", "succeeded", "partial_failure"]]);
const batch = record(partial.responses[0].result, "batch result");
assert.equal(batch.partial_failure, true);
assert.equal(batch.stop_on_error, true);
assert.equal(batch.failed_step_index, 1);
assert.ok(Array.isArray(batch.steps));
assert.deepEqual(batch.steps.map(step => [step?.index, step?.response?.status]), [[0, "succeeded"], [1, "failed"]]);
assert.equal(batch.steps[1].response.error_code, "partial_failure");

const uncertain = await verifyFixture("06_uncertain_recovery_required.jsonl", ["session.save"],
  [["save", "uncertain", "uncertain"]], ["task_blocked"]);
assert.equal(uncertain.responses[0].recovery_condition, "RECOVERY_REQUIRED");
assert.equal(uncertain.events[0].task_status, "BLOCKED");
assert.equal(uncertain.events[0].operation_id, uncertain.responses[0].operation_id);
assert.equal(record(uncertain.events[0].payload, "blocked event").recovery_condition, "RECOVERY_REQUIRED");

const protectedRevision = await verifyFixture("07_protected_local_revision.jsonl", ["revision.replace_range"],
  [["revision.replace_range", "succeeded", null]], ["task_progress", "artifact_ready", "task_settled"]);
const requested = record(protectedRevision.requests[0].payload, "protected revision request");
const revised = record(protectedRevision.responses[0].result, "protected revision result");
assert.deepEqual(requested.protection_scope, PROTECTION_SCOPES);
assert.deepEqual(revised.target_range, requested.target_scope);
const protection = record(revised.protection, "protection diff");
assert.equal(protection.passed, true);
const scopes = record(protection.scopes, "protection scopes");
assert.deepEqual(Object.keys(scopes).sort(), [...PROTECTION_SCOPES].sort());
for (const scope of PROTECTION_SCOPES) {
  const checked = record(scopes[scope], scope);
  assert.equal(checked.scope, scope);
  assert.equal(checked.passed, true);
  assert.equal(checked.status, scope === "expression" ? "unsupported" : "passed");
  assert.deepEqual(checked.changes, []);
}
const artifact = record(revised.artifact, "revision artifact");
const ready = record(protectedRevision.events[1].payload, "artifact ready event");
assert.match(String(artifact.relative_path), /^artifacts\/[^/]+\.wav$/u);
assert.match(String(artifact.sha256), /^[a-f\d]{64}$/u);
assert.equal(ready.relative_path, artifact.relative_path);
assert.equal(ready.sha256, artifact.sha256);
assert.equal(protectedRevision.events[2].delivery_verdict, "VERIFIED");

assert.deepEqual(PROTECTION_SCOPES, ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"]);
console.log("CONTRACT_SAMPLES_V2=PASS");
