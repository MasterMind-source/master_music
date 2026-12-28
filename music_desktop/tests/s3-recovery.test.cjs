const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const tempDirectory = require("./fixtures/temp-directory.cjs");

const runtime = path.resolve(__dirname, "../build/runtime");
const hash = text => createHash("sha256").update(text).digest("hex");
const save = (file, value) => fs.writeFile(file, JSON.stringify(value));
const json = async file => JSON.parse(await fs.readFile(file, "utf8"));
const settlement = () => import("../src/chat-settlement.ts");
const intent = "继续补齐副歌的和声。";
const request = intent + "\n<reasoning>private-block</reasoning>\n此前回复节选：old-reply";

async function sample(t, text = request) {
  const { emptyHistory } = await import("../src/context-manager.ts");
  const base = await tempDirectory("music-s3-");
  const id = randomUUID();
  const root = path.join(base, "tasks", id);
  await fs.mkdir(root, { recursive: true });
  const threadId = "thread-" + hash(id).slice(0, 32);
  const turnId = randomUUID();
  const source = { threadId, turnId, request: text };
  const outcome = { status: "aborted", writeState: "confirmed", confirmedRevision: 1, text: "old-reply" };
  const history = {
    ...emptyHistory(),
    messages: [{ role: "user", content: text, turnId }],
    lastCommittedTurnId: turnId, lastTurnOutcome: outcome, turnOutcomes: { [turnId]: outcome },
    ptcRecovery: { threadId, turnId, request: text, requestDigest: hash(text),
      writes: ["prior-write"], programs: ["prior-program"], pendingExports: [],
      receipts: [{ tool: "music_mix", action: "update", revision: 1 }] },
  };
  let task;
  const close = async () => {
    const current = task;
    task = undefined;
    await current?.close();
  };
  t.after(async () => {
    try { await close(); } finally { await tempDirectory.remove(base); }
  });
  const open = async () => {
    const { openTask } = await import("../build/runtime/session.mjs");
    return task = await openTask(root, runtime, process.execPath);
  };
  const file = path.join(root, "threads", threadId, "desktop-chat.json");
  const start = async () => {
    await save(path.join(root, "desktop-chat.json"), history);
    return open();
  };
  return { id, root, history, source, file, start, open, close };
}

test("128k protected chain stays intact until explicit disk settlement creates a clean thread", async t => {
  const { estimateTokens } = await import("../src/context-manager.ts");
  const { projectOldTurns, historyForWorker, foldOlderTurns, emergencyToolGroups } = await import("../src/context-optimizer.ts");
  const f = await sample(t);
  const { history, source } = f;
  for (let i = 0; i < 4; i++) {
    const id = "inspect-" + i;
    history.messages.push(
      { role: "assistant", stopReason: "toolUse", content: [
        { type: "thinking", thinking: "hidden-thought" },
        { type: "toolCall", id, name: "music_inspect", arguments: { view: "summary" } },
      ] },
      { role: "toolResult", toolCallId: id, toolName: "music_inspect",
        content: [{ type: "text", text: JSON.stringify({ status: "succeeded", revision: 1, details: "谱".repeat(32000) }) }] },
    );
  }
  const replay = historyForWorker(history);
  const before = structuredClone(history);
  assert.ok(estimateTokens(history.messages) > 128000);
  assert.equal(projectOldTurns(replay).minKeep, 1);
  assert.deepEqual(foldOlderTurns(replay, 0, 128000), before.messages);
  assert.deepEqual(emergencyToolGroups(history.messages, replay), []);
  assert.deepEqual(history, before);

  const task = await f.start();
  const verification = await task.verifyRecoveryDisk(source);
  await assert.rejects(task.verifyAndContinueInNewThread({ ...source, ...verification,
    engineRevision: verification.engineRevision + 1 }), /verification_stale/);
  const view = await task.verifyAndContinueInNewThread({ ...source, ...verification });
  assert.equal(view.project.id, f.id);
  assert.equal(view.threads.length, 2);
  assert.notEqual(view.activeThreadId, source.threadId);
  const sealed = await json(f.file);
  const { sealedRecovery, ...original } = sealed;
  assert.deepEqual(original, before);
  assert.equal(sealedRecovery.successorThreadId, view.activeThreadId);
  assert.equal(sealedRecovery.turnId, source.turnId);
  assert.ok(sealedRecovery.sealedAt > 0);
  assert.equal(sealedRecovery.verificationDigest, verification.verificationDigest);
  assert.equal(sealedRecovery.requestDigest, hash(request));

  const next = await task.readThreadHistory();
  assert.deepEqual(next.messages, []);
  assert.equal(projectOldTurns(historyForWorker(next)).minKeep, 0);
  assert.ok(next.continuation.intent.includes(intent));
  assert.equal(view.threads.find(row => row.threadId === view.activeThreadId).state.draft, next.continuation.intent);
  assert.equal(next.continuation.snapshot.revision, view.projectSnapshot.revision);
  assert.doesNotMatch(JSON.stringify(next), /toolCall|inspect-|谱|hidden-thought|private-block|old-reply|prior-|ptcRecovery|turnOutcomes|sealedRecovery/);
  assert.ok(estimateTokens(next.continuation) < 1000);
  const old = await task.forThread(source.threadId);
  await assert.rejects(old.retryChatSave(source.turnId), /recovery_sealed/);
  await assert.rejects(old.resetChat(), /recovery_sealed/);
  await assert.rejects(old.chat(request, {}, () => {}), /recovery_sealed/);
  assert.deepEqual(await json(f.file), sealed);
});

test("configuration failure and cancellation cannot steal a prior write's recovery after restart", async t => {
  const f = await sample(t);
  const task = await f.start();
  const failed = randomUUID();
  await assert.rejects(task.chat(request, {}, () => {}, undefined, undefined, { turnId: failed }), /配置模型/);
  const verify = async (session, later) => {
    const state = session.getSyncState();
    assert.equal(state.lastCommittedTurnId, later);
    assert.equal(state.recoveryTurnId, f.source.turnId);
    await assert.rejects(session.verifyRecoveryDisk({ ...f.source, turnId: later }), /source_mismatch/);
    return session.verifyRecoveryDisk(f.source);
  };
  await verify(task, failed);
  await f.close();
  // Enter the chat service directly so cancellation settles inside the turn,
  // rather than cancelling a waiter in the project queue.
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const cancelled = randomUUID();
  const chat = await createDesktopChat(f.root, runtime, process.execPath, assert.fail, assert.fail, assert.fail,
    undefined, undefined, undefined, undefined, undefined, undefined,
    { threadId: f.source.threadId, beginTurn() {}, event() {} });
  try {
    assert.deepEqual(await chat.prompt(request, {}, () => {}, undefined, undefined,
      { turnId: cancelled, signal: AbortSignal.abort() }), { paused: true });
  } finally { await chat.close(); }
  const reopened = await f.open();
  const proof = await verify(reopened, cancelled);
  await reopened.verifyAndContinueInNewThread({ ...f.source, ...proof });
  assert.equal((await json(f.file)).sealedRecovery.turnId, f.source.turnId);
});

test("restoring a version drops stale programs but preserves the unknown export across restart", async t => {
  const f = await sample(t);
  f.history.ptcRecovery.pendingExports = ["unknown-wav"];
  const task = await f.start();
  const { checkpoint_id } = await task.checkpoints("save", "恢复前");
  await task.restoreVersion(checkpoint_id, (await task.summary()).revision);
  const stored = await json(f.file);
  assert.equal(stored.ptcRecovery, undefined);
  assert.deepEqual(stored.pendingExports, ["unknown-wav"]);
  await f.close();
  const reopened = await f.open();
  await assert.rejects(reopened.verifyRecoveryDisk(f.source), /export_pending/);
  await assert.rejects(reopened.saveForFork(), /pending_project_work/);
  await reopened.resetChat();
  await assert.rejects(reopened.saveForFork(), /pending_project_work/);
});

test("r60 cannot verify r66 and changes to disk bytes, session or project invalidate the proof", async t => {
  const { verifyDisk } = await settlement();
  const f = await sample(t);
  const ref = "project";
  const file = path.join(f.root, ref, "project.mproj.json");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(path.join(f.root, "desktop-project-ref"), ref);
  const head = { project_ref: ref, native_session: "native", engine_revision: 60, session_generation: "one" };
  const verify = () => verifyDisk(f.root, head, f.source, f.history);
  await save(file, { session_id: "native", revision: 66, tracks: [] });
  await assert.rejects(verify(), /disk_mismatch/);
  head.engine_revision = 66;
  const proof = await verify();
  await fs.appendFile(file, "\n");
  assert.notEqual((await verify()).verificationDigest, proof.verificationDigest);
  head.native_session = "other";
  await assert.rejects(verify(), /disk_mismatch/);
  head.native_session = "native";
  head.project_ref = "other";
  await assert.rejects(verify(), /disk_mismatch/);
});

test("reconnect with a reused revision cannot consume the previous generation's verification", async t => {
  const f = await sample(t);
  const task = await f.start();
  const verified = await task.verifyRecoveryDisk(f.source);
  await task.reopen();
  const fresh = await task.verifyRecoveryDisk(f.source);
  assert.equal(fresh.engineRevision, verified.engineRevision);
  assert.notEqual(fresh.verificationDigest, verified.verificationDigest);
  await assert.rejects(task.verifyAndContinueInNewThread({ ...f.source, ...verified }), /verification_stale/);
  assert.equal((await task.listThreads()).length, 1);
  assert.equal((await json(f.file)).sealedRecovery, undefined);
});

test("identical 600-byte prefixes cannot claim another request, turn, thread or selection", async t => {
  const prefix = "a".repeat(600);
  const f = await sample(t, prefix + "A");
  const { matchesRecovery } = await settlement();
  const task = await f.start();
  assert.ok(matchesRecovery(f.history, f.source.threadId, f.source));
  const proof = await task.verifyRecoveryDisk(f.source);
  for (const diff of [{ request: prefix + "B" }, { request: prefix }, { request: prefix + "A\n此前回复节选：B" },
    { turnId: randomUUID() }, { threadId: "thread-" + "1".repeat(32) },
    { selection: { track_id: "other", revision: 1 } }]) {
    const changed = { ...f.source, ...diff };
    assert.equal(matchesRecovery(f.history, f.source.threadId, changed), false);
    await assert.rejects(task.verifyAndContinueInNewThread({ ...changed, ...proof }), /source_mismatch/);
  }
  await assert.rejects(task.chat(prefix + "B", {}, () => {}, undefined, undefined,
    { recoverySource: f.source }), /source_mismatch/);
  await assert.rejects(task.chat(prefix + "B", {}, () => {}, undefined, undefined,
    { turnId: f.source.turnId }), /source_mismatch/);
  assert.deepEqual(await json(f.file), f.history);
});

test("a late pending save cannot replace a seal or replay the source after restart", async t => {
  const f = await sample(t);
  const task = await f.start();
  const proof = await task.verifyRecoveryDisk(f.source);
  const view = await task.verifyAndContinueInNewThread({ ...f.source, ...proof });
  await f.close();
  const sealed = await json(f.file);
  const turnId = randomUUID();
  const late = { threadId: f.source.threadId, text: "late", turnId, next: { ...f.history, lastCommittedTurnId: turnId } };
  const pending = path.join(path.dirname(f.file), "desktop-chat-pending.json");
  await save(pending, late);
  const reopened = await f.open();
  const source = await reopened.forThread(f.source.threadId);
  await assert.rejects(source.retryChatSave(turnId), /recovery_sealed/);
  await assert.rejects(source.chat(request, {}, () => {}, undefined, undefined, { turnId }), /recovery_sealed/);
  assert.deepEqual(await json(f.file), sealed);
  assert.deepEqual(await json(pending), late);
  assert.equal(reopened.getSyncState().threadId, view.activeThreadId);
});

test("interruption on either side of the history rename never publishes two retryable owners", async t => {
  const f = await sample(t);
  const { stageContinuation } = await settlement();
  const { writeJsonAtomic } = await import("../src/context-manager.ts");
  let task = await f.start();
  const stage = async () => {
    const proof = await task.verifyRecoveryDisk(f.source);
    const { revision } = await task.summary();
    await f.close();
    return stageContinuation(f.root, f.source, proof.verificationDigest, { revision });
  };
  await stage();
  task = await f.open();
  assert.equal((await task.listThreads()).length, 1);
  assert.deepEqual(await json(f.file), f.history);
  const marker = await stage();
  await writeJsonAtomic(f.file, { ...f.history, sealedRecovery: marker });
  for (let i = 0; i < 2; i++) {
    task = await f.open();
    assert.equal((await task.listThreads()).length, 2);
    assert.equal(task.getSyncState().threadId, marker.successorThreadId);
    await assert.rejects((await task.forThread(f.source.threadId)).retryChatSave(f.source.turnId), /recovery_sealed/);
    await f.close();
  }
});

test("unknown writes, missing receipts and pending exports block verification and confirmation", async t => {
  const f = await sample(t);
  const { verifySource } = await settlement();
  for (const alter of [
    h => h.lastTurnOutcome.writeState = "uncertain",
    h => h.interruptedWrite = { turnId: f.source.turnId, request },
    h => h.ptcRecovery.receipts = [],
    h => h.ptcRecovery.writes.push("unconfirmed-write"),
    h => h.ptcRecovery.confirmedWritesDigest = hash("[]"),
    h => h.ptcRecovery.receipts[0].status = "unknown",
    h => h.ptcRecovery.receipts[0].revision_confirmed = false,
    h => h.lastTurnOutcome.confirmedRevision = 2,
    h => h.lastTurnOutcome.writeReceipts = [{ status: "uncertain" }],
    h => h.ptcRecovery.pendingExports = ["unconfirmed-export"],
    h => h.ptcRecovery.pendingExports = "unknown",
  ]) {
    const history = structuredClone(f.history);
    alter(history);
    assert.throws(() => verifySource(history, f.source.threadId, f.source, f.id), /write_unknown|export_pending/);
  }
  const task = await f.start();
  const proof = await task.verifyRecoveryDisk(f.source);
  await save(path.join(path.dirname(f.file), "desktop-chat-pending.json"), { writeState: "uncertain" });
  await assert.rejects(task.verifyAndContinueInNewThread({ ...f.source, ...proof }), /pending_project_work/);
  assert.deepEqual(await json(f.file), f.history);
  assert.equal((await task.listThreads()).length, 1);
});
