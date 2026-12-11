const test = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { randomUUID } = require("node:crypto");
const { mkdtemp, mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");

const resources = path.resolve(__dirname, "../build/runtime");
const contextManager = () => import("../src/context-manager.ts");
const runtime = () => import("../build/runtime/session.mjs");
const memoryModule = () =>
  import("../../music_agent_core/packages/music-domain/src/music-memory.ts");

async function temp(t, close) {
  const root = await mkdtemp(path.join(tmpdir(), "music-context-"));
  t.after(async () => {
    try {
      await close?.();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  return root;
}
const load = async (root, file = "desktop-chat.json") =>
  JSON.parse(await readFile(path.join(root, file), "utf8"));
const save = (root, file, value) =>
  writeFile(path.join(root, file), JSON.stringify(value));
const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const wireText = (message) =>
  typeof message.content === "string"
    ? message.content
    : (message.content?.map((part) => part.text ?? "").join("") ?? "");
const block = (text) => ({ type: "text", text });
const call = (id, name = "music_inspect", args = { view: "summary" }) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const assistant = (...content) => ({
  role: "assistant",
  content,
  model: "test",
  api: "openai-completions",
  provider: "desktop",
  stopReason: content.some((part) => part.type === "toolCall")
    ? "toolUse"
    : "stop",
  timestamp: 1,
});
const tool = (id, result, isError = false) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "music_inspect",
  content: [block(JSON.stringify(result))],
  isError,
  timestamp: 1,
});
const anchors = {
  invariants: "key=C_major | LOCKED_DO_NOT_MODIFY=lead@0-4",
  lockedScopes: [{ target: "lead", start_bar: 0, end_bar: 4 }],
};
const long = "音乐编曲🎵".repeat(130);
function historyTurns(count, large = false) {
  return Array.from({ length: count }, (_, n) => [
    user("历史意图 " + n),
    assistant(
      call("older-" + n, "music_inspect", {
        view: "summary",
        ...(large ? { details: [long, long] } : {}),
      }),
    ),
    tool("older-" + n, {
      status: "succeeded",
      revision: n,
      ...(large ? { details: long } : {}),
    }),
    assistant(block("历史回应 " + n)),
  ]).flat();
}

async function modelServer(t, handle) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks));
      const entry = {
        request,
        at: Date.now(),
        authorization: req.headers.authorization,
      };
      requests.push(entry);
      await handle(res, request, requests.length);
    } catch (error) {
      res.destroy(error);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    requests,
    config: {
      modelId: "test",
      baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
      apiKey: "fixture-token",
    },
  };
}

function stream(res) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  return {
    chunk(delta, stop = null, usage) {
      res.write(
        "data: " +
          JSON.stringify({
            choices: [{ index: 0, delta, finish_reason: stop }],
            ...(usage ? { usage } : {}),
          }) +
          "\n\n",
      );
    },
    finish() {
      res.end("data: [DONE]\n\n");
    },
  };
}
function answer(res, content, usage) {
  const out = stream(res);
  out.chunk({ role: "assistant", content }, "stop", usage);
  out.finish();
}
function invokeTool(res, id, name, args, usage) {
  const out = stream(res);
  out.chunk({
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  out.chunk({}, "tool_calls", usage);
  out.finish();
}
function fault(res, status, error, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ error }));
}

test("legacy history repairs only broken tool boundaries and switching models sanitizes a copy", async (t) => {
  const { loadChatHistory, sanitizeMessagesForRequest } =
    await contextManager();
  const root = await temp(t);
  const signed = assistant(
    { type: "thinking", thinking: "隐含思考", thinkingSignature: "signed" },
    { ...block("旧回应"), textSignature: "signed-text" },
  );
  const raw = [
    tool("orphan", { status: "succeeded" }),
    user("请求"),
    assistant(call("kept"), call("dangling")),
    tool("kept", { status: "succeeded" }),
    tool("unknown", { status: "succeeded" }),
    signed,
    assistant(block("补充")),
    user("后续"),
    assistant(call("unfinished")),
  ];
  await save(root, "desktop-chat.json", raw);
  const history = await loadChatHistory(path.join(root, "desktop-chat.json"));
  assert.equal(history.schemaVersion, 2);
  assert.deepEqual(history.messages, [
    raw[1],
    assistant(call("kept")),
    raw[3],
    signed,
    raw[6],
    raw[7],
  ]);
  assert.deepEqual(await load(root), history);
  const previous = { lastModelId: "test", lastProtocol: "openai-completions" };
  const same = sanitizeMessagesForRequest(
    history.messages,
    "test",
    "openai-chat",
    previous,
  );
  assert.deepEqual(same, history.messages);
  assert.notEqual(same[3], history.messages[3]);
  for (const [model, api] of [
    ["test", "anthropic-messages"],
    ["other", "openai-completions"],
  ]) {
    const changed = sanitizeMessagesForRequest(
      history.messages,
      model,
      api,
      previous,
    );
    assert.deepEqual(changed[3].content, [block("旧回应\n\n补充")]);
    assert.equal(changed[2].toolCallId, "kept");
    assert.equal(history.messages[3].content[0].thinkingSignature, "signed");
  }
});

test("tool compaction preserves diagnostics and the UTF-8 ceiling, with Chinese-aware usage estimates", async () => {
  const {
    slimToolResponse,
    TOOL_PAYLOAD_BYTES,
    estimateTokens,
    measuredInput,
    resolveModelLimits,
    contextUsage,
  } = await contextManager();
  const diagnostics = {
    status: "rejected",
    revision: 8,
    current_revision: 9,
    error_code: "locked_scope_violation",
    error_category: "precondition",
    retryable: false,
    recovery_hint: "核对工程",
    next_action: "避开副歌",
    locks: [{ target: "lead", start_bar: 0, end_bar: 4 }],
    loop_guard_triggered: true,
    steering_hint: { strategy: "询问用户" },
  };
  const large = {
    tracks: Array.from({ length: 100 }, (_, index) => ({
      track_id: "t" + index,
      name: long,
    })),
  };
  const slim = slimToolResponse("music_inspect", { ...large, ...diagnostics });
  assert.ok(Buffer.byteLength(JSON.stringify(slim)) <= TOOL_PAYLOAD_BYTES);
  for (const [key, value] of Object.entries(diagnostics))
    assert.deepEqual(slim[key], value);
  const oversized = slimToolResponse("music_inspect", {
    ...diagnostics,
    recovery_hint: '🎵"\\\t'.repeat(10000),
  });
  assert.ok(Buffer.byteLength(JSON.stringify(oversized)) <= TOOL_PAYLOAD_BYTES);
  assert.equal(oversized.diagnostics_truncated, true);
  assert.equal(oversized.error_code, diagnostics.error_code);
  assert.ok(
    estimateTokens("汉字编曲".repeat(100)) >
      3 * estimateTokens("abcd".repeat(100)),
  );
  assert.equal(
    measuredInput({ input: 300, cacheRead: 80, cacheWrite: 20 }),
    400,
  );
  assert.equal(measuredInput({ input: 0 }), undefined);
  assert.equal(measuredInput({ cacheRead: 120 }), 120);
  assert.ok(
    resolveModelLimits("claude-sonnet", "anthropic-messages").contextWindow >
      32000,
  );
  const limits = resolveModelLimits("custom", "openai-chat", {
    contextWindow: 10000,
    maxTokens: 2000,
  });
  assert.deepEqual(limits, { contextWindow: 10000, maxTokens: 2000 });
  assert.equal(contextUsage(6800, limits, null, 6400).percent, 80);
});

test("folding and summaries retain complete recent tool turns plus locks, intents and errors", async () => {
  const { compactHistory, foldOlderTurns, repairHistory, splitTurns } =
    await contextManager();
  const messages = historyTurns(6, true);
  messages.splice(
    2,
    1,
    tool(
      "older-0",
      { error_code: "stale_expected_revision", current_revision: 3 },
      true,
    ),
  );
  messages.push(user("未发送的暂停回合"));
  const folded = foldOlderTurns(messages, 3);
  assert.deepEqual(
    splitTurns(folded).slice(-4),
    splitTurns(messages).slice(-4),
  );
  assert.ok(JSON.stringify(folded).length < JSON.stringify(messages).length);
  assert.deepEqual(repairHistory(folded), folded);
  let called = 0;
  const compacted = await compactHistory(folded, null, anchors, 3, async () => {
    called++;
    throw Error("offline");
  });
  assert.equal(called, 1);
  assert.deepEqual(compacted.messages, splitTurns(messages).slice(-4).flat());
  assert.deepEqual(compacted.compaction.lockedScopes, anchors.lockedScopes);
  assert.equal(compacted.compaction.anchor, anchors.invariants);
  assert.ok(compacted.compaction.recentIntents.includes("历史意图 5"));
  assert.ok(
    compacted.compaction.recentErrors.some(
      (error) => error.error_code === "stale_expected_revision",
    ),
  );
  assert.match(compacted.compaction.summary, /历史意图 0/);
  const assisted = await compactHistory(
    messages,
    null,
    anchors,
    3,
    async () => "模型摘要",
  );
  assert.equal(assisted.compaction.summary, "模型摘要");
});

test("single-request retries roll back partial text and never rerun a completed write", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, request, number) => {
    if (number === 1)
      invokeTool(res, "created-once", "music_arrange", {
        action: "create_track",
        name: "单次写入",
        kind: "midi",
      });
    else if (number === 2) {
      stream(res).chunk({ role: "assistant", content: "陈旧输出" });
      res.end();
    } else if (number === 3)
      fault(res, 429, { message: "retry later" }, { "retry-after": "0.75" });
    else
      answer(res, "最终输出", {
        prompt_tokens: 180,
        completion_tokens: 10,
        prompt_tokens_details: { cached_tokens: 80 },
      });
  });
  let rendered = "";
  const events = [];
  const turnId = randomUUID();
  const answerText = await session.chat(
    "写入后重试请求",
    model.config,
    (delta) => {
      rendered += delta;
    },
    undefined,
    undefined,
    {
      turnId,
      onProgress(event) {
        events.push(event);
        if (event.type === "delta-reset")
          rendered = rendered.slice(0, event.textLength);
      },
    },
  );
  assert.equal(answerText, "最终输出");
  assert.equal(rendered, answerText);
  assert.ok(events.some((event) => event.type === "delta-reset"));
  assert.equal(events.filter((event) => event.phase === "retrying").length, 2);
  assert.equal(model.requests.length, 4);
  assert.ok(model.requests[3].at - model.requests[2].at >= 700);
  assert.ok(
    model.requests.every(
      (entry) => entry.authorization === "Bearer fixture-token",
    ),
  );
  assert.deepEqual(
    (await session.summary()).tracks.map((track) => track.name),
    ["单次写入"],
  );
  for (const entry of model.requests.slice(1)) {
    assert.equal(
      entry.request.messages.filter(
        (message) => message.tool_call_id === "created-once",
      ).length,
      1,
    );
    assert.match(JSON.stringify(entry.request.messages), /<music_invariants>/);
  }
  const history = await load(root);
  assert.equal(history.lastCommittedTurnId, turnId);
  assert.equal(
    await session.chat(
      "写入后重试请求",
      model.config,
      () => {},
      undefined,
      undefined,
      { turnId },
    ),
    answerText,
  );
  assert.equal(model.requests.length, 4);
  assert.equal(history.lastUsage.measuredTokens, 180);
  assert.ok(!JSON.stringify(history.messages).includes("陈旧输出"));
  assert.ok(!JSON.stringify(history.messages).includes("<music_invariants>"));
});

test("context overflow compacts earlier turns and resends the same current tool pair", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  await save(root, "desktop-chat.json", historyTurns(6));
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const events = [];
  const model = await modelServer(t, (res, request, number) => {
    if (number === 1)
      invokeTool(res, "current-inspect", "music_inspect", { view: "summary" });
    else if (number === 2)
      fault(res, 400, {
        code: "context_length_exceeded",
        message: "context window exceeded",
      });
    else answer(res, "压缩后继续");
  });
  assert.equal(
    await session.chat(
      "当前请求",
      model.config,
      () => {},
      undefined,
      undefined,
      {
        onProgress: (event) => events.push(event),
      },
    ),
    "压缩后继续",
  );
  assert.equal(model.requests.length, 3);
  assert.ok(events.some((event) => event.phase === "compacting"));
  const retry = model.requests[2].request.messages;
  assert.equal(
    retry.filter((message) => message.tool_call_id === "current-inspect")
      .length,
    1,
  );
  assert.match(JSON.stringify(retry), /<compaction_summary>/);
  assert.match(JSON.stringify(retry), /<project_snapshot>/);
  const history = await load(root);
  assert.equal(history.messages.filter((msg) => msg.role === "user").length, 3);
  assert.equal(history.compaction.count, 1);
  assert.match(history.compaction.anchor, /key=/);
  assert.equal(session.getSyncState().contextUsage.compactedCount, 1);
});

test("measured usage triggers automatic compaction and summary errors fall back locally", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  await save(root, "desktop-chat.json", historyTurns(6));
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, request, number) => {
    if (number === 1)
      invokeTool(
        res,
        "for-budget",
        "music_inspect",
        { view: "summary" },
        {
          prompt_tokens: 16000,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 9000 },
        },
      );
    else if (!request.tools?.length)
      fault(res, 503, { message: "summary unavailable" });
    else answer(res, "预算已更新");
  });
  await session.chat(
    "检查用量",
    { ...model.config, contextWindow: 18000, maxTokens: 1000 },
    () => {},
  );
  assert.equal(model.requests.length, 3);
  assert.ok(!model.requests[1].request.tools?.length);
  assert.equal(
    model.requests[2].request.messages.filter(
      (message) => message.tool_call_id === "for-budget",
    ).length,
    1,
  );
  const history = await load(root);
  assert.equal(history.compaction.count, 1);
  assert.match(history.compaction.summary, /历史意图/);
  assert.equal(history.lastUsage.measuredTokens, undefined);
  assert.equal(history.lastUsage.contextWindow, 18000);
  assert.ok(history.lastUsage.estimatedTokens > 1000);
});

test("offline compact keeps manual edits, while committed watermark reconciliation survives restart", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  await save(root, "desktop-chat.json", historyTurns(5));
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const added = await session.add("待同步", "gm.piano");
  await session.appendNote(added.addedTrack, 60, 0, 1, 90, added.revision);
  const pending = await load(root, "pending-manual-edits.json");
  assert.equal(pending.edits.length, 2);
  assert.equal(pending.lastIssuedSeq, 2);
  assert.match(await session.command("/compact"), /已压缩/);
  assert.deepEqual(
    (await load(root)).messages
      .filter((msg) => msg.role === "user")
      .map((msg) => msg.content),
    ["历史意图 2", "历史意图 3", "历史意图 4"],
  );
  assert.deepEqual(await load(root, "pending-manual-edits.json"), pending);
  await session.close();
  session = await openTask(root, resources, process.execPath);
  assert.deepEqual(session.getSyncState().pendingManualEdits, pending.edits);
  const model = await modelServer(t, (res) => answer(res, "已接收"));
  const turnId = randomUUID();
  await session.chat("同步", model.config, () => {}, undefined, undefined, {
    turnId,
  });
  const snapshot = model.requests[0].request.messages.find((msg) =>
    wireText(msg).startsWith("当前工程状态"),
  );
  assert.deepEqual(
    JSON.parse(wireText(snapshot).split("\n")[1]).manualEdits,
    pending.edits,
  );
  const history = await load(root);
  assert.equal(history.lastCommittedTurnId, turnId);
  assert.equal(history.lastAckedEditSeq, 2);
  assert.deepEqual(await load(root, "pending-manual-edits.json"), {
    lastIssuedSeq: 2,
    lastAckedSeq: 2,
    edits: [],
  });
  await session.close();
  // Crash between the history rename and the pending-edit acknowledgement.
  await save(root, "pending-manual-edits.json", pending);
  session = await openTask(root, resources, process.execPath);
  assert.deepEqual(session.getSyncState().pendingManualEdits, []);
  assert.equal(session.getSyncState().lastTurnOutcome.text, "已接收");
  assert.equal((await load(root, "pending-manual-edits.json")).lastAckedSeq, 2);
  await session.addAudio("新编辑");
  assert.equal((await load(root, "pending-manual-edits.json")).edits[0].seq, 3);
});

test("cancelling an active turn fences new tools and commits an in-flight write result once", async (t) => {
  let chats;
  const root = await temp(t, () => chats?.close());
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let start, release;
  const started = new Promise((resolve) => {
    start = resolve;
  });
  const held = new Promise((resolve) => {
    release = resolve;
  });
  let dispatches = 0;
  chats = await createDesktopChat(
    root,
    resources,
    process.execPath,
    async () => {
      dispatches++;
      start();
      await held;
      return { status: "succeeded", revision: 2, track_id: "settled-track" };
    },
    async () => ({ revision: 1 }),
    async () => anchors,
  );
  const model = await modelServer(t, (res) => {
    const out = stream(res);
    out.chunk({
      role: "assistant",
      content: "部分文字",
      tool_calls: [0, 1].map((index) => ({
        index,
        id: "settle-" + index,
        type: "function",
        function: {
          name: "music_arrange",
          arguments: JSON.stringify({
            action: "create_track",
            name: "settle-" + index,
            kind: "midi",
          }),
        },
      })),
    });
    out.chunk({}, "tool_calls");
    out.finish();
  });
  const controller = new AbortController();
  const turnId = randomUUID();
  const turn = chats.prompt(
    "停在第一个工具",
    model.config,
    () => {},
    undefined,
    undefined,
    { turnId, signal: controller.signal },
  );
  await started;
  chats.cancel(randomUUID());
  assert.equal(chats.syncState().lastCommittedTurnId, undefined);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(chats.syncState().lastCommittedTurnId, undefined);
  release();
  assert.deepEqual(await turn, { paused: true });
  assert.equal(dispatches, 1);
  assert.equal(model.requests.length, 1);
  const history = await load(root);
  assert.equal(history.lastCommittedTurnId, turnId);
  assert.equal(history.lastTurnOutcome.status, "aborted");
  assert.match(history.lastTurnOutcome.text, /部分文字/);
  assert.deepEqual(
    history.messages
      .filter((message) => message.role === "toolResult")
      .map((message) => message.toolCallId),
    ["settle-0"],
  );
  assert.match(JSON.stringify(history.messages), /settled-track/);
  assert.doesNotMatch(JSON.stringify(history.messages), /settle-1/);
  const queuedId = randomUUID();
  assert.deepEqual(
    await chats.prompt(
      "排队时已取消",
      model.config,
      () => {},
      undefined,
      undefined,
      { turnId: queuedId, signal: AbortSignal.abort() },
    ),
    { paused: true },
  );
  assert.equal((await load(root)).lastCommittedTurnId, queuedId);
  assert.equal(model.requests.length, 1);
});

test("an uncertain write blocks context-overflow retry and is committed with a resume action", async (t) => {
  let chats;
  const root = await temp(t, () => chats?.close());
  await save(root, "desktop-chat.json", historyTurns(5));
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let writes = 0;
  chats = await createDesktopChat(
    root,
    resources,
    process.execPath,
    async () => {
      writes++;
      return {
        status: "uncertain",
        revision: 1,
        error_code: "write_outcome_uncertain",
        retryable: false,
      };
    },
    async () => ({ revision: 1 }),
    async () => anchors,
  );
  const model = await modelServer(t, (res, request, number) => {
    if (number === 1)
      invokeTool(res, "uncertain", "music_arrange", {
        action: "create_track",
        kind: "midi",
        name: "未确认",
      });
    else
      fault(res, 400, {
        code: "context_length_exceeded",
        message: "context window exceeded",
      });
  });
  const events = [];
  await assert.rejects(
    chats.prompt("等待恢复", model.config, () => {}, undefined, undefined, {
      onProgress: (event) => events.push(event),
    }),
    { code: "context_length_exceeded", resume: true },
  );
  assert.equal(writes, 1);
  assert.equal(model.requests.length, 2);
  assert.equal(events.at(-1).failure.resume, true);
  assert.equal((await load(root)).lastTurnOutcome.status, "failed");
});

test("cold startup reattaches recovery memory before writes and sends full locked-scope diagnostics", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  const { openTask } = await runtime();
  const { MusicInvariantsMemory } = await memoryModule();
  const file = path.join(root, "music_invariants.json");
  const tools = [];
  session = await openTask(root, resources, process.execPath);
  const state = await session.add("保持锁定", "gm.piano");
  const track = state.addedTrack;
  await session.close();
  const memory = await MusicInvariantsMemory.loadFromFile(file);
  const oldSession = memory.snapshot().session_id;
  memory.setSections([{ id: "verse", name: "主歌", start_bar: 0, end_bar: 4 }]);
  memory.registerTrackRole(track, "custom-lead");
  memory.lockScope({
    target: track,
    start_bar: 0,
    end_bar: 4,
    reason: "已验收",
  });
  memory.setRecoveryRequired(true);
  await memory.saveToFile(file);
  session = await openTask(
    root,
    resources,
    process.execPath,
    undefined,
    undefined,
    (event) => tools.push(event),
  );
  const resumed = (await MusicInvariantsMemory.loadFromFile(file)).snapshot();
  assert.ok(!resumed.recovery_required);
  assert.notEqual(resumed.session_id, oldSession);
  assert.equal(resumed.track_roles[track], "custom-lead");
  assert.equal(resumed.sections[0].name, "主歌");

  const model = await modelServer(t, (res, request, number) => {
    if (number === 1)
      invokeTool(res, "locked", "music_batch", {
        steps: [
          {
            tool: "music_arrange",
            args: {
              action: "edit_midi",
              track_id: track,
              notes: [{ pitch: 60, start: 0, length: 1, velocity: 90 }],
            },
          },
        ],
      });
    else answer(res, "已核对锁定");
  });
  await session.chat("检查锁定", model.config, () => {});
  const toolResult = model.requests[1].request.messages.find(
    (message) => message.tool_call_id === "locked",
  );
  const body = JSON.parse(wireText(toolResult));
  assert.equal(body.error_code, "locked_scope_violation");
  assert.equal(body.error_category, "precondition");
  assert.equal(body.locks[0].target, track);
  assert.ok(body.recovery_hint && body.next_action);
  assert.equal(tools.at(-1).phase, "error");
  assert.equal(tools.at(-1).errorCode, "locked_scope_violation");
  const free = await session.add("可编辑", "gm.piano");
  await session.appendNote(free.addedTrack, 64, 20, 1, 90, free.revision);
  assert.equal(
    (await session.summary()).tracks.find(
      (item) => item.track_id === free.addedTrack,
    ).note_count,
    1,
  );
});

test("DAW locks persist and guard model edits while live blueprint invariants reach the DAW", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  const { openTask } = await runtime();
  const pushed = [];
  const open = () => openTask(root, resources, process.execPath,
    undefined, undefined, undefined, (state) => pushed.push(state));
  session = await open();
  const { addedTrack: track } = await session.add("Bass", "gm.acoustic_bass");
  const edit = {
    action: "edit_midi", track_id: track,
    notes: [{ pitch: 48, start: 1, length: 1, velocity: 90 }],
  };
  const model = await modelServer(t, (res, _request, number) => {
    if (number === 1) invokeTool(res, "blueprint", "music_style", {
      action: "blueprint", style_id: "pop_ballad", form_id: "pop_standard", key: "D",
    });
    else if (number === 3) invokeTool(res, "blocked", "music_arrange", edit);
    else if (number === 5) invokeTool(res, "allowed", "music_arrange", edit);
    else answer(res, "已检查");
  });
  await session.chat("制定曲式", model.config, () => {});
  const before = session.getSyncState();
  const { invariants } = before;
  assert.equal(invariants.key, "D");
  assert.equal(invariants.mode, "major");
  assert.equal(invariants.activeStyleId, "pop_ballad");
  assert.equal(invariants.activeFormId, "pop_standard");
  assert.equal(invariants.songStage, "blueprint_loaded");
  assert.equal(invariants.trackRoles[track], "bass");
  assert.ok(invariants.sections.some(({ name, start_bar, end_bar }) => name && start_bar === 0 && end_bar > 0));
  assert.ok(pushed.some((state) => state.invariants.sections.length && state.invariants.key === "D"));

  await assert.rejects(session.lockScope({ target: "missing", start_bar: 0, end_bar: 1 }), /音轨不存在/);
  const lock = await session.lockScope({ target: track, start_bar: 0.25, end_bar: 1, reason: "保留贝斯" });
  assert.deepEqual(session.getSyncState().invariants.lockedScopes, [lock]);
  assert.deepEqual(pushed.at(-1).invariants.lockedScopes, [lock]);
  assert.equal(pushed.at(-1).revision, before.revision);
  assert.match(pushed.at(-1).pendingManualEdits.at(-1).summary, /lockScope.*保留贝斯/);
  assert.deepEqual((await load(root, "music_invariants.json")).locked_scopes, [lock]);

  await session.close();
  session = await open();
  assert.deepEqual(session.getSyncState().invariants.lockedScopes, [lock]);
  await session.chat("尝试修改锁区", model.config, () => {});
  const requestText = model.requests[2].request.messages.map(wireText).join("\n");
  assert.match(requestText, /LOCKED_DO_NOT_MODIFY/);
  assert.match(requestText, /lockScope.*保留贝斯/);
  const resultOf = (requestIndex, id) => JSON.parse(wireText(model.requests[requestIndex].request.messages
    .find((message) => message.tool_call_id === id)));
  assert.equal(resultOf(3, "blocked").error_code, "locked_scope_violation");
  assert.equal(resultOf(3, "blocked").locks[0].scope_id, lock.scope_id);
  assert.equal((await session.summary()).tracks[0].note_count, 0);

  assert.equal(await session.unlockScope(lock.scope_id), true);
  assert.equal(await session.unlockScope(lock.scope_id), false);
  assert.deepEqual(pushed.at(-1).invariants.lockedScopes, []);
  assert.match(pushed.at(-1).pendingManualEdits.at(-1).summary, /^unlockScope/);
  assert.deepEqual((await load(root, "music_invariants.json")).locked_scopes, []);
  await session.close();
  session = await open();
  assert.deepEqual(session.getSyncState().invariants.lockedScopes, []);
  await session.chat("修改已解锁的贝斯", model.config, () => {});
  assert.equal(resultOf(5, "allowed").status, "succeeded");
  assert.equal((await session.summary()).tracks[0].note_count, 1);
});

test("staged fork migrates edit watermarks, memory and audio sources with fresh identity", async (t) => {
  const root = await temp(t);
  const { migrateForkContext } = await runtime();
  const { MusicInvariantsMemory } = await memoryModule();
  const source = path.join(root, randomUUID());
  const taskId = randomUUID();
  const staging = path.join(root, ".staging");
  const fromRef = "projects/original";
  const toRef = "projects/forked";
  await mkdir(path.join(source, "references"), { recursive: true });
  await mkdir(path.join(source, fromRef, "artifacts"), { recursive: true });
  await mkdir(path.join(staging, toRef), { recursive: true });
  const memory = new MusicInvariantsMemory();
  memory.resumeSession("old-session", 7);
  memory.updateTimeline({ bpm: 93, key: "D", mode: "minor", total_bars: 12 });
  memory.setSections([{ id: "theme", name: "主题", start_bar: 0, end_bar: 4 }]);
  memory.registerTrackRole("t1", "melody");
  memory.lockScope({ target: "t1", start_bar: 0, end_bar: 4 });
  memory.setCalibrationEvidence({
    session_id: "old-session",
    revision: 7,
    policy_id: "policy",
    binding_fingerprint: "fingerprint",
  });
  memory.recordEvidence("audit", 7);
  memory.recordEvidence("export", 7);
  await memory.saveToFile(path.join(source, "music_invariants.json"));
  const pending = {
    lastIssuedSeq: 4,
    lastAckedSeq: 3,
    edits: [{ seq: 4, revision: 7, summary: "手动编辑", timestamp: 1 }],
  };
  await save(source, "pending-manual-edits.json", pending);
  await writeFile(
    path.join(source, "references", "reference.wav"),
    "reference",
  );
  await writeFile(
    path.join(source, fromRef, "artifacts", "render.wav"),
    "artifact",
  );
  const readings = [
    { kind: "reference", reference_path: "ref://workspace_refs/reference.wav" },
    {
      kind: "artifact",
      project_ref: fromRef,
      artifact: "artifacts/render.wav",
    },
  ].map((source_locator, index) => {
    const sha256 = String(index).repeat(64);
    return {
      source_locator,
      sha256,
      audio_id: sha256.slice(0, 16),
      reading_key: sha256 + ":test",
      source_ref: "sample",
      report: { report_kind: "audio_reading" },
      updated_at: "2026-01-01",
      user_overrides: { bpm: 93, updated_at: "2026-01-01" },
    };
  });
  await save(source, "audio_readings.json", {
    schema_version: 2,
    task_id: path.basename(source),
    readings,
  });
  await migrateForkContext(source, staging, fromRef, toRef, taskId);
  const fork = (
    await MusicInvariantsMemory.loadFromFile(
      path.join(staging, "music_invariants.json"),
    )
  ).snapshot();
  for (const field of [
    "session_id",
    "calibration_evidence",
    "audit_revision",
    "export_revision",
  ])
    assert.equal(fork[field], undefined);
  for (const field of [
    "locked_scopes",
    "sections",
    "track_roles",
    "bpm",
    "key",
    "mode",
  ])
    assert.deepEqual(fork[field], memory.snapshot()[field]);
  assert.deepEqual(await load(staging, "pending-manual-edits.json"), pending);
  const forkReadings = await load(staging, "audio_readings.json");
  assert.equal(forkReadings.task_id, taskId);
  assert.deepEqual(forkReadings.readings[0], readings[0]);
  assert.equal(forkReadings.readings[1].source_locator.project_ref, toRef);
  assert.equal(
    await readFile(path.join(staging, "references/reference.wav"), "utf8"),
    "reference",
  );
  assert.equal(
    await readFile(path.join(staging, toRef, "artifacts/render.wav"), "utf8"),
    "artifact",
  );
});

test("the bundled stream preserves iteration and result across sync throws and stream deadlines", async () => {
  const { createRequestStream } =
    await import("../build/runtime/pi-worker.mjs");
  const { emptyHistory } = await contextManager();
  const message = {
    history: emptyHistory(),
    config: { modelId: "test" },
    state: { revision: 1 },
    manualEdits: [],
    anchors,
  };
  const limits = { contextWindow: 32768, maxTokens: 4096 };
  const model = {
    id: "test",
    provider: "desktop",
    api: "openai-completions",
    ...limits,
  };
  const context = {
    messages: [
      { role: "system", content: "desktop prompt", timestamp: 0 },
      user("prompt"),
    ],
  };
  const finished = {
    ...assistant(block("ok")),
    usage: { input: 2, cacheRead: 3, cacheWrite: 4 },
  };
  const verifySuccess = async () => {
    let attempts = 0;
    const wrapped = createRequestStream(
      (receivedModel, payload, options) => {
        assert.equal(options.apiKey, "stream-auth");
        assert.equal(receivedModel, model);
        assert.equal(payload.messages[0].role, "system");
        if (++attempts === 1)
          throw Object.assign(Error("network"), { status: 408 });
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "done", message: finished, reason: "stop" };
          },
          async result() {
            return finished;
          },
        };
      },
      message,
      limits,
      { firstByteMs: 30, idleMs: 30 },
    );
    const stream = wrapped.streamFn(model, context, { apiKey: "stream-auth" });
    const events = [];
    for await (const event of stream) events.push(event.type);
    assert.deepEqual(events, ["done"]);
    assert.equal((await stream.result()).content[0].text, "ok");
    assert.equal(attempts, 2);
    assert.equal(wrapped.terminal().usage.measuredTokens, 9);
  };
  const verifyDeadline = async (partial) => {
    const signals = [];
    const wrapped = createRequestStream(
      (receivedModel, payload, options) => {
        signals.push(options.signal);
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: "start", partial: finished };
            if (partial)
              yield { type: "text_delta", delta: "partial", partial: finished };
            await new Promise(() => {});
          },
          result() {
            return Promise.resolve(finished);
          },
        };
      },
      message,
      limits,
      { firstByteMs: 20, idleMs: 20 },
    );
    const stream = wrapped.streamFn(model, context, { apiKey: "stream-auth" });
    const events = [];
    for await (const event of stream) events.push(event.type);
    assert.equal(events.filter((kind) => kind === "start").length, 1);
    assert.equal(events.at(-1), "error");
    assert.equal((await stream.result()).stopReason, "error");
    assert.equal(
      wrapped.terminal().failure.code,
      partial ? "model_idle_timeout" : "model_ttfb_timeout",
    );
    assert.equal(signals.length, 3);
    assert.ok(signals.every((signal) => signal.aborted));
  };
  await Promise.all([
    verifySuccess(),
    verifyDeadline(false),
    verifyDeadline(true),
  ]);
});
