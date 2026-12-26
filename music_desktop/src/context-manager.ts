import {
  truncateSkillText, compactToolPayload, foldHistoricalToolMessages, projectMidiEventPage,
  resolveModelLimits as inferModelLimits, type ModelLimits,
} from "../../music_agent_core/index.ts";
import { writeJsonAtomic } from "./atomic-json.ts";
import { randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { readFile } from "node:fs/promises";
import type { ContextUsage, EditorSelection, ManualEdit, TurnOutcome } from "./sync-types.ts";
import type { Operation } from "./chat-verification.ts";

export { writeJsonAtomic };
export type { ModelLimits };

export type ChatConfig = Partial<ModelLimits> & {
  ptc?: boolean;
  effort?: string;
  effortDefault?: boolean;
  temperature?: number;
  skills?: { name: string; body: string }[];
  modelId: string;
  providerId?: string;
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
  turnId?: string;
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
// Store editor facts only. Active locks, skill grants and recovery instructions
// are assembled separately by the worker and never belong to a replay snapshot.
type ProjectSnapshot = Record<string, unknown> & { revision: number };
export type ChatHistory = {
  turnSnapshots?: Record<string, ProjectSnapshot>;
  ptcRecovery?: {
    request: string;
    lastRequest?: string;
    selection?: HistoryMessage["selection"];
    writes: string[];
    pendingExports?: string[];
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
  override: Partial<ModelLimits & Pick<ChatConfig, "baseUrl" | "providerId" | "configGeneration">> = {},
): ModelLimits {
  const api = normalizeProtocol(protocol);
  const limits = inferModelLimits(modelId, api, override);
  const { baseUrl, providerId, configGeneration } = override;
  if (!requestOutput && process.send && /(?:^|[/\\])pi-worker\.mjs$/.test(process.argv[1] ?? "") &&
      baseUrl && URL.canParse(baseUrl)) {
    requestOutput = { modelId, providerId, configGeneration, protocol: api, modelMaxTokens: limits.maxTokens };
    observeSentOutput(new URL(baseUrl).origin, requestOutput);
  }
  return limits;
}

export type RequestOutput = {
  modelId: string;
  providerId?: string;
  configGeneration?: number;
  protocol: string;
  modelMaxTokens: number;
  sent?: { maxTokens?: number };
};

let requestOutput: RequestOutput | undefined;

export function sentOutputCap(payload: unknown): number | undefined {
  if (!payload || typeof payload !== "object") return;
  const body = payload as {
    max_tokens?: unknown;
    max_completion_tokens?: unknown;
    max_output_tokens?: unknown;
    generationConfig?: { maxOutputTokens?: unknown };
  };
  const maxTokens = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens ?? body.generationConfig?.maxOutputTokens;
  if (typeof maxTokens === "number" && Number.isSafeInteger(maxTokens) && maxTokens > 0) return maxTokens;
}

function observeSentOutput(origin: string, output: RequestOutput) {
  type Request = { origin: string; method: string };
  const bodies = new WeakMap<Request, Buffer[]>();
  // One desktop worker per turn. Read the final payload after the SDK's context clamp
  // and protocol serialization, and expose only the scalar limit through usage IPC.
  subscribe("undici:request:bodyChunkSent", event => {
    const { request, chunk } = event as { request: Request; chunk: Uint8Array | string };
    if (request.origin !== origin || request.method !== "POST" ||
        (typeof chunk !== "string" && !(chunk instanceof Uint8Array))) return;
    const parts = bodies.get(request) ?? [];
    parts.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    bodies.set(request, parts);
  });
  subscribe("undici:request:bodySent", event => {
    const { request } = event as { request: Request };
    const parts = bodies.get(request);
    if (!parts) return;
    bodies.delete(request);
    try {
      const body: unknown = JSON.parse((parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString("utf8"));
      output.sent = { maxTokens: sentOutputCap(body) };
    } catch { /* Ignore bodies that aren't model JSON. */ }
  });
}

export function splitTurns(
  messages: readonly HistoryMessage[],
): HistoryMessage[][] {
  const turns: HistoryMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user" && (!message.correction || !turns.length)) turns.push([]);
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

const snapshotKeys = [
  "revision", "dirty", "session_id", "bpm", "timeline", "selection", "selection_detail",
  "selection_unavailable", "track_count", "tracks", "sections", "manualEdits",
] as const;

export function projectSnapshot(state: ProjectSnapshot): ProjectSnapshot {
  return Object.fromEntries(snapshotKeys.filter(key => Object.hasOwn(state, key))
    .map(key => [key, state[key]])) as ProjectSnapshot;
}

export function serializeProjectSnapshot(state: ProjectSnapshot, full = false): string {
  const snapshot = full ? state : projectSnapshot(state);
  return "工程快照（来自编辑器）\n" + JSON.stringify(snapshot).replaceAll("<", "\\u003c");
}

// Repair missing IDs once, before projecting or compacting. A legacy turn
// without editor data keeps its recorded selection, never today's GUI state.
export function reconcileTurnSnapshots(history: ChatHistory): boolean {
  const users = history.messages.filter(m => m.role === "user" && !m.correction);
  const seen = new Set<string>();
  const snapshots = new Map<string, ProjectSnapshot>();
  let changed = false;
  for (const user of users) {
    let id = user.turnId;
    if (typeof id !== "string" || !id || seen.has(id)) {
      const lastId = user === users.at(-1) && history.lastCommittedTurnId;
      id = typeof lastId === "string" && lastId && !seen.has(lastId) ? lastId : randomUUID();
      user.turnId = id;
      changed = true;
    }
    seen.add(id);
    const saved = history.turnSnapshots?.[id];
    if (saved && Number.isSafeInteger(saved.revision) && saved.revision >= 0) {
      const snapshot = projectSnapshot(saved);
      snapshots.set(id, snapshot);
      changed ||= Object.keys(snapshot).length !== Object.keys(saved).length;
    }
  }
  if (history.turnSnapshots !== undefined) {
    changed ||= !history.turnSnapshots || typeof history.turnSnapshots !== "object" ||
      Array.isArray(history.turnSnapshots) || snapshots.size !== Object.keys(history.turnSnapshots).length;
    history.turnSnapshots = Object.fromEntries(snapshots);
  }
  return changed;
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
  const snapshotsChanged = reconcileTurnSnapshots(history);
  // Older recovered histories kept the warning only in the UI outcome.
  const migrateInterrupted = !history.interruptedWrite && history.lastCommittedTurnId && history.reconciledTurnId !== history.lastCommittedTurnId &&
    history.lastTurnOutcome?.failure?.code === "write_interrupted";
  if (migrateInterrupted) {
    const request = messages.slice().reverse().find(m => m.role === "user");
    history.interruptedWrite = { turnId: history.lastCommittedTurnId!, request: request ? messageText(request) : "" };
  }
  if (
    snapshotsChanged || migrateInterrupted || Array.isArray(raw) ||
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

// Pi reads assistant.usage even when it has to estimate a rebuilt prefix.
export const emptyUsage = () => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function readableThinking(part: Block): boolean {
  // Completions uses the field name itself as a replay marker. Anything
  // carrying other provider metadata may be required for signed replay.
  return part.type === "thinking" && typeof part.thinking === "string" && !part.redacted &&
    (!part.thinkingSignature || part.thinkingSignature === "reasoning_content") &&
    Object.keys(part).every(key => ["type", "thinking", "thinkingSignature", "redacted"].includes(key));
}

export function completedOutcome(outcome: NonNullable<ChatHistory["turnOutcomes"]>[string] | undefined) {
  return outcome?.status === "completed" && !outcome.failure &&
    (outcome.writeState === undefined || outcome.writeState === "none" || outcome.writeState === "confirmed") &&
    (outcome.writeReceipts === undefined ||
      Array.isArray(outcome.writeReceipts) && outcome.writeReceipts.every(receipt => receipt?.status === "confirmed"));
}

type ReplayHistory = Partial<Pick<ChatHistory,
  "lastModelId" | "lastProtocol" | "turnSnapshots" | "lastTurnOutcome" | "lastCommittedTurnId" | "turnOutcomes">> &
  { protectedTurnIds?: string[] };

// Only call on historical messages. The worker appends the entire live
// agent turn (including corrections and retries) after this projection.
function completedHistoryForRequest(
  messages: readonly HistoryMessage[],
  protocol?: string,
  previous?: ReplayHistory,
) {
  if (messages[0]?.role !== "user") return messages;
  const protectedIds = new Set(previous?.protectedTurnIds);
  return splitTurns(messages).flatMap(turn => {
    const id = turn[0].turnId;
    if (id && (protectedIds.has(id) || (Object.hasOwn(previous?.turnOutcomes ?? {}, id) &&
        !completedOutcome(previous?.turnOutcomes?.[id])))) return turn;
    const last = turn.at(-1);
    if (last?.role !== "assistant" || last.errorMessage || (last.stopReason && last.stopReason !== "stop") ||
        parts(last).some(part => part.type === "toolCall")) return turn;
    // settleHistory can save partial text as "stop" after an abort or failure.
    if (last === messages.at(-1) && previous?.lastTurnOutcome && !completedOutcome(previous.lastTurnOutcome) &&
        (!previous.lastCommittedTurnId || previous.lastCommittedTurnId === turn[0].turnId)) return turn;
    return turn.flatMap<HistoryMessage>(message => {
      if (message.role !== "assistant" || !Array.isArray(message.content) ||
          normalizeProtocol(message.api ?? protocol) !== "openai-completions") return [message];
      const content = message.content.filter(part => !readableThinking(part));
      if (!content.length) return [];
      return content.length === message.content.length ? [message] : [{ ...message, content, usage: emptyUsage() }];
    });
  });
}

// A receipt can outlive an edit lock. Retain the save/recovery facts, but
// only the live tail and subsequent tool calls may supply editor directives.
function historicalField(key: string, value: unknown) {
  if (key === "project_state" && value && typeof value === "object") {
    const { saved, uncertain } = value as Record<string, unknown>;
    return saved === undefined && uncertain === undefined ? undefined : { saved, uncertain };
  }
  if (["invariants", "locks", "lockedScopes", "locked_scopes"].includes(key)) return undefined;
  return value;
}

export function historicalReceiptText(text: string): string {
  if (!/"(?:project_state|invariants|locks|lockedScopes|locked_scopes)"/.test(text)) return text;
  try { return JSON.stringify(JSON.parse(text, historicalField)); }
  catch { return text; } // Legacy results can be plain text.
}

// Older summaries append batch receipts as JSON lines. Strip stale editor
// directives before either replaying or summarizing those receipts again.
function historicalSummary(summary: string) {
  return summary.split("\n").map(historicalReceiptText).join("\n");
}

export function compactionForRequest({ summary, recentIntents, recentErrors }: Pick<Compaction, "summary" | "recentIntents" | "recentErrors">) {
  return { summary: historicalSummary(summary), recentIntents,
    recentErrors: JSON.parse(JSON.stringify(recentErrors ?? [], historicalField)) };
}

export function sanitizeMessagesForRequest(
  messages: readonly HistoryMessage[],
  modelId: string | undefined,
  protocol: string | undefined,
  previous: ReplayHistory,
): HistoryMessage[] {
  const api = normalizeProtocol(protocol);
  const switched = !!(
    (previous.lastModelId && previous.lastModelId !== modelId) ||
    (previous.lastProtocol && normalizeProtocol(previous.lastProtocol) !== api)
  );
  const source = structuredClone(completedHistoryForRequest(messages, previous.lastProtocol ?? protocol, previous));
  let incompatible = switched;
  const sanitized = source.flatMap<HistoryMessage>((message) => {
    if (message.role === "user") {
      const { selection, turnId, ...user } = message;
      const snapshot = turnId && !user.correction && previous.turnSnapshots?.[turnId];
      if (snapshot && Number.isSafeInteger(snapshot.revision)) {
        const reference: HistoryMessage = {
          role: "user", timestamp: user.timestamp,
          content: [{ type: "text", text: serializeProjectSnapshot(snapshot) }],
        };
        return [reference, user];
      }
      if (!selection) return [message];
      const note = "本条历史消息发送时的选区 " + JSON.stringify(selection);
      return [{ ...user, content: [...parts(user), { type: "text", text: "\n" + note }] }];
    }
    if (message.role === "toolResult" && message.toolName === "music_skill" && !message.isError) {
      delete message.details;
      return [{ ...message, content: [{ type: "text", text: "历史技能调用，仅供参考。正文已省略，需要时重新加载。" }] }];
    }
    if (message.role === "toolResult") {
      if (typeof message.content === "string") message.content = historicalReceiptText(message.content);
      else for (const part of message.content) {
        if (part.type === "text" && part.text) part.text = historicalReceiptText(part.text);
      }
      if (message.details && typeof message.details === "object") {
        message.details = JSON.parse(JSON.stringify(message.details, historicalField));
      }
    }
    // Older desktop sessions saved unbounded inspect results and a duplicate UI payload.
    // Apply today's read-result limit to the request copy, leaving the saved transcript intact.
    if (message.role === "toolResult" && message.toolName === "music_inspect" && !message.isError) {
      const blocks = parts(message);
      if (blocks.length === 1 && blocks[0].type === "text") {
        const raw = blocks[0].text ?? "";
        const overBudget = Buffer.byteLength(raw) > TOOL_PAYLOAD_BYTES;
        if (overBudget || raw.includes('"midi_event_page"')) {
          try {
            const body = JSON.parse(raw);
            if (body && typeof body === "object" && !Array.isArray(body) && !body.error && !body.error_code &&
                (body.report_kind === "midi_event_page" || overBudget)) {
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
    if (!modelId || (
      (!fromModel || fromModel === modelId) &&
      (!fromProtocol || normalizeProtocol(fromProtocol) === api)
    ))
      return [message];
    incompatible = true;
    const content = message.content.filter((part) => part.type !== "thinking");
    for (const part of content) {
      delete part.textSignature;
      delete part.thinkingSignature;
      delete part.thoughtSignature;
      delete part.signature;
    }
    return content.length ? [{ ...message, content, usage: emptyUsage() }] : [];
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
        ...(prior.role === "assistant" && { usage: emptyUsage() }),
      };
    } else merged.push(message);
  }
  return merged;
}

const diagnosticKeys = [
  "true_peak_dbtp", "true_peak_warning", "suggested_master_trim_db", "render_tail_mode",
  "note_diagnostics",
  "status",
  "revision",
  "revision_confirmed",
  "project_state",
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
  const compact = compactToolPayload(tool, result);
  // Core can reject a page before Desktop restores the receipt diagnostics.
  const slim = compact.report_kind === "midi_event_page" && compact.error_code && !mandatory.error_code
    ? { ...mandatory, ...compact }
    : { ...compact, ...mandatory };
  // The explicit full audit has already passed through the core redactor.
  if (tool === "music_analyze" && result.mode === "form_audit" && result.detail_level === "standard") return slim;
  return limitToolPayload(slim, mandatory, TOOL_PAYLOAD_BYTES);
}

function limitToolPayload(slim: Record<string, unknown>, mandatory: Record<string, unknown>, budget: number) {
  if (slim.report_kind === "midi_event_page") {
    if (!slim.error_code && !slim.error) {
      const projected = projectMidiEventPage(slim, budget);
      if (projected.ok) return projected.payload;
      const failure = { report_kind: "midi_event_page", status: "failed", error_code: projected.error_code };
      const diagnostic = { ...mandatory, ...failure };
      return size(diagnostic) <= budget ? diagnostic : failure;
    }
    mandatory = { ...mandatory, report_kind: slim.report_kind, status: slim.status, error_code: slim.error_code };
  }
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
    if (body.report_kind !== "midi_event_page" && size(required) + 64 > budget) return message;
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

// Local billing counters are never part of the provider payload.
export function withoutUsage(messages: readonly HistoryMessage[]) {
  return messages.map(({ usage, ...message }) => message);
}

export function estimateTokens(value: unknown, previous?: ReplayHistory): number {
  if (Array.isArray(value) && value[0]?.role === "user") {
    value = withoutUsage(completedHistoryForRequest(value, previous?.lastProtocol ?? undefined, previous));
  } else if (value && typeof value === "object" && "compaction" in value &&
      "messages" in value && Array.isArray(value.messages)) {
    // Manual compact has no live packet or target model. Replay the retained
    // history in its original protocols, with snapshots counted only once.
    const { messages, turnSnapshots, compaction, ...rest } = value as Pick<ChatHistory, "messages" | "compaction" | "turnSnapshots">;
    const replay = sanitizeMessagesForRequest(messages, undefined, previous?.lastProtocol ?? undefined, { ...previous, turnSnapshots });
    value = { ...rest, compaction: compaction && compactionForRequest(compaction), messages: withoutUsage(replay) };
  }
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

export const writableChatLimits = { maxInputTokensPerRound: "unlimited", maxWallClockMs: 600_000 } as const;

export function inputBreakdown(usage?: Record<string, unknown>) {
  const tokens = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return { uncached_input_tokens: tokens(usage?.input), cache_read_tokens: tokens(usage?.cacheRead),
    cache_write_tokens: tokens(usage?.cacheWrite) };
}

export function measuredInput(usage: Record<string, unknown> | undefined): number | undefined {
  return Object.values(inputBreakdown(usage)).reduce((sum, n) => sum + n, 0) || undefined;
}

export function contextUsage(
  estimatedTokens: number,
  limits: ModelLimits,
  compaction: Compaction | null,
  measuredTokens?: number,
  calibration = 1,
): ContextUsage & { requestOutput?: RequestOutput } {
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
    ...(requestOutput && { requestOutput }),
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
  overheadTokens = 0,
): boolean {
  const turns = splitTurns(messages);
  const cut = compactionBoundary(turns, keep);
  if (!cut || !overheadTokens) return cut > 0;
  return estimateTokens(completedHistoryForRequest(turns.slice(0, cut).flat()).map(message => message.content)) > overheadTokens;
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
  const intent = (turn: HistoryMessage[]) => turn.filter(m => m.role === "user").map(user =>
    messageText(user).slice(0, 480) + (user.selection ? "（当时选区 " + JSON.stringify(user.selection) + "）" : "")
  ).join("\n用户更正：");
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
          diagnostics(JSON.parse(messageText(message), historicalField)),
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
  const prior = bounded(historicalSummary(previous?.summary ?? ""), 1500);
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
        if (m.toolName === "music_skill" && !m.isError) return "music_skill（历史调用）";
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
