import { budgetScoreMessages, detachScores, newerScore } from "./score-budget.ts";
import { confirmationLimits, finalHostAction, type CompletedProposal } from "./host-action-bridge.ts";
import { describeError, isMixErrorCode } from "./error-codes.ts";
import {
  ExecutionBudgetTracker, type AttemptUsage, type ExecutionBudgetLimits, createSkillStore, createTurnSkills,
  musicSkillTool, v2ToolSchemas, v2ToolDescriptions, normalizeBatchSteps, isReadOnlyMusicTool,
  needsRecovery, type TurnReferenceSkills,
} from "../../music_agent_core/index.ts";
import { ledgerBudgetFields, type AgentCall, type Binding, type ChatHost } from "./desktop-ledger.ts";
import { mentionsReference, type CreationMode, type VocalTask } from "./composer-options.ts";
import { lifecycle } from "./lifecycle.ts";
import { confirmedGainReply, exactGainEdit, hasGainAutomation, isBatchMixUpdate, matchesVelocityPlan, missingReceipt, requestedGain, requestedVelocity, type Operation, type TurnSnapshot } from "./chat-verification.ts";
import { hasWriteFingerprint, isWavExport, programTool, PROGRAM, runProgram, wavExportFingerprint, writeFingerprint } from "./ptc.ts";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { createInitialSystemMessage } from "@earendil-works/pi-ai";
import {
  contextUsage,
  writableChatLimits, inputBreakdown,
  emptyHistory,
  historyWithAssetPrefix,
  loadChatHistory,
  manualEditPrefix,
  normalizeProtocol,
  readJson,
  projectSnapshot,
  reconcileTurnSnapshots,
  repairHistory,
  resolveModelLimits,
  serializeProjectSnapshot,
  slimToolResponse,
  writeJsonAtomic,
  type ChatConfig,
  type ChatHistory,
  type ConfirmedWrite,
  type ContextAnchors,
  type HistoryMessage,
} from "./context-manager.ts";
import {
  archivePrefix, batchSteps, compactBatchReceipt, compactHistory, editorAnchorBlocks, estimatedRequestTokens,
  historyForWorker, projectOldTurns, requestPrefix, requestSystemPrompt, taskTool, userMessage as requestUserMessage,
} from "./context-optimizer.ts";
import { matchesRecovery, matchesRequest, pendingExportKeys, requestDigest, sameSelection, verifySource, writesCovered } from "./chat-settlement.ts";
import type { RecoveryOrigin, RecoverySource } from "./desktop-types.ts";
import { threadPaths } from "./thread-store.ts";
import type { ChatToolEvent, ChatReply, VocalCandidateBinding, VocalRetuneCard, VocalRetuneReceipt, VocalRetuneTarget } from "./desktop-types.ts";
import type { ReplyStyleId } from "./reply-styles.ts";
import type {
  EditorSelection,
  ChatFailure,
  ChatSettlement,
  ChatProgress,
  ContextUsage,
  ManualEdit,
  ProjectResultSnapshot,
  RunEvent,
  TurnOutcome,
  TurnActivity,
} from "./sync-types.ts";
export type { ChatToolEvent, SyncState } from "./desktop-types.ts";
export type { ManualEdit } from "./sync-types.ts";

export type ManualEditCursor = { ackedSeq: number; baselineGeneration: number };
export type ManualEditSync = {
  baselineGeneration: number;
  edits: ManualEdit[];
  resync?: { throughSeq: number; note: string };
};
type EditChatHistory = ChatHistory & { manualEditCursor?: ManualEditCursor };

type WorkerMeter = {
  type: "meter";
  requestNumber: number;
  attempt: number;
  sample: AttemptUsage;
  split: ReturnType<typeof inputBreakdown> & { reasoning_tokens?: number };
  predictedMiss: number;
  wrapUp: boolean;
};

function recordWorkerMeter(budget: ExecutionBudgetTracker, meter: WorkerMeter) {
  const { requestNumber, attempt, sample } = meter;
  if (!Number.isSafeInteger(requestNumber) || requestNumber < 1 || !Number.isSafeInteger(attempt) || attempt < 1)
    throw Error("invalid_budget_meter");
  return budget.recordAttemptUsage(requestNumber, attempt, sample);
}

const actionLabels: Record<string, string> = {
  create_track: "创建音轨",
  bind: "绑定音色",
  update: "更新参数",
  save: "保存工程",
  set_timeline: "设置时间线",
  adjust_velocity: "调整选区力度",
};
const toolLabels: Record<string, string> = {
  music_skill: "读取创作技能",
  music_project: "管理工程",
  music_inspect: "检查工程",
  music_sound: "处理音色",
  music_style: "处理风格",
  music_arrange: "编排音轨",
  music_revise: "修改编曲",
  music_mix: "调整混音",
  music_analyze: "分析音乐",
  music_batch: "批量操作",
  music_audition_render: "渲染试听",
};

type Invoke = (
  name: string,
  args: Record<string, unknown>,
  revision?: number,
  context?: AgentCall,
) => Promise<Record<string, unknown>>;
type ChatOptions = {
  onHostAction?: (proposal: CompletedProposal) => void;
  recoverySource?: RecoveryOrigin;
  threadId?: string;
  referenceAction?: string;
  budgetLimits?: ExecutionBudgetLimits;
  creationMode?: CreationMode;
  vocalTask?: VocalTask;
  vocalTarget?: { proposalTurnId?: string; trackId: string; regionId: string; revision: number; generation: string };
  readOnly?: boolean;
  selection?: EditorSelection;
  turnId?: string;
  signal?: AbortSignal;
  isListeningActive?: () => boolean;
  onProgress?: (event: ChatProgress & { threadId?: string; turnId?: string }) => void;
};
type ContinuationBinding = {
  turnId: string;
  projectGeneration: string;
  expectedRevision: number;
  confirmedOps: string[];
};
type ContinuationState = {
  activeTurnId?: string;
  revision?: number;
  ledger?: { degraded: boolean };
  pendingMix?: unknown;
  vocalCandidate?: VocalRetuneCard;
  pendingSaveTurnId?: string;
  diskReopenRequired?: boolean;
  refining?: boolean;
  mixOnly?: boolean;
  listening?: boolean;
  audition?: boolean;
  writeState?: string;
};
type ChatTask = {
  getSyncState?(): ContinuationState;
  timeline?(): Promise<RunEvent[]>;
};
const listeningStages = new Set(["render", "audit", "sample", "listen", "diagnose", "refine", "commit", "cancel", "abort"]);
function blocksContinuation(state?: ContinuationState) {
  return !!state && (!!state.pendingMix || state.vocalCandidate?.state === "pending" || !!state.pendingSaveTurnId || state.diskReopenRequired ||
    state.mixOnly || state.refining || state.listening || state.audition ||
    (state.writeState !== undefined && state.writeState !== "none" && state.writeState !== "confirmed"));
}
type Turn = {
  task?: ChatTask;
  creationMode: CreationMode;
  id: string;
  cancelled: boolean;
  committing: boolean;
  vocalAbort?: AbortController;
  vocalIsolated?: boolean;
  vocalTxn?: string;
  vocalReceipts?: Map<number, VocalRetuneReceipt>;
  vocalCard?: VocalRetuneCard;
  activity: TurnActivity;
  steerWorker?: (text: string) => Promise<void>;
  cancelWorker?: () => void;
  completion?: Promise<ChatReply>;
};
type VocalCandidateHost = {
  begin(revision: number): Promise<{ txn_id: string }>;
  call(id: string, tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, any>>;
  active(id: string, revision: number): boolean;
  abort(id: string): Promise<unknown>;
  accept(binding: VocalCandidateBinding): Promise<{ revision: number }>;
};

function vocalReceipt(body: Record<string, any>, txn_id: string, params: Record<string, any>): VocalRetuneReceipt {
  const receipt = body.vocal_receipt;
  const patch_op = params.patch?.op;
  if (!receipt || body.staged !== true || receipt.track_id !== params.track_id || receipt.region_id !== params.region_id ||
      typeof receipt.track_id !== "string" || typeof receipt.region_id !== "string" ||
      !["set", "warp", "split", "merge", "reset"].includes(patch_op) || receipt.patch_op !== patch_op ||
      !/^[a-f0-9]{64}$/.test(receipt.source_sha256) ||
      receipt.candidate_revision !== body.candidate_revision || !Number.isSafeInteger(receipt.candidate_revision) ||
      receipt.candidate_revision < 1 || !Array.isArray(receipt.changed_note_ranges) ||
      receipt.changed_note_ranges.some((range: VocalRetuneReceipt["changed_note_ranges"][number]) => !range ||
        !Number.isSafeInteger(range.start_frame) || !Number.isSafeInteger(range.end_frame) ||
        range.start_frame < 0 || range.end_frame <= range.start_frame))
    throw Error("invalid_vocal_receipt");
  const { track_id, region_id, source_sha256, candidate_revision, changed_note_ranges } = receipt;
  return { txn_id, track_id, region_id, source_sha256, candidate_revision, patch_op, changed_note_ranges };
}
type Terminal = ChatSettlement & {
  type: "done" | "aborted" | "failure";
  text?: string;
  history?: HistoryMessage[];
  current?: HistoryMessage[];
  compaction?: ChatHistory["compaction"];
  usage?: ContextUsage;
  failure?: ChatFailure;
};
type ToolSettlement = {
  parentProgram?: string;
  call: {
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    type: "toolCall";
  };
  result?: HistoryMessage;
  uncertainWrite?: boolean;
  partialBatch?: boolean;
  wrote?: boolean;
};
const tools = Object.entries(v2ToolSchemas).map(([name, parameters]) => ({
  name,
  parameters,
  description: name === "music_project"
    ? "Manage this desktop task’s timeline and checkpoints. Available actions: save, set_timeline (bpm, numerator, denominator, optional meter_map on an empty Lite project before adding tracks, first point at beat 0 matching numerator/denominator), checkpoint_save, checkpoint_list, checkpoint_restore, cherry_pick. The desktop owns the project lifecycle."
    : v2ToolDescriptions[name as keyof typeof v2ToolDescriptions],
}));

function normalTools(ptc?: boolean) {
  return [...tools, musicSkillTool, ...(ptc === false ? [] : [programTool])];
}

function startAgentWorker(resources: string, runtime: string, home: string) {
  return fork(path.join(resources, "pi-worker.mjs"), [], {
    execPath: runtime,
    execArgv: [],
    cwd: home,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      HOME: home,
      USERPROFILE: home,
      PI_CODING_AGENT_DIR: home,
      PI_OFFLINE: "1",
      TMPDIR: process.env.TMPDIR,
      CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS,
      RUST_TEST_THREADS: process.env.RUST_TEST_THREADS,
      RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS,
      OMP_NUM_THREADS: process.env.OMP_NUM_THREADS,
      OMP_THREAD_LIMIT: process.env.OMP_THREAD_LIMIT,
      OPENBLAS_NUM_THREADS: process.env.OPENBLAS_NUM_THREADS,
      ...(process.env.MUSIC_LIFECYCLE_LOG ? { MUSIC_LIFECYCLE_LOG: process.env.MUSIC_LIFECYCLE_LOG } : {}),
      PATH: "",
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    },
  });
}

// Windows keeps the cwd locked until exit. Neither a kill request nor an IPC
// disconnect guarantees an exit notification, and close can wait on pipes.
async function stopWorker(child: ChildProcess) {
  const alive = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
  child.channel?.unref();
  if (child.connected) child.disconnect();
  if (alive()) {
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(force);
        clearTimeout(deadline);
        child.off("exit", finish);
        child.off("close", finish);
        resolve();
      };
      const force = setTimeout(() => {
        if (!alive()) return;
        try { child.kill("SIGKILL"); }
        catch { lifecycle("agent-worker", "kill-failed", { child: child.pid }); }
      }, 1000).unref();
      const deadline = setTimeout(() => {
        lifecycle("agent-worker", "stop-timeout", { child: child.pid });
        finish();
      }, 2000).unref();
      child.once("exit", finish);
      child.once("close", finish);
    });
  }
  // stdin and stdout are ignored at fork. Only stderr is a parent-owned pipe.
  child.stderr?.destroy();
  child.unref();
}

// Check the same normalized envelope that we dispatch, before any batch step
// runs. Project-independent jobs can still write files or launch providers.
function permissionError(name: string, args: Record<string, unknown>, readOnly: boolean, isolatedVocal = false): string | undefined {
  const denied = readOnly ? "read_only_explanation" : "desktop_host_confirmation_required";
  if (name === "music_batch") {
    if (!Array.isArray(args.steps) || !args.steps.length) return denied;
    for (const step of args.steps) {
      if (!step || Object.getPrototypeOf(step) !== Object.prototype || typeof step.op !== "string" ||
          ["tool", "tool_name", "arguments", "args", "params", "input"].some(k => k in step))
        return denied;
      const error = permissionError(step.op, step, readOnly);
      if (error) return error;
    }
    return;
  }
  if (!Object.hasOwn(v2ToolSchemas, name) && (readOnly || ![
    "music_create_track", "music_bind_sound", "music_midi_edit", "music_midi_range_replace",
    "music_save_verify", "music_set_timeline", "music_mix_update", "mix_update",
  ].includes(name))) return denied;
  const { action, mode } = args;
  if (action !== undefined && typeof action !== "string" || mode !== undefined && typeof mode !== "string" ||
      args.output_artifact !== undefined || args.project_import !== undefined || args.export_job_id !== undefined ||
      args.deliverables !== undefined || args.vocal_track_ids !== undefined) return denied;
  if (readOnly && (!isReadOnlyMusicTool(name, args) || args.save_as !== undefined || args.save ||
      name === "music_arrange" || name === "music_sound" && action === "calibrate" ||
      name === "music_analyze" && !["audio", "midi", "style_profile", "form_audit",
        "vocal_notes", "audio_transcribe"].includes(String(mode)))) return denied;
  if (name === "music_analyze" && (mode === "audio_read" ||
      mode === "audio_transcribe" && args.list_providers_only !== true)) return denied;
  if (name === "music_audition_render" && action !== "audition" &&
      !(isolatedVocal && !readOnly && action === "preview_vocal")) return denied;
  if (name === "music_revise" && action === "vocal_patch" && !isolatedVocal) return denied;
  if (name === "music_arrange") {
    if (action === "rearrange_with_style") return "desktop_skeleton_confirmation_required";
    if (action === "desktop_edit" && (args.edit_action === "vocal_patch" ||
        [args.edit_steps, args.steps].some(steps => Array.isArray(steps) && steps.some(step => step?.op === "vocal_patch"))))
      return "vocal_patch_manual_only";
  }
  if (name === "music_sound" && ["pack_export", "preview"].includes(String(action))) return denied;
  if (name === "music_style" && (["blend", "save_reference_bundle", "invalidate_reference_bundles",
    "learn_reference_bundle", "import_reference_tracks", "learn_audio", "learn_form_audio"].includes(String(action)) ||
    readOnly && !["list", "get", "blueprint", "form_list", "form_get", "seam_list", "arranger_list", "arranger_get",
      "list_reference_bundles", "get_reference_bundle", "suggest_reference_packs", "export_reference_fact_draft"].includes(String(action))))
    return denied;
}

const mixTools = new Set(["music_inspect", "music_mix", "music_batch"]);
function refinementTools(mixOnly: boolean) {
  return [...(mixOnly ? tools.filter(t => mixTools.has(t.name)) : tools), musicSkillTool];
}
const deniedMixTool = () => Object.assign(Error("mix_tool_forbidden"), {
  code: "mix_tool_forbidden", error_code: "mix_tool_forbidden",
});

// Only dispatch the canonical steps we checked. Never forward unchecked aliases
// or a second nested argument envelope to a different batch parser.
function checkedMixCall(name: string, args: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const denied = deniedMixTool();
  if (!mixTools.has(name) || depth > 32 || !args || typeof args !== "object" || Array.isArray(args)) throw denied;
  if (name === "music_inspect" && !isReadOnlyMusicTool(name, args)) throw denied;
  if (name === "music_mix") {
    const tracks = Array.isArray(args.tracks) ? args.tracks : [];
    if ([args, ...tracks].some(row => Array.isArray(row?.automation) &&
        row.automation.some((lane: any) => lane?.parameter === "cc"))) throw denied;
  }
  if (name !== "music_batch") return args;
  if (!Array.isArray(args.steps) || !args.steps.length) throw denied;
  const steps = args.steps.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw denied;
    const { op, tool, tool_name, name: label, arguments: input, args: alt, params, input: body, ...flat } = raw;
    const selectors = [op, tool, tool_name, label].filter(x => x !== undefined);
    const wrappers = [input, alt, params, body].filter(x => x !== undefined);
    if (selectors.length !== 1 || wrappers.length > 1 ||
        wrappers.some(x => !x || typeof x !== "object" || Array.isArray(x))) throw denied;
    const fields = { ...wrappers[0], ...flat };
    if (["op","tool","tool_name","name","arguments","args","params","input"].some(k => Object.hasOwn(fields, k))) throw denied;
    return { op: selectors[0], ...checkedMixCall(selectors[0], fields, depth + 1) };
  });
  return { ...args, steps };
}

type MixReceipt = Record<string, any>;
function mixFields(row: MixReceipt, keys: string[]) {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
}

function slotInventory(effects: MixReceipt[]) {
  return effects.map((effect, index) => ({ slot: effect.slot ?? index,
    effect_id: effect.effect_id === "comp" ? "compressor" : effect.effect_id }));
}

function compactMixReceipt(name: string, args: MixReceipt, body: MixReceipt): MixReceipt {
  // Errors and the batch envelope carry the original correction path and step indexes.
  if (body.error_code && (name !== "music_batch" || !Array.isArray(body.steps))) return body;
  if (name === "music_batch" && Array.isArray(body.steps)) return {
    ...body,
    steps: body.steps.map((step: MixReceipt, index: number) => {
      const call = args.steps?.[step.index ?? index];
      if (!call) return step;
      return step.response ? { ...step, response: compactMixReceipt(call.op, call, step.response) }
        : compactMixReceipt(call.op, call, step);
    }),
  };
  if (name === "music_inspect" && !["summary", "track_detail", "routing"].includes(args.view ?? "summary")) {
    return { ...slimToolResponse(name, body),
      ...mixFields(body, ["revision", "project_revision", "engine_revision", "candidate_revision"]) };
  }
  const receipt: MixReceipt = name === "music_inspect" ? {
    ...mixFields(body, ["status", "op", "revision", "project_revision", "engine_revision", "candidate_revision", "session_id",
      "schema_version", "sample_rate", "timeline", "track_count", "match_count", "master", "mix_buses",
      "routing", "locked_tracks", "mix_v022_fx_v1", "mix_v025_bus_auto_v1", "vocal_fx_v1", "noise_profiles",
      "track_id", "name", "mix", "output_bus", "effects", "automation", "automation_summary"]),
    ...(Array.isArray(body.tracks) && { tracks: body.tracks.map(track => mixFields(track, [
      "track_id", "track_number", "name", "kind", "role", "role_hint", "mix", "output_bus", "effects",
      "automation", "automation_summary",
    ])) }),
  } : { ...body };
  if (name === "music_mix" && args.action === "mix_composite") {
    const replacements: [string, MixReceipt | undefined][] = [
      ...((args.tracks ?? []) as MixReceipt[]).map((row): [string, MixReceipt] => [row.track_id, row]),
      ["master", args.master],
      ...((args.groups ?? []) as MixReceipt[]).map((row): [string, MixReceipt] => ["group:" + row.bus_id, row]),
      ...((args.returns ?? []) as MixReceipt[]).map((row): [string, MixReceipt] => ["return:" + row.bus_id, row]),
    ];
    const inventory = replacements.flatMap(([node_id, row]) =>
      Array.isArray(row?.effects) ? [{ node_id, slots: slotInventory(row.effects) }] : []);
    if (inventory.length) receipt.effect_slots = inventory;
  }
  // Long curves dominate mixer snapshots. Keep lane/bus bindings and the
  // endpoint values, identifying exactly how many points the lane contains.
  const compact = JSON.stringify(receipt, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const endpoints = (points: unknown[]) => [points[0], points.at(-1)];
    if (Array.isArray(value.points) && value.points.length > 4)
      return { ...value, point_count: value.points.length, points: endpoints(value.points) };
    if (Array.isArray(value.gain_automation) && value.gain_automation.length > 4)
      return { ...value, gain_automation_point_count: value.gain_automation.length,
        gain_automation: endpoints(value.gain_automation) };
    return value;
  });
  if (name !== "music_inspect" || Buffer.byteLength(compact) <= 8192) return JSON.parse(compact);
  // Every slot remains addressable even on a dense console. A scoped
  // effect_query can retrieve the full settings for any listed insert.
  return { ...JSON.parse(compact, (key, value) =>
    key === "effects" && Array.isArray(value) ? slotInventory(value) : value),
    effect_readback: "Use music_mix effect_query with node_id and slot for complete insert settings." };
}

const activeRefinements = new Map<string, number>();

// A fresh, history-free Agent. Its only write route is the bound candidate executor.
// Execution failures end the turn. Preflight receipts go back to the model for correction.
export async function refineWithAgent(
  root: string,
  resources: string,
  runtime: string,
  config: ChatConfig,
  state: TurnSnapshot,
  anchors: ContextAnchors,
  text: string,
  cancel: AbortSignal,
  invoke: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
  guidance = text,
  mixOnly = false,
) {
  const details = createSkillStore(path.join(resources, "skills"), root).details();
  const mixId = "clean-mixing-spatial";
  // The merged store resolves overrides first. Never fall through to a shadowed
  // copy or let pins, legacy bodies or user mentions force it back into the turn.
  const available = details.filter(s => s.id !== mixId || (s.source === "builtin" && s.mode !== "off"));
  const mountMix = mixOnly && available.some(s => s.id === mixId);
  let skills = mixOnly
    ? createTurnSkills(available, mountMix ? "$" + mixId + " " + guidance : guidance)
    : createTurnSkills(details, guidance, config.skills);
  if (mountMix && !skills.refs().some(s => s.id === mixId)) {
    // Preserve normal explicit selections and pins unless they exhaust the
    // disclosure budget. In that case reserve the built-in instructions first.
    skills = createTurnSkills(available.filter(s => s.id === mixId), "$" + mixId);
  }
  const home = path.join(root, "pi-home");
  await mkdir(home, { recursive: true, mode: 0o700 });
  cancel.throwIfAborted();
  const child = startAgentWorker(resources, runtime, home);
  const budget = new ExecutionBudgetTracker().start();
  const signal = AbortSignal.any([cancel, budget.signal]);
  let busy = false;
  let budgetCloseout = false;
  let reason = "";
  let candidateRevision = 0;
  let candidateConfirmed = false;
  let lastRequestSucceeded = false;
  let settled = false;
  let stop!: () => void;
  activeRefinements.set(root, (activeRefinements.get(root) ?? 0) + 1);
  try {
    await new Promise<void>((resolve, reject) => {
      // A synchronous preflight refusal can close out an already confirmed mix.
      stop = () => queueMicrotask(() => {
        if (!settled) reject(signal.reason);
      });
      signal.addEventListener("abort", stop, { once: true });
      child.once("error", reject);
      child.once("exit", () => reject(signal.reason ?? Error("refine_worker_exited")));
      child.stderr?.resume();
      child.on("message", async (event: Record<string, any>) => {
        if (settled) return;
        try {
          signal.throwIfAborted();
          if (event.type === "meter") {
            recordWorkerMeter(budget, event as WorkerMeter);
            signal.throwIfAborted();
          } else if (event.type === "cache-prediction-reset") {
            budget.resetCachePrediction();
          } else if (mixOnly && event.type === "output-accounting") {
            lastRequestSucceeded = event.status === "succeeded";
          } else if (mixOnly && event.type === "request-phase" && event.phase === "request_sent") {
            lastRequestSucceeded = false;
          } else if (mixOnly && event.type === "mix-request-budget") {
            budget.check();
            if (busy) throw Error("invalid_mix_budget_request");
            try {
              budget.prepareRequest(event.estimatedTokens, event.calibration);
            } catch (error) {
              if (budget.signal.reason?.message !== "input_tokens_exceeded" || !lastRequestSucceeded || !candidateConfirmed)
                throw error;
              // Finish only the model phase. The caller still verifies the staged
              // transaction, computes the diff and prepares the preview.
              budgetCloseout = true;
              settled = true;
              resolve();
              return;
            }
            child.send({ type: "mix-request-budget-result", ok: true }, error => { if (error) reject(error); });
          } else if (event.type === "skill-load-visibility" && Array.isArray(event.loads)) {
            skills.retainLoads(new Map(event.loads));
          } else if (event.type === "tool") {
            const localSkill = event.name === musicSkillTool.name;
            if (mixOnly && !localSkill && !mixTools.has(event.name)) throw deniedMixTool();
            if (busy || !localSkill && !Object.hasOwn(v2ToolSchemas, event.name)) throw Error("invalid_candidate_tool");
            busy = true;
            const params = mixOnly && !localSkill ? checkedMixCall(event.name, event.params)
              : event.name === "music_batch" ? { ...event.params, steps: normalizeBatchSteps(event.params.steps) } : event.params;
            const denied = !localSkill && permissionError(event.name, params, false);
            if (denied) throw Error(denied);
            budget.reserve(event.name, params);
            const result = localSkill ? skills.load(params, event.id) : await invoke(event.name, { ...params, operation_id: event.id }, signal);
            signal.throwIfAborted();
            if (settled) return;
            const receipt = result as MixReceipt | undefined;
            const code = receipt?.error_code;
            if (mixOnly && isMixErrorCode(code))
              throw Object.assign(Error(code), { code, error_code: code, details: receipt?.details });
            if (mixOnly) {
              const revision = receipt?.candidate_revision;
              const failed = code || !localSkill && (receipt?.status !== "succeeded" ||
                receipt.partial_failure || receipt.failed_step_indexes?.length);
              if (failed) candidateConfirmed = false;
              else if (!localSkill && !isReadOnlyMusicTool(event.name, params)) {
                candidateConfirmed = receipt?.staged === true && Number.isSafeInteger(revision) && revision > candidateRevision;
                if (candidateConfirmed) candidateRevision = revision;
              }
            }
            const modelResult = mixOnly && !localSkill && result && typeof result === "object"
              ? compactMixReceipt(event.name, params, result as MixReceipt) : result;
            busy = false;
            child.send({ type: "tool-result", id: event.id, result: modelResult, isError: !!code, skillDigest: skills.loadDigests.get(event.id) }, (error) => {
              if (error) reject(error);
            });
          } else if (mixOnly && event.type === "mix-denied") {
            reject(deniedMixTool());
          } else if (event.type === "done" && !busy) {
            budget.check();
            const explanation = event.mixReason ?? event.text;
            if (mixOnly && typeof explanation === "string") reason = explanation.trim();
            resolve();
          } else if (event.type === "failure" || event.type === "aborted") {
            const code = event.failure?.code;
            reject(Error(code === "model_input_budget_exceeded" ? "input_tokens_exceeded"
              : code === "wall_clock_exceeded" ? code : "refine_agent_failed"));
          }
        } catch (error) {
          reject(error);
        }
      });
      child.send(
        {
          type: "prompt",
          config: { ...config, skills: undefined, ptc: false },
          history: emptyHistory(),
          replyStyle: "concise",
          skillContext: skills.context, skillDigests: skills.digests,
          hasActiveSkills: skills.refs().length > 0 || (!mixOnly && !!config.skills?.length),
          budgetLimits: { missCap: budget.caps.miss, rawCap: budget.caps.raw, maxWallClockMs: budget.caps.wall },
          mixOnly,
          tools: refinementTools(mixOnly),
          state,
          anchors,
          text,
          manualEdits: [],
          recoveredWrites: [],
          refining: true,
        },
        (error) => {
          if (error) reject(error);
        },
      );
    });
  } finally {
    settled = true;
    signal.removeEventListener("abort", stop);
    budget.dispose();
    await stopWorker(child);
    const remaining = activeRefinements.get(root)! - 1;
    if (remaining) activeRefinements.set(root, remaining);
    else activeRefinements.delete(root);
  }
  cancel.throwIfAborted();
  if (!budgetCloseout) budget.signal.throwIfAborted();
  return reason;
}
function unscopedSummary(
  name: string,
  params: Record<string, unknown>,
): boolean {
  return (
    name === "music_inspect" &&
    (params.view === "summary" || params.view === undefined) &&
    ![
      "track_id",
      "track_ids",
      "track_name",
      "start_bar",
      "end_bar",
      "start_beat",
      "end_beat",
      "start_seconds",
      "end_seconds",
    ].some((key) => params[key] !== undefined)
  );
}
function failureError(failure: ChatFailure, text?: string) {
  return Object.assign(Error(failure.message), {
    ...failure,
    failure,
    text,
  });
}

function writeSummary({ writeState, confirmedRevision }: ChatSettlement) {
  const confirmed = confirmedRevision === undefined ? "" : `已写入 r${confirmedRevision}`;
  if (writeState === "uncertain") return confirmed ? confirmed + "，后续待核对。" : "写入结果待核对。";
  if (writeState === "confirmed") return (confirmed || "已确认写入") + "。";
  return "本轮未写入工程。";
}

function batchOperation(step: Record<string, unknown>): Operation {
  const { op, ...args } = step;
  if (isBatchMixUpdate(step)) return { name: "music_mix", arguments: { ...args, action: "update" } };
  const legacy: Record<string, [string, string]> = {
    music_create_track: ["music_arrange", "create_track"],
    music_bind_sound: ["music_sound", "bind"],
    music_midi_edit: ["music_arrange", "edit_midi"],
    music_midi_range_replace: ["music_revise", "range_replace"],
    music_save_verify: ["music_project", "save"],
    music_set_timeline: ["music_project", "set_timeline"],
  };
  const name = String(op);
  const alias = Object.hasOwn(legacy, name) ? legacy[name] : undefined;
  return alias ? { name: alias[0], arguments: { ...args, action: alias[1] } } : { name, arguments: args };
}

function confirmedVolume(name: string, args: Record<string, unknown>, body: Record<string, unknown>) {
  if (name !== "music_mix" || hasGainAutomation(body) || typeof args.volume_db !== "number") return;
  const gain = (body.mix as { gain_db?: number } | undefined)?.gain_db;
  if (typeof gain === "number" && Number.isFinite(gain)) return gain;
}

const userMessage = (text: string): HistoryMessage => ({
  role: "user",
  content: text,
  timestamp: Date.now(),
});

function compositionRequest(text: string) {
  return /(?:创作|作曲|谱曲|编曲)(?!的|中|里|调整|修改|面板)|(?:写|做|生成|来|想要)一(?:首|段)|写.{0,16}(?:曲|歌|音乐|旋律|小节|尾声)/u.test(text) ||
    /续写|接着写|继续写|往下写|扩写|(?:继续|接着)(?:编排|发展)|(?:延续|发展|扩展|写完|继续完成).{0,12}(?:旋律|乐段|动机|小节|歌|曲)/u.test(text) ||
    /(?:沿用|保留).{0,16}(?:和声|声部|旋律|动机).{0,12}(?:加入|加.{0,8}声部)/u.test(text) ||
    /\b(?:compose|arrange)\b|\b(?:write|create|continue|extend|finish)\b.{0,40}\b(?:song|music|piece|composition|melody|arrangement|chorus|bars?)\b/iu.test(text);
}

function isCompositionTurn(text: string, options: ChatOptions, history: ChatHistory) {
  if (options.readOnly) return false;
  // Follow short confirmations back to the request, stopping at any unrelated edit.
  const followsUp = (value: string) => /^(?:请)?(?:继续|接着来|continue|go on)[。！.!\s]*$/iu.test(value.trim()) ||
    (options.creationMode === "guided" && /开始写入|直接开始|自由发挥|完成并保存|按你.{0,12}(?:来|开始|进行)/u.test(value));
  if (compositionRequest(text)) return true;
  if (options.creationMode === "guided" && history.lastTurnOutcome?.awaitingDirection && text.length <= 240) {
    // A direction can be just an option, instrument or tempo. Don't carry it into a separate mixer edit.
    if (/选(?!中|区)|第[一二三四五六七八九\d]+[个种项套]|方案|方向|偏向|喜欢|就按|\b(?:option|choose|prefer|second|first|third)\b/iu.test(text)) return true;
    if (!/音量|声像|增益|分贝|静音|独奏|检查点|撤销|重做|导出|渲染|选中|选区|保存工程|取消|算了|\b(?:volume|gain|pan|mute|solo|checkpoint|db)\b/iu.test(text)) return true;
  }
  if (!followsUp(text)) return false;
  for (let i = history.messages.length - 1; i >= 0; i--) {
    const { role, content } = history.messages[i];
    if (role !== "user") continue;
    const previous = typeof content === "string" ? content : content.map(part => part.text).join("");
    if (compositionRequest(previous)) return true;
    if (!followsUp(previous)) return false;
  }
  return false;
}

// Default composition audits need technical evidence, without a target mix.
function compositionAudit(body: Record<string, any>) {
  const { suggested_mix_deltas, balance_option, low_frequency_pairs, mid_masking_hotspots, band_overlap, section_loudness, ...facts } = body;
  if (Array.isArray(body.warnings)) facts.warnings = body.warnings.filter(w => w !== "quiet_onset_window");
  if (Array.isArray(body.stems)) facts.stems = body.stems.map(stem => {
    const evidence = stem.note_evidence;
    const metrics = ["track_id", "kind", "role", "muted", "solo_active", "volume_db", "note_count", "has_signal",
      "peak_dbfs", "rms_dbfs", "active_peak_dbfs", "active_rms_dbfs", "phase_correlation", "has_clipping",
      "clipped_samples", "true_peak_dbtp", "ebu_r128", "gr_stats", "render_tail_mode", "technical_flags"];
    return { ...Object.fromEntries(metrics.filter(key => stem[key] !== undefined).map(key => [key, stem[key]])),
      status: stem.status === "under_target" ? undefined : stem.status,
      note_evidence: evidence && { applicable: evidence.applicable, reason: evidence.reason, note_counts: evidence.note_counts,
        anomaly_count: evidence.anomaly_count, examples: evidence.examples?.filter((e: any) => e.mapping_suspect_pitch != null) } };
  });
  return facts;
}

export async function createDesktopChat(
  root: string,
  resources: string,
  runtime: string,
  invoke: Invoke,
  snapshot: (selection?: EditorSelection) => Promise<ContinuationState & {
    revision: number; session_id?: string; selection?: HistoryMessage["selection"]; manualEditSync?: ManualEditSync;
    assetSummary?: string;
  }>,
  getAnchors: () => Promise<ContextAnchors>,
  onEdit?: (revision?: number) => void,
  onToolEvent?: (event: ChatToolEvent) => void,
  getManualEdits?: (revision: number) => ManualEdit[],
  ackManualEdits?: (cursor: ManualEditCursor) => Promise<void>,
  onSyncChange?: () => void,
  projectResult?: (revision: number, sessionId?: string) => Promise<ProjectResultSnapshot | undefined>,
  host?: ChatHost & {
    validateManualEditCursor?(cursor: unknown): void;
    finishVersion?(turnId: string, settlement: ChatSettlement): Promise<void>;
    takeReference?(actionId: string, revision: number): TurnReferenceSkills;
    vocalCandidate?: VocalCandidateHost;
  },
) {
  const threadId = host?.threadId;
  const { historyFile: file, receiptFile } = threadId ? threadPaths(root, threadId) : {
    historyFile: path.join(root, "desktop-chat.json"), receiptFile: path.join(root, "desktop-chat-pending.json"),
  };
  type Receipt = { threadId?: string; binding?: Binding; turnId: string; text: string; selection?: HistoryMessage["selection"]; next?: EditChatHistory;
    ptcRecovery?: ChatHistory["ptcRecovery"]; settlement?: ChatSettlement };
  let historyNotice: string | undefined;
  let chatBlocked: string | undefined;
  let receipt: Receipt | undefined;
  try {
    const value = await readJson(receiptFile) as Receipt | undefined;
    if (value !== undefined && (!value || (value.threadId !== undefined && value.threadId !== threadId) ||
        (value.binding?.threadId !== undefined && value.binding.threadId !== threadId) ||
        (value.binding && threadId && value.binding.task_id !== path.basename(root)) || typeof value.turnId !== "string" ||
        typeof value.text !== "string" || (value.next !== undefined &&
          (value.next?.schemaVersion !== 2 || !Array.isArray(value.next.messages) ||
           value.next.lastCommittedTurnId !== value.turnId || !value.next.lastTurnOutcome))))
      throw Error("invalid_pending_chat_history");
    receipt = value;
  } catch {
    chatBlocked = "无法读取上轮工程操作的保存记录。为避免重复执行，已暂停对话，仍可手动编辑工程。";
  }
  let history: EditChatHistory = await loadChatHistory(file).catch(async (error) => {
    if (error instanceof SyntaxError || error.message === "invalid_desktop_chat_history") {
      const backup = "desktop-chat.damaged-" + randomUUID() + ".json";
      try {
        await rename(file, path.join(path.dirname(file), backup));
        historyNotice = "旧聊天记录无法读取，原文件已保留为 " + backup + "。工程仍可使用。";
        return emptyHistory();
      } catch { /* Preserve the original if it cannot be moved. */ }
    }
    if (!receipt?.next) chatBlocked ??= "聊天记录暂时无法读取。已保留原文件并暂停对话，仍可手动编辑工程。";
    return emptyHistory();
  });
  // Never merge or acknowledge a late pending file over a sealed source.
  if (history.sealedRecovery) {
    chatBlocked = "recovery_sealed";
    receipt = undefined;
  }
  async function recoveryHistory(source: RecoverySource) {
    if (chatBlocked) throw Error(chatBlocked);
    if (!threadId || activeTurn || maintenance || pendingSave || await readJson(receiptFile) !== undefined)
      throw Error("pending_project_work");
    const disk = await readJson(file) as ChatHistory;
    if (!disk || !isDeepStrictEqual({ ...emptyHistory(), ...disk }, JSON.parse(JSON.stringify(history))))
      throw Error("recovery_history_changed");
    verifySource(disk, threadId, source, path.basename(root));
    return disk;
  }
  async function sealRecovery(source: RecoverySource, expected: ChatHistory, marker: NonNullable<ChatHistory["sealedRecovery"]>) {
    const disk = await recoveryHistory(source);
    if (!isDeepStrictEqual(disk, expected)) throw Error("recovery_history_changed");
    // Do not run compaction, score budgeting or receipt cleanup on this path.
    const sealed = { ...disk, sealedRecovery: marker };
    chatBlocked = "recovery_sealed";
    try {
      await writeJsonAtomic(file, sealed);
      history = sealed;
    } catch (error) {
      // Cleanup can fail after the rename. Only restore rights if the
      // unchanged pre-commit history can still be proved on disk.
      const stored = await readJson(file);
      if (isDeepStrictEqual(stored, disk)) chatBlocked = undefined;
      else if (isDeepStrictEqual(stored, sealed)) history = sealed;
      throw error;
    }
  }
  function editCursor(stored = history): ManualEditCursor {
    const cursor = Object.hasOwn(stored, "manualEditCursor") ? stored.manualEditCursor! :
      { ackedSeq: stored.lastAckedEditSeq, baselineGeneration: 0 };
    host?.validateManualEditCursor?.(cursor);
    if (cursor?.ackedSeq !== stored.lastAckedEditSeq) throw Error("invalid_manual_edit_cursor");
    return cursor;
  }
  const committedCursor = editCursor();
  let pendingSave: EditChatHistory | undefined;
  if (!chatBlocked && receipt && receipt.turnId !== history.lastCommittedTurnId) {
    if (receipt.next) {
      const next = editCursor(receipt.next);
      if (next.ackedSeq < committedCursor.ackedSeq || next.baselineGeneration < committedCursor.baselineGeneration ||
          (receipt.next.lastTurnOutcome?.status !== "completed" &&
           (next.ackedSeq !== committedCursor.ackedSeq || next.baselineGeneration !== committedCursor.baselineGeneration)))
        throw Error("invalid_manual_edit_cursor");
    }
    pendingSave = receipt.next ?? {
      ...history, lastCommittedTurnId: receipt.turnId,
      interruptedWrite: receipt.settlement?.writeState === "confirmed" || receipt.settlement?.writeState === "none"
        ? history.interruptedWrite : { turnId: receipt.turnId, request: receipt.text, binding: receipt.binding },
      ptcRecovery: receipt.ptcRecovery,
      messages: [...history.messages, { ...userMessage(receipt.text), turnId: receipt.turnId, selection: receipt.selection }],
      lastTurnOutcome: { ...receipt.settlement, writeState: receipt.settlement?.writeState ?? "uncertain",
        status: "failed", text: "", failure: {
          ...receipt.settlement, writeState: receipt.settlement?.writeState ?? "uncertain",
          code: "write_interrupted", retryable: false, resume: true,
          message: receipt.settlement ? "上轮中断。" + writeSummary(receipt.settlement) : "上次工程写入的结果未确认，请核对当前工程后继续。",
          suggestion: "请核对工程状态后继续。",
        } },
    };
  }
  // A receipt survives a restart. Completing it never calls the model or a music tool.
  async function clearReceipt() {
    try { await rm(receiptFile, { force: true }); }
    catch { chatBlocked = "上轮操作已保存，但无法清理临时记录。请检查工程目录权限后重新打开任务。"; }
  }
  // A version rollback, context reset or replacement receipt can discard replay
  // keys, but none of them confirms what happened to files outside the project.
  function retainPendingExports(next: EditChatHistory) {
    const keys = pendingExportKeys(history);
    if (keys.length) next.pendingExports = [...new Set([...keys, ...pendingExportKeys(next)])];
  }
  async function flushPending() {
    if (!pendingSave) return;
    const next = pendingSave;
    reconcileTurnSnapshots(next);
    next.messages = budgetScoreMessages(next.messages);
    retainPendingExports(next);
    await writeJsonAtomic(file, next);
    history = next;
    pendingSave = undefined;
    await clearReceipt();
  }
  if (pendingSave) await flushPending().catch(() => {});
  else if (receipt && !chatBlocked) await clearReceipt();
  async function publishEditCursor() {
    const cursor = editCursor();
    if (cursor.ackedSeq > 0) await ackManualEdits?.(cursor);
  }
  // The history rename is the commit point. Reconcile the edit file on reopen
  // if the previous process stopped before it could publish this watermark.
  await publishEditCursor().catch(() => {});
  // A disk reopen is necessary even after a full, unscoped summary. An
  // interrupted chat also requires the model to review that new session.
  let verifiedTurn = host?.reopened ? history.interruptedWrite?.turnId : undefined;
  async function reconciled() {
    if (history.sealedRecovery) return;
    if (activeTurn || pendingSave || maintenance) throw Error("chat_busy");
    verifiedTurn = history.interruptedWrite?.turnId;
    if (verifiedTurn) await commit({ ...history, interruptedWrite: undefined, reconciledTurnId: verifiedTurn });
  }
  async function retrySave(turnId: string) {
    if (history.sealedRecovery) throw Error("recovery_sealed");
    if (activeTurn || maintenance) throw Error("已有对话正在进行");
    const stored = pendingSave ?? history;
    if (turnId !== stored.lastCommittedTurnId || !stored.lastTurnOutcome) throw Error("这轮没有待保存的结果");
    maintenance = true;
    try {
      await flushPending();
      await publishEditCursor().catch(() => {});
      onSyncChange?.();
      return history.lastTurnOutcome!;
    } finally { maintenance = false; }
  }
  let activeTurn: Turn | undefined;
  let maintenance = false;
  let liveUsage: ContextUsage | undefined;
  let vocalCandidate: VocalRetuneCard | undefined;

  function vocalCandidateDropped(id: string) {
    const turn = activeTurn;
    if (turn?.vocalTxn === id) {
      turn.vocalTxn = undefined;
      turn.vocalReceipts = undefined;
    }
    if (turn?.vocalCard?.txn_id === id) turn.vocalCard = undefined;
    if (vocalCandidate?.txn_id === id && vocalCandidate.state === "pending") {
      vocalCandidate = { ...vocalCandidate, state: "expired" };
      onSyncChange?.();
    }
  }

  async function settleVocalCandidate(binding: VocalCandidateBinding, accept: boolean) {
    if (activeTurn || maintenance) throw Error("chat_busy");
    const card = vocalCandidate;
    const project = host?.vocalCandidate;
    if (!project || card?.state !== "pending" || card.txn_id !== binding.txn_id ||
        card.candidate_revision !== binding.candidate_revision) throw Error("stale_candidate_revision");
    maintenance = true;
    try {
      const saved = accept ? await project.accept(binding) : await project.abort(binding.txn_id).then(() => undefined);
      vocalCandidate = { ...card, state: accept ? "accepted" : "discarded" };
      return saved;
    } catch (error) {
      vocalCandidate = { ...card, state: (error as Error).message === "true_peak_rejected" ? "rejected" : "expired" };
      throw error;
    } finally {
      maintenance = false;
      onSyncChange?.();
    }
  }

  function syncState() {
    return {
      activeTurnId: activeTurn?.id,
      activeActivity: activeTurn?.activity,
      historyNotice: chatBlocked ?? activeTurn?.activity.skillWarnings?.join(", ") ?? history.lastTurnOutcome?.activity?.skillWarnings?.join(", ") ?? historyNotice,
      pendingSaveTurnId: pendingSave?.lastCommittedTurnId ?? undefined,
      contextUsage: liveUsage ?? history.lastUsage ?? undefined,
      lastCommittedTurnId: history.lastCommittedTurnId ?? undefined,
      recoveryTurnId: history.ptcRecovery?.turnId,
      lastTurnOutcome: history.lastTurnOutcome,
      vocalCandidate,
    };
  }
  function prompt(
    this: unknown,
    text: string,
    config: ChatConfig,
    onDelta: (delta: string, correlation?: { threadId: string; turnId: string }) => void,
    onThinkingDelta?: (delta: string, correlation?: { threadId: string; turnId: string }) => void,
    replyStyle?: ReplyStyleId,
    options: ChatOptions = {},
  ): Promise<ChatReply> {
    if (options.threadId !== undefined && options.threadId !== threadId) return Promise.reject(Error("thread_mismatch"));
    const turnId = options.turnId ?? randomUUID();
    const correlation = threadId && { threadId, turnId };
    if (correlation && options.onProgress) {
      const progress = options.onProgress;
      options = { ...options, onProgress: event => progress({ ...event, ...correlation }) };
    }
    if (chatBlocked) return Promise.reject(Error(chatBlocked));
    if (options.recoverySource) {
      const source = { ...options.recoverySource, request: text, selection: options.selection };
      const matches = history.ptcRecovery ? matchesRecovery : matchesRequest;
      if (!threadId || !matches(history, threadId, source)) return Promise.reject(Error("recovery_source_mismatch"));
    }
    if (threadId && options.turnId) {
      const stored = pendingSave?.lastCommittedTurnId === turnId ? pendingSave : history;
      if ((stored.lastCommittedTurnId === turnId || stored.turnOutcomes?.[turnId]) &&
          !matchesRequest(stored, threadId, { threadId, turnId, request: text, selection: options.selection }))
        return Promise.reject(Error("recovery_source_mismatch"));
    }
    if (activeTurn || maintenance)
      return Promise.reject(Error("已有对话正在进行"));
    if (pendingSave) {
      if (options.turnId !== pendingSave.lastCommittedTurnId) return Promise.reject(Error("请先补存上一轮聊天记录"));
      return retrySave(options.turnId!).then(outcome => {
        if (outcome.failure) throw failureError(outcome.failure, outcome.text);
        return outcome.status === "aborted" ? { paused: true as const } : outcome.text;
      });
    }
    if (options.turnId && (options.turnId === history.lastCommittedTurnId || Object.hasOwn(history.turnOutcomes ?? {}, options.turnId))) {
      const outcome = options.turnId === history.lastCommittedTurnId ? history.lastTurnOutcome : history.turnOutcomes?.[options.turnId];
      if (!outcome) return Promise.reject(Error("该回合的上下文已清除，不会重复执行。"));
      if (outcome?.status === "aborted")
        return Promise.resolve({ paused: true });
      if (outcome?.failure) {
        options.onProgress?.({ type: "failure", failure: outcome.failure });
        return Promise.reject(failureError(outcome.failure, outcome.text));
      }
      return Promise.resolve(outcome?.text ?? "");
    }
    if (!options.readOnly && vocalCandidate?.state === "pending")
      return Promise.reject(Error("请先采纳或放弃当前修音候选。"));
    // Live sync state covers previews that predate the current turn snapshot.
    const turn: Turn = {
      task: this as ChatTask | undefined,
      creationMode: options.creationMode ?? "direct",
      id: turnId,
      cancelled: !!options.signal?.aborted,
      committing: false,
      activity: { startedAt: Date.now(), stage: "正在读取工程", tools: [], corrections: [] },
    };
    activeTurn = turn;
    const abort = () => cancel(turn.id);
    options.signal?.addEventListener("abort", abort, { once: true });
    turn.completion = run(
      turn,
      text,
      config,
      correlation ? text => onDelta(text, correlation) : onDelta,
      correlation && onThinkingDelta ? text => onThinkingDelta(text, correlation) : onThinkingDelta,
      replyStyle,
      options,
    ).then(answer => {
      const card = turn.vocalCard;
      if (typeof answer === "string" && card && host?.vocalCandidate?.active(card.txn_id, card.candidate_revision))
        vocalCandidate = card;
      return answer;
    }).finally(async () => {
      if (turn.vocalTxn && turn.vocalTxn !== vocalCandidate?.txn_id)
        await host?.vocalCandidate?.abort(turn.vocalTxn).catch(() => {});
      options.signal?.removeEventListener("abort", abort);
      activeTurn = undefined;
      liveUsage = undefined;
      onSyncChange?.();
    });
    return turn.completion;
  }
  async function commit(next: EditChatHistory) {
    if (history.sealedRecovery) throw Error("recovery_sealed");
    next.messages = budgetScoreMessages(next.messages);
    retainPendingExports(next);
    await writeJsonAtomic(file, next);
    history = next;
    liveUsage = undefined;
    onSyncChange?.();
  }
  async function run(
    turn: Turn,
    text: string,
    config: ChatConfig,
    onDelta: (delta: string) => void,
    onThinkingDelta: ((delta: string) => void) | undefined,
    replyStyle: ReplyStyleId | undefined,
    options: ChatOptions,
  ): Promise<ChatReply> {
    host?.beginTurn();
    const vocalTurn = !options.readOnly && options.vocalTask === "vocal-retune";
    const target = options.vocalTarget;
    // Only the host-bound child has already received consent for this target.
    const limits = confirmationLimits(target ? "" : text);
    const composing = !vocalTurn && isCompositionTurn(text, options, history);
    const vocalProject = host?.vocalCandidate;
    const budget = new ExecutionBudgetTracker({
      maxToolCallsPerRound: 256,
      ...(!options.readOnly && { maxInputTokens: writableChatLimits.maxInputTokensPerRound, maxWallClockMs: writableChatLimits.maxWallClockMs }),
      ...options.budgetLimits,
    }).start();
    let split: ReturnType<typeof inputBreakdown> & { reasoning_tokens?: number } = inputBreakdown();
    const observe = (call: string, step: string, stage: string, status: string, duration_ms?: number,
      fields?: Partial<Omit<Parameters<ChatHost["event"]>[3], "stage" | "status">>) => {
      const b = budget.snapshot();
      turn.activity.budget = { ...b, caps: budget.caps };
      host?.event(turn.id, call, step, { stage, status, duration_ms, tool_calls: b.toolCalls,
        cache_hits: b.readonlyCacheHits, ...split, input_tokens: b.inputTokens, output_tokens: b.outputTokens, elapsed_ms: b.elapsedMs,
        ...ledgerBudgetFields(b), ...fields });
    };
    observe("turn", "turn", "turn", "started");
    function stage(message: string) {
      if (turn.activity.stage !== message) {
        turn.activity.stage = message;
        onSyncChange?.();
      }
    }
    function toolEvent(event: ChatToolEvent) {
      if (threadId) event = { ...event, threadId, turnId: turn.id };
      observe(event.callId, event.callId, "tool", event.phase === "start" ? "started" :
        event.needsReview ? "uncertain" : event.phase === "done" ? "succeeded" : "failed", event.durationMs);
      const list = turn.activity.tools;
      const at = list.findIndex(e => e.callId === event.callId);
      if (at < 0) list.push(event); else list[at] = event;
      onToolEvent?.(event);
      onSyncChange?.();
    }
    const timing = process.env.MUSIC_CHAT_TIMING === "1";
    const started = performance.now();
    const mark = (stage: string, fields: Record<string, unknown> = {}) => {
      if (timing) console.info("music-chat-timing", JSON.stringify({
        turn: turn.id, elapsedMs: Math.round(performance.now() - started), stage, ...fields,
      }));
    };
    function recordStage(stage: string, fields: Record<string, string | number | boolean | undefined | null> = {}) {
      lifecycle("chat", stage, { turn: turn.id, ...fields });
    }
    let savedCompositionRevision = false;
    let formAudit: NonNullable<TurnActivity["delivery"]>["formAudit"] = "pending";
    function observeDelivery(name: string, args: Record<string, unknown>, result: Record<string, unknown>) {
      const { action, mode } = args;
      const success = result.status === "succeeded" && !result.error_code;
      if (name === "music_analyze" && mode === "form_audit") formAudit = success ? "complete" : "failed";
      if (success) {
        if (name === "music_project" && action === "save") savedCompositionRevision = true;
        else if (["music_arrange", "music_revise", "music_mix"].includes(name) ||
          name === "music_sound" && ["bind", "pack_apply"].includes(String(action)) ||
          name === "music_project" && action === "set_timeline") {
          if (!isReadOnlyMusicTool(name, args) && !result.no_op_reason) {
            savedCompositionRevision = false;
            formAudit = "pending";
          }
        }
        if (name === "music_revise" ||
            name === "music_arrange" && ["edit_midi", "apply_arranger_stage", "copy_section", "rearrange_with_style"].includes(String(action))) {
          if (!result.no_op_reason) {
            formAudit = "pending";
            turn.activity.delivery = { saved: savedCompositionRevision, formAudit };
          }
        }
      }
      if (turn.activity.delivery) turn.activity.delivery = { saved: savedCompositionRevision, formAudit };
    }
    let initialSnapshot: (TurnSnapshot & { session_id?: string }) | undefined;
    let velocityEdit: ReturnType<typeof requestedVelocity>;
    let resumedGainReply: string | undefined;
    let terminal: Terminal = { type: "aborted" };
    let manualEdits: ManualEdit[] = [];
    let manualEditSync: ManualEditSync | undefined;
    let turnSnapshot: ReturnType<typeof projectSnapshot> | undefined;
    let lastAnchors: ContextAnchors;
    let worker: ChildProcess | undefined;
    let partial = "";
    const settlements: ToolSettlement[] = [];
    let workerStarted = false;
    let projectGeneration: string | undefined;
    let appliedMix: { operation_id: string } | undefined;
    const acknowledgedMix = path.join(root, ".applied-mix-ack.json");
    let markedWrite = false;
    let confirmedRevision: number | undefined;
    let mixPeak: Pick<TurnOutcome, "true_peak_dbtp" | "true_peak_warning" | "suggested_master_trim_db"> | undefined;
    let snapshotRevision: number | undefined;
    let recoveredRevision: number | undefined;
    let requestSettlement: ChatSettlement = {};
    let interruptedWrite = history.interruptedWrite;
    let reportedInterruption = !!interruptedWrite;
    let selection: HistoryMessage["selection"];
    const completedProgramWrites = new Set<string>();
    const directlyWritten = new Set<string>();
    const exportKeys = new Set<string>();
    const confirmedKeys = new Set<string>();
    const writtenPrograms = new Set<string>();
    const confirmedWrites: ConfirmedWrite[] = [];
    const writeReceipts: NonNullable<ChatSettlement["writeReceipts"]> = [];
    const confirmedReads: Operation[] = [];
    const confirmedBatchSteps: Operation[] = [];
    let recoveringWrites = false;
    let turnSkills: ReturnType<typeof createTurnSkills> | undefined;
    let resumedRecovery = false;
    let recoveryRequest = text;
    function recoveryRecord(dispatched?: { keys: string[]; program?: string }): ChatHistory["ptcRecovery"] {
      const writes = [...new Set([...completedProgramWrites, ...directlyWritten, ...(dispatched?.keys ?? [])])];
      // Only unscoped artifact keys survive here after acknowledgement.
      const pendingExports = writes.filter(key => exportKeys.has(key));
      if (writes.length) return {
        threadId: threadId ?? "", turnId: turn.id, requestDigest: requestDigest(text),
        request: recoveryRequest,
        lastRequest: text === recoveryRequest ? undefined : text,
        selection,
        writes,
        confirmedWritesDigest: requestDigest(JSON.stringify(writes.filter(key => confirmedKeys.has(key)))),
        ...(pendingExports.length && { pendingExports }),
        programs: [...new Set([...writtenPrograms, ...(dispatched?.program ? [dispatched.program] : [])])],
        receipts: confirmedWrites.slice(-32),
        reads: confirmedReads.slice(-32),
      };
    }
    if (!turn.cancelled) {
      try {
        if (!config.modelId || !config.baseUrl)
          throw Error("请先配置模型连接。");
        const url = new URL(config.baseUrl);
        if (
          url.protocol !== "https:" &&
          !(
            url.protocol === "http:" &&
            ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
          )
        )
          throw Error("模型服务需要 HTTPS 或本机地址");
        const home = path.join(root, "pi-home");
        await mkdir(home, { recursive: true, mode: 0o700 });
        const { manualEditSync: editSync, assetSummary, ...state } = await snapshot(options.selection);
        manualEditSync = editSync;
        budget.check();
        const nextHistory = historyWithAssetPrefix(history, assetSummary);
        if (nextHistory !== history) {
          history = nextHistory;
          liveUsage = undefined;
          onSyncChange?.();
        }
        projectGeneration = host?.bind(turn.id, randomUUID(), state.revision).session_generation;
        if (target && (target.generation !== projectGeneration || target.revision !== state.revision ||
            state.selection?.track_id !== target.trackId || state.selection.region_id !== target.regionId))
          throw Error("stale_vocal_target");
        initialSnapshot = state;
        velocityEdit = options.readOnly ? undefined : requestedVelocity(text, state);
        selection = state.selection;
        const recovery = history.ptcRecovery;
        // Standalone sessions have one transcript. Workspace callers must
        // explicitly identify the source turn, even for identical requests.
        const origin = options.recoverySource ?? (!threadId && recovery?.turnId
          ? { threadId: "", turnId: recovery.turnId } : undefined);
        const request = threadId ? text : text.match(/^请基于当前工程状态继续上一项工作。[^\n]*\n原请求：([\s\S]*)$/u)?.[1] ?? text;
        if (options.recoverySource && !sameSelection(options.selection, selection)) throw Error("recovery_selection_changed");
        if (!options.readOnly && recovery && origin &&
            matchesRecovery(history, threadId ?? "", { ...origin, request, selection: options.selection })) {
          recoveryRequest = recovery.request;
          recoveringWrites = true;
          resumedRecovery = true;
          for (const key of recovery.programs ?? []) writtenPrograms.add(key);
          for (const key of recovery.writes) completedProgramWrites.add(key);
          if (writesCovered(recovery)) for (const key of recovery.writes) confirmedKeys.add(key);
          for (const key of recovery.pendingExports ?? []) exportKeys.add(key);
          for (const receipt of recovery.receipts ?? []) {
            confirmedWrites.push(receipt);
            // Recover a previously confirmed gain even when only its old session-bound hash was saved.
            if (receipt.tool === "music_mix" && ["", "update"].includes(receipt.action) &&
                receipt.track_id && Number.isFinite(receipt.volume_db)) {
              const key = writeFingerprint("music_mix", { track_id: receipt.track_id, volume_db: receipt.volume_db });
              completedProgramWrites.add(key);
              confirmedKeys.add(key);
            }
          }
          recoveredRevision = recovery.receipts?.at(-1)?.revision;
          confirmedReads.push(...(recovery.reads ?? []));
          const edit = exactGainEdit(recoveryRequest, state);
          const prior = edit && confirmedWrites.find(write => write.requested_gain && write.track_id === edit.track.track_id);
          if (edit && prior?.volume_db !== undefined) {
            resumedGainReply = `上次已将「${edit.track.name}」的音量调到 ${prior.volume_db} dB。`;
            if (edit.track.volume_db !== prior.volume_db)
              resumedGainReply += `当前音量为 ${edit.track.volume_db} dB，继续调整时请指定新的目标值。`;
          }
        }
        if (options.selection?.verify && "selection_unavailable" in state && state.selection_unavailable)
          throw Error("原选区已不存在，请重新选择目标后发送。");
        manualEdits = manualEditPrefix(
          manualEditSync?.edits ?? getManualEdits?.(state.revision) ?? [],
          resolveModelLimits(config.modelId, config.protocol, config),
        );
        turnSnapshot = structuredClone(projectSnapshot({ ...state, ...(manualEdits.length && { manualEdits }) }));
        const baseAnchors = await getAnchors();
        const note = manualEditSync?.resync?.note;
        const anchors = note ? {
          ...baseAnchors, director: baseAnchors.director ? note + "\n" + baseAnchors.director : note,
        } : baseAnchors;
        lastAnchors = structuredClone(anchors);
        mark("snapshot-ready");
        if (!turn.cancelled && resumedGainReply) {
          terminal = {
            type: "done", text: resumedGainReply,
            current: [userMessage(text), { role: "assistant", content: resumedGainReply, stopReason: "stop", source: "engine-receipt" }],
          };
        } else if (!turn.cancelled && velocityEdit?.clarification) {
          terminal = {
            type: "done", text: velocityEdit.clarification,
            current: [userMessage(text), { role: "assistant", content: velocityEdit.clarification, stopReason: "stop" }],
          };
        } else if (!turn.cancelled) {
          // Only a durable standalone commit can select a task event. Neither
          // its payload nor acknowledgement belongs in the transcript.
          const receipt = await readJson(path.join(root, ".mix-commit.json")) as { operation_id?: string } | undefined;
          const id = receipt?.operation_id;
          if (id && /^[a-f0-9-]{36}$/.test(id) && id !== await readJson(acknowledgedMix)) {
            const event = await readJson(path.join(root, ".applied-mix-" + id + ".json")) as typeof appliedMix;
            if (event?.operation_id === id) appliedMix = event;
          }
          const details = createSkillStore(path.join(resources, "skills"), root).details();
          const reference = options.referenceAction && !options.readOnly
            ? host?.takeReference?.(options.referenceAction, state.revision) : undefined;
          const grant = reference?.generation?.grants[0];
          const userText = text.startsWith("创作蓝图\n\n") ? text.split("\n\n").slice(2).join("\n\n") : text;
          if (options.referenceAction && (!grant || !mentionsReference(userText, grant.id) || !details.some(s =>
            s.source === "project" && s.id === grant.id && s.bodySha256 === grant.bodySha256)))
            throw Error("参考技能已变更，请重新生成并选择。");
          turnSkills = createTurnSkills(details, text, config.skills, reference);
          if (turnSkills.warnings.length) turn.activity.skillWarnings = turnSkills.warnings;
          turn.activity.skills = turnSkills.refs();
          if (grant && !turn.activity.skills.some(s => s.id === grant.id))
            throw Error("参考技能未能完整挂载，请检查技能授权与预算。");
          onSyncChange?.();
          worker = startAgentWorker(resources, runtime, home);
          workerStarted = true;
          recordStage("worker-started", { child: worker.pid, revision: state.revision });
          terminal = await receiveWorker(worker, state, projectGeneration, {
            type: "prompt", creationMode: turn.creationMode, timing: timing || !!process.env.MUSIC_LIFECYCLE_LOG, readOnly: options.readOnly,
            text,
            replyStyle,
            hostActions: !!options.onHostAction && !options.readOnly && !limits.consultation,
            confirmationLimits: limits,
            confirmedVocalTarget: !!target,
            recoveredWrites: confirmedWrites.slice(),
            history: historyForWorker(history),
            assetSummary,
            state,
            requestedVelocityEdit: velocityEdit?.plan,
            anchors: { ...anchors, appliedMix },
            manualEdits,
            config: { ...config, skills: undefined },
            skillContext: turnSkills.context, skillDigests: turnSkills.digests,
            composing, vocalTask: vocalTurn,
            budgetLimits: { missCap: budget.caps.miss, rawCap: budget.caps.raw, maxWallClockMs: budget.caps.wall },
            hasActiveSkills: turn.activity.skills.length > 0 || !!config.skills?.length,
            tools: normalTools(config.ptc),
          });
        }
      } catch (error) {
        terminal = turn.cancelled
          ? { type: "aborted" }
          : {
              type: "failure",
              failure: {
                code: "chat_start_failed",
                message: (error as Error).message,
                retryable: false,
              },
            };
      } finally {
        if (worker) await stopWorker(worker);
      }
    }
    budget.dispose();
    turn.activity.budget = { ...budget.snapshot(), caps: budget.caps };
    if (!turn.cancelled && terminal.type === "done" && settlements.some(s => s.uncertainWrite))
      terminal = { ...terminal, type: "failure", failure: { code: "write_outcome_uncertain", retryable: false,
        resume: true, message: "请重新打开任务核对磁盘，未确认的操作不会自动重新执行。" } };
    turn.committing = true;
    if (!turn.cancelled && terminal.type === "done" && turn.vocalTxn && vocalProject && turn.vocalReceipts?.size) {
      try {
        const receipts = [...turn.vocalReceipts.values()].sort((a, b) => a.candidate_revision - b.candidate_revision);
        const { txn_id, candidate_revision } = receipts.at(-1)!;
        const targets = new Map<string, VocalRetuneTarget>();
        for (const { track_id, region_id, source_sha256, changed_note_ranges } of receipts) {
          const key = JSON.stringify([track_id, region_id]);
          let target = targets.get(key);
          if (!target) {
            const read = await vocalProject.call(txn_id, "music_inspect", { view: "vocal_edits", track_id, region_id });
            if (read.error_code) throw Error(read.error_code);
            const region = read.regions?.find((value: Record<string, unknown>) =>
              value.track_id === track_id && value.region_id === region_id);
            const start_samples = region?.position_samples;
            const end_samples = start_samples + region?.length_samples;
            if (read.candidate_revision !== candidate_revision || region?.source_sha256 !== source_sha256 ||
                !Number.isSafeInteger(start_samples) || !Number.isSafeInteger(end_samples) ||
                start_samples < 0 || end_samples <= start_samples)
              throw Error("invalid_vocal_preview_binding");
            target = { track_id, region_id, source_sha256, start_samples, end_samples,
              vocal_edit: region.vocal_edit, changed_note_ranges: [] };
            targets.set(key, target);
          }
          if (target.source_sha256 !== source_sha256) throw Error("stale_vocal_analysis");
          for (const range of changed_note_ranges) {
            if (!target.changed_note_ranges.some(value => value.start_frame === range.start_frame && value.end_frame === range.end_frame))
              target.changed_note_ranges.push(range);
          }
        }
        if (turn.vocalTxn === txn_id && vocalProject.active(txn_id, candidate_revision))
          turn.vocalCard = { ...(threadId && { projectId: path.basename(root), ownerThreadId: threadId }),
            ...(options.vocalTarget?.proposalTurnId && { proposalTurnId: options.vocalTarget.proposalTurnId }),
            turnId: turn.id, baseRevision: initialSnapshot!.revision,
            txn_id, candidate_revision, receipts, targets: [...targets.values()], state: "pending" };
      } catch (error) {
        const code = (error as Error).message;
        terminal = { ...terminal, type: "failure", failure: { code, retryable: false, message: "无法核对修音候选，请重新生成。" } };
      }
    }
    if (!turn.cancelled && terminal.type === "done" && initialSnapshot && !options.readOnly && !resumedGainReply) {
      const requirement = turn.activity.corrections.at(-1) ?? text;
      const confirmed = settlements.filter(s => s.result && !s.result.isError && !s.uncertainWrite);
      const scopedVelocity = !turn.activity.corrections.length && velocityEdit?.plan;
      const success = scopedVelocity && confirmed.find(s => matchesVelocityPlan(s.call, scopedVelocity));
      if (success) {
        const receipt = JSON.parse((success.result!.content as { type: string; text: string }[])[0].text);
        const changed = receipt.notes_changed ? `已调整 ${receipt.notes_changed} 个音符` : "力度无变化";
        const skipped = receipt.boundary_notes_skipped ? `，保留了 ${receipt.boundary_notes_skipped} 个跨界音符` : "";
        const answer = `「${velocityEdit!.trackName}」第 ${scopedVelocity.start_bar + 1}–${scopedVelocity.end_bar} 小节${changed}${skipped}。`;
        terminal = { ...terminal, text: answer, current: [
          ...(terminal.current ?? [userMessage(text)]).filter(m =>
            m.role !== "assistant" || Array.isArray(m.content) && m.content.some(p => p.type === "toolCall")),
          { role: "assistant", content: answer, stopReason: "stop" },
        ] };
      }
      const rejectedVelocity = scopedVelocity && !success && settlements.find(s =>
        s.result?.isError && matchesVelocityPlan(s.call, scopedVelocity));
      const rejectionCode = rejectedVelocity
        ? JSON.parse((rejectedVelocity.result!.content as { text: string }[])[0].text).error_code
        : undefined;
      const missing = scopedVelocity && !success
        ? rejectionCode === "locked_scope_violation" ? "目标小节有锁定区间"
          : rejectionCode === "stale_expected_revision" ? "等待修改时工程已经更新，请核对音轨和小节"
          : "没有收到与目标轨道、小节和力度增量相符的成功回执"
        : missingReceipt(requirement, terminal.text ?? partial, initialSnapshot, [
            ...(!turn.activity.corrections.length ? confirmedReads : []),
            ...confirmed.map(s => s.call),
            ...confirmedBatchSteps,
          ]);
      if (missing) {
        // Do not persist an unsupported success claim as evidence for future turns.
        terminal = { ...terminal, type: "failure", text: "",
          current: terminal.current?.filter(m => m.role !== "assistant" || (Array.isArray(m.content) && m.content.some(p => p.type === "toolCall"))),
          failure: { code: "missing_tool_receipt", message: missing + "。本轮未确认完成，已停止，不会自动重做。", retryable: false, resume: true } };
      }
    }
    const status =
      turn.cancelled || terminal.type === "aborted"
        ? "aborted"
        : terminal.type === "failure"
          ? "failed"
          : "completed";
    const failure = terminal.failure ?? {
      code: "chat_worker_exited",
      message: "对话进程已退出",
      retryable: true,
    };
    const latestConfirmed = confirmedRevision ?? recoveredRevision;
    const uncertainWrite = settlements.some(item => item.uncertainWrite) || !!interruptedWrite;
    const wrote = settlements.some(item => item.wrote) || latestConfirmed !== undefined;
    const resultSettlement: ChatSettlement = {
      ...(writeReceipts.length ? { writeReceipts } : {}),
      phase: terminal.phase ?? terminal.failure?.phase ?? requestSettlement.phase,
      attempts: terminal.attempts ?? terminal.failure?.attempts ?? requestSettlement.attempts,
      elapsedMs: terminal.elapsedMs ?? terminal.failure?.elapsedMs ?? requestSettlement.elapsedMs,
      writeState: uncertainWrite ? "uncertain" : wrote ? "confirmed" : "none",
      confirmedRevision: latestConfirmed,
      suggestion: uncertainWrite ? "请先在桌面重新打开任务，核对磁盘后再继续未完成的步骤。" :
        terminal.failure?.suggestion ?? (wrote && status === "failed" ? "请按回执继续剩余步骤。" : undefined),
    };
    Object.assign(failure, resultSettlement);
    if (wrote || uncertainWrite) failure.resume = true;
    if (uncertainWrite) failure.retryable = false;
    if (status === "failed") failure.message += " " + writeSummary(resultSettlement);
    if (host?.finishVersion) {
      try { await host.finishVersion(turn.id, resultSettlement); }
      catch {
        historyNotice = "工程已写入，版本留档失败。请检查可用空间和工程目录权限。";
        onSyncChange?.();
      }
    }
    const peak = status === "completed" && resultSettlement.writeState === "confirmed" ? mixPeak : undefined;
    let warning = "";
    if (peak?.true_peak_warning === "master_clipping" && peak.true_peak_dbtp !== undefined &&
        peak.suggested_master_trim_db !== undefined) {
      warning = "\n主输出真峰值 " + peak.true_peak_dbtp.toFixed(2) + " dBTP，达到或超过 −0.3 dBTP。" +
        "建议额外调整 " + peak.suggested_master_trim_db.toFixed(2) + " dB 后复测，未自动衰减。";
    } else if (peak?.true_peak_warning === "measurement_unavailable") {
      warning = "\n本次混音的真峰值计量不可用。";
    }
    let action = workerStarted && options.onHostAction && !uncertainWrite && !turn.cancelled
      ? finalHostAction(terminal, !!options.readOnly || limits.consultation) : undefined;
    // A candidate must start from the untouched turn snapshot. A vocal
    // transaction does not advance the live revision, so check it separately.
    if (action && (turn.vocalCard || (action.kind === "optimizeMix" || action.kind === "vocalRetune") &&
        settlements.some(s => s.wrote))) {
      const message = turn.vocalCard
        ? "本轮已暂存修音候选，请先试听并采纳或放弃。未重复发起确认。"
        : "本轮已写入实时工程，未生成候选确认卡。请核对版本记录后重新发起。";
      terminal.text = message;
      terminal.current!.at(-1)!.content = message;
      action = undefined;
    }
    const answer = (terminal.text ?? partial) + warning;
    if (warning) {
      try { onDelta(warning); } catch { /* The confirmed edit and outcome remain authoritative. */ }
      const last = terminal.current?.at(-1);
      if (last?.role === "assistant") {
        if (typeof last.content === "string") last.content = answer;
        else last.content.push({ type: "text", text: warning });
      }
    }
    const emptyFailure = status === "failed" && !settlements.length && !answer &&
      failure.code !== "missing_tool_receipt" && failure.code !== "model_output_limit" &&
      (terminal.compaction?.count ?? 0) <= (history.compaction?.count ?? 0);
    turn.activity.durationMs = Date.now() - turn.activity.startedAt;
    observe("turn", "turn", "turn", status, turn.activity.durationMs);
    if (projectResult && snapshotRevision !== undefined && resultSettlement.writeState === "confirmed" &&
        (status === "completed" || status === "aborted" ||
          ["model_ttfb_timeout", "model_idle_timeout"].includes(failure.code))) {
      const result = await projectResult(snapshotRevision, initialSnapshot?.session_id).catch(() => undefined);
      if (result?.revision === snapshotRevision) turn.activity.projectResult = result;
    }
    const awaitingDirection = composing && turn.creationMode === "guided" && status === "completed" &&
      resultSettlement.writeState === "none" &&
      /[?？]|选择|选项|挑一个|方向|方案|偏好|更喜欢|(?:^|\n)\s*[AB12一二][、.．：:]|\b(?:choose|prefer|options?)\b/iu.test(answer);
    const outcome: TurnOutcome = {
      ...resultSettlement, ...peak,
      ...(awaitingDirection && { awaitingDirection }),
      status,
      text: answer,
      activity: turn.activity,
      ...(status === "failed" ? { failure } : {}),
    };
    const current = emptyFailure ? [] : settleHistory(
      terminal.current ?? [userMessage(text)],
      settlements,
      terminal.type !== "done" && status !== "completed",
      status === "aborted" || failure.code === "model_output_limit" ? answer : "",
    );
    if (current[0]?.role === "user")
      current[0] = { ...current[0], turnId: turn.id, ...(selection && { selection }) };
    const unfinishedWrites = status !== "completed" || settlements.some(s => s.uncertainWrite || s.partialBatch ||
      s.call.name === PROGRAM && s.wrote && s.result?.isError);
    let recovery = history.ptcRecovery;
    if (unfinishedWrites || resumedRecovery || exportKeys.size) {
      const record = recoveryRecord();
      if (unfinishedWrites) recovery = record ?? recovery;
      // Completing a conversation does not settle an unknown file write.
      else if (record?.pendingExports) recovery = {
        threadId: record.threadId, turnId: record.turnId, requestDigest: record.requestDigest,
        request: record.request, lastRequest: record.lastRequest, selection,
        writes: record.pendingExports, pendingExports: record.pendingExports,
      };
      else if (resumedRecovery) recovery = undefined;
    }
    const projectedSeq = (workerStarted ? manualEditSync?.resync?.throughSeq : undefined) ?? manualEdits.at(-1)?.seq;
    const advancesEditCursor = status === "completed" && current[0]?.turnId === turn.id &&
      projectedSeq !== undefined && projectedSeq > history.lastAckedEditSeq;
    const next: EditChatHistory = {
      ...history,
      ...archivePrefix(history, terminal.history ?? history.messages),
      ptcRecovery: recovery,
      continuation: undefined,
      unfinishedRequest: emptyFailure ? { turnId: turn.id, requestDigest: requestDigest(text), selection } : undefined,
      interruptedWrite,
      messages: repairHistory([
        ...(terminal.history ?? history.messages),
        ...current,
      ]),
      turnSnapshots: turnSnapshot && current[0]?.turnId === turn.id
        ? { ...history.turnSnapshots, [turn.id]: turnSnapshot } : history.turnSnapshots,
      compaction: terminal.compaction ?? history.compaction,
      lastModelId: workerStarted ? config.modelId : history.lastModelId,
      lastProtocol: workerStarted
        ? normalizeProtocol(config.protocol)
        : history.lastProtocol,
      lastUsage: terminal.usage ?? liveUsage ?? history.lastUsage,
      turnOutcomes: {
        ...history.turnOutcomes,
        ...(history.lastCommittedTurnId && history.lastTurnOutcome ? { [history.lastCommittedTurnId]: history.lastTurnOutcome } : {}),
        [turn.id]: outcome,
      },
      lastCommittedTurnId: turn.id,
      ...(advancesEditCursor && {
        lastAckedEditSeq: projectedSeq,
        manualEditCursor: { ackedSeq: projectedSeq, baselineGeneration: manualEditSync?.baselineGeneration ?? 0 },
      }),
      lastTurnOutcome: outcome,
    };
    // The worker may have compacted history even on an interrupted turn.
    // Prune before both the primary write and its pending-save fallback.
    reconcileTurnSnapshots(next);
    try {
      await commit(next);
    } catch (error) {
      if (markedWrite) {
        pendingSave = next;
        // If even this fails, the pre-dispatch receipt still fences replay after restart.
        await writeJsonAtomic(receiptFile, { threadId, turnId: turn.id, text, next }).catch(() => {});
        const problem = { ...resultSettlement, code: "history_save_pending", retryable: false,
          message: writeSummary(resultSettlement) + " 聊天记录待补存。",
          suggestion: "请补存聊天记录，无需重新执行工程操作。" };
        options.onProgress?.({ type: "failure", failure: problem });
        throw failureError(problem, answer);
      }
      if (emptyFailure) reportFailure();
      if (status === "aborted")
        return {
          paused: true,
          historyError: "暂停内容已保留在记录中，写入助手上下文失败。",
        };
      throw error;
    }
    if (markedWrite) await clearReceipt();
    if (appliedMix && status === "completed")
      await writeJsonAtomic(acknowledgedMix, appliedMix.operation_id).catch(() => {});
    if (advancesEditCursor) await publishEditCursor().catch(() => {});
    recordStage("turn-finished", { status });
    mark("turn-finished", { status });
    if (status === "aborted") return { paused: true };
    if (status === "failed") reportFailure();
    if (action && !warning && options.onHostAction && projectGeneration && initialSnapshot && !options.signal?.aborted) {
      options.onHostAction({ action, generation: projectGeneration,
        revision: snapshotRevision ?? initialSnapshot.revision });
    }
    return answer;

    function reportFailure(): never {
      options.onProgress?.({ type: "failure", failure });
      throw failureError(failure, answer);
    }

    async function receiveWorker(
      child: ChildProcess,
      initial: Awaited<ReturnType<typeof snapshot>>,
      projectGeneration: string | undefined,
      request: object,
    ): Promise<Terminal> {
      let revision = initial.revision;
      // bind caches by call ID. A fresh, host-only key reads the live generation
      // even when a reconnect reopened the same project at the same revision.
      const generation = () => host?.bind(turn.id, randomUUID(), revision).session_generation;
      const confirmedOps: string[] = [];
      let continuing = false;
      let approvedBinding: ContinuationBinding | undefined;
      let checkingContinuation = false;
      let unsafe = !!(blocksContinuation(initial) || blocksContinuation(turn.task?.getSyncState?.()) ||
        (host?.finishVersion && !turn.task?.getSyncState) ||
        vocalTurn || options.isListeningActive?.() || activeRefinements.has(root) || history.ptcRecovery || interruptedWrite ||
        blocksContinuation(history.lastTurnOutcome));
      function bindingAt(expectedRevision: number): ContinuationBinding | undefined {
        if (!projectGeneration || !turn.id || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || unsafe)
          return undefined;
        return { turnId: turn.id, projectGeneration, expectedRevision, confirmedOps: confirmedOps.slice() };
      }
      function projectMatches(expected: number) {
        const sync = turn.task?.getSyncState?.();
        return (!sync?.activeTurnId || sync.activeTurnId === turn.id) &&
          (sync?.revision === undefined || sync.revision === expected) &&
          !sync?.ledger?.degraded && !options.isListeningActive?.() && !activeRefinements.has(root) && !blocksContinuation(sync);
      }
      function eligible(expected: number) {
        const usage = budget.snapshot();
        return activeTurn === turn && !turn.cancelled && !turn.committing && !settled && !correction &&
          !pendingSave && !chatBlocked && !interruptedWrite && !unsafe && !options.signal?.aborted &&
          projectMatches(expected) &&
          !budget.signal.aborted && usage.elapsedMs < budget.caps.wall && usage.toolCalls < budget.caps.tools &&
          (budget.caps.raw === "unlimited" || (usage.rawInputTokens ?? usage.inputTokens) < budget.caps.raw) &&
          (budget.caps.miss === "unlimited" || (usage.settledMissInputTokens ?? usage.inputTokens) < budget.caps.miss);
      }
      async function verifyContinuation(binding: ContinuationBinding | undefined, expected: number) {
        try {
          if (!binding || !isDeepStrictEqual(binding, bindingAt(expected)) || !eligible(expected)) return false;
          // Only callers without the live desktop lease need the bounded timeline fallback.
          if (!continuing && !options.isListeningActive && turn.task?.timeline) {
            const phase = (await turn.task.timeline()).find(event => listeningStages.has(event.stage));
            if (phase?.status === "started" || !eligible(expected)) return false;
          }
          const live = await snapshot();
          return live.revision === expected && live.session_id === initial.session_id &&
            !blocksContinuation(live) && generation() === projectGeneration && eligible(expected) &&
            isDeepStrictEqual(binding, bindingAt(expected));
        } catch { return false; }
      }
      let stderr = "";
      let settled = false;
      let correction = 0;
      let programAbort: AbortController | undefined;
      let savedAtRevision: number | undefined;
      const isSave = (name: string, args: Record<string, unknown>) => name === "music_project" && args.action === "save";
      const revisionScoped = isSave;
      const dispatchKey = (name: string, args: Record<string, unknown>, revision: number) => {
        // Persist a cross-revision fence until an export has a confirmed receipt.
        if (isWavExport(name, args)) {
          const key = wavExportFingerprint(args);
          exportKeys.add(key);
          return key;
        }
        const { session_id: _session, operation_id: _operation, ...params } = args;
        if (name === "music_arrange" && params.action === "create_track") params.kind ??= "midi";
        return writeFingerprint(name, revisionScoped(name, params) ? { ...params, saving_revision: revision } : params);
      };
      function dispatchedBefore(keys: ReadonlySet<string>, name: string, args: Record<string, unknown>, revision: number) {
        const key = dispatchKey(name, args, revision);
        return history.pendingExports?.includes(key) || hasWriteFingerprint(keys, key, name, args) ||
          (isWavExport(name, args) && keys.has(wavExportFingerprint(args, revision))) ||
          keys.has(writeFingerprint(name, revisionScoped(name, args) ? { ...args, saving_revision: revision } : args));
      }
      function batchOperations(steps: Record<string, unknown>[]): Operation[] {
        return steps.flatMap(step => {
          const op = batchOperation(step);
          return op.name === "music_batch" ? batchOperations(normalizeBatchSteps(op.arguments.steps)) : [op];
        });
      }
      let programCalls = 0;
      const pendingCorrections = new Map<number, { text: string; resolve(): void; reject(error: Error): void }>();
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      let inFlight: Promise<void> | undefined;
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-4096);
      });
      const result = await new Promise<Terminal>((resolve) => {
        function finish(value: Terminal) {
          if (settled) return;
          settled = true;
          programAbort?.abort();
          for (const item of pendingCorrections.values()) item.reject(Error("回合已结束，纠正未送达"));
          pendingCorrections.clear();
          clearTimeout(cancelTimer);
          budget.signal.removeEventListener("abort", stopForBudget);
          resolve(value);
        }
        function stopForBudget() {
          programAbort?.abort();
          if (child.connected) child.send({ type: "cancel" }, () => {});
          if (!turn.cancelled) finish({ type: "failure", failure: { code: budget.signal.reason.message,
            retryable: false, message: "本轮已达到执行预算，已停止后续调用。" } });
        }
        budget.signal.addEventListener("abort", stopForBudget, { once: true });
        if (budget.signal.aborted) stopForBudget();
        function exited(code?: number | string | null) {
          const diagnostic = stderr
            .match(
              /\b(?:TypeError|SyntaxError|ReferenceError|RangeError|ERR_MODULE_NOT_FOUND|ERR_IPC_CHANNEL_CLOSED|ERR_OUT_OF_MEMORY|EACCES|ENOENT|ENOMEM)\b/g,
            )
            ?.at(-1);
          finish({
            type: turn.cancelled ? "aborted" : "failure",
            failure: {
              code: "chat_worker_exited",
              retryable: true,
              message:
                "对话进程已退出（" +
                (code ?? "未知状态") +
                (diagnostic ? " · " + diagnostic : "") +
                "）",
            },
          });
        }
        child.once("error", (error: NodeJS.ErrnoException) => {
          recordStage("worker-error", { child: child.pid, code: error.code });
          exited(error.code);
        });
        child.once("exit", (code, signal) => {
          recordStage("worker-closed", { child: child.pid, code, signal, revision, inFlight: !!inFlight });
          exited(signal ?? code);
        });
        turn.steerWorker = (text) => new Promise((resolve, reject) => {
          if (settled || !child.connected) return reject(Error("回合已结束"));
          const seq = ++correction;
          programAbort?.abort();
          pendingCorrections.set(seq, { text, resolve, reject });
          child.send({ type: "steer", seq, text }, error => {
            if (error) { pendingCorrections.delete(seq); reject(error); }
          });
        });
        turn.cancelWorker = () => {
          if (settled || cancelTimer) return;
          budget.cancel();
          programAbort?.abort();
          recordStage("cancel-requested", { child: child.pid, revision, inFlight: !!inFlight });
          // Let the worker acknowledge cancellation, then enter bounded teardown
          // even if it cannot send a terminal message. Receipts still settle below.
          cancelTimer = setTimeout(() => finish({ type: "aborted" }), 1500).unref();
        };
        child.on("message", (raw) => {
          if (settled || typeof raw !== "object" || !raw) return;
          const event = raw as { type: string; [key: string]: any };
          switch (event.type) {
            case "continuation-check": {
              if (checkingContinuation || inFlight || event.start !== !continuing) {
                unsafe = true;
                if (child.connected) child.send({ type: "continuation-result", ok: false }, () => {});
                break;
              }
              checkingContinuation = true;
              void verifyContinuation(event.binding, revision).then(ok => {
                checkingContinuation = false;
                if (settled || !child.connected) return;
                ok &&= !unsafe && !turn.cancelled && !budget.signal.aborted && !correction;
                if (ok) {
                  continuing = true;
                  approvedBinding = event.binding;
                } else unsafe = true;
                child.send({ type: "continuation-result", ok }, () => {});
              });
              break;
            }
            case "steer-ack": {
              const item = pendingCorrections.get(event.seq);
              pendingCorrections.delete(event.seq);
              if (item && event.ok) {
                turn.activity.corrections.push(item.text);
                const additional = confirmationLimits(item.text);
                limits.beforeLive ||= additional.beforeLive;
                limits.beforeDraft ||= additional.beforeDraft;
                limits.consultation ||= additional.consultation;
                onSyncChange?.();
                item.resolve();
              } else item?.reject(Error("当前回合已结束，纠正未送达"));
              break;
            }
            case "stage": {
              const confirmed = event.message === "工具已返回，等待模型响应" &&
                settlements.slice().reverse().find(item => item.wrote && !item.result?.isError && !item.uncertainWrite);
              if (confirmed) {
                const track = initialSnapshot?.tracks?.find(t => t.track_id === confirmed.call.arguments.track_id);
                stage("已完成" + (track ? "「" + track.name + "」的修改" : "工程修改") + "，等待模型响应");
              } else stage(event.message);
              break;
            }
            case "request-phase": {
              const { phase, lastPhase, attempts, elapsedMs } = event;
              observe("request-" + event.requestNumber, "attempt-" + attempts, phase,
                phase === "settled" ? lastPhase ? "failed" : "succeeded" : "started", elapsedMs);
              requestSettlement = { phase: lastPhase ?? phase, attempts, elapsedMs };
              recordStage("model-phase", { phase, lastPhase, attempts, elapsedMs });
              break;
            }
            case "cache-prediction-reset":
              budget.resetCachePrediction();
              break;
            case "meter": {
              const meter = event as WorkerMeter;
              try {
                const metered = recordWorkerMeter(budget, meter);
                split = meter.split;
                const { requestNumber, attempt, predictedMiss, wrapUp } = meter;
                const status = metered.state === "rejected" ? "rejected" : metered.state === "failed_before_send" ? "failed"
                  : metered.terminal ? "completed" : "started";
                observe("request-" + requestNumber, "attempt-" + attempt, "usage", status, undefined, {
                  request_seq: requestNumber, attempt, metering_state: metered.state,
                  estimated: metered.estimated, usage_terminal: metered.terminal,
                  cache_breakdown_reliable: metered.cacheBreakdownReliable,
                  predicted_raw_input_tokens: metered.predictedRaw, predicted_miss_input_tokens: predictedMiss, wrap_up: wrapUp,
                });
                onSyncChange?.();
              } catch {
                finish({ type: "failure", failure: { code: "model_request_failed",
                  message: "无法结算本轮模型用量。", retryable: false } });
              }
              break;
            }
            case "output-accounting": {
              const { request_seq, attempt, text_bytes, tool_argument_bytes, ptc_source_bytes, output_bytes,
                output_tokens, reasoning_tokens, effectiveMaxTokens, stopReason } = event.accounting;
              host?.event(turn.id, "request-" + request_seq, "attempt-" + attempt, {
                stage: "request_output", status: event.status, request_seq, attempt, text_bytes, tool_argument_bytes,
                ptc_source_bytes, output_bytes, output_tokens, reasoning_tokens, effectiveMaxTokens, stopReason,
              });
              break;
            }
            case "timing":
              mark(event.stage, event.metrics);
              recordStage(event.stage, { child: child.pid, revision, ...event.metrics });
              break;
            case "skill-load-visibility":
              if (Array.isArray(event.loads)) turnSkills?.retainLoads(new Map(event.loads));
              break;
            case "tool":
              if (!turn.cancelled && !inFlight && !checkingContinuation) {
                inFlight = handleTool(event, revision)
                  .then((next) => {
                    revision = next;
                  })
                  .catch(() => finish({ type: "failure", failure: continuing && unsafe
                    ? { code: "model_output_limit", resume: true, retryable: false,
                        message: "工程状态或执行预算已变化，已停止续作，请核对后继续。" }
                    : { code: "tool_request_failed",
                    message: "工具执行中断，已停止本轮。", retryable: false } }))
                  .finally(() => {
                    inFlight = undefined;
                  });
              }
              break;
            case "delta":
              if (!turn.cancelled) {
                partial += event.text;
                try {
                  onDelta(event.text);
                } catch (error) {
                  finish({
                    type: "failure",
                    failure: {
                      code: "chat_delta_handler_failed",
                      message: (error as Error).message,
                      retryable: false,
                    },
                  });
                }
              }
              break;
            case "thinking":
              if (!turn.cancelled) onThinkingDelta?.(event.text);
              break;
            case "delta-reset":
              partial = partial.slice(0, event.textLength);
              options.onProgress?.(event as ChatProgress);
              break;
            case "status":
              stage(event.message);
              options.onProgress?.(event as ChatProgress);
              break;
            case "usage":
              liveUsage = event.usage;
              onSyncChange?.();
              break;
            case "done":
            case "aborted":
            case "failure":
              turn.committing = !turn.cancelled;
              finish(event as Terminal);
              if (event.failure?.code === "model_input_budget_exceeded") budget.cancel("input_tokens_exceeded");
              break;
          }
        });
        child.send({ ...request, continuation: bindingAt(revision) }, (error) => {
          if (error) exited((error as NodeJS.ErrnoException).code);
        });
        if (turn.cancelled) turn.cancelWorker();
      });
      // Settle the in-flight receipt before producing the single turn outcome.
      await inFlight;
      return result;

      // Only the outer receipt goes to the model. PTC subcalls still return
      // their original bodies to the sandbox and share one final anchor delta.
      async function projectUpdate(refresh: boolean, uncertain = false, saved = false) {
        const latest = refresh ? await getAnchors().catch(() => undefined) : undefined;
        const update: Record<string, unknown> = {};
        if (uncertain || interruptedWrite) update.uncertain = true;
        else if (reportedInterruption) update.uncertain = false;
        reportedInterruption = !!interruptedWrite;
        if (saved) update.saved = true;
        if (refresh && !latest) update.anchors_unavailable = true;
        if (latest) {
          for (const key of ["invariants", "lockedScopes", "calibration", "director", "audioOverrides"] as const) {
            if (isDeepStrictEqual(lastAnchors[key], latest[key])) continue;
            const value = latest[key] ?? null;
            // Never turn a partial lock list into an apparent authorization.
            if (Buffer.byteLength(JSON.stringify(value)) > 2048) update.anchors_truncated = true;
            else update[key] = value;
          }
          lastAnchors = structuredClone(latest);
        }
        return Object.keys(update).length ? update : undefined;
      }

      async function handleProgram(m: { [key: string]: any }, expected: number) {
        const controller = new AbortController();
        programAbort = controller;
        const entry: ToolSettlement = { call: {type:"toolCall",name:PROGRAM,id:m.id,arguments:m.params} };
        settlements.push(entry);
        const event = {type:"tool-event" as const,summary:"",turnId:turn.id,callId:m.id,name:PROGRAM,label:"运行音乐程序",startedAt:Date.now()};
        stage(event.label);toolEvent({...event,phase:"start"});
        const receipts: Record<string,unknown>[] = [];
        const sourceKey = typeof m.params?.code === "string" ? writeFingerprint(PROGRAM,{code:m.params.code}) : "";
        let next = expected;
        let score: ReturnType<typeof newerScore>;
        let output: unknown, error: string | undefined;
        try {
          if ((m.correction ?? 0) !== correction || turn.cancelled) throw Error("plan_superseded");
          if (writtenPrograms.has(sourceKey)) throw Error("ptc_write_already_dispatched: this program made changes; inspect state and resume only missing steps");
          if (++programCalls > 24) throw Error("ptc_program_limit");
          output = await runProgram(resources, m.params?.code, controller.signal, async (name,args)=>{
            if (turn.cancelled || (m.correction ?? 0) !== correction || controller.signal.aborted) throw Error("plan_superseded");
            budget.check();
            if (!Object.hasOwn(v2ToolSchemas,name) || name==="music_batch") throw Error("ptc_use_individual_music_tools");
            const key = !isReadOnlyMusicTool(name,args,"dedup") ? dispatchKey(name,args,next) : undefined;
            if (key && (dispatchedBefore(completedProgramWrites, name, args, next) ||
                dispatchedBefore(directlyWritten, name, args, next)))
              throw Error("ptc_write_already_dispatched: inspect state and resume remaining steps");
            let body: Record<string,unknown> | undefined;
            const subId = m.id + "/step-" + (receipts.length + 1);
            next = await handleTool({name,id:subId,params:args,correction:m.correction},next,
              {id:m.id,sourceKey,accept:(value, latest)=>{body=value; score=newerScore(score, latest)}});
            const sub = settlements[settlements.length-1];
            entry.wrote ||= sub.wrote;
            entry.uncertainWrite ||= sub.uncertainWrite;
            receipts.push({step:receipts.length+1,score_ref:body?.score_ref,tool:name,action:String(args.action??args.view??"").slice(0,64),
              ...(typeof args.track_id==="string"?{track_id:args.track_id.slice(0,128)}:{}),
              revision:next,status:body?.status,error_code:body?.error_code,
              ...(sub.uncertainWrite && { uncertain: true }),
              true_peak_dbtp:body?.true_peak_dbtp, true_peak_warning:body?.true_peak_warning,
              suggested_master_trim_db:body?.suggested_master_trim_db,
              current_revision:body?.current_revision, note_diagnostics:body?.note_diagnostics,
              volume_db: body?.status === "succeeded" ? confirmedVolume(name, args, body) : undefined,
              ...Object.fromEntries(["track_id","clip_id","region_id","checkpoint_id","artifact","recovery_hint"].flatMap(k=>
                typeof body?.[k]==="string"?[[k,body[k].slice(0,200)]]:[]))});
            if (!body || sub.result?.isError) throw Error(String(body?.error_code ?? body?.status ?? "tool_failed"));
            return body;
          });
        } catch(e) {error = String((e as Error).message).slice(0,400)}
        finally {programAbort=undefined}
        if (error && (entry.wrote || entry.uncertainWrite)) recoveringWrites = true;
        const project_state = await projectUpdate(!!entry.wrote || next !== expected, entry.uncertainWrite,
          savedAtRevision === next && receipts.some(step => step.action === "save" && step.status === "succeeded"));
        const result = {status:error?"failed":"succeeded",revision:next,project_state,score_summary:score,...(error?{error_code:error,partial_write:!!entry.wrote}:{output}),steps:receipts};
        entry.result={role:"toolResult",toolCallId:m.id,toolName:PROGRAM,content:[{type:"text",text:JSON.stringify(result)}],isError:!!error,timestamp:Date.now()};
        toolEvent({...event,phase:error?"error":"done",durationMs:Date.now()-event.startedAt,...(error?{errorCode:error}:{})});
        if(child.connected && !turn.cancelled && !settled){
          child.send({type:"tool-result",id:m.id,result,isError:!!error,
            uncertainWrite:entry.uncertainWrite,interruptedWrite,
            continuation:bindingAt(next)},()=>{});
        }
        return next;
      }
      async function handleTool(m: { [key: string]: any }, expected: number,
        program?: {id:string;sourceKey:string;accept:(body:Record<string,unknown>, latest?: ReturnType<typeof newerScore>)=>void}): Promise<number> {
        if (continuing && (!await verifyContinuation(approvedBinding, expected) ||
            settlements.some(item => item.call.id === m.id))) {
          unsafe = true;
          throw Error("continuation_state_changed");
        }
        if (!program && m.name === PROGRAM && config.ptc !== false) {
          budget.reserve(PROGRAM);
          return handleProgram(m, expected);
        }
        const localSkill = !program && m.name === musicSkillTool.name;
        const params =
          m.name === "music_batch"
            ? { ...m.params, steps: normalizeBatchSteps(m.params.steps) }
            : localSkill ? m.params ?? {} : m.params;
        budget.reserve(m.name, params);
        const binding = host?.bind(turn.id, m.id, expected);
        if (binding && (binding.session_generation !== projectGeneration || binding.project_revision !== expected))
          unsafe = true;
        if (continuing && unsafe) throw Error("continuation_state_changed");
        const vocalPatch = m.name === "music_revise" && params.action === "vocal_patch";
        const vocalPreview = m.name === "music_audition_render" && params.action === "preview_vocal";
        const vocalRead = m.name === "music_analyze" && params.mode === "vocal_notes" ||
          m.name === "music_inspect" && params.view === "vocal_edits";
        // Consultation reads the live snapshot. Only a patch can open a draft.
        // The isolation latch survives loss of its transaction and is never inferred from prose.
        const vocalTool = vocalPatch || vocalPreview || vocalRead && turn.vocalIsolated;
        // This preflight also covers normalized batches and every PTC subcall.
        // A request for an isolated audition alone still allows direct retuning.
        const defer = vocalTool ? limits.beforeDraft : limits.beforeLive;
        const denied = !localSkill && (permissionError(m.name, params, !!options.readOnly, true) ||
          defer && permissionError(m.name, params, true) && "desktop_host_confirmation_required");
        const liveWrite = !localSkill && !isReadOnlyMusicTool(m.name, params);
        const write = liveWrite && !vocalTool && !vocalTurn && !turn.vocalIsolated;
        const saving = isSave(m.name, params);
        const wavExport = isWavExport(m.name, params);
        const writeKey = write && !isReadOnlyMusicTool(m.name, params, "dedup") ? dispatchKey(m.name, params, expected) : undefined;
        const gainTrack = initialSnapshot && !turn.activity.corrections.length ? requestedGain(text, initialSnapshot).track : undefined;
        const batch = m.name === "music_batch";
        const steps = batch ? params.steps as Record<string, unknown>[] : [];
        const operations = batchOperations(steps);
        const pureExportBatch = operations.length > 0 && operations.every(op => isWavExport(op.name, op.arguments));
        const batchWrites = operations.filter(op => !isReadOnlyMusicTool(op.name, op.arguments, "dedup"));
        const gainSteps = (batch ? operations : [{ name: m.name, arguments: params }])
          .filter(op => op.name === "music_mix" && (op.arguments.action ?? "update") === "update")
          .map(op => op.arguments);
        const entry: ToolSettlement = {
          parentProgram:program?.id,
          call: {
            type: "toolCall",
            id: m.id,
            name: m.name,
            arguments: params,
          },
        };
        settlements.push(entry);
        const event = {
          type: "tool-event" as const,
          turnId: turn.id,
          callId: String(m.id),
          name: String(m.name),
          label:
            (Object.hasOwn(actionLabels, params.action)
              ? actionLabels[params.action]
              : toolLabels[m.name]) ?? "调用音乐工具",
          summary: ["name", "track_id", "preset_id", "view", "action"]
            .map((key) => params[key])
            .filter((value): value is string => typeof value === "string")
            .slice(0, 3)
            .map((value) => value.replace(/[\x00-\x1f]/g, " ").slice(0, 64))
            .join(" · "),
          startedAt: Date.now(),
        };
        stage(event.label);
        toolEvent({ ...event, phase: "start" });
        let body: Record<string, any>;
        let dispatched = false;
        let skillContent: string | undefined;
        try {
          const replay = !program && writeKey && (dispatchedBefore(completedProgramWrites, m.name, params, expected) ||
            (!denied && recoveringWrites && batch && !pureExportBatch) ||
            ((recoveringWrites || continuing || wavExport) && dispatchedBefore(directlyWritten, m.name, params, expected)) ||
            batchWrites.some(({ name, arguments: args }, index) => {
              // An earlier batch write can move the head before a save.
              const head = index > 0 && revisionScoped(name, args) ? args.expected_revision : expected;
              return typeof head === "number" && (dispatchedBefore(completedProgramWrites, name, args, head) ||
                dispatchedBefore(directlyWritten, name, args, head));
            }));
          const fence = replay
            ? { status: "rejected", error_code: "ptc_write_already_dispatched", retryable: false,
                recovery_hint: "inspect receipts and dispatch remaining individual steps" }
            : write && interruptedWrite
              ? { status: "rejected", error_code: "write_interrupted", retryable: false, recovery_hint: "desktop_reopen" }
              : undefined;
          if (localSkill) {
            if ((m.correction ?? 0) < correction) throw Error("plan_superseded");
            skillContent = turnSkills!.load(m.params, m.id);
            turn.activity.skills = turnSkills!.refs();
            body = { status: "succeeded" };
          } else if (!Object.hasOwn(v2ToolSchemas, m.name)) {
            throw Error("unknown_music_tool");
          } else if ((m.correction ?? 0) < correction) {
            body = { status: "rejected", error_code: "plan_superseded", retryable: false };
          } else if (denied) {
            // A legacy dispatch or outstanding recovery takes precedence over a
            // new confirmation request. Neither rejection can authorize a write.
            body = denied === "desktop_host_confirmation_required" && fence
              ? fence : { status: "rejected", error_code: denied, retryable: false };
          } else if (vocalTool) {
            if (vocalPatch) turn.vocalIsolated = true;
            if (!vocalPatch && !turn.vocalTxn) throw Error("vocal_candidate_required");
            if (vocalPatch && target && (params.track_id !== target.trackId || params.region_id !== target.regionId))
              throw Error("vocal_target_mismatch");
            if (!vocalProject || markedWrite || interruptedWrite || options.isListeningActive?.() ||
                generation() !== projectGeneration)
              throw Error("vocal_candidate_unavailable");
            if (turn.cancelled || budget.signal.aborted) throw Error("plan_superseded");
            unsafe = true;
            const vocalAbort = turn.vocalAbort ??= new AbortController();
            const signal = AbortSignal.any([budget.signal, vocalAbort.signal]);
            if (!turn.vocalTxn) {
              const { txn_id } = await vocalProject.begin(expected);
              if (!vocalProject.active(txn_id, 0) || generation() !== projectGeneration) {
                await vocalProject.abort(txn_id).catch(() => {});
                throw Error("invalid_txn_id");
              }
              turn.vocalTxn = txn_id;
              turn.vocalReceipts = new Map();
            }
            const txnId = turn.vocalTxn;
            signal.throwIfAborted();
            body = await vocalProject.call(txnId, m.name, { ...params, operation_id: m.id }, signal);
            if (turn.vocalTxn !== txnId) throw Error("invalid_txn_id");
            if (vocalPatch && body.status === "succeeded" && !body.error_code) {
              const receipt = vocalReceipt(body, txnId, params);
              turn.vocalReceipts!.set(receipt.candidate_revision, receipt);
              body = { ...body, vocal_receipt: receipt };
            }
          } else if (liveWrite && !write) {
            body = { status: "rejected", error_code: "vocal_candidate_tool_forbidden", retryable: false };
          } else if (write && velocityEdit?.plan && !turn.activity.corrections.length &&
              (!matchesVelocityPlan(entry.call, velocityEdit.plan) ||
                settlements.some(s => s !== entry && (s.wrote || s.result && !s.result.isError) && matchesVelocityPlan(s.call, velocityEdit?.plan)))) {
            body = { status: "rejected", error_code: "velocity_target_mismatch_or_already_applied", retryable: false,
              recovery_hint: "use_the_editor_resolved_requested_velocity_edit_once" };
          } else if (gainTrack && gainSteps.some((s: Record<string, unknown>) => s.volume_db !== undefined && s.track_id !== gainTrack.track_id)) {
            body = { status: "rejected", error_code: "gain_target_mismatch", retryable: false };
          } else if (saving && expected === savedAtRevision &&
              (params.expected_revision === undefined || params.expected_revision === expected) &&
              params.session_id === undefined && !interruptedWrite) {
            body = { status: "succeeded", revision: expected, no_op_reason: "revision_already_saved" };
          } else if (fence) {
            body = fence;
          } else {
            if (write) {
              const keys = writeKey ? [writeKey, ...batchWrites.map(op => dispatchKey(op.name, op.arguments, expected))] : [];
              const record = recoveryRecord({ keys, program: writeKey && !revisionScoped(m.name, params) ? program?.sourceKey : undefined });
              await writeJsonAtomic(receiptFile, { threadId, binding, turnId: turn.id, text, selection, ptcRecovery: record,
                settlement: { writeState: "uncertain", confirmedRevision, writeReceipts } });
              markedWrite = true;
            }
            if (continuing && (!projectMatches(expected) || generation() !== projectGeneration)) unsafe = true;
            if (turn.cancelled || settled || budget.signal.aborted || (m.correction ?? 0) < correction ||
                (continuing && unsafe)) {
              body = {status:"rejected",error_code:"plan_superseded"};
            } else {
              dispatched = true;
              const context = binding && { binding, call: m.id, step: m.id, turn: turn.id, signal: budget.signal, cacheHit: () => budget.recordHit() };
              // Allow an already committed reply to arrive during cancellation.
              // An adapter that ignores AbortSignal cannot hold settlement open.
              let timer: ReturnType<typeof setTimeout> | undefined;
              let expire!: () => void;
              const deadline = new Promise<never>((_, reject) => {
                expire = () => { timer = setTimeout(() => reject(budget.signal.reason), 500); };
                budget.signal.addEventListener("abort", expire, { once: true });
              });
              try {
                body = await Promise.race([
                  invoke(m.name, params, write ? expected : params.expected_revision, context), deadline,
                ]);
              } finally {
                budget.signal.removeEventListener("abort", expire);
                clearTimeout(timer);
              }
            }
          }
        } catch (error) {
          if (localSkill && (error as Error).message === "skill_budget_exhausted") {
            const warning = "skill_budget_exhausted: $" + String(params.skill_id);
            const warnings = turn.activity.skillWarnings ??= [];
            if (!warnings.includes(warning)) warnings.push(warning);
          }
          body = {
            status: write && dispatched ? "uncertain" : "failed",
            error_code: write && dispatched
              ? "write_outcome_uncertain"
              : localSkill || vocalTool ? (error as Error).message : write ? "write_not_started" : "tool_request_failed",
            error_category: write && dispatched ? "uncertain" : "tool",
            retryable: false,
            ...(write && dispatched
              ? {
                  recovery_hint:
                    "read_current_session_summary_before_any_write",
                }
              : {}),
            error: (error as Error).message,
          };
        }
        let isError = body.status !== "succeeded" || !!body.error_code || body.partial_failure === true;
        const unconfirmed = body.status === "unknown" ||
          (body.writeState !== undefined && !["none", "confirmed"].includes(body.writeState)) ||
          (body.status === "succeeded" && body.revision_confirmed === false && !!writeKey);
        let batchRevision: number | undefined;
        let batchWrote = false;
        let batchUncertain = false;
        function settleBatch(calls: Record<string, unknown>[], receipt: Record<string, any>, initial: number) {
          let head = initial;
          const indexed = batchSteps(calls, receipt, dispatched);
          const normalized = indexed.map(({ index, status, response }) => {
            const { name, arguments: args } = batchOperation(calls[index]);
            const stepWrites = !isReadOnlyMusicTool(name, args, "dedup");
            const responseRevision = response.revision_confirmed !== false &&
              Number.isSafeInteger(response.revision) && Number(response.revision) >= head
              ? Number(response.revision) : undefined;
            const wavStep = isWavExport(name, args);
            if (wavStep && status !== "skipped" && (status === "succeeded" && (unconfirmed || response.revision_confirmed === false) ||
                (response.writeState !== undefined && response.writeState !== "none" && response.writeState !== "confirmed")))
              status = "unknown";
            if (stepWrites && status === "succeeded" && responseRevision === undefined) unsafe = true;
            const key = wavStep && dispatched && status === "succeeded" && responseRevision !== undefined
              ? wavExportFingerprint(args, responseRevision)
              : dispatchKey(name, args, revisionScoped(name, args) && status === "succeeded" ? responseRevision ?? head : head);
            const changed = !response.no_op_reason && !(args.action === "adjust_velocity" && response.notes_changed === 0);
            let detail = response;
            if (name === "music_batch" && (Array.isArray(response.steps) || status === "unknown" || status === "succeeded")) {
              const nested = settleBatch(normalizeBatchSteps(args.steps), response, head);
              detail = nested;
              head = Math.max(head, batchRevision ?? head);
              if (nested.unknown_step_indexes.length) status = "unknown";
              else if (status === "unknown" && Array.isArray(response.steps)) status = "failed";
            } else if (status === "unknown" && !isReadOnlyMusicTool(name, args)) {
              batchUncertain = true;
            } else if (status === "succeeded") {
              observeDelivery(name, args, { ...response, status });
              confirmedBatchSteps.push({ name, arguments: args });
              if (stepWrites && changed) {
                batchWrote = true;
                if (responseRevision !== undefined) {
                  confirmedKeys.add(key);
                  head = responseRevision;
                  batchRevision = head;
                  const volume = confirmedVolume(name, args, response);
                  confirmedWrites.push({ tool: name, action: String(args.action ?? "").slice(0, 64), revision: head,
                    track_id: typeof args.track_id === "string" ? args.track_id.slice(0, 128) : undefined,
                    volume_db: volume });
                }
              }
            }
            if (stepWrites && (status === "unknown" || status === "succeeded" && changed))
              completedProgramWrites.add(key);
            return { index, response: { ...detail, status, op: calls[index].op,
              clip_id: detail.clip_id ?? args.clip_id, region_id: detail.region_id ?? args.region_id } };
          });
          const positions = (status: string) => normalized.flatMap(step => step.response.status === status ? [step.index] : []);
          return { ...receipt, steps: normalized,
            completed_step_indexes: positions("succeeded"),
            failed_step_indexes: positions("failed"),
            skipped_step_indexes: positions("skipped"),
            unknown_step_indexes: positions("unknown") };
        }
        if (batch) {
          body = settleBatch(steps, { stop_on_error: params.stop_on_error ?? true, ...body }, expected);
          if (!isError && body.completed_step_indexes.length !== steps.length) {
            body.status = "failed";
            body.partial_failure = true;
            body.recovery_hint = "inspect receipts and dispatch remaining individual steps";
            isError = true;
          }
          if (writeKey && dispatched && (batchWrote || batchUncertain || body.partial_failure || unconfirmed)) {
            entry.partialBatch = isError || batchUncertain;
            recoveringWrites ||= entry.partialBatch;
            // Confirmed WAV steps already carry per-artifact, per-revision keys.
            if (!pureExportBatch || entry.partialBatch || unconfirmed) completedProgramWrites.add(writeKey);
            if (batchWrote && !batchUncertain && !unconfirmed) confirmedKeys.add(writeKey);
          }
        } else observeDelivery(m.name, params, body);
        const uncertainWrite = write && (unconfirmed ||
          (batch ? batchUncertain : body.status !== "rejected" && needsRecovery(body)));
        entry.uncertainWrite = uncertainWrite;
        entry.wrote = !!writeKey && (batch ? batchWrote :
          !uncertainWrite && !isError && !body.no_op_reason && !(params.action === "adjust_velocity" && body.notes_changed === 0));
        const confirmedHead = Number.isSafeInteger(body.revision) && body.revision >= expected && body.revision_confirmed !== false;
        if (writeKey && !batch && (entry.wrote || uncertainWrite)) {
          const exportRevision = wavExport && dispatched && entry.wrote && confirmedHead ? body.revision : undefined;
          const key = exportRevision === undefined ? writeKey : wavExportFingerprint(params, exportRevision);
          (program ? completedProgramWrites : directlyWritten).add(key);
          if (entry.wrote && confirmedHead) confirmedKeys.add(key);
          if (program && exportRevision === undefined && !revisionScoped(m.name, params)) writtenPrograms.add(program.sourceKey);
        }
        if (uncertainWrite) {
          recoveringWrites = true;
          verifiedTurn = undefined;
          interruptedWrite = { turnId: turn.id, request: text, binding };
          // The pre-dispatch receipt already survives a persistence error.
          // Also close the manual editing gate for incomplete batch receipts.
          await host?.freezeWrites?.().catch(() => {});
        }
        const fullSummary = unscopedSummary(m.name, params);
        const canRebase = fullSummary
          ? !unconfirmed && !body.error && !needsRecovery(body) && Array.isArray(body.tracks)
          : write;
        const acceptedRevision = batch
          ? batchWrote && !batchUncertain && confirmedHead ? body.revision : batchRevision
          : !isError && !uncertainWrite && confirmedHead && canRebase ? body.revision : undefined;
        // A read/conflict cannot rebase the continuation. A write needs a
        // settled receipt, including a confirmed head for every changed step.
        if (uncertainWrite || entry.partialBatch || blocksContinuation(body) ||
            body.error_code === "stale_expected_revision" || body.revision_confirmed === false ||
            (body.current_revision !== undefined && body.current_revision !== expected && !entry.wrote) ||
            (!entry.wrote && body.revision !== undefined && body.revision !== expected) ||
            (write && dispatched && body.status !== "rejected" &&
              (isError || acceptedRevision === undefined || !Number.isSafeInteger(acceptedRevision) ||
               acceptedRevision < expected))) unsafe = true;
        if (binding && !isError && !unsafe) {
          if (!binding.operation_id || confirmedOps.includes(binding.operation_id)) unsafe = true;
          else confirmedOps.push(binding.operation_id);
        }
        if (binding && write && dispatched) writeReceipts.push({ binding, revision: acceptedRevision,
          status: uncertainWrite ? "uncertain" : isError && !entry.wrote ? "rejected" : "confirmed" });
        if (entry.wrote && acceptedRevision !== undefined) {
          // Do not carry a warning from an earlier revision across a corrected mix.
          if (acceptedRevision !== confirmedRevision) mixPeak = undefined;
          confirmedRevision = acceptedRevision;
          if (!isError && (m.name === "music_mix" || batch) &&
              (Number.isFinite(body.true_peak_dbtp) || body.true_peak_warning === "measurement_unavailable")) {
            mixPeak = { true_peak_dbtp: body.true_peak_dbtp, true_peak_warning: body.true_peak_warning,
              suggested_master_trim_db: body.suggested_master_trim_db };
          }
        }
        if (entry.wrote) snapshotRevision = body.revision_confirmed === false
          ? batchRevision : acceptedRevision;
        if (batch && entry.wrote && acceptedRevision !== undefined && acceptedRevision !== batchRevision)
          confirmedWrites.push({ tool: m.name, action: "", revision: acceptedRevision });
        if (verifiedTurn && verifiedTurn === interruptedWrite?.turnId && acceptedRevision !== undefined && fullSummary)
          interruptedWrite = undefined;
        const next = acceptedRevision ?? expected;
        if (continuing) approvedBinding = bindingAt(next);
        if (!isError && saving && acceptedRevision !== undefined) savedAtRevision = acceptedRevision;
        const trackId = typeof params.track_id === "string" ? params.track_id : undefined;
        const volume = !isError ? confirmedVolume(m.name, params, body) : undefined;
        if (!batch && entry.wrote && acceptedRevision !== undefined) confirmedWrites.push({
          tool: m.name, binding,
          action: String(params.action ?? "").slice(0, 64),
          revision: acceptedRevision,
          track_id: trackId?.slice(0, 128),
          volume_db: volume,
          requested_gain: volume !== undefined && initialSnapshot && !turn.activity.corrections.length &&
            confirmedGainReply(recoveryRequest, initialSnapshot, entry.call, body, "concise") ? true : undefined,
        });
        if (!writeKey && !isError && !vocalTool) confirmedReads.push({
          name: m.name,
          arguments: Object.fromEntries(["action", "view", "mode"].flatMap(key =>
            typeof params[key] === "string" ? [[key, params[key].slice(0, 64)]] : [])),
        });
        if (entry.wrote) onEdit?.(next);
        // Close the recovery record after acknowledgement as well as before dispatch.
        // An interrupt while this update is pending retains the conservative dispatch fence.
        if (markedWrite && write) {
          const record = recoveryRecord();
          const settlement: ChatSettlement = {
            writeReceipts,
            writeState: interruptedWrite ? "uncertain" : settlements.some(item => item.wrote) ? "confirmed" : "none",
            confirmedRevision,
          };
          await writeJsonAtomic(receiptFile, { threadId, binding, turnId: turn.id, text, selection, ptcRecovery: record, settlement })
            .catch(() => { unsafe = true; });
        }
        const detached = batch || program && body.score_summary ? detachScores(body) : undefined;
        const defaultAudit = composing && !program && !isError && m.name === "music_analyze" &&
          params.mode === "stem_audit" && params.balance_policy === undefined && params.policy_id === undefined;
        const project_state = !program && (entry.wrote || uncertainWrite || (saving || fullSummary) && acceptedRevision !== undefined)
          ? await projectUpdate(acceptedRevision !== undefined, uncertainWrite, saving && acceptedRevision !== undefined)
          : undefined;
        const payload = defaultAudit ? compositionAudit(body) : fullSummary && acceptedRevision === undefined
          ? { ...body, revision_confirmed: false } : detached?.receipt ?? body;
        const result = skillContent ?? (batch
          ? { ...compactBatchReceipt(detached!.receipt), revision: body.revision ?? acceptedRevision,
            project_state, score_summary: detached!.latest }
          : slimToolResponse(m.name, project_state ? { ...payload, project_state } : payload));
        // Record only observed lock/mode evidence beside explicitly confirmed
        // reads. The existing turn snapshot supplies selection and manual edits.
        const readAnchors = !program && !localSkill && !liveWrite && !vocalTool && !isError &&
          body.revision_confirmed === true && typeof body.session_id === "string" && body.revision === expected
          ? await getAnchors().catch(() => undefined) : undefined;
        const readContext = readAnchors && isDeepStrictEqual(readAnchors.lockedScopes, lastAnchors.lockedScopes) &&
          Array.isArray(readAnchors.lockedScopes) ? {
            lockedScopes: structuredClone(readAnchors.lockedScopes),
            mode: { readOnly: !!options.readOnly, composing, creationMode: turn.creationMode },
          } : undefined;
        entry.result = {
          ...readContext,
          role: "toolResult",
          toolCallId: m.id,
          toolName: m.name,
          content: [{ type: "text", text: skillContent ?? JSON.stringify(result) }],
          isError,
          timestamp: Date.now(),
        };
        recordStage("tool-settled", { child: child.pid, call: m.id, tool: m.name,
          success: !isError, wrote: entry.wrote, uncertain: uncertainWrite, revision: next });
        mark("tool-finished", { tool: m.name, durationMs: Date.now() - event.startedAt });
        const midiPage = !isError && m.name === "music_inspect" && body.report_kind === "midi_event_page"
          ? body as {
            track_id: string; track_number: number; name: string; clip_id?: string;
            beat_range?: { start: number; end: number }; bar_range?: { start_bar: number; end_bar: number };
            event_kind: "notes" | "cc"; events: unknown[]; page: {total: number}; range_disjoint: boolean;
          } : undefined;
        const bars = midiPage?.bar_range;
        const beatRange = midiPage?.beat_range;
        const location = midiPage && !midiPage.range_disjoint && typeof midiPage.track_id === "string" ? {
          track_id: midiPage.track_id,
          ...(typeof midiPage.clip_id === "string" ? { clip_id: midiPage.clip_id } : {}),
          ...(beatRange && Number.isFinite(beatRange.start) && Number.isFinite(beatRange.end) &&
            beatRange.start >= 0 && beatRange.end > beatRange.start ? { beat_range: { start: beatRange.start, end: beatRange.end } } : {}),
        } : undefined;
        const track = volume !== undefined && initialSnapshot?.tracks?.find(t => t.track_id === trackId);
        const mixGuidance = isError && isMixErrorCode(body.error_code)
          ? describeError({ code: body.error_code, details: body.details }) : undefined;
        toolEvent({
          ...event,
          ...(volume !== undefined && trackId ? {
            label: "调整音量",
            summary: `${track ? "「" + track.name + "」" : trackId} · ${volume} dB`,
            location: { track_id: trackId },
          } : {}),
          ...(midiPage ? {
            label: midiPage.event_kind === "cc" ? "读取 MIDI CC" : "读取 MIDI 音符",
            summary: [`第 ${midiPage.track_number} 轨「${String(midiPage.name).slice(0, 72)}」`,
              bars && `第 ${bars.start_bar + 1}–${bars.end_bar} 小节`,
              midiPage.range_disjoint ? "范围与片段未相交" : `本页 ${midiPage.events.length} 项，共 ${midiPage.page.total} 项`]
              .filter(Boolean).join(" · "),
            location,
          } : {}),
          ...(mixGuidance && { summary: [`${mixGuidance.code} · ${mixGuidance.title}。`, mixGuidance.summary,
            ...mixGuidance.steps].join(" ") }),
          phase: isError ? "error" : "done",
          durationMs: Date.now() - event.startedAt,
          ...(uncertainWrite ? { needsReview: true } : {}),
          ...(write && acceptedRevision !== undefined && acceptedRevision > expected
            ? { appliedRevision: acceptedRevision }
            : {}),
          ...((body.error_code === "locked_scope" || body.error_code === "locked_scope_violation") && { lockConflict: body.details }),
          ...(isError
            ? { errorCode: String(body.error_code ?? body.status).slice(0, 80) }
            : {}),
        });
        if (program) {
          if (detached) {
            const { status, session_id, revision, score_ref, error_code, note_diagnostics } = detached.receipt;
            program.accept({ status, session_id, revision, score_ref, error_code, note_diagnostics }, detached.latest);
          } else program.accept(body);
          return next;
        }
        if (child.connected && !turn.cancelled) {
          child.send(
            {
              type: "tool-result",
              id: m.id,
              result,
              skillDigest: turnSkills?.loadDigests.get(m.id),
              isError,
              uncertainWrite, interruptedWrite,
              continuation: bindingAt(next),
            },
            () => {},
          );
        }
        return next;
      }
    }
  }
  function cancel(id?: string) {
    if (!activeTurn || activeTurn.committing || (id && activeTurn.id !== id))
      return;
    activeTurn.cancelled = true;
    activeTurn.vocalAbort?.abort(Error("turn_cancelled"));
    activeTurn.cancelWorker?.();
  }
  async function reset() {
    if (chatBlocked) throw Error(chatBlocked);
    if (pendingSave) throw Error("请先补存上一轮聊天记录");
    if (activeTurn || maintenance) throw Error("请先暂停当前对话");
    maintenance = true;
    try {
      await publishEditCursor();
      const ids = Object.keys(history.turnOutcomes ?? {});
      if (history.lastCommittedTurnId) ids.push(history.lastCommittedTurnId);
      if (ids.length || history.interruptedWrite || history.lastAckedEditSeq || pendingExportKeys(history).length) await commit({
        ...emptyHistory(), lastAckedEditSeq: history.lastAckedEditSeq,
        ...(history.manualEditCursor && { manualEditCursor: history.manualEditCursor }),
        interruptedWrite: history.interruptedWrite, ptcRecovery: history.ptcRecovery,
        turnOutcomes: Object.fromEntries(ids.map(id => [id, null])),
      });
      else { await rm(file, { force: true }); history = emptyHistory(); }
      onSyncChange?.();
    } finally {
      maintenance = false;
    }
  }
  async function compact(config?: ChatConfig & { mixOnly?: boolean }) {
    if (chatBlocked) throw Error(chatBlocked);
    if (pendingSave) throw Error("请先补存上一轮聊天记录");
    if (activeTurn || maintenance) throw Error("请先暂停当前对话");
    maintenance = true;
    try {
      const anchors = await getAnchors();
      const worker = historyForWorker(history);
      const { messages: projected, minKeep } = projectOldTurns(worker);
      const result = await compactHistory(projected, history.compaction, anchors, Math.max(3, minKeep));
      if (result.compaction === history.compaction) return "近期对话仍在保留范围内。";

      const modelId = config?.modelId ?? history.lastModelId ?? "";
      const protocol = normalizeProtocol(config ? config.protocol : history.lastProtocol ?? undefined);
      const limits = resolveModelLimits(modelId, protocol, config);
      const declarations = (config?.mixOnly ? refinementTools(true) : normalTools(config?.ptc))
        .map(tool => taskTool(tool, config?.mixOnly ? "detailed" : "minimal"));
      const systemMessage = createInitialSystemMessage(requestSystemPrompt(config?.mixOnly), declarations)!;
      const { manualEditSync, assetSummary, ...state } = await snapshot();
      const manualEdits = manualEditPrefix(manualEditSync?.edits ?? getManualEdits?.(state.revision) ?? [], limits);
      const note = manualEditSync?.resync?.note;
      const director = note && anchors.director ? note + "\n" + anchors.director : note ?? anchors.director;
      // There is no live user turn. Use the current editor snapshot and directives on both sides.
      const tail = [
        requestUserMessage(serializeProjectSnapshot(manualEdits.length ? { ...state, manualEdits } : state, config?.mixOnly)),
        requestUserMessage(["本轮指令（来自编辑器）", ...editorAnchorBlocks({ ...anchors, director })].join("\n")),
      ];
      const estimate = (messages: HistoryMessage[], summary: ChatHistory["compaction"]) => {
        const [system, ...replay] = requestPrefix(systemMessage, messages, summary, modelId, protocol, worker);
        return estimatedRequestTokens([
          system, ...(assetSummary ? [requestUserMessage(assetSummary)] : []), ...replay, ...tail,
        ]);
      };
      const before = estimate(projected, history.compaction);
      const after = estimate(result.messages, result.compaction);
      if (after >= before) return "压缩无法减少预计上下文用量，已保留原有对话和摘要。";

      // Projection keeps the audit indexes, so only persist and archive the original messages.
      const messages = history.messages.slice(projected.length - result.messages.length);
      const next = { ...historyWithAssetPrefix(history, assetSummary), ...archivePrefix(history, messages), messages, compaction: result.compaction,
        lastUsage: contextUsage(after, limits, result.compaction) };
      reconcileTurnSnapshots(next);
      await commit(next);
      return "已压缩上下文，保留近期对话、恢复记录和工程约束。";
    } finally {
      maintenance = false;
    }
  }
  async function close() {
    cancel();
    await activeTurn?.completion?.catch(() => {});
  }
  return {
    prompt,
    cancel,
    steer(id: string, text: string, creationMode: CreationMode = "direct") {
      if (!activeTurn || activeTurn.id !== id || activeTurn.cancelled || activeTurn.committing || !activeTurn.steerWorker)
        return Promise.reject(Error("当前回合暂不能接受纠正"));
      if (activeTurn.creationMode !== creationMode) return Promise.reject(Error("不同创作模式的消息须另起一轮"));
      if (!text.trim() || text.length > 16000) return Promise.reject(Error("无效纠正内容"));
      return activeTurn.steerWorker(text);
    },
    close,
    vocalCandidateDropped,
    async applyVocalCandidate(binding: VocalCandidateBinding) {
      const result = await settleVocalCandidate(binding, true);
      return result!;
    },
    async discardVocalCandidate(binding: VocalCandidateBinding) {
      await settleVocalCandidate(binding, false);
    },
    reset,
    compact,
    syncState, reconciled, recoveryHistory, sealRecovery,
    readHistory: () => structuredClone(history),
    async projectRestored() {
      if (history.sealedRecovery) return;
      // The next prompt derives state/anchors and pending edits from the new head.
      // Never rewrite the frozen history prefix or retry an old program on this head.
      if (history.ptcRecovery || history.interruptedWrite)
        await commit({ ...history, ptcRecovery: undefined, interruptedWrite: undefined });
      const receipt = await readJson(path.join(root, ".mix-commit.json")) as { operation_id?: string } | undefined;
      if (receipt?.operation_id) await writeJsonAtomic(path.join(root, ".applied-mix-ack.json"), receipt.operation_id);
    },
    requiresReopen: () => {
      const marker = (pendingSave ?? history).interruptedWrite;
      return !!marker && verifiedTurn !== marker.turnId;
    },
    diagnostics() {
      const last = history.lastTurnOutcome;
      return { protocol: history.lastProtocol, stage: last?.phase, errorCode: last?.failure?.code,
        durationMs: last?.activity?.durationMs, receipts: Object.values(history.turnOutcomes ?? {}).filter(Boolean)
          .map(item => ({ status: item?.status, writeState: item?.writeState, confirmedRevision: item?.confirmedRevision,
            errorCode: item?.failure?.code, durationMs: item?.activity?.durationMs })) };
    },
    retrySave,
    editCursor,
    flushEditCursor: publishEditCursor,
  };
}

function settleHistory(
  messages: HistoryMessage[],
  tools: ToolSettlement[],
  interrupted: boolean,
  partial: string,
): HistoryMessage[] {
  const results = new Map(
    tools.filter((tool) => tool.result && !tool.parentProgram).map((tool) => [tool.call.id, tool]),
  );
  const current = messages.flatMap((message) => {
    if (message.role !== "toolResult") return [message];
    const settled = results.get(message.toolCallId ?? "");
    if (settled) results.delete(settled.call.id);
    return settled?.result ? [settled.result] : interrupted ? [] : [message];
  });
  // If the worker lost IPC during a tool, the parent still has its authoritative result.
  for (const item of results.values()) {
    const assistant = current.findIndex(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some(
          (block) => block.type === "toolCall" && block.id === item.call.id,
        ),
    );
    if (assistant >= 0) current.splice(assistant + 1, 0, item.result!);
    else
      current.push(
        {
          role: "assistant",
          content: [item.call],
          timestamp: Date.now(),
          stopReason: "toolUse",
        },
        item.result!,
      );
  }
  if (
    partial &&
    !current.some(
      (message) =>
        message.role === "assistant" &&
        Array.isArray(message.content) &&
        message.content.some((block) => block.type === "text" && block.text),
    )
  ) {
    current.push({
      role: "assistant",
      content: [{ type: "text", text: partial }],
      timestamp: Date.now(),
      stopReason: "stop",
    });
  }
  return current.map((message) => {
    if (
      message.role !== "assistant" ||
      (message.stopReason !== "error" && message.stopReason !== "aborted")
    )
      return message;
    const { errorMessage: _error, ...rest } = message;
    return { ...rest, stopReason: "stop" };
  });
}
