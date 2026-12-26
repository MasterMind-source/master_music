import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, appendFile, writeFile, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { ExecutionBudgetTracker } from "../packages/runtime-core/src/budget.ts";
import { RunLedger, safeEvent, type LedgerEvent } from "../packages/runtime-core/src/run-ledger.ts";
import { appendRecord, digest, encodeRecord, LINE_LIMIT, SEGMENT_LIMIT } from "../packages/runtime-core/src/segments.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createMusicToolExecutor } from "../packages/pi-core/src/tool-executor.ts";
import { createTurnSkills, type SkillDetail } from "../packages/pi-core/src/skills.ts";
import { buildCacheStableContext } from "../packages/pi-core/src/context-optimizer.ts";

async function temp(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "b1-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function event(n: number, task = "task"): LedgerEvent {
  return { task_id: task, run_id: "run", turn_id: "turn", step_id: "step-" + n, call_id: "call-" + n,
    operation_id: "op-" + n, stage: "integration", status: "succeeded", duration_ms: n, input_tokens: n };
}
const segments = async (dir: string) => (await readdir(dir)).filter(n => n.endsWith(".ndjson"))
  .sort((a,b) => Number(a.split(".")[1]) - Number(b.split(".")[1])).map(n => join(dir, n));

test("progress, receipts and terminal events never spend business steps", async () => {
  const runtime = new RuntimeEngine("task", "session", "branch", { maxSteps: 1, maxRemediation: 1, allowedTools: [] });
  runtime.emit("task_progress", "ACTIVE", { evidence_status: "intent" });
  for (let i = 0; i < 512; i++) assert.equal(runtime.emit("task_progress", "ACTIVE", { message: "progress" }).task_status, "ACTIVE");
  runtime.emit("task_progress", "ACTIVE", { evidence_status: "terminal" });
  assert.equal((await runtime.settle([{ id: "ok", description: "", verify: () => true }])).verdict, "VERIFIED");
  assert.equal(runtime.state, "DELIVERED");
  assert.equal(runtime.emit("task_progress", "ACTIVE", { evidence_status: "intent" }).task_status, "BLOCKED");
});

test("an I/O failure does not poison subsequent contiguous task journal writes", async t => {
  const log = await TaskEventLog.open({ directory: await temp(t), taskId: "task" });
  try {
    const runtime = await RuntimeEngine.create("task", "session", "branch", log);
    const segment = log.path + ".00000001.ndjson";
    await mkdir(segment);
    runtime.emit("task_progress", "ACTIVE", { message: "one" });
    await runtime.flush();
    assert.ok(runtime.persistenceGap);
    await rm(segment, { recursive: true });
    runtime.emit("task_progress", "ACTIVE", { message: "two" });
    await runtime.flush();
    assert.deepEqual(log.entries.map(e => e.sequence), [1, 2]);
  } finally { await log.close(); }
});

test("nested batches, PTC callbacks, cache hits and cancellation consume a single hard limit", async () => {
  const b = new ExecutionBudgetTracker({ maxToolCallsPerRound: 5 });
  b.reserve("music_program");
  b.reserve("music_inspect");
  b.recordHit();
  b.reserve("music_batch", { steps: [{ op: "music_batch", steps: [{ op: "music_mix" }] }] });
  assert.equal(b.snapshot().toolCalls, 5);
  assert.equal(b.snapshot().readonlyCacheHits, 1);
  assert.throws(() => b.reserve("music_mix"), /tool_calls_exceeded/);
  assert.equal(b.signal.aborted, true);
  b.beginTurn();
  b.cancel();
  assert.throws(() => b.reserve("music_mix"), /turn_cancelled/);
  const limited = new ExecutionBudgetTracker({ maxInputTokensPerRound: 5 });
  limited.recordUsage(7, 2);
  assert.throws(() => limited.reserve("music_mix"), /input_tokens_exceeded/);
  const timed = new ExecutionBudgetTracker({ maxWallClockMs: 10 }).start();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(timed.signal.reason.message, "wall_clock_exceeded");
});

test("a persisted uncertain write survives full summary and generic gate reset", async t => {
  const file = join(await temp(t), "memory.json");
  const memory = new MusicInvariantsMemory();
  memory.bindSession("s", 2, true);
  const run = createMusicToolExecutor(memory, async () => { await memory.saveToFile(file); });
  await run("music_mix", { volume_db: 1 }, { operation: "mix", operation_id: "id" },
    async () => { throw Error("deadline exceeded"); });
  const restored = await MusicInvariantsMemory.loadFromFile(file);
  const execute = createMusicToolExecutor(restored);
  const result = { operation_id: "op", operationId: "op", summary: "ok", status: "succeeded" as const,
    result: { tracks: [], revision: 3, session_id: "s" } };
  await execute("music_inspect", { view: "summary" }, { operation: "inspect_view" }, async () => result);
  restored.setRecoveryRequired(false);
  assert.equal(restored.snapshot().disk_reopen_required, true);
  assert.equal((await execute("music_mix", {}, { operation: "mix" }, async () => assert.fail())).error_code, "recovery_required");
  restored.reconcileDiskSession("disk", 1);
  assert.equal(restored.snapshot().recovery_required, undefined);
});

test("builtin and reference skills remain whole or explicitly refused, including after folding", () => {
  for (const source of ["builtin", "project"] as const) {
    const id = source === "builtin" ? "genre" : "midi-reference-" + "a".repeat(20);
    const skill = (body: string): SkillDetail => ({ id, name: id, source, category: "craft", description: "fixture",
      mode: "pinned", projectPinned: true, body, bodySha256: digest(body), overriddenBuiltin: false, allow_implicit_invocation: true });
    const tooLong = createTurnSkills([skill("音乐".repeat(3000))], "");
    assert.match(tooLong.warnings[0]!, /skill_budget_exhausted/);
    assert.doesNotMatch(tooLong.context, /音乐/);
    assert.throws(() => tooLong.load({ action: "load", skill_id: id }, "id"), /skill_budget_exhausted/);
    const body = "音乐".repeat(900);
    const turn = createTurnSkills([skill(body)], "");
    assert.equal(turn.load({ action: "load", skill_id: id }, "loaded"), body);
    const result = { role: "toolResult", toolName: "music_skill", toolCallId: "loaded", content: [{ type: "text", text: body }] };
    const { messages } = buildCacheStableContext([{ role: "system", content: "prompt" }, result], "prompt", undefined,
      { keepRecentToolTurns: 0, protectedSkills: turn.loadDigests, skillContext: turn.context });
    turn.verify(messages);
    assert.throws(() => turn.verify(messages.filter(m => m.role !== "toolResult")), /skill_digest_mismatch/);
    assert.throws(() => turn.verify(messages.map(m => m.role === "user" ? { ...m, content: body.slice(1) } : m)), /skill_digest_mismatch/);
  }
});

test("single writer appends, orders, deduplicates, repairs a partial final line and quarantines bad checksums", async t => {
  const dir = await temp(t);
  const ledger = new RunLedger(dir, { segmentBytes: 2000 });
  try {
    ledger.record(event(1));
    await ledger.flush();
    const contender = new RunLedger(dir);
    await contender.flush();
    assert.equal(contender.snapshot().gap, "lease_unavailable");
    await contender.close();
    const first = (await segments(dir))[0]!;
    const initial = await readFile(first, "utf8");
    const inode = (await stat(first)).ino;
    ledger.record(event(1));
    for (let i = 2; i <= 6; i++) ledger.record(event(i));
    await ledger.flush();
    assert.equal((await stat(first)).ino, inode);
    assert.ok((await readFile(first, "utf8")).startsWith(initial));
    const paths = await segments(dir);
    assert.ok(paths.length >= 3);
    const last = paths.at(-1)!;
    const size = (await stat(last)).size;
    await appendFile(last, '{"record":{"task_id":"cut');
    assert.deepEqual((await ledger.read("task")).map(r => r.sequence), [1, 2, 3, 4, 5, 6]);
    assert.equal((await stat(last)).size, size);
    assert.equal(ledger.snapshot().gap, "partial_tail");
    const broken = paths[1]!;
    await writeFile(broken, (await readFile(broken, "utf8")).replace("succeeded", "uncertain"));
    assert.ok((await ledger.read("task")).length < 6);
    assert.equal(ledger.snapshot().gap, "corrupt_segment");
    assert.ok((await readdir(dir)).some(n => n.includes("quarantine")));
    await appendFile(first, '{"record":');
    await ledger.read("task");
    assert.equal((await readdir(dir)).filter(n => n.includes("quarantine")).length, 2);
  } finally { await ledger.close(); }
});

test("bounded ledger drops ENOSPC and overflow without poisoning the queue or leaking arbitrary fields", async t => {
  const dir = await temp(t);
  let failed = false;
  const ledger = new RunLedger(dir, { queueSize: 2, append: async (file, line) => {
    if (!failed) { failed = true; throw Object.assign(Error("full"), { code: "ENOSPC" }); }
    await appendRecord(file, line);
  } });
  try {
    await ledger.flush();
    assert.equal(ledger.record(event(1)), undefined);
    await ledger.flush();
    assert.equal(ledger.snapshot().gap, "ENOSPC");
    ledger.record({ ...event(2), args: "secret", checkpoint_ref: "/home/secret" } as LedgerEvent);
    ledger.record(event(3));
    ledger.record(event(4));
    await ledger.flush();
    assert.equal(ledger.snapshot().degraded, false);
    assert.equal(ledger.snapshot().dropped, 2);
    assert.equal(ledger.snapshot().gap, "queue_full");
    const rows = await ledger.read("task");
    assert.equal(rows.length, 2);
    assert.doesNotMatch(JSON.stringify(rows), /secret/);
    ledger.record({ ...event(5), turn_id: "" });
    assert.equal(ledger.snapshot().gap, "invalid_event");
  } finally { await ledger.close(); }
});

test("ledger allowlists optional Scheme B usage fields on write and cold read", async t => {
  const usage = {
    raw_input_tokens: 160, miss_input_tokens: 40, settled_miss_input_tokens: 12,
    predicted_raw_input_tokens: 165, predicted_miss_input_tokens: 45,
    raw_cap: 2_000_000, miss_cap: "unlimited",
    estimated: false, cache_breakdown_reliable: true, usage_terminal: false, wrap_up: true,
    metering_state: "measured",
  } as const;
  const valid = { ...event(1), ...usage, stage: "usage" };
  const invalid = {
    ...event(2), raw_input_tokens: -1, miss_input_tokens: "40", settled_miss_input_tokens: 0.5,
    predicted_raw_input_tokens: NaN, predicted_miss_input_tokens: -20,
    raw_cap: "custom", miss_cap: -10, estimated: "false", cache_breakdown_reliable: 0,
    usage_terminal: 1, wrap_up: "yes", metering_state: "provider details", payload: "secret",
  };
  assert.deepEqual(safeEvent(invalid as unknown as LedgerEvent), safeEvent(event(2)));

  const dir = await temp(t);
  const writer = new RunLedger(dir);
  writer.record(valid);
  writer.record(event(2));
  await writer.close();
  const reader = new RunLedger(dir);
  try {
    const [updated, historical] = await reader.read("task");
    for (const key of Object.keys(usage) as Array<keyof typeof usage>) {
      assert.equal(updated?.[key], usage[key], key);
      assert.equal(historical?.[key], undefined, key);
    }
    assert.equal(historical?.input_tokens, 2);
    assert.equal(reader.snapshot().degraded, false);
  } finally { await reader.close(); }
});

test("line, segment, task and global limits roll the oldest archives and expire after 30 days", async t => {
  assert.equal(LINE_LIMIT, 16384);
  assert.equal(SEGMENT_LIMIT, 2097152);
  assert.throws(() => encodeRecord("中".repeat(6000)), /record_too_large/);
  const dir = await temp(t);
  const ledger = new RunLedger(dir, { segmentBytes: 1024, taskBytes: 1750, globalBytes: 2600 });
  try {
    for (let i = 0; i < 8; i++) ledger.record(event(i));
    assert.equal((await ledger.read("task")).length, 2);
    for (let i = 0; i < 8; i++) ledger.record(event(i, "second"));
    await ledger.flush();
    let size = 0;
    for (const path of await segments(dir)) {
      const bytes = (await stat(path)).size;
      assert.ok(bytes <= 1024);
      size += bytes;
      const old = new Date(Date.now() - 31 * 86400000);
      await utimes(path, old, old);
    }
    assert.ok(size <= 2600);
    assert.deepEqual(await ledger.read("second"), []);
    assert.deepEqual(await segments(dir), []);
  } finally { await ledger.close(); }
});

test("cold open preserves global order, scopes summary IDs and rejects a checksummed non-allowlisted record", async t => {
  const dir = await temp(t);
  const first = new RunLedger(dir);
  first.record(event(1, "a"));
  first.record(event(2, "b"));
  first.record(event(3, "a"));
  await first.close();
  const second = new RunLedger(dir);
  try {
    second.record(event(3, "a"));
    second.record(event(4, "b"));
    assert.deepEqual((await second.read("a")).map(row => row.sequence), [1, 3]);
    const b = await second.read("b");
    assert.deepEqual(b.map(row => row.sequence), [2, 4]);
    assert.notEqual(second.snapshot("a").summaryId, second.snapshot("b").summaryId);
    const file = (await segments(dir)).find(file => file.includes(digest("b")))!;
    await appendFile(file, encodeRecord({ ...b[1], sequence: 5, args: "unexpected" }).trimEnd());
  } finally { await second.close(); }
  const reopened = new RunLedger(dir);
  try {
    assert.deepEqual(await reopened.read("b"), []);
    assert.equal(reopened.snapshot().gap, "corrupt_segment");
    assert.equal(reopened.snapshot().dropped, 1);
    assert.equal((await reopened.read("a")).length, 2);
    reopened.record(event(5, "b"));
    assert.equal((await reopened.read("b")).length, 1);
    assert.equal(reopened.snapshot().dropped, 1);
  } finally { await reopened.close(); }
});
