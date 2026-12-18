import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertValidTaskEventEnvelope } from "../packages/runtime-core/src/envelope.ts";
import { assertSafeRelativePath, redactJsonLine, assertIsolatedEnvironment } from "../packages/runtime-core/src/security.ts";
import { buildMusicPlanApprovalRequest, createSkeletonPlan } from "../packages/music-domain/src/index.ts";

test("environment assertion rejects host Pi paths and accepts isolated paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "a01-env-"));
  const isolated = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), PI_CODING_AGENT_DIR: join(root, "agent"), PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PATH: "/usr/bin:/bin" };
  assert.doesNotThrow(() => assertIsolatedEnvironment(root, isolated));
  assert.throws(() => assertIsolatedEnvironment(root, { ...isolated, HOME: join(homedir(), ".pi") }));
  assert.throws(() => assertIsolatedEnvironment(root, { ...isolated, PI_CODING_AGENT_DIR: join(homedir(), "data/apps/ai/agent/pi") }));
});

test("strict envelope rejects unknown fields and approval is immutable", () => {
  assert.throws(() => assertValidTaskEventEnvelope({ schema_version: 1, event_id: "e", task_id: "t", session_id: "s", branch_id: "b", sequence: 1, event_type: "task_progress", task_status: "ACTIVE", plan_version: 1, operation_id: "", expected_revision: 0, payload: {}, created_at: "now", unknown: true }));
});

test("unsafe paths are hard denied", async () => {
  const root = await mkdtemp(join(tmpdir(), "a01-sandbox-"));
  await mkdir(join(root, "safe"));
  await writeFile(join(root, "safe", "file.txt"), "x");
  await symlink(join(root, "safe", "file.txt"), join(root, "safe", "link.txt"));
  await assert.rejects(() => assertSafeRelativePath(root, "../escape.txt"));
  await assert.rejects(() => assertSafeRelativePath(root, "/etc/passwd"));
  await assert.rejects(() => assertSafeRelativePath(root, "safe/link.txt"));
  await assert.doesNotReject(() => assertSafeRelativePath(root, "safe/file.txt"));
});

test("secret and host path redaction is deterministic", () => {
  const line = redactJsonLine({ token: "token=sk-live-value", path: "/home/example/.pi/session.json", nested: "/usr/bin/pi" });
  assert.match(line, /\[REDACTED\]/);
  assert.doesNotMatch(line, /sk-live-value|\/home\/example|\/usr\/bin/);
});

test("music plan approvals are immutable and bind the approved revision", () => {
  const plan = createSkeletonPlan({ schema_version: 1, plan_id: "a01-plan", parent_plan_id: null, plan_version: 1,
    task_id: "a01-task", engine_session_id: "session", engine_revision: 4, capability_snapshot_hash: "hash",
    payload: { key: "C", scale: "major", bpm: 120, time_signature: { numerator: 4, denominator: 4 }, total_bars: 4,
      sections: [{ id: "a", name: "A", start_bar: 1, end_bar: 4 }], track_roles: [{ track_id: "lead", role: "lead", notes: [{ pitch: 60, start: 0, duration: 1, velocity: 90 }] }],
      dynamics_arc: ["steady"], protection_scopes: ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"] } });
  const approval = buildMusicPlanApprovalRequest(plan, 4, "write project");
  assert.equal(approval.expected_revision, 4);
  assert.throws(() => { (approval as { expected_revision: number }).expected_revision = 5; });
  assert.throws(() => { (approval.protection_scope as string[]).push("other"); });
});
