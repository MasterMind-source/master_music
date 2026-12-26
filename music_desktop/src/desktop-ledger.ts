import { RunLedger, type Correlation, type LedgerEvent, type ExecutionBudgetSnapshot, digest } from "../../music_agent_core/index.ts";
import { randomUUID } from "node:crypto";

const writers = new Map<string, { writer: RunLedger; listeners: Set<() => void> }>();
export type Binding = {
  task_id: string; session_generation: string; operation_id: string;
  project_revision: number; engine_revision: number;
};
export type AgentCall = { turn: string; call: string; step: string; binding: Binding; signal: AbortSignal; cacheHit(): void };
export type ChatHost = {
  bind(turn: string, call: string, revision: number): Binding;
  event(turn: string, call: string, step: string, fields: Omit<LedgerEvent, keyof Correlation>): void;
  reopened?: boolean;
  freezeWrites?(): Promise<void>;
  beginTurn(): void;
};

export function bindOperation(task_id: string, session_generation: string, project_revision: number, engine_revision: number,
  logicalId: string): Binding {
  const operation_id = digest(JSON.stringify([task_id, session_generation, project_revision, engine_revision, logicalId]));
  return { task_id, session_generation, project_revision, engine_revision, operation_id };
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
export function desktopLedger(directory: string, task: string, binary: string, changed: () => void) {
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
  const run_id = randomUUID();
  function record(turn_id: string, call_id: string, step_id: string, operation_id: string, fields: Omit<LedgerEvent, keyof Correlation>) {
    const diagnostic_id = ["failed", "uncertain", "partial_failure"].includes(fields.status)
      ? digest(JSON.stringify([task, run_id, turn_id, step_id, call_id, operation_id, fields.stage])) : undefined;
    writer.record({ ...fields, diagnostic_id, task_id: task, run_id, turn_id, step_id, call_id, operation_id });
  }
  return {
    record,
    snapshot: () => writer.snapshot(task),
    async timeline() {
      const rows = await writer.read(task);
      return rows.slice(-120).reverse().map(({ sequence, timestamp, stage, status, duration_ms,
        project_revision_before, project_revision_after, engine_revision_before, engine_revision_after }) => ({
        sequence, timestamp, stage, status, duration_ms,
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
