const assert = require("node:assert/strict");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { writeFile } = require("node:fs/promises");
const test = require("node:test");
const { answer, fault, invokeTool, listenModel, wireText } = require("./fixtures/model-response.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");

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

const { wavExportFingerprint, writeFingerprint } = require("../src/ptc.ts");
const { requestDigest } = require("../src/chat-settlement.ts");
const exportRequest = "请处理 WAV 导出。";

async function exportChat(t, replies) {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const resources = path.resolve(__dirname, "../build/runtime");
  const receipts = new Map();
  const baseUrl = await listenModel(t, async (req, res) => {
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
  const root = await tempDirectory("music-export-dedup-");
  let chat;
  t.after(async () => {
    try { await chat?.close(); }
    finally { await tempDirectory.remove(root); }
  });
  const config = { modelId: "test", baseUrl, apiKey: "fixture" };
  const calls = [];
  return {
    // Older clients could dispatch WAV writes. Recover their persisted markers
    // without giving the model a way to authorize another export.
    async reopen(revision, recovery) {
      await chat?.close();
      if (recovery) {
        const turnId = randomUUID();
        const { settlement, ...keys } = recovery;
        await writeFile(path.join(root, "desktop-chat-pending.json"), JSON.stringify({
          turnId, text: exportRequest, settlement,
          ptcRecovery: { threadId: "", turnId, request: exportRequest, requestDigest: requestDigest(exportRequest), ...keys },
        }));
      }
      chat = await createDesktopChat(root, resources, process.execPath, async (name, args, expected) => {
        calls.push([name, expected]);
        assert.equal(name, "music_mix");
        assert.equal(expected, revision);
        return { status: "succeeded", revision: ++revision };
      }, async () => ({ revision }), async () => ({}));
      return chat;
    },
    ask: () => chat.prompt(exportRequest, config, () => {}),
    receipts, calls,
  };
}

const exportProgram = (res, id, code = exportCode) => invokeTool(res, id, "music_program", { code });
const exportBatch = (res, id, ...prefix) => invokeTool(res, id, "music_batch", {
  steps: [...prefix, { op: exportTool, ...exportArgs }],
});
const stopTurn = res => fault(res, 401, { message: "fixture stops the turn" });

const confirmation = "desktop_host_confirmation_required";
const replay = "ptc_write_already_dispatched";
const edit = res => invokeTool(res, "edit", "music_mix", { action: "update", track_id: "track", volume_db: -8 });
const confirmed = {
  settlement: { writeState: "confirmed", confirmedRevision: 4 },
  writes: [wavExportFingerprint(exportArgs, 4)],
  receipts: [{ tool: exportTool, action: "export_wav", revision: 4 }],
};
const pending = wavExportFingerprint(exportArgs);

test("rejected WAV requests never dispatch or create recovery keys, even after a model failure", async t => {
  const fixture = await exportChat(t, [
    res => exportProgram(res, "first-export"), stopTurn,
    res => exportProgram(res, "retry"),
    res => exportBatch(res, "batch"),
    res => invokeTool(res, "direct", exportTool, exportArgs),
    res => answer(res, "等待确认。"),
  ]);
  const first = await fixture.reopen(4);
  await assert.rejects(fixture.ask(), error => error.failure?.writeState === "none" && /401/.test(error.message));
  assert.equal(first.readHistory().ptcRecovery, undefined);
  assert.equal(first.requiresReopen(), false);
  await fixture.reopen(4);
  await fixture.ask();
  for (const id of ["first-export", "retry", "batch", "direct"])
    assert.equal(fixture.receipts.get(id).error_code, confirmation);
  assert.deepEqual(fixture.calls, []);
});

test("a confirmed WAV export is fenced at its saved revision and needs confirmation at a new revision", async t => {
  const fixture = await exportChat(t, [
    res => exportProgram(res, "same-revision"),
    res => invokeTool(res, "model-revision", exportTool, { ...exportArgs, expected_revision: 5 }),
    edit,
    res => exportProgram(res, "new-revision"),
    res => invokeTool(res, "duplicate-new-revision", exportTool, exportArgs),
    res => answer(res, "已处理。"),
  ]);
  await fixture.reopen(4, confirmed);
  await fixture.ask();
  const { receipts } = fixture;
  assert.match(receipts.get("same-revision").error_code, /ptc_write_already_dispatched/);
  assert.equal(receipts.get("model-revision").error_code, replay);
  assert.equal(receipts.get("new-revision").steps[0].revision, 5);
  assert.equal(receipts.get("new-revision").steps[0].status, "rejected");
  for (const id of ["new-revision", "duplicate-new-revision"]) assert.equal(receipts.get(id).error_code, confirmation);
  assert.deepEqual(fixture.calls, [["music_mix", 4]]);
});

test("confirmed pure WAV batches follow the host revision across edits and restart", async t => {
  const fixture = await exportChat(t, [
    res => exportBatch(res, "same"),
    edit,
    res => exportBatch(res, "after-edit"),
    res => invokeTool(res, "direct-duplicate", exportTool, exportArgs),
    stopTurn,
    res => exportBatch(res, "after-reopen"),
    res => exportBatch(res, "duplicate"),
    res => answer(res, "已处理。"),
  ]);
  const chat = await fixture.reopen(4, confirmed);
  await assert.rejects(fixture.ask(), error => error.failure?.writeState === "confirmed" && /401/.test(error.message));
  assert.deepEqual(chat.readHistory().ptcRecovery.writes,
    [...confirmed.writes, writeFingerprint("music_mix", { action: "update", track_id: "track", volume_db: -8 })]);
  await fixture.reopen(6);
  await fixture.ask();
  assert.equal(fixture.receipts.get("same").error_code, replay);
  for (const id of ["after-edit", "direct-duplicate", "after-reopen", "duplicate"])
    assert.equal(fixture.receipts.get(id).error_code, confirmation);
  assert.deepEqual(fixture.calls, [["music_mix", 4]]);
});

test("an unconfirmed WAV batch fences even a successful-looking step across recovery", async t => {
  const fixture = await exportChat(t, [
    res => exportBatch(res, "retry"),
    res => answer(res, "已核对。"),
    res => invokeTool(res, "direct", exportTool, exportArgs),
    res => answer(res, "再次核对。"),
  ]);
  const reopened = await fixture.reopen(5, {
    settlement: { writeState: "uncertain" }, pendingExports: [pending],
    writes: [pending, writeFingerprint("music_batch", { steps: [{ op: exportTool, ...exportArgs }] })],
    receipts: confirmed.receipts,
  });
  assert.equal(reopened.requiresReopen(), true);
  await reopened.reconciled();
  await fixture.ask();
  assert.deepEqual(reopened.readHistory().ptcRecovery.writes, [pending]);
  await fixture.reopen(6);
  await fixture.ask();
  for (const id of ["retry", "direct"]) assert.equal(fixture.receipts.get(id).error_code, replay);
  assert.deepEqual(fixture.calls, []);
});

test("a batch mixing save and WAV export stays fenced across revisions", async t => {
  const save = { op: "music_project", action: "save" };
  const fixture = await exportChat(t, [
    edit,
    res => exportBatch(res, "mixed-replay", save),
    res => exportBatch(res, "fresh", { ...save, expected_revision: 5 }),
    res => answer(res, "已处理。"),
  ]);
  const steps = [save, { op: exportTool, ...exportArgs }];
  await fixture.reopen(4, { ...confirmed, writes: [
    ...confirmed.writes, writeFingerprint("music_project", { action: "save", saving_revision: 4 }),
    writeFingerprint("music_batch", { steps }),
  ] });
  await fixture.ask();
  assert.equal(fixture.receipts.get("edit").revision, 5);
  assert.equal(fixture.receipts.get("mixed-replay").error_code, replay);
  assert.equal(fixture.receipts.get("fresh").error_code, confirmation);
  assert.deepEqual(fixture.calls, [["music_mix", 4]]);
});

for (const [label, marker] of [
  ["interrupted", { programs: [writeFingerprint("music_program", { code: exportCode })] }],
  ["unconfirmed", { settlement: { writeState: "uncertain" } }],
]) {
  test(`an ${label} WAV export remains fenced at revisions 5 and 6 after normal recovery completion`, async t => {
    const fixture = await exportChat(t, [
      res => invokeTool(res, "premature", exportTool, { ...exportArgs, artifact: "artifacts/other.wav" }),
      res => answer(res, "等待核对。"),
      res => exportProgram(res, "different-program", exportCode + "\n"),
      res => invokeTool(res, "direct-retry", exportTool, { ...exportArgs, master_trim_db: -3 }),
      res => answer(res, "已核对。"),
      res => invokeTool(res, "reopened-retry", exportTool, exportArgs),
      res => exportBatch(res, "batch-retry"),
      res => answer(res, "再次核对。"),
    ]);
    const reopened = await fixture.reopen(5, { ...marker, writes: [pending], pendingExports: [pending] });
    assert.equal(reopened.requiresReopen(), true);
    await fixture.ask();
    assert.equal(fixture.receipts.get("premature").error_code, "write_interrupted");
    await reopened.reconciled();
    await fixture.ask();
    await fixture.reopen(6);
    await fixture.ask();
    for (const id of ["different-program", "direct-retry", "reopened-retry", "batch-retry"])
      assert.match(fixture.receipts.get(id).error_code, /ptc_write_already_dispatched/);
    assert.deepEqual(fixture.calls, []);
  });
}
