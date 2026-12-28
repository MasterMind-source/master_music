const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const { answer, fault, listenModel, wireText } = require("./fixtures/model-response.cjs");

const runtime = path.resolve(__dirname, "../build/runtime");
const json = async file => JSON.parse(await fs.readFile(file, "utf8"));
const save = (file, data) => fs.writeFile(file, JSON.stringify(data));
const legacy = (head, floor, summary = "早期手动编辑") => ({
  lastIssuedSeq: head,
  lastAckedSeq: floor,
  edits: Array.from({ length: head - floor }, (_, index) => ({
    seq: floor + index + 1, revision: 0, timestamp: 1, summary,
  })),
});

async function fixture(t, threaded = true) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const base = await tempDirectory("music-edit-cursor-");
  const id = threaded ? randomUUID() : "standalone";
  const root = path.join(base, "tasks", id);
  await fs.mkdir(root, { recursive: true });
  const log = path.join(root, "pending-manual-edits.json");
  let task;
  const open = async () => task = await openTask(root, runtime, process.execPath);
  async function close() {
    const session = task;
    task = undefined;
    await session?.close();
  }
  t.after(async () => {
    try { await close(); }
    finally { await tempDirectory.remove(base); }
  });
  return {
    base, id, root, log, open, close, readLog: () => json(log),
    history: threadId => path.join(threadId ? path.join(root, "threads", threadId) : root, "desktop-chat.json"),
  };
}

async function model(t) {
  const requests = [];
  let respond = res => answer(res, "已收到。");
  const baseUrl = await listenModel(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    respond(res);
  });
  const config = {
    baseUrl, protocol: "openai-completions", modelId: "manual-edit-local",
    contextWindow: 128_000, maxTokens: 4_000,
  };
  return {
    ask: (task, options) => task.chat("当前工程有什么？", config, () => {}, undefined, undefined, options),
    respond: handler => { respond = handler; },
    texts: () => requests.at(-1).messages.map(wireText),
    snapshot() {
      const text = this.texts().findLast(value => value.startsWith("工程快照（来自编辑器）\n"));
      assert.ok(text, "current project snapshot was sent");
      return JSON.parse(text.split("\n")[1]);
    },
  };
}

test("legacy logs migrate atomically and sequence numbers survive reopen", async t => {
  const f = await fixture(t, false);
  const old = legacy(9, 7);
  await save(f.log, old);
  await save(f.history(), { schemaVersion: 2, messages: [], lastAckedEditSeq: 7 });
  let task = await f.open();
  assert.deepEqual(await f.readLog(), {
    version: 1, headSeq: 9, floorSeq: 7, baselineGeneration: 0, edits: old.edits,
    watermarks: { "": { ackedSeq: 7, baselineGeneration: 0 } },
  });
  assert.deepEqual(task.getSyncState().pendingManualEdits.map(edit => edit.seq), [8, 9]);
  await task.addAudio("第一次追加");
  await f.close();
  task = await f.open();
  await task.addAudio("重开后追加");
  const log = await f.readLog();
  assert.equal(log.headSeq, 11);
  assert.deepEqual(log.edits.map(edit => edit.seq), [8, 9, 10, 11]);
});

test("threads ACK independently after history commits, including recovery after a missed ACK", async t => {
  const provider = await model(t);
  const f = await fixture(t);
  let task = await f.open();
  const firstId = (await task.listThreads())[0].threadId;
  const secondId = (await task.createThread("另一条对话")).activeThreadId;
  const first = await task.forThread(firstId);
  const second = await task.forThread(secondId);
  await task.addAudio("两个线程共用的录音轨");

  const abort = new AbortController();
  provider.respond(() => abort.abort());
  assert.deepEqual(await provider.ask(second, { signal: abort.signal }), { paused: true });
  assert.equal(provider.snapshot().manualEdits[0].seq, 1);
  assert.equal((await json(f.history(secondId))).lastTurnOutcome.status, "aborted");
  assert.deepEqual((await f.readLog()).watermarks, {});

  provider.respond(res => fault(res, 401, { message: "fixture rejected" }));
  await assert.rejects(provider.ask(second), /401|fixture rejected/i);
  assert.deepEqual((await f.readLog()).watermarks, {});

  provider.respond(res => answer(res, "已收到。"));
  const historyPath = f.history(secondId);
  await fs.rename(historyPath, historyPath + ".held");
  await fs.mkdir(historyPath);
  try {
    await assert.rejects(provider.ask(second), /EISDIR|EPERM|ENOTEMPTY|EEXIST/);
  } finally {
    await fs.rmdir(historyPath);
    await fs.rename(historyPath + ".held", historyPath);
  }
  assert.deepEqual((await f.readLog()).watermarks, {});

  await provider.ask(first);
  assert.equal(provider.snapshot().manualEdits[0].seq, 1);
  const cursor = { ackedSeq: 1, baselineGeneration: 0 };
  const committed = await f.readLog();
  assert.deepEqual(committed.watermarks, { [firstId]: cursor });
  assert.deepEqual((await json(f.history(firstId))).manualEditCursor, cursor);
  assert.deepEqual(first.getSyncState().pendingManualEdits, []);
  assert.deepEqual(second.getSyncState().pendingManualEdits.map(edit => edit.seq), [1]);
  await f.close();
  // Model a process interruption after the history rename but before the ACK.
  await save(f.log, { ...committed, watermarks: {} });
  task = await f.open();
  const reopenedFirst = await task.forThread(firstId);
  assert.deepEqual((await f.readLog()).watermarks, { [firstId]: cursor });
  await provider.ask(reopenedFirst);
  assert.equal(provider.snapshot().manualEdits, undefined);
  await provider.ask(await task.forThread(secondId));
  assert.equal(provider.snapshot().manualEdits[0].seq, 1);
  assert.deepEqual((await f.readLog()).watermarks, { [firstId]: cursor, [secondId]: cursor });
});

test("count pruning advances past an archived thread and reopening it resyncs from the live snapshot", async t => {
  const provider = await model(t);
  const f = await fixture(t);
  const { createThreadStore } = await import("../src/thread-store.ts");
  const { projectFolders } = await import("../src/project-folders.ts");
  const { storageLease } = await import("../build/runtime/session.mjs");
  const store = createThreadStore(projectFolders(f.base), id => id === f.id, file => storageLease(file, runtime));
  await save(f.log, legacy(128, 0));
  let task = await f.open();
  const laggingId = (await task.listThreads())[0].threadId;
  const activeId = (await task.createThread("当前对话")).activeThreadId;
  await provider.ask(task);
  const activeCursor = (await f.readLog()).watermarks[activeId];
  assert.equal(activeCursor.ackedSeq, 128);
  await f.close();
  await store.archiveThread(f.id, laggingId);
  task = await f.open();
  await task.addAudio("归档后新增的录音轨");
  const pruned = await f.readLog();
  assert.equal(pruned.headSeq, 129);
  assert.equal(pruned.floorSeq, 1);
  assert.equal(pruned.edits.length, 128);
  assert.equal(pruned.edits[0].seq, 2);
  assert.equal((await store.listThreads(f.id)).find(thread => thread.threadId === laggingId).status, "archived");
  await f.close();
  await store.restoreThread(f.id, laggingId);
  task = await f.open();
  const lagging = await task.forThread(laggingId);
  await provider.ask(lagging);
  assert.match(provider.texts().at(-1), /超出保留范围.*完整工程快照/);
  assert.equal(provider.snapshot().tracks[0].name, "归档后新增的录音轨");
  assert.ok(provider.snapshot().timeline);
  assert.equal(provider.snapshot().manualEdits, undefined);
  assert.equal((await f.readLog()).watermarks[laggingId].ackedSeq, 129);
  await task.addAudio("快照之后的手动编辑");
  await provider.ask(lagging);
  assert.deepEqual(provider.snapshot().manualEdits.map(edit => edit.seq), [130]);
});

test("the UTF-8 byte cap prunes entries even below the count limit", async t => {
  const f = await fixture(t, false);
  const old = legacy(48, 0, "节".repeat(640));
  await save(f.log, old);
  await f.open();
  const log = await f.readLog();
  assert.equal(log.headSeq, 48);
  assert.ok(log.floorSeq > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(log.edits)) <= 64 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify([old.edits[log.floorSeq - 1], ...log.edits])) > 64 * 1024);
  assert.deepEqual(log.edits, old.edits.slice(log.floorSeq));
});

test("a version restore and the checkpoint rollback API persist a new baseline for every thread", async t => {
  const provider = await model(t);
  const f = await fixture(t);
  let task = await f.open();
  const firstId = (await task.listThreads())[0].threadId;
  const secondId = (await task.createThread("未同步的对话")).activeThreadId;
  const { checkpoint_id: versionId } = await task.checkpoints("save", "基线");
  await task.addAudio("即将回滚的录音轨");
  await provider.ask(await task.forThread(firstId));
  const before = await f.readLog();
  const revision = (await task.summary()).revision;
  await assert.rejects(task.restoreVersion(versionId, revision - 1), /stale_expected_revision/);
  assert.deepEqual(await f.readLog(), before);
  const { project } = await task.restoreVersion(versionId, revision);
  const restored = await f.readLog();
  assert.equal(restored.baselineGeneration, before.baselineGeneration + 1);
  assert.equal(restored.headSeq, before.headSeq + 1);
  assert.equal(restored.floorSeq, before.headSeq);
  assert.deepEqual(restored.watermarks, {});
  await f.close();
  task = await f.open();
  for (const id of [firstId, secondId]) {
    await provider.ask(await task.forThread(id));
    assert.match(provider.texts().at(-1), /已恢复工程版本 .*完整工程快照/);
    assert.ok(provider.texts().at(-1).includes(versionId));
    assert.equal(provider.snapshot().track_count, project.tracks.length);
    assert.equal(provider.snapshot().manualEdits, undefined);
    assert.deepEqual((await f.readLog()).watermarks[id], {
      ackedSeq: restored.headSeq, baselineGeneration: restored.baselineGeneration,
    });
  }
  assert.equal((await task.checkpoints("restore", versionId)).restored, true);
  assert.equal((await f.readLog()).baselineGeneration, restored.baselineGeneration + 1);
  await provider.ask(task);
  assert.match(provider.texts().at(-1), /已恢复工程版本 .*完整工程快照/);
});

test("invalid and ahead cursors are rejected without moving the log head or rewriting the watermark", async t => {
  const f = await fixture(t, false);
  const task = await f.open();
  await task.addAudio("已记录的修改");
  await f.close();
  const log = await f.readLog();
  for (const [cursor, error] of [
    [null, /invalid_manual_edit_cursor/],
    [{ ackedSeq: -1, baselineGeneration: 0 }, /invalid_manual_edit_cursor/],
    [{ ackedSeq: 0.5, baselineGeneration: 0 }, /invalid_manual_edit_cursor/],
    [{ ackedSeq: "1", baselineGeneration: 0 }, /invalid_manual_edit_cursor/],
    [{ ackedSeq: 1 }, /invalid_manual_edit_cursor/],
    [{ ackedSeq: 2, baselineGeneration: 0 }, /manual_edit_cursor_ahead/],
    [{ ackedSeq: 1, baselineGeneration: 1 }, /manual_edit_cursor_ahead/],
  ]) {
    const damaged = { ...log, watermarks: { "": cursor } };
    await save(f.log, damaged);
    await assert.rejects(f.open(), error);
    assert.deepEqual(await f.readLog(), damaged);
  }
  await save(f.log, log);
  const history = { schemaVersion: 2, messages: [], lastAckedEditSeq: 2 };
  await save(f.history(), history);
  await assert.rejects(f.open(), /manual_edit_cursor_ahead/);
  assert.deepEqual(await f.readLog(), log);
  assert.deepEqual(await json(f.history()), history);
});
