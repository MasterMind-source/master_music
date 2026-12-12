import { missingReceipt, requestedGain, type TurnSnapshot } from "./chat-verification.ts";
import { programTool, PROGRAM, runProgram, writeFingerprint } from "./ptc.ts";
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import {
  v2ToolSchemas,
  v2ToolDescriptions,
} from "../../music_agent_core/packages/pi-core/src/v2-tool-schemas.ts";
import { normalizeBatchSteps } from "../../music_agent_core/packages/pi-core/src/context-optimizer.ts";
import { isReadOnlyMusicTool } from "../../music_agent_core/packages/pi-core/src/tool-read-policy.ts";
import { needsRecovery } from "../../music_agent_core/packages/pi-core/src/memory-sync.ts";
import {
  compactHistory,
  contextUsage,
  emptyHistory,
  estimateTokens,
  foldOlderTurns,
  loadChatHistory,
  manualEditPrefix,
  normalizeProtocol,
  readJson,
  repairHistory,
  resolveModelLimits,
  slimToolResponse,
  writeJsonAtomic,
  type ChatConfig,
  type ChatHistory,
  type ContextAnchors,
  type HistoryMessage,
} from "./context-manager.ts";
import type { ChatReply } from "./desktop-types.ts";
import type { ReplyStyleId } from "./reply-styles.ts";
import type {
  EditorSelection,
  ChatFailure,
  ChatProgress,
  ChatToolEvent,
  ContextUsage,
  ManualEdit,
  TurnOutcome,
  TurnActivity,
} from "./sync-types.ts";
export type { ChatToolEvent, ManualEdit, SyncState } from "./sync-types.ts";

const actionLabels: Record<string, string> = {
  create_track: "创建音轨",
  bind: "绑定音色",
  update: "更新参数",
  save: "保存工程",
  set_timeline: "设置时间线",
};
const toolLabels: Record<string, string> = {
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
) => Promise<Record<string, unknown>>;
type ChatOptions = {
  readOnly?: boolean;
  selection?: EditorSelection;
  turnId?: string;
  signal?: AbortSignal;
  onProgress?: (event: ChatProgress) => void;
};
type Turn = {
  id: string;
  cancelled: boolean;
  committing: boolean;
  activity: TurnActivity;
  steerWorker?: (text: string) => Promise<void>;
  cancelWorker?: () => void;
  completion?: Promise<ChatReply>;
};
type Terminal = {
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
  wrote?: boolean;
};
const tools = Object.entries(v2ToolSchemas).map(([name, parameters]) => ({
  name,
  parameters,
  description: name === "music_project"
    ? "Manage this desktop task’s timeline and checkpoints. Available actions: save, set_timeline, checkpoint_save, checkpoint_list, checkpoint_restore, cherry_pick. The desktop owns the project lifecycle."
    : v2ToolDescriptions[name as keyof typeof v2ToolDescriptions],
}));

function unscopedSummary(
  name: string,
  params: Record<string, unknown>,
): boolean {
  return (
    name === "music_inspect" &&
    (params.view === "summary" || params.view === undefined) &&
    ![
      "track_id",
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
    text,
    code: failure.code,
    retryable: failure.retryable,
    resume: failure.resume,
  });
}

const userMessage = (text: string): HistoryMessage => ({
  role: "user",
  content: text,
  timestamp: Date.now(),
});

export async function createDesktopChat(
  root: string,
  resources: string,
  runtime: string,
  invoke: Invoke,
  snapshot: (selection?: EditorSelection) => Promise<{ revision: number; selection?: HistoryMessage["selection"] }>,
  getAnchors: () => Promise<ContextAnchors>,
  onEdit?: (revision?: number) => void,
  onToolEvent?: (event: ChatToolEvent) => void,
  getManualEdits?: (revision: number) => ManualEdit[],
  ackManualEdits?: (throughSeq: number) => Promise<void>,
  onSyncChange?: () => void,
) {
  const file = path.join(root, "desktop-chat.json");
  const receiptFile = path.join(root, "desktop-chat-pending.json");
  type Receipt = { turnId: string; text: string; selection?: HistoryMessage["selection"]; next?: ChatHistory; ptcRecovery?: ChatHistory["ptcRecovery"] };
  let historyNotice: string | undefined;
  let chatBlocked: string | undefined;
  let receipt: Receipt | undefined;
  try {
    const value = await readJson(receiptFile) as Receipt | undefined;
    if (value !== undefined && (!value || typeof value.turnId !== "string" ||
        typeof value.text !== "string" || (value.next !== undefined &&
          (value.next?.schemaVersion !== 2 || !Array.isArray(value.next.messages) ||
           value.next.lastCommittedTurnId !== value.turnId || !value.next.lastTurnOutcome))))
      throw Error("invalid_pending_chat_history");
    receipt = value;
  } catch {
    chatBlocked = "无法读取上轮工程操作的保存记录。为避免重复执行，已暂停对话，仍可手动编辑工程。";
  }
  let history = await loadChatHistory(file).catch(async (error) => {
    if (error instanceof SyntaxError || error.message === "invalid_desktop_chat_history") {
      const backup = "desktop-chat.damaged-" + randomUUID() + ".json";
      try {
        await rename(file, path.join(root, backup));
        historyNotice = "旧聊天记录无法读取，原文件已保留为 " + backup + "。工程仍可使用。";
        return emptyHistory();
      } catch { /* Preserve the original if it cannot be moved. */ }
    }
    if (!receipt?.next) chatBlocked ??= "聊天记录暂时无法读取。已保留原文件并暂停对话，仍可手动编辑工程。";
    return emptyHistory();
  });
  let pendingSave: ChatHistory | undefined;
  if (!chatBlocked && receipt && receipt.turnId !== history.lastCommittedTurnId) {
    pendingSave = receipt.next ?? {
      ...history, lastCommittedTurnId: receipt.turnId,
      interruptedWrite: { turnId: receipt.turnId, request: receipt.text },
      ptcRecovery: receipt.ptcRecovery,
      messages: [...history.messages, { ...userMessage(receipt.text), selection: receipt.selection }],
      lastTurnOutcome: { status: "failed", text: "", failure: {
        code: "write_interrupted", retryable: false, resume: true,
        message: "上次工程写入的结果未确认，请核对当前工程后继续。",
      } },
    };
  }
  // A receipt survives a restart. Completing it never calls the model or a music tool.
  async function clearReceipt() {
    try { await rm(receiptFile, { force: true }); }
    catch { chatBlocked = "上轮操作已保存，但无法清理临时记录。请检查工程目录权限后重新打开任务。"; }
  }
  async function flushPending() {
    if (!pendingSave) return;
    const next = pendingSave;
    await writeJsonAtomic(file, next);
    history = next;
    pendingSave = undefined;
    await clearReceipt();
  }
  if (pendingSave) await flushPending().catch(() => {});
  else if (receipt && !chatBlocked) await clearReceipt();
  async function retrySave(turnId: string) {
    if (activeTurn || maintenance) throw Error("已有对话正在进行");
    const stored = pendingSave ?? history;
    if (turnId !== stored.lastCommittedTurnId || !stored.lastTurnOutcome) throw Error("这轮没有待保存的结果");
    maintenance = true;
    try {
      await flushPending();
      await ackManualEdits?.(history.lastAckedEditSeq).catch(() => {});
      onSyncChange?.();
      return history.lastTurnOutcome!;
    } finally { maintenance = false; }
  }
  let activeTurn: Turn | undefined;
  let maintenance = false;
  let liveUsage: ContextUsage | undefined;

  function syncState() {
    return {
      activeTurnId: activeTurn?.id,
      activeActivity: activeTurn?.activity,
      historyNotice: chatBlocked ?? historyNotice,
      pendingSaveTurnId: pendingSave?.lastCommittedTurnId ?? undefined,
      contextUsage: liveUsage ?? history.lastUsage ?? undefined,
      lastCommittedTurnId: history.lastCommittedTurnId ?? undefined,
      lastTurnOutcome: history.lastTurnOutcome,
    };
  }
  function prompt(
    text: string,
    config: ChatConfig,
    onDelta: (delta: string) => void,
    onThinkingDelta?: (delta: string) => void,
    replyStyle?: ReplyStyleId,
    options: ChatOptions = {},
  ): Promise<ChatReply> {
    if (chatBlocked) return Promise.reject(Error(chatBlocked));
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
    const turn: Turn = {
      id: options.turnId ?? randomUUID(),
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
      onDelta,
      onThinkingDelta,
      replyStyle,
      options,
    ).finally(() => {
      options.signal?.removeEventListener("abort", abort);
      activeTurn = undefined;
      liveUsage = undefined;
      onSyncChange?.();
    });
    return turn.completion;
  }
  async function commit(next: ChatHistory) {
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
    function stage(message: string) {
      if (turn.activity.stage !== message) {
        turn.activity.stage = message;
        onSyncChange?.();
      }
    }
    function toolEvent(event: ChatToolEvent) {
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
    let initialSnapshot: TurnSnapshot | undefined;
    let terminal: Terminal = { type: "aborted" };
    let manualEdits: ManualEdit[] = [];
    let worker: ChildProcess | undefined;
    let partial = "";
    const settlements: ToolSettlement[] = [];
    let workerStarted = false;
    let markedWrite = false;
    let interruptedWrite = history.interruptedWrite;
    let selection: HistoryMessage["selection"];
    const completedProgramWrites = new Set<string>();
    const writtenPrograms = new Set<string>();
    let recoveringProgram = false;
    let recoveryRequest = text;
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
        const state = await snapshot(options.selection);
        initialSnapshot = state;
        selection = state.selection;
        const recovery = history.ptcRecovery;
        if (recovery && (text === recovery.request || text.startsWith("请基于当前工程状态继续上一项工作。")) &&
            JSON.stringify(selection) === JSON.stringify(recovery.selection)) {
          recoveryRequest = recovery.request;
          recoveringProgram = true;
          for (const key of recovery.programs ?? []) writtenPrograms.add(key);
          for (const key of recovery.writes) completedProgramWrites.add(key);
        }
        if (options.selection?.verify && "selection_unavailable" in state && state.selection_unavailable)
          throw Error("原选区已不存在，请重新选择目标后发送。");
        manualEdits = manualEditPrefix(
          getManualEdits?.(state.revision) ?? [],
          resolveModelLimits(config.modelId, config.protocol, config),
        );
        const anchors = await getAnchors();
        mark("snapshot-ready");
        if (!turn.cancelled) {
          worker = fork(path.join(resources, "pi-worker.mjs"), [], {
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
              PATH: "",
              ...(process.env.SystemRoot
                ? { SystemRoot: process.env.SystemRoot }
                : {}),
            },
          });
          workerStarted = true;
          terminal = await receiveWorker(worker, state.revision, {
            type: "prompt", timing, readOnly: options.readOnly,
            text,
            replyStyle,
            history: { ...history, lastTurnOutcome: history.lastTurnOutcome && { ...history.lastTurnOutcome, activity: undefined }, turnOutcomes: undefined },
            state,
            anchors,
            manualEdits,
            config,
            tools: config.ptc === false ? tools : [...tools, programTool],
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
        if (worker?.connected) worker.disconnect();
      }
    }
    turn.committing = true;
    if (!turn.cancelled && terminal.type === "done" && initialSnapshot && !options.readOnly) {
      const requirement = turn.activity.corrections.at(-1) ?? text;
      const missing = missingReceipt(requirement, terminal.text ?? partial, initialSnapshot,
        settlements.filter(s => s.result && !s.result.isError && !s.uncertainWrite).map(s => s.call));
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
    if (settlements.some((settled) => settled.wrote || settled.uncertainWrite))
      failure.resume = true;
    const answer = terminal.text ?? partial;
    if (
      status === "failed" &&
      !settlements.length &&
      !answer && failure.code !== "missing_tool_receipt" && failure.code !== "model_output_limit" &&
      (terminal.compaction?.count ?? 0) <= (history.compaction?.count ?? 0)
    )
      reportFailure();
    turn.activity.durationMs = Date.now() - turn.activity.startedAt;
    const outcome: TurnOutcome = {
      status,
      text: answer,
      activity: turn.activity,
      ...(status === "failed" ? { failure } : {}),
    };
    const lastEdit = status === "completed" ? manualEdits.at(-1) : undefined;
    const current = settleHistory(
      terminal.current ?? [userMessage(text)],
      settlements,
      terminal.type !== "done" && status !== "completed",
      status === "aborted" || failure.code === "model_output_limit" ? answer : "",
    );
    if (selection && current[0]?.role === "user") current[0] = { ...current[0], selection };
    const next: ChatHistory = {
      ...history,
      ptcRecovery: (status !== "completed" || settlements.some(s=>s.call.name===PROGRAM && s.wrote && s.result?.isError)) && completedProgramWrites.size ? {request:recoveryRequest, selection, writes:[...completedProgramWrites],programs:[...writtenPrograms]} : undefined,
      interruptedWrite,
      messages: repairHistory([
        ...(terminal.history ?? history.messages),
        ...current,
      ]),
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
      lastAckedEditSeq: Math.max(history.lastAckedEditSeq, lastEdit?.seq ?? 0),
      lastTurnOutcome: outcome,
    };
    try {
      await commit(next);
    } catch (error) {
      if (markedWrite) {
        pendingSave = next;
        // If even this fails, the pre-dispatch receipt still fences replay after restart.
        await writeJsonAtomic(receiptFile, { turnId: turn.id, text, next }).catch(() => {});
        const problem = { code: "history_save_pending", retryable: false,
          message: "工程操作可能已生效，聊天记录未保存。请补存记录，无需重新执行。" };
        options.onProgress?.({ type: "failure", failure: problem });
        throw failureError(problem, answer);
      }
      if (status === "aborted")
        return {
          paused: true,
          historyError: "暂停内容已保留在记录中，写入助手上下文失败。",
        };
      throw error;
    }
    if (markedWrite) await clearReceipt();
    if (lastEdit) {
      // Recovery reconciles this persisted watermark if the edit file write fails.
      await ackManualEdits?.(lastEdit.seq).catch(() => {});
    }
    mark("turn-finished", { status });
    if (status === "aborted") return { paused: true };
    if (status === "failed") reportFailure();
    return answer;

    function reportFailure(): never {
      options.onProgress?.({ type: "failure", failure });
      throw failureError(failure, answer);
    }

    async function receiveWorker(
      child: ChildProcess,
      initialRevision: number,
      request: object,
    ): Promise<Terminal> {
      let revision = initialRevision;
      let stderr = "";
      let settled = false;
      let correction = 0;
      let programAbort: AbortController | undefined;
      let programCalls = 0, programSteps = 0;
      const pendingCorrections = new Map<number, { text: string; resolve(): void; reject(error: Error): void }>();
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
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
          resolve(value);
        }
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
        child.once("error", (error: NodeJS.ErrnoException) =>
          exited(error.code),
        );
        child.once("close", (code, signal) => {
          clearTimeout(killTimer);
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
          programAbort?.abort();
          if (child.connected) child.send({ type: "cancel" }, () => {});
          cancelTimer = setTimeout(() => {
            child.kill("SIGTERM");
            killTimer = setTimeout(() => child.kill("SIGKILL"), 500);
          }, 1500);
        };
        child.on("message", (raw) => {
          if (settled || typeof raw !== "object" || !raw) return;
          const event = raw as { type: string; [key: string]: any };
          switch (event.type) {
            case "steer-ack": {
              const item = pendingCorrections.get(event.seq);
              pendingCorrections.delete(event.seq);
              if (item && event.ok) {
                turn.activity.corrections.push(item.text);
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
            case "timing":
              mark(event.stage, event.metrics);
              break;
            case "tool":
              if (!turn.cancelled && !inFlight) {
                inFlight = handleTool(event, revision)
                  .then((next) => {
                    revision = next;
                  })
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
              break;
          }
        });
        child.send(request, (error) => {
          if (error) exited((error as NodeJS.ErrnoException).code);
        });
        if (turn.cancelled) turn.cancelWorker();
      });
      // Cancellation stops the worker's wait, but the desktop tool owns the
      // engine operation until its result or MCP deadline settles.
      await inFlight;
      return result;

      async function handleProgram(m: { [key: string]: any }, expected: number) {
        const controller = new AbortController();
        programAbort = controller;
        const entry: ToolSettlement = { call: {type:"toolCall",name:PROGRAM,id:m.id,arguments:m.params} };
        settlements.push(entry);
        const event = {type:"tool-event" as const,summary:"",turnId:turn.id,callId:m.id,name:PROGRAM,label:"运行音乐程序",startedAt:Date.now()};
        stage(event.label);toolEvent({...event,phase:"start"});
        const receipts: Record<string,unknown>[] = [];
        const writes = new Set<string>();
        const sourceKey = typeof m.params?.code === "string" ? writeFingerprint(PROGRAM,{code:m.params.code}) : "";
        let next = expected;
        let output: unknown, error: string | undefined;
        try {
          if ((m.correction ?? 0) !== correction || turn.cancelled) throw Error("plan_superseded");
          if (writtenPrograms.has(sourceKey)) throw Error("ptc_write_already_dispatched: this program made changes; inspect state and resume only missing steps");
          if (++programCalls > 8) throw Error("ptc_program_limit");
          output = await runProgram(resources, m.params?.code, controller.signal, async (name,args)=>{
            if (turn.cancelled || (m.correction ?? 0) !== correction || controller.signal.aborted) throw Error("plan_superseded");
            if (++programSteps > 128) throw Error("ptc_turn_call_limit");
            if (!Object.hasOwn(v2ToolSchemas,name) || name==="music_batch") throw Error("ptc_use_individual_music_tools");
            const key = !isReadOnlyMusicTool(name,args) ? writeFingerprint(name,args) : undefined;
            if (key && completedProgramWrites.has(key)) throw Error("ptc_write_already_dispatched: inspect state and resume remaining steps");
            let body: Record<string,unknown> | undefined;
            const subId = randomUUID();
            next = await handleTool({name,id:subId,params:args,correction:m.correction},next,
              {id:m.id,sourceKey,accept:value=>{body=value}});
            const sub = settlements[settlements.length-1];
            if (key && (sub.wrote || sub.uncertainWrite)) {writes.add(key);entry.wrote=true}
            if (sub.uncertainWrite) entry.uncertainWrite=true;
            receipts.push({step:receipts.length+1,tool:name,action:String(args.action??args.view??"").slice(0,64),
              ...(typeof args.track_id==="string"?{track_id:args.track_id.slice(0,128)}:{}),
              revision:next,status:body?.status,error_code:body?.error_code,
              ...Object.fromEntries(["track_id","clip_id","region_id","checkpoint_id","artifact","recovery_hint"].flatMap(k=>
                typeof body?.[k]==="string"?[[k,body[k].slice(0,200)]]:[]))});
            if (!body || sub.result?.isError) throw Error(String(body?.error_code ?? body?.status ?? "tool_failed"));
            return body;
          });
        } catch(e) {error = String((e as Error).message).slice(0,400)}
        finally {programAbort=undefined;if(writes.size) writtenPrograms.add(sourceKey);for(const key of writes) completedProgramWrites.add(key)}
        if (error && writes.size) recoveringProgram = true;
        const result = {status:error?"failed":"succeeded",...(error?{error_code:error,partial_write:!!entry.wrote}:{output}),steps:receipts};
        entry.result={role:"toolResult",toolCallId:m.id,toolName:PROGRAM,content:[{type:"text",text:JSON.stringify(result)}],isError:!!error,timestamp:Date.now()};
        toolEvent({...event,phase:error?"error":"done",durationMs:Date.now()-event.startedAt,...(error?{errorCode:error}:{})});
        if(child.connected && !turn.cancelled && !settled){
          const anchors = entry.wrote ? await getAnchors().catch(()=>undefined) : undefined;
          if(child.connected && !turn.cancelled && !settled) child.send({type:"tool-result",id:m.id,result,isError:!!error,
            uncertainWrite:entry.uncertainWrite,interruptedWrite,reportedRevision:next,anchors},()=>{});
        }
        return next;
      }
      async function handleTool(m: { [key: string]: any }, expected: number,
        program?: {id:string;sourceKey:string;accept:(body:Record<string,unknown>)=>void}): Promise<number> {
        if (!program && m.name===PROGRAM && config.ptc!==false) return handleProgram(m,expected);
        const params =
          m.name === "music_batch"
            ? { ...m.params, steps: normalizeBatchSteps(m.params.steps) }
            : m.params;
        const write = !isReadOnlyMusicTool(m.name, params);
        const gainTrack = initialSnapshot && !turn.activity.corrections.length ? requestedGain(text, initialSnapshot).track : undefined;
        const gainSteps = m.name === "music_mix" ? [params] : m.name === "music_batch"
          ? params.steps.filter((s: Record<string, unknown>) => s.op === "music_mix_update" || s.op === "mix_update") : [];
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
        let body;
        try {
          if (!Object.hasOwn(v2ToolSchemas, m.name))
            throw Error("unknown_music_tool");
          if ((m.correction ?? 0) < correction) {
            body = { status: "rejected", error_code: "plan_superseded", retryable: false };
          } else if (write && options.readOnly) {
            body = { status: "rejected", error_code: "read_only_explanation", retryable: false };
          } else if (gainTrack && gainSteps.some((s: Record<string, unknown>) => s.volume_db !== undefined && s.track_id !== gainTrack.track_id)) {
            body = { status: "rejected", error_code: "gain_target_mismatch", retryable: false };
          } else if (!program && write && (completedProgramWrites.has(writeFingerprint(m.name, params)) ||
            (recoveringProgram && m.name === "music_batch"))) {
            body = { status: "rejected", error_code: "ptc_write_already_dispatched", retryable: false,
              recovery_hint: "inspect receipts and dispatch remaining individual steps" };
          } else if (write && interruptedWrite) {
            body = { status: "rejected", error_code: "write_interrupted", retryable: false,
              recovery_hint: "read_current_session_summary_before_any_write" };
          } else {
            if (write && (!markedWrite || program || recoveringProgram)) {
              const record = program || completedProgramWrites.size ? {request:recoveryRequest,selection,programs:[...new Set([...writtenPrograms,...(program ? [program.sourceKey] : [])])],
                writes:[...new Set([...completedProgramWrites,...settlements.filter(e=>e.parentProgram && (e.wrote || e.uncertainWrite))
                  .map(e=>writeFingerprint(e.call.name,e.call.arguments)),writeFingerprint(m.name,params)])]} : undefined;
              await writeJsonAtomic(receiptFile, { turnId: turn.id, text, selection, ptcRecovery:record });
              markedWrite = true;
            }
            if (turn.cancelled || (m.correction ?? 0) < correction) {
              body = {status:"rejected",error_code:"plan_superseded"};
            } else body = await invoke(m.name, params, write ? expected : params.expected_revision);
          }
        } catch (error) {
          body = {
            status: write && markedWrite ? "uncertain" : "failed",
            error_code: write && markedWrite
              ? "write_outcome_uncertain"
              : write ? "write_not_started" : "tool_request_failed",
            error_category: write && markedWrite ? "uncertain" : "tool",
            retryable: false,
            ...(write && markedWrite
              ? {
                  recovery_hint:
                    "read_current_session_summary_before_any_write",
                }
              : {}),
            error: (error as Error).message,
          };
        }
        const isError = body.status !== "succeeded" || !!body.error_code;
        const uncertainWrite = write && needsRecovery(body);
        entry.uncertainWrite = uncertainWrite;
        entry.wrote = write && (!isError || uncertainWrite);
        // A resumed program can finish its remaining edits via direct tools. Keep those
        // receipts too if another model failure forces this same request to resume again.
        if (!program && recoveringProgram && entry.wrote)
          completedProgramWrites.add(writeFingerprint(m.name, params));
        const result = slimToolResponse(m.name, body);
        entry.result = {
          role: "toolResult",
          toolCallId: m.id,
          toolName: m.name,
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError,
          timestamp: Date.now(),
        };
        const acceptedRevision = !isError && typeof body.revision === "number" &&
          (write || unscopedSummary(m.name, params)) ? body.revision : undefined;
        if (acceptedRevision !== undefined && unscopedSummary(m.name, params) && Array.isArray(body.tracks))
          interruptedWrite = undefined;
        const next = acceptedRevision ?? expected;
        mark("tool-finished", { tool: m.name, durationMs: Date.now() - event.startedAt });
        if (entry.wrote) onEdit?.(next);
        toolEvent({
          ...event,
          phase: isError ? "error" : "done",
          durationMs: Date.now() - event.startedAt,
          ...(uncertainWrite ? { needsReview: true } : {}),
          ...(write && acceptedRevision !== undefined && acceptedRevision > expected
            ? { appliedRevision: acceptedRevision }
            : {}),
          ...(isError
            ? { errorCode: String(body.error_code ?? body.status).slice(0, 80) }
            : {}),
        });
        if (program) { program.accept(body); return next; }
        if (child.connected && !turn.cancelled) {
          const anchors =
            entry.wrote || unscopedSummary(m.name, params)
              ? await getAnchors().catch(() => undefined)
              : undefined;
          if (child.connected && !turn.cancelled)
            child.send(
              {
                type: "tool-result",
                id: m.id,
                result,
                isError,
                uncertainWrite, interruptedWrite,
                // A conflict reports a newer revision without authorizing a write at that revision.
                reportedRevision: body.error_code === "stale_expected_revision" && typeof body.current_revision === "number"
                  ? body.current_revision : acceptedRevision,
                anchors,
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
    activeTurn.cancelWorker?.();
  }
  async function reset() {
    if (chatBlocked) throw Error(chatBlocked);
    if (pendingSave) throw Error("请先补存上一轮聊天记录");
    if (activeTurn || maintenance) throw Error("请先暂停当前对话");
    maintenance = true;
    try {
      await ackManualEdits?.(history.lastAckedEditSeq);
      const ids = Object.keys(history.turnOutcomes ?? {});
      if (history.lastCommittedTurnId) ids.push(history.lastCommittedTurnId);
      if (ids.length) await commit({ ...emptyHistory(), turnOutcomes: Object.fromEntries(ids.map(id => [id, null])) });
      else { await rm(file, { force: true }); history = emptyHistory(); }
      onSyncChange?.();
    } finally {
      maintenance = false;
    }
  }
  async function compact(config?: ChatConfig) {
    if (chatBlocked) throw Error(chatBlocked);
    if (pendingSave) throw Error("请先补存上一轮聊天记录");
    if (activeTurn || maintenance) throw Error("请先暂停当前对话");
    maintenance = true;
    try {
      const anchors = await getAnchors();
      const result = await compactHistory(
        foldOlderTurns(history.messages, 3),
        history.compaction,
        anchors,
      );
      const limits = resolveModelLimits(
        config?.modelId ?? history.lastModelId ?? "",
        config?.protocol ?? history.lastProtocol ?? undefined,
        config,
      );
      const lastUsage = contextUsage(
        estimateTokens({
          ...result,
          anchors,
          tools,
          toolSchemaOverhead: tools.length * 12,
        }),
        limits,
        result.compaction,
      );
      const compacted = result.compaction !== history.compaction;
      await commit({ ...history, ...result, lastUsage });
      return compacted
        ? "已压缩上下文，保留最近三轮对话和工程约束。"
        : "近期对话仍在保留范围内。";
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
    steer(id: string, text: string) {
      if (!activeTurn || activeTurn.id !== id || activeTurn.cancelled || activeTurn.committing || !activeTurn.steerWorker)
        return Promise.reject(Error("当前回合暂不能接受纠正"));
      if (!text.trim() || text.length > 16000) return Promise.reject(Error("无效纠正内容"));
      return activeTurn.steerWorker(text);
    },
    close,
    reset,
    compact,
    syncState,
    retrySave,
    ackedEditSeq: () => history.lastAckedEditSeq,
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
