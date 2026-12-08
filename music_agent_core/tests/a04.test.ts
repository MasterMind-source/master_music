import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { checkLockedScopeViolation } from "../packages/pi-core/src/lock-guard.ts";
import { MusicDesignLogWriter } from "../packages/music-domain/src/index.ts";
import { PROTECTION_SCOPES } from "../packages/music-domain/src/index.ts";

test("V2 protection locks preserve seven scopes and half-open boundaries", () => {
  const memory = new MusicInvariantsMemory();
  memory.lockScope({ target: "strings", start_bar: 8, end_bar: 16, reason: "preserve approved section" });
  assert.equal(memory.findOverlappingLocks("strings", 8, 16).length, 1);
  assert.equal(memory.findOverlappingLocks("strings", 16, 20).length, 0);
  assert.equal(checkLockedScopeViolation(memory, "music_revise", { track_id: "strings", start_bar: 8, end_bar: 9 })?.blocked, true);
  assert.equal(checkLockedScopeViolation(memory, "music_midi_edit", { track_id: "strings", notes: [{ pitch: 60, start: 60, length: 4, velocity: 90 }] })?.blocked, true);
  assert.equal(checkLockedScopeViolation(memory, "music_midi_edit", { track_id: "strings", notes: [{ pitch: 60, start: 64, length: 4, velocity: 90 }] }), undefined);
  assert.deepEqual(PROTECTION_SCOPES, ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"]);
});

test("V2 feedback remains artifact and revision anchored; design records are append-only", async () => {
  const memory = new MusicInvariantsMemory();
  memory.addFeedback("artifact-v1", "v1: simplify strings");
  memory.addFeedback("artifact-v2", "v2: keep piano unchanged");
  assert.deepEqual(memory.snapshot().recent_feedback.map(({ artifact_id, summary }) => [artifact_id, summary]),
    [["artifact-v1", "v1: simplify strings"], ["artifact-v2", "v2: keep piano unchanged"]]);

  const directory = await mkdtemp(join(tmpdir(), "a04-design-log-"));
  const writer = new MusicDesignLogWriter(directory);
  const record = { task_id: "a04-task", plan_version: 1, intent: "local revision", assumptions: [], rationale: [], diff: "notes only",
    validation: { fact: { passed: true, findings: [] }, heuristic: { findings: [] }, human_required: { status: "unverified" as const, human_listened: false as const, findings: [] }, proof_obligations: [] } };
  await writer.write(record);
  await assert.rejects(() => writer.write(record), /EEXIST/u);
  assert.deepEqual(await readdir(join(directory, "a04-task")), ["v1.md"]);
  assert.match(await readFile(join(directory, "a04-task", "v1.md"), "utf8"), /notes only/u);
});
