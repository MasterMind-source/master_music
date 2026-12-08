import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OfflineMockCapability, ScriptedMockProvider } from "../packages/integration-port/src/mock.ts";
import { runCliBatch, runRpcHeadless, assertValidTaskEventEnvelope, assertSafeRelativePath, redactJsonLine, projectTaskViewModel, renderTask, VerticalSlice, assertToolAllowed, assertIsolatedEnvironment } from "../packages/runtime-core/src/index.ts";

test("environment assertion rejects host Pi paths and accepts isolated paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "a01-env-"));
  const isolated = { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), PI_CODING_AGENT_DIR: join(root, "agent"), PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PATH: "/usr/bin:/bin" };
  assert.doesNotThrow(() => assertIsolatedEnvironment(root, isolated));
  assert.throws(() => assertIsolatedEnvironment(root, { ...isolated, HOME: "/home/master/.pi" }));
  assert.throws(() => assertIsolatedEnvironment(root, { ...isolated, PI_CODING_AGENT_DIR: "/home/master/data/apps/ai/agent/pi" }));
});

test("strict envelope rejects unknown fields and approval is immutable", () => {
  assert.throws(() => assertValidTaskEventEnvelope({ schema_version: 1, event_id: "e", task_id: "t", session_id: "s", branch_id: "b", sequence: 1, event_type: "task_progress", task_status: "ACTIVE", plan_version: 1, operation_id: "", expected_revision: 0, payload: {}, created_at: "now", unknown: true }));
});

test("coding fallback and unsafe paths are hard denied", async () => {
  const root = await mkdtemp(join(tmpdir(), "a01-sandbox-"));
  await mkdir(join(root, "safe"));
  await writeFile(join(root, "safe", "file.txt"), "x");
  await symlink(join(root, "safe", "file.txt"), join(root, "safe", "link.txt"));
  assert.throws(() => assertToolAllowed("bash"));
  assert.throws(() => assertToolAllowed("read"));
  await assert.rejects(() => assertSafeRelativePath(root, "../escape.txt"));
  await assert.rejects(() => assertSafeRelativePath(root, "/etc/passwd"));
  await assert.rejects(() => assertSafeRelativePath(root, "safe/link.txt"));
  await assert.doesNotReject(() => assertSafeRelativePath(root, "safe/file.txt"));
});

test("secret and host path redaction is deterministic", () => {
  const line = redactJsonLine({ token: "token=sk-live-value", path: "/home/master/.pi/session.json", nested: "/usr/bin/pi" });
  assert.match(line, /\[REDACTED\]/);
  assert.doesNotMatch(line, /sk-live-value|\/home\/master|\/usr\/bin/);
});

test("vertical slice reaches waiting approval then settled", async () => {
  const root = await mkdtemp(join(tmpdir(), "a01-slice-"));
  const capability = new OfflineMockCapability();
  const slice = new VerticalSlice({ sandbox: root, capability, provider: new ScriptedMockProvider() });
  const waiting = await slice.run();
  assert.equal(waiting.at(-1)?.event_type, "task_waiting_user");
  const approval = slice.pendingApproval;
  assert.ok(approval);
  assert.throws(() => { (approval as { approval_id: string }).approval_id = "mutate"; });
  const settled = await slice.approve(approval.approval_id);
  assert.equal(settled.at(-1)?.event_type, "task_settled");
  assert.equal(settled.at(-1)?.delivery_verdict, "VERIFIED");
  assert.equal(capability.calls.length, 1);
});

test("RPC and CLI batch expose the same waiting approval semantics", async () => {
  const root = await mkdtemp(join(tmpdir(), "a01-adapters-"));
  const rpc = await runRpcHeadless(new VerticalSlice({ sandbox: root, capability: new OfflineMockCapability(), provider: new ScriptedMockProvider() }));
  const batch = await runCliBatch(new VerticalSlice({ sandbox: root, capability: new OfflineMockCapability(), provider: new ScriptedMockProvider() }));
  assert.equal(batch.exitCode, 75);
  assert.equal(rpc.waitingApprovalId, batch.waitingApprovalId);
  assert.deepEqual(rpc.events.map((event) => [event.event_type, event.task_status]), batch.events.map((event) => [event.event_type, event.task_status]));
});

test("offline TUI snapshots cover running, waiting approval, abort, steer and settled", async () => {
  const root = await mkdtemp(join(tmpdir(), "a01-tui-"));
  const slice = new VerticalSlice({ sandbox: root, capability: new OfflineMockCapability(), provider: new ScriptedMockProvider() });
  const running = slice.steer("clarify");
  assert.equal(running.at(-1)?.event_type, "steer_queued");
  const waiting = await slice.run();
  const waitingView = projectTaskViewModel(waiting);
  assert.equal(waitingView.status, "WAITING_USER");
  assert.match(renderTask(waitingView), /APPROVAL/);
  const aborted = new VerticalSlice({ sandbox: root, capability: new OfflineMockCapability(), provider: new ScriptedMockProvider() }).abort("stop");
  assert.equal(projectTaskViewModel(aborted).status, "BLOCKED");
  const settledSlice = new VerticalSlice({ sandbox: root, capability: new OfflineMockCapability(), provider: new ScriptedMockProvider() });
  const first = await settledSlice.run();
  const settled = await settledSlice.approve(String((first.at(-1)?.payload.approval_request as { approval_id: string }).approval_id));
  assert.equal(projectTaskViewModel(settled).status, "DELIVERED");
  assert.match(renderTask(projectTaskViewModel(settled)), /ARTIFACT artifact-a01/);
});
