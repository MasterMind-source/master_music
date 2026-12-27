import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import {
  McpCapabilityPort, type StdioMcpClient, MusicInvariantsMemory, type MusicInvariantsSnapshot,
  createCandidateSession, groupMemory, groupLocks, capabilityResultBody, hostArguments,
  isReadOnlyMusicTool, isWorkspaceRelativePath, normalizeBatchSteps,
} from "../../music_agent_core/index.ts";
import { CheckpointStore } from "../../music_integration/index.ts";
import { mixerSnapshot } from "./mix-evidence.ts";
import { isVocalCandidatePreviewRequest, vocalDeliverables, type CandidateOwner, type HistoryGroups, type LockConflict, type Summary,
  type VocalDeliverable,
  type VocalCandidatePreviewRequest, type VocalCandidatePreviewResult } from "./desktop-types.ts";
import type { PreviewFile } from "./preview-file.ts";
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
  threadId?: string;
  task_id: string;
  session_generation: string;
  operation_id: string;
  group_id: string;
  action: Action;
  previous_digest: string;
  previousVersion?: {
    project: string;
    revision: number;
    arrangement: Awaited<ReturnType<CheckpointStore["arrangement"]>>;
  };
  mix_only?: boolean;
  listenRun?: string;
  mixEvent?: AppliedMix;
  engine_revision: number;
  before: MusicInvariantsSnapshot;
  after: MusicInvariantsSnapshot;
};
type Candidate = ReturnType<typeof createCandidateSession> & CandidateOwner & {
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
  vocalRetune: boolean;
  hasMixWrite?: boolean;
  vocalPreview?: { generation: number; revision: number; revoke: (() => void)[] };
  phase: "ACTIVE" | "COMMITTING" | "COMMITTED" | "ABORTED" | "UNCERTAIN";
};
export type VocalPreviewPublisher = (audio: PreviewFile) => {
  url: VocalCandidatePreviewResult["url"];
  revoke: () => void;
};
type Host = {
  taskId: string;
  resources: string;
  memoryFile: string;
  memory: MusicInvariantsMemory;
  threadId(): string;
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
export const PEAK_LIMIT_DBTP = -0.3;
export type PeakGate = {
  true_peak_dbtp: number | null;
  limit_dbtp: number;
  tail_truncated: boolean;
  non_finite: boolean;
  reason: string;
  candidate_state?: "ABORTED";
  deliverable?: VocalDeliverable;
};

export function projectError(code: string, details?: unknown) {
  if (code === "true_peak_rejected") {
    // The adapter may wrap the engine error in IntegrationError.details.
    const data = (details as Body | undefined)?.details ?? details as Body | undefined;
    const peak = data?.true_peak_dbtp;
    const deliverable = vocalDeliverables.find(form => form === data?.deliverable);
    const gate: PeakGate = {
      true_peak_dbtp: Number.isFinite(peak) ? peak : null, limit_dbtp: PEAK_LIMIT_DBTP,
      tail_truncated: data?.tail_truncated === true, non_finite: data?.non_finite === true,
      reason: data?.reason ?? "missing_true_peak",
      ...(data?.candidate_state === "ABORTED" && { candidate_state: "ABORTED" }),
      ...(deliverable && { deliverable }),
    };
    return Object.assign(Error(code), { code, error_code: code, details: gate });
  }
  return (code === "locked_scope" || code === "locked_scope_violation") && details
    ? Object.assign(Error(code), { code, details: details as LockConflict })
    : Error(code);
}

// Chat has already flattened batch aliases. At the writer boundary accept
// only that canonical form, including when invoked outside the original turn.
function assertMixCall(name: string, args: Body, depth = 0): void {
  const denied = () => Object.assign(Error("mix_tool_forbidden"), { code: "mix_tool_forbidden" });
  if (depth > 32 || !args || typeof args !== "object" || Array.isArray(args)) throw denied();
  if (name === "music_inspect" && isReadOnlyMusicTool(name, args)) return;
  if (name === "music_batch") {
    if (!Array.isArray(args.steps) || !args.steps.length) throw denied();
    for (const step of args.steps) {
      if (!step || typeof step.op !== "string" ||
          ["name", "tool", "tool_name", "arguments", "args", "params", "input"].some(k => Object.hasOwn(step, k)))
        throw denied();
      assertMixCall(step.op, step, depth + 1);
    }
    return;
  }
  if (name !== "music_mix" || !["update", "apply_style_mix", "mix_composite", "effect_attach",
    "effect_set", "effect_remove", "effect_query"].includes(args.action ?? "update")) throw denied();
  for (const row of [args, ...(Array.isArray(args.tracks) ? args.tracks : [])]) {
    if (["notes", "pitch", "pitch_bend", "cc", "clips", "audio_regions", "steps"].some(k => row?.[k] !== undefined) ||
        Array.isArray(row?.automation) && row.automation.some((lane: Body) =>
          !["gain_db", "pan"].includes(lane?.parameter ?? lane?.target))) throw denied();
  }
}

function writesMix(name: string, args: Body): boolean {
  if (name === "music_batch") return normalizeBatchSteps(args.steps).some(step => writesMix(String(step.op), step));
  return name === "music_mix" && args.action !== "effect_query";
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
  let last: { ownerThreadId: string; receipt: Body } | undefined;
  let mixFrozen = false;
  let vocalJob: { id: string; abort: AbortController } | undefined;
  function cancelVocalPreview(id?: string) {
    if (vocalJob && (id === undefined || vocalJob.id === id))
      vocalJob.abort.abort(Error("render_cancelled"));
  }
  function revokeVocalPreviews(candidate: Candidate) {
    for (const revoke of candidate.vocalPreview?.revoke.splice(0) ?? []) revoke();
  }
  function writable() {
    if (closed) throw Error("task_closed");
    if (mixFrozen || memory.snapshot().recovery_required) throw Error("recovery_required");
  }
  function disconnected() {
    const child = host.client().process;
    return !child?.stdin.writable || child.exitCode !== null || child.signalCode !== null;
  }
  function dropInvalidated() {
    const invalidated = disconnected() || !!current && current.generation !== host.generation();
    if (invalidated) drop();
    return invalidated;
  }
  function owner(): CandidateOwner | undefined {
    dropInvalidated();
    if (current) return { projectId: current.projectId, ownerThreadId: current.ownerThreadId };
  }
  function assertOwner(threadId = host.threadId()) {
    const held = owner();
    if (held && (held.projectId !== taskId || held.ownerThreadId !== threadId))
      throw Error("candidate_owned_by_another_thread");
  }
  function assertProjectWrite() {
    assertOwner();
    // A published A/B or retune card requires an explicit resolution. Plain
    // editor transactions retain their same-thread preemption semantics.
    if (current?.mixOnly || current?.vocalRetune) throw Error("candidate_pending");
  }
  function active(id: string) {
    const invalidated = dropInvalidated();
    writable();
    if (invalidated || !current || current.phase !== "ACTIVE" || current.txn_id !== id)
      throw Error("invalid_txn_id");
    assertOwner();
    return current;
  }
  function drop() {
    if (current?.phase === "ACTIVE") {
      const id = current.txn_id;
      cancelVocalPreview(id);
      revokeVocalPreviews(current);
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
    requestSignal?: AbortSignal,
  ) {
    // A checked commit includes the full export deadline plus the receipt.
    const deadline = meta.verify_true_peak_before_commit || meta.transaction === "txn_preview_render" ? 130_000 : undefined;
    const signal = meta.transaction === "txn_abort" || meta.transaction === "txn_commit" ?
      undefined : requestSignal ?? mixTurn.getStore();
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
    assertOwner();
    if (current?.phase !== "ACTIVE") return;
    const { txn_id, candidate_revision } = current;
    drop();
    await send({ transaction: "txn_abort", txn_id, candidate_revision }, randomUUID()).catch(() => undefined);
  }
  const checkpoints = new CheckpointStore(directory);
  async function projectDirectory() {
    const ref = await readFile(join(directory, "desktop-project-ref"), "utf8");
    if (!isWorkspaceRelativePath(ref)) throw Error("invalid_project_ref");
    const dir = await realpath(join(directory, ref));
    if (!dir.startsWith(directory + sep)) throw Error("invalid_project_ref");
    return dir;
  }
  // Keep the exact old bytes in the synced intent. Even reading the version
  // index can repair it on disk, so defer the lookup until commit is confirmed.
  async function stageVersion(state: Body) {
    const project = await readFile(join(await projectDirectory(), "project.mproj.json"), "utf8");
    const disk = JSON.parse(project);
    if (disk.revision !== state.engine_revision) throw Error("stale_expected_revision");
    if (!disk.tracks.length && disk.name === "我的创作" && disk.revision <= 1) return;
    return { project, revision: state.project_revision, arrangement: await checkpoints.arrangement(disk.session_id) };
  }
  async function archivePrevious(p: Pending) {
    if (!p.previousVersion) return;
    const { project, revision, arrangement } = p.previousVersion;
    const dir = await projectDirectory();
    const disk = JSON.parse(project);
    const live = await readJson(join(dir, "project.mproj.json")) as Body | undefined;
    if (disk.session_id !== live?.session_id || disk.revision !== p.engine_revision || !matches(p, live?.commit_identity))
      throw Error("group_disk_mismatch");
    const bytes = Buffer.from(project);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const versions = () => checkpoints.versions(disk.session_id, dir);
    // Reconciliation may retry after either archive has already succeeded.
    if ((await versions()).some(v => v.valid && v.engineRevision === disk.revision && v.digest === digest)) return;
    const tracks = disk.tracks.map((track: Body) => ({
      track_id: track.track_id, name: track.name, kind: track.kind, sound_binding: track.sound_binding,
      note_count: track.notes.length + (track.clips ?? []).reduce((n: number, c: Body) => n + c.notes.length, 0),
      clip_count: track.clips?.length,
    }));
    const saved = await checkpoints.archive(dir, bytes, {
      session_id: disk.session_id, revision, schema_version: disk.schema_version, dirty: disk.dirty, name: disk.name,
      timeline: { ...disk.timeline, sample_rate: disk.sample_rate }, tracks,
    }, "手动编辑", { kind: "manual-edit", engineRevision: disk.revision, memory: p.before, arrangement });
    if (!(await versions()).some(v => v.checkpoint_id === saved.checkpoint_id && v.valid))
      throw Error("版本快照校验失败");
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
        await archivePrevious(p);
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
    if (applied && !state.commit_identity.no_op && p.listenRun !== undefined) {
      await archivePrevious(p);
      await host.archiveVersion("listen", state.revision, p.listenRun);
    }
    await rm(journal);
    host.changed();
  }

  // The durable intent can repair memory only. Never replay a project write.
  async function reconcile(state: Body) {
    drop();
    groups.clear();
    const previous = last;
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
    // Only replay a confirmed receipt for a known owner. Never assign an
    // old transaction to whichever thread happened to trigger reconnect.
    const ownerThreadId = record?.pending.operation_id === identity?.operation_id ? record?.pending.threadId
      : previous?.receipt.group_id === identity?.group_id ? previous?.ownerThreadId : undefined;
    if (identity?.task_id === taskId && identity.action === "commit" && (ownerThreadId || !host.threadId()))
      last = { ownerThreadId: ownerThreadId ?? "", receipt: {
        saved: true,
        state: "COMMITTED",
        group_id: identity.group_id,
        commit_identity: identity,
        no_op: identity.no_op,
        revision: state.revision,
        engine_revision: state.engine_revision,
      } };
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
      task_id: taskId, threadId: host.threadId(),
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
    const locked_tracks = groupLocks(p.before, p.after, candidate?.vocalRetune ? candidate.vocalLocks.staged : undefined);
    if (p.mix_only || p.listenRun !== undefined) p.previousVersion = await stageVersion(state);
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
      if (candidate) {
        cancelVocalPreview(candidate.txn_id);
        revokeVocalPreviews(candidate);
        candidate.phase = "COMMITTING";
      }
      sent = true;
      const result = candidate
        ? await send(
            { transaction: "txn_commit", txn_id: id, candidate_revision: candidate.candidate_revision, locked_tracks,
              ...(candidate.mixOnly && { mix_only: true }), verify_true_peak_before_commit },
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
        last = { ownerThreadId: candidate.ownerThreadId, receipt: result };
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

  function committedReceipt(id: string) {
    assertOwner();
    if (last?.receipt.group_id !== id) return;
    if (last.ownerThreadId !== host.threadId()) throw Error("candidate_owned_by_another_thread");
    return last.receipt;
  }

  const api = {
    beginCandidate: (vocal?: { expectedRevision: number }) =>
      enqueue(async () => {
        writable();
        dropInvalidated();
        if (current) throw Error("transaction_busy");
        const state = await inspect();
        if (state.undoable_transaction_group !== true) throw Error("candidate_unavailable");
        const mixOnly = !!mixTurn.getStore();
        if (vocal && mixOnly) throw Error("candidate_operation_forbidden");
        if (vocal && state.revision !== vocal.expectedRevision) throw Error("stale_expected_revision");
        const result = await send({ transaction: "txn_begin", ...(mixOnly && { mix_only: true }) }, randomUUID());
        if (!result.txn_id || result.state !== "ACTIVE") throw Error(result.error_code ?? "candidate_unavailable");
        const view = createCandidateSession(new McpCapabilityPort(host.client()), memory, mixOnly);
        current = {
          ...view, projectId: taskId, ownerThreadId: host.threadId(), mixOnly, vocalRetune: !!vocal,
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
    candidateCall: (id: string, tool: string, input: Body, signal?: AbortSignal) => {
      assertOwner();
      if (!signal?.aborted && (tool === "music_program" || !isReadOnlyMusicTool(tool, input ?? {})))
        cancelVocalPreview(id);
      return enqueue(async () => {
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
          if (c.mixOnly) assertMixCall(tool, input);
          const key = input.operation_id;
          if (key !== undefined && (typeof key !== "string" || !key)) throw Error("invalid_operation_id");
          const call = key ?? ++c.sequence;
          let step = 0;
          const invoke = async (name: string, args: Body) => {
            active(id);
            signal?.throwIfAborted();
            args = hostArguments(args, c.sessionId);
            validate(args);
            const vocalPatch = name === "music_revise" && args.action === "vocal_patch";
            if (vocalPatch && (!c.vocalRetune || c.mixOnly))
              throw Error("vocal_candidate_required");
            if (c.vocalRetune && !vocalPatch && !(
              name === "music_inspect" && ["summary", "vocal_edits"].includes(args.view) ||
              name === "music_analyze" && args.mode === "vocal_notes" ||
              name === "music_audition_render" && args.action === "preview_vocal"
            )) throw Error("vocal_candidate_tool_forbidden");
            const op = hash([taskId, c.ownerThreadId, c.generation, c.revision, c.engine, id, call, step++]);
            const before = c.candidate_revision;
            const writes = c.mixOnly || name === "music_mix" ? writesMix(name, args) : !isReadOnlyMusicTool(name, args);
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
                if (!writes) return body;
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
              if (c.vocalRetune && code !== "invalid_txn_id" && code !== "candidate_aborted" &&
                  (code === "stale_vocal_analysis" || !vocalPatch) &&
                  !c.memory.snapshot().recovery_required && result.status !== "uncertain") return body;
              throw projectError(code, body.details);
            }
            active(id);
            if (writes && c.candidate_revision > before) {
              c.correctionPending = undefined;
              if (writesMix(name, args)) c.hasMixWrite = true;
            }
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
          if (current === c) await discard();
          throw error;
        }
      });
    },
    abortCandidate: async (id: string) => {
      assertOwner();
      cancelVocalPreview(id);
      return enqueue(async () => {
        writable();
        const receipt = committedReceipt(id);
        if (receipt) return receipt;
        active(id);
        await discard();
        return { state: "ABORTED", txn_id: id };
      });
    },
    commitCandidate: (id: string, signal?: AbortSignal, options?: { listenRun?: string; verify_true_peak_before_commit?: boolean; mixEvent?: AppliedMix; candidate_revision?: number; acceptVocalRetune?: true }) => {
      assertOwner();
      if (!signal?.aborted) cancelVocalPreview(id);
      return enqueue(async () => {
        writable();
        const receipt = committedReceipt(id);
        if (receipt) return receipt;
        const c = active(id);
        if (c.vocalRetune !== (options?.acceptVocalRetune === true) ||
            c.vocalRetune && (options?.verify_true_peak_before_commit !== true || options.candidate_revision === undefined))
          throw Error("vocal_candidate_accept_required");
        if (options?.candidate_revision !== undefined && options.candidate_revision !== c.candidate_revision)
          throw Error("stale_candidate_revision");
        try {
          signal?.throwIfAborted();
          if (c.correctionPending) throw c.correctionPending;
          const state = await inspect();
          if (state.revision !== c.revision || state.engine_revision !== c.engine)
            throw Error("stale_expected_revision");
          if (!c.mixOnly)
            return await coordinate("commit", id, state, c.memory.snapshot(), c, signal,
              c.hasMixWrite || options?.listenRun !== undefined || options?.verify_true_peak_before_commit,
              undefined, options?.listenRun);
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
          if (current === c) {
            if (c.phase === "ACTIVE") await discard();
            else {
              c.session.dispose();
              current = undefined;
              if (c.phase !== "COMMITTED") host.dropped(c.txn_id);
            }
          }
        }
      });
    },
  };
  return {
    api, owner, assertOwner, assertProjectWrite,
    mixOwner(id: string) {
      const c = active(id);
      if (!c.mixOnly) throw Error("mix_tool_forbidden");
      return { projectId: c.projectId, ownerThreadId: c.ownerThreadId };
    },
    isVocalCandidateActive: (id: string, revision: number) =>
      current?.vocalRetune === true && current.ownerThreadId === host.threadId() && current.phase === "ACTIVE" && current.txn_id === id &&
      current.candidate_revision === revision && current.generation === host.generation() && !disconnected(),
    stagedMix: (id: string) => enqueue(async () => {
      const c = active(id);
      if (!c.mixOnly) throw Error("mix_tool_forbidden");
      if (c.correctionPending) throw c.correctionPending;
      const state = await send({ candidate: c, mix_snapshot: true }, randomUUID());
      if (state.error_code) throw Error(state.error_code);
      return { mixer: mixerSnapshot(state as Summary), candidate_revision: c.candidate_revision };
    }),
    previewMix: <T>(id: string, revision: number, window: { start_beat: number; end_beat: number } | undefined,
      receive: (result: Body) => Promise<T>) => enqueue(async () => {
      const c = active(id);
      if (!c.mixOnly) throw Error("mix_tool_forbidden");
      if (revision !== c.candidate_revision) throw Error("stale_candidate_revision");
      if (window && (Object.keys(window).some(k => k !== "start_beat" && k !== "end_beat") ||
          !Number.isFinite(window.start_beat) || !Number.isFinite(window.end_beat) ||
          window.start_beat < 0 || window.end_beat <= window.start_beat)) throw Error("invalid_range");
      const result = await send({ transaction: "txn_preview_render", txn_id: id, mix_only: true,
        candidate_revision: revision, ...(window && { start_beat: window.start_beat, end_beat: window.end_beat }) }, randomUUID());
      if (result.error_code) throw Error(result.error_code);
      if (result.state !== "ACTIVE" || result.txn_id !== id || result.candidate_revision !== revision ||
          (result.preview_kind !== undefined && result.preview_kind !== "mix"))
        throw Error("invalid_preview_binding");
      return receive(result);
    }),
    async previewVocal(request: VocalCandidatePreviewRequest,
      readAudio: (artifact: string, digest: string, signal: AbortSignal) => Promise<PreviewFile>,
      publish: VocalPreviewPublisher, caller?: AbortSignal): Promise<VocalCandidatePreviewResult> {
      if (!isVocalCandidatePreviewRequest(request)) throw Error("invalid_vocal_preview_window");
      if (caller?.aborted) throw Error("render_cancelled");
      assertOwner();
      const { txn_id, candidate_revision, ...window } = request;
      cancelVocalPreview();
      const job = { id: txn_id, abort: new AbortController() };
      vocalJob = job;
      const signal = caller ? AbortSignal.any([caller, job.abort.signal]) : job.abort.signal;
      try {
        return await enqueue(async () => {
          signal.throwIfAborted();
          const c = active(txn_id);
          if (c.mixOnly) throw Error("candidate_operation_forbidden");
          if (c.candidate_revision !== candidate_revision) throw Error("stale_candidate_revision");
          const result = await send({ ...window, transaction: "txn_preview_render", preview_kind: "vocal",
            txn_id, candidate_revision }, randomUUID(), undefined, undefined, signal);
          signal.throwIfAborted();
          if (current === c && result.error_code === "invalid_txn_id") drop();
          if (result.error_code) throw projectError(result.error_code, result.details);
          const { state, artifact, preview_kind, preview_generation, preview_digest, audio_digest, sample_rate,
            start_samples, end_samples, content_samples, tail_samples, base_revision, project_revision,
            engine_revision, bypass_vocal_edit } = result;
          const previous = c.vocalPreview;
          const minimumGeneration = previous ? previous.generation + Number(previous.revision < candidate_revision) : 1;
          const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
          if (state !== "ACTIVE" || preview_kind !== "vocal" ||
              result.txn_id !== txn_id || result.candidate_revision !== candidate_revision ||
              base_revision !== c.revision || project_revision !== c.revision || engine_revision !== c.engine ||
              !Number.isSafeInteger(preview_generation) || preview_generation < minimumGeneration ||
              typeof artifact !== "string" || !artifact.startsWith(`preview-vocal-${preview_generation}-`) ||
              !/^[\w.-]+\.wav$/.test(artifact) || !digest(preview_digest) || !digest(audio_digest) ||
              !Number.isSafeInteger(sample_rate) || sample_rate <= 0 ||
              !Number.isSafeInteger(start_samples) || !Number.isSafeInteger(end_samples) ||
              start_samples < 0 || end_samples <= start_samples ||
              content_samples !== end_samples - start_samples || tail_samples !== 0 ||
              bypass_vocal_edit !== (window.bypass_vocal_edit ?? false))
            throw Error("invalid_preview_binding");
          if ("start_sample" in window && (start_samples !== window.start_sample || end_samples !== window.end_sample) ||
              "start_samples" in window && (start_samples !== window.start_samples || end_samples !== window.end_samples))
            throw Error("invalid_preview_binding");
          const audio = await readAudio(artifact, audio_digest, signal);
          try {
            signal.throwIfAborted();
            if (active(txn_id) !== c || c.candidate_revision !== candidate_revision)
              throw Error("stale_candidate_revision");
            if (!previous || previous.generation !== preview_generation) {
              revokeVocalPreviews(c);
              c.vocalPreview = { generation: preview_generation, revision: candidate_revision, revoke: [] };
            }
            const { url, revoke } = publish(audio);
            // Keep the two most recent successful auditions for original/retuned A/B.
            const previews = c.vocalPreview!.revoke;
            previews.push(revoke);
            if (previews.length > 2) previews.shift()?.();
            return { state, url, txn_id, candidate_revision, base_revision, project_revision, engine_revision,
              sample_rate, start_samples, end_samples, content_samples, tail_samples, preview_kind,
              preview_generation, preview_digest, audio_digest, bypass_vocal_edit };
          } finally {
            audio.release();
          }
        });
      } catch (error) {
        if (signal.aborted && (error as Error).message !== "invalid_txn_id") throw Error("render_cancelled");
        if (error instanceof Error && error.message === "MCP request deadline exceeded: tools/call")
          throw Error("vocal_preview_timeout");
        throw error;
      } finally {
        if (vocalJob === job) vocalJob = undefined;
      }
    },
    cancelVocalPreview() { assertOwner(); cancelVocalPreview(); },
    runMix: <T>(signal: AbortSignal, work: () => Promise<T>) => mixTurn.run(signal, work),
    mixFrozen: () => mixFrozen,
    assertRestorable() {
      assertOwner();
      if (current?.phase === "ACTIVE") throw Error("有尚未采纳的候选，请先采纳或放弃混音后再恢复版本。");
      writable();
    },
    restored() { groups.clear(); last = undefined; },
    readMixer: () => enqueue(() => {
      writable();
      dropInvalidated();
      if (current) throw Error("transaction_busy");
      return send({ mix_snapshot: true }, randomUUID());
    }),
    reconcile,
    history,
    async beforeManualWrite() {
      assertProjectWrite();
      writable();
      await discard();
    },
    drop,
    close() {
      closed = true;
      cancelVocalPreview();
      drop();
    },
    binding(): Body {
      const route = context.getStore();
      const live = memory.snapshot();
      const candidate = route?.candidate ? active(route.candidate.txn_id) : undefined;
      const target = candidate?.memory.snapshot() ?? live;
      const checked = candidate?.vocalRetune ? candidate.vocalLocks.current : undefined;
      const locks = {
        ...(live.locked_scopes.length && { locked_tracks: groupLocks(live, target, checked) }),
        ...((mixTurn.getStore() || route?.candidate?.mixOnly) && { mix_only: true }),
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
      if (c && Number.isSafeInteger(event.candidate_revision) && event.candidate_revision > c.candidate_revision) {
        cancelVocalPreview(c.txn_id);
        revokeVocalPreviews(c);
        c.candidate_revision = event.candidate_revision;
      }
    },
  };
}
