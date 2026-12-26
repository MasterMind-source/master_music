import { hasScoreResult, scoreMetadata } from "./score-budget.ts";
import {
  closedToolTurn, emergencyFoldToolMessages, isReadOnlyMusicTool, needsRecovery,
  planHistoryProjection, projectCompletedToolTurns, projectMidiEventPage, v2ToolDeclarationForModel,
  type CoreContextMessage, type HistoryPolicy,
} from "../../music_agent_core/index.ts";
import {
  compactHistory as compactChatHistory,
  completedOutcome,
  historicalReceiptText,
  estimateTokens,
  normalizeProtocol,
  splitTurns,
  shortenToolResult as shortenChatToolResult,
  slimToolResponse,
  TOOL_PAYLOAD_BYTES,
  type ChatHistory,
  type HistoryMessage,
} from "./context-manager.ts";

// Restrict the model declaration only. Stale calls still reach the task guard for a precise recovery hint.
export function taskTool(tool: { name: string; parameters: Record<string, any> }, mix: "minimal" | "detailed") {
  if (tool.name === "music_mix" || tool.name === "music_revise" || tool.name === "music_style" || tool.name === "music_arrange")
    return { ...tool, ...v2ToolDeclarationForModel(tool.name, { mix }) };
  if (tool.name !== "music_project") return tool;
  const { parameters } = tool;
  const { properties } = parameters;
  const { action } = properties;
  return { ...tool, parameters: { ...parameters, properties: { ...properties,
    action: { ...action, enum: action.enum.filter((a: string) => !["create", "open", "close"].includes(a)) },
  } } };
}

// Only a real summary advances the active transcript boundary. Keep the
// displaced original messages locally, outside the worker and its token count.
type AuditHistory = ChatHistory & { archivedMessages?: HistoryMessage[] };
export function archivePrefix(history: AuditHistory, retained: HistoryMessage[]) {
  const removed = history.messages.length - retained.length;
  return removed > 0 ? {
    archivedMessages: [...(history.archivedMessages ?? []), ...history.messages.slice(0, removed)],
  } : {};
}

export function historyForWorker(history: AuditHistory) {
  const { archivedMessages, turnOutcomes, lastTurnOutcome, ...active } = history;
  const protectedTurnIds: string[] = [];
  const reasoningTurnIds: string[] = [];
  for (const [id, outcome] of Object.entries(turnOutcomes ?? {})) {
    if (completedOutcome(outcome)) continue;
    protectedTurnIds.push(id);
    if (!completedOutcome(outcome, "reasoning")) reasoningTurnIds.push(id);
  }
  return { ...active, protectedTurnIds, reasoningTurnIds, lastTurnOutcome: lastTurnOutcome && { ...lastTurnOutcome, activity: undefined } };
}

type StepState = "succeeded" | "failed" | "skipped" | "unknown";
type BatchStep = {
  index: number;
  status: StepState;
  response: Record<string, unknown>;
};

export function batchSteps(steps: Record<string, unknown>[], body: Record<string, unknown>, dispatched: boolean): BatchStep[] {
  const indexed = new Map<number, Record<string, unknown>>();
  if (Array.isArray(body.steps)) {
    for (const step of body.steps) {
      if (Number.isSafeInteger(step?.index) && step.index >= 0 && step.index < steps.length &&
          step.response && typeof step.response === "object") indexed.set(step.index, step.response);
    }
  }
  const failed = new Set(Array.isArray(body.failed_step_indexes) ? body.failed_step_indexes : []);
  if (Number.isSafeInteger(body.failed_step_index)) failed.add(body.failed_step_index);
  const completed = new Set(Array.isArray(body.completed_step_indexes) ? body.completed_step_indexes : []);
  // A reported failure only establishes that the remaining suffix was skipped
  // when the batch actually stopped on error. Gaps before that step stay unknown.
  const stop = body.stop_on_error === true
    ? Math.min(...Array.from(failed).filter(index => Number.isSafeInteger(index) && index >= 0 && index < steps.length))
    : Infinity;
  const rejectedBatch = !indexed.size && (body.status === "rejected" ||
    body.status === "failed" && !needsRecovery(body) &&
      ["precondition", "conflict", "invalid_input", "unsupported"].includes(String(body.error_category)));
  return steps.map((_, index) => {
    const response = indexed.get(index);
    let status: StepState;
    if (response) {
      status = response.status === "skipped" ? "skipped"
        : response.status !== "rejected" && (needsRecovery(response) || response.status === "unknown") ? "unknown"
        : failed.has(index) || response.error_code || (response.status !== undefined && response.status !== "succeeded")
        ? "failed" : "succeeded";
    } else if (failed.has(index)) status = "unknown";
    else if (completed.has(index)) status = "succeeded";
    else if (!dispatched || rejectedBatch || index > stop) status = "skipped";
    else status = "unknown";
    return { index, status, response: response ?? {} };
  });
}

const indexes = {
  succeeded: "completed_step_indexes",
  failed: "failed_step_indexes",
  skipped: "skipped_step_indexes",
  unknown: "unknown_step_indexes",
} as const;

export function compactBatchReceipt(body: Record<string, unknown>, budget = TOOL_PAYLOAD_BYTES): Record<string, unknown> {
  const steps = Array.isArray(body.steps) ? body.steps : [];
  const details = slimToolResponse("music_batch", body);
  const evidence = Object.fromEntries(Object.values(indexes).flatMap(key =>
    Array.isArray(body[key]) ? [[key, body[key]]] : []));
  for (const [status, key] of Object.entries(indexes)) {
    evidence[key] ??= steps.flatMap(step => {
      const response = step?.response ?? step;
      const state = needsRecovery(response ?? {}) ? "unknown" : response?.status ?? (response?.error_code ? "failed" : "succeeded");
      return (state === status || state === "rejected" && status === "failed") && Number.isSafeInteger(step?.index) ? [step.index] : [];
    });
  }
  const compactSteps = new Map((Array.isArray(details.steps) ? details.steps : []).map(step => [step.index, step]));
  const stepDetails = steps.map((step, position): Record<string, any> => {
    const response = step.response ?? step;
    const index = step.index ?? position;
    const ids = Object.fromEntries(["track_id", "clip_id", "region_id", "fragment_id", "checkpoint_id"].flatMap(key =>
      typeof response[key] === "string" ? [[key, response[key].slice(0, 256)]] : []));
    const compact = compactSteps.get(index);
    const midiRead = response.view === "midi_events" || step.view === "midi_events";
    if (response.report_kind === "midi_event_page" || response.report_kind === "midi_events" ||
        (midiRead && (response.page || response.events))) {
      // Whole-field truncation of the batch may have removed this step. Use
      // the redacted single-page path in that case, never the raw events.
      if (response.error_code) return { ...ids, index, report_kind: "midi_event_page",
        status: "failed", error_code: response.error_code };
      const page = compact?.report_kind === "midi_event_page" ? compact :
        slimToolResponse("music_inspect", { ...response, index, report_kind: "midi_event_page",
          status: response.status ?? "succeeded" });
      return { ...ids, ...page, index };
    }
    return { ...compact, ...ids, index, note_diagnostics: response.note_diagnostics, score_ref: response.score_ref, error_code: response.error_code, status: response.status ?? (response.error_code ? "failed" : "succeeded"),
      ...(Array.isArray(response.steps) ? { batch: compactBatchReceipt(response, budget) } : response.batch ? { batch: response.batch } : {}) };
  });
  const essential = { true_peak_dbtp: body.true_peak_dbtp, true_peak_warning: body.true_peak_warning,
    suggested_master_trim_db: body.suggested_master_trim_db, render_tail_mode: body.render_tail_mode, status: body.status, note_diagnostics: body.note_diagnostics, revision: body.revision, step_count: steps.length, ...evidence };
  const full = { ...details, ...essential, steps: stepDetails };
  if (Buffer.byteLength(JSON.stringify(full)) <= budget) return full;
  // Reserve the envelope, execution evidence and an explicit error for
  // every page before sharing the remaining bytes among contiguous prefixes.
  const pages: { position: number; source: Record<string, unknown> }[] = [];
  const retained: Record<string, unknown>[] = [];
  for (const step of stepDetails) {
    const { index, status, track_id, clip_id, region_id, fragment_id, checkpoint_id, batch, score_ref, error_code, note_diagnostics } = step;
    if (step.report_kind === "midi_event_page") {
      if (!error_code) pages.push({ position: retained.length, source: step });
      retained.push({ index, track_id, clip_id, report_kind: step.report_kind, status: "failed",
        error_code: error_code ?? "midi_event_page_unaccommodatable" });
    } else if (note_diagnostics || score_ref || error_code || track_id || clip_id || region_id || fragment_id || checkpoint_id || batch) {
      retained.push({ index, status, score_ref, error_code, note_diagnostics, track_id, clip_id, region_id, fragment_id, checkpoint_id, batch });
    }
  }
  const compact = { ...essential, error_code: details.error_code, recovery_hint: details.recovery_hint,
    revision_confirmed: body.revision_confirmed, partial_write: body.partial_write, partial_failure: body.partial_failure,
    unknown_write: body.unknown_write, writeState: body.writeState, write_state: body.write_state,
    payload_truncated: true, steps: retained };
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  let remaining = budget - bytes(compact);
  for (const [i, { position, source }] of pages.entries()) {
    const reserved = bytes(retained[position]);
    const page = projectMidiEventPage(source, reserved + Math.floor(remaining / (pages.length - i)));
    if (page.ok) {
      retained[position] = page.payload;
      remaining -= bytes(page.payload) - reserved;
    } else retained[position].error_code = page.error_code;
  }
  return compact;
}

function shortenBatch(message: HistoryMessage, budget: number) {
  try {
    const text = typeof message.content === "string" ? message.content :
      message.content.find(block => block.type === "text")?.text;
    if (!text || Buffer.byteLength(text) <= budget) return message;
    const { score_summary, ...body } = JSON.parse(text);
    const compact = JSON.stringify({ ...compactBatchReceipt(body, budget), ...scoreMetadata(message),
      project_state: body.project_state, step_count: body.step_count ?? body.steps?.length });
    if (Buffer.byteLength(compact) >= Buffer.byteLength(text) || estimateTokens(compact) >= estimateTokens(text)) return message;
    const { details: _details, ...rest } = message;
    return { ...rest, content: [{ type: "text", text: compact }] };
  } catch {
    return message;
  }
}

export function shortenToolResult(message: HistoryMessage, budget: number) {
  const metadata = scoreMetadata(message);
  if (metadata && message.toolName !== "music_batch" && Buffer.byteLength(JSON.stringify(message.content)) > budget) {
    return { ...message, content: [{ type: "text", text: JSON.stringify({ ...metadata, payload_truncated: true }) }] };
  }
  return message.toolName === "music_batch" ? shortenBatch(message, budget) : shortenChatToolResult(message, budget);
}

type HistoricalReplay = Pick<ChatHistory, "messages" | "lastTurnOutcome" | "turnOutcomes" |
  "lastProtocol" | "ptcRecovery" | "interruptedWrite" | "turnSnapshots"> & { protectedTurnIds?: string[] };

function historyPolicy(replay: Partial<HistoricalReplay>): HistoryPolicy {
  const protectedIds = new Set(replay.protectedTurnIds);
  return {
    activeTurn: false,
    defaultApi: normalizeProtocol(replay.lastProtocol ?? undefined),
    isReadOnly: isReadOnlyMusicTool,
    needsRecovery,
    // The persisted recovery record cannot prove that an older receipt is
    // independent of the interrupted write or partial program.
    recoveryPending: !!(replay.ptcRecovery || replay.interruptedWrite),
    isProtectedTurn(turn, latest) {
      const id = turn[0]?.turnId;
      if (id && protectedIds.has(id)) return true;
      const outcome = id && Object.hasOwn(replay.turnOutcomes ?? {}, id) ? replay.turnOutcomes![id] :
        latest ? replay.lastTurnOutcome : undefined;
      return outcome !== undefined && !completedOutcome(outcome);
    },
  };
}

// Corrections belong to the original Desktop user turn. The Core view and
// the audit have identical indexes, and only the projected payloads go on wire.
function coreHistory(messages: readonly HistoryMessage[]): (CoreContextMessage & { snapshot?: unknown })[] {
  return messages.map((message, index) => index > 0 && message.role === "user" && message.correction
    ? { ...message, role: "developer" } : message);
}

export function projectOldTurns(history: HistoricalReplay) {
  const input = coreHistory(history.messages);
  let snapshot: NonNullable<ChatHistory["turnSnapshots"]>[string] | undefined;
  for (const [i, message] of history.messages.entries()) {
    if (input[i].role === "user") {
      snapshot = message.turnId ? history.turnSnapshots?.[message.turnId] : undefined;
      if (snapshot) input[i] = { ...message, snapshot };
    }
    // Legacy receipts can lack the lock, mode or snapshot used for the read.
    // Distinct replay-only evidence fences those receipts from deduplication.
    if (message.role === "toolResult" && (message.lockedScopes === undefined || message.mode === undefined || !snapshot))
      input[i] = { ...message, snapshot: { result: i } };
  }
  const projection = projectCompletedToolTurns(input, historyPolicy(history));
  return {
    ...projection,
    messages: projection.messages.map((message, i): HistoryMessage => {
      const original = history.messages[i];
      if (message === input[i]) return original;
      if (input[i] === original) return message;
      const { content, details, structuredContent } = message;
      return { ...original, content, ...(details !== undefined && { details }),
        ...(structuredContent !== undefined && { structuredContent }) };
    }),
  };
}

export function foldOlderTurns(replay: HistoricalReplay, keep: number, target = Infinity) {
  const { messages } = replay;
  const input = coreHistory(messages);
  const policy = { ...historyPolicy(replay), minKeep: keep };
  const plan = planHistoryProjection(input, policy);
  if (target <= 0 || !plan.turns.some(turn => turn.groups?.length)) return messages;
  const { messages: folded } = emergencyFoldToolMessages(input, policy);
  const replacements = new Map<number, HistoryMessage>();
  for (const turn of plan.turns) {
    for (const group of turn.groups ?? []) {
      if (target <= 0) break;
      const results = group.calls.map(call => turn.start + call.resultIndex);
      if (results.some(index => scoreMetadata(messages[index]))) continue;
      const saved = results.reduce((sum, index) => sum + estimateTokens(messages[index]) - estimateTokens(folded[index]), 0);
      if (saved <= 0) continue;
      for (const index of results) replacements.set(index, folded[index]);
      target -= saved;
    }
  }
  return replacements.size ? messages.map((entry, i) => replacements.get(i) ?? entry) : messages;
}

export function emergencyToolGroups(current: HistoryMessage[], replay: Partial<HistoricalReplay> = {}) {
  const turn = splitTurns(current).at(-1);
  if (!turn) return [];
  // A live request has no formal reply yet. Validate every real call and
  // receipt with Core before using a local terminator for the results-only pass.
  const input = [...coreHistory(turn), { role: "assistant", content: [], stopReason: "stop" }];
  const groups = closedToolTurn(input, historyPolicy(replay)) ?? [];
  // Keep the live program and parallel siblings intact. An earlier standalone
  // program has already passed Core's complete, successful step validation.
  return groups.map((group, index) => group.calls.some(call =>
    ["music_skill", "music_batch"].includes(call.name) || hasScoreResult(turn[call.resultIndex]) ||
    (call.name === "music_program" && (group.calls.length !== 1 || index === groups.length - 1)))
    ? [] : group.calls.map(call => turn[call.resultIndex]));
}

export function emergencyToolResults(
  current: HistoryMessage[], replay: Partial<HistoricalReplay> = {}, overflowBudget?: number,
) {
  const groups = emergencyToolGroups(current, replay);
  // At the output floor, try stale groups before the general overflow pass.
  const eligible = overflowBudget === undefined ? groups.slice(0, -2) : groups;
  return eligible.flatMap(group => group.flatMap(entry => {
    const shorter = shortenToolResult(entry, overflowBudget ?? 128);
    return Buffer.byteLength(JSON.stringify(shorter)) < Buffer.byteLength(JSON.stringify(entry)) ? [shorter] : [];
  }));
}

export async function compactHistory(...args: Parameters<typeof compactChatHistory>) {
  const result = await compactChatHistory(...args);
  if (result.compaction === args[1] || !result.compaction) return result;
  const removed = args[0].slice(0, args[0].length - result.messages.length);
  const scores = removed.map(scoreMetadata).filter(Boolean).slice(-8);
  if (scores.length) result.compaction.summary += "\n总谱窗口记录\n" + JSON.stringify(scores);
  const evidence = removed.filter(message => message.toolName === "music_batch").slice(-2)
    .map(message => shortenBatch(message, 256))
    .map(message => historicalReceiptText(typeof message.content === "string" ? message.content : message.content[0]?.text ?? ""));
  if (evidence.length) result.compaction.summary += "\n批次回执（按原步骤索引）\n" + evidence.join("\n");
  return result;
}
