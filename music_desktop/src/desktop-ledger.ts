import { RunLedger, type Correlation, type LedgerEvent, type ExecutionBudgetSnapshot, digest } from "../../music_agent_core/index.ts";
import { randomUUID } from "node:crypto";

const writers = new Map<string, { writer: RunLedger; listeners: Set<() => void> }>();
export type Binding = {
  task_id: string; threadId?: string; session_generation: string; operation_id: string;
  project_revision: number; engine_revision: number;
};
export type AgentCall = { turn: string; call: string; step: string; binding: Binding; signal: AbortSignal; cacheHit(): void };
export type ChatHost = {
  threadId?: string;
  bind(turn: string, call: string, revision: number): Binding;
  event(turn: string, call: string, step: string, fields: Omit<LedgerEvent, keyof Correlation>): void;
  reopened?: boolean;
  freezeWrites?(): Promise<void>;
  beginTurn(): void;
};

export function bindOperation(task_id: string, session_generation: string, project_revision: number, engine_revision: number,
  logicalId: string, threadId?: string): Binding {
  const key = [task_id, session_generation, project_revision, engine_revision, logicalId];
  if (threadId) key.push(threadId);
  const operation_id = digest(JSON.stringify(key));
  return { task_id, ...(threadId && { threadId }), session_generation, project_revision, engine_revision, operation_id };
}

export function ledgerBudgetFields(budget: ExecutionBudgetSnapshot) {
  return {
    raw_input_tokens: budget.rawInputTokens,
    miss_input_tokens: budget.missInputTokens,
    settled_miss_input_tokens: budget.settledMissInputTokens,
    raw_cap: budget.rawCap,
    miss_cap: budget.missCap,
  };
}

// Only session.mjs in Electron Main acquires a writer. All open tasks share
// its ordering and capacity limits. The renderer receives only display fields on demand.
export function desktopLedger(directory: string, task: string, binary: string, changed: () => void,
  currentThread?: () => string) {
  let group = writers.get(directory);
  if (!group) {
    const listeners = new Set<() => void>();
    const writer = new RunLedger(directory, { binary: process.platform === "linux" ? undefined : binary,
      onGap: () => { for (const notify of listeners) notify(); } });
    group = { writer, listeners };
    writers.set(directory, group);
  }
  const { writer, listeners } = group;
  listeners.add(changed);
  const session = randomUUID();
  // Core persists only hashed correlation fields. Namespace the run per
  // thread without changing the task partition or persisting raw IDs.
  const threads = new Map<string, string>();
  function record(turn_id: string, call_id: string, step_id: string, operation_id: string, fields: Omit<LedgerEvent, keyof Correlation>) {
    const threadId = currentThread?.();
    const run_id = threadId ? JSON.stringify([session, threadId]) : session;
    if (threadId) threads.set(digest(run_id), threadId);
    const diagnostic_id = ["failed", "uncertain", "partial_failure"].includes(fields.status)
      ? digest(JSON.stringify([task, run_id, turn_id, step_id, call_id, operation_id, fields.stage])) : undefined;
    writer.record({ ...fields, diagnostic_id, task_id: task, run_id, turn_id, step_id, call_id, operation_id });
  }
  return {
    record,
    snapshot: () => writer.snapshot(task),
    async timeline() {
      const rows = await writer.read(task);
      return rows.slice(-120).reverse().map(({ run_id, sequence, timestamp, stage, status, duration_ms,
        project_revision_before, project_revision_after, engine_revision_before, engine_revision_after }) => ({
        ...(threads.has(run_id) && { threadId: threads.get(run_id) }), sequence, timestamp, stage, status, duration_ms,
        project_revision_before, project_revision_after, engine_revision_before, engine_revision_after,
      }));
    },
    async close() {
      if (!listeners.delete(changed) || listeners.size) return;
      writers.delete(directory);
      await writer.close();
    },
  };
}
