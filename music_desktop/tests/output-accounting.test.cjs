const assert = require("node:assert/strict");
const { mkdtemp, rm } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { answer, fault, invokeTool, wireText } = require("./fixtures/model-response.cjs");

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
    expected(2, 1, "继续", JSON.stringify(args), code, 6, undefined, limits.maxTokens, "toolUse"),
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

const exportTool = "music_audition_render";
const exportArgs = { action: "export_wav", artifact: "artifacts/mix.wav" };
const exportCode = `return call(${JSON.stringify(exportTool)}, ${JSON.stringify(exportArgs)});`;

async function exportChat(t, replies, invoke) {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const root = await mkdtemp(path.join(tmpdir(), "music-export-dedup-"));
  const resources = path.resolve(__dirname, "../build/runtime");
  const receipts = new Map();
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const data of req) chunks.push(data);
      const { messages } = JSON.parse(Buffer.concat(chunks));
      for (const message of messages) {
        if (message.role === "tool" && !receipts.has(message.tool_call_id))
          receipts.set(message.tool_call_id, JSON.parse(wireText(message)));
      }
      replies.shift()(res);
    } catch (error) {
      res.destroy(error);
    }
  });
  let chat;
  t.after(async () => {
    await chat?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const config = { modelId: "test", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture" };
  return {
    async reopen(snapshot) {
      await chat?.close();
      chat = await createDesktopChat(root, resources, process.execPath, invoke, snapshot, async () => ({}));
      return chat;
    },
    ask: () => chat.prompt("请处理 WAV 导出。", config, () => {}),
    receipts,
  };
}

const exportProgram = (res, id, code = exportCode) => invokeTool(res, id, "music_program", { code });
const exportBatch = (res, id, ...prefix) => invokeTool(res, id, "music_batch", {
  steps: [...prefix, { op: exportTool, ...exportArgs }],
});
const stopTurn = res => fault(res, 401, { message: "fixture stops the turn" });

test("a confirmed WAV export is fenced at its saved revision after restart and can rerun at a new revision", async t => {
  let revision = 4;
  const exported = [];
  const fixture = await exportChat(t, [
    res => exportProgram(res, "first-export"), stopTurn,
    res => exportProgram(res, "same-revision"),
    res => invokeTool(res, "model-revision", exportTool, { ...exportArgs, expected_revision: 5 }),
    res => invokeTool(res, "edit", "music_mix", { action: "update", track_id: "track", volume_db: -8 }),
    res => exportProgram(res, "new-revision"),
    res => invokeTool(res, "duplicate-new-revision", exportTool, exportArgs),
    res => answer(res, "已处理。"),
  ], async (name, args, expected) => {
    assert.equal(expected, revision);
    if (name === "music_mix") return { status: "succeeded", revision: ++revision };
    assert.equal(name, exportTool);
    exported.push(revision);
    return { status: "succeeded", artifact: args.artifact, revision };
  });
  const snapshot = async () => ({ revision });
  const { receipts } = fixture;
  await fixture.reopen(snapshot);
  await assert.rejects(fixture.ask());
  assert.equal(receipts.get("first-export").steps[0].status, "succeeded");
  await fixture.reopen(snapshot);
  await fixture.ask();
  for (const id of ["same-revision", "model-revision", "duplicate-new-revision"])
    assert.match(receipts.get(id).error_code, /ptc_write_already_dispatched/);
  assert.equal(receipts.get("new-revision").steps[0].revision, 5);
  assert.deepEqual(exported, [4, 5]);
});

test("confirmed pure WAV batches follow the host revision across edits and restart", async t => {
  let revision = 4;
  const exported = [];
  const fixture = await exportChat(t, [
    res => exportBatch(res, "first"),
    res => exportBatch(res, "same"),
    res => invokeTool(res, "edit", "music_mix", { action: "update", track_id: "track", volume_db: -8 }),
    res => exportBatch(res, "after-edit"),
    res => invokeTool(res, "direct-duplicate", exportTool, exportArgs),
    stopTurn,
    res => exportBatch(res, "after-reopen"),
    res => exportBatch(res, "duplicate"),
    res => answer(res, "已处理。"),
  ], async (name, args, expected) => {
    assert.equal(expected, revision);
    if (name === "music_mix") return { status: "succeeded", revision: ++revision };
    assert.equal(name, "music_batch");
    exported.push(revision);
    return { status: "succeeded", revision, steps: [
      { index: 0, response: { status: "succeeded", revision, artifact: exportArgs.artifact } },
    ] };
  });
  const snapshot = async () => ({ revision });
  await fixture.reopen(snapshot);
  await assert.rejects(fixture.ask());
  revision = 6;
  await fixture.reopen(snapshot);
  await fixture.ask();
  for (const id of ["same", "direct-duplicate", "duplicate"])
    assert.equal(fixture.receipts.get(id).error_code, "ptc_write_already_dispatched");
  assert.deepEqual(exported, [4, 5, 6]);
});

test("an unconfirmed WAV batch fences even a successful-looking step across recovery", async t => {
  const exported = [];
  const fixture = await exportChat(t, [
    res => exportBatch(res, "first"), stopTurn,
    res => exportBatch(res, "retry"),
    res => answer(res, "已核对。"),
    res => invokeTool(res, "direct", exportTool, exportArgs),
    res => answer(res, "再次核对。"),
  ], async (name, args, expected) => {
    exported.push([name, expected]);
    return { status: "succeeded", revision: expected, revision_confirmed: false, steps: [
      { index: 0, response: { status: "succeeded", revision: expected } },
    ] };
  });
  await fixture.reopen(async () => ({ revision: 4 }));
  await assert.rejects(fixture.ask(), error => error.failure?.writeState === "uncertain");
  const reopened = await fixture.reopen(async () => ({ revision: 5 }));
  await reopened.reconciled();
  await fixture.ask();
  await fixture.reopen(async () => ({ revision: 6 }));
  await fixture.ask();
  for (const id of ["retry", "direct"])
    assert.equal(fixture.receipts.get(id).error_code, "ptc_write_already_dispatched");
  assert.deepEqual(exported, [["music_batch", 4]]);
});

test("a batch mixing save and WAV export stays fenced across revisions", async t => {
  let revision = 4;
  const exported = [];
  const save = { op: "music_project", action: "save" };
  const fixture = await exportChat(t, [
    res => exportBatch(res, "mixed", save),
    res => invokeTool(res, "edit", "music_mix", { action: "update", track_id: "track", volume_db: -8 }),
    res => exportBatch(res, "mixed-replay", save),
    res => answer(res, "已处理。"),
  ], async (name, args, expected) => {
    assert.equal(expected, revision);
    if (name === "music_mix") return { status: "succeeded", revision: ++revision };
    assert.equal(name, "music_batch");
    exported.push(revision);
    return { status: "succeeded", revision,
      steps: args.steps.map((_, index) => ({ index, response: { status: "succeeded", revision } })) };
  });
  await fixture.reopen(async () => ({ revision }));
  await fixture.ask();
  assert.equal(revision, 5);
  assert.equal(fixture.receipts.get("mixed-replay").error_code, "ptc_write_already_dispatched");
  assert.deepEqual(exported, [4]);
});

for (const [label, receipt] of [
  ["unknown", { status: "unknown" }],
  ["unconfirmed", { status: "succeeded", revision: 4, revision_confirmed: false }],
]) {
  test(`a ${label} WAV export remains fenced at revisions 5 and 6 after normal recovery completion`, async t => {
    const exported = [];
    const fixture = await exportChat(t, [
      res => exportProgram(res, "first-export"), stopTurn,
      res => exportProgram(res, "different-program", exportCode + "\n"),
      res => invokeTool(res, "direct-retry", exportTool, { ...exportArgs, master_trim_db: -3 }),
      res => answer(res, "已核对。"),
      res => invokeTool(res, "reopened-retry", exportTool, exportArgs),
      res => exportBatch(res, "batch-retry"),
      res => answer(res, "再次核对。"),
    ], async (name, args, expected) => {
      assert.equal(name, exportTool);
      exported.push(expected);
      return { artifact: args.artifact, ...receipt };
    });
    await fixture.reopen(async () => ({ revision: 4 }));
    await assert.rejects(fixture.ask(), error => error.failure?.writeState === "uncertain");
    assert.equal(fixture.receipts.get("first-export").steps[0].uncertain, true);
    const reopened = await fixture.reopen(async () => ({ revision: 5 }));
    assert.equal(reopened.requiresReopen(), true);
    await reopened.reconciled();
    await fixture.ask();
    await fixture.reopen(async () => ({ revision: 6 }));
    await fixture.ask();
    for (const id of ["different-program", "direct-retry", "reopened-retry", "batch-retry"])
      assert.match(fixture.receipts.get(id).error_code, /ptc_write_already_dispatched/);
    assert.deepEqual(exported, [4]);
  });
}
