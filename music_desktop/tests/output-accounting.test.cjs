const assert = require("node:assert/strict");
const test = require("node:test");

function chunk(delta, finish_reason = null) {
  return { choices: [{ index: 0, delta, finish_reason }] };
}

function usage(completion_tokens, reasoning_tokens) {
  return { choices: [], usage: { prompt_tokens: 5, completion_tokens,
    completion_tokens_details: { reasoning_tokens } } };
}

function call(index, name, args) {
  return { tool_calls: [{ index, id: `call-${index}`, type: "function", function: { name, arguments: args } }] };
}

function captureEvents(t) {
  const events = [];
  for (const [key, value] of Object.entries({ connected: true, send: event => events.push(structuredClone(event)) })) {
    const original = Object.getOwnPropertyDescriptor(process, key);
    Object.defineProperty(process, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(process, key, original) : delete process[key]);
  }
  return events;
}

test("request accounting separates retries and keeps PTC and reasoning inside their totals", async t => {
  const { createRequestStream } = await import("../src/pi-worker.mjs");
  const { emptyHistory } = await import("../src/context-manager.ts");
  const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions");
  const events = captureEvents(t);

  const incompleteCode = "return '音";
  const incompleteArgs = '{ "code": "' + incompleteCode;
  const code = "return '旋律🎵'\n";
  const args = `{ "code": ${JSON.stringify(code)} }`;
  const inspectArgs = '{"view":"summary"}';
  const replies = [
    [chunk({ content: "草稿" }), chunk(call(0, "music_program", incompleteArgs)), usage(11, 7)],
    [chunk({ content: "成\ud83c" }), chunk({ content: "\udfb5" }), chunk(call(0, "music_program", args)),
      chunk(call(1, "music_inspect", inspectArgs), "tool_calls"), usage(14, 5)],
    [chunk({ content: "截断" }), chunk(call(0, "music_program", incompleteArgs), "length"), usage(9, 4)],
  ];
  const limits = { contextWindow: 128000, maxTokens: 8192 };
  const model = {
    id: "gpt-4.1", api: "openai-completions", provider: "desktop", baseUrl: "https://api.openai.com/v1",
    input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...limits,
  };
  const wrapped = createRequestStream(streamSimple, {
    text: "编曲", config: { modelId: model.id }, history: emptyHistory(), state: { revision: 1 },
    manualEdits: [], anchors: {},
  }, limits, { backoffMs: 0 });
  let sent = 0;
  const context = { messages: [{ role: "system", content: "test" },
    { role: "user", content: [{ type: "text", text: "编曲" }], timestamp: Date.now() }] };
  const request = () => wrapped.streamFn(model, context, {
    apiKey: "fixture",
    onPayload: payload => ({ ...payload, max_completion_tokens: 2000 + sent }),
    fetch: async (_, init) => {
      assert.equal(JSON.parse(init.body).max_completion_tokens, 2000 + sent);
      const body = replies[sent++].map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
      return new Response(body + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  }).result();

  assert.equal((await request()).stopReason, "toolUse");
  assert.equal((await request()).stopReason, "error");
  assert.equal(wrapped.terminal().failure.code, "model_output_limit");
  assert.equal(wrapped.terminal().usage.turnOutputTokens, 34);
  const rows = events.filter(event => event.type === "output-accounting");
  assert.deepEqual(rows.map(event => event.status), ["failed", "succeeded", "failed"]);
  assert.deepEqual(rows.map(event => event.accounting), [
    expected(1, 1, "草稿", incompleteArgs, incompleteCode, 11, 7, 2000, "error"),
    expected(1, 2, "成🎵", args + inspectArgs, code, 14, 5, 2001, "toolUse"),
    expected(2, 1, "截断", incompleteArgs, incompleteCode, 9, 4, 2002, "length"),
  ]);
});

test("compaction has its own sequence and final snapshots supply bytes without deltas", async t => {
  const { createRequestStream } = await import("../src/pi-worker.mjs");
  const { emptyHistory } = await import("../src/context-manager.ts");
  const events = captureEvents(t);
  const user = text => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
  const assistant = (text, output, stopReason = "stop", extra = []) => ({
    role: "assistant", content: [{ type: "text", text }, ...extra], usage: { input: 5, output }, stopReason, timestamp: 0,
  });
  const code = "return '音'";
  const args = { code };
  const replies = [assistant("摘要", 4), assistant("继续", 6, "toolUse",
    [{ type: "toolCall", id: "program", name: "music_program", arguments: args }])];
  const history = emptyHistory();
  for (const text of ["旧".repeat(26000), "二", "三", "四"]) history.messages.push(user(text), assistant("已完成", 2));
  const limits = { contextWindow: 16000, maxTokens: 4096 };
  const model = { id: "fixture", api: "openai-completions", provider: "desktop", ...limits };
  const wrapped = createRequestStream(async (_, __, options) => {
    await options.onPayload({ max_tokens: options.maxTokens });
    const message = replies.shift();
    return { async *[Symbol.asyncIterator]() { yield { type: "done", message }; }, result: async () => message };
  }, { text: "编曲", config: { modelId: model.id }, history, state: { revision: 1 }, manualEdits: [], anchors: {} }, limits);

  const result = await wrapped.streamFn(model, { messages: [{ role: "system", content: "test" }, user("编曲")] }, {}).result();
  assert.equal(result.stopReason, "toolUse");
  assert.equal(wrapped.terminal().compaction.summary, "摘要");
  assert.equal(wrapped.terminal().usage.turnOutputTokens, 10);
  assert.deepEqual(events.filter(event => event.type === "output-accounting").map(event => event.accounting), [
    expected(1, 1, "摘要", "", "", 4, undefined, 1000, "stop"),
    expected(2, 1, "继续", JSON.stringify(args), code, 6, undefined, undefined, "toolUse"),
  ]);
});

function expected(request_seq, attempt, text, args, source, output_tokens, reasoning_tokens, effectiveMaxTokens, stopReason) {
  const text_bytes = Buffer.byteLength(text);
  const tool_argument_bytes = Buffer.byteLength(args);
  return { request_seq, attempt, text_bytes, tool_argument_bytes, ptc_source_bytes: Buffer.byteLength(source),
    output_bytes: text_bytes + tool_argument_bytes, output_tokens,
    ...(reasoning_tokens !== undefined && { reasoning_tokens }), effectiveMaxTokens, stopReason };
}

test("the ledger retains scalar accounting and rejects raw content and arbitrary stop reasons", async () => {
  const { safeEvent } = await import("../../music_agent_core/packages/runtime-core/src/run-ledger.ts");
  const ids = { task_id: "task", run_id: "run", turn_id: "turn", step_id: "attempt-1", call_id: "request-1", operation_id: "operation" };
  const accounting = expected(1, 1, "正文", '{"code":"return 1"}', "return 1", 13, 4, 2048, "length");
  const stageStatus = { stage: "usage", status: "failed" };
  const raw = { ...ids, ...stageStatus, ...accounting, prompt: "private", toolArguments: "private", ptcSource: "private" };
  const safe = safeEvent(raw);
  const { task_id, run_id, turn_id, step_id, call_id, operation_id, ...fields } = safe;
  assert.deepEqual(fields, { ...stageStatus, ...accounting });
  assert.equal(JSON.stringify(safeEvent(safe, true)), JSON.stringify(safe));
  const invalid = safeEvent({ ...raw, stopReason: "private", ptc_source_bytes: "private", output_tokens: -1 });
  for (const field of ["stopReason", "ptc_source_bytes", "output_tokens"]) assert.equal(field in invalid, false);
});
