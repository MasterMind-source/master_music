const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { wireText, stream, answer, invokeTool, fault } = require("./fixtures/model-response.cjs");
const {
  resources,
  contextManager,
  runtime,
  temp,
  load,
  save,
  currentDirectives,
  user,
  block,
  call,
  assistant,
  tool,
  anchors,
  long,
  historyTurns,
  modelServer,
  continuationFixture,
  thinking,
  flashStream,
  batchHistory,
} = require("./fixtures/context-lifecycle.cjs");

test("old tool results that fold below budget skip model summarization and retain the dialogue", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  const { emptyHistory, estimateTokens } = await contextManager();
  const messages = historyTurns(13);
  const turnOutcomes = {};
  for (let i = 0; i < 13; i++) {
    const turnId = "history-" + i;
    messages[i * 4].turnId = turnId;
    turnOutcomes[turnId] = { status: "completed", writeState: "none" };
    if (i >= 10) continue;
    const id = "older-" + i;
    messages[i * 4 + 1] = assistant(call(id, "music_inspect", { view: "routing" }));
    messages[i * 4 + 2] = tool(id, { status: "succeeded", revision: 1, revision_confirmed: false,
      track_id: "piano", session_id: "local", details: "x".repeat(14_000) });
  }
  const limits = { contextWindow: 34000, maxTokens: 2000 };
  const historical = { ...emptyHistory(), messages, turnOutcomes };
  assert.ok(estimateTokens(messages) > 0.85 * (limits.contextWindow - limits.maxTokens));
  await save(root, "desktop-chat.json", historical);
  session = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res) => answer(res, "继续"));
  await session.chat("继续", { ...model.config, ...limits }, () => {});
  assert.equal(model.requests.length, 1);
  assert.ok(model.requests[0].request.tools.length);
  const history = await load(root);
  assert.equal(history.compaction, null);
  assert.ok(history.lastUsage.percent <= 70);
  assert.equal(history.messages.filter(m => m.role === "user").length, 14);
  assert.deepEqual(history.messages[2], messages[2]);
  const projected = JSON.parse(wireText(model.requests[0].request.messages.find(m => m.tool_call_id === "older-0")));
  assert.equal(projected.payload_truncated, true);
  assert.equal(projected.revision, 1);
  assert.equal(projected.revision_confirmed, false);
  assert.equal(projected.details, undefined);
});

test("simple SOL operations request lower effort and retry without the hint if a gateway rejects it", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, _request, n) => {
    if (n === 1) return fault(res, 400, { message: "Unsupported parameter: reasoning_effort" });
    if (n === 2) return invokeTool(res, "after-fallback", "music_inspect", { view: "summary" });
    answer(res, "已检查");
  });
  const config = { ...model.config, modelId: "gpt-6.2-sol", effort: "high", effortDefault: true };
  await task.chat("查看各轨的声像", config, () => {});
  assert.deepEqual(model.requests.map(r => r.request.reasoning_effort), ["low", undefined, undefined]);
  assert.deepEqual(model.requests[0].request.messages, model.requests[1].request.messages);
  for (const [text, style] of [["调整音量并导出分轨"], ["恢复检查点"], ["解释音量", "detailed"]]) {
    await task.chat(text, config, () => {}, undefined, style);
    assert.equal(model.requests.at(-1).request.reasoning_effort, "high");
  }
  for (const effort of [undefined, "high", "low"]) {
    await task.chat("查看各轨的声像", { ...config, effort, effortDefault: false }, () => {});
    assert.equal(model.requests.at(-1).request.reasoning_effort, effort);
  }
});

for (const status of [400, 422]) {
  test(`composition retries without implicit high on gateway ${status}`, async t => {
    let task;
    const root = await temp(t, () => task?.close());
    task = await (await runtime()).openTask(root, resources, process.execPath);
    const model = await modelServer(t, (res, _request, n) => n === 1 || n === 3
      ? fault(res, status, { message: "Unsupported parameter: reasoning_effort" })
      : answer(res, "已准备创作"));
    const config = { ...model.config, modelId: "gpt-6.2-sol", effort: "high" };
    await task.chat("创作一首室内乐", { ...config, effortDefault: true }, () => {});
    await assert.rejects(task.chat("创作一首室内乐", { ...config, effortDefault: false }, () => {}));
    assert.deepEqual(model.requests.map(({ request }) => request.reasoning_effort), ["high", undefined, "high"]);
  });
}

test("an over-budget attempt reports request_output once before the cancelling meter", async t => {
  const f = await continuationFixture(t, res => answer(res, "收到", { prompt_tokens: 180001, completion_tokens: 7 }));
  const events = [];
  f.onMessage = message => {
    if (message.type === "output-accounting" || (message.type === "meter" && (message.sample.usage?.input ?? 0) > 180000))
      events.push(message.type);
  };
  await assert.rejects(f.run({ maxInputTokensPerRound: 180000 }), { code: "input_tokens_exceeded" });
  assert.deepEqual(events, ["output-accounting", "meter"]);
  assert.deepEqual(f.accounting.map(a => [a.stage, a.request_seq, a.attempt, a.status, a.output_tokens]),
    [["request_output", 1, 1, "failed", 7]]);
  const budget = (await load(f.root)).lastTurnOutcome.activity.budget;
  assert.deepEqual([budget.inputTokens, budget.outputTokens], [180001, 7]);
  assert.equal(f.requests.length, 1);
});

test("provider usage distinguishes rejected retries from sent attempts without usage", async t => {
  const f = await continuationFixture(t, (res, _, n) => {
    if (n === 1) return fault(res, 429, { message: "busy" });
    const out = stream(res);
    out.chunk({ role: "assistant", content: "收到" }, "stop");
    out.finish();
  });
  assert.equal(await f.run(), "收到");
  const [rejected, estimated] = f.usage.filter(row => row.usage_terminal);
  assert.deepEqual([rejected.request_seq, rejected.attempt, rejected.metering_state, rejected.raw_input_tokens],
    [1, 1, "rejected", 0]);
  assert.deepEqual([estimated.request_seq, estimated.attempt, estimated.metering_state, estimated.estimated,
    estimated.cache_breakdown_reliable], [1, 2, "missing_usage", true, false]);
  assert.ok(estimated.predicted_raw_input_tokens > 0);
  assert.equal(estimated.raw_input_tokens, estimated.predicted_raw_input_tokens);
  assert.equal(estimated.settled_miss_input_tokens, estimated.raw_input_tokens);
});

test("first-output wait tiers and Retry-After share a request budget", async t => {
  const { createRequestStream, requestWaitPolicy } = await import("../build/runtime/pi-worker.mjs");
  for (const [effort, followup, firstLimit, waitBudget, retryFirstTimeout] of [
    ["medium", false, 45000, 90000, true],
    ["high", false, 90000, 120000, true],
    ["medium", true, 90000, 120000, true],
    ["xhigh", true, 180000, 180000, false],
    ["max", true, 180000, 180000, false],
  ]) {
    assert.deepEqual(requestWaitPolicy(effort, followup), {
      high: effort !== "medium", firstLimit, waitBudget, retryFirstTimeout,
    });
  }
  const { emptyHistory } = await contextManager();
  const limits = { contextWindow: 32768, maxTokens: 4096 };
  const model = { id: "test", provider: "desktop", api: "openai-completions", ...limits };
  const context = { messages: [{ role: "system", content: "desktop", timestamp: 0 }, user("prompt")] };
  const message = { config: { modelId: "test" }, history: emptyHistory(), state: { revision: 1 }, manualEdits: [], anchors };
  const first = createRequestStream((_model, _context, options) => ({
    async *[Symbol.asyncIterator]() {
      assert.equal(options.maxRetries, 0);
      await options.onResponse({ status: 429, headers: { "retry-after": "10" } });
      yield { type: "error", error: { errorMessage: "rate limited" } };
    },
  }), message, limits, { firstByteMs: 20, backoffMs: 0 });
  assert.equal((await first.streamFn(model, context, {}).result()).stopReason, "error");
  assert.deepEqual(
    [first.terminal().failure.code, first.terminal().failure.phase, first.terminal().failure.attempts],
    ["http_429", "headers", 1],
  );

  const high = createRequestStream(() => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "start" };
      yield { type: "thinking_start" };
      await new Promise(() => {});
    },
  }), { ...message, config: { ...message.config, effort: "high" } }, limits, { firstByteMs: 20, backoffMs: 0 });
  high.observeTool({ isError: false }, "music_inspect", {});
  assert.equal((await high.streamFn(model, context, {}).result()).stopReason, "error");
  const failure = high.terminal().failure;
  assert.equal(failure.code, "model_ttfb_timeout");
  assert.equal(failure.phase, "first_event");
  assert.equal(failure.attempts, 1);
  assert.ok(failure.elapsedMs >= 70);
  assert.match(failure.suggestion, /调低推理强度/);

  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chats;
  const root = await temp(t, () => chats?.close());
  chats = await createDesktopChat(root, resources, process.execPath, async () => assert.fail("unexpected write"),
    async () => ({ revision: 1 }), async () => anchors);
  const server = await modelServer(t, res => fault(res, 429, { message: "rate limited" }, { "retry-after": "600" }));
  const turnId = randomUUID();
  const ask = () => chats.prompt("检查工程", server.config, () => {}, undefined, undefined, { turnId });
  await assert.rejects(ask(), { code: "http_429", phase: "headers", writeState: "none", attempts: 1 });
  await assert.rejects(ask(), { code: "http_429", phase: "headers", writeState: "none", attempts: 1 });
  const saved = await load(root);
  assert.equal(saved.turnOutcomes[turnId].writeState, "none");
  assert.deepEqual(saved.messages, []);
  assert.equal(server.requests.length, 1);
});

test("writable chat shares one budget while expressive guidance is limited to composition", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat, trackCount = 0, input = 206935;
  const root = await temp(t, () => chat?.close());
  chat = await createDesktopChat(root, path.resolve(__dirname, "../src"), process.execPath,
    async () => assert.fail("unexpected tool call"),
    async () => ({ revision: 1, track_count: trackCount, sections: trackCount ? [{ name: "主歌" }] : [] }),
    async () => anchors);
  const model = await modelServer(t, res => answer(res, "收到", { prompt_tokens: input, completion_tokens: 1 }));
  const ask = (text, options) => chat.prompt(text, { ...model.config, contextWindow: 400000 }, () => {}, undefined, undefined, options);
  const caps = () => {
    const { input, raw, miss, tools, wall } = chat.syncState().lastTurnOutcome.activity.budget.caps;
    return [input, raw, miss, tools, wall];
  };
  const guided = { creationMode: "guided" };
  for (const [text, options] of [
    ["写一首钢琴小品", guided], ["就按你推荐的方向来，直接完成并保存工程。", guided],
    ["续写 8 小节，保持 96 BPM"], ["继续"], ["Continue the melody for eight bars"],
  ]) {
    await ask(text, options);
    assert.deepEqual(caps(), ["unlimited", "unlimited", "unlimited", 256, 600000], text);
    assert.equal(chat.syncState().lastTurnOutcome.activity.budget.inputTokens, input);
    const { messages, tools } = model.requests.at(-1).request;
    const prompt = currentDirectives(messages);
    assert.match(prompt, /实际音符.*乐句.*意图.*重复.*留白/);
    assert.match(prompt, /music_revise.*velocity_curve.*groove_shift.*strum.*cc_envelope/);
    assert.match(wireText(messages[0]), /批内.*修订.*不要沿用.*expected_revision/);
    assert.doesNotMatch(prompt, /写完骨架后|Return 混响|全曲空间核对|stem_audit|深夜独白|灯火的街道|music_program/);
    if (options === guided) assert.match(prompt, /方向清楚.*不追问.*最多对齐一轮.*跳过提问/);
    const program = tools.find(tool => tool.function.name === "music_program").function.description;
    assert.match(program, /synchronous.*call.*actual JSON receipt.*partial failure.*resume only unfinished work.*64 calls/i);
    assert.doesNotMatch(program, /one section|voice group|read back|MIDI analysis/i);
    trackCount = 2;
  }
  input = 100;
  for (const [text, options] of [
    ["调整玻璃琴的声像", guided], ["继续"], ["继续把贝斯降低 3 dB"],
    ["编曲调整，只在和声轨第 5 小节第 3 拍加一个半拍的 E4。"], ["续写该怎么处理？", { readOnly: true }],
  ]) {
    await ask(text, options);
    assert.deepEqual(caps(), options?.readOnly ? [180000, 2000000, 180000, 256, 180000] : ["unlimited", "unlimited", "unlimited", 256, 600000], text);
    assert.doesNotMatch(currentDirectives(model.requests.at(-1).request.messages), /实际音符.*乐句|velocity_curve|Return 混响|全曲空间核对/);
  }
  input = 180001;
  await ask("检查声像");
  await assert.rejects(ask("检查声像", { readOnly: true }), { code: "input_tokens_exceeded" });
  input = 2000001;
  await assert.rejects(ask("继续写副歌", { budgetLimits: { maxInputTokens: 2000000 } }), { code: "input_tokens_exceeded" });
});

test("writable chat keeps metering past two million input tokens without a wrap-up reminder", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat;
  const root = await temp(t, () => chat?.close());
  chat = await createDesktopChat(root, resources, process.execPath,
    async () => ({ status: "succeeded", revision: 1, tracks: [] }), async () => ({ revision: 1 }), async () => anchors);
  const model = await modelServer(t, (res, _, n) => {
    const usage = { prompt_tokens: 250000, prompt_tokens_details: { cached_tokens: 240000 }, completion_tokens: 3 };
    if (n % 10 === 0) return answer(res, "收到", usage);
    invokeTool(res, "meter-" + n, "music_inspect", { view: "summary" }, usage);
  });
  for (const text of ["写一首钢琴小品", "把声像调到 0.1"]) {
    const start = model.requests.length;
    assert.equal(await chat.prompt(text, { ...model.config, contextWindow: 400000 }, () => {}), "收到");
    assert.equal(model.requests.length - start, 10);
    for (const { request } of model.requests.slice(start)) assert.doesNotMatch(request.messages.map(wireText).join("\n"), /预算接近上限/);
    const budget = chat.syncState().lastTurnOutcome.activity.budget;
    assert.deepEqual([budget.rawInputTokens, budget.settledMissInputTokens, budget.outputTokens,
      budget.withinBudget, budget.warnings], [2500000, 100000, 30, true, []]);
  }
});

test("composition budgets count cached input across requests and stop before the next call at the cap", async () => {
  const { createRequestStream } = await import("../src/pi-worker.mjs");
  const { emptyHistory } = await contextManager();
  const limits = { contextWindow: 400000, maxTokens: 4096 };
  const model = { id: "test", provider: "desktop", api: "openai-completions", ...limits };
  const context = { messages: [{ role: "system", content: "test" }, user("续写")] };
  let calls = 0;
  const wrapped = createRequestStream(() => {
    calls++;
    const message = { ...assistant(block("收到")), usage: { input: 150000, cacheRead: 90000, cacheWrite: 10000, output: 1 } };
    return {
      async *[Symbol.asyncIterator]() { yield { type: "done", message }; },
      result: async () => message,
    };
  }, { inputLimit: 2000000, history: emptyHistory(), config: { modelId: "test" },
    state: { revision: 1 }, manualEdits: [], anchors }, limits);
  const request = () => wrapped.streamFn(model, context, {}).result();
  for (let i = 0; i < 8; i++) assert.equal((await request()).stopReason, "stop");
  assert.equal(wrapped.terminal().usage.turnInputTokens, 2000000);
  assert.equal((await request()).stopReason, "error");
  assert.equal(wrapped.terminal().failure.code, "model_input_budget_exceeded");
  assert.equal(calls, 8);
});

test("Desktop budget aborts provisional raw overage and settles reclassified miss atomically", async () => {
  const { createRequestStream } = await import("../build/runtime/pi-worker.mjs");
  const { emptyHistory } = await contextManager();
  const limits = { contextWindow: 400_000, maxTokens: 4096 };
  const model = { id: "test", provider: "desktop", api: "openai-completions", ...limits };
  const packet = { messages: [{ role: "system", content: "test" }, user("检查")] };
  const cases = [
    {
      provisional: { input: 200_000, cacheRead: 100_000, cacheWrite: 0, output: 3 },
      settled: { input: 170_000, cacheRead: 40_000, cacheWrite: 10_000, output: 2, totalTokens: 20_000_000 },
      result: ["stop", 220_000, 180_000, 180_000, 2, true],
    },
    {
      provisional: { input: 100_000, cacheRead: 1_900_001, cacheWrite: 0, output: 3 },
      settled: { input: 1, cacheRead: 40_000, cacheWrite: 0, output: 2 },
      result: ["error", 2_000_001, 100_000, 0, 3, false],
    },
    {
      provisional: { input: 50, cacheRead: 10, cacheWrite: 0, output: 1 },
      settled: { input: 170_000, cacheRead: 0, cacheWrite: 10_001, output: 2 },
      result: ["error", 180_001, 180_001, 180_001, 2, true],
    },
  ];
  for (const { provisional, settled, result } of cases) {
    let reachedTerminal = false;
    const final = { ...assistant(block("收到")), usage: settled };
    const wrapped = createRequestStream(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "start", partial: { ...final, content: [], usage: provisional } };
        reachedTerminal = true;
        yield { type: "done", message: final };
      },
      result: async () => final,
    }), { readOnly: true, history: emptyHistory(), config: { modelId: "test" },
      state: { revision: 1 }, manualEdits: [], anchors }, limits);
    const answer = await wrapped.streamFn(model, packet, {}).result();
    const usage = wrapped.terminal().usage;
    assert.deepEqual([answer.stopReason, usage.turnInputTokens, usage.turnMissInputTokens,
      usage.turnSettledMissInputTokens, usage.turnOutputTokens, reachedTerminal], result);
  }
});

test("Desktop SDK checks usage-only SSE chunks before chat, mix tools and summary completion", async () => {
  const history = [user("保留开头意图"), assistant(block("旧".repeat(82000))), ...historyTurns(1)];
  for (const mode of ["chat", "mix", "summary", "provisional miss"]) {
    const summary = mode === "summary";
    const allow = mode === "provisional miss";
    const task = mode === "chat" ? { budgetLimits: { rawCap: 2_000_000 } }
      : summary ? { readOnly: true } : { mixOnly: true };
    const { wrapped, request, packets } = await flashStream(summary ? history : [], undefined, undefined, undefined, task);
    const provisional = { choices: [], usage: { prompt_tokens: allow ? 200_000 : 2_000_001 } };
    const delta = summary ? { content: "摘要" } : { tool_calls: [{ index: 0, id: "mix", type: "function",
      function: { name: "music_mix", arguments: "{}" } }] };
    const terminal = { choices: [{ index: 0, delta, finish_reason: summary ? "stop" : "tool_calls" }],
      usage: { prompt_tokens: 25, completion_tokens: 4 } };
    let signal;
    const result = await request((_, init) => {
      signal = init.signal;
      assert.equal(JSON.parse(init.body).max_tokens === 1000, summary);
      const data = [provisional, terminal].map(chunk => "data: " + JSON.stringify(chunk) + "\n\n").join("");
      return new Response(data + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    assert.equal(packets.length, 1, mode);
    const { usage, failure, compaction } = wrapped.terminal();
    if (allow) {
      assert.equal(result.stopReason, "toolUse");
      assert.equal(usage.turnInputTokens, 25);
      assert.equal(usage.turnSettledMissInputTokens, 25);
      assert.doesNotThrow(() => wrapped.checkBeforeTool());
      continue;
    }
    assert.equal(signal.reason.message, "input_tokens_exceeded", mode);
    assert.equal(result.stopReason, "error", mode);
    assert.equal(result.content.some(part => part.type === "toolCall"), false);
    assert.equal(failure.code, "model_input_budget_exceeded");
    assert.equal(usage.turnInputTokens, 2_000_001);
    assert.equal(usage.turnSettledMissInputTokens, 0);
    assert.equal(compaction, null);
    assert.throws(() => wrapped.checkBeforeTool(), /input_tokens_exceeded/);
  }
});

test("budget intercepts before HTTP when one wrap-up makes the exact outbound request too large", async () => {
  const baseline = await flashStream([]);
  assert.equal((await baseline.request()).stopReason, "stop");
  const estimate = baseline.wrapped.terminal().usage.estimatedTokens;
  const blocked = await flashStream([], undefined, undefined, "deepseek-flash",
    { budgetLimits: { rawCap: estimate, missCap: "unlimited" } });
  assert.equal((await blocked.request(() => assert.fail("wrap-up pushed the request over the raw cap"))).stopReason, "error");
  assert.equal(blocked.wrapped.terminal().failure.code, "model_input_budget_exceeded");
  assert.equal(blocked.packets.length, 0);
});

test("composition budgets reject invalid overrides before starting a worker", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { createRequestStream } = await import("../src/pi-worker.mjs");
  let chat;
  const root = await temp(t, () => chat?.close());
  chat = await createDesktopChat(root, resources, process.execPath, assert.fail, assert.fail, assert.fail);
  for (const value of [0, null, Infinity, -1, "unlimited"]) {
    for (const key of ["maxInputTokensPerRound", "maxWallClockMs", "maxToolCallsPerRound"]) {
      if (key === "maxInputTokensPerRound" && value === "unlimited") continue;
      await assert.rejects(chat.prompt("创作一首器乐曲", {}, () => {}, undefined, undefined,
        { budgetLimits: { [key]: value } }), /invalid_execution_budget/);
    }
    if (value !== "unlimited") assert.throws(() => createRequestStream(assert.fail, { inputLimit: value }, {}), /invalid_execution_budget/);
  }
});

test("Batch 1 accounts for provider usage on length, abort, dropped stream and empty retries", async () => {
  const { createRequestStream } = await import("../build/runtime/pi-worker.mjs");
  const { emptyHistory } = await contextManager();
  const limits = { contextWindow: 32768, maxTokens: 4096 };
  const model = { id: "test", provider: "desktop", api: "openai-completions", ...limits };
  const context = { messages: [{ role: "system", content: "test" }, user("prompt")] };
  for (const reason of ["length", "aborted", "empty", "mixed"]) {
    let calls = 0;
    const wrapped = createRequestStream(() => {
      calls++;
      if (reason === "mixed" && calls < 3) throw Object.assign(Error("busy"), { status: calls === 1 ? 429 : 503 });
      const partial = { ...assistant(block(" ")), usage: { input: 4, cacheRead: 2, cacheWrite: 1, output: 3 },
        stopReason: ["empty", "mixed"].includes(reason) ? "stop" : reason };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial };
          if (reason === "mixed" && calls === 3) return;
          yield { type: "done", message: partial };
        },
        result: async () => partial,
      };
    }, { history: emptyHistory(), config: { modelId: "test" }, state: { revision: 1 }, manualEdits: [], anchors },
    limits, { backoffMs: 0 });
    const answer = await wrapped.streamFn(model, context, {}).result();
    assert.equal(answer.stopReason, "error");
    const terminal = wrapped.terminal();
    assert.equal(calls, reason === "length" ? 1 : 4);
    assert.equal(terminal.failure.code, reason === "length" ? "model_output_limit" :
      reason === "aborted" ? "model_stream_aborted" : "model_empty_response");
    const billed = reason === "mixed" ? 2 : calls;
    assert.equal(terminal.usage.turnInputTokens, billed * 7);
    assert.equal(terminal.usage.turnOutputTokens, billed * 3);
    assert.equal(terminal.usage.measuredTokens, 7);
    assert.equal(answer.usage.output, 3);
  }
});

test("Batch 1 stops nested batch and PTC before excess dispatch and cancels active requests", async t => {
  let chat;
  const root = await temp(t, () => chat?.close());
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { bindOperation } = await runtime();
  const host = { beginTurn() {}, event() {}, bind: (turn, call, rev) => bindOperation("task", "gen", rev, 9, turn + call) };
  let calls = 0, cancelled = false;
  chat = await createDesktopChat(root, resources, process.execPath, async (_name, _params, _rev, ctx) => {
    if (++calls === 1) return { status: "succeeded", revision: 2 };
    return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => { cancelled = true; reject(ctx.signal.reason); }));
  }, async () => ({ revision: 2 }), async () => anchors, undefined, undefined, undefined, undefined, undefined, undefined, host);
  const model = await modelServer(t, (res, _req, n) => {
    if (n === 1) return invokeTool(res, "nested", "music_batch", {
      steps: [{ op: "music_batch", steps: [{ op: "music_mix", track_id: "no", volume_db: -10 }] }],
    });
    if (n === 2) return invokeTool(res, "program", "music_program", {
      code: "call('music_inspect',{view:'summary'});call('music_mix',{track_id:'no',volume_db:-12})",
    });
    invokeTool(res, "active", "music_mix", { track_id: "a", volume_db: -2 });
  });
  const run = budgetLimits => chat.prompt("test", model.config, () => {}, undefined, undefined, { budgetLimits });
  await assert.rejects(run({ maxToolCallsPerRound: 2 }), { code: "tool_calls_exceeded" });
  assert.equal(calls, 0);
  await assert.rejects(run({ maxToolCallsPerRound: 2 }), { code: "tool_calls_exceeded" });
  assert.equal(calls, 1);
  await assert.rejects(run({ maxWallClockMs: 1200 }), { code: "wall_clock_exceeded", writeState: "uncertain" });
  assert.equal(cancelled, true);
  assert.equal(calls, 2);
  assert.equal(model.requests.length, 3);
  assert.equal((await load(root)).interruptedWrite.binding.engine_revision, 9);
  assert.equal((await load(root)).lastTurnOutcome.writeState, "uncertain");
});

test("Batch A ledger persists cumulative uncached, cache and explicit reasoning usage without double charging", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(path.join(root, "task"), resources, process.execPath);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "inspect", "music_inspect", { view: "summary" },
      { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 5 }, completion_tokens: 8 });
    answer(res, "完成", { prompt_tokens: 90, prompt_cache_hit_tokens: 30,
      completion_tokens: 10, completion_tokens_details: { reasoning_tokens: 6 } });
  });
  await task.chat("检查工程", model.config, () => {});
  await task.close();
  task = undefined;
  const dir = path.join(root, ".run-ledger");
  const files = (await require("node:fs/promises").readdir(dir)).filter(f => f.endsWith(".ndjson"));
  const records = [];
  for (const file of files) records.push(...(await readFile(path.join(dir, file), "utf8")).trim().split("\n").map(s => JSON.parse(s).record));
  const rows = records.filter(r => r.stage === "usage" && r.usage_terminal);
  assert.deepEqual(rows.map(r => [r.input_tokens, r.uncached_input_tokens, r.cache_read_tokens, r.cache_write_tokens,
    r.output_tokens, r.reasoning_tokens]), [[100, 75, 20, 5, 8, undefined], [190, 135, 50, 5, 18, 6]]);
  assert.deepEqual(rows.map(r => [r.request_seq, r.attempt, r.raw_input_tokens, r.miss_input_tokens, r.settled_miss_input_tokens,
    r.raw_cap, r.miss_cap, r.metering_state, r.estimated, r.cache_breakdown_reliable]), [
    [1, 1, 100, 80, 80, "unlimited", "unlimited", "measured", false, true],
    [2, 1, 190, 140, 140, "unlimited", "unlimited", "measured", false, true],
  ]);
  assert.ok(rows.every(r => r.predicted_raw_input_tokens > 0 && r.predicted_miss_input_tokens > 0));
  assert.ok(records.some(r => r.stage === "turn" && r.input_tokens === 190 && r.reasoning_tokens === 6));
});

test("budget adds one outbound wrap-up and reserves save guidance for writable composition", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat;
  const root = await temp(t, () => chat?.close());
  chat = await createDesktopChat(root, resources, process.execPath, async () => ({ status: "succeeded", revision: 2, tracks: [] }),
    async () => ({ revision: 2 }), async () => anchors);
  const args = { view: "summary" };
  const model = await modelServer(t, (res, _, n) => {
    const step = (n - 1) % 4;
    if (step === 3) return answer(res, "收到");
    const out = stream(res);
    out.chunk({ role: "assistant", reasoning_content: "复核" + n });
    out.chunk({ tool_calls: [{ index: 0, id: "check-" + n, type: "function",
      function: { name: "music_inspect", arguments: JSON.stringify(args) } }] });
    out.chunk({}, "tool_calls", { prompt_tokens: [600_000, 218_000, 1_000][step], prompt_tokens_details: { cached_tokens: 5 }, completion_tokens: 3 });
    out.finish();
  });
  for (const [text, readOnly] of [["续写一段", false], ["续写一段", true], ["检查工程", false]]) {
    await chat.prompt(text, { ...model.config, contextWindow: 2_000_000, maxTokens: 4096 }, () => {}, undefined, undefined,
      { readOnly, budgetLimits: { maxInputTokensPerRound: 1_000_000 } });
  }
  const requests = model.requests.map(({ request }) => request.messages);
  const reminders = requests.flatMap((messages, i) => messages.filter(m => /预算接近上限.*收尾.*显式保存/.test(wireText(m))).map(() => i));
  assert.deepEqual(reminders, [2, 3]);
  for (const packet of requests.slice(4)) assert.doesNotMatch(packet.map(wireText).join("\n"), /显式保存/);
  for (const i of [2, 3, 6, 7, 10, 11])
    assert.equal(requests[i].filter(m => /预算接近上限/.test(wireText(m))).length, 1);
  const messages = requests[2];
  assert.equal(messages.at(-1).role, "user");
  for (const n of [1, 2]) {
    const i = messages.findIndex(m => m.tool_calls?.[0].id === "check-" + n);
    assert.equal(messages[i].reasoning_content, "复核" + n);
    assert.deepEqual(JSON.parse(messages[i].tool_calls[0].function.arguments), args);
    assert.equal(messages[i + 1].tool_call_id, "check-" + n);
  }
  const saved = (await load(root)).messages;
  assert.doesNotMatch(JSON.stringify(saved), /显式保存/);
  assert.equal(saved.filter(m => m.role === "user").length, 3);
  assert.equal(saved.filter(m => m.role === "toolResult").length, 9);
});

test("manual compact estimates wire tool declarations and the succeeded program stub without changing the audit", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { editorAnchorBlocks, projectOldTurns, requestPrefix, requestSystemPrompt, userMessage } =
    await import("../src/context-optimizer.ts");
  const { emptyHistory, estimateTokens, serializeProjectSnapshot, withoutUsage } = await contextManager();
  const { v2ToolDeclarationForModel } = await import("../../music_agent_core/index.ts");
  const args = { code: "/*" + long.repeat(6) + "*/return 1" };
  const messages = [{ ...user("编曲"), turnId: "program" }, assistant(call("script", "music_program", args)),
    { ...tool("script", { status: "succeeded", revision: 1, steps: [] }), toolName: "music_program" },
    assistant(block("完成")),
    ...historyTurns(2).map((message, i) => message.role === "user" ? { ...message, turnId: "tail-" + i } : message)];
  const prefix = [{ ...user("开场"), turnId: "opening" }, assistant(block(long.repeat(4)))];
  const root = await temp(t);
  const seed = { ...emptyHistory(), messages: [...prefix, ...messages] };
  const open = root => createDesktopChat(root, resources, process.execPath, assert.fail,
    async () => ({ revision: 1 }), async () => anchors);
  await save(root, "desktop-chat.json", seed);
  const chat = await open(root);
  t.after(() => chat.close());
  const model = await modelServer(t, res => answer(res, "收到"));
  assert.match(await chat.compact(model.config), /已压缩/);
  const normal = await load(root);
  const mixRoot = await temp(t);
  await save(mixRoot, "desktop-chat.json", seed);
  const mixChat = await open(mixRoot);
  t.after(() => mixChat.close());
  assert.match(await mixChat.compact({ ...model.config, mixOnly: true }), /已压缩/);
  const mix = await load(mixRoot);
  await chat.prompt("继续", model.config, () => {});
  const wire = model.requests[0].request;
  const tools = wire.tools.map(({ function: { name, description, parameters } }) => ({ name, description, parameters }));
  const stub = JSON.parse(wire.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === "script").function.arguments);
  assert.equal(stub.source_bytes, Buffer.byteLength(args.code));
  assert.equal(Buffer.byteLength(JSON.stringify(tools.find(t => t.name === "music_mix"))), 1602);
  const projected = projectOldTurns({ messages }).messages;
  assert.deepEqual(projected[1].content[0].arguments, stub);
  const expected = (history, declarations, mixOnly = false) => estimateTokens(withoutUsage([
    ...requestPrefix({ role: "system", content: requestSystemPrompt(mixOnly), toolsAdded: declarations, timestamp: 0 },
      projected, history.compaction, model.config.modelId, "openai-completions", history),
    userMessage(serializeProjectSnapshot({ revision: 1 })),
    userMessage(["本轮指令（来自编辑器）", ...editorAnchorBlocks(anchors)].join("\n")),
  ])) + declarations.length * 12;
  assert.equal(normal.lastUsage.estimatedTokens, expected(normal, tools));
  const mixTools = tools.filter(t => ["music_inspect", "music_mix", "music_batch", "music_skill"].includes(t.name))
    .map(t => t.name === "music_mix" ? v2ToolDeclarationForModel(t.name) : t);
  assert.equal(mix.lastUsage.estimatedTokens, expected(mix, mixTools, true));
  assert.deepEqual(normal.messages, messages);
  assert.deepEqual(mix.messages, messages);
});

test("mix worker predicts both budget dimensions with a cache-aware stable prefix", async () => {
  const estimates = [];
  const fixture = await flashStream([], { contextWindow: 200_000, maxTokens: 32768 }, undefined, "test",
    { mixOnly: true }, {
      checkMixBudget: async estimate => { estimates.push(estimate); return true; },
    });
  const first = await fixture.request((input, init) => fixture.respond(input, init, {
    prompt_tokens: 179_999, completion_tokens: 4,
    prompt_tokens_details: { cached_tokens: 100_000, cache_write_tokens: 70_000 },
  }));
  assert.equal(first.stopReason, "stop");
  assert.equal(fixture.wrapped.terminal().usage.turnInputTokens, 179_999);
  const result = await fixture.request((input, init) => fixture.respond(input, init, {
    prompt_tokens: 100_001, completion_tokens: 4,
  }));
  assert.equal(result.stopReason, "stop");
  assert.equal(fixture.wrapped.terminal().usage.turnSettledMissInputTokens, 180_000);
  assert.equal((await fixture.request(() => assert.fail("request at the miss cap reached provider"))).stopReason, "error");
  assert.equal(fixture.wrapped.terminal().failure.code, "model_input_budget_exceeded");
  assert.equal(fixture.sent.length, 2);
  assert.equal(estimates.length, 3);
  assert.ok(estimates[1].estimatedTokens > 1);
});

test("mix budget discounts a stable prefix and resets the discount when it is rebuilt", async () => {
  const fixture = await flashStream([], { contextWindow: 200_000, maxTokens: 4096 }, undefined, "test",
    { mixOnly: true, budgetLimits: { missCap: 20_000, rawCap: 2_000_000 } });
  fixture.current.push(user("音".repeat(12_000)));
  const request = cached => fixture.request((url, init) => fixture.respond(url, init, {
    prompt_tokens: 13_000, completion_tokens: 4, prompt_tokens_details: { cached_tokens: cached },
  }));
  assert.equal((await request(5_000)).stopReason, "stop");
  assert.equal((await request(12_900)).stopReason, "stop", "the next miss estimate fits only with a cache discount");
  assert.equal(fixture.wrapped.terminal().usage.turnSettledMissInputTokens, 8_100);
  fixture.current[2] = user("改".repeat(12_000));
  assert.equal((await fixture.request(() => assert.fail("rebuilt prefix unexpectedly received a cache discount"))).stopReason, "error");
  assert.equal(fixture.wrapped.terminal().failure.code, "model_input_budget_exceeded");
  assert.equal(fixture.sent.length, 2);
});

test("Flash reasoning keeps current tool loops and steer across retries and calibrates the actual packet", async () => {
  const { estimateTokens, emptyUsage } = await contextManager();
  const prior = [user("已完成"), { ...assistant(thinking("旧思考", "reasoning_content"), block("旧答复")),
    model: "deepseek-flash", usage: { ...emptyUsage(), totalTokens: 120000 } }];
  const { wrapped, sent, packets, current, request, respond } = await flashStream(prior, undefined, undefined,
    "deepseek-flash", { composing: true, inputLimit: 2500 });
  const live = { ...assistant(thinking("当前推理", "reasoning_content"), thinking("无签名"), call("live")),
    model: "deepseek-flash", usage: emptyUsage() };
  current.push(live, tool("live", { revision: 2 }), { ...user("更正"), correction: 1 });
  const original = structuredClone(current);
  const result = await request((url, init) => {
    if (packets.length === 1) return new Response("busy", { status: 503 });
    return respond(url, init, { prompt_tokens: 1000, completion_tokens: 12, total_tokens: 1012 });
  });
  assert.equal(result.stopReason, "stop");
  assert.equal(packets.length, 2);
  for (const packet of packets) {
    assert.deepEqual(packet.slice(-3), original.slice(-3));
    assert.deepEqual(packet[2].content, [block("旧答复")]);
    assert.deepEqual(packet[2].usage, emptyUsage());
  }
  assert.doesNotMatch(JSON.stringify(sent[0]), /旧思考/);
  assert.equal(sent[0].messages.find(m => m.tool_calls)?.reasoning_content, "当前推理\n无签名");
  const raw = estimateTokens(JSON.stringify(packets[1].map(({ usage, ...m }) => m)));
  const { usage, history } = wrapped.terminal();
  assert.equal(usage.estimatedTokens, raw);
  assert.equal(usage.calibration, Math.max(0.25, Math.min(4, 1000 / raw)));
  assert.deepEqual([usage.turnInputTokens, usage.turnOutputTokens], [1000, 12]);
  assert.equal(history[1].usage.totalTokens, 120000);
  // The reminder exists only on the actual outbound packet.
  const follow = await request((url, init) =>
    respond(url, init, { prompt_tokens: 240, completion_tokens: 8, total_tokens: 248 }));
  assert.equal(follow.stopReason, "stop");
  assert.match(wireText(packets.at(-1).at(-1)), /预算接近上限/);
  const reminded = estimateTokens(JSON.stringify(packets.at(-1).map(({ usage, ...m }) => m)));
  const final = wrapped.terminal().usage;
  assert.equal(final.estimatedTokens, reminded);
  assert.equal(final.calibration, Math.max(0.25, Math.min(4, 240 / reminded)));
  assert.deepEqual([final.turnInputTokens, final.turnOutputTokens], [1240, 20]);
  assert.deepEqual(current, original);
});

test("reasoning removal never bypasses recovery minKeep to force an archive", async () => {
  const { projectOldTurns } = await import("../src/context-optimizer.ts");
  const messages = [...batchHistory(), ...historyTurns(3)];
  messages[1].content.unshift(thinking("旧推理", "reasoning_content"));
  messages[2].isError = true;
  messages[3].content = [block("必须核对".repeat(9000))];
  const original = structuredClone(messages);
  assert.equal(projectOldTurns({ messages }).minKeep, 4);
  const { request, wrapped, sent } = await flashStream(messages, { contextWindow: 32000, maxTokens: 8192 });
  assert.equal((await request()).stopReason, "error");
  assert.equal(wrapped.terminal().failure.code, "context_length_exceeded");
  assert.equal(wrapped.terminal().compaction, null);
  assert.deepEqual(wrapped.terminal().history, original);
  assert.equal(sent.length, 0);
});

test("manual compact honors minKeep=4 and archives only the prefix before the failed batch", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { emptyHistory } = await contextManager();
  const { projectOldTurns } = await import("../src/context-optimizer.ts");
  const prefix = [{ ...user("开场"), turnId: "opening" }, assistant(block(long))];
  const protectedTurns = [...batchHistory(), ...historyTurns(3)];
  protectedTurns[2].isError = true;
  protectedTurns.forEach((m, i) => { if (m.role === "user") m.turnId ??= "turn-" + i; });
  const history = { ...emptyHistory(), messages: [...prefix, ...protectedTurns] };
  assert.equal(projectOldTurns(history).minKeep, 4);
  const root = await temp(t);
  await save(root, "desktop-chat.json", history);
  const chat = await createDesktopChat(root, resources, process.execPath, assert.fail,
    async () => ({ revision: 1 }), async () => anchors);
  t.after(() => chat.close());
  assert.match(await chat.compact(), /已压缩/);
  assert.match(await chat.compact(), /保留范围/);
  const saved = await load(root);
  assert.deepEqual(saved.archivedMessages, prefix);
  assert.deepEqual(saved.messages, protectedTurns);
  assert.equal(saved.compaction.count, 1);
});

test("manual compact preserves the saved transcript and previous summary when there is no net saving", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { emptyHistory } = await contextManager();
  const previous = { summary: "旧摘要", count: 2, lastCompactedAt: 1, anchor: anchors.invariants,
    lockedScopes: anchors.lockedScopes, recentIntents: ["开场"], recentIntentIds: ['["archived",null]'],
    recentErrors: [], recentErrorIds: [] };
  const prefix = [{ ...user("音".repeat(460)), turnId: "opening" }, assistant(block("收到"))];
  const messages = [...prefix, ...historyTurns(3)].map((message, i) =>
    message.role === "user" && !message.turnId ? { ...message, turnId: "tail-" + i } : message);
  const root = await temp(t);
  await save(root, "desktop-chat.json", {
    ...emptyHistory(), messages, compaction: previous, archivedMessages: [{ ...user("开场"), turnId: "archived" }],
  });
  const chat = await createDesktopChat(root, resources, process.execPath, assert.fail,
    async () => ({ revision: 1 }), async () => anchors);
  t.after(() => chat.close());
  const file = path.join(root, "desktop-chat.json");
  const before = await readFile(file, "utf8");
  assert.match(await chat.compact(), /无法减少.*已保留原有对话和摘要/);
  assert.equal(await readFile(file, "utf8"), before);
});

test("manual compact counts score and batch evidence before accepting a summary", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { compactHistory: draftSummary, emptyHistory } = await contextManager();
  const { compactHistory, estimatedRequestTokens, projectOldTurns, requestPrefix } = await import("../src/context-optimizer.ts");
  const batch = batchHistory();
  batch[0].content = "音".repeat(145);
  batch[2].content = [block(JSON.stringify({ status: "succeeded", revision: 11, completed_step_indexes: [0],
    score_ref: { revision: 11, window: { start_bar: 0, end_bar: 4 } },
    steps: [{ index: 0, status: "succeeded", clip_id: "clip", track_id: "lead" }],
  }))];
  const seed = { ...emptyHistory(), messages: [...batch, ...historyTurns(3).map((message, i) =>
    message.role === "user" ? { ...message, turnId: "tail-" + i } : message)] };
  const { messages, minKeep } = projectOldTurns(seed);
  assert.equal(minKeep, 0);
  assert.equal(messages[1].content[0].arguments.historical_summary, true);
  const projectedSize = (messages, summary) => estimatedRequestTokens(requestPrefix(
    { role: "system", content: "工程编辑", timestamp: 0 }, messages, summary, "", "openai-completions", seed));
  const draft = await draftSummary(messages, null, anchors, 3);
  const candidate = await compactHistory(messages, null, anchors, 3);
  assert.match(candidate.compaction.summary, /总谱窗口记录[\s\S]*批次回执/);
  assert.ok(projectedSize(draft.messages, draft.compaction) < projectedSize(messages, null));
  assert.ok(projectedSize(candidate.messages, candidate.compaction) >= projectedSize(messages, null));

  const root = await temp(t);
  await save(root, "desktop-chat.json", seed);
  const chat = await createDesktopChat(root, resources, process.execPath, assert.fail,
    async () => ({ revision: 11 }), async () => anchors);
  t.after(() => chat.close());
  assert.match(await chat.compact(), /无法减少/);
  assert.deepEqual(await load(root), seed);
});

test("B2 evaluates 85% once and folds oldest results toward 70% without touching the audit", async () => {
  const history = historyTurns(7);
  for (let i = 0; i < 7; i++)
    history[4 * i + 2] = tool("older-" + i, { status: "succeeded", details: long.repeat(4) });
  const probe = await flashStream(history);
  await probe.request();
  const size = probe.wrapped.terminal().usage.estimatedTokens;
  const at = ratio => flashStream(history, { contextWindow: 32768 + Math.ceil(size / ratio), maxTokens: 32768 });
  const low = await at(0.84);
  assert.equal((await low.request()).stopReason, "stop");
  assert.doesNotMatch(JSON.stringify(low.sent[0]), /folded/);
  low.current.push(assistant(call("follow")), tool("follow", { details: long.repeat(4) }));
  assert.equal((await low.request()).stopReason, "stop");
  assert.ok(low.wrapped.terminal().usage.percent > 85);
  assert.equal(low.sent.length, 2);
  assert.deepEqual(low.sent[1].messages.slice(0, -2), low.sent[0].messages);
  const high = await at(0.86);
  assert.equal((await high.request()).stopReason, "stop");
  assert.equal(high.sent.length, 1);
  assert.ok(high.wrapped.terminal().usage.percent <= 70);
  const receipts = high.sent[0].messages.filter(m => m.role === "tool").map(wireText);
  assert.match(receipts[0], /folded/);
  assert.equal(receipts[3], wireText(history[14]));
  assert.deepEqual(high.wrapped.terminal().history, history);
});

test("B2 rejects a summary with no net saving and does not retry it on a tool follow-up", async () => {
  // The archived intent and summary wrapper together would enlarge this prefix,
  // even with a short model-generated summary.
  const history = [user("音".repeat(460)), assistant(block("好")), user("继续"), assistant(block("音".repeat(13500)))];
  const { current, request, sent, wrapped } = await flashStream(history, { contextWindow: 32000, maxTokens: 16000 });
  assert.equal((await request()).stopReason, "stop");
  assert.equal(sent[0].max_tokens, 1000);
  assert.doesNotMatch(JSON.stringify(sent[1]), /compaction_summary/);
  current.push(assistant(call("next")), tool("next", { status: "succeeded" }));
  assert.equal((await request()).stopReason, "stop");
  assert.equal(sent.length, 3);
  assert.equal(wrapped.terminal().compaction, null);
  assert.deepEqual(wrapped.terminal().history, history);
});

test("B2 a 32K window compacts ten turns after plain-text skill and read results alongside a batch write", async () => {
  const { projectOldTurns } = await import("../src/context-optimizer.ts");
  const { emptyHistory } = await contextManager();
  const messages = batchHistory();
  messages.splice(1, 0,
    assistant(call("skill", "music_skill", { skill_id: "arrangement" })),
    { ...tool("skill"), toolName: "music_skill", content: [block("# 编曲技能\n按段落安排声部。")] },
    assistant(call("read")), { ...tool("read"), content: "历史只读摘要" });
  for (let i = 0; i < 9; i++) messages.push(user("后续 " + i), assistant(block("音".repeat(3800))));
  const original = structuredClone(messages);
  const projected = projectOldTurns({ ...emptyHistory(), messages });
  assert.equal(projected.minKeep, 0);
  assert.equal(projected.messages[5].content[0].arguments.historical_summary, true);
  assert.deepEqual(projected.messages.slice(1, 5), original.slice(1, 5));
  const { request, sent, wrapped } = await flashStream(messages, { contextWindow: 32768, maxTokens: 8192 });
  assert.equal((await request()).stopReason, "stop");
  assert.equal(sent.length, 2);
  assert.equal(wrapped.terminal().compaction.count, 1);
  assert.deepEqual(messages, original);

  for (const index of [2, 4, 6]) {
    const unsafe = structuredClone(messages);
    if (index === 6) unsafe[index].content = "missing batch receipt";
    else unsafe[index].isError = true;
    assert.equal(projectOldTurns({ ...emptyHistory(), messages: unsafe }).minKeep, 10);
  }
});

test("B2 non-Flash checks every packet and never projects the current batch or retries an uncertain write", async () => {
  const limits = { contextWindow: 32000, maxTokens: 16000 };
  const { request, sent, wrapped, current } = await flashStream([], limits, undefined, "other-model");
  assert.equal((await request()).stopReason, "stop");
  const [, callMessage, result] = batchHistory();
  current.push({ ...callMessage, usage: { totalTokens: 0 } }, result, user("音".repeat(6500)));
  assert.equal((await request()).stopReason, "stop");
  const available = limits.contextWindow - 4096 - wrapped.terminal().usage.estimatedTokens;
  assert.ok(available >= 8192 && available < limits.maxTokens);
  assert.equal(sent[1].max_tokens ?? sent[1].max_completion_tokens, available);
  assert.deepEqual(JSON.parse(sent[1].messages.at(-3).tool_calls[0].function.arguments), callMessage.content[0].arguments);
  assert.equal(wireText(sent[1].messages.at(-2)), wireText(result));
  wrapped.observeTool({ uncertainWrite: true, isError: true }, "music_batch");
  current.push(user("音".repeat(24000)));
  assert.equal((await request()).stopReason, "error");
  assert.equal(sent.length, 2);
  assert.equal(wrapped.terminal().failure.code, "context_length_exceeded");
  assert.equal(wrapped.terminal().failure.resume, true);
  assert.equal(wrapped.terminal().failure.retryable, false);
});

test("low output headroom folds safe historical receipts while preserving recovery and live replay", async () => {
  const { estimateTokens } = await contextManager();
  const success = { status: "succeeded", revision: 10, details: "x".repeat(14_000) };
  const turn = (turnId, request, ...entries) => [{ ...user(request), turnId }, ...entries, assistant(block("已完成"))];
  const signed = assistant(thinking("签名推理", "opaque-signature"),
    { ...call("signed"), thoughtSignature: "call-signature" });
  const program = assistant(call("program", "music_program", { code: "/*" + "x".repeat(1500) + "*/return 1" }));
  const messages = [
    ...turn("recovery", "恢复编曲", assistant(call("recovery-read")), tool("recovery-read", success)),
    ...turn("protected", "等待核对", assistant(call("protected-read")), tool("protected-read", success)),
    ...turn("errors", "查看工程", assistant(call("failed"), call("partial"), call("unknown")),
      tool("failed", { ...success, status: "failed", error_code: "read_failed" }, true),
      tool("partial", { ...success, partial_write: true }),
      tool("unknown", { ...success, steps: [{ status: "unknown" }] })),
    ...turn("signed", "查询音轨", signed, tool("signed", success)),
    ...turn("write", "完成编曲", program, { ...tool("program", { ...success, steps: [] }), toolName: "music_program" }),
    ...turn("safe", "查询片段", assistant(call("safe"), call("newer")), tool("safe", success), tool("newer", success)),
    ...turn("latest", "继续"),
  ];
  const original = structuredClone(messages);
  const limits = { contextWindow: 72_000, maxTokens: 20_000 };
  const history = { protectedTurnIds: ["recovery", "protected"] };
  const { current, packets, request, sent, wrapped } = await flashStream(messages, limits, undefined, "test", { history });
  const receipts = packet => packet.filter(m => m.role === "toolResult");
  assert.equal((await request()).stopReason, "stop");
  assert.equal(sent[0].max_tokens, limits.maxTokens);
  assert.deepEqual(receipts(packets[0]), receipts(original));
  assert.doesNotMatch(JSON.stringify(packets[0]), /输出余量偏紧/);

  const activeReceipt = tool("active", success);
  const fill = limits.contextWindow - 4096 - 10_000 - wrapped.terminal().usage.estimatedTokens - estimateTokens(activeReceipt);
  const live = assistant(thinking("音".repeat(fill), "reasoning_content"), call("active"));
  current.push(live, activeReceipt);
  assert.equal((await request()).stopReason, "stop");
  assert.ok(sent[1].max_tokens >= 12_288, sent[1].max_tokens);
  assert.match(JSON.stringify(packets[1]), /输出余量偏紧.*及时返回工具调用/);
  const actual = receipts(packets[1]);
  assert.match(wireText(actual.find(m => m.toolCallId === "safe")), /folded.*status=succeeded.*rev=10/);
  assert.match(wireText(actual.find(m => m.toolCallId === "newer")), /folded.*status=succeeded.*rev=10/);
  const eligible = m => !["safe", "newer"].includes(m.toolCallId);
  assert.deepEqual(actual.filter(eligible), [...receipts(original).filter(eligible), activeReceipt]);
  assert.deepEqual(packets[1].find(m => m.content?.some?.(part => part.id === "signed")).content, signed.content);
  assert.deepEqual(packets[1].at(-2).content, live.content);
  assert.deepEqual(wrapped.terminal().history, original);
  assert.deepEqual(messages, original);
});

test("Flash invalidates stale prefix usage after compaction and keeps five full tool-loop budgets", async () => {
  const history = [user("开头"), assistant(block("旧".repeat(82000))), user("保留"), {
    ...assistant(block("已完成")), usage: { totalTokens: 99384, input: 97796, output: 1588 },
  }];
  const { wrapped, sent, current, request } = await flashStream(history);
  for (let i = 0; i < 5; i++) {
    assert.equal((await request()).stopReason, "stop");
    current.push({ ...assistant(call("inspect-" + i)), usage: { totalTokens: 55000 + 5000 * i } },
      tool("inspect-" + i, { revision: i, details: "x".repeat(22000) }));
  }
  const [summary, ...main] = sent;
  assert.equal(summary.max_tokens, 1000);
  assert.deepEqual(summary.thinking, { type: "disabled" });
  assert.equal(summary.reasoning_effort, undefined);
  assert.equal(wrapped.terminal().compaction.summary, "收到");
  assert.equal(wrapped.terminal().history.at(-1).usage.totalTokens, 99384);
  assert.deepEqual(main.map(m => m.max_tokens), Array(5).fill(32768));
  for (const [index, body] of main.entries()) {
    assert.equal(body.reasoning_effort, "low");
    assert.equal(body.messages.filter(m => m.role === "tool").length, index);
    if (index) assert.deepEqual(body.messages.slice(0, -2), main[index - 1].messages);
  }
});

test("Flash shortens only the request copy before a tiny output and refuses an irreducible overflow", async () => {
  const limits = { contextWindow: 24000, maxTokens: 9000 };
  const { current, request, sent, wrapped } = await flashStream([], limits);
  const result = tool("big", { status: "succeeded", revision: 6, details: "x".repeat(71000) });
  current.push({ ...assistant(call("big")), usage: { totalTokens: 0 } }, result);
  assert.equal((await request()).stopReason, "stop");
  assert.equal(sent[0].max_tokens, 9000);
  assert.equal(wrapped.terminal().attempts, 1);
  const reduced = JSON.parse(wireText(sent[0].messages.at(-1)));
  assert.equal(reduced.payload_truncated, true);
  assert.equal(reduced.revision, 6);
  assert.equal(JSON.parse(wireText(result)).details.length, 71000);
  current.push(user("x".repeat(71000)));
  assert.equal((await request()).stopReason, "error");
  assert.equal(wrapped.terminal().failure.code, "context_length_exceeded");
  assert.equal(sent.length, 1);
});

test("Flash folds stale current results only below the output floor and keeps the new prefix stable", async () => {
  const limits = { contextWindow: 24000, maxTokens: 9000 };
  const { current, request, sent, wrapped } = await flashStream([user("旧意图"), assistant(block("已完成"))], limits);
  const midi = { status: "succeeded", track_id: "piano", revision: 8, events: ["x".repeat(145)] };
  assert.ok(JSON.stringify(midi).length < 256); // Both general overflow budgets leave this intact.
  for (let i = 0; i < 25; i++) {
    const id = "read-" + i;
    current.push(assistant(call(id, "music_inspect", { view: "midi_events", start_bar: i })), tool(id, midi));
  }
  current.push(assistant(call("a"), call("b")), tool("a", midi), tool("b", midi));
  assert.equal((await request()).stopReason, "stop");
  const byId = (request, id) => wireText(request.messages.find(m => m.tool_call_id === id));
  assert.deepEqual(JSON.parse(byId(sent[0], "read-0")), midi);
  const room = limits.contextWindow - 4096 - 8192 - wrapped.terminal().usage.estimatedTokens;
  current.push(assistant(block("音".repeat(room + 360)), call("last")), tool("last", midi));
  const original = structuredClone(current);
  assert.equal((await request()).stopReason, "stop");
  assert.equal(wrapped.terminal().attempts, 1);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].max_tokens >= 8192);
  assert.deepEqual(JSON.parse(byId(sent[1], "read-0")), {
    status: "succeeded", revision: 8, track_id: "piano", payload_truncated: true,
  });
  for (const id of ["a", "b", "last"]) assert.deepEqual(JSON.parse(byId(sent[1], id)), midi);
  assert.deepEqual(sent[1].messages.filter(m => m.role !== "tool").slice(0, -1),
    sent[0].messages.filter(m => m.role !== "tool"));
  assert.deepEqual(current, original);
  current.push(assistant(call("next")), tool("next", midi));
  assert.equal((await request()).stopReason, "stop");
  assert.deepEqual(sent[2].messages.slice(0, -2), sent[1].messages);
});

test("Flash reserves calibrated Chinese input space within a custom window", async () => {
  const limits = { contextWindow: 32000, maxTokens: 16000 };
  const { current, request, sent, wrapped } = await flashStream([], limits);
  current.push(user("音".repeat(18000)));
  assert.equal((await request()).stopReason, "stop");
  const available = limits.contextWindow - wrapped.terminal().usage.estimatedTokens - 4096;
  assert.ok(available >= 8192 && available < limits.maxTokens);
  assert.equal(sent[0].max_tokens, available);
});

test("summary metering independently predicts and settles input, with budget aborts propagated", async () => {
  const { compactHistory } = await contextManager();
  const history = [user("保留开头意图"), assistant(block("旧".repeat(82000))), ...historyTurns(1)];
  for (const error of [Error("input_tokens_exceeded"), Error("wall_clock_exceeded"), new DOMException("取消", "AbortError")]) {
    await assert.rejects(compactHistory(history, null, anchors, 1, async () => { throw error; }),
      failure => failure === error);
  }
  const baseline = await flashStream(history, undefined, undefined, "deepseek-flash", { readOnly: true });
  assert.equal((await baseline.request((url, init) => baseline.respond(url, init, {
    prompt_tokens: JSON.parse(init.body).max_tokens === 1000 ? 1100 : 2150, completion_tokens: 3,
  }))).stopReason, "stop");
  assert.equal(baseline.wrapped.terminal().usage.turnSettledMissInputTokens, 3250);
  assert.equal(baseline.wrapped.terminal().compaction.summary, "收到");

  const blocked = await flashStream(history, undefined, undefined, "deepseek-flash",
    { readOnly: true, budgetLimits: { maxInputTokens: 1 } });
  assert.equal((await blocked.request(() => assert.fail("over-budget summary reached HTTP"))).stopReason, "error");
  assert.equal(blocked.wrapped.terminal().failure.code, "model_input_budget_exceeded");
  assert.equal(blocked.packets.length, 0);

  const overage = await flashStream(history, undefined, undefined, "deepseek-flash", { readOnly: true });
  assert.equal((await overage.request((url, init) => {
    assert.equal(JSON.parse(init.body).max_tokens, 1000, "main request must never follow an over-budget summary");
    return overage.respond(url, init, { prompt_tokens: 180_001, completion_tokens: 5 });
  })).stopReason, "error");
  assert.equal(overage.wrapped.terminal().failure.code, "model_input_budget_exceeded");
  assert.equal(overage.wrapped.terminal().usage.turnSettledMissInputTokens, 180_001);
  assert.equal(overage.wrapped.terminal().compaction, null);
  assert.equal(overage.sent.length, 1);
});

test("Desktop budget guidance distinguishes provider context limits and shows both caps in the run panel", async () => {
  const { describeError } = await import("../src/error-codes.ts");
  assert.equal(describeError({ code: "context_length_exceeded" }).code, "MM-MODEL-CONTEXT-LIMIT");
  for (const code of ["input_tokens_exceeded", "model_input_budget_exceeded"]) {
    const guidance = describeError({ code });
    assert.equal(guidance.code, "MM-MODEL-INPUT-BUDGET");
    assert.match(guidance.summary, /总输入与缓存未命中输入/);
  }
  const panel = await readFile(path.join(__dirname, "../src/run-panel.tsx"), "utf8");
  assert.match(panel, /progress\("总输入 tokens", b.rawInputTokens, b.rawCap/);
  assert.match(panel, /progress\("缓存未命中 tokens（已结算）", b.settledMissInputTokens .*b.missCap/);
  assert.match(panel, /progress\("输入 tokens", b.inputTokens, b.caps\?\.input/);
});

test("Flash summary survives 4004 ms but aborts at 15 s and falls back locally", async t => {
  const history = [user("保留开头意图"), assistant(block("旧".repeat(82000))), ...historyTurns(1)];
  const { wrapped, request, respond } = await flashStream(history);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  const pending = request(async (url, init) => {
    if (JSON.parse(init.body).max_tokens !== 1000) return respond(url, init);
    started.resolve(init.signal);
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  });
  const signal = await started.promise;
  t.mock.timers.tick(4004);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(15000 - 4004);
  assert.equal(signal.aborted, true);
  assert.equal((await pending).stopReason, "stop");
  assert.match(wrapped.terminal().compaction.summary, /保留开头意图/);
});

test("official Flash defaults to native low for writable composition and follow-up edits and blocks truncated calls", async () => {
  const { createRequestStream } = await import("../src/pi-worker.mjs");
  const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions");
  const { emptyHistory } = await contextManager();
  const limits = { contextWindow: 128000, maxTokens: 32768 };
  const official = "https://api.deepseek.com/v1";
  for (const [mode, override, expected, baseUrl = official, id = "deepseek-flash"] of [
    [{ composing: true }, {}, "low"],
    [{ composing: true }, { effortDefault: true }, "low", "https://api.deepseek.com"],
    [{ composing: true }, { effort: "high", effortDefault: false }, "high"],
    [{ composing: true }, { effortDefault: false }, undefined],
    [{ composing: false }, { effortDefault: true }, "low"],
    [{}, {}, "low"],
    [{}, { effort: "high", effortDefault: false }, "high"],
    [{}, { effortDefault: false }, undefined],
    [{ readOnly: true }, {}, undefined],
    [{ refining: true }, {}, undefined],
    [{ mixOnly: true }, {}, undefined],
    [{}, {}, undefined, "https://api.deepseek.com.example.invalid/v1"],
    [{}, {}, undefined, official, "deepseek-pro"],
  ]) {
    const model = { id, api: "openai-completions", provider: "desktop", baseUrl,
      input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...limits };
    const text = mode.composing ? "创作" : "给伴奏和主旋律加上自然的强弱呼吸和微律动";
    const history = emptyHistory();
    if (!mode.composing) history.messages = historyTurns(2);
    const wrapped = createRequestStream(streamSimple, { config: { modelId: model.id, baseUrl, ...override }, ...mode,
      text, history, state: { revision: 1 }, manualEdits: [], anchors }, limits);
    const sent = [];
    const result = await wrapped.streamFn(model, { messages: [{ role: "system", content: "test" }, user(text)] }, {
      apiKey: "fixture", fetch: async (_, init) => {
        sent.push(JSON.parse(init.body));
        const delta = { role: "assistant", tool_calls: [{ index: 0, id: "cut", type: "function",
          function: { name: "music_project", arguments: '{"action":"save"}' } }] };
        const data = JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "length" }] });
        return new Response("data: " + data + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
      },
    }).result();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].reasoning_effort, expected);
    assert.deepEqual(sent[0].thinking, expected ? { type: "enabled" } : undefined);
    assert.equal(wrapped.terminal().failure.code, "model_output_limit");
    assert.equal(result.content.some(c => c.type === "toolCall"), false);
  }
});
