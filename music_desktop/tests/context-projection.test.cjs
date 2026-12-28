const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { copyFile, mkdir, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { wireText, answer, invokeTool, fault } = require("./fixtures/model-response.cjs");
const {
  resources,
  contextManager,
  runtime,
  memoryModule,
  temp,
  load,
  save,
  snapshotTitle,
  isSnapshot,
  currentSnapshot,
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
  thinking,
  flashStream,
  batchHistory,
} = require("./fixtures/context-lifecycle.cjs");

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
  assert.equal(expanded.max_tokens ?? expanded.max_completion_tokens, 8192);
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

test("B2 old batch projection never changes active or archived audit messages", async t => {
  let task;
  const root = await temp(t, () => task?.close());
  const batch = batchHistory();
  // Ensure net savings without reusing the batch receipt's leak marker.
  batch.at(-1).content = [block("已完成批量修改。".repeat(100) + "助手全文末尾")];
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
  const summary = model.requests.at(-1).request.messages.map(wireText).find(text => text.includes("<compaction_summary>"));
  assert.match(summary, /助手\[1\] 已完成批量修改/);
  assert.doesNotMatch(summary, /助手全文末尾/);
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
