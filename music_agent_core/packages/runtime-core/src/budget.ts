export interface ExecutionBudgetLimits {
  readonly maxToolCallsPerRound?: number;
  readonly maxInputTokensPerRound?: number;
  readonly maxWallClockMs?: number;
}

export interface ExecutionBudgetSnapshot {
  readonly toolCalls: number;
  readonly batchCalls: number;
  readonly batchHitRatio: number;
  readonly readonlyCacheHits: number;
  readonly readbackSkipped: number;
  readonly foldedToolResults: number;
  readonly savedContextChars: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly elapsedMs: number;
  readonly withinBudget: boolean;
  readonly warnings: readonly string[];
  readonly remediationHint?: string;
}

export class ExecutionBudgetTracker {
  private readonly maxToolCalls: number;
  private readonly maxInputTokens: number;
  private readonly maxWallClockMs: number;
  private readonly startedAt: number;
  private toolCalls = 0;
  private batchCalls = 0;
  private readonlyCacheHits = 0;
  private readbackSkipped = 0;
  private foldedToolResults = 0;
  private savedContextChars = 0;
  private inputTokens = 0;
  private outputTokens = 0;

  constructor(limits: ExecutionBudgetLimits = {}, now = Date.now()) {
    this.maxToolCalls = Math.max(1, limits.maxToolCallsPerRound ?? 24);
    this.maxInputTokens = Math.max(1024, limits.maxInputTokensPerRound ?? 180_000);
    this.maxWallClockMs = Math.max(1000, limits.maxWallClockMs ?? 180_000);
    this.startedAt = now;
  }

  recordToolCall(toolName: string, opts: { cacheHit?: boolean; readbackSkipped?: boolean } = {}): void {
    this.toolCalls += 1;
    if (toolName === "music_batch" || toolName === "batch") this.batchCalls += 1;
    if (opts.cacheHit) this.readonlyCacheHits += 1;
    if (opts.readbackSkipped) this.readbackSkipped += 1;
  }

  recordContextFold(foldedCount: number, savedChars: number): void {
    this.foldedToolResults += Math.max(0, foldedCount);
    this.savedContextChars += Math.max(0, savedChars);
  }

  recordUsage(inputDelta: number, outputDelta: number): void {
    this.inputTokens += Math.max(0, inputDelta);
    this.outputTokens += Math.max(0, outputDelta);
  }

  snapshot(now = Date.now()): ExecutionBudgetSnapshot {
    const elapsedMs = Math.max(0, now - this.startedAt);
    const warnings: string[] = [];
    if (this.toolCalls > this.maxToolCalls) {
      warnings.push(`tool_calls_exceeded:${this.toolCalls}>${this.maxToolCalls}`);
    }
    if (this.inputTokens > this.maxInputTokens) {
      warnings.push(`input_tokens_exceeded:${this.inputTokens}>${this.maxInputTokens}`);
    }
    if (elapsedMs > this.maxWallClockMs) {
      warnings.push(`wall_clock_exceeded:${elapsedMs}>${this.maxWallClockMs}`);
    }
    const batchHitRatio = this.toolCalls > 0 ? Number((this.batchCalls / this.toolCalls).toFixed(4)) : 0;
    const withinBudget = warnings.length === 0;
    const remediationHint = withinBudget
      ? undefined
      : "Combine track creation, sound binding, MIDI edits, and mix updates with music_batch and query sliced music_session_summary before retrying.";
    return Object.freeze({
      toolCalls: this.toolCalls,
      batchCalls: this.batchCalls,
      batchHitRatio,
      readonlyCacheHits: this.readonlyCacheHits,
      readbackSkipped: this.readbackSkipped,
      foldedToolResults: this.foldedToolResults,
      savedContextChars: this.savedContextChars,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      elapsedMs,
      withinBudget,
      warnings: Object.freeze(warnings),
      remediationHint,
    });
  }
}
