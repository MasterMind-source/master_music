import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  McpCapabilityPort, type StdioMcpClient, MusicInvariantsMemory, type MusicInvariantsSnapshot,
  createCandidateSession, groupMemory, groupLocks, capabilityResultBody, hostArguments,
} from "../../music_agent_core/index.ts";
import { mixerSnapshot } from "./mix-evidence.ts";
import type { HistoryGroups, LockConflict, Summary } from "./desktop-types.ts";
import { runProgram } from "./ptc.ts";
import { readJson, writeJsonAtomic } from "./context-manager.ts";

type Body = Record<string, any>;
type Measurement = Pick<import("./desktop-types").MasterReading, "integrated_lufs" | "true_peak_dbtp" | "lra_lu">;
type AppliedMix = {
  intent: string;
  summary: { title: string; count: number; items: string[] }[];
  before: Measurement;
  after: Measurement;
};
type Action = "commit" | "undo" | "redo";
type Pending = {
  task_id: string;
  session_generation: string;
  operation_id: string;
  group_id: string;
  action: Action;
  previous_digest: string;
  mix_only?: boolean;
  listenRun?: string;
  mixEvent?: AppliedMix;
  engine_revision: number;
  before: MusicInvariantsSnapshot;
  after: MusicInvariantsSnapshot;
};
type Candidate = ReturnType<typeof createCandidateSession> & {
  txn_id: string;
  candidate_revision: number;
  generation: string;
  revision: number;
  engine: number;
  calls: Map<string, { signature: string; result: Body }>;
  sequence: number;
  sessionId: string;
  correctionPending?: Error;
  mixOnly: boolean;
  phase: "ACTIVE" | "COMMITTING" | "COMMITTED" | "ABORTED" | "UNCERTAIN";
};
type Host = {
  taskId: string;
  resources: string;
  memoryFile: string;
  memory: MusicInvariantsMemory;
  generation(): string;
  client(): StdioMcpClient;
  dropped(id: string): void;
  changed(mixRevision?: number): void;
  freeze(): Promise<void>;
  preserveVersion(): Promise<void>;
  archiveVersion(kind: "listen" | "mix", revision: number, turnId?: string): Promise<void>;
  enqueue<T>(run: () => Promise<T>): Promise<T>;
};

async function sync(file: string) {
  const handle = await open(file, process.platform === "win32" ? "r+" : "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
function hash(data: unknown) {
  const canonical = JSON.stringify(data, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}
export function projectError(code: string, details?: unknown) {
  return (code === "locked_scope" || code === "locked_scope_violation") && details
    ? Object.assign(Error(code), { code, details: details as LockConflict })
    : Error(code);
}

const preflightErrors = new Set([
  "locked_scope",
  "true_peak_rejected",
  "invalid_locks",
  "stale_expected_revision",
  "stale_candidate_revision",
  "invalid_txn_id",
  "history_budget_exceeded",
  "json_budget_exceeded",
  "sound_catalog_drift",
  "edit_conflict",
  "history_group_mismatch",
  "history_empty",
  "session_generation_mismatch",
  "missing_dependency",
  "invalid_revision",
]);

function matches(p: Pending, identity: Body | undefined) {
  return (
    identity?.group_id === p.group_id &&
    identity?.action === p.action &&
    identity?.task_id === p.task_id &&
    identity.session_generation === p.session_generation &&
    identity.operation_id === p.operation_id &&
    identity.revision === p.engine_revision + (identity.no_op ? 0 : 1) &&
    /^[a-f0-9]{64}$/.test(identity.digest)
  );
}

/** Main-process only. Calls, locks, manual edits and recovery all use the task writer. */
export function projectTransactions(host: Host) {
  const { memory, memoryFile, taskId, enqueue } = host;
  const directory = dirname(memoryFile);
  const journal = join(directory, ".pending-project-group.json");
  const context = new AsyncLocalStorage<Body>();
  const mixTurn = new AsyncLocalStorage<AbortSignal>();
  const mixReceipt = join(directory, ".mix-commit.json");
  const groups = new Map<string, Pick<Pending, "before" | "after">>();
  let current: Candidate | undefined,
    closed = false;
  let last: Body | undefined;
  let mixFrozen = false;
  function writable() {
    if (closed) throw Error("task_closed");
    if (mixFrozen || memory.snapshot().recovery_required) throw Error("recovery_required");
  }
  function dropDisconnected() {
    const child = host.client().process;
    if (!child?.stdin.writable || child.exitCode !== null || child.signalCode !== null) drop();
  }
  function active(id: string) {
    writable();
    dropDisconnected();
    if (!current || current.phase !== "ACTIVE" || current.txn_id !== id || current.generation !== host.generation())
      throw Error("invalid_txn_id");
    return current;
  }
  function drop() {
    if (current?.phase === "ACTIVE") {
      const id = current.txn_id;
      current.phase = "ABORTED";
      current.session.dispose();
      current = undefined;
      host.dropped(id);
    }
  }
  async function send(
    meta: Body,
    operation_id: string,
    name = "music_inspect",
    args: Body = { view: "summary", include_notes: false },
  ) {
    // A checked commit includes the full export deadline plus the receipt.
    const deadline = meta.verify_true_peak_before_commit || meta.transaction === "txn_preview_render" ? 130_000 : undefined;
    const signal = meta.transaction === "txn_abort" || meta.transaction === "txn_commit" ? undefined : mixTurn.getStore();
    return context.run(meta, () => host.client().invokeMcpTool(name, { ...args, operation_id }, signal, deadline));
  }
  async function inspect() {
    const state = await send({}, randomUUID());
    if (
      state.error_code ||
      !state.session_id ||
      !Number.isSafeInteger(state.engine_revision) ||
      !Number.isSafeInteger(state.project_revision)
    )
      throw Error(state.error_code ?? "project_revision_unverified");
    return state;
  }
  async function discard() {
    if (current?.phase !== "ACTIVE") return;
    const { txn_id, candidate_revision } = current;
    drop();
    await send({ transaction: "txn_abort", txn_id, candidate_revision }, randomUUID()).catch(() => undefined);
  }
  async function publish(p: Pending, state: Body, applied: boolean) {
    if (p.mix_only) {
      // Only the engine receipt is durable. Nothing from the turn (including
      // readbacks, roles, audit flags or model prose) belongs in project memory.
      if (applied && !state.commit_identity.no_op) {
        await writeJsonAtomic(mixReceipt, state.commit_identity);
        await sync(mixReceipt);
        if (p.mixEvent) {
          const file = join(directory, ".applied-mix-" + p.operation_id + ".json");
          await writeJsonAtomic(file, { ...p.mixEvent, operation_id: p.operation_id, revision: state.revision });
          await sync(file);
        }
        if (process.platform !== "win32") await sync(directory);
        // Keep the intent until the confirmed revision is archived. Reconciliation
        // can finish this step after a lost reply without replaying the commit.
        await host.archiveVersion("mix", state.revision);
      }
      await rm(journal);
      host.changed(applied ? state.revision : undefined);
      return;
    }
    const target = applied && !state.commit_identity?.no_op ? p.after : p.before;
    const next =
      applied && !state.commit_identity?.no_op
        ? groupMemory(memory, target, p.group_id, state.session_id, state.revision, p.operation_id)
        : MusicInvariantsMemory.fromSnapshot({ ...target, locked_scopes: memory.snapshot().locked_scopes });
    next.reconcileDiskSession(state.session_id, state.revision);
    await next.saveToFile(memoryFile);
    await sync(memoryFile);
    if (process.platform !== "win32") await sync(directory);
    memory.adoptGroup(next);
    if (applied && !state.commit_identity.no_op && p.listenRun !== undefined)
      await host.archiveVersion("listen", state.revision, p.listenRun);
    await rm(journal);
    host.changed();
  }

  // The durable intent can repair memory only. Never replay a project write.
  async function reconcile(state: Body) {
    drop();
    groups.clear();
    last = undefined;
    const record = (await readJson(journal)) as { pending: Pending; digest: string } | undefined;
    if (record !== undefined) {
      const p = record?.pending;
      if (!p || record.digest !== hash(p) || p.task_id !== taskId) throw Error("group_journal_invalid");
      const applied = matches(p, state.commit_identity);
      if (!applied && state.project_digest !== p.previous_digest) throw Error("group_disk_mismatch");
      await publish(p, state, applied);
    }
    const identity = state.commit_identity;
    // Undo and redo share the same group. Only the operation identifies which
    // side of it is durable when there is no intent left to repair memory.
    if (identity?.task_id === taskId && !identity.no_op) {
      const saved = memory.snapshot();
      if (saved.project_group_id !== identity.group_id || saved.project_operation_id !== identity.operation_id) {
        const receipt = await readJson(mixReceipt);
        if (!receipt || identity.action !== "commit" || hash(receipt) !== hash(identity))
          throw Error("group_memory_mismatch");
      }
    }
    mixFrozen = false;
    if (identity?.task_id === taskId && identity.action === "commit")
      last = {
        saved: true,
        state: "COMMITTED",
        group_id: identity.group_id,
        commit_identity: identity,
        no_op: identity.no_op,
        revision: state.revision,
        engine_revision: state.engine_revision,
      };
  }

  async function coordinate(
    action: Action,
    id: string,
    state: Body,
    after: MusicInvariantsSnapshot,
    candidate?: Candidate,
    signal?: AbortSignal,
    verify_true_peak_before_commit?: boolean,
    mixEvent?: AppliedMix,
    listenRun?: string,
  ) {
    const p: Pending = {
      task_id: taskId,
      session_generation: host.generation(),
      operation_id: randomUUID(),
      group_id: id,
      action,
      previous_digest: state.project_digest,
      ...(candidate?.mixOnly && { mix_only: true, mixEvent }),
      ...(listenRun !== undefined && { listenRun }),
      engine_revision: state.engine_revision,
      before: memory.snapshot(),
      after,
    };
    if (!p.previous_digest) throw Error("project_digest_missing");
    const locked_tracks = groupLocks(p.before, p.after);
    let sent = false,
      rejected = false;
    try {
      await writeJsonAtomic(journal, { pending: p, digest: hash(p) });
      await sync(journal);
      if (process.platform !== "win32") await sync(directory);
      if (closed || signal?.aborted) {
        await rm(journal);
        throw Error(closed ? "task_closed" : "turn_cancelled");
      }
      if (candidate) candidate.phase = "COMMITTING";
      sent = true;
      const result = candidate
        ? await send(
            { transaction: "txn_commit", txn_id: id, candidate_revision: candidate.candidate_revision, locked_tracks, verify_true_peak_before_commit },
            p.operation_id,
          )
        : await send({ locked_tracks, history_group: id }, p.operation_id, "music_arrange", {
            action: "desktop_edit",
            edit_action: action,
            group_id: id,
            session_id: state.session_id,
            expected_revision: state.revision,
          });
      // Cancellation may stop a mix before dispatch. Once sent, resolve its receipt.
      if (closed || (!p.mix_only && signal?.aborted)) throw Error("commit_unconfirmed");
      if (
        preflightErrors.has(result.error_code) &&
        result.error_category !== "uncertain" &&
        result.status !== "uncertain"
      ) {
        // A confirmed preflight rejection has not crossed the publication boundary.
        await rm(journal);
        sent = false;
        rejected = true;
        if (candidate) candidate.phase = "ABORTED";
        throw projectError(result.error_code, result.details);
      }
      if (result.error_code || !matches(p, result.commit_identity))
        throw Error(result.error_code ?? "commit_unconfirmed");
      await publish(p, { ...result, session_id: state.session_id }, true);
      if (candidate) {
        candidate.phase = "COMMITTED";
        last = result;
        if (!result.no_op) {
          groups.set(id, { before: p.before, after });
        }
      }
      return result;
    } catch (error) {
      if (sent || (!rejected && !signal?.aborted && !closed)) {
        if (candidate && sent) candidate.phase = "UNCERTAIN";
        if (p.mix_only) {
          // The pending journal is already durable. Freeze without touching
          // invariants, including on lost commit replies or receipt write failure.
          mixFrozen = true;
          host.changed();
        } else await host.freeze().catch(() => undefined);
      }
      throw error;
    }
  }

  async function history(action: "undo" | "redo", revision: number | undefined, track?: string, group?: string) {
    writable();
    const state = await inspect();
    const cursor = state.edit_history;
    const id = cursor?.[action + "_group_id"];
    if (!id && !group) return;
    if (revision !== state.revision) throw Error("stale_expected_revision");
    if (!id || (group ? id !== group : cursor[action] !== track)) throw Error("history_group_mismatch");
    const pair = groups.get(id);
    if (!pair) throw Error("group_memory_missing");
    return coordinate(action, id, state, action === "undo" ? pair.before : pair.after);
  }

  const api = {
    beginCandidate: () =>
      enqueue(async () => {
        writable();
        dropDisconnected();
        if (current) throw Error("transaction_busy");
        const state = await inspect();
        if (state.undoable_transaction_group !== true) throw Error("candidate_unavailable");
        const result = await send({ transaction: "txn_begin" }, randomUUID());
        if (!result.txn_id || result.state !== "ACTIVE") throw Error(result.error_code ?? "candidate_unavailable");
        const mixOnly = !!mixTurn.getStore();
        const view = createCandidateSession(new McpCapabilityPort(host.client()), memory, mixOnly);
        current = {
          ...view, mixOnly,
          txn_id: result.txn_id,
          candidate_revision: 0,
          generation: host.generation(),
          phase: "ACTIVE",
          revision: state.revision,
          engine: state.engine_revision,
          calls: new Map(),
          sequence: 0,
          sessionId: state.session_id,
        };
        if (closed) {
          await discard();
          throw Error("task_closed");
        }
        return result;
      }),
    candidateCall: (id: string, tool: string, input: Body, signal?: AbortSignal) =>
      enqueue(async () => {
        const c = active(id);
        const validate = (args: Body) => {
          if (!args || typeof args !== "object" || Array.isArray(args)) throw Error("invalid_arguments");
          if (args.expected_revision !== undefined && args.expected_revision !== c.revision)
            throw Error("stale_expected_revision");
          if (args.txn_id != null || args.candidate_revision != null || args.transaction != null)
            throw Error("untrusted_transaction_fields");
        };
        try {
          signal?.throwIfAborted();
          input = hostArguments(input, c.sessionId);
          validate(input);
          const key = input.operation_id;
          if (key !== undefined && (typeof key !== "string" || !key)) throw Error("invalid_operation_id");
          const call = key ?? ++c.sequence;
          let step = 0;
          const invoke = async (name: string, args: Body) => {
            active(id);
            signal?.throwIfAborted();
            args = hostArguments(args, c.sessionId);
            validate(args);
            const op = hash([taskId, c.generation, c.revision, c.engine, id, call, step++]);
            const before = c.candidate_revision;
            const result = await context.run({ candidate: c }, () =>
              c.session.invoke(name, op, args, c.revision, signal),
            );
            const body = capabilityResultBody(result);
            if (result.status !== "succeeded" || result.error_code || c.memory.snapshot().recovery_required) {
              const code = result.error_code ?? "candidate_step_failed";
              const details = (body.partial_failure ? body : body.details) as Body | undefined;
              // Programs may already have staged other calls. Only the service's
              // whole-request preflight receipt can keep a direct call alive.
              if (tool !== "music_program" && result.error_category === "invalid_input" && result.retryable &&
                  !c.memory.snapshot().recovery_required && details?.pre_write_validation === true &&
                  details.state === "ACTIVE" && Array.isArray(details.field_path) &&
                  details.candidate_revision === before && c.candidate_revision === before) {
                const path = [...details.field_path];
                const steps = [];
                while (path[0] === "steps" && typeof path[1] === "number") {
                  steps.push("steps[" + path[1] + "]");
                  path.splice(0, 2);
                }
                c.correctionPending = Object.assign(Error([steps.join("."), code, path.join(".")].filter(Boolean).join(" ")),
                  { code, details });
                return body;
              }
              if (name === "music_batch" && Array.isArray(details?.step_path)) {
                // Keep the path in the message as well for callers crossing the IPC boundary.
                const steps = details.step_path.map((i: number) => `steps[${i}]`).join(".");
                const field = Array.isArray(details.field_path) ? details.field_path.join(".") : details.field_path;
                const message = [code, steps, details.original_error_code, field].filter(Boolean).join(" ");
                throw Object.assign(Error(message), { code, details });
              }
              if (code === "candidate_retry_exhausted")
                throw Object.assign(Error(code), { code, details, field_path: details?.field_path });
              throw projectError(code, body.details);
            }
            active(id);
            if (c.candidate_revision > before) c.correctionPending = undefined;
            return body;
          };
          const signature = key && hash([tool, input]);
          const cached = c.calls.get(key);
          if (cached) {
            if (signature !== cached.signature) throw Error("operation_id_conflict");
            return structuredClone(cached.result);
          }
          let result: Body;
          if (tool === "music_program") {
            const value = await runProgram(host.resources, input.code, signal ?? new AbortController().signal, invoke);
            result = { staged: true, candidate_revision: c.candidate_revision, result: value };
          } else {
            result = await invoke(tool, input);
          }
          active(id);
          signal?.throwIfAborted();
          if (key) c.calls.set(key, { signature, result: structuredClone(result) });
          return result;
        } catch (error) {
          await discard();
          throw error;
        }
      }),
    abortCandidate: (id: string) =>
      enqueue(async () => {
        writable();
        if (last?.group_id === id) return last;
        active(id);
        await discard();
        return { state: "ABORTED", txn_id: id };
      }),
    commitCandidate: (id: string, signal?: AbortSignal, options?: { listenRun?: string; verify_true_peak_before_commit?: boolean; mixEvent?: AppliedMix; candidate_revision?: number }) =>
      enqueue(async () => {
        writable();
        if (last?.group_id === id) return last;
        const c = active(id);
        if (options?.candidate_revision !== undefined && options.candidate_revision !== c.candidate_revision)
          throw Error("stale_candidate_revision");
        try {
          signal?.throwIfAborted();
          if (c.correctionPending) throw c.correctionPending;
          const state = await inspect();
          if (state.revision !== c.revision || state.engine_revision !== c.engine)
            throw Error("stale_expected_revision");
          if (c.mixOnly || options?.listenRun !== undefined) await host.preserveVersion();
          if (!c.mixOnly)
            return await coordinate("commit", id, state, c.memory.snapshot(), c, signal,
              options?.verify_true_peak_before_commit, undefined, options?.listenRun);
          // Keep a complete, revision-fenced fallback in case the confirmed commit
          // is followed by a lost connection. Read both views under the writer.
          const staged = await send({ candidate: c, mix_snapshot: true }, randomUUID());
          if (staged.error_code) throw Error(staged.error_code);
          const fallback = mixerSnapshot(staged as Summary);
          const saved = await coordinate("commit", id, state, memory.snapshot(), c, signal, true, options?.mixEvent);
          if (saved.no_op) return saved;
          const published = await send({ mix_snapshot: true }, randomUUID()).then(view =>
            view.revision === saved.revision && view.engine_revision === saved.engine_revision
              ? mixerSnapshot(view as Summary) : undefined).catch(() => undefined);
          return { ...saved, mixer: published ?? fallback, snapshot_fallback: !published };
        } finally {
          if (c.phase === "ACTIVE") await discard();
          if (c.phase !== "COMMITTED") host.dropped(c.txn_id);
          c.session.dispose();
          current = undefined;
        }
      }),
  };
  return {
    api,
    stagedMix: (id: string) => enqueue(async () => {
      const c = active(id);
      if (c.correctionPending) throw c.correctionPending;
      const state = await send({ candidate: c, mix_snapshot: true }, randomUUID());
      if (state.error_code) throw Error(state.error_code);
      return { mixer: mixerSnapshot(state as Summary), candidate_revision: c.candidate_revision };
    }),
    previewMix: <T>(id: string, revision: number, window: { start_beat: number; end_beat: number } | undefined,
      receive: (result: Body) => Promise<T>) => enqueue(async () => {
      const c = active(id);
      if (!c.mixOnly || revision !== c.candidate_revision) throw Error("stale_candidate_revision");
      const result = await send({ transaction: "txn_preview_render", txn_id: id,
        candidate_revision: revision, ...window }, randomUUID());
      if (result.error_code) throw Error(result.error_code);
      if (result.state !== "ACTIVE" || result.txn_id !== id || result.candidate_revision !== revision)
        throw Error("invalid_preview_binding");
      return receive(result);
    }),
    runMix: <T>(signal: AbortSignal, work: () => Promise<T>) => mixTurn.run(signal, work),
    mixFrozen: () => mixFrozen,
    assertRestorable() {
      if (current?.phase === "ACTIVE") throw Error("有尚未采纳的候选，请先采纳或放弃混音后再恢复版本。");
      writable();
    },
    restored() { groups.clear(); last = undefined; },
    readMixer: () => enqueue(() => {
      writable();
      dropDisconnected();
      if (current) throw Error("transaction_busy");
      return send({ mix_snapshot: true }, randomUUID());
    }),
    reconcile,
    history,
    discard,
    async beforeManualWrite() {
      writable();
      await discard();
    },
    drop,
    close() {
      closed = true;
      drop();
    },
    binding(): Body {
      const route = context.getStore();
      const live = memory.snapshot();
      const target = route?.candidate ? active(route.candidate.txn_id).memory.snapshot() : live;
      const locks = {
        ...(live.locked_scopes.length && { locked_tracks: groupLocks(live, target) }),
        ...(mixTurn.getStore() && { mix_only: true }),
        ...(route?.mix_snapshot && { mix_snapshot: true }),
      };
      if (!route?.candidate) return { ...locks, ...route };
      const { txn_id, candidate_revision } = route.candidate;
      return { txn_id, candidate_revision, ...locks };
    },
    observe(event: Body) {
      const live: HistoryGroups | undefined = event.history_groups;
      if (live) {
        const retained = new Set([...live.undo_group_ids, ...live.redo_group_ids]);
        for (const key of groups.keys()) if (!retained.has(key)) groups.delete(key);
      }
      const c = context.getStore()?.candidate;
      if (c && Number.isSafeInteger(event.candidate_revision))
        c.candidate_revision = Math.max(c.candidate_revision, event.candidate_revision);
    },
  };
}
