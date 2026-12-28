import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeJsonAtomic } from "./atomic-json.ts";
import { isProjectId, type projectFolders } from "./project-folders.ts";
import type { Group, Project, Thread, ThreadManifest, ThreadWorkspace } from "./desktop-types";
import type { ThreadChatPaths } from "./sync-types";
import {
  byLastAccess, cacheWorkspace, defaultGroup, readWorkspaceCache, recoveredQueue, splitLegacyTask,
  type SavedTask, type ThreadDraftState, type ThreadState, type WorkspaceCache,
} from "./workspace-task.ts";

const journal = ".pending-project-group.json";
const historyName = "desktop-chat.json";
const receiptName = "desktop-chat-pending.json";
const threadKey = /^thread-[0-9a-f]{32}$/;
const newId = () => "thread-" + randomUUID().replaceAll("-", "");
const validTime = (value: number) => Number.isSafeInteger(value) && value >= 0;
const nonempty = (value: unknown): value is string => typeof value === "string" && !!value.trim();
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function chatPaths(dir: string): ThreadChatPaths {
  return { historyFile: join(dir, historyName), receiptFile: join(dir, receiptName) };
}

export function threadPaths(root: string, threadId: string): ThreadChatPaths {
  if (!threadKey.test(threadId)) throw Error("invalid_thread_id");
  return chatPaths(join(root, "threads", threadId));
}

// Only ENOENT at lstat means absent. A dangling link, non-file, read failure or
// JSON error must never be mistaken for a missing receipt or manifest.
async function stat(file: string) {
  return lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

async function json(file: string) {
  const info = await stat(file);
  if (!info) return undefined;
  if (!info.isFile()) throw Error("invalid_file: " + basename(file));
  try { return JSON.parse(await readFile(file, "utf8")); }
  catch (cause) { throw Error("unreadable_json: " + basename(file), { cause }); }
}

type AcquireLease = (file: string) => Promise<{ close(): Promise<void> }>;

async function leaseFile(lock: string, name: string) {
  // Reuse empty legacy directories under Main's single-instance / project
  // ownership. Never unlink a lease inode: the kernel releases it on EOF.
  await mkdir(lock, { recursive: true, mode: 0o700 });
  const file = join(lock, name + ".events.json.lock");
  if (!(await lstat(lock)).isDirectory() || (await stat(file))?.isFile() === false)
    throw Error("invalid_thread_lock");
  return file;
}

// Project ownership spans thread writes and recursive deletion. Keep both
// independent kernel locks outside the tree being deleted, including on Windows.
export function projectLeaseFile(root: string) {
  return leaseFile(root + ".threads.lock", "desktop");
}

async function locked<T>(acquire: AcquireLease, lock: string, run: () => Promise<T>) {
  const file = await leaseFile(lock, "writer");
  let lease;
  for (let attempt = 0; ; attempt++) {
    try {
      lease = await acquire(file);
      break;
    } catch (cause) {
      if (!(cause instanceof Error) || cause.message !== "task owner lease unavailable") throw cause;
      if (attempt === 4) throw Error("thread_store_busy", { cause });
      await delay(10 * (attempt + 1));
    }
  }
  try { return await run(); }
  finally { await lease.close(); }
}

// Match projectTransactions' canonical digest. It alone settles/removes this
// project-wide journal. Copying it into a chat would give it a second owner.
function checkJournal(record: unknown, projectId: string) {
  if (!object(record) || !object(record.pending)) throw Error("group_journal_invalid");
  const p = record.pending;
  const canonical = JSON.stringify(p, (_, value) => object(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  if (record.digest !== createHash("sha256").update(canonical).digest("hex") ||
      p.task_id !== projectId || !nonempty(p.operation_id) || !nonempty(p.group_id) ||
      !nonempty(p.session_generation) || !nonempty(p.previous_digest) ||
      !["commit", "undo", "redo"].includes(String(p.action)) ||
      !Number.isSafeInteger(p.engine_revision) || !object(p.before) || !object(p.after))
    throw Error("group_journal_invalid");
}

function checkReceipt(receipt: unknown, projectId: string) {
  if (!object(receipt) || !nonempty(receipt.turnId) || typeof receipt.text !== "string")
    throw Error("invalid_pending_chat_history");
  const { next, binding, ptcRecovery, settlement } = receipt;
  if ((next !== undefined && (!object(next) || next.schemaVersion !== 2 || !Array.isArray(next.messages) ||
        next.lastCommittedTurnId !== receipt.turnId || !object(next.lastTurnOutcome) ||
        !["completed", "failed", "aborted"].includes(String(next.lastTurnOutcome.status)) ||
        typeof next.lastTurnOutcome.text !== "string")) ||
      (binding !== undefined && (!object(binding) || binding.task_id !== projectId ||
        !nonempty(binding.operation_id) || !nonempty(binding.session_generation))) ||
      (ptcRecovery !== undefined && (!object(ptcRecovery) || typeof ptcRecovery.request !== "string" ||
        !Array.isArray(ptcRecovery.writes))) ||
      (settlement !== undefined && (!object(settlement) || (settlement.writeState !== undefined &&
        !["none", "confirmed", "uncertain"].includes(String(settlement.writeState))))))
    throw Error("invalid_pending_chat_history");
}

function validate(manifest: ThreadManifest, projectId: string) {
  const ids = new Set<string>();
  if (manifest?.version !== 1 || manifest.project?.id !== projectId ||
      !nonempty(manifest.project.groupId) || !nonempty(manifest.project.title) ||
      !Array.isArray(manifest.threads)) throw Error("invalid_thread_manifest");
  for (const thread of manifest.threads) {
    if (!thread || !threadKey.test(thread.threadId) || ids.has(thread.threadId) ||
        !nonempty(thread.title) || !["active", "archived"].includes(thread.status) ||
        ![thread.createdAt, thread.updatedAt, thread.lastAccessedAt, thread.state?.lastAckedEditSeq].every(validTime) ||
        typeof thread.state.draft !== "string" || !Array.isArray(thread.state.messages) ||
        !Array.isArray(thread.state.queue) || thread.state.queue.some(item => typeof item?.text !== "string"))
      throw Error("invalid_thread_manifest");
    ids.add(thread.threadId);
  }
  if (!ids.has(manifest.defaultThreadId) ||
      !manifest.threads.some(t => t.threadId === manifest.activeThreadId && t.status === "active"))
    throw Error("invalid_thread_manifest");
  return manifest;
}

async function read(root: string): Promise<ThreadManifest | undefined> {
  const project = await stat(root);
  if (project && !project.isDirectory()) throw Error("invalid_project_directory");
  const base = join(root, "threads");
  const dir = await stat(base);
  if (!dir) return undefined;
  if (!dir.isDirectory()) throw Error("invalid_thread_directory");
  const manifest = validate(await json(join(base, "manifest.json")), basename(root));
  for (const thread of manifest.threads) {
    if (!(await stat(join(base, thread.threadId)))?.isDirectory()) throw Error("invalid_thread_directory");
  }
  return manifest;
}

function fresh(title: string, now: number, threadId = newId()): Thread {
  return {
    threadId, title: title.trim(), status: "active", createdAt: now, updatedAt: now, lastAccessedAt: 0,
    state: { draft: "", messages: [], queue: [], lastAckedEditSeq: 0 },
  };
}

async function publishLegacy(root: string, task: SavedTask | undefined, groupId: string, now: number) {
  const id = basename(root);
  const group = await json(join(root, journal));
  if (group !== undefined) checkJournal(group, id);
  const legacy = chatPaths(root);
  const pending = await json(legacy.receiptFile);
  if (pending !== undefined) checkReceipt(pending, id);

  const imported = task && splitLegacyTask(task);
  const project = imported?.project ?? { id, title: "新创作", groupId };
  const thread = fresh(project.title, now, "thread-" + createHash("sha256").update(id).digest("hex").slice(0, 32));
  if (imported) thread.state = imported.state;
  const manifest: ThreadManifest = {
    version: 1, project, defaultThreadId: thread.threadId, activeThreadId: thread.threadId, threads: [thread],
  };
  const staging = await mkdtemp(join(root, ".threads-"));
  try {
    const dir = join(staging, thread.threadId);
    await mkdir(dir, { mode: 0o700 });
    const paths = chatPaths(dir);
    if (pending !== undefined) await copyFile(legacy.receiptFile, paths.receiptFile);
    const source = await stat(legacy.historyFile);
    if (source) {
      if (!source.isFile()) throw Error("invalid_desktop_chat_history");
      // Keep the byte copy intact. loadChatHistory can normalize it in place
      // on first access, but must never run against the original project file.
      await copyFile(legacy.historyFile, paths.historyFile);
      const history = await json(paths.historyFile);
      const messages = Array.isArray(history) ? history : history?.schemaVersion === 2 && history.messages;
      if (!Array.isArray(messages)) throw Error("invalid_desktop_chat_history");
      thread.state.lastAckedEditSeq = history.lastAckedEditSeq ?? 0;
      if (history.compaction) {
        const { count, lastCompactedAt, summary } = history.compaction;
        thread.state.compaction = { count, lastCompactedAt, summary };
      }
      if (!thread.state.messages.length) {
        for (const message of messages) {
          if (message?.role !== "user" || message.correction) continue;
          const text = Array.isArray(message.content)
            ? message.content.filter((part: { type: string }) => part?.type === "text").map((part: { text: string }) => part.text).join("")
            : message.content;
          if (typeof text !== "string") continue;
          const index = thread.state.messages.push(text) - 1;
          if (message.turnId) {
            (thread.state.turnIds ??= {})[index] = message.turnId;
            const outcome = history.turnOutcomes?.[message.turnId];
            if (typeof outcome?.text === "string") (thread.state.replies ??= {})[index] = outcome.text;
          }
        }
      }
    }
    await writeJsonAtomic(join(staging, "manifest.json"), validate(manifest, id));
    await rename(staging, join(root, "threads"));
    return manifest;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function find(manifest: ThreadManifest, threadId: string) {
  const thread = manifest.threads.find(t => t.threadId === threadId);
  if (!thread) throw Error("thread_not_found");
  return thread;
}

async function requireSettled(root: string, threadId: string) {
  if (await stat(join(root, journal)) || await stat(threadPaths(root, threadId).receiptFile))
    throw Error("pending_project_work");
}

type ProjectFolders = ReturnType<typeof projectFolders>;
type Exclusive = (projectId: string) => boolean | Promise<boolean>;

// The caller holds project ownership for the duration of each write. The
// short-lived writer lease also excludes other store instances on disk.
export function createThreadStore(folders: ProjectFolders, exclusive: Exclusive, acquire: AcquireLease, now = Date.now) {
  async function write<T>(id: string, operation: (root: string) => Promise<T>, create = false) {
    if (!isProjectId(id) || !await exclusive(id)) throw Error("project_exclusive_required");
    const root = await folders.directory(id);
    if (create) await mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await stat(root))?.isDirectory()) throw Error("invalid_project_directory");
    return locked(acquire, root + ".threads.lock", () => operation(root));
  }

  async function readManifest(id: string) {
    const root = await folders.directory(id);
    const manifest = await read(root);
    if (!manifest) throw Error("thread_manifest_missing");
    return manifest;
  }

  async function migrateProject(id: string, task?: SavedTask, groupId = defaultGroup.id) {
    return write(id, async root => {
      const manifest = await read(root);
      if (manifest) return manifest;
      if (task && task.id !== id) throw Error("project_id_mismatch");
      return publishLegacy(root, task, groupId, now());
    }, true);
  }

  async function change(id: string, edit: (manifest: ThreadManifest, time: number, root: string) => void | Promise<void>) {
    return write(id, async root => {
      const manifest = await read(root);
      if (!manifest) throw Error("thread_manifest_missing");
      const before = new Set(manifest.threads.map(t => t.threadId));
      await edit(manifest, now(), root);
      validate(manifest, id);
      const base = join(root, "threads");
      const added = manifest.threads.find(t => !before.has(t.threadId));
      if (added) await mkdir(join(base, added.threadId), { mode: 0o700 });
      try {
        await writeJsonAtomic(join(base, "manifest.json"), manifest);
      } catch (error) {
        if (added) await rmdir(join(base, added.threadId));
        throw error;
      }
      // An interrupted commit can leave an unreferenced directory, never a
      // manifest pointing at a removed history. Thread ids are never reused.
      for (const old of before) {
        if (!manifest.threads.some(t => t.threadId === old))
          await rm(join(base, old), { recursive: true, force: true });
      }
      return manifest;
    });
  }

  function retire(id: string, threadId: string, remove: boolean) {
    return change(id, async (m, time, root) => {
      const target = find(m, threadId);
      await requireSettled(root, threadId);
      if (remove) m.threads = m.threads.filter(t => t !== target);
      else {
        target.status = "archived";
        target.updatedAt = time;
      }
      if (m.activeThreadId === threadId) {
        const next = byLastAccess(m.threads).find(t => t.status === "active") ?? fresh("新对话", time);
        if (!m.threads.includes(next)) m.threads.push(next);
        next.lastAccessedAt = time;
        m.activeThreadId = next.threadId;
      }
      if (remove && m.defaultThreadId === threadId) m.defaultThreadId = m.activeThreadId;
    });
  }

  async function deleteProject(id: string, confirmation: { confirmProjectId: string }) {
    if (confirmation?.confirmProjectId !== id) throw Error("project_confirmation_required");
    await write(id, async root => {
      const manifest = await read(root);
      if (!manifest) throw Error("thread_manifest_missing");
      for (const thread of manifest.threads) await requireSettled(root, thread.threadId);
      await rm(root, { recursive: true });
      await folders.forget(id);
    });
  }

  async function groups(): Promise<{ groups: Group[]; pending?: SavedTask[] } | undefined> {
    const catalog = await json(folders.groupsFile);
    if (catalog === undefined) return;
    if (catalog?.version !== 1 || !Array.isArray(catalog.groups) ||
        (catalog.pending !== undefined && (!Array.isArray(catalog.pending) ||
          !catalog.pending.every((task: SavedTask) => isProjectId(task?.id)))) ||
        !catalog.groups.every((g: Group) => nonempty(g?.id) && nonempty(g.title)) ||
        !catalog.groups.some((g: Group) => g.id === defaultGroup.id))
      throw Error("invalid_workspace_groups");
    return catalog;
  }

  async function saveGroups(next: Group[], pending?: SavedTask[]) {
    await writeJsonAtomic(folders.groupsFile, { version: 1, groups: next, ...(pending?.length && { pending }) });
    return next;
  }

  async function deleteGroup(groupId: string) {
    if (groupId === defaultGroup.id) throw Error("default_group_required");
    return locked(acquire, folders.groupsFile + ".lock", async () => {
      const current = await groups();
      if (!current) throw Error("workspace_not_initialized");
      return saveGroups(current.groups.filter(g => g.id !== groupId), current.pending);
    });
  }

  async function saveGroup(group: Group) {
    return locked(acquire, folders.groupsFile + ".lock", async () => {
      const { groups: current, pending } = await groups() ?? { groups: [defaultGroup] };
      return saveGroups(current.some(g => g.id === group.id)
        ? current.map(g => g.id === group.id ? group : g) : [...current, group], pending);
    });
  }

  async function rebuildWorkspace(cache?: WorkspaceCache, migrate = migrateProject): Promise<ThreadWorkspace> {
    const cached = readWorkspaceCache(cache);
    await mkdir(dirname(folders.groupsFile), { recursive: true, mode: 0o700 });
    return locked(acquire, folders.groupsFile + ".lock", async () => {
      const catalog = await groups();
      const index = new Map((catalog?.groups ?? [defaultGroup, ...cached.groups]).map(g => [g.id, g]));
      const discovered = new Map((await folders.discover()).map(p => [p.id, p]));
      const ids = new Set(discovered.keys());
      // The durable catalog closes the legacy import window, even if writing
      // the new cache fails. A stale task cannot resurrect a deleted project.
      const legacy = new Map<string, SavedTask>();
      for (const task of catalog ? catalog.pending ?? [] : cached.tasks) {
        if (!isProjectId(task.id)) continue;
        legacy.set(task.id, task);
        ids.add(task.id);
      }
      const projects: ThreadManifest[] = [];
      const unavailable: string[] = [];
      let localError: unknown;
      for (const id of [...ids].sort()) {
        const location = discovered.get(id);
        if (location?.unavailable || (catalog && !location)) {
          unavailable.push(id);
          continue;
        }
        let m: ThreadManifest;
        try {
          const stored = location && await read(location.root);
          m = stored ?? await migrate(id, legacy.get(id), location?.folderId);
        } catch (error) {
          if (!location?.folderId) localError ??= error;
          unavailable.push(id);
          continue;
        }
        legacy.delete(id);
        if (!index.has(m.project.groupId)) {
          if (!catalog) index.set(m.project.groupId, { id: m.project.groupId, title: location?.title || "未命名分组" });
          else m.project.groupId = defaultGroup.id;
        }
        for (const thread of m.threads) thread.state.queue = recoveredQueue(thread.state.queue);
        m.threads = byLastAccess(m.threads);
        projects.push(m);
      }
      if (!projects.length && localError) throw localError;
      projects.sort((a, b) => b.threads[0].lastAccessedAt - a.threads[0].lastAccessedAt);
      // Publish unresolved legacy drafts atomically with the catalog before the
      // renderer replaces its cache. Retry only these IDs, never stale cache data.
      const all = catalog?.groups ?? [...index.values()];
      if (!catalog || legacy.size !== (catalog.pending?.length ?? 0))
        await saveGroups(all, [...legacy.values()]);
      const recent = projects.find(m => !m.project.archived);
      const active = recent?.threads[0].lastAccessedAt ? recent
        : projects.find(m => m.project.id === cached.active && !m.project.archived) ?? recent;
      const workspace = { groups: all, projects, activeProjectId: active?.project.id, unavailable };
      cacheWorkspace(workspace, cache);
      return workspace;
    });
  }

  return {
    migrateProject, readManifest, rebuildWorkspace, saveGroup, deleteGroup, deleteProject,
    async listThreads(id: string) { return byLastAccess((await readManifest(id)).threads); },
    createThread(id: string, title = "新对话") {
      return change(id, (m, time) => {
        const thread = fresh(title, time);
        thread.lastAccessedAt = time;
        m.threads.push(thread);
        m.activeThreadId = thread.threadId;
      });
    },
    async switchThread(id: string, threadId: string, activate = true) {
      if (!activate) {
        const manifest = await readManifest(id);
        if (find(manifest, threadId).status !== "active") throw Error("thread_archived");
        return manifest;
      }
      return change(id, (m, time) => {
        const thread = find(m, threadId);
        if (thread.status !== "active") throw Error("thread_archived");
        m.activeThreadId = threadId;
        thread.lastAccessedAt = time;
      });
    },
    accessThread(id: string, threadId: string) {
      return change(id, (m, time) => {
        const thread = find(m, threadId);
        thread.lastAccessedAt = time;
      });
    },
    renameThread(id: string, threadId: string, title: string) {
      return change(id, (m, time) => {
        const thread = find(m, threadId);
        thread.title = title.trim();
        thread.updatedAt = time;
      });
    },
    updateThreadState(id: string, threadId: string, patch: Partial<ThreadState>) {
      return change(id, (m, time) => {
        const thread = find(m, threadId);
        thread.state = { ...thread.state, ...patch };
        thread.updatedAt = time;
      });
    },
    saveThreadDraft(id: string, threadId: string, draft: ThreadDraftState) {
      return change(id, (m, time) => {
        const thread = find(m, threadId);
        const { lastAckedEditSeq, compaction, sealedRecovery } = thread.state;
        thread.state = { ...draft, lastAckedEditSeq, compaction, sealedRecovery };
        thread.updatedAt = time;
      });
    },
    updateProject(id: string, patch: Partial<Omit<Project, "id">>) {
      return change(id, m => { m.project = { ...m.project, ...patch, id }; });
    },
    archiveThread(id: string, threadId: string) { return retire(id, threadId, false); },
    restoreThread(id: string, threadId: string) {
      return change(id, (m, time) => {
        const thread = find(m, threadId);
        thread.status = "active";
        thread.updatedAt = time;
      });
    },
    deleteThread(id: string, threadId: string) { return retire(id, threadId, true); },
  };
}
