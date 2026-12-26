import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { ExecutionBudgetTracker } from "../packages/runtime-core/src/budget.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { buildContextWithSystemHook, buildSessionBeforeCompactHook, createAutoFallbackController, getFallbackTarget } from "../packages/pi-core/src/pi-session-bridge.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { emergencyFoldToolMessages, foldHistoricalToolMessages, planHistoryProjection, projectCompletedToolTurns } from "../packages/pi-core/src/context-optimizer.ts";
import { formatTraceOutput } from "../packages/pi-core/src/slash-commands.ts";
import { createMusicToolExecutor } from "../packages/pi-core/src/tool-executor.ts";
import { configureIsolatedPiEnvironment } from "../scripts/isolated-pi-env.ts";

test("hybrid compaction keeps recent user intent, redacts sensitive material, and retains memory anchors", () => {
  const memory = new MusicInvariantsMemory();
  const runtime = {
    eventLog: [{}],
    projectWorkingMemory: () => ({ hash: "working-memory-hash", task: "compose" }),
  } as any;
  const result = buildSessionBeforeCompactHook(memory, runtime)({
    preparation: {
      firstKeptEntryId: "entry-1",
      tokensBefore: 9000,
      messagesToSummarize: [
        { role: "user", content: "Make the bass warmer" },
        { role: "user", customType: "music-working-memory", content: "<working_memory>synthetic</working_memory>" },
        { role: "user", content: "Keep the chorus wide and bright" },
        { role: "toolResult", isError: true, content: [{ type: "text", text: "error_code=render_failed at /home/example/private/session" }] },
      ],
      turnPrefixMessages: [
        { role: "user", content: "Use api_key=sk-abcdefghijklmnop and preserve the vocal" },
        { role: "user", content: "Final request " + "x".repeat(180) },
        { role: "user", content: "<music_invariants><session_state>synthetic</session_state></music_invariants>" },
      ],
    },
  });

  const { compaction } = result;
  assert.match(compaction.summary, /^Agent Core working memory invariants \(read-only\):/u);
  assert.match(compaction.summary, /Music invariants:/u);
  assert.match(compaction.summary, /Recent user intent:/u);
  assert.match(compaction.summary, /Recent error context:/u);
  assert.match(compaction.summary, /\[REDACTED\]/u);
  assert.match(compaction.summary, /\[HOST_PATH\]/u);
  assert.doesNotMatch(compaction.summary, /music-working-memory|synthetic/u);
  const recent = compaction.summary.split("Recent user intent: ")[1]!.split(" | Recent error context:")[0]!;
  const excerpts = recent.split(" || ");
  assert.equal(excerpts.length, 3);
  assert.ok(excerpts.every((excerpt: string) => excerpt.length <= 120));
  assert.equal(compaction.details.working_memory_hash, "working-memory-hash");
  assert.equal(compaction.details.music_invariants_hash, memory.snapshot().hash);
  assert.equal(compaction.details.music_invariants.hash, memory.snapshot().hash);
  assert.equal(compaction.firstKeptEntryId, "entry-1");
});

test("trace output reports budget cache, folding, saved chars, and estimated context occupancy", async () => {
  const budget = new ExecutionBudgetTracker();
  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory, undefined, undefined, {
    onCacheHit: (_key, name) => budget.recordToolCall(name, { cacheHit: true }),
    onCacheMiss: (name) => budget.recordToolCall(name),
  });
  const query = { view: "discover" };
  for (const id of ["first", "second"]) {
    await execute("music_inspect", query, { operation: "inspect_view", operation_id: id, input: query }, async () => ({
      operation_id: id, operationId: id, status: "succeeded", summary: "discovered", result: {},
    }));
  }
  let occupancy = 0;
  const contextWindow = 1000;
  const hook = buildContextWithSystemHook({
    instruction: "Make music",
    memory,
    keepRecentToolTurns: 0,
    onOptimized: (context) => budget.recordContextFold(context.foldedCount, context.savedChars),
    onContextOccupancy: (percentage) => { occupancy = percentage; },
  });
  const optimized = await hook({ messages: [
    { role: "user", content: "Inspect" },
    { role: "assistant", content: [{ type: "toolCall", id: "inspect", name: "music_inspect", arguments: query }] },
    { role: "toolResult", toolCallId: "inspect", toolName: "music_inspect",
      content: [{ type: "text", text: JSON.stringify({ status: "succeeded", notes: "x".repeat(1500) }) }] },
    { role: "assistant", content: "Done", stopReason: "stop" },
    { role: "user", content: "Continue" },
  ] }, { model: { contextWindow } });
  const snapshot = budget.snapshot();
  const expectedOccupancy = Number((JSON.stringify(optimized.messages).length / 40).toFixed(2));
  assert.equal(occupancy, expectedOccupancy);
  assert.equal(snapshot.toolCalls, 2);
  assert.equal(snapshot.readonlyCacheHits, 1);
  assert.equal(snapshot.foldedToolResults, 1);
  assert.ok(snapshot.savedContextChars > 1000);
  const output = formatTraceOutput({
    tool_calls: 8, failed_tool_calls: 1, batch_hit_ratio: 0.25, total_retries: 2, total_duration_ms: 3400,
  }, snapshot, occupancy);
  assert.match(output, /trace: calls=8 failed=1 batch_ratio=0\.25 retries=2 elapsed=3400ms/u);
  assert.ok(output.endsWith(`cache_hits=1 folded=1 saved_chars=${snapshot.savedContextChars} est_ctx_pct=${expectedOccupancy}`));
});

test("Pi egress drops only completed readable Completions thinking before folding and preserves the audit", async () => {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("project", 7);
  const hook = buildContextWithSystemHook({ instruction: "static", memory, keepRecentToolTurns: 0 });
  const user = (content: string) => ({ role: "user", content });
  const plain = { type: "thinking", thinking: "plain" };
  const reason = { ...plain, thinking: "readable", thinkingSignature: "reasoning_content" };
  const signed = { ...plain, thinkingSignature: "opaque" };
  const text = { type: "text", text: "done" };
  const assistant = (content: object[], stopReason = "stop", api = "openai-completions") =>
    ({ role: "assistant", api, content, stopReason, usage: { totalTokens: 1200 } });
  const call = (id: string) => ({ type: "toolCall", id, name: "music_inspect", arguments: {} });
  const read = (toolCallId: string) => ({ role: "toolResult", toolName: "music_inspect", toolCallId,
    content: JSON.stringify({ revision: 7, session_id: "project", status: "succeeded", notes: "x".repeat(1000) }) });
  const preserved = [
    user("signed"), assistant([plain, signed, text]),
    user("responses"), assistant([plain, signed, text], "stop", "openai-responses"),
    user("anthropic"), assistant([signed, { ...plain, redacted: true }, text], "stop", "anthropic-messages"),
    user("gemini"), assistant([signed, { ...text, textSignature: "sig" }], "stop", "google-generative-ai"),
    user("cancelled"), assistant([reason, text], "aborted"),
    user("unfinished"), assistant([reason, call("pending")], "toolUse"),
    user("partial"), assistant([reason, call("partial")], "toolUse"),
    { ...read("partial"), isError: true, content: JSON.stringify({ partial_write: true }) }, assistant([plain, text]),
  ];
  const active = [user("current"), assistant([reason, plain, call("live")], "toolUse"), read("live")];
  const messages = [{ role: "system", content: "static" }, user("old"),
    assistant([reason, call("old")], "toolUse"), read("old"), assistant([plain]), assistant([plain, text]),
    ...preserved, ...active, { ...user(""), customType: "music-working-memory" }];
  const original = structuredClone(messages);
  const { messages: wire } = await hook({ messages });
  assert.deepEqual(wire[2].content, [call("old")]);
  assert.match(wire[3].content, /^\[folded /);
  assert.deepEqual(wire[4].content, [text]);
  for (const index of [2, 4]) assert.deepEqual(wire[index].usage, {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  assert.deepEqual(wire.slice(5, -1), [...preserved, ...active]);
  assert.deepEqual(messages, original);
});

test("Pi protects current and recent same-revision readbacks within the configured history window", async () => {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("project", 7);
  const user = (content: string) => ({ role: "user", content });
  const read = (id: string, revision = 7, session_id = "project", view = "score_summary") => {
    const details = { status: "succeeded", session_id, revision, view, evidence: "x".repeat(500) };
    return { role: "toolResult", toolName: "music_inspect", toolCallId: id, content: JSON.stringify(details), details };
  };
  const writeArgs = { action: "edit_midi", notes: Array(20).fill({ pitch: 60 }) };
  const parallel = { role: "assistant", content: [
    { type: "toolCall", id: "live-midi", name: "music_inspect", arguments: { view: "midi_events" } },
    { type: "toolCall", id: "write", name: "music_arrange", arguments: writeArgs },
    { type: "toolCall", id: "live-score", name: "music_inspect", arguments: { view: "score_summary" } },
  ] };
  const pair = (result: ReturnType<typeof read>) => [
    { role: "assistant", content: [{ type: "toolCall", id: result.toolCallId, name: result.toolName, arguments: {} }] }, result,
  ];
  const done = { role: "assistant", content: "Done", stopReason: "stop" };
  const messages = [user("older"), ...pair(read("old-same")), done, user("previous"), ...pair(read("stale", 6)),
    ...pair(read("foreign", 7, "other")), ...pair(read("recent")), done, user("current"), parallel,
    read("live-midi", 6, "project", "midi_events"),
    { ...read("write"), toolName: "music_arrange" }, read("live-score"),
    { ...user(""), customType: "music-working-memory" }];
  for (const keepRecentToolTurns of [0, 1, undefined]) {
    const hook = buildContextWithSystemHook({ instruction: "static", memory, keepRecentToolTurns, contextWindowChars: 1 });
    const optimized = await hook({ messages });
    const receipts = optimized.messages.filter(message => message.role === "toolResult");
    const kept = receipts.filter(message => !message.content.startsWith("[folded ")).map(message => message.toolCallId);
    assert.deepEqual(kept, [...(keepRecentToolTurns === 0 ? [] : ["recent"]), "live-midi", "write", "live-score"]);
    assert.deepEqual(optimized.messages.slice(-5, -1), messages.slice(-5, -1));
    assert.equal(optimized.messages.at(-1).customType, "music-working-memory");
    assert.deepEqual(optimized.messages.slice(-4, -1), receipts.slice(-3));
    assert.deepEqual(parallel.content[1].arguments, writeArgs);
  }
});

test("Pi never rewrites a live write or opaque replay, even when a previous turn reused the call ID", async () => {
  const hook = buildContextWithSystemHook({ instruction: "static", memory: new MusicInvariantsMemory(), keepRecentToolTurns: 0 });
  const args = { action: "edit_midi", notes: Array(100).fill({ pitch: 62 }) };
  const call = { type: "toolCall", id: "same", name: "music_arrange", arguments: args };
  const write = { role: "assistant", stopReason: "toolUse", content: [call] };
  const signed = { ...write, content: [{ ...call, thoughtSignature: "opaque" }] };
  const result = { role: "toolResult", toolCallId: "same", toolName: call.name,
    content: JSON.stringify({ status: "succeeded", revision: 3, debug: "x".repeat(600) }) };
  const prompt = { role: "user", content: "Keep the bass locked" };
  const reply = { role: "assistant", stopReason: "stop", content: "Lead enters on bar 4" };
  for (const live of [write, signed]) {
    const history = [prompt, write, result, reply, prompt, signed, result, reply, prompt, live, result];
    const audit = structuredClone(history);
    const { messages } = await hook({ messages: history });
    assert.match(messages[3].content, /^\[folded /);
    assert.deepEqual(messages.slice(4, 12), audit.slice(3));
    assert.deepEqual(history, audit);
  }
});

test("ordinary and emergency folding reject the entire parallel group on any failure or ambiguous write", () => {
  const call = (id: string) => ({ type: "toolCall", id, name: "music_arrange", arguments: { notes: Array(100).fill(60) } });
  const body = { status: "succeeded", revision: 5, debug: "x".repeat(500) };
  const result = (toolCallId: string) => ({ role: "toolResult", toolName: "music_arrange", toolCallId,
    content: JSON.stringify(body), details: body, structuredContent: body });
  const user = { role: "user", content: "Keep tempo 90" };
  const calls = { role: "assistant", content: [call("a"), call("b")] };
  const done = { role: "assistant", content: "Verse in D", stopReason: "stop" };
  const good = [user, calls, result("b"), result("a"), done];
  const opts = { activeTurn: false, minKeep: 0, keepRecentToolTurns: 0 };
  for (const fold of [foldHistoricalToolMessages, emergencyFoldToolMessages]) {
    const safe = fold(good, opts);
    assert.equal(safe.foldedCount, 2);
    if (fold === emergencyFoldToolMessages) assert.equal(safe.messages[1], calls);
    assert.deepEqual(fold(good, { ...opts, keepRecentToolTurns: 1 }).messages, good);
    assert.deepEqual(fold(good, { ...opts, minKeep: 1 }).messages, good);
    assert.deepEqual(fold(good, { ...opts, recoveryPending: true }).messages, good);
    for (const evidence of [
      { isError: true }, { details: { ...body, partial_write: true } },
      { content: JSON.stringify({ ...body, partial_write: true }) },
      { structuredContent: { ...body, status: "failed" } }, { details: { writeState: "unknown" } },
      { details: { steps: [{ response: { batch: { unknown_step_indexes: [0] } } }] } },
      { toolCallId: "b" }, { toolName: "music_inspect" }, { content: [{ type: "text", text: JSON.stringify(body), textSignature: "sig" }] },
    ]) {
      const turn = [user, calls, result("b"), { ...result("a"), ...evidence }, done];
      const projected = fold(turn, opts);
      assert.equal(projected.foldedCount, 0);
      assert.deepEqual(projected.messages, turn);
      assert.equal(planHistoryProjection(turn, opts).minKeep, 1);
    }
  }
});

test("a short protected program forces an archive boundary even at minKeep zero", () => {
  const user = { role: "user", content: "Do not change drums" };
  const done = { role: "assistant", stopReason: "stop", content: "Plan" };
  const call = { role: "assistant", content: [{ type: "toolCall", name: "music_program", id: "p", arguments: { code: "x()" } }] };
  const result = { role: "toolResult", toolName: "music_program", toolCallId: "p",
    content: JSON.stringify({ status: "succeeded", steps: [{ step: 1, tool: "music_mix", status: "failed" }] }) };
  const history = [user, done, { ...user, turnId: "protected" }, call, result, done, user, done];
  const options = { activeTurn: false, minKeep: 0 };
  const plan = planHistoryProjection(history, options);
  assert.equal(plan.minKeep, 2);
  assert.equal(plan.archiveEnd, 2);
  assert.equal(plan.turns[1]!.groups, undefined);
  for (const fold of [foldHistoricalToolMessages, emergencyFoldToolMessages]) {
    assert.deepEqual(fold(history, { ...options, keepRecentToolTurns: 0, maxSummaryChars: 64 }).messages, history);
  }
  const ok = history.map(message => message === result ? { ...result, content: '{"status":"succeeded","steps":[]}' } : message);
  assert.equal(planHistoryProjection(ok, options).minKeep, 0);
  assert.equal(planHistoryProjection(ok, { ...options, isProtectedTurn: turn => turn[0]?.turnId === "protected" }).minKeep, 2);
  assert.equal(planHistoryProjection(ok, { ...options, recoveryPending: true }).archiveEnd, 0);
});

test("completed-turn argument stubs respect the single-call boundary and every archive protection", () => {
  const sized = (args: Record<string, unknown>) => ({ ...args,
    padding: "x".repeat(1500 - Buffer.byteLength(JSON.stringify({ ...args, padding: "" }))) });
  const program = { code: "弦".repeat(500) };
  const midi = sized({ action: "edit_midi", track_id: "lead", notes: [{ start: 1, length: 2, pitch: 60 }] });
  const batch = sized({ steps: [{ op: "music_arrange", action: "edit_midi", track_id: "lead" }] });
  const cases = [
    ["music_program", program, { steps: [{ step: 1, tool: "music_arrange", status: "succeeded" }] }],
    ["music_arrange", midi, { action: "edit_midi", written_range: { start: 1, end: 3 } }],
    ["music_batch", batch, { steps: [{ index: 0, response: { op: "music_arrange", status: "succeeded" } }] }],
  ] as const;
  const user = { role: "user", content: "Arrange lead" };
  const reply = { role: "assistant", content: "The lead spans beats 1–3", stopReason: "stop" };
  for (const [name, originalArgs, extra] of cases) {
    const args: Record<string, unknown> = originalArgs;
    const call = { type: "toolCall", name, id: "call", arguments: args };
    const assistant = { role: "assistant", content: [call], stopReason: "toolUse" };
    const body = { status: "succeeded", revision: 5, diagnostic_flags: [{ code: "checked" }], ...extra,
      debug: "x".repeat(1500) };
    const result = { role: "toolResult", toolName: name, toolCallId: call.id, content: JSON.stringify(body),
      details: body, structuredContent: body };
    const history = [user, assistant, result, reply];
    const policy = { activeTurn: false, isReadOnly: () => false };
    const before = structuredClone(history);
    const projected = projectCompletedToolTurns(history, policy);
    assert.equal(projected.messages[1].content[0].arguments.historical_summary, true, name);
    const receipt = projected.messages[2];
    assert.deepEqual(receipt.details, JSON.parse(receipt.content));
    assert.deepEqual(receipt.structuredContent, receipt.details);
    assert.deepEqual(receipt.details.diagnostic_flags, body.diagnostic_flags);
    assert.equal(receipt.details.debug, undefined);
    assert.equal(projected.messages[3], reply);
    assert.deepEqual(history, before);
    const smallerArgs = typeof args.code === "string" ? { code: args.code.slice(1) + "xx" } :
      { ...args, padding: String(args.padding).slice(1) };
    const smaller = [user, { ...assistant, content: [{ ...call, arguments: smallerArgs }] }, result, reply];
    assert.deepEqual(projectCompletedToolTurns(smaller, policy).messages, smaller);
    for (const blocked of [
      history.slice(0, -1),
      [user, { ...assistant, content: [{ ...call, thoughtSignature: "opaque" }] }, result, reply],
      [user, assistant, { ...result, isError: true }, reply],
      [user, assistant, { ...result, details: { ...body, partial_write: true } }, reply],
      [user, assistant, { ...result, structuredContent: { ...body, recovery_required: true } }, reply],
      [user, assistant, { ...result, toolCallId: "foreign" }, reply],
      [user, assistant, result, result, reply],
    ]) assert.deepEqual(projectCompletedToolTurns(blocked, policy).messages, blocked);
    assert.deepEqual(projectCompletedToolTurns(history).messages, history);
    assert.deepEqual(projectCompletedToolTurns(history, { ...policy, minKeep: 1 }).messages, history);
  }
});

test("auto-fallback waits for two exhausted retryable turns and resets after success", async () => {
  const switches: number[] = [];
  let queue = Promise.resolve();
  const controller = createAutoFallbackController({
    onThreshold: () => {
      const next = queue.then(async () => { switches.push(switches.length + 1); });
      queue = next.catch(() => {});
    },
  });
  controller.beginTurn();
  controller.observeProviderResponse(429);
  controller.completeTurn("error");
  await queue;
  assert.deepEqual(switches, []);

  controller.beginTurn();
  controller.observeProviderResponse(503);
  controller.completeTurn("error");
  await queue;
  assert.deepEqual(switches, [1]);

  controller.beginTurn();
  controller.observeProviderResponse(503);
  controller.completeTurn("completed");
  controller.beginTurn();
  controller.observeProviderResponse(502);
  controller.completeTurn("error");
  await queue;
  assert.deepEqual(switches, [1]);

  assert.equal(getFallbackTarget(undefined, { provider: "p", id: "m" }), undefined);
  assert.equal(getFallbackTarget({ providerId: "p", modelId: "m" }, { provider: "p", id: "m" }), undefined);
  assert.deepEqual(getFallbackTarget({ providerId: "p2", modelId: "m2" }, { provider: "p", id: "m" }), { providerId: "p2", modelId: "m2" });
});


test("compaction tolerates absent pending messages and keeps music-only anchors unchanged", () => {
  const memory = new MusicInvariantsMemory();
  const before = memory.snapshot().hash;
  const hook = buildSessionBeforeCompactHook(memory);
  const result = hook({ preparation: { firstKeptEntryId: "kept", tokensBefore: 12 } });
  assert.equal(result.compaction.summary, `Music invariants (read-only): ${memory.toCompactAnchor()}`);
  assert.equal(memory.snapshot().hash, before);
  assert.equal(result.compaction.details.music_invariants_hash, memory.snapshot().hash);
});

test("provider retries never switch before terminal completion and manual selection resets failures", () => {
  let switches = 0;
  const controller = createAutoFallbackController({ onThreshold: () => { switches++; } });
  controller.beginTurn();
  controller.observeProviderResponse(429);
  controller.observeProviderResponse(503);
  assert.equal(switches, 0);
  assert.equal(controller.consecutiveFailures, 0);
  controller.completeTurn("completed");
  assert.equal(controller.consecutiveFailures, 0);
  controller.beginTurn();
  controller.observeProviderResponse(500);
  controller.beginTurn(); // Pi's internal retry remains in the same active run.
  controller.completeTurn("error");
  assert.equal(controller.consecutiveFailures, 1);
  controller.manualSwitch();
  assert.equal(controller.consecutiveFailures, 0);
  controller.beginTurn();
  controller.observeProviderResponse(599);
  controller.completeTurn("error");
  assert.equal(switches, 0);
  controller.beginTurn();
  controller.observeProviderResponse(400);
  controller.completeTurn("error");
  assert.equal(controller.consecutiveFailures, 0);
});

test("Independent Pi input budget at the provider boundary", async t => {
  const isolation = join(import.meta.dirname, "../build/isolation");
  await mkdir(isolation, { recursive: true });
  const root = await mkdtemp(join(isolation, "pi-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await configureIsolatedPiEnvironment(root);

  type Reply = { input: number; cacheRead?: number; cacheWrite?: number; inspect?: boolean };
  async function run(testContext: TestContext, replies: readonly Reply[]) {
    const baseUrl = "https://budget-provider.test/v1";
    const requests: string[] = [];
    const operations: string[] = [];
    testContext.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      requests.push(String(init?.body));
      assert.equal(String(input), `${baseUrl}/chat/completions`);
      const reply = replies[requests.length - 1];
      assert.ok(reply, "unexpected outbound request");
      const { cacheRead = 0, cacheWrite = 0 } = reply;
      const delta = reply.inspect ? { tool_calls: [{
        index: 0, id: `inspect_${requests.length}`, type: "function",
        function: { name: "music_inspect", arguments: JSON.stringify({ view: "discover" }) },
      }] } : { content: "Inspection complete" };
      const usage = {
        prompt_tokens: reply.input + cacheRead + cacheWrite,
        completion_tokens: 16,
        prompt_tokens_details: { cached_tokens: cacheRead, cache_write_tokens: cacheWrite },
      };
      const chunk = {
        id: "budget-test", model: "gpt-4.1", object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: reply.inspect ? "tool_calls" : "stop" }], usage,
      };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const runtime = new RuntimeEngine("budget-test", "pi", "main");
    const handle = await createRealPiSession(root, runtime, {
      providerId: "budget-test", modelId: "gpt-4.1", baseUrl, apiKey: "test-only",
      autoSettle: false,
      capabilityPort: { async invoke(request) {
        operations.push(request.operation);
        const id = request.operation_id;
        assert.ok(id);
        return { operation_id: id, operationId: id, status: "succeeded", summary: "discovered", result: {} };
      } },
    });
    try {
      assert.ok(handle.probe.sessionCreated, handle.probe.error);
      const probe = await handle.exercise("Inspect the available music tools.");
      return { requests, operations, probe };
    } finally { await handle.close(); }
  }

  await t.test("sends one transient wrap-up note while the remaining requests fit", async subtest => {
    const { requests, operations, probe } = await run(subtest, [
      { input: 30_000, inspect: true }, { input: 30_000, inspect: true }, { input: 40_000, inspect: true },
      { input: 27_000, inspect: true }, { input: 10_000 },
    ]);
    assert.equal(requests.length, 5);
    assert.deepEqual(requests.map(request => (request.match(/Input budget is nearly exhausted/gu) ?? []).length), [0, 0, 0, 1, 0]);
    assert.match(requests[3]!, /Stop exploring.*authorized edits/u);
    assert.equal(operations.length, 1); // Repeated discovery calls use the existing cache.
    assert.equal(probe.budget?.inputTokens, 137_000);
    assert.equal(probe.budget?.withinBudget, true);
    assert.equal(probe.lastErrorMessage, undefined);
  });

  await t.test("stops before transport when the calibrated next input would exceed 180k", async subtest => {
    const { requests, operations, probe } = await run(subtest, [
      { input: 1_000, cacheRead: 80_000, cacheWrite: 12_000, inspect: true },
    ]);
    assert.equal(requests.length, 1);
    assert.deepEqual(operations, ["inspect_view"]);
    assert.equal(probe.budget?.inputTokens, 93_000);
    assert.equal(probe.budget?.withinBudget, false);
    assert.deepEqual(probe.budget?.warnings, ["input_tokens_predicted_exceeded"]);
    assert.equal(probe.lastStopReason, "aborted");
    assert.equal(probe.lastErrorMessage, "input_tokens_predicted_exceeded");
  });

  await t.test("allows exactly 180k of metered input including both cache buckets", async subtest => {
    const { requests, probe } = await run(subtest, [{ input: 1_000, cacheRead: 159_000, cacheWrite: 20_000 }]);
    assert.equal(requests.length, 1);
    assert.equal(probe.budget?.inputTokens, 180_000);
    assert.equal(probe.budget?.withinBudget, true);
  });

  await t.test("aborts on metered input above 180k before executing returned tools", async subtest => {
    const { requests, operations, probe } = await run(subtest, [
      { input: 1_000, cacheRead: 159_000, cacheWrite: 20_001, inspect: true },
    ]);
    assert.equal(requests.length, 1);
    assert.deepEqual(operations, []);
    assert.equal(probe.budget?.inputTokens, 180_001);
    assert.equal(probe.budget?.withinBudget, false);
    assert.deepEqual(probe.budget?.warnings, ["input_tokens_exceeded:180001>180000"]);
  });
});
