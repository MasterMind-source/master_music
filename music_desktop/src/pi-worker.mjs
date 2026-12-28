import { budgetActiveScoreMessages } from "./score-budget.ts";
// This process has a task-private HOME, no shell tools and no direct file or engine tools.
import { ProxyAgent, setGlobalDispatcher } from "undici";
import { lifecycle } from "./lifecycle.ts";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AssistantMessageEventStream,
  normalizeContext,
  parseStreamingJson,
} from "@earendil-works/pi-ai";
import { Agent } from "@earendil-works/pi-agent-core";
import { streamSimple as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { streamSimple as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple as messages } from "@earendil-works/pi-ai/api/anthropic-messages";
import { streamSimple as gemini } from "@earendil-works/pi-ai/api/google-generative-ai";

import {
  canCompactHistory,
  contextUsage,
  emptyUsage,
  estimateTokens,
  measuredInput,
  writableChatLimits, inputBreakdown,
  normalizeProtocol,
  resolveModelLimits,
  serializeProjectSnapshot,
  sentOutputCap,
} from "./context-manager.ts";
import {
  verifySkillMessages, COMPOSITION_GUIDANCE, prepareMixArguments, VOCAL_GUIDANCE, vocalGuidanceFor, vocalMixGuidanceFor,
  ExecutionBudgetTracker, openAIStreamUsage, v2VocalPatchSchemaForModel,
} from "../../music_agent_core/index.ts";
import {
  compactHistory, editorAnchorBlocks, emergencyToolGroups, emergencyToolResults, estimatedRequestTokens,
  foldOlderTurns, projectOldTurns, requestPrefix, requestSystemPrompt, summaryBlock, taskTool, userMessage, xml,
} from "./context-optimizer.ts";
import { modelThinking } from "./composer-options.ts";
import { confirmedGainReply, exactGainEdit } from "./chat-verification.ts";
import { resolveReplyStyle } from "./reply-styles.ts";
import { PROGRAM, programSourceBytes } from "./ptc.ts";

const adapters = new Map([
  ["openai-completions", completions],
  ["openai-responses", responses],
  ["anthropic-messages", messages],
  ["google-generative-ai", gemini],
]);
const OUTPUT_FLOOR = 8192;
const OUTPUT_HEADROOM = 12_288;

function providerErrorBody(message) {
  const start = message.indexOf("{");
  if (start === -1) return { reason: message };
  // SDKs can attach the entire response body, including echoed request metadata.
  const prefix = message.slice(0, start);
  const status = Number(prefix.match(/\b[45]\d{2}\b/)?.[0]) || undefined;
  try {
    const body = JSON.parse(message.slice(start));
    const detail = body?.error ?? body;
    const reason = typeof detail === "string" ? detail : detail?.message;
    return { reason: typeof reason === "string" ? reason : prefix, status, code: detail?.code };
  } catch {
    return { reason: prefix, status }; // Keep only the SDK diagnostic for a truncated body.
  }
}

function safeError(error, { apiKey, proxyUrl } = {}) {
  const message = typeof error === "string" ? error : error?.errorMessage ?? error?.message;
  const detail = providerErrorBody(typeof message === "string" ? message : "模型请求未完成");
  const status = error?.status ?? error?.statusCode ?? detail.status ??
    (Number.isInteger(detail.code) ? detail.code : undefined);
  let reason = detail.reason;
  if (apiKey) reason = reason.replaceAll(apiKey, "[redacted]");
  if (proxyUrl) {
    const proxy = new URL(proxyUrl);
    const user = decodeURIComponent(proxy.username), pass = decodeURIComponent(proxy.password);
    if (user || pass) {
      for (const token of [Buffer.from(user + ":" + pass).toString("base64"), proxy.username, proxy.password, user, pass])
        if (token) reason = reason.replaceAll(token, "[redacted]");
    }
  }
  // Keep the reason before any serialized headers, credentials or stack trace.
  reason = reason
    .split(
      /[\r\n]|\b(?:authorization|proxy-authorization|x-api-key|x-goog-api-key|api[_-]?key|cookie)["']?\s*[:=]/i,
      1,
    )[0]
    .replace(/https?:\/\/[^\s/]+@/gi, "[redacted]@")
    .replace(/\b(?:Bearer|Basic)\s+[^\s",}]+/gi, "[redacted]")
    .replace(/\b(?:sk-[\w-]+|AIza[\w-]+)/g, "[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 400);
  return [
    Number.isInteger(status) ? `HTTP ${status}` : "",
    reason || "模型请求未完成",
  ]
    .filter(Boolean)
    .join(" ");
}
// Only the optional reasoning-effort hint depends on the operation.
function isProjectQuery(text = "", tracks = []) {
  if (text.length > 100) return false;
  const request = text.trim().replace(/[。！？.!?]+$/, "").replace(/^(?:请|帮我|please\s+)\s*/i, "");
  if (/^(?:保存工程|查看工程状态|(?:创建|保存|查看|列出|恢复)?检查点|save project|(?:create |list |restore )?checkpoints?)$/i.test(request)) return true;
  const control = request.replace(/^(?:查看|检查|报告|调整|设置|把|将|(?:show|check|set|adjust)\s+)\s*/i, "");
  if (/^(?:工程|项目)?(?:速度|tempo|bpm|拍号)(?:\s*(?:调到|调为|改成|改为|设为|设置为|提高|降低|to)?\s*\d+(?:[./]\d+)?\s*(?:bpm)?)?$/i.test(control) ||
      /^\d+(?:\.\d+)?\s*bpm$/i.test(control)) return true;
  const mix = /^(?:音量|增益|声像|静音|独奏|volume|gain|pan|mute|solo)(?:\s*(?:调到|设为|调低|调高|降低|提高|偏左|偏右|to|by)?\s*(?:一点|[+-]?\d+(?:\.\d+)?\s*(?:dB|分贝|%)?))?$/i;
  if (mix.test(control.replace(/^(?:各轨|这条轨道|这条轨|这轨|该轨|选中轨道|第\d+轨)的?/, ""))) return true;
  if (/编曲|编排|乐句|配器|旋律|节奏|鼓花|力度|律动|过渡|段落|主歌|副歌|arrang|phrase|melod|rhythm|humaniz|transition|chorus/i.test(control)) return false;
  return tracks.some(({ name }) => {
    if (!name || !control.startsWith(name)) return false;
    const edit = control.slice(name.length).replace(/^的?\s*/, "");
    return mix.test(edit) || /^(?:降|升|降低|提高|调低|调高)\s*\d+(?:\.\d+)?\s*(?:dB|分贝)$/i.test(edit);
  });
}
function turnGuidance(message) {
  const { replyStyle: style, readOnly, composing, creationMode } = message;
  const prompt = [
    ...(composing ? [
      COMPOSITION_GUIDANCE,
      "对照实际音符核对乐句是否回应意图，允许刻意重复与留白。",
      "需要表情时用 music_revise 塑造力度弧线（velocity_curve）、律动（groove_shift）、扫弦（strum）或控制器起伏（cc_envelope）。",
    ] : []),
    ...(creationMode === "guided"
      ? ["引导追问模式：新创作时结合用户描述、蓝图和已有回答判断方向。方向清楚或用户想直接开始时，不追问，直接创作。仅在关键创作方向确实不清楚时，先不编辑，最多对齐一轮。给出听感或画面有明显差异的具体选项。用户可以只回一句、混合选项或跳过提问直接开始，随后按其意图创作。未指定人声时默认纯器乐，区分歌词文本、MIDI 声乐旋律参考线和实际合成声音，不虚构真人演唱。始终遵守本轮编辑权限。"]
      : composing
        ? ["自由直写模式：除非用户明确要求歌词或人声旋律，默认按完整纯器乐编曲直接创作，由音乐意图决定主奏、织体与段落走向。"]
        : []),
    ...(readOnly ? ["本轮仅提供建议。只查询工程状态，不写入、不调用外部服务、不提出宿主执行请求。"] : []),
    ...(message.hostActions && !readOnly ? [
      '需要用户授权的操作仅可在最终回复中单独输出一个 JSON 对象，例如 {"hostAction":{"kind":"restyle","params":{"styleId":"jazz_swing"}}}。不加引号或代码围栏，不声称已执行。禁止用工具或程序代为交付文件。',
      "可提议 reference(operation=pick/list/get/save，后两者需 assetId)、style(operation=list/get/blueprint/arranger_list/arranger_get，单项需 id)、blend(styleIds)、transcribe(可选 assetId)、restyle(styleId)、optimizeMix(隔离候选，可选 targetTrackIds)、vocalRetune(trackId,regionId)、exportVocalBundle(deliverables,vocalTrackIds，可选 masterTrimDb,tailSeconds)。不提供路径或授权参数。",
      "普通直接混音可用 music_mix。要求隔离混音候选、等响 A/B 或主唱去齿音优化候选时，只读核对音轨后直接提议 optimizeMix，参数仅可含 targetTrackIds。宿主确认后才把原请求交给 mixOnly 执行。禁止在提议回合用 music_mix、批量或程序先调电平、挂效果或写工程。",
      message.confirmationLimits?.beforeDraft
        ? "对待确认的修音请求，按授权用 music_inspect(view=vocal_edits)、music_analyze(mode=vocal_notes) 核对片段、音高和持续音，直接提议 vocalRetune，仅传 trackId、regionId。本轮禁止 music_revise(action=vocal_patch) 暂存或锁定候选。"
        : "修音咨询只读答疑。用户明确要求直接修音或生成修音试听候选时，核对目标后用 music_revise(action=vocal_patch) 暂存隔离候选并准备试听。试听后由用户决定是否采纳时，直接生成候选，无需事先出卡；用户明确要求先确认生成时才提议 vocalRetune。",
    ] : []),
    ...(message.confirmedVocalTarget ? ["宿主已确认生成选定片段的修音候选，仅按原请求在隔离候选内暂存，等待用户采纳。"] : []),
    xml("reply_style", resolveReplyStyle(style)),
  ];
  if (message.confirmationLimits?.consultation)
    return prompt.join("\n\n") + "\n本轮只读答疑，不得暂存修音候选或提出执行请求。";
  if (message.confirmationLimits?.beforeDraft)
    return prompt.join("\n\n") + "\n本轮等待用户确认，只可查询和提议，不得写入或暂存。";
  const text = message.text ?? "";
  const retune = message.vocalTask ? "\n\n" + VOCAL_GUIDANCE : vocalGuidanceFor(text);
  // Keep inferred retune guidance in the user tail without preselecting a host workflow.
  if (message.confirmationLimits?.beforeLive)
    return prompt.join("\n\n") + retune + "\n仅可隔离试听，禁止修改实时工程。";
  const mix = retune ? "" : vocalMixGuidanceFor(text, message.state.tracks);
  return prompt.join("\n\n") + mix + (retune || vocalGuidanceFor(text, message.state.tracks));
}

const waiting = new Map();
let continuationReply;
let mixBudgetReply;
function checkMixRequestBudget(estimate, signal) {
  if (!process.connected || signal?.aborted || mixBudgetReply) return false;
  return new Promise(resolve => {
    const abort = () => finish(false);
    function finish(ok) {
      signal?.removeEventListener("abort", abort);
      mixBudgetReply = undefined;
      resolve(ok);
    }
    mixBudgetReply = finish;
    signal?.addEventListener("abort", abort, { once: true });
    send({ type: "mix-request-budget", ...estimate });
  });
}
function checkContinuation(binding, start, signal) {
  if (!process.connected || signal?.aborted || continuationReply) return false;
  return new Promise(resolve => {
    const abort = () => finish(false);
    function finish(ok) {
      signal?.removeEventListener("abort", abort);
      continuationReply = undefined;
      resolve(ok);
    }
    continuationReply = finish;
    signal?.addEventListener("abort", abort, { once: true });
    send({ type: "continuation-check", binding, start });
  });
}
let agent;
let plannedCorrection = 0;
let localReply;
let cancelled = false;
const send = (message) => {
  if (process.connected) process.send(message);
};
lifecycle("agent-worker", "start");
process.on("exit", code => lifecycle("agent-worker", "exit", { code }));
process.on("disconnect", () => {
  lifecycle("agent-worker", "parent-disconnected");
  agent?.abort();
  process.exit(0);
});

function toolResult(id, name, params, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    function settle(result, error) {
      waiting.delete(id);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(result);
    }
    const abort = () =>
      settle(undefined, signal.reason ?? Error("tool_cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    waiting.set(id, (result) => settle(result));
    send({ type: "tool", id, name, params, correction: plannedCorrection });
  });
}

function modelError(error, response) {
  const messages = [
    error?.errorMessage,
    error?.message,
    typeof error === "string" ? error : "",
  ].filter(message => typeof message === "string" && message);
  const bodies = messages.map(providerErrorBody);
  const codes = [error?.code, error?.error?.code, error?.cause?.code, error?.cause?.error?.code,
    ...bodies.map(body => body.code)];
  const reason = [...messages, ...codes].filter(Boolean).join(" ");
  const status =
    response?.status >= 400
      ? response.status
      : Number(
          error?.status ??
            error?.statusCode ??
            bodies.find(body => body.status)?.status ??
            reason
              .match(/(?:^|\bHTTP\s+|\()[45]\d{2}(?=\b)/i)?.[0]
              .match(/[45]\d{2}/)?.[0],
        );
  const windowExceeded = codes.includes("context_window_exceeded") || /\bcontext_window_exceeded\b/i.test(reason);
  const context = windowExceeded ||
    /context_length_exceeded|context (?:window|length|limit)|maximum context|prompt is too long|input (?:is )?too (?:long|large)|input token count.*exceeds|tokens? exceed.*limit/i.test(
      reason,
    );
  const transient =
    status === 408 ||
    status === 429 ||
    (status >= 500 && status <= 599) ||
    (!status &&
      /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|UND_ERR|network|connection (?:error|reset|closed|terminated)|socket|fetch failed|terminated|premature|model_empty_response|model_stream_aborted|stream ended without|stream (?:closed|ended) before|model_(?:ttfb|idle)_timeout|overloaded_error/i.test(
        reason,
      ));
  const headers = response?.headers ?? error?.headers;
  const retryAfter = headers?.get?.("retry-after") ?? headers?.["retry-after"];
  const wait =
    retryAfter == null
      ? 0
      : /^\d+(?:\.\d+)?$/.test(String(retryAfter).trim())
        ? Number(retryAfter) * 1000
        : Math.max(0, Date.parse(retryAfter) - Date.now());
  return {
    context,
    transient,
    wait: Number.isFinite(wait) ? wait : 0,
    code: context
      ? (windowExceeded ? "context_window_exceeded" : "context_length_exceeded")
      : status
        ? "http_" + status
        : (reason.match(/model_(?:(?:ttfb|idle)_timeout|empty_response|stream_aborted|input_budget_exceeded)|input_tokens_exceeded|wall_clock_exceeded|skill_digest_mismatch/)?.[0] ??
          "model_request_failed"),
    status,
  };
}

function currentHasToolResult(messages) {
  return messages.slice(messages.findLastIndex(message => message.role === "user") + 1)
    .some(message => message.role === "toolResult");
}

function effectiveOutput(event) {
  if (event.type === "done" || event.type === "toolcall_end") return true;
  if (event.type === "toolcall_start") {
    const call = event.partial?.content?.[event.contentIndex];
    return !!(call?.id && call?.name);
  }
  return ["text_delta", "thinking_delta", "toolcall_delta"].includes(event.type) &&
    typeof event.delta === "string" && event.delta.trim().length > 0;
}

function withDeadline(work, controller, ms, code, signal) {
  return new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      callback(value);
    };
    const abort = () => finish(reject, signal.reason ?? Error("aborted"));
    const timer = setTimeout(() => {
      const error = Error(code);
      finish(reject, error);
      controller.abort(error);
    }, ms);
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(work)
      .then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
  });
}

const summaryOverhead = estimateTokens(summaryBlock({ summary: "", recentIntents: [], recentErrors: [] }));

function turnDirectives(message, retryWithResults, gainEdit) {
  const { state, anchors, recoveredWrites, skillContext, requestedVelocityEdit } = message;
  const { interruptedWrite } = message.history;
  return [
    "本轮指令（来自编辑器）",
    ...(!message.refining && !message.mixOnly ? [turnGuidance(message)] : []),
    ...(gainEdit ? [
      xml("requested_gain_edit", { target_source: gainEdit.source, track_id: gainEdit.track.track_id,
        from_db: gainEdit.track.volume_db, requested_db: gainEdit.targetDb, expected_revision: state.revision }),
      "这是本次请求的编辑目标，尚未执行。明确点名优先于选区；遵守锁定范围，用工具操作后再确认。",
    ] : []),
    ...(requestedVelocityEdit ? [
      xml("requested_velocity_edit", requestedVelocityEdit),
      "requested_velocity_edit 来自编辑器已解析的本轮目标。用 music_arrange 按这些参数执行一次，再根据回执说明音符数、锁定或冲突。",
    ] : []),
    ...editorAnchorBlocks(anchors),
    ...(anchors.appliedMix ? [xml("applied_mix", anchors.appliedMix),
      "上次已采纳的混音记录仅作背景。以当前工程为准，不要重复执行。"] : []),
    ...(interruptedWrite ? [
      xml("interrupted_write", interruptedWrite),
      "上次工程写入的结果未确认。请由桌面重新打开工程核对磁盘，再按原请求核对相关轨道或片段，不要自动重写。本轮回执 project_state.uncertain=false 表示已解除恢复锁。",
    ] : []),
    ...(recoveredWrites?.length ? [
      xml("recovered_writes", recoveredWrites),
      "这些是上次已确认的单步写入。版本对应写入时的工程会话。用当前快照核对写入，仅执行原请求中缺失的步骤。",
    ] : []),
    ...(retryWithResults ? ["上次相同请求未完成，已有工具结果保留在历史中。目标、范围和工程版本仍一致时复用已确认的结果；不要重复已成功的写入。若目标或版本变化，先核实相关状态。逐项对照原请求和成功的工具调用，用户明确要求但尚未执行的操作仍须完成；快照中有相似信息不能代替用户要求的查询。"] : []),
    ...(skillContext ? [skillContext] : []),
  ].join("\n");
}

function isOfficialFlash(model) {
  return model.id === "deepseek-flash" && model.api === "openai-completions" &&
    /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/i.test(model.baseUrl);
}

function outputBytesMeter() {
  const text = new Map();
  const calls = new Map();
  let content = [];
  return {
    observe(event, assistant) {
      content = assistant?.content ?? content;
      const index = event.contentIndex;
      if (event.type === "text_delta") {
        text.set(index, (text.get(index) ?? "") + event.delta);
      } else if (event.type === "text_end") {
        text.set(index, event.content);
      } else if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end") {
        const entry = calls.get(index) ?? { json: "" };
        if (event.type === "toolcall_delta") entry.json += event.delta;
        const call = event.toolCall ?? content[index];
        if (call?.type === "toolCall" && (!call.argumentsError || !entry.call)) entry.call = { ...call };
        calls.set(index, entry);
      }
    },
    snapshot() {
      for (const [index, block] of content.entries()) {
        if (block.type === "text" && block.text) text.set(index, block.text);
        if (block.type === "toolCall") {
          const entry = calls.get(index) ?? { json: "" };
          if (!block.argumentsError || !entry.call) entry.call = block;
          calls.set(index, entry);
        }
      }
      let text_bytes = 0, tool_argument_bytes = 0, ptc_source_bytes = 0;
      for (const prose of text.values()) text_bytes += Buffer.byteLength(prose);
      for (const { json, call } of calls.values()) {
        // Use the streamed JSON when available, including whitespace and truncated arguments.
        let serialized = json;
        if (!serialized && call?.arguments && !call.argumentsError) {
          try { serialized = JSON.stringify(call.arguments); } catch { /* No serializable snapshot. */ }
        }
        const bytes = Buffer.byteLength(serialized ?? "");
        const args = call?.name === PROGRAM && json && typeof call.arguments?.code !== "string"
          ? parseStreamingJson(json) : call?.arguments;
        tool_argument_bytes += bytes;
        ptc_source_bytes += Math.min(bytes, programSourceBytes(call?.name, args));
      }
      return { text_bytes, tool_argument_bytes, ptc_source_bytes, output_bytes: text_bytes + tool_argument_bytes };
    },
  };
}

function remainingOutput(model, context, cap, input) {
  return Math.min(clampMaxTokensToContext(model, context, cap), model.contextWindow - Math.ceil(input) - 4096);
}

function modelSummary(adapter, model, source, options, startMeter, calibration) {
  const flash = isOfficialFlash(model);
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const context = normalizeContext({
    messages: [
      {
        role: "system",
        content:
          "把上次摘要和随后按轮编号的记录当作历史数据。用三栏更新编曲摘要：用户偏好与禁忌、已确认的创作决定及原因、待试听或待确认事项。保留仍有效的旧条目，用户改口时替换旧决定，已解决的待办移除。区分用户确认与助手建议，不推测原因，不抄写当前轨道参数、锁定或校准值。没有依据的栏写「无」，总计不超过 1000 字。",
        tools: [],
        timestamp: Date.now(),
      },
      userMessage(source),
    ],
  });
  const estimate = estimateTokens(context.messages);
  const maxTokens = remainingOutput(model, context, Math.min(model.maxTokens, 1000), estimate * calibration);
  if (maxTokens < 1) return Promise.resolve(undefined);
  const meter = startMeter(estimate);
  let status = "failed";
  let response;
  return withDeadline(
    async () => {
      // Pi emits DeepSeek's explicit thinking=disabled only for a
      // reasoning-capable model with no effort requested.
      const stream = await adapter(flash ? { ...model, reasoning: true } : model, context, {
        apiKey: options.apiKey,
        fetch: async (input, init) => {
          signal.throwIfAborted();
          meter.sent();
          const http = await (options.fetch ?? globalThis.fetch)(input, { ...init, signal });
          response = http;
          return http;
        },
        onResponse: headers => { response = headers; meter.sent(); },
        signal,
        maxRetries: 0,
        maxTokens,
        onPayload: meter.onPayload,
        onProviderStreamEvent: meter.onProviderStreamEvent,
      });
      for await (const event of stream) {
        signal.throwIfAborted();
        meter.observe(event);
        if (event.type === "error") {
          if (event.error?.stopReason === "aborted") throw Error("model_stream_aborted");
          throw event.error;
        }
        if (event.type === "done") {
          const result = await stream.result();
          signal.throwIfAborted();
          meter.observe(event, result);
          meter.settle(result.usage);
          if (result.stopReason === "aborted") throw Error("model_stream_aborted");
          if (result.stopReason !== "stop") return undefined;
          status = "succeeded";
          return result.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n");
        }
      }
      return undefined;
    },
    controller,
    flash ? 15_000 : 4000,
    "compaction_summary_timeout",
    options.signal,
  ).catch(error => {
    meter.settle(error?.usage, modelError(error, response).status >= 400);
    throw error;
  }).finally(() => {
    try {
      meter.finish(options.signal?.aborted ? "aborted" : status, options.signal?.aborted);
    } finally {
      controller.abort();
    }
  });
}

export function requestWaitPolicy(effort, toolFollowup, baseMs = 45_000) {
  const high = ["high", "xhigh", "max"].includes(effort);
  const tier = Number(high) + Number(toolFollowup);
  return { high, firstLimit: baseMs * [1, 2, 4][tier], waitBudget: baseMs * [2, 8 / 3, 4][tier],
    retryFirstTimeout: tier !== 2 };
}

export function createRequestStream(
  adapter,
  message,
  limits,
  { firstByteMs = 45_000, idleMs = 60_000, backoffMs = 250, checkMixBudget } = {},
) {
  const writableChat = !message.readOnly && !message.refining && !message.mixOnly;
  const budget = new ExecutionBudgetTracker({
    ...(writableChat && { maxInputTokens: writableChatLimits.maxInputTokensPerRound, maxWallClockMs: writableChatLimits.maxWallClockMs }),
    ...(message.inputLimit !== undefined && { maxInputTokensPerRound: message.inputLimit }),
    ...message.budgetLimits,
  });
  let requestCount = 0, retries = 0;
  let continuation = message.continuation;
  let continued = false;
  const split = inputBreakdown();
  const skillLoads = new Map();
  function turnUsage() {
    const { rawInputTokens, missInputTokens, settledMissInputTokens, outputTokens } = budget.snapshot();
    return { turnInputTokens: rawInputTokens, turnOutputTokens: outputTokens,
      turnMissInputTokens: missInputTokens, turnSettledMissInputTokens: settledMissInputTokens };
  }
  let previousPrefix, previousModel;
  function resetCachePrediction() {
    budget.resetCachePrediction();
    previousPrefix = undefined;
    send({ type: "cache-prediction-reset" });
  }

  function usageMeter(requestNumber, attempt, prediction, { onPayload, onProviderStreamEvent } = {}) {
    const { raw: predictedRaw, miss: predictedMiss, wrapUp } = prediction;
    let sent = false, terminal = false, latest, pendingAbort;
    let previous = inputBreakdown();
    let reasoning, stopReason, effectiveMaxTokens;
    const bytes = outputBytesMeter();
    function record(sample) {
      const snapshot = budget.recordAttemptUsage(requestNumber, attempt, sample);
      terminal = snapshot.terminal;
      const value = sample.usage;
      const parts = inputBreakdown(value);
      const nextReasoning = Number.isSafeInteger(value?.reasoning) &&
        value.reasoning >= 0 && value.reasoning <= snapshot.output ? value.reasoning : undefined;
      for (const key of Object.keys(parts)) split[key] += parts[key] - previous[key];
      if (split.reasoning_tokens !== undefined || (nextReasoning ?? 0) > 0)
        split.reasoning_tokens = (split.reasoning_tokens ?? 0) + (nextReasoning ?? 0) - (reasoning ?? 0);
      previous = parts;
      reasoning = nextReasoning;
      const update = { type: "meter", requestNumber, attempt, sample, split: { ...split }, predictedMiss, wrapUp };
      if (budget.signal.aborted) {
        pendingAbort = update;
        budget.signal.throwIfAborted();
      }
      send(update);
    }
    function measured(value) {
      // Normalized adapters initialize usage with zero placeholders. A sent
      // attempt without a usable snapshot is charged its full raw estimate.
      if (!Number.isSafeInteger(value?.input) || value.input < 0 || !measuredInput(value))
        return undefined;
      const { input, output, cacheRead, cacheWrite, reasoning } = value;
      return { input, output, cacheRead, cacheWrite, reasoning,
        cacheBreakdownReliable: value.cacheBreakdownReliable !== false && cacheRead > 0 };
    }
    function observePartial(usage) {
      if (!usage || terminal || pendingAbort || JSON.stringify(usage) === JSON.stringify(latest)) return;
      latest = usage;
      record({ state: "measured", terminal: false, usage });
    }
    function settle(value, rejected = false) {
      if (terminal || pendingAbort) return;
      const usage = latest = measured(value) ?? latest;
      if (rejected) record({ state: "rejected", usage });
      else if (usage) record({ state: "measured", terminal: true, usage });
      else if (sent) record({ state: "missing_usage", terminal: true, predictedRaw });
      else record({ state: "failed_before_send" });
    }
    record({ state: "initial", predictedRaw });
    return {
      settle,
      sent() {
        if (sent) return;
        sent = true;
        record({ state: "missing_usage", terminal: false, predictedRaw });
      },
      observe(event, assistant = event.message ?? event.error ?? event.partial) {
        bytes.observe(event, assistant);
        sent ||= event.type !== "error";
        const usage = measured(assistant?.usage);
        if (event.type === "done" || event.type === "error") {
          stopReason = event.reason === "length" || event.message?.stopReason === "length" ? "length" : assistant?.stopReason ?? event.reason;
          latest = usage ?? latest;
        } else observePartial(usage);
      },
      onProviderStreamEvent(event, selected) {
        observePartial(measured(openAIStreamUsage(event, selected.api)));
        return onProviderStreamEvent?.(event, selected);
      },
      async onPayload(payload, selected) {
        const replacement = await onPayload?.(payload, selected);
        effectiveMaxTokens = sentOutputCap(replacement === undefined ? payload : replacement);
        return replacement;
      },
      finish(status, aborted) {
        try {
          settle();
        } finally {
          send({ type: "output-accounting", status: pendingAbort ? "failed" : status, accounting: {
            request_seq: requestNumber, attempt, ...bytes.snapshot(), output_tokens: latest?.output ?? 0,
            ...(reasoning !== undefined && { reasoning_tokens: reasoning }),
            effectiveMaxTokens, stopReason: stopReason ?? (aborted ? "aborted" : "error"),
          } });
          if (pendingAbort) send(pendingAbort);
        }
      },
    };
  }
  const audit = message.history.messages;
  const { messages: projected, minKeep } = projectOldTurns(message.history);
  let history = projected;
  const foldHistory = (keep, target) => foldOlderTurns({ ...message.history, messages: history }, keep, target);
  let firstPacket = true;
  let compaction = message.history.compaction;
  const composing = message.composing && writableChat;
  let wrapUp, wrapUpPending, wrapUpSent;
  let headroomHint = false;
  let usage = message.history.lastUsage;
  let calibration = 1;
  let text = "";
  let thinking = "";
  let failure;
  let diagnostics;
  let uncertainWrite = false;
  let toolReturned = false;
  let foldedResults = new Map();
  let interruptedWrite = message.history.interruptedWrite;
  const lastUser = audit.findLastIndex(entry => entry.role === "user");
  const lastPrompt = lastUser < 0 ? undefined : audit[lastUser].content;
  const retryWithResults = message.history.lastTurnOutcome?.status === "failed" &&
    JSON.stringify(audit[lastUser]?.selection) === JSON.stringify(message.state.selection) &&
    (typeof lastPrompt === "string" ? lastPrompt : lastPrompt?.map(part => part.text ?? "").join("")) === message.text &&
    lastUser >= 0 && audit.slice(lastUser + 1).some(entry => entry.role === "toolResult" && !entry.isError);
  let focused = !message.mixOnly && !message.vocalTask && !message.composing && isProjectQuery(message.text, message.state.tracks) && !interruptedWrite && !message.history.lastTurnOutcome?.failure?.resume;
  const mix = message.mixOnly || message.refining ? "detailed" : "minimal";
  const declarations = message.tools?.map(tool => taskTool(tool, mix));
  // Attach omitted schemas once to the requesting tool's wire result. The
  // host retains the original receipt, and later requests keep this prefix.
  const disclosed = new Set();
  const pendingSchemas = new Map();
  function schemaDetails(discover) {
    const name = discover ? "music_mix" : "music_revise";
    const tool = message.tools?.find(tool => tool.name === name);
    if (!tool || disclosed.has(name) || discover && mix !== "minimal") return;
    disclosed.add(name);
    return { [name]: discover ? taskTool(tool, "detailed").parameters : v2VocalPatchSchemaForModel() };
  }
  // A previous slow request has already paid for these old tool payloads. Fold only
  // the request copy, preserving recent evidence and the durable transcript.
  if (retryWithResults && message.history.lastTurnOutcome?.failure?.code === "model_ttfb_timeout")
    history = foldHistory(Math.max(minKeep, 3));
  // The built-in SOL chat-completions preset supports a lower effort for short
  // project operations. Other models, protocols and expanded workflows keep
  // their configured behavior. Compatible gateways can decline the hint.
  let lowEffortAllowed = /^gpt-6\.[12]-sol(?:$|-\d{4}-\d{2}-\d{2}$)/i.test(message.config.modelId)
    && normalizeProtocol(message.config.protocol) === "openai-completions"
    && message.replyStyle !== "detailed"
    && !/详细|分析|比较|撤[销回]|重做|还原|回滚|恢复|删除|覆盖|in detail|analy[sz]e|compare|restore|undo|redo|delete|rollback/i.test(message.text ?? "");
  let omitDefaultEffort = false;
  // Give recovery planning the normal budget until a new tool result has
  // actually arrived. Short replies must not skip outstanding operations.
  let needsRecoveryPlanning = message.history.lastTurnOutcome?.status === "failed";
  const { state, manualEdits } = message;
  const snapshot = manualEdits.length ? { ...state, manualEdits } : state;
  const assetPrefix = message.assetSummary ? [userMessage(message.assetSummary)] : [];
  const projectMessage = userMessage(serializeProjectSnapshot(snapshot, message.mixOnly || message.refining));
  const directives = turnDirectives(message, retryWithResults,
    !message.readOnly && !needsRecoveryPlanning && !interruptedWrite && !plannedCorrection
      ? exactGainEdit(message.text ?? "", message.state) : undefined);
  const hasMatchingUsage =
    message.history.lastModelId === message.config.modelId &&
    message.history.lastProtocol === normalizeProtocol(message.config.protocol);
  if (hasMatchingUsage && usage?.measuredTokens && usage.estimatedTokens > 0)
    calibration = Math.max(
      0.25,
      Math.min(4, usage.measuredTokens / usage.estimatedTokens),
    );
  else if (hasMatchingUsage && usage?.calibration)
    calibration = usage.calibration;

  function streamFn(model, context, options) {
    let requestNumber;
    const flash = isOfficialFlash(model);
    const output = new AssistantMessageEventStream();
    const checkpoint = {
      textLength: text.length,
      thinkingLength: thinking.length,
    };
    const originalOffset = checkpoint.textLength;
    const truncatedResponse = Error("model_output_limit");
    let prefix = "";
    async function authorized(start) {
      return !!continuation && !message.mixOnly && !message.refining && !message.listening && !message.audition &&
        !message.history.ptcRecovery && !uncertainWrite && !interruptedWrite && !cancelled &&
        !options.signal?.aborted && !agent?.hasQueuedMessages() &&
        await checkContinuation(continuation, start, options.signal) === true && !options.signal?.aborted;
    }
    let sentStart = false;
    let lastError;
    let lastUsage;
    let attempt = 0;
    const { high, firstLimit, waitBudget, retryFirstTimeout } = requestWaitPolicy(
      message.config.effort ?? options.reasoning, toolReturned || currentHasToolResult(context.messages), firstByteMs,
    );
    let waited = 0;
    let preOutputRetries = 0;
    let phase;
    let firstResponseMs = firstLimit;
    const started = performance.now();
    const snapshot = () => ({ phase, attempts: attempt, elapsedMs: Math.round(performance.now() - started) });
    function recordPhase(next) {
      phase = next;
      diagnostics = snapshot();
      send({ type: "request-phase", requestNumber, ...diagnostics });
    }
    const overflowBudgets = [1024, 256];
    let checkedHeadroom = false;
    let triedEmergencyHistory = false;
    let triedEmergencyFold = false;
    let triedEmergencySummary = false;
    const [system, ...active] = context.messages;
    const emergencyReplay = { lastProtocol: model.api, ptcRecovery: message.history.ptcRecovery, interruptedWrite };
    const eligibleResults = new Set(emergencyToolGroups(active, emergencyReplay).flat().map(entry => entry.toolCallId));
    // Continuations append to this same request copy, including across retries.
    const current = budgetActiveScoreMessages(active).map((entry, index) => {
      if (index !== 0 || entry.role !== "user") return entry;
      // Only the request copy carries directives. Pi persists the original user text.
      const suffix = "\n\n" + directives;
      return { ...entry, content: typeof entry.content === "string" ? entry.content + suffix
        : [...entry.content, { type: "text", text: suffix }] };
    });
    function requestContext(requestHistory = history, summary = compaction, results = foldedResults) {
      const rebuilt = entry => entry.role === "assistant" ? { ...entry, usage: emptyUsage() } : entry;
      const hasFoldedResults = results.size && current.some(entry =>
        eligibleResults.has(entry.toolCallId) && results.has(entry.toolCallId));
      const [systemMessage, ...replay] = requestPrefix(
        declarations && system.toolsAdded ? { ...system, toolsAdded: declarations } : system,
        requestHistory, summary, model.id, model.api, message.history);
      const prepared = {
        ...context,
        messages: [
          systemMessage, ...assetPrefix, ...replay,
          projectMessage,
          ...(headroomHint ? [userMessage("本轮输出余量偏紧。可优先完成一个范围明确、可独立验证的步骤，参数齐备后及时返回工具调用。")] : []),
          ...(hasFoldedResults ? current.map(entry => entry.role === "assistant" ? rebuilt(entry) :
            eligibleResults.has(entry.toolCallId) ? results.get(entry.toolCallId) ?? entry : entry) : current),
        ],
      };
      if (wrapUp)
        prepared.messages.splice(prepared.messages.length - current.length + wrapUp.after, 0, wrapUp.message);
      verifySkillMessages(prepared.messages, message.skillContext ?? "", message.skillDigests ?? [], skillLoads);
      return prepared;
    }
    function estimated(request) {
      return estimatedRequestTokens(request.messages);
    }
    function publish(request, measured, raw = estimated(request)) {
      usage = {
        ...contextUsage(raw, limits, compaction, measured, calibration),
        calibration, ...turnUsage(),
      };
      send({ type: "usage", usage });
      return usage;
    }
    async function compact(nextContext, keep, assist) {
      keep = Math.max(keep, minKeep);
      if (!canCompactHistory(history, keep, compaction ? 0 : summaryOverhead)) return nextContext;
      const result = await compactHistory(history, compaction, message.anchors, keep, assist, options.signal);
      if (result.compaction === compaction) return nextContext;
      const candidate = requestContext(result.messages, result.compaction);
      // Include the actual summary wrapper, snapshots and batch evidence.
      if (estimated(candidate) >= estimated(nextContext)) return nextContext;
      history = result.messages;
      compaction = result.compaction;
      return candidate;
    }
    function foldForRequest(nextContext, keep, target) {
      const folded = foldHistory(keep, target);
      if (folded === history) return nextContext;
      const candidate = requestContext(folded);
      if (estimated(candidate) >= estimated(nextContext)) return nextContext;
      history = folded;
      return candidate;
    }
    async function shrink(nextContext) {
      status("compacting", "模型上下文已满，正在缩短对话和工具结果");
      if (!triedEmergencySummary) {
        triedEmergencySummary = true;
        // Two long completed turns can fill a small window on their own.
        // Keep the newest one (and all protected turns) before cutting live data.
        const reduced = await compact(nextContext, canCompactHistory(history, 2) ? 2 : 1);
        if (reduced !== nextContext) return reduced;
      }
      if (!triedEmergencyHistory) {
        triedEmergencyHistory = true;
        const reduced = foldForRequest(nextContext, 0);
        if (reduced !== nextContext) return reduced;
      }
      while (overflowBudgets.length) {
        const budget = overflowBudgets.shift();
        const results = new Map(foldedResults);
        for (let entry of emergencyToolResults(active, emergencyReplay, budget)) {
          // Fold the receipt, but count the one-time schema in the candidate
          // until the model has actually received it.
          const schemas = pendingSchemas.get(entry.toolCallId);
          if (schemas) {
            const [block] = entry.content;
            const text = JSON.stringify({ ...JSON.parse(block.text), tool_schemas: schemas });
            entry = { ...entry, content: [{ ...block, text }] };
          }
          const earlier = results.get(entry.toolCallId);
          if (!earlier || estimateTokens(entry) < estimateTokens(earlier)) results.set(entry.toolCallId, entry);
        }
        const candidate = requestContext(history, compaction, results);
        if (estimated(candidate) < estimated(nextContext)) {
          foldedResults = results;
          const currentIds = new Set(current.filter(entry => entry.role === "toolResult" && entry.toolName === "music_skill").map(entry => entry.toolCallId));
          send({ type: "skill-load-visibility", loads: candidate.messages
            .filter(entry => entry.role === "toolResult" && currentIds.has(entry.toolCallId))
            .map(entry => [entry.toolCallId, Buffer.byteLength(entry.content.map(part => part.text ?? "").join(""))]) });
          return candidate;
        }
      }
    }
    function resetDeltas() {
      if (
        text.length === checkpoint.textLength &&
        thinking.length === checkpoint.thinkingLength
      )
        return;
      text = text.slice(0, checkpoint.textLength);
      thinking = thinking.slice(0, checkpoint.thinkingLength);
      send({ type: "delta-reset", ...checkpoint });
    }
    function status(phase, detail) {
      send({ type: "status", phase, message: detail });
    }

    async function run() {
      const modelKey = JSON.stringify([model.api, model.id]);
      if (previousModel !== modelKey) {
        resetCachePrediction();
        if (previousModel !== undefined) calibration = 1;
        previousModel = modelKey;
      }
      if (continued && !await authorized(false)) throw Error("model_output_limit");
      let nextContext = requestContext();
      const initial = publish(nextContext);
      if (firstPacket) {
        firstPacket = false;
        if (initial.percent >= 85) {
          const keep = canCompactHistory(history, 3) ? 3 : 1;
          const target = initial.estimatedTokens - 0.70 * (limits.contextWindow - limits.maxTokens) / calibration;
          const candidate = foldForRequest(nextContext, Math.max(minKeep, keep === 3 ? 3 : 0), target);
          if (candidate !== nextContext) {
            nextContext = candidate;
            publish(nextContext);
          }
          if (usage.percent >= 85) {
            const reduced = await compact(nextContext, keep, message.mixOnly ? undefined : async source => {
              status("compacting", "正在压缩较早的对话");
              resetCachePrediction();
              const signal = options.signal ? AbortSignal.any([options.signal, budget.signal]) : budget.signal;
              try {
                return await modelSummary(adapter, model, source, { ...options, signal }, estimate => {
                  const prediction = budget.prepareRequest(estimate, calibration);
                  wrapUpPending ||= prediction.wrapUp;
                  return usageMeter(++requestCount, 1, { ...prediction, wrapUp: false },
                    { onProviderStreamEvent: options.onProviderStreamEvent });
                }, calibration);
              } finally {
                resetCachePrediction();
              }
            });
            if (reduced !== nextContext) {
              nextContext = reduced;
              publish(nextContext);
            }
          }
        }
      }
      requestNumber = ++requestCount;
      while (attempt < 4) {
        options.signal?.throwIfAborted();
        const outbound = nextContext;
        const cap = Math.min(limits.maxTokens, options.maxTokens ?? limits.maxTokens);
        const raw = estimated(outbound);
        const packet = outbound.messages.map(({ usage, timestamp, ...entry }) => JSON.stringify(entry));
        if (previousPrefix?.some((entry, index) => entry !== packet[index])) resetCachePrediction();
        const estimate = { estimatedTokens: raw, calibration };
        let prediction;
        try {
          prediction = budget.prepareRequest(raw, calibration);
        } catch (error) {
          if (message.mixOnly && error?.message === "input_tokens_exceeded")
            await checkMixBudget?.(estimate, options.signal);
          throw error;
        }
        if (!wrapUp && (prediction.wrapUp || wrapUpPending)) {
          const detail = message.mixOnly
            ? "按下一次请求估算，本轮混音输入预算接近上限。若最新写入回执明确标记 retryable=true、pre_write_validation=true 且 retries_remaining>0，可用新 operation_id 纠正一次后收尾。若 update 携带 tracks 报 invalid_mix_composite，请改用 action=mix_composite。其余情况请结束工具调用。用一两句说明候选混音的主要调整及原因，或说明为何保持原样。试听、验峰和采纳由宿主处理。"
            : composing && !uncertainWrite && !interruptedWrite
              ? "本轮输入预算接近上限，请尽快收尾，按授权显式保存工程并核对保存回执。"
              : "本轮输入预算接近上限，请结束工具调用并简短完成回复。";
          wrapUp = { after: current.length, message: userMessage(detail) };
          nextContext = requestContext();
          continue;
        }
        const maxTokens = remainingOutput(model, outbound, cap, raw * calibration);
        const comfortable = Math.min(cap, OUTPUT_HEADROOM);
        if (writableChat && !checkedHeadroom && maxTokens < comfortable) {
          checkedHeadroom = true;
          // Keep this hint at one boundary so subsequent tool steps reuse the prefix.
          const addHint = !headroomHint && cap >= OUTPUT_HEADROOM;
          headroomHint ||= addHint;
          const hinted = addHint ? requestContext() : nextContext;
          const candidate = uncertainWrite ? hinted : foldForRequest(hinted, 0, (comfortable - maxTokens) / calibration);
          if (candidate !== nextContext) {
            nextContext = candidate;
            publish(nextContext);
            continue;
          }
        }
        if (maxTokens < Math.min(cap, OUTPUT_FLOOR)) {
          // At the hard output floor, exhaust safe old receipts before
          // shortening a live tool result. Never rewrite the audit copy.
          if (!uncertainWrite && !triedEmergencyHistory && history.length) {
            triedEmergencyHistory = true;
            const candidate = foldForRequest(nextContext, 0);
            if (candidate !== nextContext) {
              nextContext = candidate;
              publish(nextContext);
              continue;
            }
          }
          // Only change the cached current prefix when this request cannot
          // be sent. Reuse the folded copies on subsequent steps of the turn.
          if (!uncertainWrite && !triedEmergencyFold) {
            triedEmergencyFold = true;
            const results = emergencyToolResults(active, emergencyReplay);
            if (results.some(entry => !foldedResults.has(entry.toolCallId))) {
              status("compacting", "正在缩短本轮较早的工具结果");
              for (const entry of results) foldedResults.set(entry.toolCallId, entry);
              nextContext = requestContext();
              publish(nextContext);
              continue;
            }
          }
          const smaller = !uncertainWrite && overflowBudgets.length && await shrink(nextContext);
          if (!smaller) {
            lastError = undefined;
            throw Error("context_length_exceeded");
          }
          nextContext = smaller;
          publish(nextContext);
          continue;
        }
        firstResponseMs = Math.min(firstLimit, waitBudget - waited);
        if (firstResponseMs <= 0) throw Error("model_ttfb_timeout");
        if (continued && !await authorized(false)) throw Error("model_output_limit");
        if (message.mixOnly && checkMixBudget && await checkMixBudget(estimate, options.signal) !== true)
          throw Error("input_tokens_exceeded");
        options.signal?.throwIfAborted();
        previousPrefix = packet;
        if (attempt && ++retries > 3) throw Error("model_retry_exhausted");
        attempt++;
        lastError = undefined;
        const attemptStarted = performance.now();
        const firstByteBy = attemptStarted + firstResponseMs;
        let idleBy;
        let receivedEvent = false;
        recordPhase("request_sent");
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, budget.signal, ...(options.signal ? [options.signal] : [])]);
        let response;
        let iterator;
        const meter = usageMeter(requestNumber, attempt, { ...prediction, wrapUp: !!wrapUp && !wrapUpSent }, options);
        wrapUpSent ||= !!wrapUp;
        lastUsage = undefined;
        const mark = (stage, metrics = {}) => {
          if (message.timing) send({ type: "timing", stage, metrics: { requestNumber, attempt, ...metrics } });
        };
        const { effort, effortDefault } = message.config;
        const flashDefault = writableChat && flash &&
          !effort && effortDefault !== false && !options.reasoning && !omitDefaultEffort;
        const lowEffort = flashDefault || (effortDefault ?? !effort) &&
          focused && !plannedCorrection && lowEffortAllowed && !needsRecoveryPlanning && !uncertainWrite && !interruptedWrite && !options.reasoning;
        const reasoning = lowEffort ? "low" : omitDefaultEffort ? undefined : effort;
        send({ type: "stage", message: toolReturned ? "工具已返回，等待模型响应" : "等待模型响应" });
        mark("model-start", { lowEffort });
        try {
          const stream = await withDeadline(
            () =>
              adapter(reasoning ? { ...model, reasoning: true, thinkingLevelMap: modelThinking(normalizeProtocol(message.config.protocol), model.id)?.map } : model, outbound, {
                ...options,
                maxTokens,
                ...(message.config.temperature === undefined ? {} : { temperature: message.config.temperature }),
                ...(reasoning ? { reasoning } : {}),
                maxRetries: 0,
                signal,
                onPayload: meter.onPayload,
                onProviderStreamEvent: meter.onProviderStreamEvent,
                fetch: async (input, init) => {
                  signal.throwIfAborted();
                  meter.sent();
                  if (message.timing) mark("http-send", {
                    bytes: typeof init?.body === "string" ? Buffer.byteLength(init.body) : undefined,
                  });
                  const http = await (options.fetch ?? globalThis.fetch)(
                    input,
                    { ...init, signal },
                  );
                  mark("http-headers", { status: http.status });
                  response = { status: http.status, headers: http.headers };
                  if (!signal.aborted && phase === "request_sent") recordPhase("headers");
                  return http;
                },
                onResponse: async (headers, selected) => {
                  meter.sent();
                  response = headers;
                  if (!signal.aborted && phase === "request_sent") recordPhase("headers");
                  await options.onResponse?.(headers, selected);
                },
              }),
            controller,
            firstResponseMs,
            "model_ttfb_timeout",
            signal,
          );
          iterator = stream[Symbol.asyncIterator]();
          for (;;) {
            const until = idleBy ?? firstByteBy;
            const code = idleBy === undefined ? "model_ttfb_timeout" : "model_idle_timeout";
            const remaining = until - performance.now();
            if (remaining <= 0) throw Error(code);
            const next = await withDeadline(() => iterator.next(), controller, remaining, code, signal);
            if (next.done) throw Error("premature stream close");
            const event = next.value;
            lastUsage = event.message?.usage ?? event.error?.usage ?? event.partial?.usage ?? lastUsage;
            meter.observe(event);
            if (!receivedEvent && event.type !== "error") {
              receivedEvent = true;
              recordPhase("first_event");
            }
            if (effectiveOutput(event)) {
              const now = performance.now();
              if (idleBy === undefined) {
                waited += now - attemptStarted;
                recordPhase("streaming");
                mark("first-content", { kind: event.type });
                send({ type: "stage", message: "正在接收模型输出" });
              }
              idleBy = now + idleMs;
            }
            if (event.type === "error") {
              if (event.error?.stopReason === "aborted" && !signal.aborted) throw Error("model_stream_aborted");
              throw event.error;
            }
            if (event.type === "done") {
              const result = await withDeadline(
                () => stream.result(),
                controller,
                idleMs,
                "model_idle_timeout",
                signal,
              );
              lastUsage = result.usage ?? lastUsage;
              meter.observe(event, result);
              meter.settle(result.usage);
              budget.checkBeforeTool();
              const measured = measuredInput(result.usage);
              mark("model-done", { inputTokens: measured, cacheRead: result.usage?.cacheRead,
                outputTokens: result.usage?.output, reason: result.stopReason });
              if (result.stopReason === "aborted" && !signal.aborted) throw Error("model_stream_aborted");
              if (result.stopReason === "error" || result.stopReason === "aborted") throw result;
              if (result.stopReason === "length" || event.reason === "length" || event.message?.stopReason === "length") {
                // Retain prose only. Never reuse a partial message, even when
                // the adapter salvaged complete JSON for every tool call.
                const finalText = result.content.filter(p => p.type === "text").map(p => p.text).join("");
                if (finalText) text = text.slice(0, checkpoint.textLength) + finalText;
                throw truncatedResponse;
              }
              // A normally completed mix may omit commentary. Keep transport
              // failures, truncation and aborted streams fatal to the candidate.
              if (!(message.mixOnly && result.stopReason === "stop") &&
                  !result.content?.some(p => p.type === "toolCall" || p.type === "text" && p.text?.trim()))
                throw Error("model_empty_response");
              if (continued && !await authorized(false)) throw Error("model_output_limit");
              if (measured)
                calibration = Math.max(
                  0.25,
                  Math.min(4, measured / Math.max(1, raw)),
                );
              publish(outbound, measured, raw);
              pendingSchemas.clear();
              failure = undefined;
              recordPhase("settled");
              meter.finish("succeeded");
              output.push({ ...event, message: prefix ? { ...result,
                content: [{ type: "text", text: prefix }, ...result.content] } : result });
              output.end();
              return;
            }
            if (event.type === "text_delta") {
              text += event.delta;
              send({ type: "delta", text: event.delta });
            } else if (event.type === "thinking_delta") {
              thinking += event.delta;
              send({ type: "thinking", text: event.delta });
            }
            // Adapter partials are mutable and may acquire tool arguments later.
            // The UI receives deltas above. Pi only sees the final trusted content.
            if (event.type === "start" && !sentStart) {
              output.push({ type: "start", partial: { ...event.partial, content: [] } });
              sentStart = true;
            }
          }
        } catch (error) {
          lastUsage = error?.usage ?? lastUsage;
          try {
            meter.settle(lastUsage, modelError(error, response).status >= 400);
          } finally {
            meter.finish(options.signal?.aborted ? "aborted" : "failed", options.signal?.aborted);
          }
          if (budget.snapshot().inputTokens || budget.snapshot().outputTokens) publish(outbound, measuredInput(lastUsage), raw);
          const info = modelError(error, response);
          mark("model-error", { code: info.code });
          lastError = info;
          if (idleBy === undefined) waited += performance.now() - attemptStarted;
          controller.abort();
          if (error === truncatedResponse) {
            if (continued || !await authorized(true)) throw error;
            continued = true;
            send({ type: "request-phase", requestNumber, ...snapshot(), phase: "settled", lastPhase: phase });
            // Keep the same agent context, signal, turn meters and tool receipts.
            // The continuation instruction exists only in this outbound copy.
            prefix = text.slice(originalOffset);
            if (prefix) current.push({ role: "assistant", api: model.api, provider: model.provider, model: model.id,
              content: [{ type: "text", text: prefix }], stopReason: "stop", timestamp: Date.now(), usage: emptyUsage() });
            current.push(userMessage(`上次输出被截断，工具调用已全部丢弃。当前工程版本 ${continuation.expectedRevision}。请接着已输出的文字完成原请求，只做回执尚未确认的剩余步骤，不要重复写入。需要工具时请重新生成完整调用。`));
            checkpoint.textLength = text.length;
            checkpoint.thinkingLength = thinking.length;
            requestNumber = ++requestCount;
            attempt = 0;
            lastError = undefined;
            nextContext = requestContext();
            publish(nextContext);
            status("retrying", "输出达到上限，已丢弃截断的工具调用，正在继续本轮");
            continue;
          }
          if (options.signal?.aborted || uncertainWrite || retries >= 3) throw error;
          if ((lowEffort || (reasoning && effortDefault)) && waited < waitBudget && attempt < 3 && [400, 422].includes(info.status) &&
              /reasoning[_ .-]?(?:effort|level)/i.test(error?.errorMessage ?? error?.message ?? String(error))) {
            lowEffortAllowed = false;
            omitDefaultEffort = true;
            resetDeltas();
            continue;
          }
          if (info.context && waited < waitBudget && attempt < 3 && overflowBudgets.length) {
            const smaller = await shrink(nextContext);
            if (smaller) {
              nextContext = smaller;
              publish(nextContext);
              resetDeltas();
              continue;
            }
          }
          const slowStart = info.code === "model_ttfb_timeout";
          const beforeOutput = idleBy === undefined;
          if (!info.transient || info.context || attempt >= (info.code === "model_idle_timeout" ? 3 : 4) ||
              (beforeOutput && slowStart && (preOutputRetries >= 1 || !retryFirstTimeout))) throw error;
          const backoff = Math.max(backoffMs * 2 ** (attempt - 1), info.wait);
          if (backoff >= waitBudget - waited) throw error;
          if (beforeOutput) preOutputRetries++;
          if (slowStart && canCompactHistory(history, 3)) {
            // Only the retry sees these shorter records. Keep the current tool chain intact.
            nextContext = requestContext(foldHistory(Math.max(minKeep, 3)));
            publish(nextContext);
          }
          resetDeltas();
          status("retrying", slowStart
            ? "模型尚未开始输出，正在剩余等待预算内重试本次请求"
            : "仅重试本次模型请求（" + (attempt + 1) + "/4），不会重放已执行的工具");
          const backoffStarted = performance.now();
          await sleep(backoff, undefined, { signal: options.signal });
          waited += performance.now() - backoffStarted;
        } finally {
          controller.abort();
          void iterator?.return?.().catch(() => {});
        }
      }
    }
    void run().catch((error) => {
      const aborted = options.signal?.aborted;
      const info = budget.signal.aborted ? modelError(budget.signal.reason) : lastError ?? modelError(error);
      const raw = error?.errorMessage ?? error;
      let reason = aborted
        ? "对话已暂停"
        : safeError(
            typeof raw === "string" && info.status
              ? { message: raw, status: info.status }
              : raw,
            message.config,
          );
      if (!aborted && info.code === "model_ttfb_timeout")
        reason = `本次模型请求尝试了 ${attempt} 次，等待累计约 ${Math.ceil(waited / 1000)} 秒，仍未收到有效输出。`;
      else if (!aborted && info.code === "model_idle_timeout")
        reason = `模型输出中断，连续 ${Math.ceil(idleMs / 1000)} 秒没有新内容。`;
      if (!aborted && info.context && !uncertainWrite)
        reason = "模型上下文已满。请缩小查询的音轨或小节范围，或切换到上下文更长的模型再继续。";
      const truncated = !aborted && error?.message === "model_output_limit";
      if (truncated) reason = "达到模型输出上限，本轮回复未完成，已保留收到的文字。";
      diagnostics = snapshot();
      send({ type: "request-phase", requestNumber: requestNumber ?? requestCount + 1, ...diagnostics, phase: "settled", lastPhase: phase });
      const suggestion = aborted ? undefined : info.code === "model_ttfb_timeout"
        ? high ? "可调低推理强度或切换模型后重试。" : "可检查网络或代理，或切换模型后重试。"
        : info.transient ? "可检查网络或代理后重试。" : undefined;
      failure = {
        ...diagnostics,
        suggestion,
        code: truncated ? "model_output_limit" : info.code === "input_tokens_exceeded" ? "model_input_budget_exceeded" : info.code,
        message: reason,
        retryable: !uncertainWrite && (info.transient || info.context),
        resume: uncertainWrite || truncated,
      };
      const final = {
        role: "assistant",
        content:
          (aborted || truncated || prefix) && text.length > originalOffset
            ? [{ type: "text", text: text.slice(originalOffset) }]
            : [],
        api: model.api,
        model: model.id,
        provider: model.provider,
        timestamp: Date.now(),
        usage: { ...emptyUsage(), ...lastUsage },
        stopReason: aborted ? "aborted" : "error",
        errorMessage: reason,
      };
      output.push({ type: "error", reason: final.stopReason, error: final });
      output.end();
    });
    return output;
  }
  return {
    streamFn,
    checkBeforeTool: () => budget.checkBeforeTool(),
    observeTool(result, name, params) {
      continuation = result.continuation;
      if (name === "music_skill" && result.skillDigest) skillLoads.set(result.id, result.skillDigest);
      toolReturned = true;
      if (!result.isError) needsRecoveryPlanning = false;
      uncertainWrite ||= !!result.uncertainWrite;
      interruptedWrite = result.interruptedWrite;
      const discover = name === "music_inspect" && params?.view === "discover";
      if (discover || (name === "music_inspect" && params?.view === "vocal_edits") ||
          (name === "music_analyze" && params?.mode === "vocal_notes")) {
        focused = false;
        if (!result.isError) {
          const schemas = schemaDetails(discover);
          if (schemas) {
            pendingSchemas.set(result.id, schemas);
            return { ...result.result, tool_schemas: schemas };
          }
        }
      }
      return result.result;
    },
    terminal() {
      return { history: audit.slice(audit.length - history.length), compaction, usage: usage && { ...usage, ...turnUsage() }, text, failure, ...diagnostics };
    },
  };
}

process.on("message", async (m) => {
  if (m.type === "mix-request-budget-result") {
    mixBudgetReply?.(m.ok);
    return;
  }
  if (m.type === "continuation-result") {
    continuationReply?.(m.ok);
    return;
  }
  if (m.type === "tool-result") {
    waiting.get(m.id)?.(m);
    return;
  }
  if (m.type === "steer") {
    const ok = !!agent?.state.isStreaming && !cancelled && !localReply;
    if (ok) agent.steer({ ...userMessage(m.text), correction: m.seq });
    send({ type: "steer-ack", seq: m.seq, ok });
    return;
  }
  if (m.type === "cancel") {
    cancelled = true;
    agent?.abort();
    return;
  }
  if (m.type !== "prompt" || agent) return;
  let request;
  const user = userMessage(m.text);
  try {
    const { modelId, baseUrl, apiKey, proxyUrl } = m.config;
    // One isolated worker per turn. Only Main's resolved route crosses IPC.
    if (proxyUrl) setGlobalDispatcher(new ProxyAgent(proxyUrl));
    const api = normalizeProtocol(m.config.protocol);
    const adapter = adapters.get(api);
    if (!adapter) throw Error("不支持的模型协议");
    const limits = resolveModelLimits(modelId, api, m.config);
    const model = {
      id: modelId,
      name: modelId,
      api,
      provider: "desktop",
      baseUrl:
        api === "anthropic-messages"
          ? baseUrl.replace(/\/v1\/?$/, "")
          : baseUrl,
      reasoning: false,
      input: ["text"],
      ...limits,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    request = createRequestStream(adapter, m, limits, { checkMixBudget: checkMixRequestBudget });
    let lastResult;
    let steps = 0;
    const tools = m.tools.map((d) => ({
      ...d,
      label: d.name,
      prepareArguments: d.name === "music_mix" ? prepareMixArguments : undefined,
      // Preserve null unbinds and invalid fields until the trusted service
      // validates the whole request. The wire declarations are separate.
      ...((d.name === "music_mix" || d.name === "music_batch" || m.refining && d.name !== "music_skill") &&
        { parameters: { type: "object", additionalProperties: true } }),
      execute: async (id, params, signal) => {
        request.checkBeforeTool();
        const result = await toolResult(id, d.name, params, signal);
        lastResult = result;
        const body = request.observeTool(result, d.name, params);
        return {
          content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
          isError: result.isError,
        };
      },
    }));
    agent = new Agent({
      streamFn: request.streamFn,
      getApiKey: async () => apiKey || "local",
      toolExecution: "sequential",
      finishTurn: ({ message, toolResults }, signal) => {
        const style = resolveReplyStyle(m.replyStyle);
        if (++steps !== 1 || (style !== "producer" && style !== "concise") ||
            m.mixOnly || m.readOnly || m.hasActiveSkills || m.history.interruptedWrite ||
            (m.history.lastTurnOutcome && m.history.lastTurnOutcome.status !== "completed") ||
            plannedCorrection || agent.hasQueuedMessages() || cancelled || signal?.aborted ||
            toolResults.length !== 1 || toolResults[0].isError || !lastResult || lastResult.isError ||
            lastResult.uncertainWrite || lastResult.interruptedWrite) return;
        const calls = message.content.filter(c => c.type === "toolCall");
        if (calls.length !== 1 || calls[0].id !== lastResult.id || toolResults[0].toolCallId !== lastResult.id) return;
        localReply = confirmedGainReply(m.text, m.state, calls[0], lastResult.result, style);
        if (localReply) return { action: "end" };
      },
      initialState: {
        model,
        systemPrompt: requestSystemPrompt(m.mixOnly, m.refining) +
          (m.mixOnly ? "\n\n保持用户明确要求不变的其他音轨和伴奏，包括它们的电平和效果。" : "") +
          (m.mixOnly || m.refining ? vocalMixGuidanceFor(m.text, m.state.tracks) : ""),
        tools,
      },
    });
    agent.subscribe(event => {
      // The SDK normally turns unknown tool calls into recoverable model errors.
      // A denied mix turn must discard even previously staged legal changes.
      if (m.mixOnly && (
        event.type === "message_end" && event.message.role === "assistant" &&
          event.message.content.some(c => c.type === "toolCall" && !tools.some(t => t.name === c.name)) ||
        event.type === "tool_execution_end" && event.isError && event.durationMs === undefined
      )) {
        send({ type: "mix-denied" });
        agent.abort();
      }
      if (event.type === "message_start" && event.message.role === "user" && event.message.correction) {
        plannedCorrection = event.message.correction;
      }
    });
    if (!cancelled) await agent.prompt(user);
    const terminal = request.terminal();
    const current = agent.state.messages.filter(
      (entry) =>
        ["user", "assistant", "toolResult"].includes(entry.role) &&
        (entry.role !== "assistant" || entry.content.length > 0),
    );
    const failure =
      terminal.failure ??
      (agent.state.errorMessage
        ? {
            code: modelError(agent.state.errorMessage).code,
            message: safeError(agent.state.errorMessage, m.config),
            retryable: false,
          }
        : undefined);
    if (localReply && !failure && !cancelled) {
      const delta = (terminal.text ? "\n\n" : "") + localReply;
      terminal.text += delta;
      current.push({ role: "assistant", content: [{ type: "text", text: localReply }],
        source: "engine-receipt", stopReason: "stop", timestamp: Date.now() });
      if (m.timing) send({ type: "timing", stage: "gain-confirmed-locally", metrics: {} });
      send({ type: "delta", text: delta });
    }
    const last = current.at(-1);
    const mixReason = m.mixOnly && last?.role === "assistant" && !last.content.some(c => c.type === "toolCall")
      ? last.content.filter(c => c.type === "text").map(c => c.text).join(" ").trim().slice(0, 500) : "";
    send({
      ...terminal,
      ...(m.mixOnly && { mixReason }),
      failure,
      type: cancelled ? "aborted" : failure ? "failure" : "done",
      current: current.length ? current : [user],
    });
  } catch (error) {
    send({
      type: cancelled ? "aborted" : "failure",
      ...request?.terminal(),
      current: [user],
      failure: {
        code: modelError(error).code,
        message: safeError(error, m.config),
        retryable: false,
      },
    });
  }
});
