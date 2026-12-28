const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { wireText, stream, answer, invokeTool, fault } = require("./fixtures/model-response.cjs");
const {
  resources,
  contextManager,
  runtime,
  memoryModule,
  temp,
  load,
  save,
  isSnapshot,
  currentSnapshot,
  currentDirectives,
  user,
  block,
  call,
  assistant,
  tool,
  anchors,
  historyTurns,
  modelServer,
  continuationFixture,
} = require("./fixtures/context-lifecycle.cjs");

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
  const finalRevision = (await session.summary()).revision;
  for (const entry of model.requests.slice(1)) {
    assert.equal(
      entry.request.messages.filter(
        (message) => message.tool_call_id === "created-once",
      ).length,
      1,
    );
    const context = currentSnapshot(entry.request.messages);
    const snapshot = JSON.parse(context.split("\n")[1]);
    assert.ok(snapshot.revision < finalRevision);
    assert.equal(context, currentSnapshot(model.requests[0].request.messages));
    assert.equal(JSON.parse(wireText(entry.request.messages.find(m => m.tool_call_id === "created-once"))).revision, finalRevision);
    assert.match(currentDirectives(entry.request.messages), /<music_invariants>/);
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

test("overflow from a current tool result shrinks the request without repeating the tool or changing saved evidence", async t => {
  let chat;
  const root = await temp(t, () => chat?.close());
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let calls = 0;
  chat = await createDesktopChat(root, resources, process.execPath, async () => {
    calls++;
    return { status: "succeeded", revision: 6, tracks: Array.from({ length: 22 }, (_, i) =>
      ({ track_id: "track-" + i, name: "长轨道名".repeat(25) })) };
  }, async () => ({ revision: 6 }), async () => anchors);
  let limit;
  const model = await modelServer(t, (res, body, n) => {
    const bytes = Buffer.byteLength(JSON.stringify(body));
    if (n === 1) {
      limit = bytes + 1500;
      invokeTool(res, "big-inspect", "music_inspect", { view: "summary" });
    } else if (bytes > limit) fault(res, 400, { message: "context_length_exceeded" });
    else answer(res, "已读取");
  });
  assert.equal(await chat.prompt("检查工程", model.config, () => {}), "已读取");
  assert.equal(calls, 1);
  assert.equal(model.requests.length, 3);
  const result = i => {
    const messages = model.requests[i].request.messages;
    assert.equal(messages.filter(m => m.tool_calls?.some(c => c.id === "big-inspect")).length, 1);
    return JSON.parse(wireText(messages.find(m => m.tool_call_id === "big-inspect")));
  };
  const full = result(1), short = result(2);
  assert.equal(short.payload_truncated, true);
  assert.equal(short.revision, full.revision);
  assert.equal(short.status, "succeeded");
  assert.deepEqual(JSON.parse(wireText((await load(root)).messages.find(m => m.toolCallId === "big-inspect"))), full);
});

test("irreducible context overflow fails once with recovery guidance", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, res => fault(res, 400, { message: "context_length_exceeded" }));
  await assert.rejects(task.chat("只用这轮对话", model.config, () => {}),
    { code: "context_length_exceeded", message: /缩小查询.*上下文更长的模型/ });
  assert.equal(model.requests.length, 1);
});

test("chat recovers a clips error, overflows during the next tool loop and sends turn three with both receipts", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const large = "音".repeat(40000);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 2) return invokeTool(res, "corrected", "music_inspect", { view: "summary" });
    if (n === 3 || n >= 5) return answer(res, "已核对");
    const out = stream(res);
    out.chunk({ role: "assistant", reasoning_content: n === 1 ? "首轮推理" : large });
    out.chunk({ tool_calls: [{ index: 0, id: n === 1 ? "bad" : "overflow", type: "function",
      function: { name: "music_inspect", arguments: JSON.stringify({ view: n === 1 ? "clips" : "summary" }) } }] });
    out.chunk({}, "tool_calls");
    out.finish();
  });
  const chat = text => task.chat(text, { ...model.config, contextWindow: 32768, maxTokens: 4096 }, () => {});
  assert.equal(await chat("先检查工程"), "已核对");
  const live = model.requests[1].request.messages;
  assert.equal(live.find(m => m.tool_calls)?.reasoning_content, "首轮推理");
  assert.equal(JSON.parse(wireText(live.find(m => m.tool_call_id === "bad"))).error_code, "track_id_required");
  await assert.rejects(chat("再检查一次"), { code: "context_length_exceeded" });
  const prior = await load(root);
  assert.equal(prior.messages.find(m => m.toolCallId === "bad").isError, true);
  assert.ok(prior.messages.some(m => m.content?.some?.(part => part.thinking === large)));
  assert.equal(await chat("继续检查"), "已核对");
  assert.equal(model.requests.length, 5);
  for (const { request } of model.requests.slice(3)) assert.ok(request.messages.every(m => !m.reasoning_content));
  const replay = model.requests[4].request.messages;
  assert.deepEqual(replay.filter(m => m.role === "tool").map(m => m.tool_call_id), ["bad", "corrected", "overflow"]);
  const saved = await load(root);
  assert.equal(saved.compaction, null);
  assert.deepEqual(saved.messages.slice(0, prior.messages.length), prior.messages);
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
  assert.equal(retry.map(wireText).filter(isSnapshot).length, 1);
  const history = await load(root);
  assert.equal(history.messages.filter((msg) => msg.role === "user").length, 3);
  assert.equal(history.compaction.count, 1);
  assert.match(history.compaction.anchor, /key=/);
  assert.equal(session.getSyncState().contextUsage.compactedCount, 1);
});

test("manual retry reuses the matching failed turn's evidence without marking later requests as retries", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  session = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, request, n) => {
    if (n === 1) invokeTool(res, "checked", "music_inspect", { view: "summary" });
    else if (n === 2) fault(res, 400, { message: "fixture failure" });
    else answer(res, "已核对");
  });
  const ask = text => session.chat(text, model.config, () => {});
  await assert.rejects(ask("检查速度"));
  // A different request after the failure must not inherit the retry instruction.
  const saved = await load(root);
  await ask("检查节拍");
  assert.doesNotMatch(model.requests.at(-1).request.messages.map(wireText).join("\n"), /上次相同请求未完成/);
  await session.close();
  await save(root, "desktop-chat.json", saved);
  session = await (await runtime()).openTask(root, resources, process.execPath);
  await ask("检查速度");
  const retried = model.requests.at(-1).request.messages;
  const tail = wireText(retried.at(-1));
  assert.match(tail, /^检查速度\n\n本轮指令（来自编辑器）/);
  assert.match(tail, /上次相同请求未完成/);
  assert.doesNotMatch(retried.slice(0, -1).map(wireText).join("\n"), /本轮指令（来自编辑器）|上次相同请求未完成/);
  assert.equal(retried.filter(m => m.tool_call_id === "checked").length, 1);
  await ask("检查速度");
  const replay = model.requests.at(-1).request.messages;
  assert.doesNotMatch(replay.map(wireText).join("\n"), /上次相同请求未完成/);
  assert.equal(replay.filter(m => m.role === "user" && wireText(m) === "检查速度").length, 2);
});

test("retry after a first-response timeout folds older tool data on the wire while preserving recent evidence", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const messages = historyTurns(5, true);
  const prompt = "报告工程速度";
  messages.push(user(prompt), assistant(call("verified-tempo")), tool("verified-tempo", { revision: 1, bpm: 97 }));
  await save(root, "desktop-chat.json", { ...(await contextManager()).emptyHistory(), messages,
    lastTurnOutcome: { status: "failed", text: "", failure: { code: "model_ttfb_timeout", retryable: true, message: "timeout" } } });
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const migrated = (await load(root)).messages;
  const ids = migrated.filter(m => m.role === "user").map(m => m.turnId);
  assert.ok(ids.every(Boolean));
  assert.equal(new Set(ids).size, 6);
  assert.deepEqual(migrated.map(({ turnId, ...entry }) => entry), messages);
  const model = await modelServer(t, (res, _body, n) => n === 1
    ? invokeTool(res, "remaining-query", "music_project", { action: "checkpoint_list" })
    : answer(res, "收到"));
  await task.chat(prompt, { ...model.config, modelId: "gpt-6.2-sol" }, () => {});
  assert.deepEqual(model.requests.map(r => r.request.reasoning_effort), [undefined, "low"]);
  const wire = model.requests[0].request.messages;
  assert.ok(wireText(wire.find(m => m.tool_call_id === "older-0")).length < 230);
  assert.deepEqual(JSON.parse(wireText(wire.find(m => m.tool_call_id === "verified-tempo"))), { revision: 1, bpm: 97 });
  assert.equal(wireText(wire.find(m => m.tool_call_id === "older-4")), wireText(messages.find(m => m.toolCallId === "older-4")));
  assert.deepEqual((await load(root)).messages.slice(0, messages.length), migrated);
});

test("live model finishes a retried read request with oversized synthetic history", {
  skip: process.env.MUSIC_LIVE_RETRY !== "1",
}, async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const before = await session.summary();
  await session.close();
  const { emptyHistory } = await contextManager();
  const { modelConnection } = require("../dist/model-connection.js");
  const { config } = await modelConnection(require("node:os").homedir(), process.env.MUSIC_TEST_MODEL_PROFILE || root).current();
  const prompt = "请报告工程速度，并用 music_project 的 checkpoint_list 查询检查点数量。只读，不修改工程。";
  const history = historyTurns(4);
  history[2] = tool("older-0", { revision: 1, tracks: [{ track_id: "fixture", notes: Array.from(
    { length: 2100 }, (_, start) => ({ start, pitch: 61, velocity: 70 }),
  ) }] });
  history.push(user(prompt), assistant(call("known-tempo")), tool("known-tempo", {
    status: "succeeded", revision: before.revision, timeline: { bpm: before.timeline.bpm },
  }));
  await save(root, "desktop-chat.json", {
    ...emptyHistory(), messages: history, lastTurnOutcome: { status: "failed", text: "",
      failure: { code: "model_ttfb_timeout", message: "fixture timeout", retryable: true } },
  });
  session = await openTask(root, resources, process.execPath);
  const resumedState = await session.summary(); // Reopening creates a new engine session.
  const start = Date.now();
  const reply = await session.chat(prompt, config, () => {}, undefined, undefined, { signal: AbortSignal.timeout(240000) });
  const saved = await load(root);
  const current = saved.messages.slice(saved.messages.findLastIndex(m => m.role === "user") + 1);
  const calls = current.flatMap(m => m.role === "assistant" ? m.content.filter(c => c.type === "toolCall") : []);
  const list = calls.find(c => c.name === "music_project" && c.arguments.action === "checkpoint_list");
  assert.ok(list);
  const result = current.find(m => m.role === "toolResult" && m.toolCallId === list.id && !m.isError);
  assert.ok(result);
  const { isReadOnlyMusicTool } = await import("../../music_agent_core/packages/pi-core/src/tool-read-policy.ts");
  assert.ok(calls.every(c => isReadOnlyMusicTool(c.name, c.arguments)));
  assert.equal(saved.lastTurnOutcome.status, "completed");
  assert.equal(typeof reply, "string");
  assert.ok(reply.includes(String(resumedState.timeline.bpm)));
  assert.equal((await session.summary()).revision, resumedState.revision);
  t.diagnostic(`${config.modelId}, ${((Date.now() - start) / 1000).toFixed(1)}s, ${calls.map(c => c.name + "." + (c.arguments.action ?? c.arguments.view)).join(", ")}`);
});

test("turn-start summary errors fall back locally before the first tool call", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  const messages = historyTurns(6);
  messages[3] = assistant(block("旧".repeat(31000)));
  await save(root, "desktop-chat.json", messages);
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, request, number) => {
    if (!request.tools?.length) fault(res, 503, { message: "summary unavailable" });
    else if (number === 2)
      invokeTool(
        res,
        "for-budget",
        "music_inspect",
        { view: "summary" },
        {
          prompt_tokens: 21000,
          completion_tokens: 40,
          prompt_tokens_details: { cached_tokens: 9000 },
        },
      );
    else answer(res, "预算已更新");
  });
  await session.chat(
    "检查用量",
    { ...model.config, contextWindow: 34000, maxTokens: 1000 },
    () => {},
  );
  assert.equal(model.requests.length, 3);
  assert.ok(!model.requests[0].request.tools?.length);
  const summaryPrompt = model.requests[0].request.messages.map(wireText).join("\n");
  for (const section of ["用户偏好与禁忌", "已确认的创作决定及原因", "待试听或待确认事项"])
    assert.ok(summaryPrompt.includes(section));
  assert.match(summaryPrompt, /用户改口时替换旧决定/);
  assert.match(summaryPrompt, /区分用户确认与助手建议/);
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
  assert.equal(history.lastUsage.contextWindow, 34000);
  assert.ok(history.lastUsage.estimatedTokens > 1000);
});

test("offline compact keeps manual edits, while committed watermark reconciliation survives restart", async (t) => {
  let session;
  const base = await temp(t, () => session?.close());
  const root = path.join(base, randomUUID());
  await mkdir(root);
  await save(root, "desktop-chat.json", historyTurns(5));
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const added = await session.add("待同步", "gm.piano");
  await session.appendNote(added.addedTrack, 60, 0, 1, 90, added.revision);
  const threadId = session.getSyncState().threadId;
  const historyPath = path.join(root, "threads", threadId);
  const pending = await load(root, "pending-manual-edits.json");
  assert.equal(pending.edits.length, 2);
  assert.equal(pending.headSeq, 2);
  assert.match(await session.command("/compact"), /已压缩/);
  assert.deepEqual(
    (await load(historyPath)).messages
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
    isSnapshot(wireText(msg)),
  );
  assert.doesNotMatch(wireText(snapshot), /<project_snapshot>|<manual_edits>/);
  assert.equal(wireText(snapshot).split(JSON.stringify(pending.edits)).length - 1, 1);
  assert.equal(wireText(snapshot).split('"tracks":').length - 1, 1);
  assert.deepEqual(
    JSON.parse(wireText(snapshot).split("\n")[1]).manualEdits,
    pending.edits,
  );
  const history = await load(historyPath);
  assert.equal(history.lastCommittedTurnId, turnId);
  assert.equal(history.lastAckedEditSeq, 2);
  assert.deepEqual(await load(root, "pending-manual-edits.json"), {
    version: 1, headSeq: 2, floorSeq: 0, baselineGeneration: 0,
    edits: pending.edits, watermarks: { [threadId]: { ackedSeq: 2, baselineGeneration: 0 } },
  });
  await session.close();
  // Crash between the history rename and the pending-edit acknowledgement.
  await save(root, "pending-manual-edits.json", pending);
  session = await openTask(root, resources, process.execPath);
  assert.deepEqual(session.getSyncState().pendingManualEdits, []);
  assert.equal(session.getSyncState().lastTurnOutcome.text, "已接收");
  assert.equal((await load(root, "pending-manual-edits.json")).watermarks[threadId].ackedSeq, 2);
  await session.addAudio("新编辑");
  assert.equal((await load(root, "pending-manual-edits.json")).edits.at(-1).seq, 3);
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
  const edits = [];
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
    revision => edits.push(revision),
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
  assert.deepEqual(edits, []);
  assert.equal(model.requests.length, 2);
  assert.equal(events.at(-1).failure.resume, true);
  const { lastTurnOutcome } = await load(root);
  assert.equal(lastTurnOutcome.status, "failed");
  assert.equal(lastTurnOutcome.writeState, "uncertain");
  assert.equal(lastTurnOutcome.confirmedRevision, undefined);
  assert.equal(lastTurnOutcome.failure.phase, "headers");
  assert.equal(lastTurnOutcome.failure.attempts, 1);
  assert.match(lastTurnOutcome.failure.message, /写入结果待核对/);
  assert.equal(lastTurnOutcome.activity.tools[0].needsReview, true);
  assert.equal(lastTurnOutcome.activity.tools[0].appliedRevision, undefined);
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

test("staged fork resets edit watermarks and migrates memory and audio sources with fresh identity", async (t) => {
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
  await save(source, "workbench_state.json", {
    schema_version: 1, task_id: path.basename(source), engine_kind: "lite", updated_at: "2026-01-01",
    active_project_ref: fromRef, reference_bundle_id: "audio.saved", reference_preview_id: "a".repeat(64),
  });
  await save(source, "references/library.json", { schema_version: 1, bundles: [], calibrations: {} });
  await save(source, "references/audio.saved.source.json", { file_name: "reference.wav" });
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
    { kind: "reference", reference_path: "ref://workspace_refs/missing.wav" },
    { kind: "reference", reference_path: "ref://workspace_refs/library.json" },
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
  assert.deepEqual(await load(staging, "pending-manual-edits.json"), {
    version: 1, headSeq: 0, floorSeq: 0, baselineGeneration: 0, edits: [], watermarks: {},
  });
  assert.deepEqual(await load(source, "pending-manual-edits.json"), pending);
  const forkReadings = await load(staging, "audio_readings.json");
  assert.equal(forkReadings.task_id, taskId);
  assert.equal(forkReadings.readings.length, 2);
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
  const forkState = await load(staging, "workbench_state.json");
  assert.equal(forkState.task_id, taskId);
  assert.equal(forkState.active_project_ref, toRef);
  assert.equal(forkState.reference_bundle_id, undefined);
  assert.equal(forkState.reference_preview_id, undefined);
  await assert.rejects(readFile(path.join(staging, "references/library.json")), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(staging, "references/audio.saved.source.json")), { code: "ENOENT" });
  assert.equal((await load(source, "workbench_state.json")).reference_bundle_id, "audio.saved");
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
      { firstByteMs: 30, idleMs: 30, backoffMs: 0 },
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
            yield { type: "text_start", partial: finished };
            yield { type: "text_delta", delta: "", partial: finished };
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
      { firstByteMs: 45, idleMs: 20, backoffMs: 0 },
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
    assert.equal(signals.length, partial ? 3 : 2);
    assert.equal(wrapped.terminal().failure.phase, partial ? "streaming" : "first_event");
    assert.equal(wrapped.terminal().failure.attempts, signals.length);
    assert.match(wrapped.terminal().failure.message, partial ? /模型输出中断/ : /尝试了 2 次/);
    assert.ok(signals.every((signal) => signal.aborted));
  };
  const verifySlowFirstOutput = async () => {
    const requests = [];
    const history = historyTurns(5, true);
    const chain = [assistant(call("current")), tool("current", { revision: 7 })];
    const wrapped = createRequestStream((_, request) => {
      requests.push(request.messages);
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "start", partial: finished };
          // A tool follow-up gets twice the base window, with the retry capped by the remaining budget.
          await new Promise(resolve => setTimeout(resolve, requests.length === 1 ? 250 : 15));
          yield { type: "done", message: finished, reason: "stop" };
        },
        async result() { return finished; },
      };
    }, { ...message, history: { ...message.history, messages: history } }, limits, { firstByteMs: 100, idleMs: 30, backoffMs: 0 });
    const stream = wrapped.streamFn(model, { messages: [...context.messages, ...chain] }, {});
    const events = [];
    for await (const event of stream) events.push(event.type);
    assert.deepEqual(events, ["start", "done"]);
    assert.equal(requests.length, 2);
    assert.ok(JSON.stringify(requests[1]).length < JSON.stringify(requests[0]).length);
    assert.deepEqual(requests[1].slice(-2), chain);
    assert.deepEqual(wrapped.terminal().history, history);
    assert.equal(wrapped.terminal().failure, undefined);
  };
  await Promise.all([
    verifySuccess(),
    verifyDeadline(false),
    verifyDeadline(true),
    verifySlowFirstOutput(),
  ]);
});

test("a failed history commit after a track write survives restart and retries only the save", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const { openTask } = await runtime();
  task = await openTask(root, resources, process.execPath);
  await task.renameProject("夜航", (await task.summary()).revision);
  const file = path.join(root, "desktop-chat.json");
  await mkdir(file);
  const model = await modelServer(t, (res, _, n) => n === 1
    ? invokeTool(res, "one", "music_arrange", { action: "create_track", kind: "midi", name: "仅一次" })
    : answer(res, "创建完成"));
  const turnId = randomUUID();
  const submit = () => task.chat("创建一轨", model.config, () => {}, undefined, undefined, { turnId });
  await assert.rejects(submit(), error => {
    assert.equal(error.code, "history_save_pending");
    assert.equal(error.failure.writeState, "confirmed");
    assert.match(error.message, /已写入 r\d+.*待补存/);
    return true;
  });
  assert.equal(task.getSyncState().pendingSaveTurnId, turnId);
  assert.deepEqual((await task.summary()).tracks.map(t => t.name), ["仅一次"]);
  const settlementSnapshot = (await load(root, "desktop-chat-pending.json")).next.lastTurnOutcome.activity.projectResult;
  assert.deepEqual(settlementSnapshot, { title: "夜航", revision: (await task.summary()).revision, trackCount: 1,
    barCount: 0, bpm: 120, numerator: 4, denominator: 4 });
  await assert.rejects(submit());
  await task.close();
  task = await openTask(root, resources, process.execPath);
  assert.equal(task.getSyncState().pendingSaveTurnId, turnId);
  await rm(file, { recursive: true });
  const recovered = await task.retryChatSave(turnId);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.text, "创建完成");
  assert.deepEqual(recovered.activity.projectResult, settlementSnapshot);
  const versions = (await task.listVersions()).items.filter(item => item.turnId === turnId);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].revision, settlementSnapshot.revision);
  assert.deepEqual(recovered.activity.tools.map(e => [e.name, e.phase]), [["music_arrange", "done"]]);
  assert.equal(await submit(), "创建完成");
  assert.equal(model.requests.length, 2);
  assert.deepEqual((await task.summary()).tracks.map(t => t.name), ["仅一次"]);
  assert.equal((await load(root)).lastCommittedTurnId, turnId);
  await assert.rejects(load(root, "desktop-chat-pending.json"), { code: "ENOENT" });
});

test("snapshot replay drops the interrupted-write directive once recovery is confirmed", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const turnId = randomUUID();
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const { addedTrack: track_id, revision } = await task.add("保留轨", "gm.piano");
  const edited = await task.edit(track_id, "apply", [{ op: "clip_create", start: 4, length: 8 }], revision);
  const { clip_id } = edited.steps[0];
  await task.saveProject();
  await task.close();
  await save(root, "desktop-chat-pending.json", { turnId, text: "未确认的编辑" });
  task = await (await runtime()).openTask(root, resources, process.execPath);
  assert.equal(task.getSyncState().lastTurnOutcome.failure.resume, true);
  await assert.rejects(task.chat("未确认的编辑", {}, () => {}, undefined, undefined, { turnId }), { code: "write_interrupted" });
  assert.equal((await task.summary()).tracks.length, 1);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return answer(res, "稍后核对");
    if ([2, 4, 6, 8].includes(n)) return invokeTool(res, "write-" + n, "music_arrange",
      { action: "create_track", name: "恢复轨", kind: "midi" });
    if (n === 3) return invokeTool(res, "by-ids", "music_inspect",
      { view: "summary", track_ids: [track_id], include_clips: true });
    if (n === 5) return invokeTool(res, "by-name", "music_inspect", { view: "summary", track_name: "保留轨" });
    if (n === 7) return invokeTool(res, "verify", "music_inspect", { view: "summary", include_clips: true });
    answer(res, "已核对后创建");
  });
  await task.chat("继续", model.config, () => {});
  assert.match(model.requests[0].request.messages.map(wireText).join(" "), /<interrupted_write>/);
  assert.match(model.requests[0].request.messages.map(wireText).join(" "), /上次工程写入的结果未确认/);
  await task.close();
  task = await (await runtime()).openTask(root, resources, process.execPath);
  await task.chat("继续", model.config, () => {});
  const resultFor = (i, id) => JSON.parse(wireText(model.requests[i].request.messages.find(m => m.tool_call_id === id)));
  for (const n of [2, 4, 6]) assert.equal(resultFor(n, "write-" + n).error_code, "write_interrupted");
  assert.equal(resultFor(3, "by-ids").tracks[0].track_id, track_id);
  assert.deepEqual(resultFor(3, "by-ids").tracks[0].clips, [{ clip_id, start: 4, length: 8, source_offset: 0 }]);
  assert.equal(resultFor(5, "by-name").tracks[0].track_id, track_id);
  assert.equal(resultFor(8, "write-8").status, "succeeded");
  const frozen = currentDirectives(model.requests[1].request.messages);
  assert.match(frozen, /<interrupted_write>/);
  assert.equal(currentDirectives(model.requests[7].request.messages), frozen);
  assert.equal(resultFor(7, "verify").project_state.uncertain, false);
  assert.equal((await load(root)).interruptedWrite, undefined);
  assert.deepEqual((await task.summary()).tracks.map(track => track.name), ["保留轨", "恢复轨"]);
  await task.chat("恢复后的工程怎么样？", model.config, () => {});
  assert.doesNotMatch(model.requests.at(-1).request.messages.map(wireText).join("\n"),
    /<interrupted_write>|上次工程写入的结果未确认/);
});

test("a committed PTC write with only its dispatch marker survives reopen without replay", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const { openTask } = await runtime();
  const pending = path.join(root, "desktop-chat-pending.json");
  const pause = new AbortController();
  let dispatchMarker;
  task = await openTask(root, resources, process.execPath, undefined, () => {
    dispatchMarker = readFileSync(pending, "utf8");
    pause.abort();
  });
  const first = (await task.add("PTC Bass A", "gm.piano")).addedTrack;
  const second = (await task.add("PTC Bass B", "gm.piano")).addedTrack;
  const mix = track_id => ({ action: "update", track_id, volume_db: -11 });
  const program = track => `call("music_mix", ${JSON.stringify(mix(track))});`;
  const model = await modelServer(t, (res, _body, n) => {
    if (n === 1) return invokeTool(res, "partial", "music_program", { code: program(first) + program(second) });
    if (n === 2) return invokeTool(res, "premature", "music_mix", mix(second));
    if (n === 3) return invokeTool(res, "inspect", "music_inspect", { view: "summary" });
    if (n === 4) return invokeTool(res, "repeat", "music_mix", mix(first));
    if (n === 5) return invokeTool(res, "finish", "music_program", { code: program(second) });
    return answer(res, "已核对并完成剩余轨道。");
  });
  const prompt = "先查询音轨，只把名称以 PTC Bass 开头的轨道设为 -11 dB。";
  const before = await task.summary();
  assert.deepEqual(await task.chat(prompt, model.config, () => {}, undefined, undefined, { signal: pause.signal }), { paused: true });
  const marker = JSON.parse(dispatchMarker);
  assert.equal(marker.next, undefined);
  assert.deepEqual(marker.ptcRecovery.receipts, []);
  assert.equal(marker.ptcRecovery.writes.length, 1);
  const partial = await task.summary();
  assert.equal(partial.revision, before.revision + 1);
  assert.equal(partial.tracks[0].mix.volume_db, -11);
  assert.deepEqual(partial.tracks[1], before.tracks[1]);
  await task.close();
  // Recreate the persisted boundary after engine commit and before the chat settlement was saved.
  await rm(path.join(root, "desktop-chat.json"));
  await writeFile(pending, dispatchMarker);
  task = await openTask(root, resources, process.execPath);
  const reopened = await task.summary();
  assert.deepEqual(reopened.tracks, partial.tracks);
  assert.equal(task.getSyncState().lastTurnOutcome.failure.code, "write_interrupted");
  await task.chat("请基于当前工程状态继续上一项工作。先核对已完成的改动，再处理剩余部分。\n原请求：" + prompt,
    model.config, () => {});
  const result = (index, id) => JSON.parse(wireText(model.requests[index].request.messages.find(m => m.tool_call_id === id)));
  assert.equal(result(2, "premature").error_code, "write_interrupted");
  assert.equal(result(3, "inspect").tracks[0].mix.volume_db, -11);
  assert.equal(result(4, "repeat").error_code, "ptc_write_already_dispatched");
  const after = await task.summary();
  assert.equal(after.revision, reopened.revision + 1);
  assert.deepEqual(after.tracks.map(track => track.mix.volume_db), [-11, -11]);
  const saved = await load(root);
  assert.equal(saved.interruptedWrite, undefined);
  assert.deepEqual(saved.lastTurnOutcome.activity.tools.filter(event => event.appliedRevision !== undefined)
    .map(event => [event.location?.track_id, event.appliedRevision]), [[second, after.revision]]);
});

test("damaged chat history is retained and neither it nor an unreadable receipt disables manual editing", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const { openTask } = await runtime();
  task = await openTask(root, resources, process.execPath);
  await task.addAudio("已保存的轨道");
  await task.close();
  await writeFile(path.join(root, "desktop-chat.json"), '{"broken');
  task = await openTask(root, resources, process.execPath);
  const backup = task.getSyncState().historyNotice.match(/desktop-chat\.damaged-[\w-]+\.json/)[0];
  assert.equal(await readFile(path.join(root, backup), "utf8"), '{"broken');
  assert.equal((await task.summary()).tracks[0].name, "已保存的轨道");
  const model = await modelServer(t, res => answer(res, "新对话可用"));
  assert.equal(await task.chat("还能对话吗", model.config, () => {}), "新对话可用");
  await task.close();
  await writeFile(path.join(root, "desktop-chat-pending.json"), "{");
  task = await openTask(root, resources, process.execPath);
  await assert.rejects(task.chat("再建一轨", model.config, () => {}), /已暂停对话/);
  assert.equal((await task.addAudio("手动添加")).tracks.length, 2);
  assert.equal(model.requests.length, 1);
});

function truncatedReply(res, text = "前半段") {
  const out = stream(res);
  out.chunk({ role: "assistant", content: text });
  for (const [index, name, args] of [
    [0, "music_arrange", { action: "create_track", kind: "midi", name: "不应创建" }],
    [1, "music_program", { code: "return '不应运行'" }],
    [2, "music_inspect", { view: "summary" }],
  ]) out.chunk({ tool_calls: [{ index, id: "discard-" + index, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] });
  out.chunk({}, "length", { prompt_tokens: 8, completion_tokens: 13 });
  out.finish();
}

test("length allows exactly one continuation per turn and discards every parseable call in both responses", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, _, n) => truncatedReply(res, ["前半段", "后半段", "", ""][n - 1]));
  for (const part of ["前半段后半段", ""]) {
    const turnId = randomUUID();
    const run = () => task.chat("继续编曲", model.config, () => {}, undefined, undefined, { turnId });
    await assert.rejects(run(), { code: "model_output_limit", resume: true });
    await assert.rejects(run(), { code: "model_output_limit" });
    const h = await load(root);
    assert.equal(h.lastCommittedTurnId, turnId);
    assert.equal(h.lastTurnOutcome.status, "failed");
    assert.equal(h.lastTurnOutcome.text, part);
    assert.deepEqual(h.lastTurnOutcome.activity.tools, []);
    assert.doesNotMatch(JSON.stringify(h.messages), /discard-|不应创建|不应运行|上次输出被截断/);
    assert.ok(h.messages.some(m => m.role === "assistant" && wireText(m) === "前半段后半段"));
  }
  assert.equal(model.requests.length, 4);
  for (const { request } of model.requests)
    assert.doesNotMatch(JSON.stringify(request.messages), /discard-|不应创建|不应运行/);
  assert.equal((await task.summary()).tracks.length, 0);
});

test("continuation keeps confirmed writes, fences duplicates, and bills each request and retry once", async t => {
  const track = { action: "create_track", kind: "midi", name: "只建一次" };
  const f = await continuationFixture(t, (res, _, n) => {
    if (n === 1 || n === 4) return invokeTool(res, n === 1 ? "created" : "duplicate", "music_arrange", track);
    if (n === 2) return truncatedReply(res);
    if (n === 3) return fault(res, 429, { message: "busy" });
    if (n === 5) return invokeTool(res, "remaining", "music_inspect", { view: "summary" });
    answer(res, "已完成", { prompt_tokens: 3, completion_tokens: 7 });
  });
  assert.equal(await f.run(), "前半段已完成");
  assert.equal(f.requests.length, 6);
  assert.deepEqual(f.checks.filter(c => c.start).map(c => c.binding), [{
    turnId: f.turnId, projectGeneration: f.generation, expectedRevision: 5,
    confirmedOps: [f.host.bind(f.turnId, "created", 4).operation_id],
  }]);
  assert.deepEqual(f.calls.map(c => c.context.call), ["created", "remaining"]);
  assert.equal(f.calls[0].context.signal, f.calls[1].context.signal);
  assert.match(wireText(f.requests[4].request.messages.at(-1)), /ptc_write_already_dispatched/);
  for (const { request } of f.requests.slice(2, 4)) {
    const messages = request.messages;
    assert.equal(messages.filter(m => m.tool_call_id === "created").length, 1);
    assert.equal(wireText(messages.at(-2)), "前半段");
    assert.match(wireText(messages.at(-1)), /^上次输出被截断.*当前工程版本 5/);
    assert.equal(messages.filter(m => wireText(m).includes("本轮指令（来自编辑器）")).length, 1);
  }
  for (const { request } of f.requests)
    assert.doesNotMatch(JSON.stringify(request.messages), /discard-|不应创建|不应运行/);
  assert.deepEqual(f.accounting.map(a => [a.request_seq, a.attempt, a.stopReason]), [
    [1, 1, "toolUse"], [2, 1, "length"], [3, 1, "error"], [3, 2, "toolUse"], [4, 1, "toolUse"], [5, 1, "stop"],
  ]);
  for (const a of f.accounting) {
    assert.deepEqual([a.turn, a.call, a.step], [f.turnId, "request-" + a.request_seq, "attempt-" + a.attempt]);
    assert.equal(a.output_bytes, a.text_bytes + a.tool_argument_bytes);
  }
  assert.ok(f.accounting[1].ptc_source_bytes > 0);
  assert.equal(f.accounting[1].output_tokens, 13);
  const h = await load(f.root);
  assert.equal(h.messages.filter(m => m.role === "user").length, 1);
  assert.equal(h.lastTurnOutcome.activity.budget.toolCalls, 3);
  assert.equal(h.lastTurnOutcome.activity.budget.outputTokens, f.accounting.reduce((n, a) => n + a.output_tokens, 0));
  assert.equal(h.lastTurnOutcome.activity.budget.caps.wall, 600000);
  assert.equal(h.lastTurnOutcome.activity.budget.caps.tools, 256);
  assert.doesNotMatch(JSON.stringify(h.messages), /discard-|上次输出被截断|本轮指令（来自编辑器）/);
});

for (const [key, value] of Object.entries({
  turnId: randomUUID(), projectGeneration: "other", expectedRevision: 8, confirmedOps: ["foreign-op"],
})) test("continuation rejects a mismatched " + key + " despite identical prompt text", async t => {
  const f = await continuationFixture(t, res => truncatedReply(res));
  f.changeBinding = binding => { binding[key] = value; };
  await assert.rejects(f.run(undefined, "同".repeat(600) + "不同结尾"), { code: "model_output_limit" });
  assert.equal(f.checks.length, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.calls.length, 0);
});

for (const gate of ["unknown", "unconfirmed", "uncertain", "pendingSave", "pause", "cancel", "revision",
  "generation", "pendingMix", "mixOnly", "listening", "audition", "listenLease", "tools", "time"]) {
  test("continuation stops before another request on " + gate, async t => {
    const write = ["unknown", "unconfirmed", "uncertain"].includes(gate);
    const offset = Number(write || gate === "tools");
    const now = Date.now;
    let elapsed = 0;
    if (gate === "time") t.mock.method(Date, "now", () => now() + elapsed);
    const f = await continuationFixture(t, (res, _, n, f) => {
      if (n === 1 && write) return invokeTool(res, "write", "music_arrange",
        { action: "create_track", kind: "midi", name: "待确认" });
      if (n === 1 && gate === "tools") return invokeTool(res, "inspect", "music_inspect", { view: "summary" });
      if (gate === "revision") f.state.revision++;
      if (gate === "generation") f.generation = "generation-b";
      if (gate === "pendingSave") f.live.pendingSaveTurnId = f.turnId;
      if (gate === "pendingMix") f.live.pendingMix = { txn_id: "candidate", candidate_revision: 1 };
      if (gate === "listenLease") f.timeline = [{ stage: "listen", status: "started" }];
      if (["mixOnly", "listening", "audition"].includes(gate)) f.live[gate] = true;
      if (gate === "time") elapsed = 600001;
      if (gate === "pause") f.onSnapshot = () => f.chat.cancel(f.turnId);
      if (gate === "cancel") f.onSnapshot = () => f.controller.abort();
      truncatedReply(res);
    });
    if (write) f.receipt = gate === "uncertain" ? { status: "uncertain" } :
      { status: "succeeded", revision: 4, ...(gate === "unknown" ? { writeState: "unknown" } : { revision_confirmed: false }) };
    const result = f.run(gate === "tools" ? { maxToolCallsPerRound: 1 } : undefined);
    if (gate === "pause" || gate === "cancel") assert.deepEqual(await result, { paused: true });
    else await assert.rejects(result, { code: "model_output_limit" });
    assert.equal(f.requests.length, 1 + offset);
    assert.equal(f.calls.length, offset);
  });
}

for (const gate of ["audition", "revision"]) {
  test("continuation rechecks " + gate + " after a tool without a mid-turn summary", async t => {
    const f = await continuationFixture(t, (res, _, n) => {
      if (n === 1) return truncatedReply(res);
      if (n === 2) return invokeTool(res, "read", "music_inspect", { view: "summary" },
        { prompt_tokens: 21000, completion_tokens: 40 });
      answer(res, "不应发送");
    }, { history: historyTurns(6), config: { contextWindow: 24000, maxTokens: 1000 } });
    f.onMessage = message => {
      if (message.type !== "continuation-check" || !f.calls.length) return;
      if (gate === "audition") f.live.audition = true;
      else f.state.revision++;
    };
    await assert.rejects(f.run(), { code: "model_output_limit" });
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.calls.map(c => c.context.call), ["read"]);
  });
}

test("a changed revision during continuation prevents even a complete new write", async t => {
  const f = await continuationFixture(t, (res, _, n, f) => {
    if (n === 1) return truncatedReply(res);
    f.state.revision++;
    invokeTool(res, "late", "music_arrange", { action: "create_track", kind: "midi", name: "过时" });
  });
  await assert.rejects(f.run(), { code: "model_output_limit" });
  assert.equal(f.requests.length, 2);
  assert.equal(f.calls.length, 0);
});

test("a second length after a successfully continued tool cannot start another continuation", async t => {
  const f = await continuationFixture(t, (res, _, n) => n === 2
    ? invokeTool(res, "read", "music_inspect", { view: "summary" })
    : truncatedReply(res));
  await assert.rejects(f.run(), { code: "model_output_limit" });
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.calls.map(c => c.context.call), ["read"]);
  assert.equal(f.checks.filter(c => c.start).length, 1);
});

test("continuation cannot replenish the tool budget for a nested batch", async t => {
  const f = await continuationFixture(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "read", "music_inspect", { view: "summary" });
    if (n === 2) return truncatedReply(res);
    invokeTool(res, "batch", "music_batch", { steps: [{ op: "music_inspect", view: "summary" }] });
  });
  await assert.rejects(f.run({ maxToolCallsPerRound: 2 }), { code: "tool_calls_exceeded" });
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.calls.map(c => c.context.call), ["read"]);
});

test("the original cancellation signal interrupts an in-progress continuation", async t => {
  const f = await continuationFixture(t, (res, _, n, f) => {
    if (n === 1) return truncatedReply(res);
    f.controller.abort();
  });
  assert.deepEqual(await f.run(), { paused: true });
  assert.equal(f.requests.length, 2);
  assert.equal(f.calls.length, 0);
  assert.equal((await load(f.root)).lastTurnOutcome.text, "前半段");
});

test("a 600-character UI excerpt cannot claim a longer request's recovery receipts", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { emptyHistory } = await contextManager();
  let chat;
  const root = await temp(t, () => chat?.close());
  const prefix = "相同".repeat(300);
  const turnId = randomUUID();
  const request = prefix + "甲";
  const ptcRecovery = { threadId: "", turnId, request, requestDigest: createHash("sha256").update(request).digest("hex"),
    writes: ["previous-write"], receipts: [{ tool: "music_arrange", action: "create_track", revision: 4 }] };
  await save(root, "desktop-chat.json", { ...emptyHistory(), ptcRecovery, messages: [{ ...user(request), turnId }] });
  chat = await createDesktopChat(root, resources, process.execPath, async () => assert.fail("unexpected tool"),
    async () => ({ revision: 4 }), async () => anchors);
  const model = await modelServer(t, res => answer(res, "收到"));
  await chat.prompt("请基于当前工程状态继续上一项工作。请核对回执。\n原请求：" + prefix + "\n此前回复节选：片段",
    model.config, () => {});
  assert.doesNotMatch(model.requests[0].request.messages.map(wireText).join("\n"), /<recovered_writes>/);
  assert.deepEqual((await load(root)).ptcRecovery, ptcRecovery);
});

test("a summary reopens the same saved project after its own MCP process exits", { skip: process.platform !== "linux" }, async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const before = await task.addAudio("保留轨道");
  for (let i = 0; i < 3; i++)
    await task.gain(before.tracks[0].track_id, -3-i, (await task.summary()).revision);
  const beforeExit = await task.summary();
  const oldEdits = task.getSyncState().pendingManualEdits;
  const children = (await readFile(`/proc/${process.pid}/task/${process.pid}/children`, "utf8")).trim().split(/\s+/).filter(Boolean);
  const { readlink } = require("node:fs/promises");
  const matches = [];
  for (const pid of children) {
    const [cwd, args] = await Promise.all([readlink(`/proc/${pid}/cwd`), readFile(`/proc/${pid}/cmdline`, "utf8")]).catch(() => []);
    if (cwd === root && args?.includes("/mcp.mjs")) matches.push(Number(pid));
  }
  assert.equal(matches.length, 1);
  process.kill(matches[0], "SIGTERM");
  for (let attempt = 0; attempt < 100 && await readlink(`/proc/${matches[0]}/cwd`).catch(() => ""); attempt++)
    await new Promise(resolve => setTimeout(resolve, 20));
  const reopened = await task.summary();
  assert.deepEqual(reopened.tracks, beforeExit.tracks);
  assert.ok(reopened.revision < oldEdits.at(-1).revision);
  assert.equal((await task.addAudio("恢复后")).tracks.length, 2);
  const expected = task.getSyncState().pendingManualEdits;
  assert.deepEqual(expected.slice(0, -1), oldEdits);
  const model = await modelServer(t, res => answer(res, "已同步"));
  await task.chat("刚才我改了什么", model.config, () => {});
  const context = currentSnapshot(model.requests[0].request.messages);
  assert.deepEqual(JSON.parse(context.split("\n")[1]).manualEdits, expected);
  assert.deepEqual(task.getSyncState().pendingManualEdits, []);
});

test("committed turn IDs survive intervening turns, compaction, reopen and context reset", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const open = async () => (await runtime()).openTask(root, resources, process.execPath);
  task = await open();
  const track = (await task.add("电贝斯", "gm.electric_bass_finger")).addedTrack;
  await task.gain(track, -6, (await task.summary()).revision);
  const before = await task.summary();
  const model = await modelServer(t, (res, body, n) => {
    if (JSON.stringify(body.messages.at(-1)).includes("降 3")) return invokeTool(res, "mix-" + n, "music_mix",
      { action: "update", track_id: track, volume_db: n === 1 ? -9 : -12 });
    answer(res, "完成");
  });
  const turnId = randomUUID();
  const replay = () => task.chat("把贝斯降 3 dB", model.config, () => {}, undefined, undefined, { turnId });
  assert.equal(await replay(), "完成");
  const edited = await task.summary();
  assert.equal(edited.tracks[0].mix.volume_db, -9);
  assert.equal(edited.revision, before.revision + 1);
  await task.chat("有哪些轨道", model.config, () => {});
  await task.compactChat();
  const count = model.requests.length;
  assert.equal(await replay(), "完成");
  await task.close();
  task = await open();
  const reopened = await task.summary();
  assert.equal(await replay(), "完成");
  assert.deepEqual(await task.summary(), reopened);
  assert.equal(reopened.tracks[0].mix.volume_db, -9);
  await task.resetChat();
  await assert.rejects(replay(), /不会重复执行/);
  assert.equal(model.requests.length, count);
  assert.deepEqual(await task.summary(), reopened);
});

test("steering fences a pending write, preserves earlier receipts and stays in the same turn", async t => {
  let task, release, started;
  const gate = new Promise(r => { release = r; });
  const seen = new Promise(r => { started = r; });
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const track = (await task.add("保留的轨道", "gm.piano")).addedTrack;
  const model = await modelServer(t, async (res, _, n) => {
    if (n === 1) return invokeTool(res, "earlier", "music_mix", { action: "update", track_id: track, volume_db: -7 });
    if (n === 2) { started(); await gate; return invokeTool(res, "obsolete", "music_mix",
      { action: "update", track_id: track, volume_db: -20 }); }
    answer(res, "保留音量");
  });
  const before = await task.summary(), turnId = randomUUID();
  const running = task.chat("先将音量设为 -7 dB，然后继续混音", model.config, () => {}, undefined, undefined, { turnId });
  await seen;
  try {
    const active = task.getSyncState();
    assert.equal(active.activeTurnId, turnId);
    assert.equal(active.activeActivity.stage, "已完成「保留的轨道」的修改，等待模型响应");
    assert.deepEqual(active.activeActivity.tools.map(t => [t.callId, t.phase]), [["earlier", "done"]]);
    await assert.rejects(task.steerChat(randomUUID(), "错误回合"));
    await assert.rejects(task.steerChat(turnId, "模式不同", "guided"), /另起一轮/);
    await task.steerChat(turnId, "保留这条轨的音量");
  } finally { release(); }
  await running;
  assert.match(JSON.stringify(model.requests[2].request.messages), /plan_superseded/);
  assert.match(wireText(model.requests[2].request.messages.at(-1)), /保留这条轨的音量/);
  const after = await task.summary();
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.tracks[0].mix.volume_db, -7);
  const saved = await load(root);
  assert.equal(saved.lastCommittedTurnId, turnId);
  assert.deepEqual(saved.lastTurnOutcome.activity.corrections, ["保留这条轨的音量"]);
  assert.equal(saved.lastTurnOutcome.status, "completed");
});

test("a correction queued at the gain receipt runs before any local completion", async t => {
  let task, steered;
  const root = await temp(t, () => task?.close());
  const turnId = randomUUID();
  task = await (await runtime()).openTask(root, resources, process.execPath, undefined, undefined, event => {
    if (event.phase === "done" && event.name === "music_mix") {
      steered = task.steerChat(turnId, "还要解释一下这次修改");
    }
  });
  const bass = (await task.add("电贝斯", "gm.electric_bass_finger")).addedTrack;
  await task.gain(bass,-6,(await task.summary()).revision);
  const before = await task.summary();
  const model = await modelServer(t, (res,_body,n) => n === 1 ?
    invokeTool(res, "gain", "music_mix", { action:"update", track_id:bass, volume_db:-9 }) : answer(res,"按补充要求解释"));
  const reply = await task.chat("把电贝斯降 3 dB", model.config, () => {}, undefined, undefined, { turnId });
  await steered;
  assert.equal(reply, "按补充要求解释");
  assert.equal(model.requests.length, 2);
  assert.equal(wireText(model.requests[1].request.messages.at(-1)), "还要解释一下这次修改");
  assert.equal((await task.summary()).revision, before.revision + 1);
});

for (const sameRequest of [true, false]) test(sameRequest
  ? "continuing a confirmed single relative gain edit does not compute a second reduction"
  : "continuing a different request does not borrow the last gain receipt", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const open = () => runtime().then(r => r.openTask(root, resources, process.execPath));
  task = await open();
  const track = (await task.add("电贝斯", "gm.piano")).addedTrack;
  await task.gain(track, -6, (await task.summary()).revision);
  const prompt = "把电贝斯降 3 dB。";
  const model = await modelServer(t, (res, _, n) => {
    if (n === 2) return fault(res, 401, { message: "fixture failure after gain" });
    if (n === 1 || (n === 3 && sameRequest)) return invokeTool(res, "gain-" + n, "music_mix", {
      action: "update", track_id: track, volume_db: n === 1 ? -9 : -12,
    });
    return answer(res, "已检查当前工程");
  });
  const ask = text => task.chat(text, model.config, () => {}, undefined, "detailed");
  await assert.rejects(ask(prompt), { resume: true });
  await task.close();
  task = await open();
  const reopened = await task.summary();
  const reply = await ask("请基于当前工程状态继续上一项工作。先核对已完成的改动，再处理剩余部分。\n原请求：" +
    (sameRequest ? prompt : "检查当前工程。"));
  assert.match(reply, sameRequest ? /电贝斯.*-9 dB/ : /已检查当前工程/);
  assert.deepEqual(await task.summary(), reopened);
  assert.equal(model.requests.length, sameRequest ? 2 : 3);
});

test("an Agent worker exiting after a confirmed write leaves the task usable and preserves its receipt", {
  skip: process.platform !== "linux",
}, async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const { openTask } = await runtime();
  task = await openTask(root, resources, process.execPath);
  const target = (await task.add("更新目标", "gm.piano")).addedTrack;
  const control = (await task.add("保留轨道", "gm.piano")).addedTrack;
  const before = await task.summary();
  const model = await modelServer(t, async (res, _, n) => {
    if (n === 1) return invokeTool(res, "first-confirmed", "music_mix",
      { action: "update", track_id: target, volume_db: -11 });
    if (n === 2) {
      const receipt = await load(root, "desktop-chat-pending.json");
      assert.equal(receipt.ptcRecovery.receipts.at(-1).track_id, target);
      const childPids = (await readFile(`/proc/${process.pid}/task/${process.pid}/children`, "utf8"))
        .trim().split(/\s+/).filter(Boolean);
      const children = await Promise.all(childPids.map(async pid => {
        const { readlink } = require("node:fs/promises");
        const [cwd, args] = await Promise.all([
          readlink(`/proc/${pid}/cwd`), readFile(`/proc/${pid}/cmdline`, "utf8"),
        ]).catch(() => []);
        return cwd === path.join(root, "pi-home") && args?.includes("/pi-worker.mjs") ? Number(pid) : undefined;
      }));
      const workers = children.filter(Boolean);
      assert.equal(workers.length, 1);
      process.kill(workers[0], "SIGTERM");
      return;
    }
    answer(res, "任务仍可使用。");
  });
  await assert.rejects(task.chat("设置目标轨的混音。", model.config, () => {}), { code: "chat_worker_exited" });
  const after = await task.summary();
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.tracks.find(track => track.track_id === target).mix.volume_db, -11);
  assert.deepEqual(after.tracks.find(track => track.track_id === control), before.tracks.find(track => track.track_id === control));
  const committed = await load(root);
  assert.ok(committed.ptcRecovery.receipts.some(receipt => receipt.track_id === target && receipt.revision === after.revision));
  await task.close();
  task = await openTask(root, resources, process.execPath);
  assert.deepEqual((await task.summary()).tracks, after.tracks);
  assert.equal(await task.chat("现在还能对话吗？", model.config, () => {}), "任务仍可使用。");
});

test("repeat save is a no-op until a new write changes the project revision", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const track_id = (await task.add("保存后的修改", "gm.piano")).addedTrack;
  const before = await task.summary();
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "program-save", "music_program", {
      code: "return call('music_project', { action:'save' });",
    });
    if (n === 2) return invokeTool(res, "edit-after-save", "music_mix", { action: "update", track_id, volume_db: -11 });
    if (n === 3 || n === 4) return invokeTool(res, "save-" + n, "music_project", { action: "save" });
    answer(res, "已保存新修订。");
  });
  assert.equal(await task.chat("分步保存工程。", model.config, () => {}), "已保存新修订。");
  const after = await task.summary();
  assert.equal(after.revision, before.revision + 3);
  const repeated = model.requests.at(-1).request.messages.find(m => m.tool_call_id === "save-4");
  assert.match(wireText(repeated), /revision_already_saved/u);
  const ref = (await readFile(path.join(root, "desktop-project-ref"), "utf8")).trim();
  const manifest = await load(path.join(root, ref), "project.mproj.json");
  assert.equal(manifest.dirty, false);
  assert.equal(manifest.tracks[0].mix.gain_db, -11);
});

test("partial batch fences only succeeded and unknown writes across direct, PTC and restart", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chats;
  const root = await temp(t, () => chats?.close());
  const edits = [];
  const invoked = [];
  const request = "处理四个片段";
  const mix = (track_id) => ({ action: "update", track_id, volume_db: -3 });
  const steps = [
    { op: "music_mix_update", ...mix("success") },
    { op: "music_mix", ...mix("failed") },
    { op: "music_batch", steps: [{ op: "music_mix", ...mix("unknown") }] },
    { op: "music_mix", ...mix("skipped") },
  ];
  const open = revision => createDesktopChat(root, resources, process.execPath, async (name, args, expected) => {
    invoked.push([name, args.track_id, expected]);
    if (name === "music_batch") return {
      status: "failed", revision: 9, partial_failure: true, stop_on_error: false,
      steps: [
        { index: 2, response: { status: "uncertain", error_code: "deadline_exceeded" } },
        { index: 0, response: { revision: 5, clip_id: "clip-one", mix: { gain_db: -3 } } },
        { index: 3, response: { status: "skipped" } },
        { index: 1, response: { status: "failed", error_code: "locked_scope_violation" } },
      ],
    };
    if (name === "music_inspect") return { status: "succeeded", revision: 9, tracks: [] };
    return { status: "succeeded", revision: expected + 1, mix: { gain_db: -3 } };
  }, async () => ({ revision }), async () => anchors, revision => edits.push(revision));
  chats = await open(4);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1 || n === 3) return invokeTool(res, "batch-" + n, "music_batch", { steps, stop_on_error: false });
    if (n === 2) return fault(res, 401, { message: "fixture stops the turn" });
    if (n === 4) return invokeTool(res, "summary", "music_inspect", { view: "summary" });
    if (n === 5) return invokeTool(res, "ptc-success", "music_program", { code: `call("music_mix", ${JSON.stringify(mix("success"))});` });
    if (n === 6) return invokeTool(res, "repeat-unknown", "music_mix", mix("unknown"));
    if (n === 7) return invokeTool(res, "finish-failed", "music_mix", mix("failed"));
    if (n === 8) return invokeTool(res, "finish-skipped", "music_mix", mix("skipped"));
    answer(res, "已核对并补做缺失操作");
  });
  const ask = () => chats.prompt(request, model.config, () => {});
  await assert.rejects(ask(), error => {
    assert.equal(error.failure.writeState, "uncertain");
    assert.equal(error.failure.confirmedRevision, 5);
    assert.match(error.message, /已写入 r5，后续待核对/);
    return true;
  });
  assert.deepEqual(edits, [5]);
  const receipt = JSON.parse(wireText(model.requests[1].request.messages.at(-1)));
  assert.deepEqual(receipt.steps.map(s => [s.index, s.status]), [
    [0, "succeeded"], [1, "failed"], [2, "unknown"], [3, "skipped"],
  ]);
  assert.equal(receipt.steps[0].clip_id, "clip-one");
  assert.deepEqual(receipt.steps[2].batch.unknown_step_indexes, [0]);
  await chats.close();
  chats = await open(9);
  assert.equal(chats.requiresReopen(), true);
  await chats.reconciled(); // Desktop has verified a fresh Engine session.
  await ask();
  for (const index of [3, 5, 6]) assert.match(wireText(model.requests[index].request.messages.at(-1)), /ptc_write_already_dispatched/);
  assert.deepEqual(invoked, [
    ["music_batch", undefined, 4], ["music_inspect", undefined, undefined],
    ["music_mix", "failed", 9], ["music_mix", "skipped", 10],
  ]);
});

test("the local engine reports a partial batch and permits only the skipped write on continuation", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const { openTask } = await runtime();
  const open = () => openTask(root, resources, process.execPath);
  task = await open();
  const track = (await task.add("批次贝斯", "gm.piano")).addedTrack;
  const before = await task.summary();
  const create = { action: "create_track", kind: "midi", name: "未执行轨" };
  const gain = { action: "update", track_id: track, volume_db: -8 };
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "batch-partial", "music_batch", { steps: [
      { op: "music_mix", ...gain },
      { op: "music_mix", action: "update", track_id: "no-such-track", volume_db: -5 },
      { op: "music_create_track", ...create },
    ] });
    if (n === 2) return fault(res, 401, { message: "stop after partial batch" });
    if (n === 3) return invokeTool(res, "read-summary", "music_inspect", { view: "summary" });
    if (n === 4) return invokeTool(res, "duplicate-gain", "music_mix", gain);
    if (n === 5) return invokeTool(res, "skipped-create", "music_arrange", create);
    return answer(res, "已核对");
  });
  const ask = () => task.chat("分批编辑工程", model.config, () => {});
  await assert.rejects(ask(), error => {
    assert.equal(error.failure.writeState, "confirmed");
    assert.equal(error.failure.confirmedRevision, before.revision + 1);
    return true;
  });
  const body = JSON.parse(wireText(model.requests[1].request.messages.at(-1)));
  assert.deepEqual(body.completed_step_indexes, [0]);
  assert.deepEqual(body.failed_step_indexes, [1]);
  assert.deepEqual(body.skipped_step_indexes, [2]);
  assert.deepEqual(body.unknown_step_indexes, []);
  assert.deepEqual((await task.summary()).tracks.map(t => t.name), ["批次贝斯"]);
  await task.close();
  task = await open();
  await ask();
  assert.match(wireText(model.requests[4].request.messages.at(-1)), /ptc_write_already_dispatched/);
  const after = await task.summary();
  assert.deepEqual(after.tracks.map(t => t.name), ["批次贝斯", "未执行轨"]);
  assert.equal(after.tracks[0].mix.volume_db, -8);
});

test("Batch 1 summary and chat reset never unfreeze a persisted unknown write", async t => {
  let chat;
  const root = await temp(t, () => chat?.close());
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const marker = { turnId: randomUUID(), request: "unknown" };
  await save(root, "desktop-chat.json", { ...(await contextManager()).emptyHistory(), interruptedWrite: marker });
  let writes = 0;
  chat = await createDesktopChat(root, resources, process.execPath, async name => {
    if (name !== "music_inspect") writes++;
    return { status: "succeeded", revision: 7, tracks: [] };
  }, async () => ({ revision: 7 }), async () => anchors);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "summary", "music_inspect", { view: "summary" });
    if (n === 2) return invokeTool(res, "retry", "music_mix", { track_id: "a", volume_db: -3 });
    answer(res, "等待核对");
  });
  await chat.prompt("请核对", model.config, () => {});
  assert.equal(writes, 0);
  assert.match(wireText(model.requests[2].request.messages.at(-1)), /write_interrupted/);
  await chat.reset();
  assert.deepEqual((await load(root)).interruptedWrite, marker);
  assert.equal(chat.requiresReopen(), true);
});

test("refinement releases IPC and stderr even when kill never produces exit or close", async t => {
  const { refineWithAgent } = await import("../src/chat-service.ts");
  const childProcess = require("node:child_process");
  const { syncBuiltinESMExports } = require("node:module");
  const { EventEmitter } = require("node:events");
  const { PassThrough } = require("node:stream");
  const root = await temp(t);
  const events = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 123, exitCode: null, signalCode: null, connected: true,
    stderr: new PassThrough(),
    channel: { unref() { events.push("ipc-unref"); } },
    send() { queueMicrotask(() => this.emit("message", { type: "done" })); },
    disconnect() { this.connected = false; events.push("disconnect"); },
    kill(signal) { events.push(signal); return false; },
    unref() { events.push("unref"); },
  });
  t.mock.method(childProcess, "fork", () => child);
  syncBuiltinESMExports();
  // A real stuck process keeps the loop alive. The fake needs a referenced watchdog.
  let watchdog;
  try {
    await Promise.race([
      refineWithAgent(root, resources, process.execPath, { modelId: "test" }, { revision: 1 },
        anchors, "混音", t.signal, async () => assert.fail("unexpected tool")),
      new Promise((_, reject) => {
        watchdog = setTimeout(() => reject(Error("worker teardown did not finish")), 5000);
      }),
    ]);
    assert.deepEqual(events, ["ipc-unref", "disconnect", "SIGKILL", "unref"]);
    assert.ok(child.stderr.destroyed);
  } finally {
    clearTimeout(watchdog);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
