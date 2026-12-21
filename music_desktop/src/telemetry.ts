import { randomUUID } from "node:crypto";
import type { UnifiedErrorCode } from "./error-codes.ts";

export const TELEMETRY_ENDPOINT = "https://imastermind.cn/_t/music/v1/events";
// The wire vocabulary is closed. A free-form MM-* string could contain a
// recording name or identifier even when no extra event fields are projected.
const diagnosticCodes = new Set<UnifiedErrorCode>([
  "MM-MODEL-AUTH", "MM-MODEL-PROXY", "MM-MODEL-LIMIT",
  "MM-MODEL-FIRST-RESPONSE-TIMEOUT", "MM-MODEL-STREAM", "MM-MODEL-OUTPUT-LIMIT",
  "MM-MODEL-CONTEXT-LIMIT", "MM-MODEL-SERVICE", "MM-MODEL-REQUEST",
  "MM-ENGINE-UNAVAILABLE", "MM-ENGINE-REVISION", "MM-ENGINE-RECOVERY",
  "MM-ENGINE-LOCKED-SCOPE", "MM-ENGINE-EXECUTION", "MM-MIX-TRUE-PEAK",
  "MM-MIX-EDIT-SCOPE", "MM-AMT-CONFIGURATION", "MM-AMT-WEIGHTS",
  "MM-AMT-INPUT", "MM-AMT-STORAGE", "MM-AMT-TIMEOUT",
  "MM-AMT-WORKER", "MM-AMT-CANCELLED", "MM-UI-HISTORY-SAVE",
  "MM-UI-CHAT", "MM-UI-TOOL", "MM-UI-SKILL",
  "MM-UI-UNKNOWN",
]);
const maxPending = 200;
const maxBatchEvents = 50;
const maxBatchBytes = 32 * 1024;
const batchPrefix = '{"schemaVersion":1,"events":[';
const batchSuffix = "]}";

const eventTypes = ["app_session", "turn_outcome", "truncation_event", "error_code", "style_workflow"] as const;
const modelFamilies = ["gpt", "claude", "deepseek", "gemini", "qwen"] as const;
const stopReasons = ["stop", "length", "error", "aborted", "tool_calls", "other"] as const;
const workflows = ["imitate", "restyle", "transcribe", "arrange", "none"] as const;
// The receiver rejects the whole batch if any metric exceeds its inclusive limit.
const counterLimits = {
  effectiveMaxTokens: 10_000_000,
  outputTokens: 10_000_000,
  reasoningTokens: 10_000_000,
  outputBytes: 1_073_741_824,
  toolArgBytes: 1_073_741_824,
  ptcSourceBytes: 1_073_741_824,
  durationMs: 86_400_000,
} as const;
const counterFields = Object.keys(counterLimits) as (keyof typeof counterLimits)[];

type ModelFamily = typeof modelFamilies[number] | "other" | "none";
export type TelemetrySample = Partial<Record<typeof counterFields[number], number>> & {
  eventType: typeof eventTypes[number];
  modelFamily?: ModelFamily;
  unifiedErrorCode?: UnifiedErrorCode;
  stopReason?: typeof stopReasons[number];
  continued?: boolean;
  workflowKind?: typeof workflows[number];
};
export type TelemetryEmitter = (sample: TelemetrySample) => void;

export function normalizeModelFamily(identifier: unknown): ModelFamily {
  if (typeof identifier !== "string" || !identifier.trim()) return "none";
  const id = identifier.trim().toLowerCase().split("/").at(-1)!;
  if (id === "none") return "none";
  return modelFamilies.find(family => id === family ||
    (id.startsWith(family) && /^[-.\d]/u.test(id.slice(family.length)))) ?? "other";
}

type Options = {
  appVersion: string;
  env?: NodeJS.ProcessEnv;
  packaged?: boolean;
  request?: (url: string, init: RequestInit) => Promise<Response>;
  batchDelayMs?: number;
  retryDelayMs?: number;
};

function endpointFrom(env: NodeJS.ProcessEnv, packaged: boolean) {
  const configured = env.MASTER_MUSIC_TELEMETRY_ENDPOINT ?? TELEMETRY_ENDPOINT;
  try {
    const endpoint = new URL(configured);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return;
    if (endpoint.protocol === "https:" ||
        (!packaged && env.NODE_ENV !== "production" && endpoint.protocol === "http:" &&
          /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/iu.test(configured) &&
          (endpoint.hostname === "127.0.0.1" || endpoint.hostname === "localhost"))) return endpoint.href;
  } catch {
    // An invalid explicit override keeps delivery disabled.
  }
}

function appVersionFor(version: string) {
  const match = version.length <= 32 &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([\da-z-]+(?:\.[\da-z-]+)*))?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(version);
  return match && !match[1]?.split(".").some(id => /^0\d+$/u.test(id)) ? version : "0.0.0";
}

function project(sample: TelemetrySample, appVersion: string) {
  const { platform, arch } = process;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") return;
  if (!sample || typeof sample !== "object" || !eventTypes.includes(sample.eventType)) return;
  const event: Record<string, string | number | boolean> = {
    eventId: randomUUID(),
    eventType: sample.eventType,
    occurredAt: new Date().toISOString(),
    appVersion,
    platform,
    arch: arch === "x64" || arch === "arm64" ? arch : "other",
    modelFamily: normalizeModelFamily(sample.modelFamily),
  };
  const { unifiedErrorCode, stopReason, continued, workflowKind } = sample;
  if (unifiedErrorCode && diagnosticCodes.has(unifiedErrorCode))
    event.unifiedErrorCode = unifiedErrorCode;
  if (stopReason !== undefined && stopReasons.includes(stopReason)) event.stopReason = stopReason;
  if (typeof continued === "boolean") event.continued = continued;
  if (workflowKind !== undefined && workflows.includes(workflowKind)) event.workflowKind = workflowKind;
  for (const field of counterFields) {
    const value = sample[field];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= counterLimits[field])
      event[field] = value;
  }
  return JSON.stringify(event);
}

export class Telemetry {
  private readonly endpoint?: string;
  private readonly appVersion: string;
  private readonly request: NonNullable<Options["request"]>;
  private readonly batchDelayMs: number;
  private readonly retryDelayMs: number;
  private queue: string[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private active?: AbortController;
  private retryMs = 0;
  private consent?: object;
  private disposed = false;

  constructor({ appVersion, env = process.env, packaged = false, request = fetch, batchDelayMs = 1000, retryDelayMs = 1000 }: Options) {
    this.endpoint = endpointFrom(env, packaged);
    this.appVersion = appVersionFor(appVersion);
    this.request = request;
    this.batchDelayMs = batchDelayMs;
    this.retryDelayMs = retryDelayMs;
  }

  get enabled() { return !!this.consent; }

  setEnabled(enabled: boolean) {
    if (this.disposed || this.enabled === enabled) return;
    if (!enabled) {
      this.clear();
      return;
    }
    this.consent = {};
    this.capture()?.({ eventType: "app_session" });
  }

  capture(): TelemetryEmitter | undefined {
    const consent = this.consent;
    if (!consent || !this.endpoint) return;
    return sample => {
      if (this.consent !== consent) return;
      const event = project(sample, this.appVersion);
      if (!event) return;
      this.queue.push(event);
      if (this.queue.length > maxPending) this.queue.shift();
      this.schedule(this.batchDelayMs);
    };
  }

  async observeStyle<T extends object>(workflowKind: NonNullable<TelemetrySample["workflowKind"]>,
    signal: AbortSignal | undefined, work: () => Promise<T>) {
    const report = this.capture();
    if (!report) return work();
    const started = performance.now();
    let stopReason: TelemetrySample["stopReason"] = "error";
    try {
      const result = await work();
      const status = "commandStatus" in result ? result.commandStatus : undefined;
      if (status === "cancelled") stopReason = "aborted";
      else if (status === undefined || status === "succeeded" || status === "needs_input" || status === "needs_reference")
        stopReason = "stop";
      return result;
    } finally {
      report({ eventType: "style_workflow", workflowKind, stopReason: signal?.aborted ? "aborted" : stopReason,
        durationMs: Math.round(performance.now() - started) });
    }
  }

  dispose() {
    this.disposed = true;
    this.clear();
  }

  private clear() {
    this.consent = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.retryMs = 0;
    this.queue = [];
    const active = this.active;
    this.active = undefined;
    active?.abort();
  }

  private schedule(delay: number) {
    if (!this.enabled || !this.queue.length || this.timer || this.active) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.send();
    }, delay);
    this.timer.unref();
  }

  private async send() {
    if (!this.enabled || !this.endpoint || !this.queue.length) return;
    const batch: string[] = [];
    let bytes = batchPrefix.length + batchSuffix.length;
    for (const event of this.queue.slice(0, maxBatchEvents)) {
      bytes += Buffer.byteLength(event) + Number(batch.length > 0);
      if (bytes > maxBatchBytes) break;
      batch.push(event);
    }
    const active = new AbortController();
    this.active = active;
    const timeout = setTimeout(() => active.abort(), 10_000);
    timeout.unref();
    let retry = true;
    try {
      const response = await this.request(this.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Master-Music-Schema": "1" },
        body: batchPrefix + batch.join(",") + batchSuffix,
        redirect: "manual",
        signal: active.signal,
      });
      retry = response.status === 408 || response.status === 429 || response.status >= 500;
      void response.body?.cancel().catch(() => {});
    } catch {
      // Transport failures and timeouts retain the batch for retry.
    } finally {
      clearTimeout(timeout);
      if (this.active === active) {
        this.active = undefined;
        if (!retry) {
          // Overflow may already have evicted some of this batch during the POST.
          const sent = new Set(batch);
          this.queue = this.queue.filter(event => !sent.has(event));
          this.retryMs = 0;
        } else {
          this.retryMs = Math.min(this.retryMs ? this.retryMs * 2 : this.retryDelayMs, 60_000);
        }
        this.schedule(this.retryMs);
      }
    }
  }
}
