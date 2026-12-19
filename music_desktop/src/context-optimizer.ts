import { scoreMetadata } from "./score-budget.ts";
import { foldHistoricalToolMessages, needsRecovery } from "../../music_agent_core/index.ts";
import {
  compactHistory as compactChatHistory,
  foldCompletedTurns as foldCompletedChatTurns,
  foldOlderTurns as foldOlderChatTurns,
  shortenToolResult as shortenChatToolResult,
  slimToolResponse,
  TOOL_PAYLOAD_BYTES,
  type HistoryMessage,
} from "./context-manager.ts";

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
    const compact = JSON.stringify({ ...compactBatchReceipt(body, budget), ...scoreMetadata(message) });
    if (compact.length >= text.length) return message;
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

function preserveBatchReceipts(source: HistoryMessage[], folded: HistoryMessage[]) {
  return folded.map((message, index) => {
    const original = source[index];
    if (original === message) return message;
    if (scoreMetadata(original)) return shortenToolResult(original, 256);
    return original.toolName === "music_batch" ? shortenBatch(original, 256) : message;
  });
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
        entry.toolName === "music_skill") continue;
    stale.push(entry);
  }
  const folded = foldHistoricalToolMessages(stale, { keepRecentToolTurns: 0, maxSummaryChars: 128 });
  return preserveBatchReceipts(stale, folded.messages).filter((entry, i) =>
    entry !== stale[i] && JSON.stringify(entry).length < JSON.stringify(stale[i]).length);
}

export function foldOlderTurns(messages: HistoryMessage[], keep: number) {
  return preserveBatchReceipts(messages, foldOlderChatTurns(messages, keep));
}

export function foldCompletedTurns(messages: HistoryMessage[]) {
  return preserveBatchReceipts(messages, foldCompletedChatTurns(messages));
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
