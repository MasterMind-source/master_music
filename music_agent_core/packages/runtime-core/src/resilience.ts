import { redactSecretsAndHostPaths } from "./security.ts";

export type ModelRole = "planner" | "reviser" | "fallback";

export interface RoutedModelConfig {
  readonly role: ModelRole;
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl?: string;
  readonly api?: "openai-responses" | "openai-completions" | "offline-deterministic";
  readonly reasoning?: boolean;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

export interface ModelSwitchEvent {
  readonly timestamp: string;
  readonly role: ModelRole;
  readonly fromModelId?: string;
  readonly toModelId: string;
  readonly providerId: string;
  readonly reason: string;
}

/**
 * Multi-model router allowing role-based model selection (e.g. strong planner, fast reviser,
 * backup fallback) and hot-switching without restarting the Agent session.
 */
export class ModelRouter {
  private readonly routes = new Map<ModelRole, RoutedModelConfig>();
  private readonly history: ModelSwitchEvent[] = [];
  private activeRole: ModelRole = "planner";

  constructor(initial: readonly RoutedModelConfig[] = []) {
    for (const cfg of initial) this.register(cfg);
  }

  register(config: RoutedModelConfig, reason = "registered"): RoutedModelConfig {
    if (!config.providerId?.trim() || !config.modelId?.trim()) {
      throw new Error("ModelRouter: providerId and modelId are required");
    }
    const prev = this.routes.get(config.role);
    const frozen = Object.freeze({ ...config });
    this.routes.set(config.role, frozen);
    this.history.push(
      Object.freeze({
        timestamp: new Date().toISOString(),
        role: config.role,
        ...(prev ? { fromModelId: prev.modelId } : {}),
        toModelId: frozen.modelId,
        providerId: frozen.providerId,
        reason,
      }),
    );
    return frozen;
  }

  select(role: ModelRole): RoutedModelConfig {
    const exact = this.routes.get(role);
    if (exact) {
      this.activeRole = role;
      return exact;
    }
    const planner = this.routes.get("planner");
    if (planner) {
      this.activeRole = "planner";
      return planner;
    }
    const first = this.routes.values().next().value;
    if (!first) throw new Error(`ModelRouter: no model registered for role ${role}`);
    this.activeRole = first.role;
    return first;
  }

  hotSwitch(role: ModelRole, next: Omit<RoutedModelConfig, "role">, reason = "manual_switch"): RoutedModelConfig {
    return this.register({ ...next, role }, reason);
  }

  getActive(): RoutedModelConfig {
    return this.select(this.activeRole);
  }

  getFallback(): RoutedModelConfig | undefined {
    return this.routes.get("fallback");
  }

  list(): readonly RoutedModelConfig[] {
    return Object.freeze([...this.routes.values()]);
  }

  get switchHistory(): readonly ModelSwitchEvent[] {
    return Object.freeze([...this.history]);
  }
}

export interface RetryOptions<T> {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly jitter?: boolean;
  readonly signal?: AbortSignal;
  readonly isRetryable?: (error: unknown) => boolean;
  readonly onRetry?: (info: { attempt: number; delayMs: number; error: string }) => void;
  readonly fallbackFn?: (lastError: unknown) => Promise<T>;
}

export interface RetryResult<T> {
  readonly value: T;
  readonly attempts: number;
  readonly retries: number;
  readonly usedFallback: boolean;
  readonly errors: readonly string[];
}

export function isDefaultRetryableError(error: unknown): boolean {
  const msg = String(error ?? "").toLowerCase();
  const status = (error as any)?.status ?? (error as any)?.statusCode;
  if (typeof status === "number" && (status === 429 || (status >= 500 && status <= 599))) return true;
  return /\b(429|500|502|503|504)\b|rate.?limit|too many requests|timeout|timed out|econnreset|etimedout|epipe|overloaded|temporarily unavailable/u.test(msg);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason instanceof Error ? signal.reason : new Error("retry aborted"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("retry aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Exponential backoff retry wrapper with AbortSignal support and optional backup failover.
 */
export async function withExponentialBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions<T> = {},
): Promise<RetryResult<T>> {
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 150);
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 5_000);
  const jitter = options.jitter ?? true;
  const checkRetryable = options.isRetryable ?? isDefaultRetryableError;

  const errors: string[] = [];
  let attempt = 0;
  let lastError: unknown;

  while (attempt <= maxRetries) {
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error("operation aborted");
    }
    try {
      const value = await fn(attempt);
      return {
        value,
        attempts: attempt + 1,
        retries: attempt,
        usedFallback: false,
        errors: Object.freeze([...errors]),
      };
    } catch (error) {
      lastError = error;
      const safeErr = String(redactSecretsAndHostPaths(String(error)));
      errors.push(safeErr);
      if (attempt >= maxRetries || !checkRetryable(error)) break;
      const rawDelay = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const delayMs = jitter ? Math.round(rawDelay * (0.75 + Math.random() * 0.5)) : rawDelay;
      options.onRetry?.({ attempt: attempt + 1, delayMs, error: safeErr });
      await sleepWithAbort(delayMs, options.signal);
      attempt += 1;
    }
  }

  if (options.fallbackFn) {
    const value = await options.fallbackFn(lastError);
    return {
      value,
      attempts: attempt + 1,
      retries: attempt,
      usedFallback: true,
      errors: Object.freeze([...errors]),
    };
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
