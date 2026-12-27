const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { copyFile, mkdtemp, mkdir, readFile, realpath, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { wireText, stream, answer, invokeTool, fault, listenModel } = require("./fixtures/model-response.cjs");

const resources = path.resolve(__dirname, "../build/runtime");
const contextManager = () => import("../src/context-manager.ts");
const runtime = () => import("../build/runtime/session.mjs");
const memoryModule = () =>
  import("../../music_agent_core/packages/music-domain/src/music-memory.ts");

async function temp(t, close) {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "music-context-"));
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
const snapshotTitle = "工程快照（来自编辑器）";
const isSnapshot = text => text.startsWith(snapshotTitle + "\n");
const currentSnapshot = messages => messages.map(wireText).findLast(isSnapshot);
const currentDirectives = messages => messages.map(wireText).findLast(text => text.includes("\n\n本轮指令（来自编辑器）"));
const user = (text) => ({ role: "user", content: text, timestamp: 1 });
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
  const baseUrl = await listenModel(t, async (req, res) => {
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
  return {
    requests,
    config: {
      modelId: "test",
      baseUrl,
      apiKey: "fixture-token",
    },
  };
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
  assert.deepEqual(history.messages.map(({ turnId, ...message }) => message), [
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
  assert.deepEqual(resolveModelLimits("deepseek-chat", "openai-chat"), {
    contextWindow: 128_000, maxTokens: 32_768,
  });
  assert.deepEqual(resolveModelLimits("deepseek-reasoner", "openai-chat", { maxTokens: 4096 }), {
    contextWindow: 128_000, maxTokens: 4096,
  });
  const limits = resolveModelLimits("custom", "openai-chat", {
    contextWindow: 10000,
    maxTokens: 2000,
  });
  assert.deepEqual(limits, { contextWindow: 10000, maxTokens: 2000 });
  assert.equal(contextUsage(6800, limits, null, 6400).percent, 80);
});

test("oversized legacy inspect results shrink on the wire without changing saved history or errors", async () => {
  const { sanitizeMessagesForRequest, TOOL_PAYLOAD_BYTES } = await contextManager();
  const body = { revision: 71, tracks: [{ track_id: "lead", name: "副歌", notes: Array.from(
    { length: 1500 }, (_, start) => ({ start, pitch: 64, velocity: 90 }),
  ) }] };
  const old = { ...tool("legacy", body), details: body };
  const err = { ...old, isError: true };
  const small = tool("recent", { revision: 72 });
  const messages = [user("检查副歌"), assistant(call("legacy")), old, err, small];
  const [,, projected, diagnostic, recent] = sanitizeMessagesForRequest(messages, "test", "openai-chat", {});
  assert.ok(Buffer.byteLength(wireText(old)) > TOOL_PAYLOAD_BYTES);
  assert.ok(Buffer.byteLength(wireText(projected)) <= TOOL_PAYLOAD_BYTES);
  const result = JSON.parse(wireText(projected));
  assert.equal(result.revision, 71);
  assert.equal(result.tracks[0].track_id, "lead");
  assert.equal(projected.toolCallId, "legacy");
  assert.equal(projected.details, undefined);
  assert.equal(old.details, body);
  assert.deepEqual(diagnostic, err);
  assert.deepEqual(recent, small);
});

test("folding and summaries retain complete recent tool turns plus locks, intents and errors", async () => {
  const { compactHistory, repairHistory, splitTurns } = await contextManager();
  const { foldOlderTurns } = await import("../src/context-optimizer.ts");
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
  const folded = foldOlderTurns({ messages }, 4);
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
  assert.deepEqual(compacted.compaction.recentIntents, ["历史意图 0", "历史意图 1", "历史意图 2"]);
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

test("folding and summaries absorb only newly archived intent and error identities", async () => {
  const { compactHistory, splitTurns } = await contextManager();
  const failed = (turnId, code = "conflict") => [
    { ...user("检查乐段"), turnId },
    assistant(call("check")),
    tool("check", { error_code: code }, true),
    assistant(block("收到")),
  ];
  const first = failed("first");
  first.splice(1, 0, { ...user("检查乐段"), correction: 1 });
  first.splice(-1, 0, structuredClone(first.at(-2)));
  const second = failed("second");
  const retained = [...failed("third", "still_active"), ...historyTurns(2)];
  const initial = await compactHistory([...first, ...second, ...retained], null, anchors, 4);
  assert.deepEqual(initial.compaction.recentIntents, ["检查乐段", "检查乐段"]);
  assert.deepEqual(initial.compaction.recentErrors, [{ error_code: "conflict" }]);
  assert.deepEqual(initial.messages, [...second, ...retained]);

  const again = await compactHistory(
    [...structuredClone(first), ...initial.messages],
    JSON.parse(JSON.stringify(initial.compaction)), anchors, 3,
  );
  assert.deepEqual(again.messages, splitTurns(retained).flat());
  assert.deepEqual(again.compaction.recentIntents, ["检查乐段", "检查乐段", "检查乐段"]);
  assert.deepEqual(again.compaction.recentErrors, [{ error_code: "conflict" }, { error_code: "conflict" }]);
});

function longEarlyHistory(extraText = "") {
  const messages = historyTurns(1);
  messages[3] = assistant(block("第一回合回应" + extraText));
  const signed = assistant(
    { type: "thinking", thinking: "编曲思路", thinkingSignature: "signed-thinking" },
    { ...block("第二回合回应"), textSignature: "signed-text" },
  );
  const calls = Array.from({ length: 60 }, (_, i) => [
    assistant(call("early-" + i)),
    tool("early-" + i, i === 0
      ? { error_code: "stale_expected_revision", current_revision: 7, details: long }
      : { status: "succeeded", details: long.repeat(2) }, i === 0),
  ]).flat();
  return [...messages, user("检查整个编曲"), ...calls, signed];
}

test("early folding preserves signed dialogue, error diagnostics and unfinished tool payloads", async () => {
  const { canCompactHistory, repairHistory } = await contextManager();
  const { foldOlderTurns } = await import("../src/context-optimizer.ts");
  const messages = longEarlyHistory();
  const unfinished = [user("进行中"), assistant(call("pending")), tool("pending", { details: long })];
  const folded = foldOlderTurns({ messages: [...messages, ...unfinished] }, 0);
  assert.equal(canCompactHistory(messages, 3), false);
  assert.equal(canCompactHistory(messages, 1), true);
  assert.strictEqual(folded[4], messages[4]);
  assert.strictEqual(folded[6], messages[6]);
  assert.strictEqual(folded.at(-4), messages.at(-1));
  assert.deepEqual(folded.slice(-3), unfinished);
  assert.deepEqual(folded.slice(4), [...messages.slice(4), ...unfinished]);
  assert.deepEqual(repairHistory(folded), folded);
});

for (const needsCompaction of [false, true]) {
  test(`history compaction folds safe reads and preserves failed and signed history (summary: ${needsCompaction})`, async t => {
    let session;
    const root = await temp(t, () => session?.close());
    const prior = longEarlyHistory(needsCompaction ? long.repeat(60) : "");
    const safe = [user("查看片段"), ...prior.slice(7, 7 + 60), assistant(block("片段核对完毕"))];
    const protectedTurn = [...prior.slice(4, 7), prior.at(-1)];
    const messages = [...prior.slice(0, 4), ...safe, ...protectedTurn];
    await save(root, "desktop-chat.json", messages);
    session = await (await runtime()).openTask(root, resources, process.execPath);
    const model = await modelServer(t, (res, request) =>
      answer(res, request.tools?.length ? "继续编曲" : "第一回合摘要"));
    await session.chat("继续编曲", { ...model.config, modelId: "deepseek-flash", contextWindow: 33000, maxTokens: 2000 }, () => {});
    const history = await load(root);
    assert.equal(model.requests.length, needsCompaction ? 2 : 1);
    assert.equal(history.compaction?.count ?? 0, needsCompaction ? 1 : 0);
    if (needsCompaction) {
      const [summary, chat] = model.requests.map(entry => entry.request);
      assert.equal(summary.model, "deepseek-flash");
      assert.ok(!summary.tools?.length);
      assert.equal(summary.thinking, undefined); // Compatible endpoint keeps its own defaults.
      assert.equal(summary.max_tokens ?? summary.max_completion_tokens, 1000);
      assert.match(wireText(summary.messages.at(-1)), /用户\[1\] 历史意图 0/);
      assert.equal(history.compaction.summary, "第一回合摘要");
      assert.match(chat.messages.map(wireText).join("\n"), /<compaction_summary>[\s\S]*第一回合摘要/);
    } else {
      const receipt = model.requests[0].request.messages.find(m => m.tool_call_id === "early-1");
      assert.match(wireText(receipt), /folded.*status=succeeded/);
    }
    assert.deepEqual(history.messages.filter(m => m.role === "user").map(wireText), needsCompaction
      ? ["检查整个编曲", "继续编曲"] : ["历史意图 0", "查看片段", "检查整个编曲", "继续编曲"]);
    const sent = model.requests.at(-1).request.messages.find(m => m.tool_call_id === "early-0");
    assert.deepEqual(JSON.parse(wireText(sent)), JSON.parse(wireText(protectedTurn[2])));
    const audit = [...(history.archivedMessages ?? []), ...history.messages];
    assert.deepEqual(audit.slice(0, messages.length).map(wireText), messages.map(wireText));
  });
}

test("repeated compaction reserves space for the opening brief, prior decisions and newer corrections", async () => {
  const { compactHistory } = await contextManager();
  const brief = "副歌要开阔，但不要给主唱叠八度。";
  const correction = "我改主意了，最后一句可以叠八度，其余保持单声部。";
  const suggestion = "建议试一下双轨。";
  const dialogue = (notes) => notes.flatMap((note) => [user(note), assistant(block(suggestion))]);
  const filler = Array.from({ length: 16 }, (_, i) => "检查混音 " + i + long);
  const recent = ["试听", "检查节奏", "继续"];
  const first = await compactHistory(dialogue([brief, ...filler, ...recent]), null, anchors);
  assert.ok(first.compaction.summary.includes(brief));
  assert.ok(first.compaction.summary.length <= 4500);
  const next = [...first.messages, ...dialogue([...filler, correction, ...recent])];
  let source;
  const local = await compactHistory(next, first.compaction, anchors, 3, async (text) => {
    source = text;
    throw Error("offline");
  });
  for (const evidence of [source, local.compaction.summary]) {
    assert.ok(evidence.indexOf(brief) >= 0 && evidence.indexOf(correction) > evidence.indexOf(brief));
    assert.match(evidence, /助手\[\d+\] 建议试一下双轨/);
  }
  assert.ok(source.length <= 6500);
  assert.ok(local.compaction.summary.length <= 4500);
  const third = await compactHistory([...local.messages, ...dialogue(recent)], local.compaction, anchors);
  assert.ok(third.compaction.summary.includes(brief));
  assert.ok(third.compaction.summary.includes(correction));
  const updated = "已确认的创作决定：" + correction;
  const assisted = await compactHistory(next, first.compaction, anchors, 3, async () => updated);
  assert.equal(assisted.compaction.summary, updated);
  assert.deepEqual(assisted.messages, dialogue(recent));
});

test("unlocking after compaction sends only live constraints, including after restart", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  await save(root, "desktop-chat.json", historyTurns(5));
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const { addedTrack: track } = await session.add("副歌主唱", "gm.piano");
  const lock = await session.lockScope({ target: track, start_bar: 0, end_bar: 4, reason: "已确认" });
  await session.command("/compact");
  const saved = (await load(root)).compaction;
  assert.deepEqual(saved.lockedScopes, [lock]);
  assert.equal(await session.unlockScope(lock.scope_id), true);
  await session.close();
  session = await openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res) => answer(res, "收到"));
  await session.chat("修改已解锁的副歌", model.config, () => {});
  const context = currentDirectives(model.requests[0].request.messages);
  const live = JSON.parse(context.match(/<music_invariants>\n(.*)\n<\/music_invariants>/)[1]);
  assert.deepEqual(live.lockedScopes, []);
  assert.doesNotMatch(live.anchor, /LOCKED_DO_NOT_MODIFY/);
  const summary = model.requests[0].request.messages.map(wireText).find(text => text.includes("<compaction_summary>"));
  const historical = JSON.parse(summary.match(/<compaction_summary>\n(.*)\n<\/compaction_summary>/)[1]);
  assert.deepEqual(historical, {
    summary: saved.summary, recentIntents: saved.recentIntents, recentErrors: saved.recentErrors,
  });
});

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

test("turn snapshots backfill stable user IDs and replay only editor facts outside tool groups", async t => {
  const { emptyHistory, loadChatHistory, sanitizeMessagesForRequest } = await contextManager();
  const root = await temp(t);
  const file = path.join(root, "desktop-chat.json");
  const legacy = [user("重复"), assistant(block("好")), user("重复"), assistant(call("a"), call("b")),
    tool("a", {}), { ...tool("b", {}), toolName: "music_skill", content: [block("旧技能正文")] },
    { ...user("更正"), correction: 1 }, assistant(block("收到"))];
  await save(root, "desktop-chat.json", legacy);
  const first = await loadChatHistory(file);
  assert.ok(first.messages[0].turnId && first.messages[2].turnId);
  assert.notEqual(first.messages[0].turnId, first.messages[2].turnId);
  assert.equal(first.messages[6].turnId, undefined);
  assert.deepEqual(await load(root), first);
  assert.deepEqual(await loadChatHistory(file), first);

  await save(root, "desktop-chat.json", { ...emptyHistory(), messages: legacy, lastCommittedTurnId: "real",
    turnSnapshots: { real: { revision: 7, dirty: true, lockedScopes: ["旧锁"], skillContext: "技能指令",
      interruptedWrite: "旧恢复指令", invariants: "LOCKED_DO_NOT_MODIFY", readOnly: "旧权限",
      recoveredWrites: "旧恢复回执", appliedMix: { intent: "旧混音" } }, orphan: { revision: 8 } } });
  const history = await loadChatHistory(file);
  assert.equal(history.messages[2].turnId, "real");
  assert.deepEqual(history.turnSnapshots, { real: { revision: 7, dirty: true } });
  assert.deepEqual(await load(root), history);
  const replay = sanitizeMessagesForRequest(history.messages, "test", "openai-chat", history);
  assert.equal(wireText(replay[2]), snapshotTitle + '\n{"revision":7,"dirty":true}');
  assert.equal(wireText(replay[3]), "重复");
  assert.deepEqual(replay[4].content.map(c => c.id), ["a", "b"]);
  assert.deepEqual(replay.slice(5, 7).map(m => m.toolCallId), ["a", "b"]);
  assert.equal(wireText(replay[7]), "更正");
  assert.doesNotMatch(JSON.stringify(replay), /旧锁|旧恢复指令|旧技能正文|技能指令|LOCKED_DO_NOT_MODIFY|旧权限|旧恢复回执|旧混音/);
  assert.equal(wireText(history.messages[5]), "旧技能正文");
});

test("snapshot prefix replays byte-for-byte and only the active user tail carries permission, locks, skills and applied_mix", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat, first = true;
  const root = await temp(t, () => chat?.close());
  const revision = 6;
  const operation_id = randomUUID();
  await save(root, ".mix-commit.json", { operation_id });
  await save(root, ".applied-mix-" + operation_id + ".json", { operation_id, intent: "刚采纳的混音" });
  chat = await createDesktopChat(root, resources, process.execPath, async () => assert.fail("unexpected tool"),
    async () => ({ tracks: [{ track_id: "lead", name: "<旋律>" }], revision, dirty: true, extra: "未列入快照" }),
    async () => first ? { invariants: "第一轮约束", lockedScopes: [{ target: "lead" }] } : { invariants: "", lockedScopes: [] });
  const model = await modelServer(t, res => answer(res, "收到"));
  await chat.prompt("先给建议", { ...model.config, skills: [{ name: "临时规则", body: "第一轮技能正文" }] },
    () => {}, undefined, "detailed", { readOnly: true });
  first = false;
  await chat.prompt("继续调整", model.config, () => {});
  const [initial, next] = model.requests.map(entry => entry.request.messages);
  const snapshot = currentSnapshot(initial);
  assert.equal(snapshot, snapshotTitle + '\n{"revision":6,"dirty":true,"tracks":[{"track_id":"lead","name":"\\u003c旋律>"}]}');
  assert.deepEqual(next.slice(0, initial.length - 1), initial.slice(0, -1));
  assert.equal(wireText(next[initial.length - 1]), "先给建议");
  assert.equal(currentSnapshot(next), snapshot);
  const tail = currentDirectives(initial);
  assert.equal(tail, wireText(initial.at(-1)));
  assert.match(tail, /^先给建议\n\n本轮指令/);
  assert.match(tail, /本轮仅提供建议[\s\S]*<reply_style>\ndetailed\n<\/reply_style>/);
  assert.match(tail, /"lockedScopes":\[{"target":"lead"}\]/);
  assert.match(tail, /<applied_mix>[\s\S]*刚采纳的混音/);
  assert.match(tail, /第一轮技能正文/);
  const dynamic = /本轮仅提供建议|第一轮约束|第一轮技能正文|刚采纳的混音|<applied_mix>|<reply_style>\ndetailed/;
  assert.doesNotMatch(initial.slice(0, -1).map(wireText).join("\n"), dynamic);
  assert.doesNotMatch(next.map(wireText).join("\n"), dynamic);
  assert.doesNotMatch(JSON.stringify(await load(root)), /本轮指令|第一轮技能正文|刚采纳的混音|<applied_mix>/);
});

test("lifting a real memory lock clears historical wire receipts but preserves live deltas and audit", async t => {
  const { MusicInvariantsMemory } = await memoryModule();
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const memory = new MusicInvariantsMemory();
  let chat, lock, revision = 1;
  const root = await temp(t, () => chat?.close());
  const open = () => createDesktopChat(root, resources, process.execPath, async () => {
    lock = memory.lockScope({ target: "lead", start_bar: 0, end_bar: 4, reason: "只保留本轮" });
    return { status: "succeeded", revision: ++revision, track_id: "new" };
  }, async () => ({ revision }), async () => ({
    invariants: memory.toCompactAnchor(), lockedScopes: memory.snapshot().locked_scopes,
  }));
  chat = await open();
  const model = await modelServer(t, (res, _, n) => n === 1
    ? invokeTool(res, "write", "music_arrange", { action: "create_track", name: "新轨", kind: "midi" })
    : answer(res, "收到"));
  await chat.prompt("加一轨", model.config, () => {});
  const receipt = messages => JSON.parse(wireText(messages.find(m => m.tool_call_id === "write")));
  const live = receipt(model.requests[1].request.messages);
  assert.match(live.project_state.invariants, /LOCKED_DO_NOT_MODIFY/);
  await chat.close();
  const history = await load(root);
  history.compaction = { count: 1, lastCompactedAt: 1, anchor: live.project_state.invariants,
    lockedScopes: [lock], recentIntents: [], recentErrors: [{ error_code: "conflict", project_state: live.project_state }],
    summary: "批次回执（按原步骤索引）\n" + JSON.stringify({ steps: [], project_state: { ...live.project_state, saved: true } }) };
  await save(root, "desktop-chat.json", history);
  assert.equal(memory.unlockScope(lock.scope_id), true);
  chat = await open();
  await chat.prompt("继续编辑", model.config, () => {});
  const replay = model.requests[2].request.messages.filter(m => m.role !== "system");
  assert.doesNotMatch(JSON.stringify(replay), /LOCKED_DO_NOT_MODIFY|只保留本轮/);
  assert.match(currentDirectives(replay), /"lockedScopes":\[\]/);
  const summary = replay.map(wireText).find(text => text.includes("<compaction_summary>"));
  const historical = JSON.parse(summary.match(/<compaction_summary>\n(.*)\n<\/compaction_summary>/)[1]);
  assert.deepEqual(historical.recentErrors, [{ error_code: "conflict" }]);
  assert.deepEqual(JSON.parse(historical.summary.split("\n")[1]).project_state, { saved: true });
  assert.equal(receipt(replay).project_state, undefined);
  assert.equal(receipt(replay).revision, 2);
  assert.deepEqual(JSON.parse(wireText((await load(root)).messages.find(m => m.toolCallId === "write"))), live);
});

test("turn snapshots persist only retained IDs after automatic and manual compaction", async t => {
  const { emptyHistory } = await contextManager();
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat;
  const root = await temp(t, () => chat?.close());
  const messages = historyTurns(5);
  const turnSnapshots = {};
  for (let n = 0; n < 5; n++) {
    messages[n * 4].turnId = "old-" + n;
    turnSnapshots["old-" + n] = { revision: n };
  }
  await save(root, "desktop-chat.json", { ...emptyHistory(), messages, turnSnapshots });
  const open = () => createDesktopChat(root, resources, process.execPath,
    async () => ({ status: "succeeded", revision: 6, tracks: [] }), async () => ({ revision: 6 }), async () => anchors);
  chat = await open();
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "check", "music_inspect", { view: "summary" });
    if (n === 2) return fault(res, 400, { message: "context window exceeded" });
    answer(res, "好");
  });
  const ask = turnId => chat.prompt("检查工程", { ...model.config, contextWindow: 400000 }, () => {},
    undefined, undefined, { turnId });
  await ask("new");
  const before = await load(root);
  assert.equal(before.compaction.count, 1);
  assert.deepEqual(Object.keys(before.turnSnapshots), ["old-3", "old-4", "new"]);
  const retry = model.requests[2].request.messages;
  assert.equal(currentSnapshot(retry), currentSnapshot(model.requests[0].request.messages));
  assert.equal(retry.map(wireText).filter(isSnapshot).length, 3);
  assert.match(JSON.stringify(retry), /<compaction_summary>/);
  await ask("newer");
  await chat.compact(model.config);
  await chat.close();
  chat = await open();
  const after = await load(root);
  assert.equal(after.compaction.count, 2);
  assert.deepEqual(Object.keys(after.turnSnapshots), ["old-4", "new", "newer"]);
  assert.deepEqual(after.messages.filter(m => m.role === "user").map(m => m.turnId), Object.keys(after.turnSnapshots));
  assert.equal(after.lastTurnOutcome.status, "completed");
  await chat.reset();
  assert.equal((await load(root)).turnSnapshots, undefined);
});

test("turn snapshots freeze editing, carry save and write deltas and reject a failed summary baseline", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat, revision = 4;
  const root = await temp(t, () => chat?.close());
  const expected = [];
  const manual = () => [{ seq: revision, summary: "手动-" + revision, revision, timestamp: 1 }];
  chat = await createDesktopChat(root, resources, process.execPath, async (name, args, head) => {
    if (name === "music_inspect") return { status: "failed", revision: 90, tracks: [], error_code: "summary_failed" };
    expected.push(head);
    if (args.action === "save") return { status: "succeeded", revision };
    if (args.name === "unknown") return { status: "uncertain", error_code: "write_outcome_uncertain" };
    return { status: "succeeded", revision: ++revision, track_id: "t" };
  }, async () => ({ revision, dirty: true }), async () => ({ invariants: "anchor-" + revision, lockedScopes: [] }),
  undefined, undefined, manual);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "failed", "music_inspect", { view: "summary" });
    if (n === 3) return invokeTool(res, "save", "music_project", { action: "save" });
    if (n === 2 || n === 5) return invokeTool(res, "write-" + n, "music_arrange",
      { action: "create_track", kind: "midi", name: n === 2 ? "new" : "unknown" });
    answer(res, "收到");
  });
  const turnId = randomUUID();
  await chat.prompt("编辑工程", { ...model.config, skills: [{ name: "首轮技能", body: "仅第一轮生效" }] },
    () => {}, undefined, undefined, { turnId });
  assert.deepEqual(expected, [4, 5]);
  const turns = model.requests.map(r => r.request.messages);
  assert.match(currentDirectives(turns[0]), /仅第一轮生效/);
  for (const messages of turns.slice(1)) assert.deepEqual(messages.slice(0, turns[0].length), turns[0]);
  const receipts = turns.at(-1).filter(m => m.role === "tool").map(m => JSON.parse(wireText(m)));
  assert.equal(receipts[0].revision_confirmed, false);
  assert.deepEqual(receipts[1].project_state, { invariants: "anchor-5" });
  assert.equal(receipts[2].revision, 5);
  assert.deepEqual(receipts[2].project_state, { saved: true });
  const history = await load(root);
  assert.equal(history.messages[0].turnId, turnId);
  assert.equal(history.turnSnapshots[turnId].revision, 4);
  assert.equal(history.turnSnapshots[turnId].manualEdits[0].summary, "手动-4");
  assert.doesNotMatch(JSON.stringify(history.turnSnapshots), /仅第一轮生效|anchor-/);
  revision = 7;
  await assert.rejects(chat.prompt("继续调整", model.config, () => {}), { code: "write_outcome_uncertain" });
  const last = model.requests.at(-1).request.messages;
  assert.match(currentSnapshot(last), /手动-7/);
  assert.doesNotMatch(JSON.stringify(last), /仅第一轮生效/);
  assert.equal(JSON.parse(wireText(last.at(-1))).project_state.uncertain, true);
  assert.deepEqual(expected, [4, 5, 7]);
});

test("turn snapshots leave PTC subcalls intact and report the final saved revision and anchors", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat, revision = 2;
  const root = await temp(t, () => chat?.close());
  const heads = [];
  chat = await createDesktopChat(root, resources, process.execPath, async (name, args, expected) => {
    heads.push(expected);
    return args.action === "save" ? { status: "succeeded", revision }
      : { status: "succeeded", revision: ++revision, track_id: "t" };
  }, async () => ({ revision }), async () => ({ invariants: "head-" + revision, lockedScopes: [] }));
  const model = await modelServer(t, (res, _, n) => n === 1
    ? invokeTool(res, "program", "music_program", { code: `
        const track = call("music_arrange", { action: "create_track", kind: "midi", name: "Piano" });
        const save = call("music_project", { action: "save" });
        return [track.track_id, save.revision, "project_state" in save];` })
    : answer(res, "收到"));
  await chat.prompt("调整工程", model.config, () => {});
  const [first, second] = model.requests.map(r => r.request.messages);
  assert.deepEqual(heads, [2, 3]);
  assert.deepEqual(second.slice(0, first.length), first);
  const receipt = JSON.parse(wireText(second.at(-1)));
  assert.deepEqual(receipt.output, ["t", 3, false]);
  assert.equal(receipt.revision, 3);
  assert.deepEqual(receipt.project_state, { saved: true, invariants: "head-3" });
  const persisted = (await load(root)).messages.filter(m => m.role === "toolResult");
  assert.deepEqual(persisted.map(m => JSON.parse(wireText(m))), [receipt]);
});

test("turn snapshots carry only the submitted selection and do not widen a deleted clip to its track", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  session = await (await runtime()).openTask(root, resources, process.execPath);
  const first = await session.add("电贝斯", "gm.electric_bass_finger");
  const second = await session.add("合成贝斯", "gm.synth_bass");
  const track_id = second.addedTrack;
  const edit = await session.edit(track_id, "apply", [{ op: "clip_create", start: 0, length: 4 }], second.revision);
  const clip_id = edit.steps[0].clip_id;
  const model = await modelServer(t, res => answer(res, "收到"));
  const submit = async (selection) => {
    await session.chat("检查当前选区", model.config, () => {}, undefined, undefined, { selection });
    const contexts = model.requests.at(-1).request.messages.map(wireText).filter(isSnapshot);
    assert.equal(contexts.length, model.requests.length);
    return JSON.parse(contexts.at(-1).split("\n")[1]);
  };
  const pick = { track_id, clip_id, revision: edit.revision };
  assert.deepEqual((await submit(pick)).selection, { track_id, clip_id });
  await session.gain(first.addedTrack, -5, (await session.summary()).revision);
  assert.deepEqual((await submit(pick)).selection, { track_id, clip_id });
  assert.equal((await submit(undefined)).selection, undefined);
  await session.edit(track_id, "apply", [{ op: "clip_delete", clip_id }], (await session.summary()).revision);
  const stale = await submit(pick);
  assert.equal(stale.selection, undefined);
  assert.equal(stale.selection_unavailable, true);
  const requests = model.requests.length;
  await assert.rejects(submit({ ...pick, verify: true }), /原选区已不存在/);
  assert.equal(model.requests.length, requests);
});

test("a late clip selection snapshot reaches the model as an exact scope with pageable MIDI and a location receipt", async t => {
  let session;
  const root = await temp(t, () => session?.close());
  const receipts = [];
  session = await (await runtime()).openTask(root, resources, process.execPath, undefined, undefined,
    event => receipts.push(event));
  await session.add("贝斯", "gm.electric_bass_finger");
  const { addedTrack: track_id, revision } = await session.add("贝斯", "gm.synth_bass");
  const edit = await session.edit(track_id, "apply", [
    { op: "clip_create", start: 449, length: 8 },
    { op: "clip_notes", clip_id: "@created",
      notes: Array.from({ length: 20 }, (_, i) => ({ start: i / 8, pitch: 40 + i, length: 0.125, velocity: 80 })),
      cc: [{ controller: 11, beat: 2, value: 64, channel: 0 }] },
  ], revision);
  const clip_id = edit.steps[0].clip_id;
  const before = await session.summary();
  const selected = { track_id, clip_id, revision: before.revision, bar_range: { start_bar: 112, end_bar: 113 } };
  const scope = { view: "midi_events", track_id, clip_id, start_beat: 449, end_beat: 452 };
  const toolResult = request => JSON.parse(wireText(request.messages.findLast(m => m.role === "tool")));
  const model = await modelServer(t, (res, request, n) => {
    if (n === 1) return invokeTool(res, "notes-first", "music_inspect", scope);
    if (n === 2) {
      const { page, revision, session_id } = toolResult(request);
      return invokeTool(res, "notes-second", "music_inspect", { ...scope, offset: page.next_offset, expected_revision: revision, session_id });
    }
    if (n === 3) return invokeTool(res, "scoped-cc", "music_inspect", { ...scope, event_kind: "cc" });
    answer(res, "这段已查看。");
  });
  assert.equal(await session.chat("查看这一段的音符和 CC。", model.config, () => {}, undefined, undefined,
    { selection: selected, readOnly: true }), "这段已查看。");
  const requests = model.requests.map(({ request }) => request);
  const snapshot = JSON.parse(currentSnapshot(requests[0].messages).split("\n")[1]);
  assert.equal(snapshot.selection.clip_id, clip_id);
  assert.deepEqual(snapshot.selection_detail, {
    track_number: 2, name: "贝斯", object_beat_range: { start: 449, end: 457 },
    beat_range: { start: 449, end: 452 }, bar_range: { start_bar: 112, end_bar: 113 },
  });
  assert.ok(snapshot.tracks.every(track => !("notes" in track || "cc" in track || "clip_ranges" in track)));
  assert.equal(toolResult(requests[1]).events.length, 16);
  assert.equal(toolResult(requests[2]).events.length, 4);
  assert.equal(toolResult(requests[3]).events[0].controller, 11);
  assert.deepEqual(receipts.find(event => event.callId === "scoped-cc" && event.phase === "done").location, {
    track_id, clip_id, beat_range: { start: 449, end: 452 },
  });
  assert.deepEqual(await session.summary(), before);
});

test("Desktop slimToolResponse fits final midi_event_page JSON in UTF-8 bytes without skipping events", async () => {
  const { slimToolResponse, TOOL_PAYLOAD_BYTES, shortenToolResult, sanitizeMessagesForRequest } = await contextManager();
  const { compactToolPayload } = await import("../../music_agent_core/index.ts");
  const bytes = value => Buffer.byteLength(JSON.stringify(value), "utf8");
  const events = Array.from({ length: 24 }, (_, beat) => ({
    type: "note", beat, pitch: 60, channel: 0, description: "钢琴🎵".repeat(95),
  }));
  events[1] = { type: "cc", beat: 1, controller: 64, value: 0, channel: 3 };
  events[2] = { type: "pitch_bend", beat: 2, value: -124, channel: 8 };
  const base = { report_kind: "midi_event_page", status: "succeeded", track_id: "lead", clip_id: "clip",
    start_beat: 0, end_beat: 24, revision: 3, session_id: "take" };
  // Core bounds nested diagnostics. Desktop restores the full diagnostics
  // before measuring the final JSON, so this requires a second projection.
  const diagnostic = count => Array.from({ length: 18 }).reduce(detail => ({ detail }), "谱".repeat(count));
  const unsliced = { ...base, note_diagnostics: diagnostic(5600), events: [...events, { omitted_count: 10 }],
    page: { offset: 12, total: 36, next_offset: 39, has_more: true } };
  assert.equal(compactToolPayload("music_inspect", unsliced).events.length, events.length);
  const observed = [];
  let offset = 12;
  do {
    const reply = slimToolResponse("music_inspect", { ...unsliced, page: { ...unsliced.page, offset },
      events: [...events.slice(offset - 12), { omitted_count: 10 }] });
    assert.ok(bytes(reply) <= TOOL_PAYLOAD_BYTES);
    assert.deepEqual(reply.note_diagnostics, unsliced.note_diagnostics);
    for (const [key, value] of Object.entries(base)) assert.equal(reply[key], value);
    assert.equal(reply.page.offset, offset);
    assert.equal(reply.page.total, 36);
    assert.ok(reply.events.length > 0);
    if (offset === 12) assert.ok(reply.events.length < events.length);
    observed.push(...reply.events);
    offset += reply.events.length;
    assert.equal(reply.page.has_more, offset < 36);
    assert.equal(reply.page.next_offset, offset < 36 ? offset : null);
  } while (offset < 36);
  assert.deepEqual(observed, events.map(({ channel, ...event }) => channel ? { ...event, channel } : event));
  assert.equal(unsliced.events[0].channel, 0);
  assert.equal(unsliced.page.next_offset, 39);
  const noFit = slimToolResponse("music_inspect", { ...unsliced, note_diagnostics: diagnostic(8100) });
  assert.equal(noFit.error_code, "midi_event_page_unaccommodatable");
  assert.equal(noFit.status, "failed");
  assert.equal(noFit.page, undefined);
  assert.equal(noFit.events, undefined);
  assert.ok(bytes(noFit) <= TOOL_PAYLOAD_BYTES);
  for (const empty of [[], [{ omitted_count: 24 }]]) {
    const reply = slimToolResponse("music_inspect", { ...base, page: unsliced.page, events: empty });
    assert.equal(reply.error_code, noFit.error_code);
    assert.equal(reply.status, "failed");
    assert.equal(reply.page, undefined);
  }

  const legacy = { ...base, events: [events[1], { omitted_count: 3 }, events[2], events[0]],
    page: { offset: 12, total: 36, next_offset: 18, has_more: true } };
  const history = tool("midi-legacy", legacy);
  const parse = entry => JSON.parse(wireText(entry));
  const short = parse(shortenToolResult(history, 512));
  assert.deepEqual(short.events, [events[1], events[2]]);
  assert.deepEqual(short.page, { offset: 12, total: 36, next_offset: 14, has_more: true });
  assert.ok(bytes(short) <= 512);
  assert.equal(parse(shortenToolResult(history, 256)).error_code, noFit.error_code);
  const [replayed] = sanitizeMessagesForRequest([history], undefined, undefined, {});
  assert.deepEqual(parse(replayed).page, { offset: 12, total: 36, next_offset: 15, has_more: true });
  assert.equal(parse(replayed).events[2].channel, undefined);
  assert.deepEqual(parse(history), legacy);
});

test("batch MIDI pages share the final UTF-8 budget with exact cursors on all three 128-note steps", async () => {
  const { compactBatchReceipt } = await import("../src/context-optimizer.ts");
  const { TOOL_PAYLOAD_BYTES } = await contextManager();
  const steps = [0, 128, 256].map((offset, index) => ({ index, response: {
    status: "succeeded", report_kind: "midi_event_page", track_id: "主旋律", event_kind: "notes",
    page: { offset, total: 384, next_offset: index < 2 ? offset + 128 : null, has_more: index < 2 },
    events: Array.from({ length: 128 }, (_, i) => ({ type: "note", start: offset + i,
      pitch: 60, velocity: 90, length: 0.5, channel: i === 1 ? 3 : 0, label: "钢琴🎵" })),
  } }));
  const original = structuredClone(steps);
  const result = compactBatchReceipt({ status: "succeeded", steps });
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= TOOL_PAYLOAD_BYTES);
  assert.deepEqual(result.steps.map(step => step.index), [0, 1, 2]);
  for (const { index, status, track_id, page, events } of result.steps) {
    const input = steps[index].response;
    assert.equal(status, "succeeded");
    assert.equal(track_id, input.track_id);
    assert.ok(events.length > 0 && events.length < 128);
    assert.deepEqual(events, input.events.slice(0, events.length).map(({ channel, ...event }) =>
      channel ? { ...event, channel } : event));
    assert.deepEqual(page, { ...input.page, next_offset: input.page.offset + events.length, has_more: true });
  }
  assert.deepEqual(steps, original);
});

test("batch MIDI projection errors survive both single-page and whole-batch limits", async () => {
  const { compactBatchReceipt } = await import("../src/context-optimizer.ts");
  for (const [length, budget] of [[30000, 24576], [1000, 512]]) {
    const response = { status: "succeeded", report_kind: "midi_event_page", track_id: "lead",
      page: { offset: 4, total: 5, next_offset: null, has_more: false },
      events: [{ type: "note", label: "谱".repeat(length) }] };
    const result = compactBatchReceipt({ status: "succeeded", steps: [{ index: 0, response }] }, budget);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= budget);
    for (const batch of [result, compactBatchReceipt(result, budget)]) {
      const [step] = batch.steps;
      assert.equal(step.index, 0);
      assert.equal(step.status, "failed");
      assert.equal(step.error_code, "midi_event_page_unaccommodatable");
      assert.equal(step.page, undefined);
      assert.equal(step.events, undefined);
    }
  }
});

test("snapshot replay after reopening retains its original clip selection and bytes", async t => {
  let session;
  const root = await temp(t, () => session?.close());
  const { openTask } = await runtime();
  session = await openTask(root, resources, process.execPath);
  const { addedTrack: track_id, revision } = await session.add("旋律", "gm.piano");
  const edit = await session.edit(track_id, "apply", [{ op: "clip_create", start: 0, length: 2 }], revision);
  const clip_id = edit.steps[0].clip_id;
  const model = await modelServer(t, res => answer(res, "可以"));
  await session.chat("这段适合加混响吗", model.config, () => {}, undefined, undefined,
    { selection: { track_id, clip_id, revision: edit.revision } });
  const originalSnapshot = currentSnapshot(model.requests[0].request.messages);
  await session.close();
  session = await openTask(root, resources, process.execPath);
  for (const selection of [undefined, { track_id, revision: (await session.summary()).revision }]) {
    await session.chat("调整刚才那段", model.config, () => {}, undefined, undefined, { selection });
    const messages = model.requests.at(-1).request.messages.map(wireText);
    const historical = messages[messages.indexOf("这段适合加混响吗") - 1];
    assert.equal(historical, originalSnapshot);
    assert.ok(historical.includes(JSON.stringify({ track_id, clip_id })));
    const context = messages.findLast(isSnapshot);
    assert.deepEqual(JSON.parse(context.split("\n")[1]).selection, selection && { track_id });
  }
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

test("normal mixer schema stays minimal and the other slim schemas stay static across model windows", async t => {
  const { v2ToolSchemas, v2ToolDescriptions, v2ToolDeclarationForModel } = await import("../../music_agent_core/index.ts");
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, _body, n) => {
    if (n === 1) return invokeTool(res, "discover-more", "music_inspect", { view: "discover" });
    answer(res, "已检查");
  });
  await task.chat("查看各轨的声像", model.config, () => {});
  const [first, expanded] = model.requests.map(entry => entry.request);
  assert.equal(first.tools.length, 12);
  assert.deepEqual(expanded.tools, first.tools);
  const declaration = name => {
    const { description, parameters } = first.tools.find(t => t.function.name === name).function;
    return { name, description, parameters };
  };
  assert.match(wireText(first.messages[0]), /最终正式回复中简要记录影响结果的关键编曲或设计决策/);
  const minimal = declaration("music_mix");
  const mix = minimal.parameters.properties;
  assert.deepEqual(minimal, v2ToolDeclarationForModel("music_mix", { mix: "minimal" }));
  assert.equal(Buffer.byteLength(JSON.stringify(minimal.parameters)), 1341);
  const minimalBytes = Buffer.byteLength(JSON.stringify(minimal));
  assert.equal(minimalBytes, 1602);
  const slimmed = ["music_revise", "music_style", "music_arrange"];
  for (const name of slimmed) {
    assert.deepEqual(declaration(name), v2ToolDeclarationForModel(name));
    assert.ok(v2ToolSchemas[name].allOf.length);
  }
  const before = slimmed.map(name => ({ name, description: v2ToolDescriptions[name], parameters: v2ToolSchemas[name] }));
  const savedBytes = Buffer.byteLength(JSON.stringify(before)) - Buffer.byteLength(JSON.stringify(slimmed.map(declaration)));
  assert.ok(savedBytes >= 11_000 && savedBytes <= 13_500, savedBytes);
  t.diagnostic(`Minimal mix declaration ${minimalBytes} B, revise/style/arrange save ${savedBytes} B`);
  assert.ok(mix.volume_db && mix.pan);
  const receipt = expanded.messages.find(m => m.tool_call_id === "discover-more");
  assert.ok(receipt);
  assert.doesNotMatch(wireText(receipt), /"\$(?:ref|defs)"\s*:/);
  const schema = JSON.parse(wireText(receipt)).tool_schemas;
  assert.deepEqual(schema.music_mix, v2ToolDeclarationForModel("music_mix", { mix: "detailed" }).parameters);
  assert.ok(mix.action.enum.includes("mix_composite"));
  assert.equal(mix.groups, undefined);
  const details = schema.music_mix.properties;
  assert.ok(details.send_automation);
  assert.ok(details.groups.items.properties.effects);
  assert.match(details.parameters.description, /compressor/);
  for (const text of ["创作一首钢琴曲", "调整音量并导出分轨", "查看工程状态"]) {
    await task.chat(text, model.config, () => {});
    const request = model.requests.at(-1).request;
    assert.deepEqual(request.tools, first.tools);
    assert.deepEqual(request.messages[0], first.messages[0]);
  }
  const [second, third] = model.requests.slice(2).map(r => r.request.messages);
  const prefix = second.slice(0, second.findLastIndex(m => isSnapshot(wireText(m))));
  assert.ok(prefix.some(m => m.tool_call_id === "discover-more"));
  assert.deepEqual(third.slice(0, prefix.length), prefix);
  const wide = { ...model.config, contextWindow: 400000 };
  for (const text of ["检查点", "创作一首舞曲"]) await task.chat(text, wide, () => {});
  for (const { request } of model.requests.slice(-2)) assert.deepEqual(request.tools, first.tools);
});

test("mixOnly and refining use the detailed slim mix schema while preserving every mix-evidence field", async t => {
  const { v2ToolSchemas, v2ToolDeclarationForModel } = await import("../../music_agent_core/index.ts");
  const root = await temp(t);
  const { refineWithAgent } = await import("../src/chat-service.ts");
  const { mixContext, mixerSnapshot } = await import("../src/mix-evidence.ts");
  const project = { revision: 1, schema_version: "2.0", mix_v022_fx_v1: true, mix_v025_bus_auto_v1: true, vocal_fx_v1: true,
    tracks: [{ track_id: "lead", kind: "audio", name: "主唱", output_bus: "vocals", mix: { volume_db: -4 }, effects: [] }],
    master: { mix: { gain_db: -1 }, effects: [] },
    mix_buses: { groups: [{ bus_id: "vocals", gain_db: -2, effects: [] }],
      returns: [{ bus_id: "room", gain_db: -10, effects: [] }],
      sends: [{ source_id: "lead", bus_id: "room", gain_db: -6 }],
      sidechains: [{ source_id: "lead", target_id: "vocals", target_slot: 0 }] } };
  const evidence = mixContext(project, mixerSnapshot(project), ["lead"], undefined, { peak_dbfs: -3 }, ["lead"]);
  const expected = JSON.parse(JSON.stringify(evidence));
  const model = await modelServer(t, res => answer(res, "保留原样"));
  await refineWithAgent(root, resources, process.execPath, model.config, evidence, anchors,
    "混音", AbortSignal.timeout(20000), async () => assert.fail("unexpected tool"), "混音", true);
  const { messages, tools } = model.requests[0].request;
  assert.deepEqual(JSON.parse(currentSnapshot(messages).split("\n")[1]), expected);
  assert.deepEqual(tools.map(t => t.function.name).sort(),
    ["music_batch", "music_inspect", "music_mix", "music_skill"]);
  const mixDeclaration = declarations => {
    const { name, description, parameters } = declarations.find(t => t.function.name === "music_mix").function;
    return { name, description, parameters };
  };
  const detailed = mixDeclaration(tools);
  const size = Buffer.byteLength(JSON.stringify(detailed));
  assert.ok(size >= 14_000 && size <= 15_500, size);
  assert.deepEqual(detailed, v2ToolDeclarationForModel("music_mix"));
  assert.ok(v2ToolSchemas.music_mix.properties.effect.allOf.length);
  assert.equal(detailed.parameters.properties.effect.allOf, undefined);
  t.diagnostic(`Detailed mix declaration ${size} B`);
  await refineWithAgent(root, resources, process.execPath, model.config, evidence, anchors,
    "检查候选", t.signal, async () => assert.fail("unexpected tool"));
  assert.deepEqual(mixDeclaration(model.requests[1].request.tools), detailed);
});

test("refining discloses the shared vocal patch schema only after successful vocal inspection", async t => {
  const root = await temp(t);
  const { refineWithAgent } = await import("../src/chat-service.ts");
  const { v2VocalPatchSchemaForModel } = await import("../../music_agent_core/index.ts");
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1 || n === 2) return invokeTool(res, "vocal-schema-" + n, "music_inspect", { view: "vocal_edits" });
    answer(res, "已核对");
  });
  let calls = 0;
  await refineWithAgent(root, resources, process.execPath, model.config, { revision: 1 }, anchors,
    "核对人声", t.signal, async () => ++calls === 1 ? { error_code: "invalid_region" } : { status: "succeeded" });
  const receipt = id => JSON.parse(wireText(model.requests.at(-1).request.messages.find(m => m.tool_call_id === id)));
  assert.equal(receipt("vocal-schema-1").tool_schemas, undefined);
  assert.deepEqual(receipt("vocal-schema-2").tool_schemas.music_revise, v2VocalPatchSchemaForModel());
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

test("guided instructions reach full and focused turns and ask still fences writes", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const track = (await task.add("钢琴", "gm.piano")).addedTrack;
  const before = await task.summary();
  const model = await modelServer(t, (res, _request, n) => n === 2
    ? invokeTool(res, "guided-ask-write", "music_mix", { action: "update", track_id: track, volume_db: -7 })
    : answer(res, "想听见哪种律动？"));
  await task.chat("创作一首有夜色的音乐", model.config, () => {}, undefined, undefined, { creationMode: "guided" });
  await task.chat("查看各轨的声像", model.config, () => {}, undefined, undefined, { creationMode: "guided", readOnly: true });
  await task.chat("创作一首有夜色的音乐", model.config, () => {});
  const prompts = model.requests.map(({ request }) => currentDirectives(request.messages));
  for (const { request } of model.requests) {
    assert.deepEqual(request.messages[0], model.requests[0].request.messages[0]);
    assert.deepEqual(request.tools, model.requests[0].request.tools);
    assert.doesNotMatch(wireText(request.messages[0]), /引导追问模式|本轮仅提供建议|自由直写模式/);
  }
  assert.match(prompts[0], /引导追问模式.*方向清楚.*不追问.*确实不清楚.*最多对齐一轮/);
  assert.match(prompts[0], /听感或画面.*具体选项.*只回一句.*混合选项.*跳过提问直接开始/);
  assert.match(prompts[1], /本轮仅提供建议/);
  assert.match(prompts[1], /引导追问模式/);
  assert.match(wireText(model.requests[2].request.messages.find(m => m.tool_call_id === "guided-ask-write")), /read_only_explanation/);
  assert.doesNotMatch(prompts.at(-1), /引导追问模式/);
  assert.deepEqual(await task.summary(), before);
});

test("a guided direction choice with BPM continues an unwritten composition for one turn", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const track_id = (await task.add("钢琴", "gm.piano")).addedTrack;
  const model = await modelServer(t, (res, request) => {
    const last = request.messages.at(-1);
    if (wireText(last).startsWith("写一首钢琴曲\n\n")) return invokeTool(res, "write", "music_mix", { action: "update", track_id, volume_db: -8 });
    answer(res, last.role === "tool" || wireText(last).includes("挑选") ? "一是慵懒，二是轻快有律动。你选哪种方向？" : "收到");
  });
  const ask = async (text, composing) => {
    await task.chat(text, model.config, () => {}, undefined, undefined, { creationMode: "guided" });
    const { messages, tools } = model.requests.at(-1).request;
    assert.equal(/实际音符.*乐句/.test(currentDirectives(messages)), composing, text);
    if (composing) assert.equal(tools.length, 12, text);
  };
  const brief = "我想写一首夜行的纯器乐，先给我两个方向挑选";
  for (const reply of ["选第二个，106 BPM", "选偏向轻快有律动的那个方向，速度大概 106 BPM 左右", "106 BPM"]) {
    await ask(brief, true);
    await ask(reply, true);
  }
  await ask("106 BPM", false);
  await ask(brief, true);
  await ask("把选中轨道的音量调低", false);
  await ask("写一首钢琴曲", true);
  assert.equal((await task.summary()).tracks[0].mix.volume_db, -8);
  await ask("选第二个，106 BPM", false);
});

test("multi-turn arrangement and expressive edits keep all tools even with BPM, pan or volume", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, res => answer(res, "收到"));
  for (const [text, count] of [
    ["写一首轻快的纯器乐", 12],
    ["提快 6 到 8 BPM，精简铺底轨，副歌前加过渡停顿和鼓花", 12],
    ["把各乐器的左右声像拉开，主旋律加自然的强弱呼吸和微律动", 12],
    ["调整音量并删掉第二轨", 12], ["声像和音量都调一下", 12],
    ["Set tempo to 106 BPM and humanize the rhythm", 12],
    ["把速度调到 106 BPM", 12], ["查看各轨的声像", 12], ["创建检查点", 12],
  ]) {
    await task.chat(text, model.config, () => {});
    assert.equal(model.requests.at(-1).request.tools.length, count, text);
  }
});

test("guided and direct composition prompts distinguish vocals and preserve phrase continuity", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, res => answer(res, "收到"));
  for (const creationMode of ["guided", "direct"]) {
    await task.chat("创作一首有夜色的音乐", model.config, () => {}, undefined, undefined, { creationMode });
  }
  const [guided, direct] = model.requests.map(({ request }) => currentDirectives(request.messages));
  assert.match(guided, /引导追问模式.*蓝图.*未指定人声.*纯器乐.*歌词文本.*MIDI 声乐旋律参考线.*不虚构真人演唱/);
  assert.match(direct, /自由直写模式.*除非用户明确要求歌词或人声旋律.*默认按完整纯器乐编曲/);
  for (const { request } of model.requests) {
    const common = wireText(request.messages[0]);
    assert.match(common, /跳步.*留白.*做减法.*原样保留.*直接结束/);
    const prompt = common + "\n" + currentDirectives(request.messages);
    assert.doesNotMatch(prompt, /2–4 个|首轮务必|严格压缩工具往返|少量大块|1–3 次|单程序上限|24–32 小节/);
    assert.doesNotMatch(prompt, /4–8 小节呼吸弧线|compose the anchor first|先写伴奏/);
  }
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

test("scoped velocity edits disambiguate the second chorus and undo with another track locked", async (t) => {
  let session;
  const root = await temp(t, () => session?.close());
  const { openTask } = await runtime();
  const { MusicInvariantsMemory } = await memoryModule();
  const open = () => openTask(root, resources, process.execPath);
  session = await open();
  const { addedTrack: bass } = await session.add("指拨贝斯", "gm.acoustic_bass");
  const { addedTrack: synth } = await session.add("合成贝斯", "gm.acoustic_bass");
  const { addedTrack: lead } = await session.add("主旋律", "gm.piano");
  const note = (start, length = 1, velocity = 80) => ({ pitch: 48, start, length, velocity });
  const clip = (start, length, notes, cc = []) => [
    { op: "clip_create", start, length },
    { op: "clip_notes", clip_id: "@created", notes, cc },
  ];
  await session.edit(bass, "apply", [
    ...clip(16, 16, [note(0)]),
    ...clip(46, 24, [note(1.5), note(2), note(10, 1, 70), note(17.75), note(18)], [
      { beat: 1, channel: 0, controller: 64, value: 127 },
      { beat: 18, channel: 0, controller: 64, value: 0 },
    ]),
    ...clip(60, 2, [note(0, 1, 3), note(1.5)]),
  ], (await session.summary()).revision);
  for (const track of [lead, synth])
    await session.edit(track, "apply", clip(48, 16, [note(0)]), (await session.summary()).revision);
  await session.close();
  const memoryFile = path.join(root, "music_invariants.json");
  const memory = await MusicInvariantsMemory.loadFromFile(memoryFile);
  memory.setSections([
    { id: "pre_chorus", name: "副歌前", role: "pre_chorus", start_bar: 2, end_bar: 4 },
    { id: "chorus_1", name: "副歌", role: "chorus", start_bar: 4, end_bar: 8 },
    { id: "chorus_2", name: "副歌", role: "chorus", start_bar: 12, end_bar: 16 },
  ]);
  await memory.saveToFile(memoryFile);
  session = await open();
  await session.lockScope({ target: lead, start_bar: 0, end_bar: 16 });
  const before = await session.summary();
  const readTracks = () => Promise.all([bass, lead, synth].map(async track => (await session.clips(track)).clips));
  const baseline = await readTracks();
  const model = await modelServer(t, (res, request, turn) => {
    if (turn === 1) {
      assert.match(JSON.stringify(request.messages), /requested_velocity_edit/);
      invokeTool(res, "wrong-chorus", "music_arrange", {
        action: "adjust_velocity", track_id: bass, start_bar: 4, end_bar: 8, velocity_delta: -5,
      });
    } else if (turn === 2 || turn === 3) {
      invokeTool(res, "correct-chorus-" + turn, "music_arrange", {
        action: "adjust_velocity", track_id: bass, start_bar: 12, end_bar: 16, velocity_delta: -5,
      });
    } else answer(res, "已处理");
  });
  const ambiguous = await session.chat("把第二遍副歌的贝斯音符力度降低 5", model.config, () => {});
  assert.match(ambiguous, /候选.*指拨贝斯.*合成贝斯/);
  assert.equal(model.requests.length, 0);
  assert.equal((await session.summary()).revision, before.revision);
  const reply = await session.chat("把第二遍副歌的指拨贝斯音符力度降低 5", model.config, () => {});
  assert.match(reply, /指拨贝斯.*第 13–16 小节.*已调整 3 个音符.*保留了 3 个跨界音符/);
  const after = await session.summary();
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.timeline, before.timeline);
  const changed = structuredClone(baseline);
  changed[0][1].notes[1].velocity = 75;
  changed[0][1].notes[2].velocity = 65;
  changed[0][2].notes[0].velocity = 1;
  assert.deepEqual(await readTracks(), changed);
  await assert.rejects(session.adjustVelocity(bass, 12, 16, -5, before.revision), /stale_expected_revision/);
  await assert.rejects(session.adjustVelocity(lead, 12, 16, -5, after.revision), /locked_scope_violation/);
  const reverted = await session.edit(bass, "undo", [], after.revision);
  assert.deepEqual(await readTracks(), baseline);
  const manual = await session.adjustVelocity(bass, 12, 16, -5, reverted.revision);
  assert.equal(manual.notes_changed, 3);
  assert.equal(manual.boundary_notes_skipped, 3);
  assert.equal(manual.notes_clamped, 1);
  assert.deepEqual(await readTracks(), changed);
  const noNotes = await session.adjustVelocity(bass, 8, 10, -5, manual.revision);
  assert.equal(noNotes.notes_changed, 0);
  assert.equal(noNotes.revision, manual.revision);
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
  const config = { ...model.config, contextWindow: 64000 };
  await session.chat("尝试修改锁区", config, () => {});
  const requestText = model.requests[2].request.messages.map(wireText).join("\n");
  assert.match(requestText, /LOCKED_DO_NOT_MODIFY/);
  assert.match(requestText, /lockScope.*保留贝斯/);
  const resultOf = (requestIndex, id) => JSON.parse(wireText(model.requests[requestIndex].request.messages
    .find((message) => message.tool_call_id === id)));
  const blueprint = resultOf(1, "blueprint");
  const replay = resultOf(3, "blueprint");
  assert.ok(blueprint.blueprint);
  assert.equal(replay.revision_confirmed, false);
  assert.deepEqual(replay, blueprint);
  assert.deepEqual(JSON.parse(wireText((await load(root)).messages.find(m => m.toolCallId === "blueprint"))), blueprint);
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
  await session.chat("修改已解锁的贝斯", config, () => {});
  assert.equal(resultOf(5, "allowed").status, "succeeded");
  assert.equal((await session.summary()).tracks[0].note_count, 1);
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

test("settled project result uses the full engine summary beyond the 128-track model view", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  for (let index = 0; index < 129; index++) await task.addAudio("Track " + index);
  const model = await modelServer(t, (res, _, n) => n === 1
    ? invokeTool(res, "final-track", "music_arrange", { action: "create_track", kind: "midi", name: "第 130 轨" })
    : answer(res, "创建完成"));
  // The full 128-row snapshot plus static declarations cannot fit the
  // fallback 32k window. No model request or write may escape that guard.
  await assert.rejects(task.chat("创建一轨", model.config, () => {}), { code: "context_length_exceeded" });
  assert.equal(model.requests.length, 0);
  assert.equal((await task.summary()).tracks.length, 129);
  await task.chat("创建一轨", { ...model.config, contextWindow: 65536 }, () => {});
  const snapshot = JSON.parse(currentSnapshot(model.requests[0].request.messages).split("\n")[1]);
  assert.equal(snapshot.tracks.length, 128);
  assert.equal(snapshot.track_count, 129);
  const outcome = (await load(root)).lastTurnOutcome;
  assert.equal(outcome.activity.projectResult.trackCount, 130);
  assert.equal(outcome.activity.projectResult.revision, (await task.summary()).revision);
});

test("project result uses the engine name and omits placeholder titles", async () => {
  const { summarizeProjectResult } = await runtime();
  const state = { revision: 1, tracks: [], timeline: { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 } };
  for (const name of ["   ", " 我的创作 "]) assert.ok(!("title" in summarizeProjectResult({ ...state, name })));
  assert.equal(summarizeProjectResult({ ...state, name: "  夏夜 ", title: "旧名" }).title, "夏夜");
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

async function continuationFixture(t, respond, { history, config } = {}) {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { bindOperation } = await import("../src/desktop-ledger.ts");
  const state = { revision: 4, session_id: "session" };
  const live = {}, calls = [], accounting = [], usage = [], checks = [];
  const turnId = randomUUID(), controller = new AbortController();
  let chat;
  const root = await temp(t, () => chat?.close());
  if (history) await save(root, "desktop-chat.json", history);
  const fixture = { state, live, calls, accounting, usage, checks, turnId, controller, root, generation: "generation-a" };
  const host = {
    beginTurn() {},
    bind: (turn, id, rev) => bindOperation("task", fixture.generation, rev, 7, turn + id),
    event(turn, call, step, fields) {
      if (fields.stage === "request_output") accounting.push({ turn, call, step, ...fields });
      if (fields.stage === "usage") usage.push({ turn, call, step, ...fields });
    },
  };
  // Inspect the real worker's private handshake before Main validates it.
  const { ChildProcess } = require("node:child_process");
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, "spawn", function (...args) {
    const result = spawn.apply(this, args);
    this.prependListener("message", message => {
      fixture.onMessage?.(message);
      if (message.type !== "continuation-check") return;
      checks.push(structuredClone(message));
      fixture.changeBinding?.(message.binding);
    });
    return result;
  });
  chat = await createDesktopChat(root, resources, process.execPath, async (name, params, revision, context) => {
    calls.push({ name, params, revision, context });
    if (fixture.receipt) return fixture.receipt;
    if (name === "music_arrange") state.revision++;
    return { status: "succeeded", revision: state.revision };
  }, async () => {
    fixture.onSnapshot?.();
    return { ...state };
  }, async () => anchors, undefined, undefined, undefined, undefined, undefined, undefined, host);
  chat.getSyncState = () => live;
  chat.timeline = async () => fixture.timeline ?? [];
  const model = await modelServer(t, (res, request, n) => respond(res, request, n, fixture));
  const run = (budgetLimits, prompt = "继续编曲") => chat.prompt(prompt, { ...model.config, ...config }, () => {}, undefined, "detailed",
    { turnId, budgetLimits, signal: controller.signal });
  return Object.assign(fixture, { run, chat, requests: model.requests, host });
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

test("desktop model cannot close its bound project directly or in a batch", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) invokeTool(res, "close1", "music_project", { action: "close" });
    else if (n === 2) invokeTool(res, "close2", "music_batch", { steps: [{ op: "music_project", action: "close" }] });
    else answer(res, "保持打开");
  });
  await task.chat("检查工程", model.config, () => {});
  for (const {request} of model.requests) {
    const project = request.tools.find(t => t.function.name === "music_project").function;
    const actions = project.parameters.properties.action.enum;
    assert.ok(actions.includes("save") && actions.includes("set_timeline"));
    assert.ok(!actions.some(a => ["create", "open", "close"].includes(a)));
  }
  for (const n of [1, 2]) assert.match(JSON.stringify(model.requests[n].request.messages.at(-1)), /desktop_task_owns_project/);
  assert.equal((await task.addAudio("仍可编辑")).tracks.length, 1);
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

test("explicit checkpoint and gain operations need matching successful receipts", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const target = (await task.add("电贝斯", "gm.piano")).addedTrack;
  const wrong = (await task.add("合成贝斯", "gm.piano")).addedTrack;
  await task.gain(target, -6, (await task.summary()).revision);
  const initial = await task.summary();
  const model = await modelServer(t, (res, body, n) => {
    if (wireText(body.messages.at(-1)).includes("降 3")) return invokeTool(res, "wrong-"+n, "music_mix",
      { action: "update", track_id: wrong, volume_db: -9 });
    answer(res, "已完成指定的操作");
  });
  await assert.rejects(task.chat("请用 music_project 的 checkpoint_list 查询检查点数量", model.config, () => {}), { code: "missing_tool_receipt" });
  assert.equal(model.requests.length, 1);
  await assert.rejects(task.chat("把电贝斯降 3 dB", model.config, () => {}), { code: "missing_tool_receipt", resume: true });
  assert.equal((await load(root)).lastTurnOutcome.text, "");
  assert.equal((await task.summary()).tracks.find(t => t.track_id === target).mix.volume_db, -6);
  assert.equal(model.requests.length, 3); // No automatic write replay.
  assert.deepEqual(await task.summary(), initial); // Even the proposed write to the wrong track was fenced.
  const before = await task.summary();
  await task.chat("重新说明降 3 dB 的操作", model.config, () => {}, undefined, undefined, { readOnly: true });
  assert.deepEqual(await task.summary(), before);
});

test("ambiguous gain targets offer actual tracks, preserving unique names and questions", async () => {
  const { ambiguousTracks } = await import("../src/chat-verification.ts");
  const tracks = [{ track_id: "a", name: "电贝斯" }, { track_id: "b", name: "合成贝斯" }];
  assert.deepEqual(ambiguousTracks("把贝斯降一点。", tracks), tracks);
  assert.deepEqual(ambiguousTracks("把电贝斯降 3 dB", tracks), []);
  assert.deepEqual(ambiguousTracks("如果把贝斯降 3 dB 会怎样？", tracks), []);
});

test("a verified single gain edit closes with a durable local acknowledgement after one model request", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const bass = (await task.add("电贝斯", "gm.electric_bass_finger")).addedTrack;
  const synth = (await task.add("合成贝斯", "gm.synth_bass")).addedTrack;
  await task.gain(bass, -6, (await task.summary()).revision);
  await task.gain(synth, -6, (await task.summary()).revision);
  const before = await task.summary();
  const model = await modelServer(t, (res, body, n) => {
    if (n === 1) return invokeTool(res, "edit", "music_mix", { action: "update", track_id: bass, volume_db: -9 });
    answer(res, "电贝斯");
  });
  const delta = [], turnId = randomUUID(), options = { turnId, selection: { track_id: synth, revision: before.revision } };
  const config = { ...model.config, modelId: "gpt-6.2-sol", effort: "high", effortDefault: true };
  const run = () => task.chat("把电贝斯降 3 dB。", config, s => delta.push(s), undefined, undefined, options);
  const reply = await run();
  assert.equal(delta.join(""), reply);
  assert.match(reply, /电贝斯.*-6 dB.*-9 dB/);
  assert.equal(model.requests.length, 1);
  assert.equal(model.requests[0].request.reasoning_effort, "low");
  const contextOf = req => currentDirectives(req.request.messages);
  const context = contextOf(model.requests[0]);
  assert.equal(JSON.parse(currentSnapshot(model.requests[0].request.messages).split("\n")[1]).selection.track_id, synth);
  assert.deepEqual(JSON.parse(context.match(/<requested_gain_edit>\n(.*?)\n<\/requested_gain_edit>/s)[1]), {
    target_source: "explicit_name", track_id: bass, from_db: -6, requested_db: -9, expected_revision: before.revision,
  });
  const after = await task.summary();
  assert.equal(after.revision, before.revision + 1);
  assert.deepEqual(after.tracks.map(t => t.mix.volume_db), [-9, -6]);
  const saved = await load(root);
  assert.equal(saved.messages.at(-1).source, "engine-receipt");
  assert.equal(saved.messages.at(-2).toolCallId, "edit");
  await task.chat("刚才改了哪条？", model.config, () => {});
  assert.ok(model.requests[1].request.messages.some(m => m.role === "assistant" && wireText(m).includes("-9 dB")));
  assert.doesNotMatch(contextOf(model.requests[1]), /<requested_gain_edit>/);
  assert.equal(await run(), reply);
  assert.equal(model.requests.length, 2);
  assert.equal((await task.summary()).revision, after.revision);
});

test("local confirmation needs a matching engine gain and revision, a unique target and a gain-only write", async () => {
  const { confirmedGainReply, exactGainEdit } = await import("../src/chat-verification.ts");
  const state = { revision: 3, track_count: 1, tracks: [{ track_id:"b", name:"电贝斯", volume_db:-6 }], selection:{ track_id:"b" } };
  const args = { action:"update", track_id:"b", volume_db:-9 };
  const body = { status:"succeeded", revision:4, mix:{ gain_db:-9 } };
  const reply = (text, s=state, a=args, r=body) => confirmedGainReply(text, s, { name:"music_mix", arguments:a }, r, "concise");
  assert.equal(exactGainEdit("把这条降 3 dB。", state).source, "selection");
  assert.equal(exactGainEdit("把贝斯降 3 dB。", state), undefined);
  const duplicate = { ...state, track_count:2, tracks:[...state.tracks, { ...state.tracks[0], track_id:"other" }] };
  assert.equal(exactGainEdit("把电贝斯降 3 dB。", duplicate), undefined);
  assert.match(reply("把这条降 3 dB。"), /电贝斯/);
  for (const overrides of [
    ["把这条降一点"], ["把电贝斯降 3 dB，然后导出"], ["把这条降 3 dB", { ...state, selection:undefined }],
    ["把电贝斯降 3 dB", { ...state, track_count:2 }],
    ["把电贝斯降 3 dB", state, { ...args, pan:0.4 }],
    ["把电贝斯降 3 dB", state, args, { ...body, revision:3 }],
    ["把电贝斯降 3 dB", state, args, { ...body, status:"uncertain" }],
    ["把电贝斯降 3 dB", state, args, { ...body, mix:{ gain_db:-8 } }],
    ["把电贝斯降 3 dB", state, args, { ...body, mix:undefined }],
  ]) assert.equal(reply(...overrides), undefined);
});

test("a detailed response still reaches the model after a verified gain edit", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const bass = (await task.add("贝斯", "gm.piano")).addedTrack;
  await task.gain(bass,-6,(await task.summary()).revision);
  const model = await modelServer(t, (res,_body,n) => n === 1 ?
    invokeTool(res, "gain", "music_mix", { action:"update", track_id:bass, volume_db:-9 }) : answer(res,"详细说明"));
  assert.equal(await task.chat("把贝斯降 3 dB", model.config, () => {}, undefined, "detailed"), "详细说明");
  assert.equal(model.requests.length, 2);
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

test("PTC uses intermediate results for conditional edits, with bounded receipts and no intermediate model messages", async t=>{
  let task;
  const root=await temp(t,()=>task?.close());
  task=await (await runtime()).openTask(root,resources,process.execPath);
  const bass=(await task.add("PTC Bass","gm.piano")).addedTrack;
  await task.add("Leave alone","gm.piano");
  const before=await task.summary(), turnId=randomUUID();
  const code="const tracks=call('music_inspect',{view:'summary'}).tracks; let n=0; for(const t of tracks){if(t.name==='PTC Bass'){call('music_mix',{action:'update',track_id:t.track_id,volume_db:-11});n++}} return {changed:n};";
  const model=await modelServer(t,(res,_,n)=>n===1?invokeTool(res,"program-1","music_program",{code}):answer(res,"完成"));
  const ask=()=>task.chat("检查各轨并按条件编辑",model.config,()=>{},undefined,undefined,{turnId});
  assert.equal(await ask(),"完成");
  const after=await task.summary();
  assert.equal(after.revision,before.revision+1);
  assert.equal(after.tracks.find(t=>t.track_id===bass).mix.volume_db,-11);
  assert.deepEqual(after.tracks[1],before.tracks[1]);
  const result=JSON.parse(wireText(model.requests[1].request.messages.at(-1)));
  assert.deepEqual(result.output,{changed:1});assert.equal(result.steps.length,2);
  assert.equal(result.steps[1].revision,after.revision);
  assert.deepEqual(model.requests[1].request.messages.filter(m=>m.role==="tool").map(m=>m.tool_call_id),["program-1"]);
  const saved=await load(root);
  assert.deepEqual(saved.messages.filter(m=>m.role==="toolResult").map(m=>m.toolName),["music_program"]);
  assert.deepEqual(saved.lastTurnOutcome.activity.tools.map(e=>[e.name,e.phase]),[["music_program","done"],["music_inspect","done"],["music_mix","done"]]);
  await task.close();task=await (await runtime()).openTask(root,resources,process.execPath);
  assert.equal(await ask(),"完成");assert.equal(model.requests.length,2);
  assert.equal((await task.summary()).tracks.find(t=>t.track_id===bass).mix.volume_db,-11);
});

test("PTC disabled and advice-only enforce their limits on actual requests",async t=>{
  let task;const root=await temp(t,()=>task?.close());task=await (await runtime()).openTask(root,resources,process.execPath);
  const code="call('music_arrange',{action:'create_track',kind:'midi',name:'blocked'});return 1";
  const model=await modelServer(t,(res,_body,n)=>n%2?invokeTool(res,"ptc-"+n,"music_program",{code}):answer(res,"结束"));
  await task.chat("检查工程", {...model.config,ptc:false},()=>{});
  assert.ok(!model.requests[0].request.tools.some(t=>t.function.name==="music_program"));
  await task.chat("提供建议",model.config,()=>{},undefined,undefined,{readOnly:true});
  assert.ok(model.requests[2].request.tools.some(t=>t.function.name==="music_program"));
  assert.match(wireText(model.requests[3].request.messages.at(-1)),/read_only_explanation/);
  assert.equal((await task.summary()).tracks.length,0);
});

test("PTC retains partial write receipts on failure, fences replays after reopen and stops later steps on pause",async t=>{
  let task;const root=await temp(t,()=>task?.close());const open=()=>runtime().then(r=>r.openTask(root,resources,process.execPath));
  task=await open();const code="call('music_arrange',{action:'create_track',kind:'midi',name:'once'}); throw Error('fixture stop');";
  const model=await modelServer(t,(res,_body,n)=>{
    if(n===1||n===3)return invokeTool(res,"run-"+n,"music_program",{code});
    if(n===2)return fault(res,401,{message:"forced failure"});
    if(n===4)return invokeTool(res,"direct-replay","music_arrange",{name:"once",kind:"midi",action:"create_track"});
    if(n===5)return invokeTool(res,"batch-replay","music_batch",{steps:[{op:"music_create_track",kind:"midi",name:"once"}]});
    answer(res,"已核对");
  });
  const ask=()=>task.chat("按计划处理",model.config,()=>{});
  await assert.rejects(ask());
  assert.equal((await task.summary()).tracks.length,1);
  await task.close();task=await open();await ask();
  for(const n of [3,4,5]) assert.match(wireText(model.requests[n].request.messages.at(-1)),/ptc_write_already_dispatched/);
  assert.equal((await task.summary()).tracks.length,1);

  const abort=new AbortController(); const events=[];
  await task.close();task=await (await runtime()).openTask(root,resources,process.execPath,undefined,undefined,e=>{
    events.push(e);if(e.name==="music_arrange" && e.phase==="done")abort.abort();
  });
  const stopModel=await modelServer(t,res=>invokeTool(res,"cancel-program","music_program",{code:"for(const name of ['first','never']) call('music_arrange',{action:'create_track',kind:'midi',name});return true"}));
  assert.deepEqual(await task.chat("分步编辑",stopModel.config,()=>{},undefined,undefined,{signal:abort.signal}),{paused:true});
  assert.deepEqual((await task.summary()).tracks.map(t=>t.name),["once","first"]);
  assert.equal(task.getSyncState().lastTurnOutcome.activity.projectResult.trackCount, 2);
  assert.equal(events.filter(e=>e.name==="music_arrange"&&e.phase==="start").length,1);
});

test("live PTC branches on queried tracks and applies a verified edit", {skip:process.env.MUSIC_LIVE_PTC!=="1"},async t=>{
  let task;const root=await temp(t,()=>task?.close());task=await (await runtime()).openTask(root,resources,process.execPath);
  const {config}=await require("../dist/model-connection.js").modelConnection(require("node:os").homedir(),process.env.MUSIC_TEST_MODEL_PROFILE||root).current();
  const id=(await task.add("PTC Bass","gm.electric_bass_finger")).addedTrack;
  await task.add("保持原样","gm.piano");const before=await task.summary();
  await task.chat("请实际用一次 music_program 完成。程序先用 call 调用 music_inspect 的 summary，遍历返回的 tracks，仅当 name 为 PTC Bass 时，用查出的 track_id 调用 music_mix 的 update，把 volume_db 设为 -11。返回修改轨数，简单汇报。",config,()=>{},undefined,undefined,{signal:AbortSignal.timeout(90000)}).catch(async error=>{
    const saved=await load(root);
    t.diagnostic(JSON.stringify(saved.messages.filter(m=>m.role==="toolResult" || m.role==="assistant").map(m=>m.content)).slice(-4000));
    throw error;
  });
  const after=await task.summary();assert.equal(after.revision,before.revision+1);
  assert.equal(after.tracks.find(t=>t.track_id===id).mix.volume_db,-11);assert.deepEqual(after.tracks[1],before.tracks[1]);
  const receipt=(await load(root)).messages.find(m=>m.role==="toolResult"&&m.toolName==="music_program");
  assert.ok(receipt && !receipt.isError);
  const steps=JSON.parse(wireText(receipt)).steps;
  assert.ok(steps.find(s=>s.tool==="music_inspect"));assert.ok(steps.find(s=>s.tool==="music_mix"));
  t.diagnostic(config.modelId+" · "+steps.map(s=>s.tool).join(" → ")+" · revision "+before.revision+" → "+after.revision);
});

for (const ptc of [false, true]) {
  test(`live pause and reopen with ${ptc ? "PTC" : "direct tools"} applies only the remaining mix write`, {
    skip: process.env.MUSIC_LIVE_PTC !== "1",
  }, async t => {
    let task;
    const root = await temp(t, () => task?.close());
    const { modelConnection } = require("../dist/model-connection.js");
    const { config } = await modelConnection(require("node:os").homedir(), process.env.MUSIC_TEST_MODEL_PROFILE || root).current();
    const modelId = process.env.MUSIC_TEST_MODEL_ID || config.modelId;
    const requestedEffort = process.env.MUSIC_TEST_MODEL_EFFORT || config.effort;
    const effort = requestedEffort === "auto" ? undefined : requestedEffort;
    const manualMix = process.env.MUSIC_LIVE_RESUME_MANUAL_MIX === "1";
    const mixFields = manualMix ? { pan: 0.25 } : {};
    const open = onEvent => runtime().then(r =>
      r.openTask(root, resources, process.execPath, undefined, undefined, onEvent));
    const pause = new AbortController();
    const events = [];
    task = await open(event => {
      events.push(event);
      if (event.name === "music_mix" && event.phase === "done" && event.appliedRevision !== undefined) pause.abort();
    });
    const names = ["PTC Bass A", "保持原样", "PTC Bass B"];
    const ids = [];
    for (const name of names) {
      const { addedTrack, revision } = await task.add(name, "gm.piano");
      await task.gain(addedTrack, -6, revision);
      ids.push(addedTrack);
    }
    const before = await task.summary();
    const targetMix = manualMix ? "-11 dB，并在同一笔写入把该轨的 pan 设为 0.25" : "-11 dB";
    const probeFields = manualMix ? "track_id、volume_db: -11 和 pan: 0.25" : "track_id 和 volume_db: -11";
    const prompt = `先用 music_inspect 的 summary 查询实际音轨。只把名称以 PTC Bass 开头的轨道设为 ${targetMix}，按工程轨道顺序依次逐轨更新，其他轨道保持原样。每次正式写入显式传 action: update。可用 music_program 时在同一程序里查询并逐轨写入，否则使用直接音乐工具。最后报告实际修改的轨名。` +
      `如果本夹具在首笔写入后暂停，重开时先做一次幂等验证：调用直接 music_mix，省略 action，只传第一条目标轨的 ${probeFields}。预期工具拒绝此探针。然后写入剩余的目标轨。` +
      (manualMix ? "如果暂停后用户手动修改了第一条轨的增益，保留用户修改后的值。" : "");
    const chat = (text, signal, readOnly = false) => task.chat(text, { ...config, modelId, effort, ptc }, () => {}, undefined, undefined, { signal, readOnly });
    const writes = tools => tools.filter(event => event.appliedRevision !== undefined)
      .map(event => [event.location?.track_id, event.appliedRevision, event.summary]);
    const expectedWrite = (index, revision) => [ids[index], revision, `「${names[index]}」 · -11 dB`];
    const assertMixChange = (actual, prior, index, db = -11) => {
      const { gain_linear } = actual[index].mix;
      assert.ok(Math.abs(gain_linear - 10 ** (db / 20)) < 1e-12);
      assert.deepEqual(actual, prior.map((track, i) => i === index
        ? { ...track, mix: { ...track.mix, ...mixFields, gain_db: db, volume_db: db, gain_linear } } : track));
    };
    let started = performance.now();
    const paused = await chat(prompt, AbortSignal.any([pause.signal, AbortSignal.timeout(180000)]));
    const pauseMs = Math.round(performance.now() - started);
    assert.ok(pause.signal.aborted, "pause must be triggered by the first confirmed write");
    assert.deepEqual(paused, { paused: true });
    const partial = await task.summary();
    const savedPause = await load(root);
    assert.equal(savedPause.lastTurnOutcome.status, "aborted");
    assert.equal(events.some(event => event.name === "music_program"), ptc);
    assert.ok(events.some(event => event.name === "music_inspect" && event.phase === "done"));
    assert.equal(partial.revision, before.revision + 1);
    assertMixChange(partial.tracks, before.tracks, 0);
    assert.deepEqual(writes(savedPause.lastTurnOutcome.activity.tools), [expectedWrite(0, partial.revision)]);
    const programWrites = savedPause.messages
      .filter(message => message.role === "toolResult" && message.toolName === "music_program")
      .flatMap(message => JSON.parse(wireText(message)).steps)
      .filter(step => step.tool === "music_mix" && step.status === "succeeded")
      .map(step => [step.track_id, step.revision]);
    assert.deepEqual(programWrites, ptc ? [[ids[0], partial.revision]] : []);
    assert.deepEqual(savedPause.ptcRecovery.receipts.map(receipt => [receipt.track_id, receipt.action, receipt.volume_db, receipt.revision]),
      [[ids[0], "update", -11, partial.revision]]);
    started = performance.now();
    await chat("请用 music_inspect 的 summary 查看当前工程速度并报告 BPM。只读，不修改工程。",
      AbortSignal.timeout(180000), true);
    const readMs = Math.round(performance.now() - started);
    const savedRead = await load(root);
    assert.equal(savedRead.lastTurnOutcome.status, "completed");
    assert.ok(savedRead.lastTurnOutcome.activity.tools.some(e => e.name === "music_inspect" && e.phase === "done"));
    assert.deepEqual(await task.summary(), partial);
    assert.deepEqual(savedRead.ptcRecovery, savedPause.ptcRecovery);
    const beforeReopen = manualMix ? await task.gain(ids[0], -8, partial.revision) : partial;
    if (manualMix) {
      // The manual gain entry point also saves the project before returning.
      assert.equal(beforeReopen.revision, partial.revision + 2);
      assertMixChange(beforeReopen.tracks, partial.tracks, 0, -8);
      assert.deepEqual((await load(root)).ptcRecovery, savedPause.ptcRecovery);
    }
    await task.close();
    task = await open();
    const reopened = await task.summary();
    assert.deepEqual(reopened.tracks, beforeReopen.tracks);
    started = performance.now();
    await chat("请基于当前工程状态继续上一项工作。按原请求完成两个待办：执行一次幂等验证探针，收到回执后补齐剩余目标。\n原请求：" + prompt,
      AbortSignal.timeout(180000));
    const resumeMs = Math.round(performance.now() - started);
    const after = await task.summary();
    const savedResume = await load(root);
    t.diagnostic(JSON.stringify({ model: modelId, effort: effort || "auto", ptc, manualMix, pauseMs, readMs, resumeMs,
      revisions: [before.revision, partial.revision, partial.revision, reopened.revision, after.revision],
      ...(manualMix ? { manualRevision: beforeReopen.revision } : {}),
      gains: after.tracks.map(track => track.mix.volume_db),
      pans: after.tracks.map(track => track.mix.pan),
      resumeTools: savedResume.lastTurnOutcome.activity.tools.map(({ name, phase, errorCode, appliedRevision, location }) => ({
        name, phase, errorCode, appliedRevision, track: names[ids.indexOf(location?.track_id)],
      })),
    }));
    assert.equal(savedResume.lastTurnOutcome.status, "completed");
    assert.equal(after.revision, reopened.revision + 1);
    assert.deepEqual(after.timeline, before.timeline);
    assertMixChange(after.tracks, beforeReopen.tracks, 2);
    assert.deepEqual(writes(savedResume.lastTurnOutcome.activity.tools), [expectedWrite(2, after.revision)]);
    const retries = savedResume.lastTurnOutcome.activity.tools.filter(e => e.errorCode === "ptc_write_already_dispatched");
    assert.equal(retries.length, 1);
    const repeat = savedResume.messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
      .find(part => part.type === "toolCall" && part.id === retries[0].callId);
    assert.deepEqual(repeat?.arguments, { track_id: ids[0], volume_db: -11, ...mixFields });
    assert.equal(savedResume.ptcRecovery, undefined);
  });
}

test("PTC honors DAW locks and steering interrupts the remaining program without releasing another write",async t=>{
  let task,steer,track;
  const root=await temp(t,()=>task?.close());
  const turnId=randomUUID();
  task=await (await runtime()).openTask(root,resources,process.execPath,undefined,undefined,event=>{
    if(event.name==="music_mix" && event.phase==="done" && !steer) {
      steer=task.steerChat(turnId,"保留刚才的设置，不要创建音轨");
    }
  });
  track=(await task.add("锁定贝斯","gm.piano")).addedTrack;
  const lock = await task.lockScope({target:track,start_bar:0,end_bar:1,reason:"保留音符"});
  const model=await modelServer(t,(res,body,n)=>{
    if(n===1) return invokeTool(res,"lock-program","music_program",{code:`call("music_arrange",${JSON.stringify({action:"edit_midi",track_id:track,notes:[{pitch:60,start:0,length:1,velocity:90}]})}); return 1`});
    if(n===3) return invokeTool(res,"steer-program","music_program",{code:`call("music_mix",{action:"update",track_id:${JSON.stringify(track)},volume_db:-8});call("music_arrange",{action:"create_track",kind:"midi",name:"obsolete"});return 2`});
    answer(res,"已核对");
  });
  const before=await task.summary();
  await task.chat("测试锁定范围",model.config,()=>{});
  assert.match(wireText(model.requests[1].request.messages.at(-1)),/locked_scope_violation/);
  assert.equal((await task.summary()).revision,before.revision);
  // A locked track also rejects gain changes. Exercise steering on a writable track.
  assert.equal(await task.unlockScope(lock.scope_id), true);
  await task.chat("逐步调整工程",model.config,()=>{},undefined,undefined,{turnId});
  await steer;
  assert.ok(steer);const after=await task.summary();
  assert.equal(after.revision,before.revision+1);assert.equal(after.tracks.length,1);
  assert.equal(after.tracks[0].mix.volume_db,-8);
  assert.match(JSON.stringify(model.requests.at(-1).request.messages),/保留刚才的设置/);
});

test("a second failed recovery retains writes completed via direct tools after a partial PTC program", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const reopen = async () => {
    await task?.close();
    task = await (await runtime()).openTask(root, resources, process.execPath);
  };
  const step = name => ({ action: "create_track", kind: "midi", name });
  const model = await modelServer(t, (res, _body, n) => {
    if (n === 1) return invokeTool(res, "program-one", "music_program", {
      code: `call("music_arrange", ${JSON.stringify(step("one"))}); throw Error("partial");`
    });
    if (n === 2 || n === 4) return fault(res, 401, {message:"model failed after write"});
    if (n === 3 || n === 5) return invokeTool(res, "direct-" + n, "music_arrange", step("two"));
    return answer(res, "已核对");
  });
  const retry = () => task.chat("分步创建两轨", model.config, () => {});
  await reopen(); await assert.rejects(retry());
  await reopen(); await assert.rejects(retry());
  await reopen(); const before = await task.summary(); await retry();
  const after = await task.summary();
  assert.match(wireText(model.requests[5].request.messages.at(-1)), /ptc_write_already_dispatched/);
  assert.deepEqual(after.tracks.map(t => t.name), ["one","two"]);
  assert.equal(after.revision, before.revision);
});

for (const ptc of [false, true]) {
  test(`${ptc ? "PTC" : "direct tools"} respect locks, explicit targets and concurrent project edits`, async t => {
    let task;
    const root = await temp(t, () => task?.close());
    task = await (await runtime()).openTask(root, resources, process.execPath);
    const named = (await task.add("电贝斯", "gm.piano")).addedTrack;
    const selected = (await task.add("合成贝斯", "gm.piano")).addedTrack;
    await task.gain(named, -6, (await task.summary()).revision);
    await task.gain(selected, -6, (await task.summary()).revision);
    const lock = await task.lockScope({ target: named, start_bar: 0, end_bar: 1, reason: "保留音符" });
    const before = await task.summary();
    let scenario, rejected, manuallyEdited;
    const model = await modelServer(t, async (res, body) => {
      const last = body.messages.at(-1);
      if (last.role === "tool") {
        const result = JSON.parse(wireText(last));
        rejected = ptc ? result.steps[0] : result;
        return answer(res, "已停止并核对工程");
      }
      const isLock = scenario === "lock";
      const tool = isLock ? "music_arrange" : "music_mix";
      const args = isLock
        ? { action: "edit_midi", track_id: named, notes: [{ pitch: 60, start: 0, length: 1, velocity: 90 }] }
        : { action: "update", track_id: scenario === "target" ? selected : named, volume_db: -9,
            expected_revision: before.revision };
      if (scenario === "stale") {
        await task.gain(named, -7, before.revision);
        manuallyEdited = await task.summary();
      }
      return ptc
        ? invokeTool(res, scenario, "music_program", { code: `call(${JSON.stringify(tool)}, ${JSON.stringify(args)});` })
        : invokeTool(res, scenario, tool, args);
    });
    const chat = (text) => task.chat(text, { ...model.config, ptc }, () => {}, undefined, undefined, {
      selection: { track_id: selected, revision: before.revision },
    });
    scenario = "lock";
    await chat("给电贝斯第一小节加一个音符。");
    assert.equal(rejected.error_code, "locked_scope_violation");
    assert.deepEqual(await task.summary(), before);
    scenario = "target";
    await assert.rejects(chat("把电贝斯降 3 dB。"), { code: "missing_tool_receipt" });
    assert.equal(rejected.error_code, "gain_target_mismatch");
    assert.deepEqual(await task.summary(), before);
    await assert.rejects(task.gain(named, -7, before.revision), /locked_scope_violation/);
    assert.deepEqual(await task.summary(), before);
    assert.equal(await task.unlockScope(lock.scope_id), true);
    scenario = "stale";
    await assert.rejects(chat("把电贝斯降 3 dB。"), { code: "missing_tool_receipt" });
    assert.equal(rejected.error_code, "stale_expected_revision");
    const after = await task.summary();
    assert.equal(rejected.current_revision, after.revision);
    assert.ok(after.revision > before.revision);
    assert.deepEqual(after, manuallyEdited);
    assert.deepEqual(after.tracks.map(t => t.mix.volume_db), [-7, -6]);
    assert.deepEqual(after.tracks[1], before.tracks[1]);
    assert.equal((await load(root)).lastTurnOutcome.activity.tools.some(e => e.appliedRevision !== undefined), false);
  });

  for (const pause of [false, true]) {
    test(`${ptc ? "PTC" : "direct tools"} resume after ${pause ? "pause" : "failure"} with only the missing mix write`, async t => {
      let task;
      const abort = new AbortController();
      const root = await temp(t, () => task?.close());
      const open = onEvent => runtime().then(r =>
        r.openTask(root, resources, process.execPath, undefined, undefined, onEvent));
      task = await open(event => {
        if (pause && event.name === "music_mix" && event.phase === "done") abort.abort();
      });
      const ids = [];
      for (const name of ["PTC Bass A", "保持原样", "PTC Bass B"])
        ids.push((await task.add(name, "gm.piano")).addedTrack);
      for (const id of ids) await task.gain(id, -6, (await task.summary()).revision);
      const before = await task.summary();
      const mix = (track_id, volume_db = -11) => ({ action: "update", track_id, volume_db });
      const mixFields = pause ? { pan: 0 } : {};
      const firstMix = trackId => ({ ...mix(trackId), ...mixFields, session_id: before.session_id,
        expected_revision: before.revision, operation_id: "fixture-first-mix" });
      const write = (res, id, args) => invokeTool(res, id, "music_mix", args);
      const program = (res, id, code) => invokeTool(res, id, "music_program", { code });
      let recovering = false, requests = 0;
      const model = await modelServer(t, (res, body, n) => {
        if (!recovering) {
          if (ptc && n === 1) return program(res, "first-program", `
            const tracks = call("music_inspect", {view:"summary"}).tracks;
            const matches = tracks.filter(t => t.name.startsWith("PTC Bass"));
            call("music_mix", {...${JSON.stringify(firstMix(ids[0]))}, track_id:matches[0].track_id});
            ${pause
              ? 'call("music_mix", {action:"update", track_id:matches[1].track_id, volume_db:-11});'
              : 'throw Error("fixture failure after first write");'}`);
          if (!ptc && n === 1) return invokeTool(res, "inspect", "music_inspect", { view: "summary" });
          if (!ptc && n === 2) {
            const tracks = JSON.parse(wireText(body.messages.at(-1))).tracks;
            return write(res, "first", firstMix(tracks.find(t => t.name.startsWith("PTC Bass")).track_id));
          }
          return fault(res, 401, { message: "fixture failure after first write" });
        }
        // The model can omit the default action and the old session's request fields.
        if (++requests === 1) return write(res, "repeat", { track_id: ids[0], volume_db: -11, ...mixFields });
        if (requests === 2) return ptc
          ? program(res, "finish-program", `call("music_mix", ${JSON.stringify(mix(ids[2]))});`)
          : write(res, "finish", mix(ids[2]));
        return answer(res, "已核对两条目标轨");
      });
      const prompt = "先用 music_inspect 的 summary 查看音轨，只把名称以 PTC Bass 开头的轨道设为 -11 dB。可用程序化工具时使用它。";
      const chat = (text, options) => task.chat(text, { ...model.config, ptc }, () => {}, undefined, undefined, options);
      if (pause) assert.deepEqual(await chat(prompt, { signal: abort.signal }), { paused: true });
      else await assert.rejects(chat(prompt), { resume: true });
      const partial = await task.summary();
      assert.equal(partial.revision, before.revision + 1);
      assert.deepEqual(partial.tracks.map(t => t.mix.volume_db), [-11, -6, -6]);
      if (!pause) {
        // Simulate an unfinished gain saved by a version that hashed the session and operation IDs.
        const { expected_revision: _, ...oldArgs } = firstMix(ids[0]);
        const sorted = Object.fromEntries(Object.keys(oldArgs).sort().map(key => [key, oldArgs[key]]));
        const oldKey = createHash("sha256").update(JSON.stringify(["music_mix", sorted])).digest("hex");
        const history = await load(root);
        await save(root, "desktop-chat.json", { ...history, ptcRecovery: { ...history.ptcRecovery, writes: [oldKey] } });
      }
      if (pause) {
        const reader = await modelServer(t, (res, _, n) => n === 1
          ? invokeTool(res, "read-tempo", "music_inspect", { view: "summary" })
          : answer(res, "已查看当前工程速度"));
        const savedRecovery = (await load(root)).ptcRecovery;
        assert.ok(savedRecovery);
        await task.chat("只查看当前工程速度。", reader.config, () => {}, undefined, undefined, { readOnly: true });
        assert.equal((await task.summary()).revision, partial.revision);
        assert.deepEqual((await load(root)).ptcRecovery, savedRecovery);
      }
      await task.close();
      task = await open();
      const reopened = await task.summary();
      assert.notEqual(reopened.session_id, before.session_id);
      recovering = true;
      const firstResume = model.requests.length;
      await chat("请基于当前工程状态继续上一项工作。先核对已完成的改动，再处理剩余部分。\n原请求：" + prompt);
      const after = await task.summary();
      const replayResult = wireText(model.requests[firstResume + 1].request.messages.at(-1));
      assert.match(replayResult, /ptc_write_already_dispatched/);
      const resumeMessages = model.requests[firstResume].request.messages.map(wireText).join("\n");
      const recovery = JSON.parse(resumeMessages.match(/<recovered_writes>\s*([^\n]+)\s*<\/recovered_writes>/)?.[1] ?? "null");
      assert.deepEqual(recovery?.map(s => [s.track_id, s.volume_db, s.revision]), [[ids[0], -11, partial.revision]]);
      assert.equal(after.revision, reopened.revision + 1);
      assert.deepEqual(after.tracks[0], partial.tracks[0]);
      assert.deepEqual(after.tracks[1], before.tracks[1]);
      assert.deepEqual(after.timeline, before.timeline);
      assert.deepEqual(after.tracks.map(t => t.mix.volume_db), [-11, -6, -11]);
      const saved = await load(root);
      assert.equal(saved.ptcRecovery, undefined);
      const writes = saved.lastTurnOutcome.activity.tools.filter(e => e.appliedRevision !== undefined);
      assert.deepEqual(writes.map(e => [e.location?.track_id, e.appliedRevision]), [[ids[2], after.revision]]);
      assert.match(writes[0].summary, /PTC Bass B.*-11 dB/);
    });
  }
}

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

test("joint phrase review reaches the next model request and respects an actual Lead lock", async t => {
  let session;
  const root = await temp(t, () => session?.close());
  session = await (await runtime()).openTask(root, resources, process.execPath);
  const lead = (await session.add("主旋律", "gm.piano")).addedTrack;
  const backing = (await session.add("和声", "gm.piano")).addedTrack;
  const setup = await modelServer(t, (res, request, n) => {
    if (n <= 2) return invokeTool(res, "phrase-" + n, "music_arrange", {
      action: "edit_midi", track_id: n === 1 ? lead : backing,
      notes: Array.from({ length: 8 }, (_, i) => ({
        start: i * 4, pitch: (n === 1 ? 72 : 60) + i % 4, length: 1, velocity: 75,
      })),
    });
    answer(res, "两轨已写入。");
  });
  await session.chat("编曲，给主旋律和和声各写八小节。", setup.config, () => {});
  const lock = await session.lockScope({ target: lead, start_bar: 4, end_bar: 8 });
  const before = await session.summary();
  const model = await modelServer(t, (res, request, n) => {
    if (n === 1 || n === 3) return invokeTool(res, "review-" + n, "music_analyze",
      { mode: "midi", start_bar: 0, end_bar: 8 });
    answer(res, "已对照两句。");
  });
  const review = async () => {
    await session.chat("检查八小节编曲中旋律与伴奏的关系。", model.config, () => {}, undefined, undefined, { readOnly: true });
    return JSON.parse(wireText(model.requests.at(-1).request.messages.findLast(m => m.role === "tool")));
  };
  const locked = await review();
  assert.equal(locked.phrase_review?.lead_relation, "repeat");
  assert.deepEqual(locked.phrase_review.locked_tracks, [lead]);
  assert.equal(locked.phrase_decision, undefined);
  await session.unlockScope(lock.scope_id);
  const free = await review();
  assert.deepEqual(free.phrase_review.locked_tracks, []);
  assert.equal((await session.summary()).revision, before.revision);
  const write = await modelServer(t, (res, request, n) => {
    if (n === 1) return invokeTool(res, "answer-gap", "music_arrange", {
      action: "edit_midi", track_id: backing, notes: [{ start: 18, pitch: 64, length: 0.5, velocity: 62 }],
    });
    answer(res, "已加入一个回应音。");
  });
  await session.chat("编曲调整，只在和声轨第 5 小节第 3 拍加一个半拍的 E4。", write.config, () => {});
  const receipt = JSON.parse(wireText(write.requests.at(-1).request.messages.findLast(m => m.role === "tool")));
  assert.equal(receipt.phrase_review, undefined);
  assert.equal(receipt.track_id, backing);
  assert.equal(receipt.revision, before.revision + 1);
  assert.deepEqual(receipt.written_range, { start_bar: 4, end_bar: 5 });
  assert.equal(receipt.phrase_decision, undefined);
  assert.equal((await session.summary()).revision, before.revision + 1);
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

test("desktop chat snapshots reflect the actual dirty flag before and after saving", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const { addedTrack, revision } = await task.add("钢琴", "gm.piano");
  await task.mix(addedTrack, "mute", true, revision);
  const model = await modelServer(t, (res, _, n) => n === 1
    ? invokeTool(res, "save", "music_project", { action: "save" }) : answer(res, "收到"));
  for (const [text, dirty] of [["保存工程", true], ["查看工程状态", false]]) {
    assert.equal((await task.summary()).dirty, dirty);
    const index = model.requests.length;
    await task.chat(text, model.config, () => {});
    const snapshot = currentSnapshot(model.requests[index].request.messages);
    assert.equal(JSON.parse(snapshot.split("\n")[1]).dirty, dirty);
  }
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

test("undo and redo are scoped to the explicitly observed history revision, not repeated writes", async () => {
  const {writeFingerprint}=await import("../src/ptc.ts");
  const key=(edit_action,expected_revision)=>writeFingerprint("music_arrange",{
    action:"desktop_edit",track_id:"track",edit_steps:[],edit_action,expected_revision});
  for(const a of ["undo","redo"]){
    assert.equal(key(a,2),key(a,2));
    assert.notEqual(key(a,2),key(a,4));
  }
  assert.equal(key("apply",2),key("apply",4));
});

test("PTC stem audits rerun after a mix change and at the same revision", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const track = (await task.add("声部", "gm.piano")).addedTrack;
  const code = "const audit=call('music_analyze',{mode:'stem_audit',start_bar:0,end_bar:1}); return audit.revision";
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "setup", "music_arrange", {
      action:"edit_midi", track_id:track, notes:[{start:0,length:1,velocity:80,pitch:67}],
    });
    if (n === 3) return invokeTool(res, "mix", "music_mix", {action:"update",track_id:track,volume_db:-9});
    if ([2,4,5].includes(n)) return invokeTool(res, "render-"+n, "music_program", {code});
    answer(res,"已复查");
  });
  await task.chat("写入测试片段，测量分轨并调整音量后复查。",model.config,()=>{});
  const result = n => JSON.parse(wireText(model.requests[n].request.messages.at(-1)));
  assert.equal(result(2).status, "succeeded");
  assert.equal(result(4).status, "succeeded");
  assert.equal(result(4).steps[0].revision, result(2).steps[0].revision + 1);
  assert.equal(result(5).status, "succeeded");
  assert.equal(result(5).steps[0].revision, result(4).steps[0].revision);
});

test("explicit analysis matches the requested mode, including stem render receipts", async () => {
  const { missingReceipt } = await import("../src/chat-verification.ts");
  const check = mode => missingReceipt("请用 music_analyze(mode=stem_audit,start_bar=16,end_bar=24) 复核",
    "已检查", {revision:1}, [{name:"music_analyze", arguments:{mode}}]);
  assert.equal(check("stem_audit"), undefined);
  assert.match(check("midi"), /music_analyze\.stem_audit/);
});

test("arrangement requests retain the full current user, tool arguments and receipts", async t => {
  let session;
  const root = await temp(t, () => session?.close());
  session = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "initial-analysis", "music_analyze", { mode: "midi", start_bar: 2, end_bar: 7 });
    if (n === 2) return invokeTool(res, "summary-check", "music_inspect", { view: "summary" });
    answer(res, "完成");
  });
  const user = "创作一首器乐曲，先检查第二个乐段";
  await session.chat(user, model.config, () => {});
  assert.equal(model.requests.length, 3);
  for (const { request } of model.requests.slice(1)) {
    assert.ok(request.messages.some(m => m.role === "user" && wireText(m).includes(user)));
    const call = request.messages.flatMap(m => m.tool_calls ?? []).find(c => c.id === "initial-analysis");
    assert.deepEqual(JSON.parse(call.function.arguments), { mode: "midi", start_bar: 2, end_bar: 7 });
    const receipt = request.messages.find(m => m.role === "tool" && m.tool_call_id === "initial-analysis");
    assert.equal(JSON.parse(wireText(receipt)).phrase_review.status, "missing_lead");
  }
});

test("PTC allows 24 programs in one turn and protects both source and write fingerprints", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const code = "call('music_arrange',{action:'create_track',kind:'midi',name:'once'});return 1";
  const model = await modelServer(t, (res, _, n) => {
    if (n <= 2) return invokeTool(res, "program-" + n, "music_program", { code });
    if (n === 3) return invokeTool(res, "program-3", "music_program", { code: code + ";return 2" });
    if (n <= 26) return invokeTool(res, "program-" + n, "music_program", { code: "return " + n });
    answer(res, "完成");
  });
  await task.chat("分步准备编曲", model.config, () => {});
  const receipt = n => JSON.parse(wireText(model.requests[n].request.messages.at(-1)));
  assert.equal(receipt(1).steps[0].status, "succeeded");
  assert.match(receipt(2).error_code, /ptc_write_already_dispatched/);
  assert.match(receipt(3).error_code, /ptc_write_already_dispatched/);
  assert.equal(receipt(25).output, 25);
  assert.equal(receipt(26).error_code, "ptc_program_limit");
  assert.deepEqual((await task.summary()).tracks.map(t => t.name), ["once"]);
});

test("PTC wrappers and cached subcalls share the hard turn limit", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, (res, _, n) => {
    if (n <= 5) return invokeTool(res, "steps-" + n, "music_program", {
      code: "for(let i=0;i<64;i++) call('music_inspect',{view:'discover'});return 64",
    });
    answer(res, "完成");
  });
  await assert.rejects(task.chat("分批核对能力", model.config, () => {}), { code: "tool_calls_exceeded" });
  assert.equal(model.requests.length, 4);
  const outcome = (await load(root)).lastTurnOutcome;
  assert.equal(outcome.activity.budget.toolCalls, 256);
  assert.equal(outcome.activity.budget.readonlyCacheHits, 251);
  assert.equal(outcome.activity.tools.filter(tool => tool.name === "music_inspect").length, 252);
  assert.equal(outcome.activity.tools.filter(tool => tool.name === "music_program").length, 4);
});


test("desktop sends skills dynamically, loads locally and excludes skill calls from PTC", async t => {
  let chat;
  const root = await temp(t, () => chat?.close());
  const fixtureResources = path.join(root, "runtime");
  const directory = path.join(fixtureResources, "skills", "test-phrasing-fixture");
  await mkdir(directory, { recursive: true });
  for (const worker of ["pi-worker.mjs", "ptc-worker.mjs"])
    await copyFile(path.join(resources, worker), path.join(fixtureResources, worker));
  const skillFile = path.join(directory, "SKILL.md");
  await writeFile(skillFile,
    "---\nname: 特殊分句\ndescription: 乐句编排触发\n---\n临时分句规则");
  const { createDesktopChat } = await import("../src/chat-service.ts");
  chat = await createDesktopChat(root, fixtureResources, process.execPath, async () => {
    assert.fail("a host skill must not reach MCP");
  }, async () => ({ revision: 6 }), async () => anchors);
  const args = { action: "load", skill_id: "test-phrasing-fixture" };
  const model = await modelServer(t, (res, request, n) => {
    if (n === 1) return answer(res, "开始");
    if (n === 2) return invokeTool(res, "load-skill", "music_skill", args);
    if (n === 3) return invokeTool(res, "ptc-skill", "music_program", {
      code: `return call("music_skill", ${JSON.stringify(args)})`,
    });
    if (n === 5) return invokeTool(res, "before-fold", "music_skill", args);
    if (n === 6) return invokeTool(res, "after-fold", "music_skill", args);
    answer(res, "已完成");
  });
  const ask = (text, config = model.config) => chat.prompt(text, config, () => {});
  await ask("请给出编排建议", { ...model.config, skills: [{ name: "旧版说明", body: "旧版动态正文" }] });
  await ask("请给出编排建议");
  const [initial, next, loaded, isolated] = model.requests.map(entry => entry.request);
  const sys = request => request.messages.find(message => message.role === "system").content;
  assert.equal(sys(initial), sys(next));
  assert.doesNotMatch(sys(initial), /旧版动态正文|乐句编排触发|临时分句规则/);
  const dynamic = request => currentDirectives(request.messages);
  assert.match(dynamic(initial), /旧版动态正文/);
  assert.match(dynamic(next), /\$test-phrasing-fixture.*乐句编排触发/);
  assert.doesNotMatch(dynamic(next), /旧版动态正文|临时分句规则/);
  assert.equal(wireText(loaded.messages.find(message => message.tool_call_id === "load-skill")), "临时分句规则");
  assert.match(wireText(isolated.messages.find(message => message.tool_call_id === "ptc-skill")), /ptc_use_individual_music_tools/);
  assert.deepEqual((await load(root)).lastTurnOutcome.activity.skills, [
    { id: "test-phrasing-fixture", name: "特殊分句", via: "loaded" },
  ]);

  await writeFile(skillFile, "---\nname: 特殊分句\ndescription: 大段测试触发\n---\n" + "音🎵".repeat(2000));
  await ask("请给出编排建议", { ...model.config, contextWindow: 65536, skills: [{ name: "预算夹具", body: "字".repeat(5000) }] });
  const [, beforeFold, reloaded] = model.requests.slice(4).map(entry => entry.request);
  assert.doesNotMatch(model.requests[4].request.messages.map(wireText).join("\n"), /旧版动态正文|临时分句规则/);
  const resultText = (request, id) => wireText(request.messages.find(message => message.tool_call_id === id));
  const firstBody = resultText(beforeFold, "before-fold");
  assert.match(firstBody, /skill_budget_exhausted/);
  assert.deepEqual((await load(root)).lastTurnOutcome.activity.skillWarnings, ["skill_budget_exhausted: $test-phrasing-fixture"]);
  assert.doesNotMatch(firstBody, /音🎵/);
  assert.equal(resultText(reloaded, "after-fold"), firstBody);
  assert.equal(sys(reloaded), sys(initial));
});

test("active gain automation prevents a static fader shortcut confirmation", async () => {
  const { confirmedGainReply, exactGainEdit, missingReceipt } = await import("../src/chat-verification.ts");
  const automation_summary = { has_automation: true, active_parameters: ["gain_db"], overrides_static_after_first_point: true };
  const track = { track_id: "p", name: "钢琴", volume_db: -4 };
  const state = { revision: 1, track_count: 1, tracks: [track] };
  const automated = { ...state, tracks: [{ ...track, automation_summary }] };
  const text = "把钢琴降 2 dB";
  const call = { name: "music_mix", arguments: { action: "update", track_id: "p", volume_db: -6 } };
  const receipt = { status: "succeeded", revision: 2, mix: { gain_db: -6 } };
  assert.equal(exactGainEdit(text, automated), undefined);
  assert.equal(confirmedGainReply(text, automated, call, receipt, "concise"), undefined);
  assert.equal(confirmedGainReply(text, state, call, { ...receipt, automation_summary }, "concise"), undefined);
  assert.match(missingReceipt(text, "已将音量调低 2 dB", automated, [call]), /首个控制点/);
  assert.equal(missingReceipt(text, "已将静态推子调低 2 dB，首点之后由增益自动化覆盖。", automated, [call]), undefined);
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

test("batch gain verification accepts music_mix update and protects the resolved target", async t => {
  const { missingReceipt } = await import("../src/chat-verification.ts");
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const state = { revision: 3, track_count: 2, tracks: [
    { track_id: "bass", name: "贝斯", volume_db: 0 }, { track_id: "other", name: "钢琴", volume_db: 0 },
  ] };
  const gain = { op: "music_mix", action: "update", track_id: "bass", volume_db: -3 };
  const prompt = "把贝斯降 3 dB";
  const result = name => missingReceipt(prompt, "已降低贝斯音量", state, [{
    name: "music_batch", arguments: { steps: [{ ...gain, op: name }] },
  }]);
  assert.equal(result("music_mix"), undefined);
  assert.equal(result("music_mix_update"), undefined);
  let chats;
  const root = await temp(t, () => chats?.close());
  const calls = [];
  chats = await createDesktopChat(root, resources, process.execPath,
    async (name, args) => {
      calls.push([name, args]);
      return { status: "succeeded", revision: 4, steps: [{ index: 0, response: { mix: { gain_db: -3 }, revision: 4 } }] };
    }, async () => state, async () => anchors);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "wrong", "music_batch", { steps: [{ ...gain, track_id: "other" }] });
    if (n === 2) return invokeTool(res, "right", "music_batch", { steps: [gain] });
    answer(res, "已降低贝斯音量");
  });
  await chats.prompt(prompt, model.config, () => {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].steps[0].track_id, "bass");
  assert.match(wireText(model.requests[1].request.messages.at(-1)), /gain_target_mismatch/);
  const { lastTurnOutcome } = await load(root);
  assert.equal(lastTurnOutcome.writeState, "confirmed");
  assert.equal(lastTurnOutcome.confirmedRevision, 4);
  assert.equal(lastTurnOutcome.phase, "settled");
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

test("batch compaction keeps step indexes and fragment IDs under payload pressure", async () => {
  const { batchSteps, compactBatchReceipt, foldOlderTurns, shortenToolResult } = await import("../src/context-optimizer.ts");
  const calls = Array.from({ length: 4 }, () => ({ op: "music_arrange" }));
  const body = {
    status: "failed", partial_failure: true, stop_on_error: true, failed_step_indexes: [2],
    steps: [{ index: 2, response: { error_code: "invalid_input" } },
      { index: 0, response: { clip_id: "clip-1", region_id: "region-2", section_flow: long.repeat(100) } }],
  };
  const resolved = batchSteps(calls, body, true);
  assert.deepEqual(resolved.map(step => step.status), ["succeeded", "unknown", "failed", "skipped"]);
  const normalized = { ...body, steps: resolved.map(({ index, status, response }) => ({ index, response: { ...response, status } })) };
  const verify = receipt => {
    assert.deepEqual(receipt.completed_step_indexes, [0]);
    assert.deepEqual(receipt.failed_step_indexes, [2]);
    assert.deepEqual(receipt.skipped_step_indexes, [3]);
    assert.deepEqual(receipt.unknown_step_indexes, [1]);
    assert.equal(receipt.steps[0].clip_id, "clip-1");
    assert.equal(receipt.steps[0].region_id, "region-2");
  };
  verify(compactBatchReceipt(normalized, 256));
  const result = { ...tool("batch", normalized), toolName: "music_batch" };
  verify(JSON.parse(wireText(shortenToolResult(result, 256))));
  const turns = [user("older"), assistant(call("batch", "music_batch", { steps: calls })), result, assistant(block("ok")),
    user("latest"), assistant(block("ok"))];
  // Failed/unknown steps need the complete original evidence for recovery.
  const audit = structuredClone(turns);
  assert.deepEqual(foldOlderTurns({ messages: turns }, 1), audit);
  assert.deepEqual(turns, audit);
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

test("Batch 1 validates stable operation bindings and redacts diagnostics from scratch", async () => {
  const { buildDiagnosticBundle, bindOperation } = await runtime();
  const args = ["task", "generation", 3, 7, "turn/call"];
  const binding = bindOperation(...args);
  assert.deepEqual(bindOperation(...args), binding);
  for (let i = 0; i < args.length; i++)
    assert.notEqual(bindOperation(...args.map((x, j) => j !== i ? x : typeof x === "number" ? x + 1 : x + "x")).operation_id, binding.operation_id);
  const secret = "sk-secret http://user:password@proxy.local /home/name/private C:\\Users\\test\\file";
  const malicious = { args: { token: secret }, proxy: { credentials: secret }, log: secret, stack: secret };
  const diagnostic = buildDiagnosticBundle({ ...malicious, desktopVersion: "0.1.6", engineVersion: secret,
    protocol: secret, stage: "streaming", errorCode: secret, durationMs: 4, project_revision: 3, engine_revision: 7,
    receipts: [secret, malicious, { ...malicious, status: "completed", writeState: "confirmed", errorCode: secret,
      confirmedRevision: 3, durationMs: { nested: secret }, message: secret }],
    ledger: { ...malicious, summaryId: binding.operation_id, gap: "ENOSPC", dropped: 2 } });
  const json = JSON.stringify(diagnostic);
  assert.doesNotMatch(json, /secret|proxy|password|home|Users|stack|token|credentials|private/);
  assert.deepEqual(JSON.parse(json), { schemaVersion: 1, desktopVersion: "0.1.6", stage: "streaming", durationMs: 4,
    project_revision: 3, engine_revision: 7, receipts: [{ status: "completed", writeState: "confirmed", confirmedRevision: 3 }],
    ledger: { dropped: 2, gap: "ENOSPC", summaryId: binding.operation_id } });
});

test("Desktop score budget re-exports every Core projection", async () => {
  const desktop = await import("../src/score-budget.ts");
  const core = await import("../../music_agent_core/packages/pi-core/src/score-budget.ts");
  assert.deepEqual(Object.keys(desktop), Object.keys(core));
  for (const name of Object.keys(core)) assert.strictEqual(desktop[name], core[name], name);
});

test("score pages append on wire across direct, nested batch and PTC inspections with a single page on disk", async t => {
  let chat;
  const root = await temp(t, () => chat?.close());
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const scope = { view: "score_summary", start_beat: 0, end_beat: 64 };
  const inspect = { op: "music_inspect", ...scope };
  const nested = { steps: [inspect, { op: "music_batch", steps: [inspect, inspect] }] };
  let calls = 0;
  const response = (name, args) => name === "music_batch"
    ? { status: "succeeded", revision: 20, steps: args.steps.map((step, index) =>
        ({ index, response: response(step.op, step) })) }
    : { status: "succeeded", session_id: "demo", revision: 20, score_summary: {
        revision: 20, window: { start_beat: args.start_beat, end_beat: args.end_beat },
        offset: ++calls, next_page: calls + 10, rows: ["谱".repeat(1700)] } };
  chat = await createDesktopChat(root, resources, process.execPath, async (name, args) => response(name, args),
    async () => ({ revision: 20 }), async () => anchors);
  const code = "const a=[];for(let i=0;i<5;i++)a.push(call('music_inspect',{view:'score_summary',start_beat:i,end_beat:i+64}));return a";
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "score-a", "music_inspect", scope);
    if (n === 2) return invokeTool(res, "score-b", "music_inspect", { ...scope, start_beat: 4 });
    if (n === 3) return invokeTool(res, "score-c", "music_inspect", { ...scope, start_beat: 8 });
    if (n === 4) return invokeTool(res, "nested", "music_batch", nested);
    if (n === 5) return invokeTool(res, "five", "music_program", { code });
    answer(res, "已读取");
  });
  await chat.prompt("按窗口检查跨轨起音和尾音", { ...model.config, contextWindow: 128_000 }, () => {});
  function check(bodies, offsets, budget) {
    const full = [];
    JSON.stringify(bodies, (key, value) => {
      if (key === "score_summary") full.push(value);
      return value;
    });
    assert.deepEqual(full.map(page => page.offset), offsets);
    assert.ok(full.every(page => page.revision === 20));
    const bytes = full.reduce((sum, page) => sum + Buffer.byteLength(JSON.stringify(page)), 0);
    assert.ok(bytes > 4900 * full.length && bytes <= budget);
    assert.doesNotMatch(JSON.stringify(bodies), /ptc_output_too_large/);
  }
  let prefix = [], wire;
  for (const [i, offsets] of [[1], [1, 2], [1, 2, 3], [1, 2, 3, 6], [1, 2, 3, 6]].entries()) {
    wire = model.requests[i + 1].request.messages.filter(m => m.role === "tool");
    assert.deepEqual(wire.slice(0, -1), prefix);
    prefix = wire;
    check(wire.map(m => JSON.parse(wireText(m))), offsets, 24 * 1024);
  }
  const batch = JSON.parse(wireText(wire.at(-2)));
  assert.deepEqual(batch.steps[1].batch.steps.map(step => step.score_ref.next_page), [15, 16]);
  const program = JSON.parse(wireText(wire.at(-1)));
  assert.equal(program.score_truncated, true);
  assert.equal(program.score_ref.next_page, 21);
  assert.deepEqual(program.output.map(step => step.score_ref.next_page), [17, 18, 19, 20, 21]);
  const saved = (await load(root)).messages.filter(m => m.role === "toolResult").map(m => JSON.parse(m.content[0].text));
  check(saved, [11], 6144);
  assert.equal(calls, 11);
  assert.equal(saved[0].score_ref.next_page, 11);
  assert.equal(saved.at(-1).output.length, 5);
  assert.ok(saved.at(-1).output.every(o => o.score_ref && !o.score_summary));
});

test("active score budget retains the exact 24 KiB prefix, then degrades new pages with cursors and errors", async () => {
  const { budgetActiveScoreMessages, budgetScoreMessages } = await import("../src/score-budget.ts");
  const page = { revision: 8, window: { start_beat: 2, end_beat: 4 }, offset: 1, next_page: 6, rows: [""] };
  const sizedPage = size => ({ ...page, rows: ["a".repeat(size - Buffer.byteLength(JSON.stringify(page)))] });
  const first = tool("first", { score_summary: sizedPage(24 * 1024) });
  const note_diagnostics = [{ reason: "outside_target" }];
  const failed = tool("failed", { status: "failed", error_code: "partial", note_diagnostics, steps: [
    { score_summary: { ...page, offset: 6, next_page: 11, omitted_count: 5, carry_unknown: true,
      status: "failed", error_code: "partial_page", error_category: "tool", note_diagnostics } },
  ] }, true);
  const original = structuredClone(failed);
  const projected = budgetActiveScoreMessages([first, failed]);
  assert.equal(projected[0], first);
  assert.equal(budgetActiveScoreMessages([first])[0], first);
  const reduced = JSON.parse(projected[1].content[0].text);
  assert.equal(projected[1].isError, true);
  assert.equal(reduced.error_code, "partial");
  assert.deepEqual(reduced.note_diagnostics, note_diagnostics);
  assert.deepEqual(reduced.steps[0], { score_truncated: true, score_ref: {
    revision: 8, window: page.window, offset: 6, next_page: 11, omitted_count: 5, carry_unknown: true,
    status: "failed", error_code: "partial_page", error_category: "tool", note_diagnostics,
  } });
  assert.deepEqual(failed, original);
  const [over] = budgetActiveScoreMessages([tool("over", { score_summary: sizedPage(24 * 1024 + 1) })]);
  assert.equal(JSON.parse(over.content[0].text).score_truncated, true);

  const saved = budgetScoreMessages([tool("exact", { score_summary: sizedPage(6144) }),
    tool("over", { score_summary: sizedPage(6145) })]).map(message => JSON.parse(message.content[0].text));
  assert.equal(Buffer.byteLength(JSON.stringify(saved[0].score_summary)), 6144);
  assert.equal(saved[1].score_truncated, true);
  assert.equal(saved[1].score_ref.next_page, 6);
});

test("score history folding keeps revision, window, cursor and error when an older revision arrives last", async () => {
  const { budgetScoreMessages } = await import("../src/score-budget.ts");
  const { shortenToolResult } = await import("../src/context-optimizer.ts");
  const score = revision => ({ revision, window: { start_beat: 2, end_beat: 4 }, next_page: 6, rows: ["长".repeat(100)] });
  const history = budgetScoreMessages([tool("new", { score_summary: score(4) }),
    tool("old", { status: "failed", error_code: "partial", score_summary: score(3) }, true)]);
  const parse = m => JSON.parse(m.content[0].text);
  assert.equal(parse(history[0]).score_summary.revision, 4);
  const reduced = parse(shortenToolResult(history[1], 90));
  assert.equal(reduced.error_code, "partial");
  assert.deepEqual(reduced.score_ref, { revision: 3, window: score(3).window, next_page: 6 });
});

test("Desktop and Pi retain the same full page when old score revisions are unconfirmed", async () => {
  const { buildContextWithSystemHook } = await import("../../music_agent_core/packages/pi-core/src/pi-session-bridge.ts");
  const { MusicInvariantsMemory } = await memoryModule();
  const { emptyUsage } = await contextManager();
  const page = revision => ({ revision, offset: 0, next_page: 1, rows: ["x".repeat(1200)] });
  const history = [2, 1].flatMap(revision => {
    const id = "page-" + revision;
    return [user("查看总谱"), assistant(call(id, "music_inspect", { view: "score_summary" })),
      tool(id, { status: "succeeded", revision, revision_confirmed: false, score_summary: page(revision) }),
      { ...assistant(block("查看完毕")), usage: { ...emptyUsage(), totalTokens: 125_000 } }];
  });
  const audit = structuredClone(history);
  const desktop = await flashStream(history);
  assert.equal((await desktop.request()).stopReason, "stop");
  const hook = buildContextWithSystemHook({ instruction: "test", memory: new MusicInvariantsMemory(), keepRecentToolTurns: 0 });
  const pi = await hook({ messages: [desktop.current[0], ...history, desktop.current[1]] });
  const receipts = messages => messages.filter(m => m.role === "toolResult").map(m => JSON.parse(m.content[0].text));
  const expected = receipts(desktop.packets[0]);
  assert.deepEqual(expected[0].score_summary, page(2));
  assert.equal(expected[1].score_ref.revision, 1);
  assert.equal(expected[1].score_summary, undefined);
  assert.deepEqual(receipts(pi.messages), expected);
  for (const messages of [desktop.packets[0], pi.messages]) {
    for (const message of messages.filter(m => m.stopReason === "stop")) assert.deepEqual(message.usage, emptyUsage());
  }
  assert.deepEqual(history, audit);
});

test("score pending history flush retains the latest page within the 6,144 byte storage budget", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { emptyHistory } = await contextManager();
  const root = await temp(t);
  const page = { revision: 3, offset: 0, next_page: 12, rows: [""] };
  const sized = (offset, size) => ({ ...page, offset, rows: ["a".repeat(size - Buffer.byteLength(JSON.stringify(page)))] });
  const next = { ...emptyHistory(), lastCommittedTurnId: "pending", lastTurnOutcome: { status: "completed", text: "done" },
    messages: [user("check"), assistant(call("a"), call("b"), call("c")),
      tool("a", { score_summary: sized(0, 6144) }), tool("b", { score_summary: sized(1, 6144) }),
      tool("c", { score_summary: sized(2, 6145) }), assistant(block("done"))] };
  await save(root, "desktop-chat-pending.json", { turnId: "pending", text: "check", next });
  const chat = await createDesktopChat(root, resources, process.execPath, async () => assert.fail(),
    async () => ({ revision: 3 }), async () => anchors);
  t.after(() => chat.close());
  const [a, b, c] = (await load(root)).messages.filter(m => m.role === "toolResult").map(m => JSON.parse(m.content[0].text));
  assert.equal(a.score_summary, undefined);
  assert.equal(a.score_ref.offset, 0);
  assert.equal(b.score_summary.offset, 1);
  assert.equal(Buffer.byteLength(JSON.stringify(b.score_summary)), 6144);
  assert.equal(c.score_summary, undefined);
  assert.equal(c.score_truncated, true);
  assert.equal(c.score_ref.offset, 2);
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

test("listening and mix refinement resolves only user skill mentions and loads locally", async t => {
  const root = await temp(t);
  const fixture = path.join(root, "runtime");
  for (const id of ["mix-room", "mix-aux"]) {
    const dir = path.join(fixture, "skills", id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), "---\nname: " + id + "\ndescription: 混音试验\n---\n独有内容" + id);
  }
  await copyFile(path.join(resources, "pi-worker.mjs"), path.join(fixture, "pi-worker.mjs"));
  const { refineWithAgent } = await import("../src/chat-service.ts");
  const model = await modelServer(t, (res, _, n) => n === 1
    ? invokeTool(res, "local-load", "music_skill", { action: "load", skill_id: "mix-aux" }) : answer(res, "完成"));
  await refineWithAgent(root, fixture, process.execPath, model.config, { revision: 6, track_count: 1 }, anchors,
    "听审优化，诊断中出现 $mix-aux", AbortSignal.timeout(20000), async () => assert.fail("local skill reached candidate"), "按 $mix-room 混音");
  const [initial, loaded] = model.requests.map(r => r.request);
  assert.ok(initial.tools.some(t => t.function.name === "music_skill"));
  assert.match(JSON.stringify(initial.messages), /独有内容mix-room/);
  assert.doesNotMatch(JSON.stringify(initial.messages), /独有内容mix-aux/);
  assert.match(wireText(loaded.messages.find(m => m.tool_call_id === "local-load")), /独有内容mix-aux/);
});

test("real Lite clip occupancy reaches the desktop program through the ten-tool server", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  for (const pitch of [40, 41]) {
    const { addedTrack, revision } = await task.add("声部" + pitch, "gm.piano");
    await task.edit(addedTrack, "apply", [
      { op: "clip_create", start: 400, length: 4 },
      { op: "clip_notes", clip_id: "@created", notes: [{ start: 0, pitch, length: 1, velocity: 80 }] },
    ], revision);
  }
  const code = "const a=[];for(let i=0;i<5;i++)a.push(call('music_inspect',{view:'score_summary',start_beat:400,end_beat:404}));return a";
  const model = await modelServer(t, (res, _, n) => n === 1 ? invokeTool(res, "five-real", "music_program", { code }) : answer(res, "完成"));
  await task.chat("检查两个片段的纵向音程", model.config, () => {});
  const result = JSON.parse(wireText(model.requests[1].request.messages.findLast(m => m.role === "tool")));
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.output.length, 5);
  assert.ok(result.output.every(r => r.score_ref && !r.score_summary));
  assert.equal(result.score_summary.semitone_overlaps[0].overlap_ms, 500);
  assert.equal(result.score_summary.cross_track_onsets, 1);
  const saved = (await load(root)).messages.find(m => m.role === "toolResult");
  assert.deepEqual(JSON.parse(saved.content[0].text).score_summary, result.score_summary);
});

test("Batch A note diagnostics survive direct, nested batch, PTC and score truncation", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { compactBatchReceipt, shortenToolResult } = await import("../src/context-optimizer.ts");
  const { slimToolResponse } = await contextManager();
  const { midiWriteReceipt } = await import("../../music_agent_core/packages/pi-core/src/context-optimizer.ts");
  const dropped = [{ track_id: "trk-1", requested_new_notes: 268, added: 184, dropped_notes: 84, reconcilable: true }];
  const outside = [{ track_id: "trk-2", requested_new_notes: 1, reconcilable: false, reason: "execution_failed",
    out_of_bounds: { pitch: 40, bar_number: 32, start_beat: 127.5, end_beat: 128.3, boundary_limit: 128 } }];
  const ok = { status: "succeeded", revision: 2, note_diagnostics: dropped, protection_diff: [long.repeat(50)] };
  const failure = { status: "failed", error_code: "note_outside_range", note_diagnostics: outside };
  assert.deepEqual(midiWriteReceipt(ok).note_diagnostics, dropped);
  const direct = slimToolResponse("music_revise", ok);
  assert.ok(direct.payload_truncated);
  assert.deepEqual(direct.note_diagnostics, dropped);
  assert.deepEqual(slimToolResponse("music_revise", failure).note_diagnostics, outside);
  const nested = { steps: [{ index: 0, response: { steps: [{ index: 0, response: ok }, { index: 1, response: failure }] } }] };
  const batch = compactBatchReceipt(nested, 100);
  assert.deepEqual(batch.steps[0].batch.steps.map(step => step.note_diagnostics), [dropped, outside]);
  const parse = message => JSON.parse(wireText(message));
  const shorten = (body, name) => parse(shortenToolResult({ ...tool("id", body), toolName: name }, 90));
  assert.deepEqual(shorten(batch, "music_batch").steps[0].batch.steps[1].note_diagnostics, outside);
  const score_summary = { revision: 2, window: { start_beat: 0, end_beat: 4 }, rows: [long] };
  assert.deepEqual(shorten({ ...ok, score_summary }, "music_revise").note_diagnostics, dropped);
  let chat;
  const root = await temp(t, () => chat?.close());
  chat = await createDesktopChat(root, resources, process.execPath,
    async (_, args) => ({ ...(args.track_id === "trk-1" ? ok : failure), score_summary }),
    async () => ({ revision: 1 }), async () => anchors);
  const code = "for (const track_id of ['trk-1','trk-2']) call('music_revise',{action:'range_replace',track_id});return 1";
  const model = await modelServer(t, (res, _, n) => n === 1 ? invokeTool(res, "program", "music_program", { code }) : answer(res, "已检查"));
  await chat.prompt("检查片段", model.config, () => {});
  const ptc = parse(model.requests[1].request.messages.at(-1));
  assert.equal(ptc.error_code, "note_outside_range");
  assert.deepEqual(ptc.steps.map(step => step.note_diagnostics), [dropped, outside]);
  assert.deepEqual(shorten(ptc, "music_program").steps.map(step => step.note_diagnostics), [dropped, outside]);
  delete ptc.score_summary;
  assert.deepEqual(shorten(ptc, "music_program").steps.map(step => step.note_diagnostics), [dropped, outside]);
});

test("Batch A audit retries preserve execution fences and block repeated PTC import/save analysis", async t => {
  const { isReadOnlyMusicTool } = await import("../../music_agent_core/index.ts");
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const audit = { mode: "stem_audit" };
  const writes = [{ mode: "audio_transcribe", project_import: {} }, { mode: "style_profile", save_as: "one" }];
  assert.equal(isReadOnlyMusicTool("music_analyze", audit), false);
  assert.equal(isReadOnlyMusicTool("music_batch", { steps: [{ op: "music_analyze", ...audit }] }, "dedup"), true);
  for (const args of [...writes, { ...audit, save: true }, { ...audit, output_artifact: "x" }])
    assert.equal(isReadOnlyMusicTool("music_analyze", args, "dedup"), false);
  let chat, calls = 0;
  const root = await temp(t, () => chat?.close());
  chat = await createDesktopChat(root, resources, process.execPath, async () => ({ status: "succeeded", revision: ++calls }),
    async () => ({ revision: 0 }), async () => anchors);
  const model = await modelServer(t, (res, _, n) => {
    if (n > 4) return answer(res, "已检查");
    const args = writes[Math.floor((n - 1) / 2)];
    invokeTool(res, "write-" + n, "music_program", { code: "call('music_analyze'," + JSON.stringify(args) + ");return " + n });
  });
  await chat.prompt("检查素材", model.config, () => {});
  for (const n of [2, 4]) assert.match(JSON.parse(wireText(model.requests[n].request.messages.at(-1))).error_code, /ptc_write_already_dispatched/);
  assert.equal(calls, 2);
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

test("Batch A Lite note receipts reach the model through direct and PTC writes", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const track_id = (await task.add("旋律", "gm.piano")).addedTrack;
  const note = { start: 0, length: 1, velocity: 80, pitch: 60 };
  const replace = { action: "range_replace", track_id, start_beat: 0, end_beat: 4 };
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "write", "music_revise", { ...replace, notes: [note, note] });
    if (n === 2) {
      const args = { ...replace, notes: [{ ...note, start: 3.5 }] };
      return invokeTool(res, "check", "music_program", { code: "return call('music_revise'," + JSON.stringify(args) + ")" });
    }
    answer(res, "已检查");
  });
  await task.chat("检查音符写入回执", model.config, () => {});
  const receipt = n => JSON.parse(wireText(model.requests[n].request.messages.at(-1)));
  assert.equal(receipt(1).note_diagnostics?.[0].dropped_notes, 1, JSON.stringify(receipt(1)));
  assert.equal(receipt(2).steps[0].note_diagnostics?.[0].out_of_bounds.boundary_limit, 4, JSON.stringify(receipt(2)));
});

test("composition freezes the wire prefix across writes and conflicts until the next turn", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat, revision = 1;
  const root = await temp(t, () => chat?.close());
  const expected = [];
  chat = await createDesktopChat(root, resources, process.execPath, async (name, args, head) => {
    if (name === "music_inspect") return { status: "succeeded", revision, tracks: [] };
    expected.push(head);
    if (args.name === "conflict") revision = 8;
    if (head !== revision) return { status: "rejected", error_code: "stale_expected_revision", current_revision: revision };
    return { status: "succeeded", revision: ++revision, track_id: args.name };
  }, async () => ({ revision }), async () => ({ ...anchors, invariants: "anchor-" + revision }));
  const steps = ["one", "two", "conflict", "unverified", "summary", "verified"];
  const model = await modelServer(t, (res, _, n) => {
    const name = steps[n - 1];
    if (!name) return answer(res, "收到");
    if (name === "summary") return invokeTool(res, name, "music_inspect", { view: "summary" });
    invokeTool(res, name, "music_arrange", { action: "create_track", kind: "midi", name });
  });
  await chat.prompt("创作一首乐曲", model.config, () => {});
  assert.deepEqual(expected, [1, 2, 3, 3, 8]);
  const requests = model.requests.map(entry => entry.request.messages);
  const prefix = Buffer.from(JSON.stringify(requests[0]).slice(0, -1));
  assert.match(prefix.toString(), /anchor-1/);
  for (const messages of requests.slice(1)) {
    assert.ok(Buffer.from(JSON.stringify(messages)).subarray(0, prefix.length).equals(prefix));
  }
  const receipts = requests.at(-1).filter(m => m.role === "tool").map(m => JSON.parse(wireText(m)));
  assert.deepEqual(receipts.map(r => r.revision ?? r.current_revision), [2, 3, 8, 8, 8, 9]);
  assert.equal(receipts[3].error_code, "stale_expected_revision");
  assert.equal(receipts[0].project_state.invariants, "anchor-2");
  assert.equal(receipts[1].project_state.invariants, "anchor-3");
  assert.equal(receipts[4].project_state.invariants, "anchor-8");
  assert.equal(receipts[5].project_state.invariants, "anchor-9");
  await chat.prompt("继续写副歌", model.config, () => {});
  const fresh = currentSnapshot(model.requests.at(-1).request.messages);
  assert.equal(JSON.parse(fresh.split("\n")[1]).revision, 9);
  assert.match(currentDirectives(model.requests.at(-1).request.messages), /anchor-9/);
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

const thinking = (thinking, thinkingSignature) => ({
  type: "thinking", thinking, ...(thinkingSignature !== undefined && { thinkingSignature }),
});

test("reasoning is stripped even on tiny completed turns, with valid Pi usage and intact audit indexes", async () => {
  const { emptyHistory, sanitizeMessagesForRequest, estimateTokens } = await contextManager();
  const { projectOldTurns, archivePrefix } = await import("../src/context-optimizer.ts");
  const { estimateContextTokens } = await import("@earendil-works/pi-ai/utils/estimate");
  const usage = { input: 900, cacheRead: 80, cacheWrite: 20, output: 50, totalTokens: 1050,
    cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 } };
  const messages = [user("先查"),
    { ...assistant(thinking("查轨", "reasoning_content"), call("inspect")), usage },
    tool("inspect", { revision: 1 }), { ...user("更正"), correction: 1 },
    assistant(thinking("省略整条")), { ...assistant(thinking("确认"), block("完成")), usage }];
  const original = structuredClone(messages);
  const history = { ...emptyHistory(), messages };
  const projected = projectOldTurns(history).messages;
  assert.equal(projected.length, messages.length);
  const replay = sanitizeMessagesForRequest(projected, "test", "openai-chat", history);
  assert.equal(replay.length, 5);
  assert.deepEqual(replay[1].content, [call("inspect")]);
  assert.deepEqual(replay[4].content, [block("完成")]);
  for (const m of [replay[1], replay[4]]) {
    assert.deepEqual(m.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
  }
  assert.equal(estimateContextTokens(replay).usageTokens, 0);
  assert.equal(estimateTokens(messages), estimateTokens(JSON.stringify(replay.map(({ usage, ...m }) => m))));
  assert.deepEqual(archivePrefix(history, projected), {});
  assert.deepEqual(messages, original);
  const pending = messages.slice(0, 4);
  assert.deepEqual(sanitizeMessagesForRequest(pending, "test", "openai-chat", history), replay.slice(0, 4));
  for (const status of ["failed", "aborted"]) {
    const partial = [...pending, assistant(block("中途停止"))];
    const previous = { ...history, lastTurnOutcome: { status } };
    assert.deepEqual(sanitizeMessagesForRequest(partial, "test", "openai-chat", previous),
      [...replay.slice(0, 4), partial.at(-1)]);
  }
});

test("a healed error pins the entire call group but only opaque reasoning survives replay", async () => {
  const { emptyHistory, emptyUsage, sanitizeMessagesForRequest, estimateTokens } = await contextManager();
  const { historyForWorker, projectOldTurns } = await import("../src/context-optimizer.ts");
  const program = id => call(id, "music_program", { code: "/*" + long + "*/return 1" });
  const rejected = { status: "failed", error_code: "invalid_tool_arguments", partial_write: false };
  const opaque = thinking("签名", "opaque");
  const messages = [
    { ...user("重编"), turnId: "first" },
    { ...assistant(thinking("检查", "reasoning_content"), opaque, call("inspect")), usage: { totalTokens: 74000 } },
    tool("inspect", { status: "failed", error_code: "track_id_required" }, true),
    assistant(thinking("尝试"), program("bad")),
    { ...tool("bad", rejected, true), toolName: "music_program" },
    assistant(thinking("纠正", "reasoning_content"), program("good")),
    { ...tool("good", { status: "succeeded", revision: 14, steps: [] }), toolName: "music_program" },
    assistant(thinking("确认"), block("完成")),
  ];
  const original = structuredClone(messages);
  const first = { status: "completed", writeState: "confirmed", confirmedRevision: 14,
    writeReceipts: [{ status: "rejected" }, { status: "confirmed", revision: 14 }] };
  const history = { ...emptyHistory(), messages, turnOutcomes: { first }, lastCommittedTurnId: "first", lastTurnOutcome: first };
  const worker = historyForWorker(history);
  const projected = projectOldTurns(worker);
  assert.equal(projected.minKeep, 1);
  assert.deepEqual(projected.messages, original);
  const replay = prior => sanitizeMessagesForRequest(projected.messages, "test", "openai-completions", prior);
  const next = replay(worker);
  assert.deepEqual(replay(history), next);
  const rebuilt = (...parts) => ({ ...assistant(...parts), usage: emptyUsage() });
  assert.deepEqual(next, [original[0], rebuilt(opaque, call("inspect")), original[2],
    rebuilt(program("bad")), original[4], rebuilt(program("good")), original[6], rebuilt(block("完成"))]);
  assert.equal(estimateTokens(messages, worker), estimateTokens(JSON.stringify(next.map(({ usage, ...m }) => m))));
  assert.deepEqual(messages, original);

  const paused = { status: "aborted" };
  const later = [...messages, { ...user("继续"), turnId: "second" }, assistant(thinking("暂停"), block("中途"))];
  const prior = historyForWorker({ ...history, messages: later, turnOutcomes: { first, second: paused },
    lastCommittedTurnId: "second", lastTurnOutcome: paused });
  const third = sanitizeMessagesForRequest(later, "test", "openai-completions", prior);
  assert.deepEqual(third.slice(0, next.length), next);
  assert.deepEqual(third.at(-1), rebuilt(block("中途")));
  for (const state of [{ partial_write: true }, { status: "unknown" }, { steps: [{ status: "unknown" }] }]) {
    const pending = messages.with(4, { ...tool("bad", { ...rejected, ...state }, true), toolName: "music_program" });
    assert.deepEqual(sanitizeMessagesForRequest(pending, "test", "openai-completions", worker), next.with(4, pending[4]));
  }
});

test("earlier aborted and recovery-protected turns still shed readable thinking on replay", async () => {
  const { emptyHistory, sanitizeMessagesForRequest, estimateTokens } = await contextManager();
  const { historyForWorker } = await import("../src/context-optimizer.ts");
  const turnOutcomes = { paused: { status: "aborted" }, recovery: { status: "completed", writeState: "uncertain" },
    done: { status: "completed" } };
  const messages = Object.keys(turnOutcomes).flatMap(turnId => [
    { ...user(turnId), turnId }, assistant(thinking(turnId, "reasoning_content"), block("答复")),
  ]);
  const history = historyForWorker({ ...emptyHistory(), messages, turnOutcomes,
    lastCommittedTurnId: "done", lastTurnOutcome: turnOutcomes.done });
  assert.deepEqual(history.protectedTurnIds, ["paused", "recovery"]);
  const replay = sanitizeMessagesForRequest(messages, "test", "openai-chat", history);
  for (const i of [1, 3, 5]) assert.deepEqual(replay[i].content, [block("答复")]);
  assert.equal(estimateTokens(messages, history), estimateTokens(JSON.stringify(replay.map(({ usage, ...m }) => m))));
  assert.equal(messages[5].content.length, 2);
});

test("thinking projection preserves opaque Completions, Responses, Anthropic and Gemini replay blocks", async () => {
  const { sanitizeMessagesForRequest, estimateTokens } = await contextManager();
  for (const [api, parts] of [
    ["openai-completions", [thinking("推理", '{"kind":"opaque","opaque":"token"}'),
      { ...thinking("遮蔽"), redacted: true }, { ...thinking("保留"), signature: "opaque" }]],
    ["openai-responses", [thinking("摘要", '{"type":"reasoning","encrypted_content":"cipher"}'), thinking("保留")]],
    ["anthropic-messages", [thinking("思考", "signature"), { ...thinking("", "encrypted"), redacted: true }]],
    ["google-generative-ai", [thinking("思考", "sig"), { ...block("答复"), textSignature: "text-sig" },
      { ...call("signed"), thoughtSignature: "call-sig" }]],
  ]) {
    const messages = [user("历史"), { ...assistant(...parts), api },
      ...(api === "google-generative-ai" ? [tool("signed", { revision: 1 })] : []),
      { ...assistant(block("完成")), api }];
    const original = structuredClone(messages);
    assert.deepEqual(sanitizeMessagesForRequest(messages, "test", api, {}), original, api);
    assert.equal(estimateTokens(messages), estimateTokens(JSON.stringify(original)), api);
  }
});

test("manual compact UI estimates projected reasoning while desktop-chat.json retains real usage and empty assistants", async t => {
  const { emptyHistory } = await contextManager();
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const estimates = [];
  for (const withThinking of [true, false]) {
    const root = await temp(t);
    const messages = historyTurns(4);
    messages.forEach((m, i) => { if (m.role === "user") m.turnId = "turn-" + i; });
    if (withThinking) {
      messages[5].content.unshift(thinking(long.repeat(8), "reasoning_content"));
      messages[5].usage = { input: 9000, output: 2000, totalTokens: 11000 };
      messages.splice(7, 0, assistant(thinking(long)));
    }
    await save(root, "desktop-chat.json", { ...emptyHistory(), messages });
    const chat = await createDesktopChat(root, resources, process.execPath, async () => assert.fail(),
      async () => ({ revision: 1 }), async () => anchors);
    t.after(() => chat.close());
    await chat.compact();
    const saved = await load(root);
    assert.deepEqual(saved.archivedMessages, messages.slice(0, 4));
    assert.deepEqual(saved.messages, messages.slice(4));
    estimates.push(saved.lastUsage.estimatedTokens);
  }
  assert.equal(estimates[0], estimates[1]);
});

async function flashStream(messages, limits = { contextWindow: 128000, maxTokens: 32768 }, appliedMix, modelId = "deepseek-flash", task = {}, streamOptions) {
  const { createRequestStream } = await import("../src/pi-worker.mjs");
  const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions");
  const { emptyHistory } = await contextManager();
  const model = { id: modelId, api: "openai-completions", provider: "desktop",
    baseUrl: "https://api.deepseek.com", input: ["text"], reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...limits };
  const packets = [];
  const wrapped = createRequestStream((model, context, options) => {
    packets.push(context.messages);
    return streamSimple(model, context, options);
  }, { ...task, config: { modelId: model.id, baseUrl: model.baseUrl },
    history: { ...emptyHistory(), ...task.history, messages }, state: { revision: 1 }, manualEdits: [], anchors: { ...anchors, appliedMix } }, limits, streamOptions);
  const sent = [];
  const current = [{ role: "system", content: "test", timestamp: 0 }, user("继续编曲")];
  const request = (fetch = respond) => wrapped.streamFn(model, { messages: current }, { apiKey: "fixture", fetch }).result();
  function respond(_, init, usage) {
    sent.push(JSON.parse(init.body));
    const data = JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "收到" }, finish_reason: "stop" }], usage });
    return new Response("data: " + data + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  }
  return { wrapped, sent, current, request, respond, packets };
}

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

test("reasoning-only assistants stay in the retained audit suffix after automatic compaction", async () => {
  const { archivePrefix } = await import("../src/context-optimizer.ts");
  const prefix = [user("开头"), assistant(block("旧".repeat(82000)))];
  const tail = [user("保留"), assistant(thinking("思考")), assistant(block("完成"))];
  const messages = [...prefix, ...tail];
  const { request, wrapped, packets } = await flashStream(messages);
  assert.equal((await request()).stopReason, "stop");
  const { history, compaction } = wrapped.terminal();
  assert.equal(compaction.count, 1);
  assert.equal(packets.at(-1).filter(m => m.role === "assistant").length, 1);
  assert.deepEqual(history, tail);
  assert.deepEqual(archivePrefix({ messages }, history).archivedMessages, prefix);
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

function batchHistory() {
  const args = { steps: [{ op: "music_arrange", action: "edit_midi", track_id: "lead",
    notes: Array(600).fill({ pitch: 60, length: 1 }) }] };
  const body = { status: "succeeded", revision: 11, completed_step_indexes: [0],
    steps: [{ index: 0, status: "succeeded", clip_id: "clip", track_id: "lead", details: long.repeat(10) }] };
  return [{ ...user("批量修改"), turnId: "old-batch" }, assistant(call("batch", "music_batch", args)),
    { ...tool("batch", body), toolName: "music_batch" }, assistant(block("完成"))];
}

test("PTC stubs only after a closed, unsigned or readable Completions turn with complete successful receipts", async () => {
  const { emptyHistory } = await contextManager();
  const { historyForWorker, projectOldTurns } = await import("../src/context-optimizer.ts");
  const args = { code: "/*" + "谱".repeat(500) + "*/return 1" };
  const good = { status: "succeeded", revision: 3, steps: [
    { step: 1, tool: "music_inspect", status: "succeeded" },
    { step: 2, tool: "music_arrange", status: "succeeded" },
  ] };
  const receipt = body => ({ ...tool("ptc", body), toolName: "music_program" });
  const make = () => ({ ...emptyHistory(), messages: [
    { ...user("编曲"), turnId: "done" },
    assistant(thinking("可读", "reasoning_content"), call("ptc", "music_program", args), call("parallel")),
    receipt(good), tool("parallel", { status: "succeeded" }), assistant(block("完成")),
  ] });
  const success = make();
  assert.equal(projectOldTurns(historyForWorker(success)).messages[1].content[1].arguments.source_bytes, Buffer.byteLength(args.code));
  for (const [why, change] of [
    ["unfinished", h => h.messages.pop()],
    ["missing parallel result", h => h.messages.splice(3, 1)],
    ["duplicate call id", h => h.messages[1].content[2].id = "ptc"],
    ["duplicate result id", h => h.messages.splice(3, 0, receipt(good))],
    ["mismatched tool", h => h.messages[2].toolName = "music_arrange"],
    ["latest outcome failed", h => h.lastTurnOutcome = { status: "failed" }],
    ["interrupted write", h => h.interruptedWrite = { turnId: "done" }],
    ["pending recovery", h => h.ptcRecovery = { writes: ["pending"] }],
    ["previous outcome uncertain", h => h.turnOutcomes = { done: { status: "completed", writeState: "uncertain" } }],
    ["uncertain write receipt", h => h.turnOutcomes = { done: { status: "completed", writeReceipts: [{ status: "uncertain" }] } }],
    ["partial write", h => h.messages[2] = receipt({ ...good, partial_write: true })],
    ["failure", h => h.messages[2] = receipt({ ...good, status: "failed" })],
    ["tool error", h => h.messages[2].isError = true],
    ["recovery condition", h => h.messages[2] = receipt({ ...good, recovery_condition: "RECOVERY_REQUIRED" })],
    ["missing steps", h => h.messages[2] = receipt({ ...good, steps: undefined })],
    ["missing step", h => h.messages[2] = receipt({ ...good, steps: good.steps.slice(1) })],
    ["unknown step", h => h.messages[2] = receipt({ ...good, steps: [{ ...good.steps[0], status: "unknown" }] })],
    ["unknown sibling", h => h.messages[3] = tool("parallel", { status: "unknown" })],
    ["Completions opaque", h => h.messages[1].content[0].thinkingSignature = '{"opaque":"token"}'],
    ["Responses opaque", h => Object.assign(h.messages[1], { api: "openai-responses", content: [
      thinking("摘要", '{"type":"reasoning","encrypted_content":"cipher"}'), ...h.messages[1].content.slice(1),
    ] })],
    ["Anthropic redacted", h => Object.assign(h.messages[1], { api: "anthropic-messages", content: [
      { ...thinking("", "reasoning_content"), redacted: true }, ...h.messages[1].content.slice(1),
    ] })],
    ["signature marker on a different provider", h => h.messages[1].api = "anthropic-messages"],
    ["Gemini tool signature", h => {
      h.messages[1].api = "google-generative-ai";
      h.messages[1].content[1].thoughtSignature = "signed";
    }],
    ["Gemini text signature elsewhere in turn", h => {
      h.messages.at(-1).api = "google-generative-ai";
      h.messages.at(-1).content[0].textSignature = "signed";
    }],
  ]) {
    const history = make();
    change(history);
    assert.deepEqual(projectOldTurns(historyForWorker(history)).messages, structuredClone(history.messages), why);
  }
});

test("edit_midi and nested write-batch stubs preserve scope, counts and receipt evidence without events", async () => {
  const { emptyHistory, emptyUsage } = await contextManager();
  const { projectOldTurns } = await import("../src/context-optimizer.ts");
  const direct = { action: "edit_midi", track_id: "lead",
    notes: Array.from({ length: 50 }, (_, start) => ({ start, pitch: 60, length: 1, velocity: 80 })),
    cc: [{ beat: 53, controller: 64, value: 0 }] };
  const nested = { steps: [{ op: "music_batch", steps: [
    { op: "music_arrange", arguments: { ...direct, track_id: "bass" } },
    { op: "music_mix", action: "update", track_id: "lead", volume_db: -7 },
  ] }] };
  const diagnostic = [{ reason: "outside_target" }];
  const directReceipt = { status: "succeeded", revision: 5, written_range: { start_bar: 0, end_bar: 14 },
    added: 49, note_diagnostics: diagnostic };
  const batchReceipt = { status: "succeeded", revision: 7, completed_step_indexes: [0], steps: [
    { index: 0, status: "succeeded", batch: { status: "succeeded", completed_step_indexes: [0, 1], steps: [
      { index: 0, status: "succeeded", revision: 6, track_id: "bass", note_diagnostics: diagnostic },
      { index: 1, status: "succeeded", revision: 7, track_id: "lead" },
    ] } },
  ] };
  const messages = [user("编曲"), assistant(call("dense", "music_arrange", direct)),
    { ...tool("dense", directReceipt), toolName: "music_arrange" }, assistant(call("batch", "music_batch", nested)),
    { ...tool("batch", batchReceipt), toolName: "music_batch" }, assistant(block("完成"))];
  const original = structuredClone(messages);
  const replay = projectOldTurns({ ...emptyHistory(), messages }).messages;
  assert.equal(replay.length, messages.length);
  assert.deepEqual(replay[1].usage, emptyUsage());
  assert.deepEqual(replay[1].content[0].arguments, { historical_summary: true, op: "music_arrange", action: "edit_midi", track_id: "lead",
    notes_count: 50, cc_count: 1, status: "succeeded", revision: 5, written_range: directReceipt.written_range,
    added: 49, note_diagnostics: diagnostic });
  const summary = replay[3].content[0].arguments;
  assert.equal(summary.historical_summary, true);
  assert.equal(summary.revision, 7);
  assert.deepEqual(summary.steps[0].steps.map(step => [step.op, step.action, step.track_id, step.revision, step.notes_count]), [
    ["music_arrange", "edit_midi", "bass", 6, 50], ["music_mix", "update", "lead", 7, undefined],
  ]);
  assert.deepEqual(summary.steps[0].steps[0].submitted_beat_range, { start: 0, end: 53 });
  assert.deepEqual(summary.steps[0].steps[0].note_diagnostics, diagnostic);
  assert.doesNotMatch(JSON.stringify(summary), /"notes":|"cc":|"velocity"|"volume_db"/);
  assert.deepEqual(messages, original);
  for (const bad of [
    h => h[2].content = JSON.stringify({ ...directReceipt, revision_confirmed: false }),
    h => h[2].content = JSON.stringify({ ...directReceipt, revision: undefined }),
    h => h[2].content = JSON.stringify({ ...directReceipt, status: "failed" }),
    h => h[4].content = JSON.stringify({ ...batchReceipt, partial_failure: true }),
    h => h[4].content = JSON.stringify({ ...batchReceipt, steps: [{ index: 0, status: "succeeded" }] }),
    h => h[3].content[0].thoughtSignature = "opaque",
  ]) {
    const history = structuredClone(messages);
    bad(history);
    assert.deepEqual(projectOldTurns({ ...emptyHistory(), messages: history }).messages, history);
  }
});

test("large edit_midi and PTC arguments execute and persist intact, then are stubbed on the next wire turn", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { writeFingerprint } = await import("../src/ptc.ts");
  let chat;
  const root = await temp(t, () => chat?.close());
  let revision = 1;
  const calls = [];
  chat = await createDesktopChat(root, resources, process.execPath, async (name, args) => {
    calls.push([name, structuredClone(args)]);
    return { status: "succeeded", revision: name === "music_arrange" ? ++revision : revision };
  }, async () => ({ revision }), async () => anchors);
  const direct = { action: "edit_midi", track_id: "lead",
    notes: Array.from({ length: 50 }, (_, start) => ({ start, pitch: 60, length: 1, velocity: 80 })) };
  const program = { code: "/*" + "谱".repeat(500) + "*/return call('music_inspect',{view:'summary'})" };
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1) return invokeTool(res, "dense", "music_arrange", direct);
    if (n === 2) return invokeTool(res, "script", "music_program", program);
    answer(res, "完成");
  });
  await chat.prompt("继续编曲", model.config, () => {});
  const before = await load(root);
  await chat.prompt("再谈谈安排", model.config, () => {});
  const wireArgs = (packet, id) => JSON.parse(packet.request.messages.flatMap(m => m.tool_calls ?? [])
    .find(toolCall => toolCall.id === id).function.arguments);
  assert.deepEqual(wireArgs(model.requests[2], "dense"), direct);
  assert.deepEqual(wireArgs(model.requests[2], "script"), program);
  assert.equal(wireArgs(model.requests[3], "dense").notes_count, direct.notes.length);
  assert.equal(wireArgs(model.requests[3], "script").source_bytes, Buffer.byteLength(program.code));
  assert.deepEqual(calls.map(([name]) => name), ["music_arrange", "music_inspect"]);
  assert.deepEqual(calls[0][1].notes, direct.notes);
  const saved = await load(root);
  assert.deepEqual(saved.messages.slice(0, before.messages.length), before.messages);
  const original = before.messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(part => part.type === "toolCall");
  assert.deepEqual(original.map(part => part.arguments), [direct, program]);
  assert.deepEqual(original.map(part => writeFingerprint(part.name, part.arguments)),
    [writeFingerprint("music_arrange", direct), writeFingerprint("music_program", program)]);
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

test("B2 old batch projection never changes active or archived audit messages", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const batch = batchHistory();
  batch.at(-1).content = [block(long)];
  await save(root, "desktop-chat.json", [...batch, ...historyTurns(3)]);
  task = await (await runtime()).openTask(root, resources, process.execPath);
  const model = await modelServer(t, res => answer(res, "收到"));
  await task.chat("继续", model.config, () => {});
  const sent = model.requests[0].request.messages;
  const index = sent.findIndex(m => m.tool_calls?.[0].id === "batch");
  const args = JSON.parse(sent[index].tool_calls[0].function.arguments);
  assert.equal(args.historical_summary, true);
  assert.equal(args.steps[0].notes_count, 600);
  assert.equal(sent[index + 1].tool_call_id, "batch");
  const receipt = JSON.parse(wireText(sent[index + 1]));
  assert.equal(receipt.revision, 11);
  assert.equal(receipt.steps[0].clip_id, "clip");
  assert.deepEqual(receipt.completed_step_indexes, [0]);
  assert.doesNotMatch(wireText(sent[index + 1]), /音乐编曲/);
  assert.deepEqual((await load(root)).messages.slice(0, 4), batch);
  await task.command("/compact");
  assert.deepEqual((await load(root)).archivedMessages.slice(0, 4), batch);
  await task.chat("再继续", model.config, () => {});
  assert.doesNotMatch(JSON.stringify(model.requests.at(-1).request), /"tool_call_id":"batch"|音乐编曲🎵/);
});

test("B2 leaves unpaired, unfinished, read-only, failed and recovery batch turns intact", async () => {
  const { projectOldTurns, historyForWorker } = await import("../src/context-optimizer.ts");
  const { emptyHistory, sanitizeMessagesForRequest } = await contextManager();
  for (const change of [
    h => h.messages.pop(),
    h => h.messages.splice(2, 1),
    h => h.messages[1].content.push(call("unpaired")),
    h => h.messages[1].content[0].arguments.steps[0].op = "music_inspect",
    h => h.messages[2].isError = true,
    h => h.messages[2].content = [block(JSON.stringify({ status: "succeeded", completed_step_indexes: [1] }))],
    h => h.messages[2].content = [block(JSON.stringify({ status: "succeeded", completed_step_indexes: [0], unknown_step_indexes: [0] }))],
    h => h.messages[2].content = [block(JSON.stringify({ status: "succeeded", steps: [{ index: 0, status: "unknown" }] }))],
    h => h.messages[2].content = [block(JSON.stringify({ status: "succeeded", completed_step_indexes: [0], project_state: { uncertain: true } }))],
    h => h.turnOutcomes = { "old-batch": { status: "failed" } },
    h => h.lastTurnOutcome = { status: "aborted" },
    h => h.ptcRecovery = { writes: ["pending"] },
    h => h.interruptedWrite = { turnId: "old-batch" },
  ]) {
    const h = { ...emptyHistory(), messages: batchHistory() };
    change(h);
    const original = structuredClone(h.messages);
    assert.deepEqual(projectOldTurns(historyForWorker(h)).messages, original, String(change));
  }
  const signed = batchHistory();
  signed[1].content.unshift({ type: "thinking", thinking: "思考", thinkingSignature: "sig" });
  signed[1].content[1].thoughtSignature = "call-sig";
  const history = { ...emptyHistory(), messages: signed };
  const projected = projectOldTurns(history).messages;
  assert.deepEqual(sanitizeMessagesForRequest(projected, "test", "openai-completions", history)[1], signed[1]);
  const switched = sanitizeMessagesForRequest(projected, "test", "anthropic-messages", history);
  assert.doesNotMatch(JSON.stringify(switched), /Signature|思考/);
  assert.equal(signed[1].content[0].thinkingSignature, "sig");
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

test("duplicate exploration reads require matching confirmed revision and recorded Desktop evidence", async () => {
  const { projectOldTurns } = await import("../src/context-optimizer.ts");
  const readArgs = { session_id: "s", view: "clips", track_ids: ["lead"], offset: 8 };
  const body = { status: "succeeded", revision_confirmed: true, revision: 7, session_id: "s",
    view: "clips", tracks: [{ track_id: "lead", details: long }], project_state: { saved: true } };
  const turn = (id, args, result) => [
    { ...user("查看片段"), turnId: id }, assistant(call(id, "music_inspect", args)),
    { ...tool(id, { ...result, operation_id: id }), lockedScopes: anchors.lockedScopes, mode: "chat" },
    assistant(block("主旋律继续使用当前音色")),
  ];
  const snapshot = { session_id: "s", revision: 7, manualEdits: [] };
  const history = { messages: [
    ...turn("old", readArgs, body),
    ...turn("new", { offset: 8, track_ids: ["lead"], view: "clips", session_id: "s" }, body),
  ], turnSnapshots: { old: snapshot, new: snapshot } };
  const original = structuredClone(history);
  const projected = projectOldTurns(history);
  assert.deepEqual(JSON.parse(wireText(projected.messages[2])), {
    historical_summary: true, duplicate_read: true, status: "succeeded",
    session_id: "s", revision: 7, revision_confirmed: true, view: "clips",
  });
  assert.strictEqual(projected.messages[6], history.messages[6]);
  assert.strictEqual(projected.messages[3], history.messages[3]);
  assert.deepEqual(history, original);
  for (const change of [
    h => { for (const i of [2, 6]) h.messages[i].content = [block(JSON.stringify({ ...body, revision_confirmed: false }))]; },
    h => h.messages[6].content = [block(JSON.stringify({ ...body, revision_confirmed: false }))],
    h => h.messages[6].content = [block(JSON.stringify({ ...body, revision_confirmed: undefined }))],
    h => h.messages[6].content = [block(JSON.stringify({ ...body, project_state: { saved: false } }))],
    h => h.messages[6].lockedScopes = [],
    h => { delete h.messages[2].lockedScopes; delete h.messages[6].lockedScopes; },
    h => h.messages[6].mode = "readOnly",
    h => h.messages[5].content[0].arguments.offset = 16,
    h => h.turnSnapshots.new = { ...snapshot, manualEdits: [{ track_id: "lead", seq: 1 }] },
  ]) {
    const changed = structuredClone(history);
    change(changed);
    assert.deepEqual(projectOldTurns(changed).messages, changed.messages, String(change));
  }
});

test("confirmed duplicate Desktop reads fold on the next wire turn and keep both audit receipts", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  let chat;
  const root = await temp(t, () => chat?.close());
  const body = { status: "succeeded", session_id: "session", revision: 7, revision_confirmed: true,
    tracks: [{ track_id: "lead", name: "主旋律", details: "x".repeat(800) }] };
  chat = await createDesktopChat(root, resources, process.execPath, async () => body,
    async () => ({ session_id: "session", revision: 7 }), async () => anchors);
  const model = await modelServer(t, (res, _, n) => {
    if (n === 1 || n === 3) return invokeTool(res, "read-" + n, "music_inspect", { view: "clips" });
    answer(res, "继续保留主旋律");
  });
  for (let i = 0; i < 3; i++) await chat.prompt("查看片段", model.config, () => {});
  const wire = model.requests[4].request.messages;
  const receipts = wire.filter(m => m.role === "tool").map(m => JSON.parse(wireText(m)));
  assert.equal(receipts[0].duplicate_read, true);
  assert.equal(receipts[1].duplicate_read, undefined);
  const saved = (await load(root)).messages.filter(m => m.role === "toolResult");
  assert.equal(saved.length, 2);
  for (const message of saved) {
    assert.equal(JSON.parse(wireText(message)).duplicate_read, undefined);
    assert.deepEqual(message.lockedScopes, anchors.lockedScopes);
  }
});

test("inferred revisions keep write, recovery and unpaired receipts intact under pressure", async () => {
  const { foldOlderTurns } = await import("../src/context-optimizer.ts");
  const body = { status: "succeeded", revision: 9, revision_confirmed: false, details: long };
  const read = call("read", "music_style", { action: "blueprint" });
  const write = call("write", "music_style", { action: "save_reference_bundle" });
  const receipt = (id, extra) => ({ ...tool(id, { ...body, ...extra }), toolName: "music_style" });
  const turn = (calls, result) => [user("曲式"), assistant(...calls), result, assistant(block("完成"))];
  for (const messages of [
    turn([write], receipt("write")),
    turn([read], receipt("unpaired")),
    turn([read, { ...write, id: read.id }], receipt("read")),
    turn([read], receipt("read", { recovery_hint: "verify" })),
    turn([read], receipt("read", { steps: [{ status: "unknown" }] })),
    turn([read], receipt("read", { partial_write: true })),
  ]) assert.deepEqual(foldOlderTurns({ messages }, 0), messages);
  const messages = turn([read], receipt("read"));
  assert.deepEqual(foldOlderTurns({ messages, interruptedWrite: { turnId: "other" } }, 0), messages);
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

test("emergency folding shares the protected call-group boundary with normal compaction", async () => {
  const { emergencyToolGroups, emergencyToolResults, foldOlderTurns, projectOldTurns } =
    await import("../src/context-optimizer.ts");
  const read = { status: "succeeded", revision: 9, details: "x".repeat(2000) };
  const write = { status: "succeeded", revision: 9, steps: [] };
  const program = { ...tool("program", write), toolName: "music_program" };
  const active = [user("old"), assistant(call("old")), tool("old", read), user("new"),
    assistant(call("sibling"), call("program", "music_program", { code: "return 1" })), tool("sibling", read), program,
    assistant(call("one")), tool("one", read), assistant(call("two")), tool("two", read)];
  const completed = current => [...current.slice(3), assistant(block("完成"))];
  assert.deepEqual(emergencyToolResults(active), [],
    "a program protects its parallel sibling even when its own result is small");
  assert.ok(emergencyToolResults(active, {}, 256).some(entry => entry.toolCallId === "one"));
  const standalone = [user("new"), assistant(call("program", "music_program", { code: "return 1" })),
    { ...tool("program", { ...write, output: long }), toolName: "music_program" }];
  assert.deepEqual(emergencyToolResults(standalone, {}, 256), []);
  const later = [...standalone, assistant(call("next")), tool("next", { status: "succeeded" })];
  assert.deepEqual(emergencyToolResults(later, {}, 256).map(entry => entry.toolCallId), ["program"]);
  assert.deepEqual(emergencyToolResults(later, { interruptedWrite: { turnId: "other" } }, 256), []);
  for (const evidence of [
    { partial_write: true }, { status: "failed" }, { status: "unknown" }, { write_state: "uncertain" },
  ]) {
    const current = active.with(6, { ...tool("program", { ...write, ...evidence }), toolName: "music_program" });
    const messages = completed(current);
    assert.deepEqual(emergencyToolResults(current), []);
    assert.deepEqual(emergencyToolResults(current, {}, 256), []);
    assert.deepEqual(foldOlderTurns({ messages }, 0), messages);
    const projection = projectOldTurns({ messages });
    assert.equal(projection.minKeep, 1);
    assert.equal(projection.archiveEnd, 0);
    assert.deepEqual(projection.messages, messages);
  }
  const signed = structuredClone(active);
  signed[4].content[1].thoughtSignature = "signed-write";
  assert.deepEqual(emergencyToolGroups(signed), []);
  assert.equal(projectOldTurns({ messages: completed(signed) }).minKeep, 1);
  const recovery = { ptcRecovery: { request: "old", writes: ["pending"] } };
  assert.deepEqual(emergencyToolGroups(active, recovery), []);
  assert.deepEqual(foldOlderTurns({ ...recovery, messages: completed(active) }, 0), completed(active));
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

test("default composition stem audit keeps failures, peaks and mapping evidence without gain advice", async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { slimToolResponse } = await contextManager();
  const bands = { sub: 0.13, bass: 0.17, low_mid: 0.29, mid: 0.24, presence: 0.12, air: 0.05 };
  const audit = {
    status: "succeeded", revision: 4, passed: false, policy_id: "default_balanced",
    blocking_flags: ["master_clipping", "stem_silent_signal", "instrument_missing"],
    warnings: ["quiet_onset_window", "note_mapping_anomaly", "stem_hot_headroom"],
    band_overlap: [{ band: "presence", pairs: [{ track_ids: ["t1", "t2"], overlap_fraction: 0.4 }] }],
    master_audio: { peak_dbfs: -0.4, ebu_r128: { true_peak_dbtp: 0.1, integrated_lufs: -15 } },
    suggested_mix_deltas: [{ track_id: "t1", suggested_volume_delta_db: 6 }],
    stems: Array.from({ length: 7 }, (_, i) => ({
      track_id: "t" + i, kind: "midi", role: "harmony", status: !i ? "silent_signal" : i === 1 ? "under_target" : "audible",
      sound_binding: { sound_id: "piano", preset_id: "grand", resource_digest: "a".repeat(64) },
      muted: false, volume_db: -3, note_count: 12, peak_dbfs: i ? -2 : null, rms_dbfs: i ? -21 : null,
      ebu_r128: { true_peak_dbtp: i ? -1.8 : null, integrated_lufs: -22, lra_lu: 3, rms_dbfs: -21 },
      target_relative_rms_db: -5, relative_rms_db: -11, max_safe_boost_db: 4, ...(i === 1 && { suggested_volume_delta_db: 6 }),
      spectrum_bands: bands, spectrum_bands_dbfs: bands, spectral_centroid_hz: 920, stereo_width: 0.3,
      shared_band_evidence: { start_seconds: 1, end_seconds: 4, overlap: 0.4 },
      note_evidence: { attribution: "stem_window_only", below_threshold: 1, threshold_dbfs: -60, windows: 12,
        anomaly_count: i === 1 ? 1 : 0, note_counts: { mapped: 11, unmapped: 1 },
        examples: [{ start_beat: 0, peak_dbfs: null }, ...(i === 1 ? [{ start_beat: 1, mapping_suspect_pitch: 48 }] : [])] },
    })),
  };
  let chat;
  const root = await temp(t, () => chat?.close());
  chat = await createDesktopChat(root, resources, process.execPath, async () => audit,
    async () => ({ revision: 4 }), async () => anchors);
  const full = slimToolResponse("music_analyze", audit);
  const model = await modelServer(t, (res, _, n) => n % 2
    ? invokeTool(res, "audit-" + n, "music_analyze", { mode: "stem_audit", ...(n === 3 && { policy_id: "folk_intimate" }) })
    : answer(res, "已检查"));
  for (const text of ["写一首钢琴曲", "续写副歌", "检查混音"]) await chat.prompt(text, model.config, () => {});
  const [filtered, explicit, ordinary] = [1, 3, 5].map(i => JSON.parse(wireText(model.requests[i].request.messages.at(-1))));
  assert.deepEqual(explicit, full);
  assert.deepEqual(ordinary, full);
  assert.deepEqual(filtered.blocking_flags, audit.blocking_flags);
  assert.equal(filtered.passed, false);
  assert.deepEqual(filtered.warnings, ["note_mapping_anomaly", "stem_hot_headroom"]);
  assert.equal(filtered.band_overlap, undefined);
  assert.deepEqual(explicit.band_overlap, audit.band_overlap);
  assert.deepEqual(filtered.master_audio, audit.master_audio);
  assert.equal(filtered.stems[0].status, "silent_signal");
  assert.deepEqual(filtered.stems.map(s => s.ebu_r128), audit.stems.map(s => s.ebu_r128));
  assert.equal(filtered.stems[1].note_evidence.anomaly_count, 1);
  assert.equal(filtered.stems[1].note_evidence.examples[0].mapping_suspect_pitch, 48);
  assert.doesNotMatch(JSON.stringify(filtered), /quiet_onset_window|below_threshold|suggested_|under_target|relative_rms|max_safe_boost/);
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  t.diagnostic(`stem_audit fixture ${bytes(full)} B -> ${bytes(filtered)} B`);
  assert.ok(bytes(filtered) < bytes(full) * 0.5);
});

test("B3 desktop preserves all 216 warnings for an explicit standard form audit only", async () => {
  const { slimToolResponse, TOOL_PAYLOAD_BYTES } = await contextManager();
  const warnings = Array.from({ length: 216 }, (_, beat) => ({
    code: "lil_actual_warning", beat, track_ids: ["bass", "harmony"], pitches: [48, 49],
    suggested_octave_lift: { track_id: "harmony", semitones: 12, pitch: 49 },
  }));
  const audit = { mode: "form_audit", status: "succeeded", revision: 4, section_count: 8,
    per_section: Array.from({ length: 8 }, (_, id) => ({ id, start_bar: id * 8, end_bar: id * 8 + 8 })),
    lil_warnings: warnings, warnings };
  const standard = { ...audit, detail_level: "standard" };
  assert.ok(Buffer.byteLength(JSON.stringify(standard)) > TOOL_PAYLOAD_BYTES);
  assert.deepEqual(slimToolResponse("music_analyze", standard), standard);
  for (const receipt of [audit, { ...audit, detail_level: "compact" }]) {
    const bounded = slimToolResponse("music_analyze", receipt);
    assert.equal(bounded.payload_truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= TOOL_PAYLOAD_BYTES);
  }
});

test("desktop batch receipts direct catalog lookups to search and preserve search pagination", async () => {
  const { compactBatchReceipt } = await import("../src/context-optimizer.ts");
  const sound = { sound_id: "keys", display_name: "Piano" };
  const preset = { preset_id: "felt", label: "Felt Piano" };
  const { steps } = compactBatchReceipt({ status: "succeeded", steps: [
    { index: 0, response: { resources: [{ ...sound, presets: [preset] }], next_cursor: "page-2" } },
    { index: 1, response: { matches: [{ ...sound, matched_presets: [preset], next_preset_offset: 1 }],
      candidates: [sound], ambiguous: true, fallback: false, next_offset: 3 } },
  ] });
  assert.equal(steps[0].resources[0].presets[0].preset_id, "felt");
  assert.equal(steps[0].next_cursor, undefined);
  assert.equal(steps[0].total, 1);
  assert.match(steps[0].search_hint, /music_sound\(action="search"\)/);
  assert.equal(steps[1].next_offset, 3);
  assert.deepEqual(steps[1].matches[0].matched_presets, [preset]);
  assert.equal(steps[1].matches[0].next_preset_offset, 1);
  assert.deepEqual(steps[1].candidates, [sound]);
  assert.equal(steps[1].ambiguous, true);
  assert.equal(steps[1].fallback, false);
});

test("applied_mix stays in the current user tail with a byte-identical frozen prefix", async () => {
  const history = [user("原来的要求"), assistant(block("已完成"))];
  const frozen = Buffer.from(JSON.stringify(history));
  const base = await flashStream(history);
  const event = { operation_id: "confirmed", intent: "钢琴靠前", summary: ["钢琴音量提高 1 dB"],
    before: { integrated_lufs: -18 }, after: { integrated_lufs: -17 } };
  const next = await flashStream(history, undefined, event);
  for (const stream of [base, next]) assert.equal((await stream.request()).stopReason, "stop");
  const a = base.sent[0].messages, b = next.sent[0].messages;
  const index = b.findIndex(m => wireText(m).includes("<applied_mix>"));
  assert.ok(index >= history.length);
  assert.deepEqual(Buffer.from(JSON.stringify(a.slice(0, index))), Buffer.from(JSON.stringify(b.slice(0, index))));
  assert.deepEqual(a.map(m => m.role), b.map(m => m.role));
  assert.equal(index, b.length - 1);
  assert.match(wireText(b[index]), /^继续编曲\n\n本轮指令/);
  assert.deepEqual(a.slice(index + 1), b.slice(index + 1));
  assert.match(wireText(b[index]), /钢琴靠前.*钢琴音量提高.*integrated_lufs/);
  assert.deepEqual(Buffer.from(JSON.stringify(history)), frozen);
  assert.deepEqual(next.wrapped.terminal().history, base.wrapped.terminal().history);
  assert.doesNotMatch(JSON.stringify(next.wrapped.terminal().history), /applied_mix|钢琴靠前/);
});
