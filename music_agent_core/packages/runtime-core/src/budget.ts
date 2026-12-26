export const DEFAULT_MISS_CAP = 180_000;
export const DEFAULT_RAW_CAP = 2_000_000;

type TokenCap = number | "unlimited";

/** Use cumulative input plus cache reads and writes, and a caller-calibrated next request estimate. */
export function shouldWrapUpBeforeRequest(
  spentInputTokens: number,
  calibratedNextInputTokens: number,
  ceiling: TokenCap = DEFAULT_MISS_CAP,
): boolean {
  if (ceiling === "unlimited") return false;
  if (!Number.isSafeInteger(ceiling) || ceiling < 1 || !Number.isFinite(spentInputTokens) || spentInputTokens < 0 ||
      !Number.isFinite(calibratedNextInputTokens) || calibratedNextInputTokens < 0) return true;
  return spentInputTokens >= ceiling || Math.ceil(calibratedNextInputTokens) > ceiling - spentInputTokens;
}

export const METERING_STATES = ["initial", "measured", "missing_usage", "failed_before_send", "rejected"] as const;
export type MeteringState = typeof METERING_STATES[number];

export interface ProviderInputUsage {
  /** Uncached input. Output and provider totalTokens do not enter either input budget. */
  readonly input: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly cacheBreakdownReliable?: boolean;
}

export type AttemptUsage = { readonly predictedRaw?: number } & (
  | { readonly state: "initial" | "failed_before_send" }
  | { readonly state: "rejected"; readonly usage?: ProviderInputUsage }
  | { readonly state: "measured"; readonly terminal: boolean; readonly usage: ProviderInputUsage }
  | { readonly state: "missing_usage"; readonly terminal: boolean; readonly predictedRaw: number }
);

export interface AttemptUsageSnapshot {
  readonly raw: number;
  readonly miss: number;
  readonly output: number;
  readonly state: MeteringState;
  readonly terminal: boolean;
  readonly estimated: boolean;
  readonly cacheBreakdownReliable: boolean;
  readonly predictedRaw?: number;
}

const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function measureAttemptUsage(sample: AttemptUsage): AttemptUsageSnapshot {
  const { state, predictedRaw } = sample;
  const usage = state === "measured" || state === "rejected" ? sample.usage : undefined;
  const terminal = state === "measured" || state === "missing_usage" ? sample.terminal : state !== "initial";
  const estimated = state === "missing_usage";
  if ((estimated || predictedRaw !== undefined) && !tokenCount(predictedRaw)) throw Error("invalid_budget_estimate");
  if (usage && !tokenCount(usage.input)) throw Error("invalid_budget_usage");
  const cacheRead = tokenCount(usage?.cacheRead) ? usage.cacheRead : 0;
  const cacheWrite = tokenCount(usage?.cacheWrite) ? usage.cacheWrite : 0;
  // Some adapters emit zero placeholders when the provider omitted the cache split.
  const cacheBreakdownReliable = tokenCount(usage?.cacheRead) && tokenCount(usage?.cacheWrite) &&
    (usage.cacheBreakdownReliable ?? cacheRead > 0);
  const input = usage?.input ?? 0;
  const raw = estimated ? sample.predictedRaw : input + cacheRead + cacheWrite;
  const miss = cacheBreakdownReliable ? input + cacheWrite : raw;
  const output = tokenCount(usage?.output) ? usage.output : 0;
  return Object.freeze({ raw, miss, output, state, terminal, estimated, cacheBreakdownReliable, predictedRaw });
}

export interface RequestBudgetDecision {
  readonly raw: number;
  readonly miss: number;
  readonly wrapUp: boolean;
}

export interface ExecutionBudgetLimits {
  readonly maxToolCallsPerRound?: number;
  readonly maxInputTokensPerRound?: TokenCap;
  readonly maxInputTokens?: TokenCap;
  readonly missCap?: TokenCap;
  readonly rawCap?: TokenCap;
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
  readonly rawInputTokens?: number;
  readonly missInputTokens?: number;
  readonly settledMissInputTokens?: number;
  readonly rawCap?: TokenCap;
  readonly missCap?: TokenCap;
  readonly elapsedMs: number;
  readonly withinBudget: boolean;
  readonly warnings: readonly string[];
  readonly remediationHint?: string;
}

export class ExecutionBudgetTracker {
  private readonly maxToolCalls: number;
  private readonly rawCap: TokenCap;
  private readonly missCap: TokenCap;
  private readonly maxWallClockMs: number;
  private startedAt: number;
  private toolCalls = 0;
  private batchCalls = 0;
  private readonlyCacheHits = 0;
  private readbackSkipped = 0;
  private foldedToolResults = 0;
  private savedContextChars = 0;
  private rawInputTokens = 0;
  private missInputTokens = 0;
  private settledMissInputTokens = 0;
  private outputTokens = 0;
  private readonly attempts = new Map<string, AttemptUsageSnapshot>();
  private cachePrediction?: { prevRawEst: number; recentEffectiveMissRatio: number };
  private wrapUpAdvised = false;

  constructor(limits: ExecutionBudgetLimits = {}, now = Date.now()) {
    for (const [key, value] of Object.entries(limits)) {
      if (value === "unlimited" && (key === "maxInputTokensPerRound" || key === "maxInputTokens" ||
          key === "rawCap" || key === "missCap")) continue;
      if (value !== undefined && (!tokenCount(value) || value < 1)) throw Error("invalid_execution_budget");
    }
    this.maxToolCalls = limits.maxToolCallsPerRound ?? 24;
    const legacyCap = limits.missCap === undefined && limits.rawCap === undefined
      ? limits.maxInputTokensPerRound ?? limits.maxInputTokens : undefined;
    this.rawCap = limits.rawCap ?? legacyCap ?? DEFAULT_RAW_CAP;
    this.missCap = limits.missCap ?? legacyCap ?? DEFAULT_MISS_CAP;
    this.maxWallClockMs = Math.max(1, limits.maxWallClockMs ?? 180_000);
    this.startedAt = now;
  }

  get caps() {
    return { input: this.missCap, raw: this.rawCap, miss: this.missCap, tools: this.maxToolCalls, wall: this.maxWallClockMs };
  }

  private inputOverage(miss = this.settledMissInputTokens) {
    if (this.rawCap !== "unlimited" && this.rawInputTokens > this.rawCap) {
      return `${this.rawInputTokens}>${this.rawCap}`;
    }
    if (this.missCap !== "unlimited" && miss > this.missCap) return `${miss}>${this.missCap}`;
    return undefined;
  }

  private stop = new AbortController();
  private timer?: NodeJS.Timeout;
  get signal() { return this.stop.signal; }

  // Arm once per user prompt, never per tool, model follow-up or retry.
  beginTurn() {
    this.stop = new AbortController();
    this.startedAt = Date.now();
    this.toolCalls = this.batchCalls = this.readonlyCacheHits = this.readbackSkipped = 0;
    this.foldedToolResults = this.savedContextChars = this.outputTokens = 0;
    this.rawInputTokens = this.missInputTokens = this.settledMissInputTokens = 0;
    this.attempts.clear();
    this.resetCachePrediction();
    this.wrapUpAdvised = false;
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
    if (this.inputOverage()) this.cancel("input_tokens_exceeded");
    this.signal.throwIfAborted();
  }

  /** Call when rebuilding the prefix, switching models, or after a summary request. */
  resetCachePrediction(): void { this.cachePrediction = undefined; }

  /** Re-run after appending a wrap-up prompt to check the actual outgoing packet. */
  prepareRequest(estimatedTokens: number, rawCalibration = 1): RequestBudgetDecision {
    this.check();
    const raw = Math.ceil(estimatedTokens * rawCalibration);
    if (!Number.isFinite(estimatedTokens) || estimatedTokens < 0 || !Number.isFinite(rawCalibration) ||
        rawCalibration <= 0 || !tokenCount(raw)) throw Error("invalid_budget_estimate");
    const previous = this.cachePrediction;
    const miss = previous
      ? Math.ceil(Math.min(raw, previous.prevRawEst) * previous.recentEffectiveMissRatio) + Math.max(0, raw - previous.prevRawEst)
      : raw;
    if (shouldWrapUpBeforeRequest(this.rawInputTokens, raw, this.rawCap) ||
        shouldWrapUpBeforeRequest(this.settledMissInputTokens, miss, this.missCap)) {
      this.cancel("input_tokens_exceeded");
      this.signal.throwIfAborted();
    }
    const nearingCap = (spent: number, predicted: number, cap: TokenCap) =>
      cap !== "unlimited" && cap - spent - predicted < Math.max(predicted, 0.2 * cap);
    const wrapUp = !this.wrapUpAdvised && (nearingCap(this.rawInputTokens, raw, this.rawCap) ||
      nearingCap(this.settledMissInputTokens, miss, this.missCap));
    this.wrapUpAdvised ||= wrapUp;
    return { raw, miss, wrapUp };
  }

  /** Use at the tool boundary, after applying the latest response usage. */
  checkBeforeTool(now = Date.now()): void {
    if (this.inputOverage(this.missInputTokens)) this.cancel("input_tokens_exceeded");
    this.check(now);
  }

  // Reserve the entire normalized tree before dispatch, including the wrapper.
  // PTC is dynamic, so each callback reserves against this same tracker.
  reserve(name: string, params: Record<string, unknown> = {}, now = Date.now()) {
    this.checkBeforeTool(now);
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
    if (Number.isFinite(inputDelta) && inputDelta > 0) {
      this.rawInputTokens += inputDelta;
      this.missInputTokens += inputDelta;
      this.settledMissInputTokens += inputDelta;
      this.resetCachePrediction();
    }
    if (Number.isFinite(outputDelta)) this.outputTokens += Math.max(0, outputDelta);
    if (this.inputOverage()) this.cancel("input_tokens_exceeded");
  }

  /** Replace a cumulative provider sample. Settle each retry under its own attempt ID. */
  recordAttemptUsage(requestId: string | number, attemptId: string | number, sample: AttemptUsage): AttemptUsageSnapshot {
    const key = JSON.stringify([requestId, attemptId]);
    const previous = this.attempts.get(key);
    // Late stream events and duplicate terminal callbacks cannot reopen a settled attempt.
    if (previous?.terminal) return previous;
    const next = measureAttemptUsage({ predictedRaw: previous?.predictedRaw, ...sample });
    this.attempts.set(key, next);
    this.rawInputTokens += next.raw - (previous?.raw ?? 0);
    this.missInputTokens += next.miss - (previous?.miss ?? 0);
    this.outputTokens += next.output - (previous?.output ?? 0);
    if (next.terminal) {
      this.settledMissInputTokens += next.miss;
      const prevRawEst = next.predictedRaw;
      this.cachePrediction = next.state === "measured" && next.cacheBreakdownReliable && next.raw > 0 && prevRawEst !== undefined
        ? { prevRawEst, recentEffectiveMissRatio: next.miss / next.raw } : undefined;
    }
    if (this.inputOverage()) this.cancel("input_tokens_exceeded");
    return next;
  }

  snapshot(now = Date.now()): ExecutionBudgetSnapshot {
    const elapsedMs = Math.max(0, now - this.startedAt);
    const warnings: string[] = [];
    if (this.toolCalls > this.maxToolCalls) {
      warnings.push(`tool_calls_exceeded:${this.toolCalls}>${this.maxToolCalls}`);
    }
    const inputOverage = this.inputOverage();
    if (inputOverage) warnings.push(`input_tokens_exceeded:${inputOverage}`);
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
      inputTokens: this.rawInputTokens,
      outputTokens: this.outputTokens,
      rawInputTokens: this.rawInputTokens,
      missInputTokens: this.missInputTokens,
      settledMissInputTokens: this.settledMissInputTokens,
      rawCap: this.rawCap,
      missCap: this.missCap,
      elapsedMs,
      withinBudget,
      warnings: Object.freeze(warnings),
      remediationHint,
    });
  }
}
