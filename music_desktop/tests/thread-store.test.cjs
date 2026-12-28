const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");

const runtime = join(__dirname, "../build/runtime");
const engine = join(runtime, process.platform === "win32" ? "music-engine.exe" : "music-engine");
const json = async file => JSON.parse(await readFile(file, "utf8"));
const save = (file, value) => writeFile(file, JSON.stringify(value));
const absent = file => assert.rejects(lstat(file), { code: "ENOENT" });
const task = (id, projectId = "default") => ({ id, projectId, title: "片段", messages: ["草图"], draft: "未发送" });
function storage(values = {}) {
  return {
    getItem(key) { return values[key] ?? null; },
    setItem(key, value) { values[key] = value; },
  };
}

async function setup(t) {
  const { projectFolders } = await import("../src/project-folders.ts");
  const { createThreadStore, threadPaths } = await import("../src/thread-store.ts");
  const profile = await mkdtemp(join(await realpath(tmpdir()), "music-threads-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const folders = projectFolders(profile);
  const id = randomUUID();
  const root = await folders.directory(id);
  await mkdir(root, { recursive: true });
  let clock = 100;
  const { storageLease } = await import("../build/runtime/session.mjs");
  const open = (guard = () => true) => createThreadStore(folders, guard, file => storageLease(file, runtime), () => clock);
  return { profile, folders, root, id, open, store: open(), tick: time => { clock = time; },
    paths: key => threadPaths(root, key), file: join(root, "threads", "manifest.json") };
}

function journal(task_id) {
  const pending = {
    action: "commit", task_id, operation_id: randomUUID(), group_id: randomUUID(), session_generation: "gen",
    previous_digest: "a".repeat(64), engine_revision: 2, before: { z: 3, a: 2 }, after: { z: 4, a: 2 },
  };
  const canonical = JSON.stringify(pending, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return { pending, digest: createHash("sha256").update(canonical).digest("hex") };
}

test("exclusive migration publishes one versioned manifest, leaving the original bytes and transaction identity intact", async t => {
  const { id, root, open, file, paths, folders } = await setup(t);
  const { loadChatHistory } = await import("../src/context-manager.ts");
  const original = '[ { "role": "user", "content": "原始请求" } ]\n';
  const source = join(root, "desktop-chat.json");
  const projectJournal = join(root, ".pending-project-group.json");
  const pending = join(root, "desktop-chat-pending.json");
  const record = journal(id);
  const receipt = { turnId: "turn", text: "未确认的操作", ptcRecovery: { request: "继续", writes: ["dispatch"] } };
  await writeFile(source, original);
  await save(projectJournal, record);
  await save(pending, receipt);

  const calls = [];
  const store = open(async projectId => { calls.push(projectId); return true; });
  const manifest = await store.migrateProject(id);
  const key = manifest.defaultThreadId;
  assert.deepEqual(calls, [id]);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.project.id, id);
  assert.equal(manifest.activeThreadId, key);
  assert.equal(manifest.threads.length, 1);
  assert.deepEqual(manifest.threads[0].state.messages, ["原始请求"]);
  assert.deepEqual(await json(file), manifest);
  assert.deepEqual(await json(projectJournal), record);
  await absent(join(dirname(paths(key).historyFile), ".pending-project-group.json"));
  assert.deepEqual(await json(paths(key).receiptFile), receipt);
  assert.deepEqual(await json(pending), receipt);
  await assert.rejects(folders.directory(key));
  assert.throws(() => paths("../.."), /invalid_thread_id/);

  const before = await readFile(file, "utf8");
  assert.equal(await readFile(paths(key).historyFile, "utf8"), original);
  const history = await loadChatHistory(paths(key));
  assert.equal(history.schemaVersion, 2);
  assert.ok(history.messages[0].turnId);
  assert.deepEqual(await json(paths(key).historyFile), history);
  assert.equal(await readFile(source, "utf8"), original);
  await assert.rejects(store.deleteThread(id, key), /pending_project_work/);
  await rm(projectJournal);
  await assert.rejects(store.archiveThread(id, key), /pending_project_work/);
  await rm(paths(key).receiptFile);
  await save(source, []);
  assert.equal((await open().migrateProject(id, task(id))).defaultThreadId, key);
  assert.equal(await readFile(file, "utf8"), before);
  assert.deepEqual(await loadChatHistory(paths(key).historyFile), history);
  await absent(paths(key).receiptFile);
});

test("valid completed receipt survives migration without a prior history", async t => {
  const { id, root, paths, store } = await setup(t);
  const { emptyHistory } = await import("../src/context-manager.ts");
  const next = { ...emptyHistory(), lastCommittedTurnId: "pending", lastTurnOutcome: { status: "completed", text: "已保存" } };
  const receipt = { turnId: "pending", text: "请求", next };
  await save(join(root, "desktop-chat-pending.json"), receipt);
  const m = await store.migrateProject(id);
  assert.deepEqual(await json(paths(m.defaultThreadId).receiptFile), receipt);
  await assert.rejects(store.deleteProject(id, { confirmProjectId: id }), /pending_project_work/);
});

test("unreadable and malformed pending records fail before even attempting to read the legacy chat", async t => {
  const { root, store, id } = await setup(t);
  const chat = join(root, "desktop-chat.json");
  await writeFile(chat, "{broken chat");
  for (const name of [".pending-project-group.json", "desktop-chat-pending.json"]) {
    const file = join(root, name);
    const invalid = name.startsWith(".")
      ? [journal(randomUUID()), { ...journal(id), digest: "wrong" }, {}]
      : [null, { turnId: "ok" }, { turnId: "1", text: "x", next: { schemaVersion: 2, messages: [] } },
        { turnId: "1", text: "x", binding: { task_id: randomUUID() } }];
    for (const value of invalid) {
      await save(file, value);
      await assert.rejects(store.migrateProject(id), /group_journal_invalid|invalid_pending_chat_history/);
      assert.deepEqual(await json(file), value);
    }
    await writeFile(file, "{");
    await assert.rejects(store.rebuildWorkspace(), /unreadable_json: .*pending/);
    await rm(file);
    await mkdir(file);
    await assert.rejects(store.migrateProject(id), /invalid_file: .*pending/);
    await rm(file, { recursive: true });
    assert.deepEqual(await readdir(root), ["desktop-chat.json"]);
  }
  await assert.rejects(store.migrateProject(id), /unreadable_json: desktop-chat.json/);
  assert.deepEqual(await readdir(root), ["desktop-chat.json"]);
  await save(chat, []);
  assert.equal((await store.migrateProject(id)).version, 1);
});

test("installed storage leases work with an empty PATH and protect deletion until release", async t => {
  const { folders, id, root, open, profile } = await setup(t);
  const { withProjectStorage, storageLease } = await import("../build/runtime/session.mjs");
  const owner = join(root + ".threads.lock", "desktop.events.json.lock");
  const previous = process.env.PATH;
  process.env.PATH = join(profile, "empty-path");
  try {
    await withProjectStorage(root, runtime, async active => {
      const store = open(active);
      assert.equal((await store.rebuildWorkspace()).activeProjectId, id);
      for (const lock of [folders.groupsFile + ".lock", root + ".threads.lock"])
        assert.ok((await lstat(join(lock, "writer.events.json.lock"))).isFile());
      await absent(join(root, "desktop.events.json.lock"));
      await store.deleteProject(id, { confirmProjectId: id });
      await absent(root);
      assert.ok(active());
      assert.ok((await lstat(owner)).isFile());
      await assert.rejects(storageLease(owner, runtime), /task owner lease unavailable/);
    });
    const next = await storageLease(owner, runtime);
    await next.close();
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

test("ownership refusal, competing writers and damaged manifests cannot initialize over existing state", async t => {
  const { id, root, open, store, file } = await setup(t);
  await assert.rejects(open(() => false).migrateProject(id), /exclusive_required/);
  assert.deepEqual(await readdir(root), []);
  const { writerLease } = await import("../../music_agent_core/index.ts");
  const lock = root + ".threads.lock";
  await mkdir(lock);
  const holder = await writerLease(join(lock, "writer.events.json.lock"), engine);
  try {
    await assert.rejects(store.migrateProject(id), /thread_store_busy/);
    await absent(file);
    assert.ok(holder.active());
  } finally { await holder.close(); }
  const m = await store.migrateProject(id);
  for (const invalid of [{ ...m, version: 2 }, { ...m, threads: [] },
    { ...m, threads: [{ ...m.threads[0], threadId: "../.." }] }]) {
    await save(file, invalid);
    await assert.rejects(store.migrateProject(id), /invalid_thread_manifest/);
    assert.deepEqual(await json(file), invalid);
  }
  await rm(file);
  await assert.rejects(store.rebuildWorkspace(), /invalid_thread_manifest/);
  await absent(file);
});

test("empty legacy locks and a crashed catalog writer do not strand the workspace", async t => {
  const { store, root, folders, id } = await setup(t);
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const lock = folders.groupsFile + ".lock";
  await mkdir(root + ".threads.lock");
  await mkdir(lock);
  const worker = spawn(process.execPath, ["--input-type=module", "-e", `
    import { writerLease } from "../music_agent_core/index.ts";
    await writerLease(process.argv[1], process.argv[2]);
    process.send("ready");
  `, join(lock, "writer.events.json.lock"), engine], { cwd: dirname(__dirname), stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => worker.kill());
  const exit = once(worker, "exit");
  const [ready] = await Promise.race([once(worker, "message"), exit]);
  assert.equal(ready, "ready");
  await assert.rejects(store.rebuildWorkspace(), /thread_store_busy/);
  worker.kill("SIGKILL");
  await exit;
  assert.equal((await store.rebuildWorkspace()).activeProjectId, id);
});

test("thread CRUD isolates history, drafts and cursors, persists visits, and preserves stable ties", async t => {
  const { id, root, open, tick, paths, store, file } = await setup(t);
  const { emptyHistory, loadChatHistory } = await import("../src/context-manager.ts");
  const compaction = { summary: "摘要", count: 2, lastCompactedAt: 40 };
  await save(join(root, "desktop-chat.json"), { ...emptyHistory(), lastAckedEditSeq: 6, compaction });
  const first = (await store.migrateProject(id)).defaultThreadId;
  const second = (await store.createThread(id, "第二条")).activeThreadId;
  const third = (await store.createThread(id, "第三条")).activeThreadId;
  const order = async () => (await open().listThreads(id)).map(item => item.threadId);
  assert.deepEqual(await order(), [second, third, first]);
  tick(210);
  await store.switchThread(id, first);
  tick(220);
  await store.renameThread(id, third, "  和弦  ");
  await store.updateThreadState(id, third, { draft: "独立草稿", queue: [{ key: "q", text: "待发送", style: "producer" }] });
  assert.deepEqual(await order(), [first, second, third]);
  const disk = await json(file);
  assert.equal(disk.activeThreadId, first);
  assert.equal(disk.threads[0].lastAccessedAt, 210);
  assert.equal(disk.threads[0].state.lastAckedEditSeq, 6);
  assert.deepEqual(disk.threads[0].state.compaction, compaction);
  assert.equal(disk.threads[0].state.draft, "");
  assert.equal(disk.threads[2].title, "和弦");
  assert.equal(disk.threads[2].state.draft, "独立草稿");
  assert.equal(disk.threads[2].state.lastAckedEditSeq, 0);
  assert.equal(disk.threads[2].updatedAt, 220);
  assert.equal(disk.threads[2].lastAccessedAt, 100);
  await assert.rejects(store.renameThread(id, first, "   "), /invalid_thread_manifest/);
  await assert.rejects(store.updateThreadState(id, first, { lastAckedEditSeq: -1 }), /invalid_thread_manifest/);
  assert.deepEqual(await json(file), disk);
  await save(paths(third).historyFile, [{ role: "user", content: "私有消息" }]);
  const archived = await store.archiveThread(id, first);
  assert.equal(archived.activeThreadId, second);
  await assert.rejects(store.switchThread(id, first), /thread_archived/);
  await store.restoreThread(id, first);
  await store.switchThread(id, first);
  await store.deleteThread(id, third);
  await absent(dirname(paths(third).historyFile));
  assert.deepEqual(await loadChatHistory(paths(second)), emptyHistory());
  assert.equal((await loadChatHistory(paths(first))).lastAckedEditSeq, 6);
  assert.deepEqual(await order(), [first, second]);
});

test("same-tick archive ranks the replacement first in search before and after switching", async t => {
  const { id, store, tick } = await setup(t);
  const { byLastAccess } = await import("../src/workspace-task.ts");
  const first = (await store.migrateProject(id)).activeThreadId;
  tick(210);
  await store.switchThread(id, first);
  const archived = await store.archiveThread(id, first);
  const replacement = archived.activeThreadId;
  const searchOrder = manifest => byLastAccess(manifest.threads.map(thread => ({
    id: thread.threadId, lastAccessedAt: thread.lastAccessedAt, archived: thread.status === "archived",
  }))).map(task => task.id);
  assert.deepEqual(archived.threads.map(thread => thread.lastAccessedAt), [210, 210]);
  assert.deepEqual(searchOrder(archived), [replacement, first]);
  assert.deepEqual(searchOrder(await store.switchThread(id, replacement)), [replacement, first]);
  assert.deepEqual((await store.listThreads(id)).map(thread => thread.threadId), [replacement, first]);
  tick(220);
  assert.deepEqual(searchOrder(await store.accessThread(id, first)), [first, replacement]);
});

test("archiving or deleting the final active thread creates a fresh conversation in the original project", async t => {
  const { id, root, store, paths } = await setup(t);
  const { loadChatHistory, emptyHistory } = await import("../src/context-manager.ts");
  const checkpoint = join(root, "checkpoints", "native-session", "keep");
  await mkdir(dirname(checkpoint), { recursive: true });
  await writeFile(checkpoint, "snapshot");
  const ref = join(root, "desktop-project-ref");
  await writeFile(ref, "projects/native-session");
  const first = (await store.migrateProject(id, task(id))).defaultThreadId;
  await save(paths(first).historyFile, [{ role: "user", content: "保留" }]);
  const archived = await store.archiveThread(id, first);
  const second = archived.activeThreadId;
  assert.notEqual(second, first);
  assert.equal(archived.threads[0].status, "archived");
  assert.equal(archived.threads[0].state.draft, "未发送");
  assert.equal(archived.threads[1].state.draft, "");
  await store.updateThreadState(id, second, { draft: "删除" });
  const removed = await store.deleteThread(id, second);
  const third = removed.activeThreadId;
  assert.ok(![first, second].includes(third));
  assert.equal(removed.threads.length, 2);
  assert.deepEqual(removed.threads[1].state, { draft: "", messages: [], queue: [], lastAckedEditSeq: 0 });
  assert.deepEqual(await loadChatHistory(paths(third)), emptyHistory());
  assert.equal((await json(paths(first).historyFile))[0].content, "保留");
  await absent(dirname(paths(second).historyFile));
  const one = await store.deleteThread(id, first);
  assert.equal(one.defaultThreadId, third);
  assert.equal(one.threads.length, 1);
  const replacement = await store.deleteThread(id, third);
  assert.notEqual(replacement.activeThreadId, third);
  assert.equal(replacement.activeThreadId, replacement.defaultThreadId);
  assert.equal(replacement.project.id, id);
  assert.equal(await readFile(ref, "utf8"), "projects/native-session");
  assert.equal(await readFile(checkpoint, "utf8"), "snapshot");
});

test("legacy workspace seeds only missing manifests, and group deletion touches only grouping metadata", async t => {
  const { id, root, store, file, open } = await setup(t);
  const queue = [{ key: "1", text: "队列", style: "producer", steering: true, confirmSend: false,
    selection: { track_id: "bass", revision: 4, verify: false } }];
  const group = { id: "g", title: "练习" };
  const old = { projects: [group], tasks: [{ ...task(id, group.id), queue, pinned: true }], active: id };
  const cache = storage({ "music-workspace": JSON.stringify(old) });
  const workspace = await store.rebuildWorkspace(cache);
  const m = workspace.projects[0];
  assert.equal(m.project.groupId, "g");
  assert.equal(m.project.id, id);
  assert.equal(m.project.pinned, true);
  assert.equal(m.threads[0].state.draft, "未发送");
  assert.deepEqual(m.threads[0].state.queue, [{ ...queue[0], steering: false, confirmSend: true,
    selection: { ...queue[0].selection, verify: true } }]);
  assert.equal(JSON.parse(cache.getItem("music-workspace")).version, 1);
  const key = m.activeThreadId;
  await store.updateThreadState(id, key, { draft: "磁盘新草稿" });
  await store.updateProject(id, { title: "磁盘标题" });
  const before = await readFile(file, "utf8");
  const files = await readdir(root);
  await store.deleteGroup("g");
  assert.equal(await readFile(file, "utf8"), before);
  assert.deepEqual(await readdir(root), files);
  for (const storageState of [undefined, storage({ "music-workspace": "{" }),
    storage({ "music-workspace": JSON.stringify(old) }),
    { getItem() { throw Error("disabled"); }, setItem() { throw Error("quota"); } }]) {
    const rebuilt = await open().rebuildWorkspace(storageState);
    assert.deepEqual(rebuilt.groups.map(g => g.id), ["default"]);
    assert.equal(rebuilt.projects[0].project.groupId, "default");
    assert.equal(rebuilt.projects[0].project.title, "磁盘标题");
    assert.equal(rebuilt.projects[0].activeThreadId, key);
    assert.equal(rebuilt.projects[0].threads[0].state.draft, "磁盘新草稿");
    assert.equal(await readFile(file, "utf8"), before);
  }
});

test("music-tasks restores cache-only drafts despite a corrupt workspace and failed cache write; deletion cannot be undone by stale cache", async t => {
  const { id, store, open, folders } = await setup(t);
  const other = randomUUID();
  let writes = 0;
  const cache = storage({ "music-workspace": "invalid", "music-tasks": JSON.stringify([task(other)]) });
  cache.setItem = () => { writes++; throw Error("quota"); };
  const workspace = await store.rebuildWorkspace(cache);
  assert.equal(writes, 1);
  assert.equal(workspace.projects.length, 2);
  assert.equal((await open().readManifest(other)).threads[0].state.draft, "未发送");
  await assert.rejects(store.deleteProject(other), /confirmation_required/);
  await assert.rejects(store.deleteProject(other, { confirmProjectId: id }), /confirmation_required/);
  await store.deleteProject(other, { confirmProjectId: other });
  await absent(await folders.directory(other));
  assert.deepEqual((await open().rebuildWorkspace(cache)).projects.map(m => m.project.id), [id]);
});

test("malformed cached grouping and untrusted history markers cannot block or control the first import", async t => {
  const { id, store, open } = await setup(t);
  const cache = storage({ "music-workspace": JSON.stringify({
    projects: [null, { id: "default", title: "   " }],
    tasks: [null, { ...task(id), projectId: {}, lastAckedEditSeq: 90,
      compaction: { summary: "stale" }, sealedRecovery: { turnId: "fake" } }],
  }) });
  await store.rebuildWorkspace(cache);
  const { projects, groups } = await open().rebuildWorkspace();
  assert.equal(groups[0].title, "我的音乐");
  assert.equal(projects[0].project.groupId, "default");
  const state = projects[0].threads[0].state;
  assert.equal(state.draft, "未发送");
  assert.equal(state.lastAckedEditSeq, 0);
  assert.equal(state.compaction, undefined);
  assert.equal(state.sealedRecovery, undefined);
});

test("native folder registration survives cross-group classification, storage loss and project-level removal", async t => {
  const { id, store, open, folders, profile, tick } = await setup(t);
  const external = join(profile, "外部作品");
  await mkdir(external);
  const folder = await folders.register(external);
  const other = randomUUID();
  await folders.attach(folder.id, other);
  const root = await folders.directory(other);
  await mkdir(root);
  await writeFile(join(root, "desktop-project-ref"), "original");
  const backup = join(external, "untouched");
  await writeFile(backup, "safe");
  const cache = storage({ "music-workspace": JSON.stringify({
    projects: [folder, { id: "dragged", title: "移动后的分组" }], tasks: [task(other, "dragged")],
  }) });
  await store.rebuildWorkspace(cache);
  const key = (await store.readManifest(other)).activeThreadId;
  tick(500);
  await store.switchThread(other, key);
  const restored = await open().rebuildWorkspace();
  assert.deepEqual(restored.projects.map(m => m.project.id), [other, id]);
  cache.setItem("music-workspace", JSON.stringify({ version: 1, activeProjectId: id }));
  assert.equal((await open().rebuildWorkspace(cache)).activeProjectId, other);
  assert.equal(restored.projects[0].project.groupId, "dragged");
  assert.equal(restored.projects[0].activeThreadId, key);
  assert.equal(await folders.folderOf(other), folder.id);
  assert.equal(await folders.directory(other), root);
  await store.deleteGroup("dragged");
  await store.deleteThread(other, key);
  assert.equal(await readFile(join(root, "desktop-project-ref"), "utf8"), "original");
  assert.equal(await folders.folderOf(other), folder.id);
  await store.deleteProject(other, { confirmProjectId: other });
  await absent(root);
  assert.equal(await folders.folderOf(other), undefined);
  assert.equal(await readFile(backup, "utf8"), "safe");
  assert.deepEqual((await open().rebuildWorkspace()).projects.map(m => m.project.id), [id]);
});

test("an offline registration isolates migration and retains its draft through a cache replacement", async t => {
  const { folders, profile, id, store, open } = await setup(t);
  const external = join(profile, "移动盘");
  await mkdir(external);
  const folder = await folders.register(external);
  const other = randomUUID();
  await folders.attach(folder.id, other);
  const root = await folders.directory(other);
  await mkdir(root);
  await rename(external, external + "-offline");
  const cache = storage({ "music-workspace": JSON.stringify({
    projects: [folder], tasks: [task(other, folder.id)], active: other,
  }) });
  const workspace = await store.rebuildWorkspace(cache);
  assert.equal(workspace.activeProjectId, id);
  assert.deepEqual(workspace.unavailable, [other]);
  await store.switchThread(id, workspace.projects[0].activeThreadId);
  await assert.rejects(store.deleteProject(other, { confirmProjectId: other }));
  assert.equal(await folders.folderOf(other), folder.id);
  await absent(join(profile, "tasks", other));
  await store.saveGroup({ id: "new", title: "新分组" });
  await rename(external + "-offline", external);
  const receipt = join(root, "desktop-chat-pending.json");
  await writeFile(receipt, "{");
  assert.deepEqual((await open().rebuildWorkspace()).unavailable, [other]);
  assert.equal(await readFile(receipt, "utf8"), "{");
  await rm(receipt);
  const restored = await open().rebuildWorkspace();
  assert.deepEqual(restored.unavailable, []);
  assert.equal(restored.projects.find(m => m.project.id === other).threads[0].state.draft, "未发送");
  assert.equal((await json(folders.groupsFile)).pending, undefined);
});

test("cold discovery recovers a registered external project without either cache key", async t => {
  const { store, folders, profile } = await setup(t);
  const dir = join(profile, "录音");
  await mkdir(dir);
  const group = await folders.register(dir);
  const id = randomUUID();
  await folders.attach(group.id, id);
  await mkdir(await folders.directory(id));
  const workspace = await store.rebuildWorkspace();
  assert.equal(workspace.projects.find(m => m.project.id === id).project.groupId, group.id);
  assert.deepEqual(workspace.groups.find(g => g.id === group.id), group);
});
