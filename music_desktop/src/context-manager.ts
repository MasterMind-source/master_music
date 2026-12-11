import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import {
  compactToolPayload,
  foldHistoricalToolMessages,
} from "../../music_agent_core/packages/pi-core/src/context-optimizer.ts";
import type { ContextUsage, ManualEdit, TurnOutcome } from "./sync-types.ts";

export type ModelLimits = { contextWindow: number; maxTokens: number };
export type ChatConfig = Partial<ModelLimits> & {
  modelId: string;
  baseUrl: string;
  apiKey?: string;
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
export type ChatHistory = {
  schemaVersion: 2;
  compaction: Compaction | null;
  lastModelId: string | null;
  lastProtocol: string | null;
  lastCommittedTurnId: string | null;
  lastAckedEditSeq: number;
  lastUsage: ContextUsage | null;
  lastTurnOutcome?: TurnOutcome;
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
  else if (/^deepseek/.test(id)) [contextWindow, maxTokens] = [128_000, 8_192];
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
  else maxTokens = Math.min(maxTokens, Math.floor(contextWindow / 4));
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
  if (
    Array.isArray(raw) ||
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
  if (size(slim) <= TOOL_PAYLOAD_BYTES) return slim;
  // Add whole fields up to the budget so JSON, UTF-8 and structured diagnostics stay intact.
  const bounded: Record<string, unknown> = {
    ...mandatory,
    payload_truncated: true,
  };
  for (const [key, value] of Object.entries(slim)) {
    if (Object.hasOwn(bounded, key)) continue;
    const candidate = { ...bounded, [key]: value };
    if (size(candidate) <= TOOL_PAYLOAD_BYTES) bounded[key] = value;
    else if (Array.isArray(value)) {
      const prefix: unknown[] = [];
      let bytes = size({ ...bounded, [key]: [] });
      for (const item of value) {
        bytes += size(item) + (prefix.length ? 1 : 0);
        if (bytes > TOOL_PAYLOAD_BYTES) break;
        prefix.push(item);
      }
      if (prefix.length) bounded[key] = prefix;
    }
  }
  if (size(bounded) <= TOOL_PAYLOAD_BYTES) return bounded;
  // A diagnostic can itself exceed the wire budget. Keep its shape and explicitly flag truncation.
  return {
    ...(boundDiagnostic(mandatory, TOOL_PAYLOAD_BYTES - 128) as Record<
      string,
      unknown
    >),
    payload_truncated: true,
    diagnostics_truncated: true,
  };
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
  const older = turns.slice(0, cut).flat();
  const folded = foldHistoricalToolMessages(older, { keepRecentToolTurns: 0 });
  return folded.messages
    .map((message: HistoryMessage, index: number) => {
      const source = older[index];
      if (message === source) return message;
      if (
        source.role === "assistant" &&
        Array.isArray(source.content) &&
        source.content.some((part) =>
          Object.keys(part).some((key) => /signature/i.test(key)),
        )
      )
        return source;
      if (source.role !== "toolResult" || !source.isError) return message;
      // An error is already bounded on ingress and retains its recovery instructions.
      return source;
    })
    .concat(turns.slice(cut).flat());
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
  const intents = older.map((turn) => messageText(turn[0]).slice(0, 480));
  const recentIntents = [
    ...(previous?.recentIntents ?? []),
    ...intents,
    ...turns.slice(cut).map((turn) => messageText(turn[0]).slice(0, 480)),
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
  const excerpts = older.slice(-10).map((turn) => {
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
      messageText(turn[0]).slice(0, 420),
      outcome?.slice(0, 320),
      ...toolOutcomes,
    ]
      .filter(Boolean)
      .join(" → ");
  });
  const source = [previous?.summary.slice(-1700), ...excerpts]
    .filter(Boolean)
    .join("\n")
    .slice(-6500);
  const summary =
    (await summarize?.(source).catch(() => undefined))?.trim().slice(0, 4500) ||
    source.slice(-4500);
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
  // Both the editor snapshot and the dedicated manual-edits block carry the prefix.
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
