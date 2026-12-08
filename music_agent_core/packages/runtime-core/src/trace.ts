import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertIsolatedPath, redactSecretsAndHostPaths } from "./security.ts";

export interface ToolTraceSpan {
  readonly index: number;
  readonly timestamp: string;
  readonly tool: string;
  readonly action?: string;
  readonly status: "succeeded" | "failed" | "blocked";
  readonly duration_ms: number;
  readonly batched: boolean;
  readonly retries: number;
}

export interface TurnTokenSample {
  readonly turn: number;
  readonly model_id?: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly duration_ms: number;
}

export interface TraceSummary {
  readonly task_id: string;
  readonly started_at: string;
  readonly total_duration_ms: number;
  readonly tool_calls: number;
  readonly failed_tool_calls: number;
  readonly batch_calls: number;
  readonly batch_hit_ratio: number;
  readonly total_retries: number;
  readonly failovers: number;
  readonly total_input_tokens: number;
  readonly total_output_tokens: number;
  readonly total_cache_read_tokens: number;
  readonly latency_by_tool_ms: Readonly<Record<string, { readonly count: number; readonly total_ms: number; readonly avg_ms: number }>>;
}

/**
 * Lightweight replayable execution tracer for latency, token usage, batch ratio,
 * and retry/failover observability.
 */
export class ExecutionTracer {
  readonly taskId: string;
  readonly startedAt: string;
  private readonly startedMs: number;
  private readonly spans: ToolTraceSpan[] = [];
  private readonly turns: TurnTokenSample[] = [];
  private failovers = 0;

  constructor(taskId: string) {
    this.taskId = taskId;
    this.startedAt = new Date().toISOString();
    this.startedMs = Date.now();
  }

  recordTool(entry: Omit<ToolTraceSpan, "index" | "timestamp">): ToolTraceSpan {
    const span: ToolTraceSpan = Object.freeze({
      index: this.spans.length,
      timestamp: new Date().toISOString(),
      ...entry,
      duration_ms: Math.max(0, Math.round(entry.duration_ms)),
      retries: Math.max(0, Math.round(entry.retries)),
    });
    this.spans.push(span);
    return span;
  }

  recordTurn(sample: Omit<TurnTokenSample, "turn">): TurnTokenSample {
    const record: TurnTokenSample = Object.freeze({
      turn: this.turns.length + 1,
      ...sample,
      input_tokens: Math.max(0, Math.round(sample.input_tokens)),
      output_tokens: Math.max(0, Math.round(sample.output_tokens)),
      cache_read_tokens: Math.max(0, Math.round(sample.cache_read_tokens)),
      duration_ms: Math.max(0, Math.round(sample.duration_ms)),
    });
    this.turns.push(record);
    return record;
  }

  recordFailover(): void {
    this.failovers += 1;
  }

  summarize(): TraceSummary {
    const byTool: Record<string, { count: number; total_ms: number; avg_ms: number }> = {};
    let failed = 0;
    let batched = 0;
    let retries = 0;
    for (const s of this.spans) {
      if (s.status !== "succeeded") failed += 1;
      if (s.batched) batched += 1;
      retries += s.retries;
      const cur = byTool[s.tool] ?? { count: 0, total_ms: 0, avg_ms: 0 };
      cur.count += 1;
      cur.total_ms += s.duration_ms;
      cur.avg_ms = Math.round(cur.total_ms / cur.count);
      byTool[s.tool] = cur;
    }

    const totalInput = this.turns.reduce((a, t) => a + t.input_tokens, 0);
    const totalOutput = this.turns.reduce((a, t) => a + t.output_tokens, 0);
    const totalCache = this.turns.reduce((a, t) => a + t.cache_read_tokens, 0);

    return Object.freeze({
      task_id: this.taskId,
      started_at: this.startedAt,
      total_duration_ms: Math.max(0, Date.now() - this.startedMs),
      tool_calls: this.spans.length,
      failed_tool_calls: failed,
      batch_calls: batched,
      batch_hit_ratio: this.spans.length > 0 ? Math.round((batched / this.spans.length) * 1000) / 1000 : 0,
      total_retries: retries,
      failovers: this.failovers,
      total_input_tokens: totalInput,
      total_output_tokens: totalOutput,
      total_cache_read_tokens: totalCache,
      latency_by_tool_ms: Object.freeze(byTool),
    });
  }

  async save(isolationRoot: string): Promise<string> {
    const root = resolve(isolationRoot);
    const safeTask = this.taskId.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 64) || "task";
    const tracesDir = join(root, "traces");
    const target = join(tracesDir, `${safeTask}.json`);
    assertIsolatedPath(root, target, "trace output");
    await mkdir(tracesDir, { recursive: true });
    const payload = redactSecretsAndHostPaths({
      summary: this.summarize(),
      spans: this.spans,
      turns: this.turns,
    });
    const tmp = `${target}.tmp.${randomUUID()}`;
    assertIsolatedPath(root, tmp, "trace temporary output");
    try {
      await writeFile(tmp, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(tmp, target);
    } finally {
      await rm(tmp, { force: true });
    }
    return target;
  }
}
