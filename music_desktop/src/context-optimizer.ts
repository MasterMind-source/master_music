import { scoreMetadata } from "./score-budget.ts";
import { PROGRAM, programSourceBytes } from "./ptc.ts";
import { foldHistoricalToolMessages, isReadOnlyMusicTool, needsRecovery, normalizeBatchSteps, projectMidiEventPage, v2ToolDeclarationForModel } from "../../music_agent_core/index.ts";
import {
  compactHistory as compactChatHistory,
  completedOutcome,
  historicalReceiptText,
  emptyUsage,
  estimateTokens,
  messageText,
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

const historicalBatchBytes = 4096;
const largeArgumentBytes = 1500;

function unsafeReceipt(body: Record<string, any>): boolean {
  return !body || typeof body !== "object" || Array.isArray(body) || needsRecovery(body) || !!body.error || !!body.error_code ||
    !!body.recovery_hint || !!body.recovery_required || !!body.recovery_condition || !!body.rollback_status ||
    !!body.partial_write || !!body.partial_failure || !!body.project_state?.uncertain ||
    !!body.uncertain || !!body.uncertain_write || !!body.uncertainWrite || body.revision_confirmed === false ||
    (body.writeState !== undefined && !["none", "confirmed"].includes(body.writeState)) ||
    (body.status !== undefined && body.status !== "succeeded") ||
    body.failed_step_index != null || !!body.failed_step_indexes?.length || !!body.skipped_step_indexes?.length || !!body.unknown_step_indexes?.length ||
    (Array.isArray(body.steps) && body.steps.some(step => unsafeReceipt(step) ||
      step.response && unsafeReceipt(step.response) || step.batch && unsafeReceipt(step.batch)));
}

function completeBatch(body: Record<string, any>, calls: Record<string, unknown>[]): boolean {
  const count = calls.length;
  if (!count || body.status !== "succeeded" || (body.step_count !== undefined && body.step_count !== count) ||
      (body.steps !== undefined && !Array.isArray(body.steps))) return false;
  // Truncated receipts may omit step details, but never completion indexes.
  const details = Array.isArray(body.steps) ? body.steps.map(step => step.index) : [];
  const completed = body.completed_step_indexes ?? details;
  const valid = (items: unknown[]) => new Set(items).size === items.length &&
    items.every(index => typeof index === "number" && Number.isSafeInteger(index) && index >= 0 && index < count);
  if (!Array.isArray(completed) || completed.length !== count || !valid(completed) || !valid(details)) return false;
  const byIndex = new Map<number, Record<string, any>>((body.steps ?? []).map((step: Record<string, any>) => [step.index, step]));
  return calls.every((call, index) => {
    const step = byIndex.get(index);
    const response = step?.response ?? step;
    return (!response?.op || response.op === call.op) && (call.op !== "music_batch" ||
      !!response && completeBatch(response.batch ?? response, normalizeBatchSteps(call.steps)));
  });
}

function opaqueReplay(entry: HistoryMessage, protocol?: string) {
  if (!Array.isArray(entry.content)) return false;
  const completions = normalizeProtocol(entry.api ?? protocol) === "openai-completions";
  return entry.content.some(part => {
    if (part.redacted || part.type === "redacted_thinking") return true;
    const readable = completions && part.type === "thinking" && typeof part.thinking === "string" &&
      part.thinkingSignature === "reasoning_content";
    return Object.entries(part).some(([key, value]) => /signature/i.test(key) && value != null &&
      value !== "" && !(readable && key === "thinkingSignature"));
  });
}

function largeWriteArguments(name: string, args: Record<string, unknown>) {
  return (name === "music_batch" && !isReadOnlyMusicTool(name, args) ||
    name === "music_arrange" && args.action === "edit_midi") &&
    Buffer.byteLength(JSON.stringify(args)) >= largeArgumentBytes;
}

const midiEventLists = ["notes", "cc", "control_changes", "pitch_bend", "pitch_bend_points"];
function midiInputRange(args: Record<string, any>) {
  let start = Infinity, end = -Infinity;
  for (const key of midiEventLists) {
    if (!Array.isArray(args[key])) continue;
    for (const event of args[key]) {
      if (event?.action === "delete") continue;
      const beat = key === "notes" ? event?.start : event?.beat;
      if (!Number.isFinite(beat)) continue;
      start = Math.min(start, beat);
      end = Math.max(end, beat + (key === "notes" && Number.isFinite(event.length) ? event.length : 0));
    }
  }
  return start === Infinity ? undefined : { start, end };
}

function writeSummary(args: Record<string, unknown>, body: Record<string, any>): Record<string, unknown> {
  const pick = (record: Record<string, unknown>, keys: string[]) =>
    Object.fromEntries(keys.flatMap(key => record[key] === undefined ? [] : [[key, record[key]]]));
  const summary: Record<string, unknown> = {
    ...pick(args, ["op", "action", "edit_action", "mode", "view", "track_id", "track_ids", "track_name", "clip_id",
      "region_id", "expected_revision", "start_bar", "end_bar", "start_beat", "end_beat", "start_seconds", "end_seconds",
      "src_start_bar", "src_end_bar", "dst_start_bar", "dst_end_bar", "bar_range", "beat_range"]),
    ...Object.fromEntries([...midiEventLists, "chords", "edits"].flatMap(key =>
      Array.isArray(args[key]) ? [[key + "_count", args[key].length]] : [])),
    ...pick(body, ["status", "revision", "track_id", "track_ids", "effective_track_ids", "clip_id", "region_id",
      "written_range", "effective_range", "bar_range", "beat_range", "added", "removed", "updated", "notes_added",
      "notes_removed", "notes_written", "notes_changed", "note_count", "cc_count", "cc_written", "pitch_bend_count",
      "generated_notes", "copied_notes", "note_diagnostics", "diagnostic_flags", "no_op_reason", "true_peak_dbtp",
      "true_peak_warning", "suggested_master_trim_db", "render_tail_mode"]),
  };
  if (args.action === "edit_midi" && !summary.written_range && !summary.beat_range) {
    const range = midiInputRange(args);
    if (range) summary.submitted_beat_range = range;
  }
  if (!Array.isArray(args.steps)) return summary;
  const steps = normalizeBatchSteps(args.steps);
  const receipts = new Map<number, Record<string, any>>((Array.isArray(body.steps) ? body.steps : [])
    .map(step => [step.index, step.response ?? step]));
  return { ...summary, step_count: steps.length, steps: steps.map((step, index) => {
    const receipt = receipts.get(index);
    return { index, ...writeSummary(step, { ...receipt, ...receipt?.batch }) };
  }) };
}

// Validate the whole turn before changing either side of any pair. Tool IDs
// are scoped to a turn and may recur in another provider's transcript.
function closedToolTurn(turn: HistoryMessage[]) {
  const last = turn.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop") return;
  const pending = new Map<string, { name: string; args: Record<string, unknown>; readOnly: boolean }>();
  const seen = new Set<string>();
  const summaries = new Map<string, Record<string, unknown>>();
  const batches = new Set<string>();
  for (const entry of turn) {
    if (entry.role === "toolResult") {
      const id = entry.toolCallId;
      const call = id && pending.get(id);
      if (!id || !call || call.name !== entry.toolName || entry.isError) return;
      pending.delete(id);
      const text = typeof entry.content === "string" ? entry.content :
        entry.content.length === 1 && entry.content[0].type === "text" && entry.content[0].text;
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
      if (unsafeReceipt(body) || (!call.readOnly && body.status !== "succeeded")) return;
      if (call.name === PROGRAM) {
        if (!Array.isArray(body.steps) || (body.step_count !== undefined && body.step_count !== body.steps.length) ||
            !body.steps.every((step: Record<string, unknown>, index: number) => step.step === index + 1 &&
              typeof step.tool === "string" && step.tool && step.status === "succeeded")) return;
        const sourceBytes = programSourceBytes(call.name, call.args);
        if (sourceBytes >= largeArgumentBytes) {
          if (!Number.isSafeInteger(body.revision)) return;
          summaries.set(id, { code: `/* omitted succeeded music_program (${sourceBytes} bytes, ${body.steps.length} steps) */` });
        }
      }
      if (call.name === "music_batch") {
        const steps = normalizeBatchSteps(call.args.steps);
        if (!Array.isArray(call.args.steps) || !steps.length || steps.length !== call.args.steps.length ||
            steps.some(step => !step.op) || !completeBatch(body, steps)) return;
        if (!call.readOnly) batches.add(id);
      }
      if (largeWriteArguments(call.name, call.args)) {
        if (!Number.isSafeInteger(body.revision)) return;
        summaries.set(id, { historical_summary: true, ...writeSummary(call.args, body) });
      }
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
      const args = part.arguments ?? {};
      pending.set(part.id, { name: part.name, args, readOnly: isReadOnlyMusicTool(part.name, args) });
    }
  }
  if (!pending.size) return { summaries, batches };
}

type HistoricalReplay = Pick<ChatHistory, "messages" | "lastTurnOutcome" | "turnOutcomes" |
  "lastProtocol" | "ptcRecovery" | "interruptedWrite"> & { protectedTurnIds?: string[] };

function historicalOutcome(history: HistoricalReplay, id: string | undefined, latest: boolean) {
  return id && Object.hasOwn(history.turnOutcomes ?? {}, id) ? history.turnOutcomes![id] :
    latest ? history.lastTurnOutcome : undefined;
}

export function projectOldTurns(history: HistoricalReplay) {
  const turns = splitTurns(history.messages);
  if (history.messages.length && history.messages[0].role !== "user")
    return { messages: history.messages, minKeep: turns.length };
  const protectedIds = new Set(history.protectedTurnIds);
  let minKeep = 0;
  const messages = turns.flatMap((turn, index) => {
    if (!turn.some(entry => entry.toolName === "music_batch" || entry.role === "assistant" &&
      Array.isArray(entry.content) && entry.content.some(part => part.type === "toolCall" && part.name &&
        (part.name === "music_batch" || programSourceBytes(part.name, part.arguments) >= largeArgumentBytes ||
          largeWriteArguments(part.name, part.arguments ?? {}))))) return turn;
    const id = turn[0].turnId;
    const outcome = historicalOutcome(history, id, index === turns.length - 1);
    const protectedTurn = history.ptcRecovery || history.interruptedWrite || (id && protectedIds.has(id)) ||
      (outcome !== undefined && !completedOutcome(outcome)) || turn.some(entry => opaqueReplay(entry, history.lastProtocol ?? undefined));
    const projection = !protectedTurn && closedToolTurn(turn);
    if (!projection) {
      minKeep = Math.max(minKeep, turns.length - index);
      return turn;
    }
    const { summaries, batches } = projection;
    return turn.map(entry => {
      if (entry.role === "toolResult" && entry.toolCallId && batches.has(entry.toolCallId))
        return shortenBatch(entry, historicalBatchBytes);
      if (entry.role !== "assistant" || !Array.isArray(entry.content)) return entry;
      const original = entry.content;
      const content = original.map(part => {
        const args = part.type === "toolCall" && part.id && summaries.get(part.id);
        return args ? { ...part, arguments: args } : part;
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
export function foldOlderTurns(replay: HistoricalReplay, keep: number, target = Infinity) {
  const { messages, ptcRecovery: recovery, interruptedWrite, lastProtocol, protectedTurnIds } = replay;
  if (messages[0]?.role !== "user") return messages;
  const turns = splitTurns(messages);
  let end = turns.length;
  while (end && keep > 0) {
    if (turns[--end].some(entry => entry.role === "assistant")) keep--;
  }
  const replacements = new Map<HistoryMessage, HistoryMessage>();
  const protectedIds = new Set(protectedTurnIds);
  const recoveryRequests = [recovery?.request, recovery?.lastRequest];
  // Recovery can include writes from earlier requests. Only paired reads are eligible while it is pending.
  const recovering = recovery || interruptedWrite;
  for (const [index, turn] of turns.slice(0, end).entries()) {
    if (target <= 0) break;
    const last = turn.at(-1);
    if (last?.role !== "assistant" || last.stopReason && last.stopReason !== "stop") continue;
    const { turnId } = turn[0];
    const latest = index === turns.length - 1;
    const outcome = historicalOutcome(replay, turnId, latest);
    if ((turnId && (protectedIds.has(turnId) || turnId === interruptedWrite?.turnId)) ||
        (outcome !== undefined && !completedOutcome(outcome)) ||
        (recovery && (latest || turn.some(entry => entry.role === "user" &&
          recoveryRequests.some(request => request && messageText(entry).includes(request)))))) continue;
    // A signed or ambiguous call ID must retain its original result.
    const calls = new Map<string, { name: string; args: Record<string, unknown> } | null>();
    for (const entry of turn) {
      if (entry.role !== "assistant" || !Array.isArray(entry.content)) continue;
      const signed = opaqueReplay(entry, lastProtocol ?? undefined);
      for (const part of entry.content) {
        if (part.type !== "toolCall" || !part.id || !part.name) continue;
        calls.set(part.id, signed || calls.has(part.id) ? null : { name: part.name, args: part.arguments ?? {} });
      }
    }
    for (const entry of turn) {
      if (target <= 0) break;
      if (entry.role !== "toolResult" || entry.isError || typeof entry.toolName !== "string" || !entry.toolCallId ||
          opaqueReplay(entry, lastProtocol ?? undefined) ||
          entry.toolName === "music_batch" || entry.toolName === "music_skill") continue;
      const call = calls.get(entry.toolCallId);
      if (call === null) continue;
      let body;
      try { body = JSON.parse(messageText(entry)); }
      catch { continue; }
      if (body?.status !== "succeeded") continue;
      if ((recovering || body.revision_confirmed === false) &&
          (call?.name !== entry.toolName || !isReadOnlyMusicTool(call.name, call.args))) continue;
      let folded;
      if (body.revision_confirmed === false) {
        // MCP can supply a cached revision for a successful read. Keep its
        // unconfirmed flag in JSON instead of summarizing it as a known revision.
        if (recovering || !Number.isSafeInteger(body.revision)) continue;
        const { revision_confirmed, ...receipt } = body;
        if (unsafeReceipt(receipt)) continue;
        folded = shortenChatToolResult(entry, 256);
      } else {
        if (unsafeReceipt(body)) continue;
        folded = foldResults([entry])[0];
      }
      if (entry === folded) continue;
      const saved = estimateTokens(entry) - estimateTokens(folded);
      if (saved > 0) {
        replacements.set(entry, folded);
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
    .map(message => historicalReceiptText(typeof message.content === "string" ? message.content : message.content[0]?.text ?? ""));
  if (evidence.length) result.compaction.summary += "\n批次回执（按原步骤索引）\n" + evidence.join("\n");
  return result;
}
