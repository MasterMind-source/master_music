import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { emptyHistory, messageText, projectSnapshot, readJson, writeJsonAtomic,
  type ChatHistory, type HistoryMessage } from "./context-manager.ts";
import type { RecoverySource, ThreadManifest } from "./desktop-types.ts";
import type { ChatSettlement } from "./sync-types.ts";
import { threadPaths } from "./thread-store.ts";

type Selection = HistoryMessage["selection"];
type Seal = NonNullable<ChatHistory["sealedRecovery"]>;
type DiskHead = {
  project_ref: string;
  native_session: string;
  engine_revision: number;
  session_generation: string;
};

export const requestDigest = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = (value: unknown) => requestDigest(JSON.stringify(value));

// verify and public revision are UI hints. The object and exact range identify the selection.
function selectionKey(s: Selection) {
  if (s === undefined) return null;
  if (!s?.track_id || (s.clip_id && s.region_id) || (s.bar_range !== undefined &&
      (!Number.isSafeInteger(s.bar_range?.start_bar) || !Number.isSafeInteger(s.bar_range?.end_bar) ||
        s.bar_range.start_bar < 0 || s.bar_range.start_bar >= s.bar_range.end_bar)))
    throw Error("invalid_recovery_selection");
  return [s.track_id, s.clip_id, s.region_id, s.bar_range?.start_bar, s.bar_range?.end_bar];
}
export function sameSelection(a: Selection, b: Selection) {
  return JSON.stringify(selectionKey(a)) === JSON.stringify(selectionKey(b));
}

export function matchesRequest(history: ChatHistory, threadId: string, source: RecoverySource) {
  if (source.threadId !== threadId || !source.turnId || !source.request) return false;
  const users = history.messages.filter(m => m.role === "user" && !m.correction && m.turnId === source.turnId);
  const missing = history.unfinishedRequest;
  if (!users.length && missing?.turnId === source.turnId)
    return missing.requestDigest === requestDigest(source.request) && sameSelection(missing.selection, source.selection);
  return users.length === 1 && requestDigest(messageText(users[0])) === requestDigest(source.request) &&
    sameSelection(users[0].selection, source.selection);
}

export function matchesRecovery(history: ChatHistory, threadId: string, source: RecoverySource) {
  const record = history.ptcRecovery;
  if (!record || history.sealedRecovery || !matchesRequest(history, threadId, source) ||
      !sameSelection(record.selection, source.selection)) return false;
  const hash = requestDigest(source.request);
  if (record.threadId !== undefined || record.turnId !== undefined || record.requestDigest !== undefined)
    return record.threadId === threadId && record.turnId === source.turnId && record.requestDigest === hash &&
      requestDigest(record.lastRequest ?? record.request) === hash;
  // A migrated record may predate thread IDs. Only a unique full user turn in
  // this thread can establish its identity. Never infer it from an excerpt.
  return requestDigest(record.lastRequest ?? record.request) === hash &&
    history.messages.filter(m => m.role === "user" && !m.correction &&
      requestDigest(messageText(m)) === hash && sameSelection(m.selection, source.selection)).length === 1;
}

// Receipts are capped at 32 and a batch adds an envelope fingerprint.
// Bind coverage before truncation. Older records need evidence for each key.
export function writesCovered(record: NonNullable<ChatHistory["ptcRecovery"]>) {
  return record.confirmedWritesDigest === undefined
    ? record.writes.length <= (record.receipts?.length ?? 0)
    : record.confirmedWritesDigest === digest(record.writes);
}

function requireKnownWrites(state: ChatSettlement, threadId: string, projectId: string) {
  if ((state.writeState !== undefined && state.writeState !== "none" && state.writeState !== "confirmed") ||
      (state.writeReceipts !== undefined && !Array.isArray(state.writeReceipts)))
    throw Error("recovery_write_unknown");
  for (const receipt of state.writeReceipts ?? []) {
    const binding = receipt?.binding;
    if (!binding || binding.task_id !== projectId || ("threadId" in binding && binding.threadId !== threadId) ||
        !binding.session_generation || !binding.operation_id ||
        !(receipt.status === "rejected" || receipt.status === "confirmed" && Number.isSafeInteger(receipt.revision) && receipt.revision! >= 0))
      throw Error("recovery_write_unknown");
  }
}

export function pendingExportKeys(history: ChatHistory) {
  const keys = new Set<string>();
  for (const list of [history.pendingExports, history.ptcRecovery?.pendingExports]) {
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.some(key => typeof key !== "string" || !key))
      throw Error("recovery_export_pending");
    for (const key of list) keys.add(key);
  }
  return [...keys];
}

export function requireSettledHistory(history: ChatHistory, threadId: string, projectId: string) {
  if (pendingExportKeys(history).length) throw Error("recovery_export_pending");
  if (history.sealedRecovery) return;
  if (history.interruptedWrite) throw Error("recovery_write_unknown");
  const record = history.ptcRecovery;
  if (record && (!Array.isArray(record.writes) || !record.writes.length ||
      record.writes.some(key => typeof key !== "string" || !key) ||
      !Array.isArray(record.receipts) || !record.receipts.length || !writesCovered(record) ||
      record.receipts.some(r => !r?.tool || !Number.isSafeInteger(r.revision) || r.revision < 0 ||
        ("status" in r && r.status !== "confirmed" && r.status !== "succeeded") ||
        ("writeState" in r && r.writeState !== "confirmed") || ("revision_confirmed" in r && r.revision_confirmed !== true) ||
        r.binding && (r.binding.task_id !== projectId || r.binding.threadId && r.binding.threadId !== threadId))))
    throw Error("recovery_write_unknown");
  for (const outcome of [history.lastTurnOutcome, ...Object.values(history.turnOutcomes ?? {})]) {
    if (!outcome) continue;
    requireKnownWrites(outcome, threadId, projectId);
    if (outcome.failure) requireKnownWrites(outcome.failure, threadId, projectId);
  }
}

export function verifySource(history: ChatHistory, threadId: string, source: RecoverySource, projectId: string) {
  if (history.sealedRecovery) throw Error("recovery_sealed");
  requireSettledHistory(history, threadId, projectId);
  // A no-write turn advances the transcript, but cannot claim an older write.
  const origin = history.ptcRecovery?.turnId ?? history.lastCommittedTurnId;
  const outcome = origin === history.lastCommittedTurnId ? history.lastTurnOutcome :
    origin && history.lastTurnOutcome?.writeState === "none" ? history.turnOutcomes?.[origin] : undefined;
  if (!outcome || !["failed", "aborted"].includes(outcome.status) ||
      origin !== source.turnId || !matchesRequest(history, threadId, source) ||
      (history.ptcRecovery && !matchesRecovery(history, threadId, source)))
    throw Error("recovery_source_mismatch");
  if (outcome.writeState === "none" && !history.ptcRecovery && !outcome.writeReceipts?.some(r => r.status === "confirmed")) return;
  if (outcome.writeState !== "confirmed" || !Number.isSafeInteger(outcome.confirmedRevision) ||
      !(history.ptcRecovery?.receipts?.at(-1)?.revision === outcome.confirmedRevision ||
        outcome.writeReceipts?.some(r => r.status === "confirmed" && r.revision === outcome.confirmedRevision)))
    throw Error("recovery_write_unknown");
}

export async function verifyDisk(root: string, head: DiskHead, source: RecoverySource, history: ChatHistory) {
  const ref = await readFile(join(root, "desktop-project-ref"), "utf8");
  if (!head.project_ref || head.project_ref !== ref || !head.native_session || !head.session_generation ||
      !Number.isSafeInteger(head.engine_revision) || head.engine_revision < 0) throw Error("recovery_disk_mismatch");
  const bytes = await readFile(join(root, ref, "project.mproj.json"));
  const disk = JSON.parse(bytes.toString("utf8"));
  if (disk.session_id !== head.native_session || disk.revision !== head.engine_revision || !Array.isArray(disk.tracks))
    throw Error("recovery_disk_mismatch");
  const disk_digest = createHash("sha256").update(bytes).digest("hex");
  const verificationDigest = digest([head.project_ref, head.native_session, head.engine_revision, disk_digest,
    head.session_generation, source.threadId, source.turnId, requestDigest(source.request),
    selectionKey(source.selection), digest(history)]);
  return { verificationDigest, engineRevision: head.engine_revision };
}

function unfinishedIntent(request: string) {
  const intent = request.split("\n此前回复节选：")[0]
    .replace(/```[\s\S]*?(?:```|$)/gu, "")
    .replace(/<[^>]*>[\s\S]*/gu, "")
    .split(/\r?\n/u)
    .filter(line => !/(?:密钥|密码|令牌|推理过程|工具回执|tool[_ -]?(?:call|result)|reasoning|thinking|api[_ -]?key|token|bearer|password|secret|sk-[\w-]+|:\/\/|[\\/]|@|[{}]|[\w+=-]{48})/iu.test(line))
    .join(" ").replace(/[\x00-\x1f\x7f]/gu, " ").trim().slice(0, 2000);
  return "请先核对当前工程中已完成的改动，只继续未完成的部分。" + (intent || "请向我确认剩余目标。");
}

export const continuationJournal = (root: string) => join(root, "threads", ".pending-continuation.json");
type Pending = { threadId: string; successorThreadId: string; seed: ChatHistory };

// Called under the project lease and serialized with manifest visits. The
// unlisted target has no rights until the source history rename commits.
export async function stageContinuation(root: string, source: RecoverySource, verificationDigest: string,
  snapshot: Parameters<typeof projectSnapshot>[0]): Promise<Seal> {
  const successorThreadId = "thread-" + randomUUID().replaceAll("-", "");
  const sealedAt = Date.now();
  const seed: ChatHistory = {
    ...emptyHistory(),
    continuation: { intent: unfinishedIntent(source.request), snapshot: projectSnapshot(snapshot) },
  };
  await writeJsonAtomic(continuationJournal(root), { threadId: source.threadId, successorThreadId, seed });
  return { successorThreadId, sealedAt, turnId: source.turnId, verificationDigest,
    requestDigest: requestDigest(source.request), successorDigest: digest(seed) };
}

// Replay only the publication, never the user's turn. A crash before the
// source rename leaves only a disposable journal, never a visible target.
export async function finishContinuation(root: string, manifest: ThreadManifest) {
  const pending = await readJson(continuationJournal(root)) as Pending | undefined;
  if (pending === undefined) return manifest;
  const source = manifest.threads.find(t => t.threadId === pending.threadId);
  if (!source || pending.threadId === pending.successorThreadId) throw Error("invalid_continuation");
  const file = threadPaths(root, pending.threadId).historyFile;
  const target = threadPaths(root, pending.successorThreadId);
  const marker = (await readJson(file) as ChatHistory)?.sealedRecovery;
  const existing = manifest.threads.find(t => t.threadId === pending.successorThreadId);
  if (!marker) {
    if (existing) throw Error("invalid_continuation");
    await rm(continuationJournal(root));
    return manifest;
  }
  if (marker.successorThreadId !== pending.successorThreadId) throw Error("invalid_continuation");
  if (!existing) {
    const { seed } = pending;
    if (!seed?.continuation || digest(seed) !== marker.successorDigest) throw Error("invalid_continuation");
    const dir = dirname(target.historyFile);
    await mkdir(dir, { mode: 0o700 }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!(await lstat(dir)).isDirectory() || await readJson(target.receiptFile) !== undefined)
      throw Error("invalid_continuation");
    const staged = await readJson(target.historyFile);
    if (staged === undefined) await writeJsonAtomic(target.historyFile, seed);
    else if (digest(staged) !== marker.successorDigest) throw Error("invalid_continuation");
    const { sealedAt, successorThreadId } = marker;
    source.state.sealedRecovery = marker;
    manifest.threads.push({
      threadId: successorThreadId, title: "继续创作", status: "active",
      createdAt: sealedAt, updatedAt: sealedAt, lastAccessedAt: sealedAt,
      state: { draft: seed.continuation.intent, queue: [], lastAckedEditSeq: 0, messages: [] },
    });
    manifest.activeThreadId = successorThreadId;
    await writeJsonAtomic(join(root, "threads", "manifest.json"), manifest);
  }
  await rm(continuationJournal(root));
  return manifest;
}
