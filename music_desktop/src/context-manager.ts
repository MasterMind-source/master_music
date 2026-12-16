import { truncateSkillText } from "../../music_agent_core/packages/pi-core/src/skills.ts";
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import {
  compactToolPayload,
  foldHistoricalToolMessages,
} from "../../music_agent_core/packages/pi-core/src/context-optimizer.ts";
import type { ContextUsage, EditorSelection, ManualEdit, TurnOutcome } from "./sync-types.ts";
import type { Operation } from "./chat-verification.ts";

export type ModelLimits = { contextWindow: number; maxTokens: number };
export type ChatConfig = Partial<ModelLimits> & {
  ptc?: boolean;
  effort?: string;
  effortDefault?: boolean;
  temperature?: number;
  skills?: { name: string; body: string }[];
  modelId: string;
  baseUrl: string;
  apiKey?: string;
  proxyUrl?: string;
  configGeneration?: number;
  protocol?: string;
};

type Block = {
  type: string;
  id?: string;
  text?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  [key: string]: unknown;
};
export type HistoryMessage = {
  role: "user" | "assistant" | "toolResult";
  content: string | Block[];
  selection?: Pick<EditorSelection, "track_id" | "clip_id" | "region_id" | "bar_range">;
  toolCallId?: string;
  model?: string;
  api?: string;
  [key: string]: unknown;
};
export type ContextAnchors = {
  invariants: string;
  lockedScopes: unknown[];
  calibration?: unknown;
  director?: string;
  audioOverrides?: unknown;
};
export type Compaction = {
  summary: string;
  anchor: string;
  lockedScopes: unknown[];
  calibration?: unknown;
  recentIntents: string[];
  recentErrors: unknown[];
  count: number;
  lastCompactedAt: number;
};
export type ConfirmedWrite = {
  binding?: import("./desktop-ledger.ts").Binding;
  tool: string;
  action: string;
  revision: number;
  track_id?: string;
  volume_db?: number;
  requested_gain?: boolean;
};
export type ChatHistory = {
  ptcRecovery?: {
    request: string;
    lastRequest?: string;
    selection?: HistoryMessage["selection"];
    writes: string[];
    programs?: string[];
    receipts?: ConfirmedWrite[];
    reads?: Operation[];
  };
  interruptedWrite?: { turnId: string; request: string; binding?: import("./desktop-ledger.ts").Binding };
  reconciledTurnId?: string;
  schemaVersion: 2;
  compaction: Compaction | null;
  lastModelId: string | null;
  lastProtocol: string | null;
  lastCommittedTurnId: string | null;
  lastAckedEditSeq: number;
  lastUsage: ContextUsage | null;
  lastTurnOutcome?: TurnOutcome;
  turnOutcomes?: Record<string, TurnOutcome | null>; // null after an explicit context reset
  messages: HistoryMessage[];
};

export function normalizeProtocol(protocol?: string): string {
  return !protocol || protocol === "openai-chat"
    ? "openai-completions"
    : protocol;
}

export function resolveModelLimits(
  modelId: string,
  protocol?: string,
  override: Partial<ModelLimits> = {},
): ModelLimits {
  const id = modelId.toLowerCase().split("/").at(-1) ?? "";
  const isDeepSeek = /^deepseek/.test(id);
  let contextWindow = 32_768;
  let maxTokens = 4_096;
  if (/^gemini-1\.5-pro/.test(id))
    [contextWindow, maxTokens] = [2_097_152, 8_192];
  else if (/^gemini-1\.5/.test(id))
    [contextWindow, maxTokens] = [1_048_576, 8_192];
  else if (/^gemini-2\.0/.test(id))
    [contextWindow, maxTokens] = [1_048_576, 8_192];
  else if (/^gemini-/.test(id))
    [contextWindow, maxTokens] = [1_048_576, 16_384];
  else if (/^claude-/.test(id)) [contextWindow, maxTokens] = [200_000, 8_192];
  else if (/^gpt-4\.1/.test(id))
    [contextWindow, maxTokens] = [1_047_576, 16_384];
  else if (/^gpt-5/.test(id)) [contextWindow, maxTokens] = [400_000, 16_384];
  else if (/^(gpt-4o|gpt-4-turbo|mistral|qwen|llama-3\.1)/.test(id))
    [contextWindow, maxTokens] = [128_000, 8_192];
  else if (/^(gpt-6|o[134](?:-|$))/.test(id))
    [contextWindow, maxTokens] = [200_000, 16_384];
  else if (isDeepSeek) [contextWindow, maxTokens] = [128_000, 32_768];
  else if (protocol === "google-generative-ai")
    [contextWindow, maxTokens] = [1_048_576, 16_384];
  else if (protocol === "anthropic-messages")
    [contextWindow, maxTokens] = [200_000, 8_192];
  if (
    Number.isSafeInteger(override.contextWindow) &&
    override.contextWindow! >= 1024
  )
    contextWindow = override.contextWindow!;
  if (Number.isSafeInteger(override.maxTokens) && override.maxTokens! > 0)
    maxTokens = override.maxTokens!;
  else if (!isDeepSeek || contextWindow !== 128_000)
    maxTokens = Math.min(maxTokens, Math.floor(contextWindow / 4));
  return { contextWindow, maxTokens: Math.min(maxTokens, contextWindow - 1) };
}

export function splitTurns(
  messages: readonly HistoryMessage[],
): HistoryMessage[][] {
  const turns: HistoryMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user") turns.push([]);
    turns.at(-1)?.push(message);
  }
  return turns;
}

const parts = (message: HistoryMessage): Block[] =>
  typeof message.content === "string"
    ? [{ type: "text", text: message.content }]
    : message.content;
const messageText = (message: HistoryMessage): string =>
  parts(message)
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("\n");

/** Repair entire tool groups within a user turn, including legacy sliced histories. */
export function repairHistory(input: unknown[]): HistoryMessage[] {
  const messages = input.filter((message): message is HistoryMessage => {
    if (!message || typeof message !== "object") return false;
    const { role, content } = message as HistoryMessage;
    return (
      ["user", "assistant", "toolResult"].includes(role) &&
      (typeof content === "string" ||
        (Array.isArray(content) &&
          content.every((part) => part && typeof part.type === "string")))
    );
  });
  return splitTurns(messages).flatMap((turn) => {
    const repaired: HistoryMessage[] = [];
    for (let i = 0; i < turn.length; i++) {
      const message = turn[i];
      if (message.role === "toolResult") continue;
      if (message.role !== "assistant") {
        repaired.push(message);
        continue;
      }
      if (!Array.isArray(message.content)) {
        repaired.push({ ...message, content: parts(message) });
        continue;
      }
      const results = new Map<string, HistoryMessage>();
      while (turn[i + 1]?.role === "toolResult") {
        const result = turn[++i];
        if (result.toolCallId && !results.has(result.toolCallId))
          results.set(result.toolCallId, result);
      }
      const paired: HistoryMessage[] = [];
      const content = message.content.filter((part) => {
        if (part.type !== "toolCall") return true;
        const result = part.id && results.get(part.id);
        if (!result) return false;
        paired.push(result);
        results.delete(part.id!);
        return true;
      });
      if (content.length)
        repaired.push(
          content.length === message.content.length
            ? message
            : { ...message, content },
          ...paired,
        );
    }
    return repaired;
  });
}

export function emptyHistory(): ChatHistory {
  return {
    schemaVersion: 2,
    compaction: null,
    lastModelId: null,
    lastProtocol: null,
    lastCommittedTurnId: null,
    lastAckedEditSeq: 0,
    lastUsage: null,
    messages: [],
  };
}

export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeJsonAtomic(
  file: string,
  value: unknown,
): Promise<void> {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(value), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function loadChatHistory(file: string): Promise<ChatHistory> {
  const raw = await readJson(file);
  if (raw === undefined) return emptyHistory();
  const stored = raw as Partial<ChatHistory>;
  const input = Array.isArray(raw)
    ? raw
    : stored?.schemaVersion === 2 && stored.messages;
  if (!Array.isArray(input)) throw Error("invalid_desktop_chat_history");
  const messages = repairHistory(input);
  const history = {
    ...emptyHistory(),
    ...(Array.isArray(raw) ? {} : stored),
    messages,
  };
  // Older recovered histories kept the warning only in the UI outcome.
  const migrateInterrupted = !history.interruptedWrite && history.lastCommittedTurnId && history.reconciledTurnId !== history.lastCommittedTurnId &&
    history.lastTurnOutcome?.failure?.code === "write_interrupted";
  if (migrateInterrupted) {
    const request = messages.slice().reverse().find(m => m.role === "user");
    history.interruptedWrite = { turnId: history.lastCommittedTurnId!, request: request ? messageText(request) : "" };
  }
  if (
    migrateInterrupted || Array.isArray(raw) ||
    messages.length !== input.length ||
    messages.some((message, index) => message !== input[index])
  )
    await writeJsonAtomic(file, history);
  return history;
}

function textOnly(message: HistoryMessage): boolean {
  return (
    (message.role === "user" || message.role === "assistant") &&
    parts(message).every((part) => part.type === "text" && !part.textSignature)
  );
}

export function sanitizeMessagesForRequest(
  messages: readonly HistoryMessage[],
  modelId: string,
  protocol: string,
  previous: Pick<ChatHistory, "lastModelId" | "lastProtocol">,
): HistoryMessage[] {
  const api = normalizeProtocol(protocol);
  const switched = !!(
    (previous.lastModelId && previous.lastModelId !== modelId) ||
    (previous.lastProtocol && normalizeProtocol(previous.lastProtocol) !== api)
  );
  const source = structuredClone([...messages]);
  let incompatible = switched;
  const sanitized = source.flatMap((message) => {
    if (message.role === "user" && message.selection) {
      const { selection, ...user } = message;
      const note = "本条历史消息发送时的选区 " + JSON.stringify(selection);
      return [{ ...user, content: [...parts(user), { type: "text", text: "\n" + note }] }];
    }
    // Older desktop sessions saved unbounded inspect results and a duplicate UI payload.
    // Apply today's read-result limit to the request copy, leaving the saved transcript intact.
    if (message.role === "toolResult" && message.toolName === "music_inspect" && !message.isError) {
      const blocks = parts(message);
      if (blocks.length === 1 && blocks[0].type === "text") {
        const raw = blocks[0].text ?? "";
        if (Buffer.byteLength(raw) > TOOL_PAYLOAD_BYTES) {
          try {
            const body = JSON.parse(raw);
            if (body && typeof body === "object" && !Array.isArray(body) && !body.error && !body.error_code) {
              const text = JSON.stringify(slimToolResponse("music_inspect", body));
              message.content = [{ ...blocks[0], text }];
              delete message.details;
            }
          } catch { /* Keep legacy non-JSON output as recorded. */ }
        }
      }
    }
    if (message.role !== "assistant" || !Array.isArray(message.content))
      return [message];
    const fromModel = message.model ?? previous.lastModelId;
    const fromProtocol = message.api ?? previous.lastProtocol;
    if (
      (!fromModel || fromModel === modelId) &&
      (!fromProtocol || normalizeProtocol(fromProtocol) === api)
    )
      return [message];
    incompatible = true;
    const content = message.content.filter((part) => part.type !== "thinking");
    for (const part of content) {
      delete part.textSignature;
      delete part.thinkingSignature;
      delete part.thoughtSignature;
      delete part.signature;
    }
    return content.length ? [{ ...message, content }] : [];
  });
  if (!incompatible) return sanitized;
  const merged: HistoryMessage[] = [];
  for (const message of sanitized) {
    const prior = merged.at(-1);
    if (prior?.role === message.role && textOnly(prior) && textOnly(message)) {
      const text = messageText(prior) + "\n\n" + messageText(message);
      merged[merged.length - 1] = {
        ...prior,
        content: [{ type: "text", text }],
      };
    } else merged.push(message);
  }
  return merged;
}

const diagnosticKeys = [
  "status",
  "revision",
  "error_code",
  "error_category",
  "retryable",
  "recovery_hint",
  "next_action",
  "current_revision",
  "locks",
  "loop_guard_triggered",
  "steering_hint",
  "recovery_condition",
  "rollback_status",
];
const diagnostics = (body: Record<string, unknown>) =>
  Object.fromEntries(
    diagnosticKeys
      .filter((key) => Object.hasOwn(body, key))
      .map((key) => [key, body[key]]),
  );

export const TOOL_PAYLOAD_BYTES = 24 * 1024;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");
export function slimToolResponse(
  tool: string,
  result: Record<string, unknown>,
): Record<string, unknown> {
  const mandatory = diagnostics(result);
  const slim = { ...compactToolPayload(tool, result), ...mandatory };
  return limitToolPayload(slim, mandatory, TOOL_PAYLOAD_BYTES);
}

function limitToolPayload(slim: Record<string, unknown>, mandatory: Record<string, unknown>, budget: number) {
  if (size(slim) <= budget) return slim;
  // Add whole fields up to the budget so JSON, UTF-8 and structured diagnostics stay intact.
  const bounded: Record<string, unknown> = {
    ...mandatory,
    payload_truncated: true,
  };
  for (const [key, value] of Object.entries(slim)) {
    if (Object.hasOwn(bounded, key)) continue;
    const candidate = { ...bounded, [key]: value };
    if (size(candidate) <= budget) bounded[key] = value;
    else if (Array.isArray(value)) {
      const prefix: unknown[] = [];
      let bytes = size({ ...bounded, [key]: [] });
      for (const item of value) {
        bytes += size(item) + (prefix.length ? 1 : 0);
        if (bytes > budget) break;
        prefix.push(item);
      }
      if (prefix.length) bounded[key] = prefix;
    }
  }
  if (size(bounded) <= budget) return bounded;
  // A diagnostic can itself exceed the wire budget. Keep its shape and explicitly flag truncation.
  return {
    ...(boundDiagnostic(mandatory, budget - 128) as Record<
      string,
      unknown
    >),
    payload_truncated: true,
    diagnostics_truncated: true,
  };
}

/** Shrink only the request copy. Keep the call, its result, and error evidence together. */
export function shortenToolResult(message: HistoryMessage, budget: number): HistoryMessage {
  if (message.role !== "toolResult" || message.isError) return message;
  const blocks = parts(message);
  if (blocks.length !== 1 || blocks[0].type !== "text") return message;
  const text = blocks[0].text ?? "";
  if (Buffer.byteLength(text) <= budget) return message;
  if (message.toolName === "music_skill")
    return { ...message, content: [{ ...blocks[0], text: truncateSkillText(text, budget) }] };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body) || body.error_code || body.error) return message;
    const identifiers = Object.fromEntries(Object.entries(body).filter(([key, value]) =>
      (key.endsWith("_id") || key === "artifact") && typeof value === "string"));
    const required = { ...diagnostics(body), ...identifiers };
    if (size(required) + 64 > budget) return message;
    const shorter = JSON.stringify(limitToolPayload(body, required, budget));
    const { details: _details, ...rest } = message;
    return { ...rest, content: [{ ...blocks[0], text: shorter }] };
  } catch { return message; }
}

function boundDiagnostic(value: unknown, budget: number): unknown {
  if (size(value) <= budget) return value;
  if (typeof value === "string") {
    let output = "";
    let remaining = budget - 5;
    for (const char of value) {
      remaining -= size(char) - 2;
      if (remaining < 0) break;
      output += char;
    }
    return budget >= 5 ? output + "…" : "";
  }
  if (Array.isArray(value)) {
    const output: unknown[] = [];
    let remaining = budget - 2;
    for (const item of value) {
      if (remaining < 8) break;
      const bounded = boundDiagnostic(item, remaining);
      output.push(bounded);
      remaining -= size(bounded) + 1;
    }
    return output;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    const available =
      budget - 2 - entries.reduce((sum, [key]) => sum + size(key) + 2, 0);
    if (available < entries.length * 4) return {};
    let excess = available;
    const large = entries.filter(
      ([, item]) => size(item) > available / entries.length,
    );
    const output: Record<string, unknown> = {};
    for (const [key, item] of entries) {
      if (size(item) <= available / entries.length) {
        output[key] = item;
        excess -= size(item);
      }
    }
    for (const [key, item] of large)
      output[key] = boundDiagnostic(item, Math.floor(excess / large.length));
    return output;
  }
  return null;
}

export function estimateTokens(value: unknown): number {
  const text =
    typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  let ordinary = 0;
  let wide = 0;
  for (const char of text) {
    if (
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
        char,
      )
    )
      wide++;
    else ordinary += char.length;
  }
  return Math.ceil(ordinary / 3.7 + wide);
}

export function measuredInput(
  usage: Record<string, unknown> | undefined,
): number | undefined {
  const values = [usage?.input, usage?.cacheRead, usage?.cacheWrite];
  const total = values.reduce<number>(
    (sum, value) =>
      sum +
      (typeof value === "number" && Number.isFinite(value) && value >= 0
        ? value
        : 0),
    0,
  );
  return total > 0 ? total : undefined;
}

export function contextUsage(
  estimatedTokens: number,
  limits: ModelLimits,
  compaction: Compaction | null,
  measuredTokens?: number,
  calibration = 1,
): ContextUsage {
  return {
    estimatedTokens,
    measuredTokens,
    contextWindow: limits.contextWindow,
    percent:
      ((measuredTokens ?? estimatedTokens * calibration) /
        Math.max(1, limits.contextWindow - limits.maxTokens)) *
      100,
    compactedCount: compaction?.count ?? 0,
    lastCompactedAt: compaction?.lastCompactedAt,
  };
}

function compactionBoundary(turns: HistoryMessage[][], keep: number): number {
  let retained = 0;
  for (let index = turns.length - 1; index >= 0; index--) {
    if (turns[index].some((message) => message.role === "assistant"))
      retained++;
    if (retained === keep) return index;
  }
  return 0;
}

export function canCompactHistory(
  messages: HistoryMessage[],
  keep: number,
): boolean {
  return compactionBoundary(splitTurns(messages), keep) > 0;
}

export function foldOlderTurns(
  messages: HistoryMessage[],
  keep: number,
): HistoryMessage[] {
  const turns = splitTurns(messages);
  const cut = compactionBoundary(turns, keep);
  if (cut === 0) return messages;
  return foldToolPayloads(turns.slice(0, cut).flat()).concat(turns.slice(cut).flat());
}

export function foldCompletedTurns(messages: HistoryMessage[]): HistoryMessage[] {
  return splitTurns(messages).flatMap((turn) => {
    const last = turn.at(-1);
    return last?.role === "assistant" && (!last.stopReason || last.stopReason === "stop")
      ? foldToolPayloads(turn)
      : turn;
  });
}

function foldToolPayloads(messages: HistoryMessage[]): HistoryMessage[] {
  const folded = foldHistoricalToolMessages(messages, { keepRecentToolTurns: 0 });
  return folded.messages.map((message: HistoryMessage, index: number) => {
    const source = messages[index];
    if (message === source) return message;
    if (
      source.role === "assistant" &&
      Array.isArray(source.content) &&
      source.content.some((part) =>
        Object.keys(part).some((key) => /signature/i.test(key)),
      )
    ) {
      return source;
    }
    // An error is already bounded on ingress and retains its recovery instructions.
    return source.role === "toolResult" && source.isError ? source : message;
  });
}

export async function compactHistory(
  messages: HistoryMessage[],
  previous: Compaction | null,
  anchors: ContextAnchors,
  keep = 3,
  summarize?: (text: string) => Promise<string | undefined>,
): Promise<{ messages: HistoryMessage[]; compaction: Compaction | null }> {
  const turns = splitTurns(messages);
  const cut = compactionBoundary(turns, keep);
  if (!cut) return { messages, compaction: previous };
  const older = turns.slice(0, cut);
  const intent = ([user]: HistoryMessage[]) => messageText(user).slice(0, 480) +
    (user.selection ? "（当时选区 " + JSON.stringify(user.selection) + "）" : "");
  const intents = older.map(intent);
  const recentIntents = [
    ...(previous?.recentIntents ?? []),
    ...intents,
    ...turns.slice(cut).map(intent),
  ].slice(-8);
  const errors = messages
    .filter((message) => message.role === "toolResult" && message.isError)
    .slice(-8)
    .map((message) => {
      try {
        return boundDiagnostic(
          diagnostics(JSON.parse(messageText(message))),
          650,
        );
      } catch {
        return messageText(message).slice(0, 400);
      }
    });
  const recentErrors = [...(previous?.recentErrors ?? []), ...errors].slice(-8);
  // Keep the opening brief and newest corrections when a block exceeds its share.
  const bounded = (text: string, limit: number) => {
    if (text.length <= limit) return text;
    const side = Math.floor((limit - 3) / 2);
    const head = text.slice(0, side).replace(/\n[^\n]*$/, "");
    const tail = text.slice(-side).replace(/^[^\n]*\n/, "");
    return head + "\n…\n" + tail;
  };
  const prior = bounded(previous?.summary ?? "", 1500);
  const userNotes = intents.map((text, i) => `用户[${i + 1}] ${text}`);
  const outcomes = older.map((turn, index) => {
    const n = index + 1;
    const outcome = turn
      .filter((m) => m.role === "assistant")
      .map(messageText)
      .filter(Boolean)
      .at(-1);
    const toolOutcomes = turn
      .filter((m) => m.role === "toolResult")
      .slice(-4)
      .map((m) => {
        const raw = messageText(m);
        try {
          const body = JSON.parse(raw);
          return [
            m.toolName,
            body.status,
            body.error_code,
            body.track_id,
            body.artifact,
          ]
            .filter(Boolean)
            .join(" ")
            .slice(0, 170);
        } catch {
          return raw.slice(0, 170);
        }
      });
    return [
      outcome && `助手[${n}] ${outcome.slice(0, 320)}`,
      ...toolOutcomes.map((text) => `工具[${n}] ${text}`),
    ]
      .filter(Boolean)
      .join("\n");
  });
  const source = [
    prior && `上次摘要\n${prior}`,
    bounded(userNotes.join("\n"), 2200),
    bounded(outcomes.filter(Boolean).join("\n"), 2700),
  ].filter(Boolean).join("\n\n");
  let summary = (await summarize?.(source).catch(() => undefined))?.trim().slice(0, 4500);
  if (!summary) {
    const excerpts = userNotes.map((note, i) =>
      [note, outcomes[i].slice(0, 320)].filter(Boolean).join("\n"),
    );
    summary = [prior, bounded(excerpts.join("\n"), 2900)].filter(Boolean).join("\n\n");
  }
  return {
    messages: turns.slice(cut).flat(),
    compaction: {
      summary,
      anchor: anchors.invariants,
      lockedScopes: anchors.lockedScopes,
      calibration: anchors.calibration,
      recentIntents,
      recentErrors,
      count: (previous?.count ?? 0) + 1,
      lastCompactedAt: Date.now(),
    },
  };
}

export type PendingEdits = {
  lastIssuedSeq: number;
  lastAckedSeq: number;
  edits: ManualEdit[];
};
export const emptyPendingEdits = (): PendingEdits => ({
  lastIssuedSeq: 0,
  lastAckedSeq: 0,
  edits: [],
});

export function manualEditPrefix(
  edits: ManualEdit[],
  limits: ModelLimits,
): ManualEdit[] {
  // Keep the pending edits within their share of the input budget.
  const budget = Math.max(
    640,
    Math.min(
      8_000,
      Math.floor((limits.contextWindow - limits.maxTokens) * 0.075),
    ),
  );
  let used = 0;
  for (const [index, edit] of edits.entries()) {
    used += estimateTokens(edit);
    if (used > budget && index > 0) return edits.slice(0, index);
  }
  return edits;
}
