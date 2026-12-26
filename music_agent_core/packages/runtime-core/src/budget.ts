const DEFAULT_INPUT_TOKEN_LIMIT = 180_000;

/** Use cumulative input plus cache reads and writes, and a caller-calibrated next request estimate. */
export function shouldWrapUpBeforeRequest(
  spentInputTokens: number,
  calibratedNextInputTokens: number,
  ceiling: number | "unlimited" = DEFAULT_INPUT_TOKEN_LIMIT,
): boolean {
  if (ceiling === "unlimited") return false;
  if (!Number.isSafeInteger(ceiling) || ceiling < 1 || !Number.isFinite(spentInputTokens) || spentInputTokens < 0 ||
      !Number.isFinite(calibratedNextInputTokens) || calibratedNextInputTokens < 0) return true;
  return spentInputTokens >= ceiling || Math.ceil(calibratedNextInputTokens) > ceiling - spentInputTokens;
}

export interface ExecutionBudgetLimits {
  readonly maxToolCallsPerRound?: number;
  readonly maxInputTokensPerRound?: number | "unlimited";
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
  private readonly maxInputTokens: number | "unlimited";
  private readonly maxWallClockMs: number;
  private startedAt: number;
  private toolCalls = 0;
  private batchCalls = 0;
  private readonlyCacheHits = 0;
  private readbackSkipped = 0;
  private foldedToolResults = 0;
  private savedContextChars = 0;
  private inputTokens = 0;
  private outputTokens = 0;

  constructor(limits: ExecutionBudgetLimits = {}, now = Date.now()) {
    for (const [key, value] of Object.entries(limits)) {
      if (key === "maxInputTokensPerRound" && value === "unlimited") continue;
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw Error("invalid_execution_budget");
    }
    this.maxToolCalls = limits.maxToolCallsPerRound ?? 24;
    this.maxInputTokens = limits.maxInputTokensPerRound ?? DEFAULT_INPUT_TOKEN_LIMIT;
    this.maxWallClockMs = Math.max(1, limits.maxWallClockMs ?? 180_000);
    this.startedAt = now;
  }

  get caps() {
    return { input: this.maxInputTokens, tools: this.maxToolCalls, wall: this.maxWallClockMs };
  }

  private get inputExceeded() {
    return this.maxInputTokens !== "unlimited" && this.inputTokens > this.maxInputTokens;
  }

  private stop = new AbortController();
  private timer?: NodeJS.Timeout;
  get signal() { return this.stop.signal; }

  // Arm once per user prompt, never per tool, model follow-up or retry.
  beginTurn() {
    this.stop = new AbortController();
    this.startedAt = Date.now();
    this.toolCalls = this.batchCalls = this.readonlyCacheHits = this.readbackSkipped = 0;
    this.foldedToolResults = this.savedContextChars = this.inputTokens = this.outputTokens = 0;
    return this.start();
  }
  start() {
    this.dispose();
    this.timer = setTimeout(() => this.cancel("wall_clock_exceeded"), Math.max(0, this.startedAt + this.maxWallClockMs - Date.now()));
    this.timer.unref();
    return this;
  }
  dispose() { clearTimeout(this.timer); }
  cancel(code = "turn_cancelled") {
    this.dispose();
    if (!this.signal.aborted) this.stop.abort(Error(code));
  }
  check(now = Date.now()) {
    if (now - this.startedAt >= this.maxWallClockMs) this.cancel("wall_clock_exceeded");
    if (this.inputExceeded) this.cancel("input_tokens_exceeded");
    this.signal.throwIfAborted();
  }

  // Reserve the entire normalized tree before dispatch, including the wrapper.
  // PTC is dynamic, so each callback reserves against this same tracker.
  reserve(name: string, params: Record<string, unknown> = {}, now = Date.now()) {
    this.check(now);
    const pending = [{ name, params }];
    while (pending.length) {
      const call = pending.pop()!;
      if (this.toolCalls >= this.maxToolCalls) {
        this.cancel("tool_calls_exceeded");
        this.signal.throwIfAborted();
      }
      this.recordToolCall(call.name);
      if ((call.name === "music_batch" || call.name === "batch") && Array.isArray(call.params.steps)) {
        for (const step of call.params.steps) {
          if (pending.length + this.toolCalls >= this.maxToolCalls) {
            this.cancel("tool_calls_exceeded");
            this.signal.throwIfAborted();
          }
          const nested = step?.arguments ?? step?.args ?? step?.params ?? step?.input;
          pending.push({ name: String(step?.op ?? step?.tool ?? step?.tool_name ?? step?.name),
            params: nested ? { ...nested, ...step } : step ?? {} });
        }
      }
    }
  }

  recordHit() { this.readonlyCacheHits++; }
  skipReadback() { this.readbackSkipped++; }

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
    if (Number.isFinite(inputDelta)) this.inputTokens += Math.max(0, inputDelta);
    if (Number.isFinite(outputDelta)) this.outputTokens += Math.max(0, outputDelta);
    if (this.inputExceeded) this.cancel("input_tokens_exceeded");
  }

  snapshot(now = Date.now()): ExecutionBudgetSnapshot {
    const elapsedMs = Math.max(0, now - this.startedAt);
    const warnings: string[] = [];
    if (this.toolCalls > this.maxToolCalls) {
      warnings.push(`tool_calls_exceeded:${this.toolCalls}>${this.maxToolCalls}`);
    }
    if (this.inputExceeded) {
      warnings.push(`input_tokens_exceeded:${this.inputTokens}>${this.maxInputTokens}`);
    }
    if (elapsedMs > this.maxWallClockMs) {
      warnings.push(`wall_clock_exceeded:${elapsedMs}>${this.maxWallClockMs}`);
    }
    if (this.signal.aborted && !warnings.some(w => w.startsWith(this.signal.reason.message)))
      warnings.push(this.signal.reason.message);
    const batchHitRatio = this.toolCalls > 0 ? Number((this.batchCalls / this.toolCalls).toFixed(4)) : 0;
    const withinBudget = warnings.length === 0;
    const remediationHint = withinBudget
      ? undefined
      : "Combine track creation, sound binding, MIDI edits, and mix updates with music_batch and query music_inspect(view=summary) before retrying.";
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
