import type { HistoryMessage } from "./context-manager.ts";

type Body = Record<string, unknown>;
type Score = Body & { revision: number };
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const limit = 6144;
const activeLimit = 24 * 1024;

export function newerScore(a?: Score, b?: Score) {
  return !b || a && a.revision > b.revision ? a : b;
}

function reference(score: Score) {
  const { revision, window, offset, next_page, carry_unknown, omitted_count, error_code, status } = score;
  return { revision, window, offset, next_page, carry_unknown, omitted_count, error_code, status };
}

// Detach before generic receipt compression and before crossing into the program sandbox.
export function detachScores(body: Body) {
  let latest: Score | undefined;
  function visit(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    const record = value as Body;
    const clean: Body = Object.create(null);
    for (const [key, item] of Object.entries(record)) {
      if (key === "score_summary" && item && typeof item === "object") {
        const score = item as Score;
        clean.score_ref = reference(score);
        if (Number.isSafeInteger(score.revision) && bytes(score) <= limit) latest = newerScore(latest, score);
        else clean.score_truncated = true;
      } else clean[key] = visit(item);
    }
    return clean;
  }
  const receipt = visit(body) as Body;
  return { receipt, latest };
}

function toolBody(message: HistoryMessage, includeDiagnostics = false): Body | undefined {
  if (message.role !== "toolResult") return;
  const text = typeof message.content === "string" ? message.content : message.content[0]?.text;
  if (!text?.includes('"score_summary"') && !text?.includes('"score_ref"') &&
      !(includeDiagnostics && text?.includes('"note_diagnostics"'))) return;
  try { return JSON.parse(text); } catch { return; }
}

export function hasScoreResult(message: HistoryMessage) {
  return !!toolBody(message);
}

// Traverse in arrival order so appending a page cannot change earlier decisions.
export function budgetActiveScoreMessages(messages: HistoryMessage[]): HistoryMessage[] {
  let remaining = activeLimit;
  return messages.map(message => {
    const body = toolBody(message);
    if (!body || typeof body !== "object") return message;
    let changed = false;
    function visit(value: unknown) {
      if (!value || typeof value !== "object") return;
      const record = value as Body;
      const candidate = record.score_summary;
      if (candidate && typeof candidate === "object") {
        const score = candidate as Score;
        const size = bytes(score);
        if (Number.isSafeInteger(score.revision) && size <= remaining) remaining -= size;
        else {
          const { error, error_category, retryable, recovery_hint, recovery_condition, note_diagnostics } = score;
          record.score_ref = { ...reference(score), error, error_category, retryable, recovery_hint, recovery_condition, note_diagnostics };
          record.score_truncated = true;
          delete record.score_summary;
          changed = true;
        }
      }
      for (const [key, child] of Object.entries(record)) if (key !== "score_summary") visit(child);
    }
    visit(body);
    return changed ? { ...message, content: [{ type: "text", text: JSON.stringify(body) }] } : message;
  });
}

export function scoreMetadata(message: HistoryMessage) {
  const body = toolBody(message, true);
  if (!body) return;
  const { receipt } = detachScores(body);
  const { status, revision, error_code, current_revision, session_id, score_ref, note_diagnostics, recovery_hint, recovery_condition, retryable } = receipt;
  const steps = Array.isArray(receipt.steps) ? receipt.steps.flatMap(step =>
    step.score_ref || step.error_code || step.note_diagnostics ? [{ step: step.step ?? step.index, status: step.status,
      score_ref: step.score_ref, error_code: step.error_code, note_diagnostics: step.note_diagnostics }] : []) : [];
  return { status, revision, error_code, current_revision, session_id, score_ref, note_diagnostics, recovery_hint, recovery_condition, retryable,
    ...(steps.length && message.toolName === "music_program" ? { steps } : {}) };
}

// Saved history and the historical request prefix retain only the latest full score.
export function budgetScoreMessages(messages: HistoryMessage[]): HistoryMessage[] {
  let latest: Score | undefined, owner = -1;
  const result = messages.map((message, index) => {
    const body = toolBody(message);
    if (!body) return message;
    const detached = detachScores(body);
    if (detached.latest && newerScore(latest, detached.latest) === detached.latest) {
      latest = detached.latest;
      owner = index;
    }
    const { details: _details, ...rest } = message;
    return { ...rest, content: [{ type: "text", text: JSON.stringify(detached.receipt) }] };
  });
  if (latest) {
    const original = result[owner];
    const body = toolBody(original)!;
    delete body.score_ref;
    result[owner] = { ...original, content: [{ type: "text", text: JSON.stringify({ ...body, score_summary: latest }) }] };
  }
  let total = 0, count = 0;
  function check(value: unknown) {
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "score_summary") { total += bytes(child); count++; }
      else check(child);
    }
  }
  for (const message of result) check(toolBody(message));
  if (count > 1 || total > limit) throw Error("score_summary_budget_exceeded");
  return result;
}
