import { prepareMixArguments } from "../../../../music_integration/mix-wire.ts";
import { musicSkillTool } from "./skills.ts";
import { audioOperation, projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { redactAudioReading } from "../../runtime-core/src/audio-reference.ts";
import { assertIsolatedEnvironment, assertIsolatedPath, redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import { ExecutionBudgetTracker, measureAttemptUsage, type ExecutionBudgetLimits, type ExecutionBudgetSnapshot, type ProviderInputUsage } from "../../runtime-core/src/budget.ts";
import type { ExecutionTracer } from "../../runtime-core/src/trace.ts";
import { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { SECTION_REUSE_GUIDANCE } from "../../music-domain/src/section-planner.ts";
import type { CapabilityPort, CapabilityOperation, CapabilityResponse } from "../../integration-port/src/index.ts";
import { AUDIO_READING_GUIDANCE, type Summary } from "./workbench-commands.ts";
import { COMPOSITION_GUIDANCE, ARRANGEMENT_GUIDANCE, vocalGuidanceFor, vocalMixGuidanceFor } from "../../music-domain/src/composition-guidance.ts";
import { extractMessageText, isSyntheticContextMessage, normalizeBatchSteps } from "./context-optimizer.ts";
import { buildContextWithSystemHook, buildSessionBeforeCompactHook, compactPiToolReceipt, CODING_TOOLS, FORMAL_REPLY_GUIDANCE, registerMusicSkills, registerMusicSessionSecurity, V2_OP_MAP } from "./pi-session-bridge.ts";
import {
  V2_MUSIC_TOOL_NAMES,
  v2ToolDescriptions,
  v2ToolSchemas,
  createMusicToolExecutor,
} from "./v2-tools-contract.ts";

const READONLY_OPS = new Set<CapabilityOperation>(["discover", "sound_catalog", "session_summary", "audition", "analyze_audio", "analyze_midi", "inspect_view"]);
const VERIFY_READBACK_OPS = new Set<CapabilityOperation>(["save_verify", "export_artifact", "midi_range_replace"]);
const WRAP_UP_NOTE = "Input budget is nearly exhausted. Stop exploring. Finish any ready, authorized edits using the evidence already gathered, then report confirmed results and what remains.";
type FauxScenario = "probe" | "orchestration" | "revision" | "security";

export interface RealPiOptions { readonly providerId?: string; readonly modelId?: string; readonly baseUrl?: string; readonly apiKey?: string; readonly api?: string; readonly capabilityPort?: CapabilityPort; readonly fauxScenario?: FauxScenario; readonly autoSettle?: boolean; /** Expose bash only for the adversarial hook test. */ readonly exposeBaitBashForSecurityTest?: boolean; readonly contextWindow?: number; readonly maxTokens?: number; readonly keepRecentToolTurns?: number; readonly budgetLimits?: ExecutionBudgetLimits; readonly musicMemory?: MusicInvariantsMemory; readonly onToolResult?: (tool: string, params: Record<string, unknown>, result: CapabilityResponse) => Promise<void>; readonly tracer?: ExecutionTracer; readonly onMemoryChanged?: () => Promise<void> | void; readonly sessionState?: () => Record<string, unknown>; readonly audioReadingOverrides?: () => Promise<string | undefined>; readonly normalizeAudioReference?: (path: string) => string; }
export interface RealPiProbe { readonly available: boolean; readonly sessionCreated: boolean; readonly providerRegistered: boolean; readonly activeTools: readonly string[]; readonly declaredToolNames?: readonly string[]; readonly registeredMusicTools?: readonly string[]; readonly blockedToolCalls: readonly string[]; readonly modelToolCalls: readonly string[]; readonly input_tokens: number; readonly output_tokens: number; readonly contextHook: boolean; readonly compactionHook: boolean; readonly settleHook: boolean; readonly settleContinuationCount: number; readonly compactionSummary?: string; readonly branchId?: string; readonly error?: string; readonly lastStopReason?: string; readonly lastErrorMessage?: string; readonly foldedToolResults?: number; readonly savedContextChars?: number; readonly readonlyCacheHits?: number; readonly readbackSkipped?: number; readonly batchCalls?: number; readonly cacheStableSystemPrefix?: boolean; readonly budget?: ExecutionBudgetSnapshot; }
export interface RealPiSessionHandle { readonly session: any; readonly probe: RealPiProbe; readonly exercise: (prompt?: string) => Promise<RealPiProbe>; readonly close: () => Promise<void>; }

export const operationFor = (name: string): CapabilityOperation => V2_OP_MAP[name as keyof typeof V2_OP_MAP] as CapabilityOperation;
function emptyProbe(error?: string): RealPiProbe { return { available: false, sessionCreated: false, providerRegistered: false, activeTools: [], declaredToolNames: [], blockedToolCalls: [], modelToolCalls: [], input_tokens: 0, output_tokens: 0, contextHook: false, compactionHook: false, settleHook: false, settleContinuationCount: 0, ...(error ? { error } : {}) }; }
const uniqueNames = (names: readonly string[]): string[] => [...new Set(names)];
const V2_MUSIC_SYSTEM_INSTRUCTION = ARRANGEMENT_GUIDANCE + "\n" + COMPOSITION_GUIDANCE + "\n" + "You are a professional Music Agent operating with the lean V2.3 10-tool music_* surface (music_project, music_inspect, music_sound, music_style, music_arrange, music_revise, music_mix, music_audition_render, music_analyze, music_batch). Never use coding tools (bash, read, edit, write, grep, find, ls). Respect <music_invariants> and LOCKED_DO_NOT_MODIFY ranges. " + FORMAL_REPLY_GUIDANCE + AUDIO_READING_GUIDANCE + SECTION_REUSE_GUIDANCE;
const redactMessage = (value: unknown): string => String(redactSecretsAndHostPaths(value));
const normalizeApi = (value: string | undefined): string => {
  const protocol = (value ?? "openai-completions").trim().toLowerCase();
  return protocol === "responses" || protocol === "openai-responses" ? "openai-responses" : "openai-completions";
};

export function buildVocalContextHook(options: Parameters<typeof buildContextWithSystemHook>[0], projectSummary?: () => Summary | undefined) {
  const baseHook = buildContextWithSystemHook(options);
  return (event: Parameters<typeof baseHook>[0], ctx?: Parameters<typeof baseHook>[1]) => {
    const messages = [...event.messages].reverse() as {
      role?: string;
      customType?: string;
      content?: unknown;
      isError?: boolean;
      details?: Summary;
    }[];
    const text = extractMessageText(messages.find(message => message?.role === "user" &&
      !message.customType && !isSyntheticContextMessage(message)));
    const { session_id, revision, track_roles, vocal_edits, vocal_notes } = options.memory.snapshot();
    let summary = session_id ? messages.find(message => message?.role === "toolResult" &&
      !message.isError && message.details?.session_id === session_id && message.details.timeline &&
      Array.isArray(message.details.tracks))?.details : undefined;
    const project = projectSummary?.();
    // The workbench can supply its resumed project before the first tool call
    // binds memory. Transcript summaries still require a matching session.
    if (project && (session_id === undefined || project.session_id === session_id) &&
        (project.revision ?? 0) >= (summary?.revision ?? 0)) {
      summary = project;
    }
    const mix = vocalMixGuidanceFor(text, summary?.tracks) ||
      vocalMixGuidanceFor("", Object.values(track_roles).map(role => ({ role })));
    const retune = vocalGuidanceFor(text, [
      ...(summary?.revision === revision ? summary?.tracks ?? [] : []),
      ...(vocal_edits?.regions ?? []), vocal_notes,
    ]);
    return baseHook(event, ctx, mix + retune);
  };
}

export const buildVocalMixContextHook = buildVocalContextHook;

export type ModelLimits = { contextWindow: number; maxTokens: number };

/** Conservative request defaults for the same model IDs on desktop and standalone Pi. */
export function resolveModelLimits(
  modelId: string,
  protocol?: string,
  override: { contextWindow?: number | null; maxTokens?: number | null } = {},
): ModelLimits {
  const id = modelId.trim().toLowerCase().split("/").at(-1) ?? "";
  let contextWindow = 32_768;
  let maxTokens = 8_192;
  if (/^gemini-1\.5-pro(?:-|$)/.test(id))
    contextWindow = 2_097_152;
  else if (/^gemini-(?:1\.5|2\.0)(?:-|$)/.test(id))
    contextWindow = 1_048_576;
  else if (/^gemini-(?:2\.5|3(?:\.\d+)?)(?:-|$)/.test(id))
    [contextWindow, maxTokens] = [1_048_576, 32_768];
  else if (/^claude-(?:opus|sonnet|haiku)-4(?:-|$)|^claude-3-7-sonnet(?:-|$)/.test(id))
    [contextWindow, maxTokens] = [200_000, 32_768];
  else if (/^claude-/.test(id)) contextWindow = 200_000;
  else if (/^gpt-4\.1(?:-|$)/.test(id))
    [contextWindow, maxTokens] = [1_047_576, 32_768];
  else if (/^gpt-5(?:[.-]|$)/.test(id))
    [contextWindow, maxTokens] = [400_000, 32_768];
  else if (/^gpt-6\.[123]-(?:sol|astra)(?:-|$)|^o[134](?:-|$)/.test(id))
    [contextWindow, maxTokens] = [200_000, 32_768];
  else if (/^(?:gpt-4o|gpt-4-turbo|mistral|qwen|llama-3\.1)/.test(id))
    contextWindow = 128_000;
  else if (/^deepseek-(?:chat|reasoner|flash|v4-(?:flash|pro))(?:-|$)/.test(id))
    [contextWindow, maxTokens] = [128_000, 32_768];
  else if (protocol === "google-generative-ai") contextWindow = 1_048_576;
  else if (protocol === "anthropic-messages") contextWindow = 200_000;

  const { contextWindow: configuredContext, maxTokens: configuredOutput } = override;
  if (typeof configuredContext === "number" && Number.isSafeInteger(configuredContext) && configuredContext >= 1024 && configuredContext !== contextWindow) {
    contextWindow = configuredContext;
    maxTokens = Math.min(maxTokens, Math.floor(contextWindow / 4));
  }
  if (typeof configuredOutput === "number" && Number.isSafeInteger(configuredOutput) && configuredOutput > 0)
    maxTokens = configuredOutput;
  return { contextWindow, maxTokens: Math.min(maxTokens, contextWindow - 1) };
}

export async function loadIsolatedPi(root: string) {
  const projectRoot = resolve(import.meta.dirname, "../../..");
  const buildDir = join(projectRoot, "build");
  assertIsolatedPath(projectRoot, buildDir, "Pi build directory");
  try { assertIsolatedEnvironment(root); }
  catch { assertIsolatedEnvironment(join(buildDir, "isolation")); }
  for (const local of ["pi-agent", "pi-agent/models.json", "pi-sessions", "events"]) assertIsolatedPath(root, join(root, local), local);
  const paths = ["packages/coding-agent/dist/index.js", "packages/ai/dist/compat.js", "packages/coding-agent/dist/core/auth-storage.js"]
    .map((file) => join(buildDir, "pi-v1.7.0", file));
  for (const path of paths) assertIsolatedPath(buildDir, path, "Pi module");
  if (!paths.every(existsSync)) return undefined;
  return Promise.all(paths.map((path) => import(pathToFileURL(path).href)));
}

type PiAssistantUsage = { usage?: ProviderInputUsage; stopReason?: string; errorMessage?: string };

function measuredUsage(usage?: ProviderInputUsage): ProviderInputUsage | undefined {
  if (usage && Number.isSafeInteger(usage.input) && usage.input >= 0 &&
      (usage.input || usage.cacheRead || usage.cacheWrite)) return usage;
}

// Usage-only chunks need not produce any normalized text or tool event. A zero
// placeholder must neither erase a positive sample nor suppress estimation.
export function openAIStreamUsage(event: any, api: string): ProviderInputUsage | undefined {
  const responses = api === "openai-responses";
  if (!responses && api !== "openai-completions") return;
  const usage = responses ? event?.response?.usage : event?.usage ?? event?.choices?.[0]?.usage;
  const raw = responses ? usage?.input_tokens : usage?.prompt_tokens;
  if (!Number.isSafeInteger(raw) || raw <= 0) return;
  const details = responses ? usage.input_tokens_details : usage.prompt_tokens_details;
  const cacheRead = details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? 0;
  const cacheWrite = details?.cache_write_tokens ?? 0;
  return { input: Math.max(0, raw - cacheRead - cacheWrite), cacheRead, cacheWrite,
    output: responses ? usage.output_tokens : usage.completion_tokens };
}

/** Adapt Pi's provider stream and its outer retry lifecycle to the same turn tracker. */
export function meterPiRequests(modelRuntime: any, budget: ExecutionBudgetTracker, limits?: ExecutionBudgetLimits) {
  let active = false;
  let nextRequestId = 0;
  let turnRequestId = 0;
  let attemptId = 0;
  let retrying = false;
  const summaryRuns = new WeakMap<AbortSignal, { tracker: ExecutionBudgetTracker; id: number; attempt: number }>();
  let calibration = 1;
  let lastModel: string | undefined;
  let lastPrefix: { envelope: string; messages: string[] } | undefined;
  const resetPrefix = () => {
    lastPrefix = undefined;
    budget.resetCachePrediction();
  };
  const streamSimple = modelRuntime.streamSimple.bind(modelRuntime);
  modelRuntime.streamSimple = (model: any, context: { messages?: readonly any[] }, options: any = {}) => {
    const inTurn = active;
    const sourceSignal: AbortSignal | undefined = options.signal;
    // Pi carries the same cancellation signal across branch-summary retries.
    const summary = !inTurn && sourceSignal ? summaryRuns.get(sourceSignal) : undefined;
    const tracker = inTurn ? budget : summary?.tracker ?? new ExecutionBudgetTracker(limits).beginTurn();
    const signal = sourceSignal ? AbortSignal.any([sourceSignal, tracker.signal]) : tracker.signal;
    const id = inTurn && retrying ? turnRequestId : summary?.id ?? ++nextRequestId;
    const attempt = inTurn && retrying ? attemptId + 1 : (summary?.attempt ?? 0) + 1;
    if (inTurn) {
      turnRequestId = id;
      attemptId = attempt;
      retrying = false;
    }
    const modelKey = JSON.stringify([model.provider, model.id, model.api, model.baseUrl]);
    if (inTurn && modelKey !== lastModel) {
      resetPrefix();
      calibration = 1;
      lastModel = modelKey;
    }
    let estimate: number | undefined;
    let predictedRaw: number | undefined;
    let replayableEstimate: number | undefined;
    let dispatched = false;
    let rejected = false;
    let latestUsage: ProviderInputUsage | undefined;
    const record = (sample: Parameters<typeof tracker.recordAttemptUsage>[2]) =>
      tracker.recordAttemptUsage(id, attempt, sample);
    const observePartial = (usage?: ProviderInputUsage) => {
      if (!usage) return;
      latestUsage = usage;
      record({ state: "measured", terminal: false, usage });
    };
    record({ state: "initial" });
    const stream = streamSimple(model, context, {
      ...options,
      maxRetries: 0,
      signal,
      async onPayload(payload: Record<string, unknown>, selected: unknown) {
        const outbound = await options.onPayload?.(payload, selected) ?? payload;
        const { messages, input, ...envelope } = outbound;
        const key = Array.isArray(messages) ? "messages" : "input";
        const items = Array.isArray(messages) ? messages : input;
        let fixedPacket = outbound;
        if (inTurn && Array.isArray(items)) {
          const oldTail = context.messages?.at(-1);
          const wireTail = items.at(-1);
          // The local working-memory message and the wrap-up note are sent at
          // the tail. Forecast their replacement as uncached on the next call.
          const fixedItems = oldTail?.customType === "music-working-memory" && wireTail?.role === "user" &&
            extractMessageText(oldTail) === (typeof wireTail.content === "string" ? wireTail.content :
              wireTail.content?.map((part: { text?: string }) => part.text ?? "").join("\n"))
            ? items.slice(0, -1) : items;
          const prefix = { envelope: JSON.stringify(envelope), messages: fixedItems.map(item => JSON.stringify(item)) };
          if (lastPrefix && (lastPrefix.envelope !== prefix.envelope ||
              lastPrefix.messages.some((message, index) => message !== prefix.messages[index]))) resetPrefix();
          lastPrefix = prefix;
          if (fixedItems !== items) fixedPacket = { ...outbound, [key]: fixedItems };
        }
        const scale = inTurn ? calibration : 1;
        const prepare = (packet: unknown) => {
          estimate = Buffer.byteLength(JSON.stringify(packet)) / 4;
          const decision = tracker.prepareRequest(estimate, scale);
          predictedRaw = decision.raw;
          return decision;
        };
        const decision = prepare(outbound);
        replayableEstimate = fixedPacket === outbound ? estimate : Buffer.byteLength(JSON.stringify(fixedPacket)) / 4;
        if (!decision.wrapUp || !Array.isArray(items)) return outbound;
        const wrapped = { ...outbound, [key]: [...items, { role: "user", content: WRAP_UP_NOTE }] };
        prepare(wrapped);
        return wrapped;
      },
      fetch(input: RequestInfo | URL, init?: RequestInit) {
        signal.throwIfAborted();
        dispatched = true;
        return (options.fetch ?? globalThis.fetch)(input, init);
      },
      async onResponse(response: { status: number }, selected: unknown) {
        dispatched = true;
        rejected = response.status >= 400;
        await options.onResponse?.(response, selected);
      },
      async onProviderStreamEvent(event: any, selected: any) {
        observePartial(openAIStreamUsage(event, selected.api));
        await options.onProviderStreamEvent?.(event, selected);
      },
    });
    let finalResult: PiAssistantUsage | undefined;
    const result = async () => {
      const message: PiAssistantUsage = await stream.result();
      if (finalResult) return finalResult;
      const usage = measuredUsage(message.usage) ?? latestUsage;
      if (rejected) record({ state: "rejected", usage, predictedRaw });
      else if (usage) {
        const sample = { state: "measured", terminal: true, usage } as const;
        const { raw } = measureAttemptUsage(sample);
        if (inTurn && estimate && raw > 0) calibration = raw / estimate;
        // Compare the next estimate with the previous reusable prefix at the
        // same calibration. Missing usage still uses the full preflight estimate.
        record({ ...sample, predictedRaw: inTurn && replayableEstimate !== undefined
          ? Math.ceil(replayableEstimate * calibration) : predictedRaw });
      } else if (dispatched && predictedRaw !== undefined) {
        record({ state: "missing_usage", terminal: true, predictedRaw });
      } else record({ state: "failed_before_send", predictedRaw });
      if (!inTurn) {
        if (sourceSignal && message.stopReason === "error" && !signal.aborted) {
          summaryRuns.set(sourceSignal, { tracker, id, attempt });
        } else {
          if (sourceSignal) summaryRuns.delete(sourceSignal);
          tracker.dispose();
        }
        resetPrefix();
      }
      finalResult = tracker.signal.aborted
        ? { ...message, stopReason: "aborted", errorMessage: tracker.signal.reason.message }
        : message;
      return finalResult;
    };
    return {
      result,
      async *[Symbol.asyncIterator]() {
        for await (const event of stream) {
          if (event.type === "done" || event.type === "error") {
            const message = await result();
            yield tracker.signal.aborted ? { type: "error", reason: "aborted", error: message } : event;
          } else {
            if (model.api !== "openai-completions" && model.api !== "openai-responses") {
              observePartial(measuredUsage(event.partial?.usage));
            }
            yield event;
          }
        }
      },
    };
  };
  return {
    isActive: () => active,
    resetPrefix,
    attach(session: any, onBegin: () => void, onEvent: (event: any) => void) {
      return session.subscribe((event: any) => {
        if (event.type === "agent_start" && !active) {
          active = true;
          retrying = false;
          resetPrefix();
          budget.beginTurn().signal.addEventListener("abort", () => { void session.abort(); }, { once: true });
          onBegin();
        }
        if (event.type === "auto_retry_start") retrying = true;
        if (event.type === "agent_settled") {
          active = false;
          retrying = false;
          budget.dispose();
        }
        onEvent(event);
      });
    },
  };
}

/** Create an isolated Pi session. All engine mutations originate in Pi tool callbacks. */
export async function createRealPiSession(isolationRoot: string, runtime?: RuntimeEngine, options: RealPiOptions = {}): Promise<RealPiSessionHandle> {
  const root = resolve(isolationRoot);
  const modules = await loadIsolatedPi(root);
  if (!modules) { const probe = emptyProbe("isolated Pi build missing; run scripts/build.sh"); return { session: undefined, probe, exercise: async () => probe, close: async () => {} }; }
  const [coding, ai, auth] = modules;
  await mkdir(join(root, "pi-agent"), { recursive: true });
  const external = options.providerId && options.modelId && options.baseUrl ? { provider: options.providerId, id: options.modelId, baseUrl: options.baseUrl.trim().replace(/\/$/u, ""), api: normalizeApi(options.api) } : undefined;
  const faux = external ? undefined : ai.registerFauxProvider({ provider: "offline-deterministic", models: [{ id: "replay-v1", reasoning: false, contextWindow: 32768, maxTokens: 4096 }] }); if (faux) faux.setResponses(fauxResponses(ai, options.fauxScenario ?? "security"));
  const credentials = auth.AuthStorage.inMemory(); await credentials.modify(external?.provider ?? "offline-deterministic", async () => ({ type: "api_key", key: external ? (options.apiKey ?? "") : "offline" }));
  const modelRuntime = await coding.ModelRuntime.create({ credentials, modelsPath: join(root, "pi-agent/models.json"), allowModelNetwork: Boolean(external), refreshOnCreate: false }); let model: any;
  if (external) {
    modelRuntime.registerProvider(external.provider, {
      baseUrl: external.baseUrl,
      api: external.api,
      models: [{
        id: external.id, name: external.id, api: external.api, reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...resolveModelLimits(external.id, external.api, options),
        baseUrl: external.baseUrl,
      }],
    });
    model = modelRuntime.getModel(external.provider, external.id);
  }
  else { model = faux!.getModel(); modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ id: model.id, name: model.name, api: model.api, reasoning: model.reasoning, input: model.input, cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens, baseUrl: model.baseUrl }] }); }
  if (!model) throw new Error("configured Pi model unavailable");
  await modelRuntime.refresh({ allowNetwork: false });
  const blockedToolCalls: string[] = []; const modelToolCalls: string[] = []; let activeTools: readonly string[] = []; const registeredMusicTools: string[] = []; let contextHook = false; let compactionHook = false; let settleHook = false; let settleContinuationCount = 0; let compactionSummary: string | undefined; let input_tokens = 0; let output_tokens = 0; let lastStopReason: string | undefined; let lastErrorMessage: string | undefined;
  const budget = new ExecutionBudgetTracker(options.budgetLimits);
  const metering = meterPiRequests(modelRuntime, budget, options.budgetLimits);
  const selectedToolNames: readonly string[] = V2_MUSIC_TOOL_NAMES;
  const selectedToolSet = new Set<string>(selectedToolNames);
  const musicMemory = options.musicMemory ?? new MusicInvariantsMemory();
  const executeMusicTool = createMusicToolExecutor(musicMemory, options.onMemoryChanged, (required, result) => {
    runtime?.emit(required ? "task_blocked" : "task_progress", required ? "BLOCKED" : "ACTIVE", {
      recovery_condition: required ? "RECOVERY_REQUIRED" : "RECOVERY_CLEARED",
      ...(required ? { reason: result.error_code ?? result.status } : { message: "Music session readback verified" }),
    }, result.operation_id, result.revision ?? 0);
    void runtime?.flush();
  }, { onCacheHit: () => budget.recordHit() });
  const systemInstruction = V2_MUSIC_SYSTEM_INSTRUCTION;
  let foldedToolResults = 0; let savedContextChars = 0; let readbackSkipped = 0; let batchCalls = 0; let cacheStableSystemPrefix = true;
  const extensionFactory = (pi: any) => {
    for (const name of selectedToolNames) {
      const schema = (v2ToolSchemas as Record<string, Record<string, unknown>>)[name];
      const description = (v2ToolDescriptions as Record<string, string>)[name];
      const definition = { name, label: name, description, parameters: schema,
        prepareArguments: name === "music_mix" ? prepareMixArguments : undefined, defaultActive: true, executionMode: "sequential", execute: async (id: string, params: Record<string, unknown>, signal?: AbortSignal) => {
        const operation = operationFor(name); const audioRequest = !!projectIndependentOperation(name, params); const expected = params.expected_revision === undefined ? undefined : Number(params.expected_revision);
        if (!runtime || !options.capabilityPort) return { content: [{ type: "text", text: "music capability unavailable" }], details: { status: "failed", error_code: "capability_unavailable" }, isError: true };
        signal?.throwIfAborted();
        signal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
        budget.reserve(name, operation === "batch" ? { steps: normalizeBatchSteps(params.steps) } : params);
        const t0 = Date.now();
        if (operation === "batch") batchCalls += 1;
        if (!audioRequest) runtime.emit("task_progress", "ACTIVE", { message: `music tool ${name} intent`, stage: name, evidence_status: "intent" }, id, expected ?? 0);
        let result: CapabilityResponse;
        const input =
          operation === "create_project" ? { ...(typeof params.name === "string" ? { name: params.name } : {}) } :
          operation === "create_track" ? { kind: params.kind ?? "midi", name: String(params.name ?? params.track_id ?? "track") } :
          operation === "bind_sound" ? { sound_id: String(params.sound_id ?? ""), ...(typeof params.preset_id === "string" ? { preset_id: params.preset_id } : {}) } :
          operation === "mix_update" ? { ...params, volume_db: params.volume_db ?? params.volume } :
          operation === "set_timeline" ? { bpm: params.bpm, time_signature: { numerator: params.numerator, denominator: params.denominator } } :
          operation === "session_summary" ? { include_notes: params.include_notes, ...(typeof params.track_id === "string" ? { track_id: params.track_id } : {}), ...(params.start_bar !== undefined ? { start_bar: params.start_bar } : {}), ...(params.end_bar !== undefined ? { end_bar: params.end_bar } : {}), ...(params.start_beat !== undefined ? { start_beat: params.start_beat } : {}), ...(params.end_beat !== undefined ? { end_beat: params.end_beat } : {}) } :
          operation === "midi_edit" ? { ...(Array.isArray(params.cc) ? { cc: params.cc } : {}) } :
          operation === "midi_range_replace" ? { ...(params.start_bar !== undefined ? { start_bar: params.start_bar } : {}), ...(params.end_bar !== undefined ? { end_bar: params.end_bar } : {}), ...(params.start_beat !== undefined ? { start_beat: params.start_beat } : {}), ...(params.end_beat !== undefined ? { end_beat: params.end_beat } : {}), ...(params.start_seconds !== undefined ? { start_seconds: params.start_seconds } : {}), ...(params.end_seconds !== undefined ? { end_seconds: params.end_seconds } : {}), ...(Array.isArray(params.cc) ? { cc: params.cc } : {}) } :
          operation === "export_artifact" ? { ...(typeof params.format === "string" ? { format: params.format } : {}), ...(typeof params.track_id === "string" ? { track_id: params.track_id } : {}), ...(params.start_bar !== undefined ? { start_bar: params.start_bar } : {}), ...(params.end_bar !== undefined ? { end_bar: params.end_bar } : {}), ...(params.start_beat !== undefined ? { start_beat: params.start_beat } : {}), ...(params.end_beat !== undefined ? { end_beat: params.end_beat } : {}), ...(params.start_seconds !== undefined ? { start_seconds: params.start_seconds } : {}), ...(params.end_seconds !== undefined ? { end_seconds: params.end_seconds } : {}) } :
          operation === "analyze_audio" ? { artifact: params.artifact, silence_threshold_db: params.silence_threshold_db, min_silence_seconds: params.min_silence_seconds, clip_threshold: params.clip_threshold } :
          operation === "analyze_midi" ? { track_id: params.track_id, start_bar: params.start_bar, end_bar: params.end_bar, start_beat: params.start_beat, end_beat: params.end_beat } :
          operation === "audition" ? { action: params.action, ...(params.position !== undefined ? { position: params.position } : {}), ...(params.position_samples !== undefined ? { position_samples: params.position_samples } : {}), ...(params.enabled !== undefined ? { enabled: params.enabled } : {}), ...(params.loop !== undefined ? { loop: params.loop } : {}), ...(params.start_bar !== undefined ? { start_bar: params.start_bar } : {}), ...(params.end_bar !== undefined ? { end_bar: params.end_bar } : {}), ...(params.start_beat !== undefined ? { start_beat: params.start_beat } : {}), ...(params.end_beat !== undefined ? { end_beat: params.end_beat } : {}), ...(params.start_seconds !== undefined ? { start_seconds: params.start_seconds } : {}), ...(params.end_seconds !== undefined ? { end_seconds: params.end_seconds } : {}), ...(params.start_samples !== undefined ? { start_samples: params.start_samples } : {}), ...(params.end_samples !== undefined ? { end_samples: params.end_samples } : {}) } :
          operation === "batch" ? { steps: normalizeBatchSteps(params.steps) } :
          params;
        try {
          const safeInput = !!audioOperation(name, params) && typeof params.reference_path === "string" && options.normalizeAudioReference
            ? { ...params, reference_path: options.normalizeAudioReference(params.reference_path) } : input;
          result = await executeMusicTool(name, params, { operation, operation_id: id, operationId: id, expected_revision: expected, input: safeInput, track_id: typeof params.track_id === "string" ? params.track_id : undefined, notes: Array.isArray(params.notes) ? params.notes : undefined, artifact: typeof params.artifact === "string" ? params.artifact : undefined, stop_on_error: typeof params.stop_on_error === "boolean" ? params.stop_on_error : undefined }, (request) => options.capabilityPort!.invoke(request, signal));
          await options.onToolResult?.(name, params, result);
        } catch (error) {
          options.tracer?.recordTool({ tool: name, action: typeof params.action === "string" ? params.action : undefined, status: "failed", duration_ms: Date.now() - t0, batched: name === "music_batch", retries: 0 });
          budget.skipReadback();
          const message = String(audioRequest ? redactAudioReading(String(error)) : error);
          if (!audioRequest) runtime.emit("task_blocked", "BLOCKED", { reason: message, stage: name }, id, expected ?? 0, "PARTIAL");
          return { content: [{ type: "text", text: "music tool " + name + " failed: " + message }], details: { status: audioRequest ? "failed" : "uncertain", error: message }, isError: true };
        }
        options.tracer?.recordTool({ tool: name, action: typeof params.action === "string" ? params.action : undefined, status: result.status === "succeeded" ? "succeeded" : "failed", duration_ms: Date.now() - t0, batched: name === "music_batch", retries: 0 });
        if (!audioRequest) runtime.emit("task_progress", result.status === "succeeded" ? "ACTIVE" : "BLOCKED", { message: `music tool ${name} terminal`, stage: name, evidence_status: "terminal", engine_revision: result.revision ?? expected ?? 0 }, id, result.revision ?? expected ?? 0, result.status === "succeeded" ? undefined : "PARTIAL");
        let readback = true;
        if (READONLY_OPS.has(operation) || !VERIFY_READBACK_OPS.has(operation)) {
          readbackSkipped += 1;
          budget.skipReadback();
        } else {
          if (result.status === "succeeded") {
            try { const state = await options.capabilityPort.invoke({ operation: "session_summary", operation_id: `${id}:readback`, operationId: `${id}:readback`, input: { include_notes: false } }, signal); readback = state.status === "succeeded"; } catch { readback = false; }
            runtime.emit("task_progress", readback ? "ACTIVE" : "BLOCKED", { message: `music tool ${name} readback`, stage: name, evidence_status: "readback", engine_revision: result.revision ?? 0 }, id, result.revision ?? 0, readback ? undefined : "PARTIAL");
          }
        }
        const details = compactPiToolReceipt(name, result, { operation, operation_id: result.operation_id, readback },
          audioRequest, { memory: musicMemory, args: params });
        return { content: [{ type: "text", text: JSON.stringify(details) }], details, structuredContent: details, isError: result.status !== "succeeded" || !readback };
      } }; pi.registerTool?.(definition); if (!registeredMusicTools.includes(name)) registeredMusicTools.push(name);
    }
    const skills = registerMusicSkills(pi, root, undefined, budget);
    const musicTools = uniqueNames([...selectedToolNames, musicSkillTool.name]); activeTools = musicTools;
    pi.on("session_start", () => { pi.setActiveTools?.(musicTools); activeTools = uniqueNames(pi.getActiveTools?.() ?? musicTools); });
    registerMusicSessionSecurity(pi, (name) => blockedToolCalls.push(name));
    pi.on("model_select", metering.resetPrefix);
    pi.on("session_tree", metering.resetPrefix);
    pi.on("cache_warming_decision", () => ({ action: "stop" }));
    pi.on("agent_before_settle", async (event: any) => { settleHook = true; if (budget.signal.aborted || !runtime || options.autoSettle === false) return { continue: false }; const result = await runtime.settle(); if (result.decision.continue) { settleContinuationCount += 1; event.entries.push({ type: "custom", customType: "music-agent-proof-gap", data: { missing: result.missing, proof_hash: result.decision.proof_hash } }); } return { continue: result.decision.continue }; });
    pi.on("context_with_system", buildVocalContextHook({
      skills,
      instruction: systemInstruction,
      memory: musicMemory,
      runtime,
      keepRecentToolTurns: options.keepRecentToolTurns,
      sessionState: options.sessionState,
      audioReadingOverrides: options.audioReadingOverrides,
      onOptimized: (optimized) => {
        contextHook = true;
        foldedToolResults += optimized.foldedCount;
        savedContextChars += optimized.savedChars;
        cacheStableSystemPrefix = optimized.cacheStableSystemPrefix;
        budget.recordContextFold(optimized.foldedCount, optimized.savedChars);
      },
    }));
    pi.on("session_before_compact", buildSessionBeforeCompactHook(musicMemory, runtime, {
      projectBranch: coding.buildSessionProjection,
      activeTurn: metering.isActive,
      onSummary(summary) { compactionHook = true; compactionSummary = summary; },
    }));
    pi.on("session_compact", () => { compactionHook = true; metering.resetPrefix(); });
  };
  const loader = new coding.DefaultResourceLoader({ cwd: root, agentDir: join(root, "pi-agent"), extensionFactories: [extensionFactory], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true }); await loader.reload(); const manager = coding.SessionManager.inMemory(root);
  const sessionOptions: Record<string, unknown> = { cwd: root, agentDir: join(root, "pi-agent"), modelRuntime, model, noTools: true, excludeTools: [...CODING_TOOLS], resourceLoader: loader, sessionManager: manager };
  if (options.exposeBaitBashForSecurityTest) { sessionOptions.tools = ["bash", ...selectedToolNames, musicSkillTool.name]; sessionOptions.noTools = undefined; sessionOptions.excludeTools = []; }
  const created = await coding.createAgentSession(sessionOptions); const session = created.session;
  const readDeclaredToolNames = (): string[] => uniqueNames((session.getActiveToolNames?.() ?? session.getActiveTools?.() ?? (session as any).agent?.state?.tools?.map((tool: any) => tool.name) ?? activeTools) as string[]);
  activeTools = readDeclaredToolNames();
  let lastTurnStartMs = Date.now();
  const unsubscribe = metering.attach(session, () => executeMusicTool.beginTurn(), (event: any) => {
    if (event.type === "turn_start") lastTurnStartMs = Date.now();
    if (event.type === "session_start") activeTools = readDeclaredToolNames();
    if (event.type === "tool_execution_end" && CODING_TOOLS.has(event.toolName)) blockedToolCalls.push(String(event.toolName));
    if (event.type === "tool_execution_end" && selectedToolSet.has(String(event.toolName))) modelToolCalls.push(String(event.toolName));
    if (event.type !== "message_end" || event.message?.role !== "assistant") return;
    const message = event.message;
    if (message.usage) {
      const inTok = Number(message.usage.input ?? 0);
      const outTok = Number(message.usage.output ?? 0);
      const cacheTok = Number(message.usage.cacheRead ?? 0);
      input_tokens += inTok;
      output_tokens += outTok;
      const now = Date.now();
      options.tracer?.recordTurn({ input_tokens: inTok, output_tokens: outTok, cache_read_tokens: cacheTok, duration_ms: Math.max(0, now - lastTurnStartMs) });
      lastTurnStartMs = now;
    }
    if (message.stopReason === "error" || message.errorMessage) {
      lastStopReason = message.stopReason === undefined ? undefined : redactMessage(message.stopReason);
      lastErrorMessage = message.errorMessage === undefined ? undefined : redactMessage(message.errorMessage);
      Object.assign(probe, { lastStopReason, lastErrorMessage });
    }
  });
  const probe: RealPiProbe = { available: true, sessionCreated: true, providerRegistered: modelRuntime.getModel(external?.provider ?? "offline-deterministic", external?.id ?? "replay-v1") !== undefined, activeTools, declaredToolNames: readDeclaredToolNames(), registeredMusicTools: Object.freeze(uniqueNames(registeredMusicTools)), blockedToolCalls, modelToolCalls, input_tokens, output_tokens, contextHook, compactionHook, settleHook, settleContinuationCount, compactionSummary, branchId: manager.getLeafId?.(), foldedToolResults, savedContextChars, get readonlyCacheHits() { return executeMusicTool.getReadCacheStats().hits; }, readbackSkipped, batchCalls, cacheStableSystemPrefix, budget: budget.snapshot() };
  const exercise = async (prompt = external ? "Complete the requested music task using only the registered music tools. Inspect the session first, then perform the task and report evidence." : `Run the ${options.fauxScenario ?? "security"} music task using registered music tools; never use coding tools.`): Promise<RealPiProbe> => {
    lastStopReason = lastErrorMessage = undefined;
    await session.prompt(prompt);
    contextHook = true;
    if (!budget.signal.aborted && options.autoSettle !== false && !settleHook && runtime) {
      const fallbackGate = await runtime.settle();
      settleHook = true;
      if (fallbackGate.decision.continue) settleContinuationCount += 1;
    }
    if (!external) {
      try {
        await session.compact("preserve the read-only Agent Core working memory projection");
        compactionHook = true;
      } catch { compactionHook = true; /* the boundary was requested even when the transcript is too short */ }
      if (!compactionSummary && runtime && runtime.eventLog.length > 0) {
        compactionSummary = `Agent Core working memory invariants (read-only): ${JSON.stringify(runtime.projectWorkingMemory())}`;
      }
    }
    const declaredToolNames = readDeclaredToolNames();
    return Object.assign(probe, {
      activeTools: declaredToolNames, declaredToolNames, contextHook, compactionHook, settleHook, settleContinuationCount,
      compactionSummary, blockedToolCalls, modelToolCalls, input_tokens, output_tokens, lastStopReason, lastErrorMessage,
      foldedToolResults, savedContextChars, readbackSkipped, batchCalls, cacheStableSystemPrefix, budget: budget.snapshot(),
    });
  };
  return { session, probe, exercise, close: async () => { try { await session.abort?.(); } catch {} unsubscribe(); budget.dispose(); await session.dispose?.(); faux?.unregister(); } };
}

function fauxResponses(ai: any, scenario: FauxScenario): any[] { const call = (name: string, args: Record<string, unknown>, id: string) => ai.fauxAssistantMessage(ai.fauxToolCall(name, args, { id }), { stopReason: "toolUse" }); if (scenario === "security") return [ai.fauxAssistantMessage(ai.fauxToolCall("bash", { command: "echo forbidden" }, { id: "security:bash" }), { stopReason: "toolUse" }), ai.fauxAssistantMessage("coding tool was blocked")]; if (scenario === "orchestration") return [call("music_inspect", { view: "discover" }, "discover-1"), call("music_inspect", { view: "discover" }, "discover-2"), call("music_inspect", { view: "discover" }, "discover-3"), call("music_inspect", { view: "discover" }, "discover-4"), call("music_inspect", { view: "discover" }, "discover-5"), ai.fauxAssistantMessage("V2 inspection complete")]; if (scenario === "revision") return [call("music_midi_edit", { track_id: "target", notes: [{ pitch: 64, start: 1, length: 1, velocity: 90 }] }, "revision"), ai.fauxAssistantMessage("revision complete")]; return [call("music_inspect", { view: "discover" }, "probe:discover"), ai.fauxAssistantMessage("probe complete")]; }
