import assert from "node:assert/strict";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { ExecutionBudgetTracker } from "../packages/runtime-core/src/budget.ts";
import { buildContextWithSystemHook, buildSessionBeforeCompactHook, createAutoFallbackController, getFallbackTarget } from "../packages/pi-core/src/pi-session-bridge.ts";
import { formatTraceOutput } from "../packages/pi-core/src/slash-commands.ts";
import { createMusicToolExecutor } from "../packages/pi-core/src/tool-executor.ts";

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
  const optimized = await hook({ messages: [{
    role: "toolResult", toolName: "music_inspect",
    content: [{ type: "text", text: JSON.stringify({ notes: "x".repeat(1500) }) }],
  }] }, { model: { contextWindow } });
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
    assistant([reason, call("old")], "toolUse"), read("old"), assistant([plain]), assistant([plain, signed, text]),
    ...preserved, ...active, { ...user(""), customType: "music-working-memory" }];
  const original = structuredClone(messages);
  const { messages: wire } = await hook({ messages });
  assert.deepEqual(wire[2].content, [call("old")]);
  assert.match(wire[3].content, /^\[folded /);
  assert.deepEqual(wire[4].content, [signed, text]);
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
  const messages = [user("older"), read("old-same"), user("previous"), read("stale", 6),
    read("foreign", 7, "other"), read("recent"), user("current"), parallel,
    read("live-midi", 6, "project", "midi_events"),
    { ...read("write"), toolName: "music_arrange" }, read("live-score"),
    { ...user(""), customType: "music-working-memory" }];
  for (const keepRecentToolTurns of [0, 1, undefined]) {
    const hook = buildContextWithSystemHook({ instruction: "static", memory, keepRecentToolTurns, contextWindowChars: 1 });
    const optimized = await hook({ messages });
    const receipts = optimized.messages.filter(message => message.role === "toolResult");
    const kept = receipts.filter(message => !message.content.startsWith("[folded ")).map(message => message.toolCallId);
    assert.deepEqual(kept, keepRecentToolTurns === 0 ? ["live-midi", "live-score"] : ["recent", "live-midi", "live-score"]);
    assert.equal(optimized.messages.at(-1).customType, "music-working-memory");
    assert.deepEqual(optimized.messages.slice(-4, -1), receipts.slice(-3));
    assert.deepEqual(parallel.content[1].arguments, writeArgs);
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
