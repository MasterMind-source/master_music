import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  McpCapabilityPort, type StdioMcpClient, MusicInvariantsMemory, type MusicInvariantsSnapshot,
  createCandidateSession, groupMemory, groupLocks, capabilityResultBody,
} from "../../music_agent_core/index.ts";
import { runProgram } from "./ptc.ts";
import { readJson, writeJsonAtomic } from "./context-manager.ts";

type Body = Record<string, any>;
type Action = "commit" | "undo" | "redo";
type Pending = {
  task_id: string;
  session_generation: string;
  operation_id: string;
  group_id: string;
  action: Action;
  previous_digest: string;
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
  phase: "ACTIVE" | "COMMITTING" | "COMMITTED" | "ABORTED" | "UNCERTAIN";
};
type Host = {
  taskId: string;
  resources: string;
  memoryFile: string;
  memory: MusicInvariantsMemory;
  generation(): string;
  client(): StdioMcpClient;
  changed(): void;
  freeze(): Promise<void>;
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
  const groups = new Map<string, Pick<Pending, "before" | "after">>();
  let current: Candidate | undefined,
    closed = false;
  let last: Body | undefined;
  function writable() {
    if (closed) throw Error("task_closed");
    if (memory.snapshot().recovery_required) throw Error("recovery_required");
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
      current.phase = "ABORTED";
      current.session.dispose();
      current = undefined;
    }
  }
  async function send(
    meta: Body,
    operation_id: string,
    name = "music_inspect",
    args: Body = { view: "summary", include_notes: false },
  ) {
    // A checked commit includes the full export deadline plus the receipt.
    const deadline = meta.verify_true_peak_before_commit ? 130_000 : undefined;
    return context.run(meta, () => host.client().invokeMcpTool(name, { ...args, operation_id }, undefined, deadline));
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
      if (saved.project_group_id !== identity.group_id || saved.project_operation_id !== identity.operation_id)
        throw Error("group_memory_mismatch");
    }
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
  ) {
    const p: Pending = {
      task_id: taskId,
      session_generation: host.generation(),
      operation_id: randomUUID(),
      group_id: id,
      action,
      previous_digest: state.project_digest,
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
      if (closed || signal?.aborted) throw Error("commit_unconfirmed");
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
        throw Error(result.error_code);
      }
      if (result.error_code || !matches(p, result.commit_identity))
        throw Error(result.error_code ?? "commit_unconfirmed");
      await publish(p, { ...result, session_id: state.session_id }, true);
      if (candidate) {
        candidate.phase = "COMMITTED";
        last = result;
        if (!result.no_op) {
          const retained = new Set(state.edit_history.undo_group_ids);
          for (const key of groups.keys()) if (!retained.has(key)) groups.delete(key);
          groups.set(id, { before: p.before, after });
        }
      }
      return result;
    } catch (error) {
      if (sent || (!rejected && !signal?.aborted && !closed)) {
        if (candidate && sent) candidate.phase = "UNCERTAIN";
        await host.freeze().catch(() => undefined);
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
        const view = createCandidateSession(new McpCapabilityPort(host.client()), memory);
        current = {
          ...view,
          txn_id: result.txn_id,
          candidate_revision: 0,
          generation: host.generation(),
          phase: "ACTIVE",
          revision: state.revision,
          engine: state.engine_revision,
          calls: new Map(),
          sequence: 0,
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
          if (args.session_id !== undefined && args.session_id !== c.memory.snapshot().session_id)
            throw Error("session_mismatch");
          if (args.expected_revision !== undefined && args.expected_revision !== c.revision)
            throw Error("stale_expected_revision");
          if (args.txn_id != null || args.candidate_revision != null || args.transaction != null)
            throw Error("untrusted_transaction_fields");
        };
        try {
          signal?.throwIfAborted();
          validate(input);
          const key = input.operation_id;
          if (key !== undefined && (typeof key !== "string" || !key)) throw Error("invalid_operation_id");
          const call = key ?? ++c.sequence;
          let step = 0;
          const invoke = async (name: string, args: Body) => {
            active(id);
            signal?.throwIfAborted();
            validate(args);
            const op = hash([taskId, c.generation, c.revision, c.engine, id, call, step++]);
            const result = await context.run({ candidate: c }, () =>
              c.session.invoke(name, op, { ...args, session_id: c.memory.snapshot().session_id }, c.revision, signal),
            );
            if (result.status !== "succeeded" || result.error_code || c.memory.snapshot().recovery_required)
              throw Error(result.error_code ?? "candidate_step_failed");
            active(id);
            return capabilityResultBody(result);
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
    commitCandidate: (id: string, signal?: AbortSignal, options?: { verify_true_peak_before_commit?: boolean }) =>
      enqueue(async () => {
        writable();
        if (last?.group_id === id) return last;
        const c = active(id);
        try {
          signal?.throwIfAborted();
          const state = await inspect();
          if (state.revision !== c.revision || state.engine_revision !== c.engine)
            throw Error("stale_expected_revision");
          return await coordinate("commit", id, state, c.memory.snapshot(), c, signal, options?.verify_true_peak_before_commit);
        } finally {
          if (c.phase === "ACTIVE") await discard();
          c.session.dispose();
          current = undefined;
        }
      }),
  };
  return {
    api,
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
      const locks = live.locked_scopes.length ? { locked_tracks: groupLocks(live, target) } : {};
      if (!route?.candidate) return { ...locks, ...route };
      const { txn_id, candidate_revision } = route.candidate;
      return { txn_id, candidate_revision, ...locks };
    },
    observe(event: Body) {
      const c = context.getStore()?.candidate;
      if (c && Number.isSafeInteger(event.candidate_revision))
        c.candidate_revision = Math.max(c.candidate_revision, event.candidate_revision);
    },
  };
}
