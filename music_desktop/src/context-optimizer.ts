import { scoreMetadata } from "./score-budget.ts";
import { foldHistoricalToolMessages, historicalBatchArguments, isReadOnlyMusicTool, needsRecovery, normalizeBatchSteps } from "../../music_agent_core/index.ts";
import {
  compactHistory as compactChatHistory,
  emptyUsage,
  estimateTokens,
  splitTurns,
  shortenToolResult as shortenChatToolResult,
  slimToolResponse,
  TOOL_PAYLOAD_BYTES,
  type ChatHistory,
  type HistoryMessage,
} from "./context-manager.ts";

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
  const protectedTurnIds = Object.entries(turnOutcomes ?? {}).flatMap(([id, outcome]) =>
    outcome?.status === "completed" && outcome.writeState !== "uncertain" && !outcome.failure ? [] : [id]);
  return { ...active, protectedTurnIds, lastTurnOutcome: lastTurnOutcome && { ...lastTurnOutcome, activity: undefined } };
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
  const stepDetails = steps.map(step => {
    const response = step.response ?? step;
    const { index } = step;
    const ids = Object.fromEntries(["track_id", "clip_id", "region_id", "fragment_id", "checkpoint_id"].flatMap(key =>
      typeof response[key] === "string" ? [[key, response[key].slice(0, 256)]] : []));
    return { ...compactSteps.get(index), ...ids, index, note_diagnostics: response.note_diagnostics, score_ref: response.score_ref, error_code: response.error_code, status: response.status ?? (response.error_code ? "failed" : "succeeded"),
      ...(Array.isArray(response.steps) ? { batch: compactBatchReceipt(response, budget) } : response.batch ? { batch: response.batch } : {}) };
  });
  const essential = { true_peak_dbtp: body.true_peak_dbtp, true_peak_warning: body.true_peak_warning,
    suggested_master_trim_db: body.suggested_master_trim_db, render_tail_mode: body.render_tail_mode, status: body.status, note_diagnostics: body.note_diagnostics, revision: body.revision, step_count: steps.length, ...evidence };
  const full = { ...details, ...essential, steps: stepDetails };
  if (Buffer.byteLength(JSON.stringify(full)) <= budget) return full;
  // IDs and state indexes stay together even when they alone exceed a soft context target.
  return { ...essential, error_code: details.error_code, recovery_hint: details.recovery_hint, payload_truncated: true,
    steps: stepDetails.flatMap(({ index, status, track_id, clip_id, region_id, fragment_id, checkpoint_id, batch, score_ref, error_code, note_diagnostics }) =>
      note_diagnostics || score_ref || error_code || track_id || clip_id || region_id || fragment_id || checkpoint_id || batch
        ? [{ index, status, score_ref, error_code, note_diagnostics, track_id, clip_id, region_id, fragment_id, checkpoint_id, batch }] : []) };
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

const historicalBatchBytes = 4096;

function unsafeReceipt(body: Record<string, any>): boolean {
  return !body || typeof body !== "object" || Array.isArray(body) || needsRecovery(body) || !!body.error || !!body.error_code ||
    !!body.recovery_hint || !!body.recovery_required || !!body.partial_write || !!body.project_state?.uncertain ||
    !!body.uncertain || !!body.uncertain_write || body.writeState === "uncertain" || body.revision_confirmed === false ||
    (body.status !== undefined && body.status !== "succeeded") ||
    body.failed_step_index != null || !!body.failed_step_indexes?.length || !!body.skipped_step_indexes?.length || !!body.unknown_step_indexes?.length ||
    (Array.isArray(body.steps) && body.steps.some(step => unsafeReceipt(step) ||
      step.response && unsafeReceipt(step.response) || step.batch && unsafeReceipt(step.batch)));
}

function completeBatch(body: Record<string, unknown>, count: number) {
  if (body.status !== "succeeded" || (body.step_count !== undefined && body.step_count !== count)) return false;
  // Truncated receipts may omit step details, but never completion indexes.
  const indexes = body.completed_step_indexes ?? (Array.isArray(body.steps) ? body.steps.map(step => step.index) : undefined);
  return Array.isArray(indexes) && indexes.length === count && new Set(indexes).size === count &&
    indexes.every(index => Number.isSafeInteger(index) && index >= 0 && index < count);
}

// Validate the whole turn before changing either side of any pair. Tool IDs
// are scoped to a turn and may recur in another provider's transcript.
function closedBatchTurn(turn: HistoryMessage[]) {
  const last = turn.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop") return;
  const pending = new Map<string, { name: string; readOnly: boolean }>();
  const seen = new Set<string>();
  const stepCounts = new Map<string, number>();
  const writes = new Set<string>();
  for (const entry of turn) {
    if (entry.role === "toolResult") {
      const id = entry.toolCallId;
      const call = id && pending.get(id);
      if (!id || !call || call.name !== entry.toolName || entry.isError) return;
      pending.delete(id);
      const text = typeof entry.content === "string" ? entry.content :
        entry.content.length === 1 && entry.content[0].text;
      if (!text) return;
      // Local skill bodies and older read results can be plain text. Only a
      // paired, non-error read can lack a structured execution receipt.
      if (call.name === "music_skill") continue;
      let body;
      try { body = JSON.parse(text); }
      catch {
        if (call.readOnly) continue;
        return;
      }
      if (unsafeReceipt(body) || (call.name === "music_batch" && !completeBatch(body, stepCounts.get(id)!))) return;
      continue;
    }
    if (pending.size) return;
    if (entry.role !== "assistant") continue;
    if (entry.errorMessage || (entry.stopReason && !["stop", "toolUse"].includes(String(entry.stopReason)))) return;
    if (!Array.isArray(entry.content)) continue;
    for (const part of entry.content) {
      if (part.type !== "toolCall") continue;
      if (!part.id || !part.name || seen.has(part.id)) return;
      seen.add(part.id);
      const readOnly = isReadOnlyMusicTool(part.name, part.arguments ?? {});
      pending.set(part.id, { name: part.name, readOnly });
      if (part.name !== "music_batch") continue;
      const args = part.arguments;
      if (!Array.isArray(args?.steps) || !args.steps.length) return;
      const steps = normalizeBatchSteps(args.steps);
      if (steps.length !== args.steps.length || steps.some(step => !step.op)) return;
      stepCounts.set(part.id, steps.length);
      if (!readOnly) writes.add(part.id);
    }
  }
  if (!pending.size) return writes;
}

export function projectOldTurns(history: ChatHistory & { protectedTurnIds?: string[] }) {
  const turns = splitTurns(history.messages);
  if (history.messages.length && history.messages[0].role !== "user")
    return { messages: history.messages, minKeep: turns.length };
  const protectedIds = new Set(history.protectedTurnIds);
  let minKeep = 0;
  const messages = turns.flatMap((turn, index) => {
    if (!turn.some(entry => entry.toolName === "music_batch" || entry.role === "assistant" &&
      Array.isArray(entry.content) && entry.content.some(part => part.type === "toolCall" && part.name === "music_batch"))) return turn;
    const id = turn[0].turnId;
    const outcome = (id && history.turnOutcomes?.[id]) || (index === turns.length - 1 && history.lastTurnOutcome);
    const protectedTurn = history.ptcRecovery || history.interruptedWrite || (id && protectedIds.has(id)) ||
      (outcome && (outcome.status !== "completed" || outcome.failure || outcome.writeState === "uncertain"));
    const writes = !protectedTurn && closedBatchTurn(turn);
    if (!writes) {
      minKeep = Math.max(minKeep, turns.length - index);
      return turn;
    }
    if (!writes.size) return turn;
    return turn.map(entry => {
      if (entry.role === "toolResult" && entry.toolCallId && writes.has(entry.toolCallId))
        return shortenBatch(entry, historicalBatchBytes);
      if (entry.role !== "assistant" || !Array.isArray(entry.content) ||
          entry.content.some(part => Object.keys(part).some(key => /signature/i.test(key)))) return entry;
      const original = entry.content;
      const content = original.map(part => {
        if (part.type !== "toolCall" || !part.id || !writes.has(part.id) || !part.arguments) return part;
        const args = historicalBatchArguments(part.arguments, historicalBatchBytes);
        return args !== part.arguments && estimateTokens(args) < estimateTokens(part.arguments) ? { ...part, arguments: args } : part;
      });
      return content.some((part, i) => part !== original[i]) ? { ...entry, content, usage: emptyUsage() } : entry;
    });
  });
  return { messages, minKeep };
}

function foldResults(results: HistoryMessage[], maxSummaryChars?: number) {
  const folded = foldHistoricalToolMessages(results, { keepRecentToolTurns: 0, maxSummaryChars });
  return folded.messages.map((message, i) => message !== results[i] && scoreMetadata(results[i])
    ? shortenToolResult(results[i], 256) : message);
}

// Only pass results to the historical folder: live assistant arguments and
// reasoning signatures must still match the calls. Keep two whole steps,
// including every parallel result, even when the latest step is small.
export function emergencyToolResults(current: HistoryMessage[]) {
  let steps = 0;
  const stale: HistoryMessage[] = [];
  for (let i = current.length - 1; i >= 0; i--) {
    const entry = current[i];
    if (entry.role === "user") break;
    if (entry.role === "assistant") steps++;
    if (steps < 2 || entry.role !== "toolResult" || !entry.toolCallId || entry.isError ||
        entry.toolName === "music_skill" || entry.toolName === "music_batch") continue;
    stale.push(entry);
  }
  return foldResults(stale, 128).filter((entry, i) =>
    entry !== stale[i] && JSON.stringify(entry).length < JSON.stringify(stale[i]).length);
}

// Spend the savings target oldest-first, once per boundary. Batch pairs are
// handled exclusively by projectOldTurns, never by the generic text folder.
export function foldOlderTurns(messages: HistoryMessage[], keep: number, target = Infinity) {
  const turns = splitTurns(messages);
  let end = turns.length;
  while (end && keep > 0) {
    if (turns[--end].some(entry => entry.role === "assistant")) keep--;
  }
  const replacements = new Map<HistoryMessage, HistoryMessage>();
  for (const turn of turns.slice(0, end)) {
    if (target <= 0) break;
    const last = turn.at(-1);
    if (last?.role !== "assistant" || last.stopReason && last.stopReason !== "stop") continue;
    const results = turn.filter(entry => entry.role === "toolResult" && !entry.isError &&
      entry.toolName !== "music_batch" && entry.toolName !== "music_skill");
    const folded = foldResults(results);
    for (const [i, entry] of results.entries()) {
      if (entry === folded[i]) continue;
      const saved = estimateTokens(entry) - estimateTokens(folded[i]);
      if (saved > 0) {
        replacements.set(entry, folded[i]);
        target -= saved;
      }
    }
  }
  return replacements.size ? messages.map(entry => replacements.get(entry) ?? entry) : messages;
}

export async function compactHistory(...args: Parameters<typeof compactChatHistory>) {
  const result = await compactChatHistory(...args);
  if (result.compaction === args[1] || !result.compaction) return result;
  const removed = args[0].slice(0, args[0].length - result.messages.length);
  const scores = removed.map(scoreMetadata).filter(Boolean).slice(-8);
  if (scores.length) result.compaction.summary += "\n总谱窗口记录\n" + JSON.stringify(scores);
  const evidence = removed.filter(message => message.toolName === "music_batch").slice(-2)
    .map(message => shortenBatch(message, 256))
    .map(message => typeof message.content === "string" ? message.content : message.content[0]?.text);
  if (evidence.length) result.compaction.summary += "\n批次回执（按原步骤索引）\n" + evidence.join("\n");
  return result;
}
