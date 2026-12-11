import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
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
  ChatFailure,
  ChatProgress,
  ChatToolEvent,
  ContextUsage,
  ManualEdit,
  TurnOutcome,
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
  turnId?: string;
  signal?: AbortSignal;
  onProgress?: (event: ChatProgress) => void;
};
type Turn = {
  id: string;
  cancelled: boolean;
  committing: boolean;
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
  description: v2ToolDescriptions[name as keyof typeof v2ToolDescriptions],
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
function failureError(failure: ChatFailure) {
  return Object.assign(Error(failure.message), {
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
  snapshot: () => Promise<{ revision: number }>,
  getAnchors: () => Promise<ContextAnchors>,
  onEdit?: (revision?: number) => void,
  onToolEvent?: (event: ChatToolEvent) => void,
  getManualEdits?: (revision: number) => ManualEdit[],
  ackManualEdits?: (throughSeq: number) => Promise<void>,
  onSyncChange?: () => void,
) {
  const file = path.join(root, "desktop-chat.json");
  let history = await loadChatHistory(file);
  let activeTurn: Turn | undefined;
  let maintenance = false;
  let liveUsage: ContextUsage | undefined;

  function syncState() {
    return {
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
    if (activeTurn || maintenance)
      return Promise.reject(Error("已有对话正在进行"));
    if (options.turnId && options.turnId === history.lastCommittedTurnId) {
      const outcome = history.lastTurnOutcome;
      if (outcome?.status === "aborted")
        return Promise.resolve({ paused: true });
      if (outcome?.failure) {
        options.onProgress?.({ type: "failure", failure: outcome.failure });
        return Promise.reject(failureError(outcome.failure));
      }
      return Promise.resolve(outcome?.text ?? "");
    }
    const turn: Turn = {
      id: options.turnId ?? randomUUID(),
      cancelled: !!options.signal?.aborted,
      committing: false,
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
    let terminal: Terminal = { type: "aborted" };
    let manualEdits: ManualEdit[] = [];
    let worker: ChildProcess | undefined;
    let partial = "";
    const settlements: ToolSettlement[] = [];
    let workerStarted = false;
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
        const state = await snapshot();
        manualEdits = manualEditPrefix(
          getManualEdits?.(state.revision) ?? [],
          resolveModelLimits(config.modelId, config.protocol, config),
        );
        const anchors = await getAnchors();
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
            type: "prompt",
            text,
            replyStyle,
            history,
            state,
            anchors,
            manualEdits,
            config,
            tools,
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
      !answer &&
      (terminal.compaction?.count ?? 0) <= (history.compaction?.count ?? 0)
    )
      reportFailure();
    const outcome: TurnOutcome = {
      status,
      text: answer,
      ...(status === "failed" ? { failure } : {}),
    };
    const lastEdit = status === "completed" ? manualEdits.at(-1) : undefined;
    const current = settleHistory(
      terminal.current ?? [userMessage(text)],
      settlements,
      terminal.type !== "done" && status !== "completed",
      status === "aborted" ? answer : "",
    );
    const next: ChatHistory = {
      ...history,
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
      lastCommittedTurnId: turn.id,
      lastAckedEditSeq: Math.max(history.lastAckedEditSeq, lastEdit?.seq ?? 0),
      lastTurnOutcome: outcome,
    };
    try {
      await commit(next);
    } catch (error) {
      if (status === "aborted")
        return {
          paused: true,
          historyError: "暂停内容已保留在记录中，写入助手上下文失败。",
        };
      throw error;
    }
    if (lastEdit) {
      // Recovery reconciles this persisted watermark if the edit file write fails.
      await ackManualEdits?.(lastEdit.seq).catch(() => {});
    }
    if (status === "aborted") return { paused: true };
    if (status === "failed") reportFailure();
    return answer;

    function reportFailure(): never {
      options.onProgress?.({ type: "failure", failure });
      throw failureError(failure);
    }

    async function receiveWorker(
      child: ChildProcess,
      initialRevision: number,
      request: object,
    ): Promise<Terminal> {
      let revision = initialRevision;
      let stderr = "";
      let settled = false;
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
        turn.cancelWorker = () => {
          if (settled || cancelTimer) return;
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

      async function handleTool(m: { [key: string]: any }, expected: number) {
        const params =
          m.name === "music_batch"
            ? { ...m.params, steps: normalizeBatchSteps(m.params.steps) }
            : m.params;
        const write = !isReadOnlyMusicTool(m.name, params);
        const entry: ToolSettlement = {
          call: {
            type: "toolCall",
            id: m.id,
            name: m.name,
            arguments: m.params,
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
        onToolEvent?.({ ...event, phase: "start" });
        let body;
        try {
          if (!Object.hasOwn(v2ToolSchemas, m.name))
            throw Error("unknown_music_tool");
          body = await invoke(
            m.name,
            params,
            write ? expected : params.expected_revision,
          );
        } catch (error) {
          body = {
            status: write ? "uncertain" : "failed",
            error_code: write
              ? "write_outcome_uncertain"
              : "tool_request_failed",
            error_category: write ? "uncertain" : "tool",
            retryable: false,
            ...(write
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
        const result = slimToolResponse(m.name, body);
        entry.result = {
          role: "toolResult",
          toolCallId: m.id,
          toolName: m.name,
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError,
          timestamp: Date.now(),
        };
        const next =
          !isError &&
          typeof body.revision === "number" &&
          (write || unscopedSummary(m.name, params))
            ? body.revision
            : expected;
        if (entry.wrote) onEdit?.(next);
        onToolEvent?.({
          ...event,
          phase: isError ? "error" : "done",
          durationMs: Date.now() - event.startedAt,
          ...(isError
            ? { errorCode: String(body.error_code ?? body.status).slice(0, 80) }
            : {}),
        });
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
                uncertainWrite,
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
    if (activeTurn || maintenance) throw Error("请先暂停当前对话");
    maintenance = true;
    try {
      await ackManualEdits?.(history.lastAckedEditSeq);
      await rm(file, { force: true });
      history = emptyHistory();
      onSyncChange?.();
    } finally {
      maintenance = false;
    }
  }
  async function compact(config?: ChatConfig) {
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
    close,
    reset,
    compact,
    syncState,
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
    tools.filter((tool) => tool.result).map((tool) => [tool.call.id, tool]),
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
