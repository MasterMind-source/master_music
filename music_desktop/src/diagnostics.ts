import { findUnifiedErrorCode } from "./error-codes.ts";

// Only scalar values in these closed domains can cross the export boundary.
const gaps = ["ENOSPC", "io_failure", "queue_full", "corrupt_segment", "partial_tail", "invalid_event", "lease_unavailable"];
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const member = (value: unknown, allowed: string[]) => typeof value === "string" && allowed.includes(value) ? value : undefined;
const version = (value: unknown) => typeof value === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-beta|-preview)?$/.test(value) ? value : undefined;

function diagnosticError(value: unknown) {
  if (typeof value !== "string") return {};
  const unifiedErrorCode = findUnifiedErrorCode(value);
  return unifiedErrorCode ? { errorCode: value, unifiedErrorCode } : {};
}

export function buildDiagnosticBundle(input: unknown) {
  const source = record(input);
  const ledger = record(source.ledger);
  const receipts = Array.isArray(source.receipts) ? source.receipts.slice(-128).flatMap(raw => {
    const item = record(raw);
    const status = member(item.status, ["completed", "failed", "aborted", "rejected", "uncertain", "succeeded"]);
    if (!status) return [];
    return [{ status, writeState: member(item.writeState, ["confirmed", "uncertain", "none"]),
      confirmedRevision: count(item.confirmedRevision), durationMs: count(item.durationMs), ...diagnosticError(item.errorCode) }];
  }) : [];
  return {
    schemaVersion: 1,
    desktopVersion: version(source.desktopVersion), engineVersion: version(source.engineVersion),
    protocol: member(source.protocol, ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai", "stdio-jsonl"]),
    stage: member(source.stage, ["request_sent", "headers", "first_event", "streaming", "settled", "tool", "integration", "reopen"]),
    durationMs: count(source.durationMs), ...diagnosticError(source.errorCode),
    project_revision: count(source.project_revision), engine_revision: count(source.engine_revision),
    receipts, ledger: { dropped: count(ledger.dropped), gap: member(ledger.gap, gaps),
      summaryId: typeof ledger.summaryId === "string" && /^[a-f0-9]{64}$/.test(ledger.summaryId) ? ledger.summaryId : undefined },
  };
}
