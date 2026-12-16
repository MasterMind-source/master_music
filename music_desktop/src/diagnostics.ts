// Only scalar values in these closed domains can cross the export boundary.
const codes = [
  "write_interrupted", "write_outcome_uncertain", "chat_worker_exited", "history_save_pending",
  "model_ttfb_timeout", "model_idle_timeout", "model_stream_aborted", "model_output_limit",
  "model_empty_response", "model_request_failed", "context_length_exceeded", "skill_digest_mismatch",
  "skill_budget_exhausted", "input_tokens_exceeded", "tool_calls_exceeded", "wall_clock_exceeded",
  "session_generation_mismatch", "stale_expected_revision", "recovery_required", "RECOVERY_REQUIRED",
  "locked_scope_violation", "failure_loop_blocked", "timeout", "tool_request_failed", "write_not_started",
];
const gaps = ["ENOSPC", "io_failure", "queue_full", "corrupt_segment", "partial_tail", "invalid_event", "lease_unavailable"];
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const member = (value: unknown, allowed: string[]) => typeof value === "string" && allowed.includes(value) ? value : undefined;
const version = (value: unknown) => typeof value === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-beta|-preview)?$/.test(value) ? value : undefined;
const code = (value: unknown) => typeof value === "string" && /^http_[45]\d\d$/.test(value) ? value : member(value, codes);

export function buildDiagnosticBundle(input: unknown) {
  const source = record(input);
  const ledger = record(source.ledger);
  const receipts = Array.isArray(source.receipts) ? source.receipts.slice(-128).flatMap(raw => {
    const item = record(raw);
    const status = member(item.status, ["completed", "failed", "aborted", "rejected", "uncertain", "succeeded"]);
    if (!status) return [];
    return [{ status, writeState: member(item.writeState, ["confirmed", "uncertain", "none"]),
      confirmedRevision: count(item.confirmedRevision), durationMs: count(item.durationMs), errorCode: code(item.errorCode) }];
  }) : [];
  return {
    schemaVersion: 1,
    desktopVersion: version(source.desktopVersion), engineVersion: version(source.engineVersion),
    protocol: member(source.protocol, ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "stdio-jsonl"]),
    stage: member(source.stage, ["request_sent", "headers", "first_event", "streaming", "settled", "tool", "integration", "reopen"]),
    durationMs: count(source.durationMs), errorCode: code(source.errorCode),
    project_revision: count(source.project_revision), engine_revision: count(source.engine_revision),
    receipts, ledger: { dropped: count(ledger.dropped), gap: member(ledger.gap, gaps),
      summaryId: typeof ledger.summaryId === "string" && /^[a-f0-9]{64}$/.test(ledger.summaryId) ? ledger.summaryId : undefined },
  };
}
