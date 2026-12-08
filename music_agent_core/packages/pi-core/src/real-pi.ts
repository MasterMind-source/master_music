import { audioOperation, projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import { mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertIsolatedEnvironment, assertIsolatedPath, redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import { redactAudioReading } from "../../runtime-core/src/audio-reference.ts";
import { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import { ExecutionBudgetTracker, type ExecutionBudgetLimits, type ExecutionBudgetSnapshot } from "../../runtime-core/src/budget.ts";
import type { ExecutionTracer } from "../../runtime-core/src/trace.ts";
import { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { SECTION_REUSE_GUIDANCE } from "../../music-domain/src/section-planner.ts";
import type { CapabilityPort, CapabilityOperation, CapabilityResponse } from "../../integration-port/src/index.ts";
import { AUDIO_READING_GUIDANCE } from "./workbench-commands.ts";
import { buildCacheStableContext, compactToolPayload, normalizeBatchSteps } from "./context-optimizer.ts";
import {
  V2_MUSIC_TOOL_NAMES,
  v2ToolDescriptions,
  v2ToolSchemas,
  buildFullSongContextGuidance,
  capabilityResultBody,
  createMusicToolExecutor,
} from "./v2-tools-contract.ts";

const CODING_TOOLS = new Set(["bash", "read", "edit", "write", "grep", "find", "ls"]);
const READONLY_OPS = new Set<CapabilityOperation>(["discover", "sound_catalog", "session_summary", "audition", "analyze_audio", "analyze_midi", "inspect_view"]);
const CACHEABLE_READONLY_OPS = new Set<CapabilityOperation>(["discover", "sound_catalog"]);
const VERIFY_READBACK_OPS = new Set<CapabilityOperation>(["save_verify", "export_artifact", "midi_range_replace"]);
export const MUSIC_TOOL_NAMES = ["music_discover", "music_sound_catalog", "music_session_summary", "music_create_project", "music_open_project", "music_save_verify", "music_close_project", "music_set_timeline", "music_create_track", "music_bind_sound", "music_midi_edit", "music_midi_range_replace", "music_mix_update", "music_export_artifact", "music_audition", "music_analyze_audio", "music_analyze_midi", "music_batch"] as const;
type MusicToolName = (typeof MUSIC_TOOL_NAMES)[number];
type FauxScenario = "probe" | "orchestration" | "revision" | "security";

export interface RealPiOptions { readonly providerId?: string; readonly modelId?: string; readonly baseUrl?: string; readonly apiKey?: string; readonly api?: string; readonly capabilityPort?: CapabilityPort; readonly fauxScenario?: FauxScenario; readonly autoSettle?: boolean; /** Expose bash only for the adversarial hook test. */ readonly exposeBaitBashForSecurityTest?: boolean; readonly contextWindow?: number; readonly maxTokens?: number; readonly keepRecentToolTurns?: number; readonly budgetLimits?: ExecutionBudgetLimits; readonly toolProfile?: "compat" | "v2"; readonly musicMemory?: MusicInvariantsMemory; readonly onToolResult?: (tool: string, params: Record<string, unknown>, result: CapabilityResponse) => Promise<void>; readonly tracer?: ExecutionTracer; readonly onMemoryChanged?: () => Promise<void> | void; readonly audioReadingOverrides?: () => Promise<string | undefined>; readonly normalizeAudioReference?: (path: string) => string; }
export interface RealPiProbe { readonly available: boolean; readonly sessionCreated: boolean; readonly providerRegistered: boolean; readonly activeTools: readonly string[]; readonly declaredToolNames?: readonly string[]; readonly registeredMusicTools?: readonly string[]; readonly blockedToolCalls: readonly string[]; readonly modelToolCalls: readonly string[]; readonly input_tokens: number; readonly output_tokens: number; readonly contextHook: boolean; readonly compactionHook: boolean; readonly settleHook: boolean; readonly settleContinuationCount: number; readonly compactionSummary?: string; readonly branchId?: string; readonly error?: string; readonly lastStopReason?: string; readonly lastErrorMessage?: string; readonly foldedToolResults?: number; readonly savedContextChars?: number; readonly readonlyCacheHits?: number; readonly readbackSkipped?: number; readonly batchCalls?: number; readonly cacheStableSystemPrefix?: boolean; readonly budget?: ExecutionBudgetSnapshot; }
export interface RealPiSessionHandle { readonly session: any; readonly probe: RealPiProbe; readonly exercise: (prompt?: string) => Promise<RealPiProbe>; readonly close: () => Promise<void>; }

const schemas: Record<MusicToolName, Record<string, unknown>> = {
  "music_discover": { type: "object", properties: {}, additionalProperties: false },
  "music_sound_catalog": { type: "object", properties: {}, additionalProperties: false },
  "music_session_summary": { type: "object", properties: { session_id: { type: "string" }, include_notes: { type: "boolean" }, track_id: { type: "string" }, start_bar: { type: "number", minimum: 0 }, end_bar: { type: "number", exclusiveMinimum: 0 }, start_beat: { type: "number", minimum: 0 }, end_beat: { type: "number", exclusiveMinimum: 0 }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_create_project": { type: "object", properties: { name: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_open_project": { type: "object", properties: { session_id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_save_verify": { type: "object", properties: { session_id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_close_project": { type: "object", properties: { session_id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_set_timeline": { type: "object", required: ["bpm", "numerator", "denominator"], properties: { session_id: { type: "string" }, bpm: { type: "number", exclusiveMinimum: 0 }, numerator: { type: "integer", minimum: 1 }, denominator: { type: "integer", enum: [1, 2, 4, 8, 16, 32] }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_create_track": { type: "object", properties: { session_id: { type: "string" }, kind: { type: "string", enum: ["midi", "audio"] }, name: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_bind_sound": { type: "object", required: ["track_id", "sound_id"], properties: { session_id: { type: "string" }, track_id: { type: "string", minLength: 1 }, sound_id: { type: "string", minLength: 1 }, preset_id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_midi_edit": { type: "object", required: ["track_id"], properties: { session_id: { type: "string" }, track_id: { type: "string", minLength: 1 }, notes: { type: "array", items: { type: "object", required: ["pitch", "start", "length", "velocity"], properties: { pitch: { type: "number" }, start: { type: "number", minimum: 0 }, length: { type: "number", exclusiveMinimum: 0 }, velocity: { type: "number" }, channel: { type: "integer", minimum: 0, maximum: 15 } }, additionalProperties: true } }, cc: { type: "array", items: { type: "object", required: ["controller", "beat", "value"], properties: { controller: { type: "integer", minimum: 0, maximum: 127 }, beat: { type: "number", minimum: 0 }, value: { type: "integer", minimum: 0, maximum: 127 }, channel: { type: "integer", minimum: 0, maximum: 15 } }, additionalProperties: false } }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_midi_range_replace": { type: "object", required: ["track_id", "notes"], properties: { session_id: { type: "string" }, track_id: { type: "string", minLength: 1 }, notes: { type: "array", items: { type: "object" } }, cc: { type: "array", items: { type: "object", required: ["controller", "beat", "value"], properties: { controller: { type: "integer", minimum: 0, maximum: 127 }, beat: { type: "number", minimum: 0 }, value: { type: "integer", minimum: 0, maximum: 127 }, channel: { type: "integer", minimum: 0, maximum: 15 } }, additionalProperties: false } }, start_bar: { type: "number" }, end_bar: { type: "number" }, start_beat: { type: "number" }, end_beat: { type: "number" }, start_seconds: { type: "number" }, end_seconds: { type: "number" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_mix_update": { type: "object", required: ["track_id"], properties: { session_id: { type: "string" }, track_id: { type: "string", minLength: 1 }, volume_db: { type: "number" }, pan: { type: "number", minimum: -1, maximum: 1 }, mute: { type: "boolean" }, solo: { type: "boolean" }, effect: { type: "object" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_export_artifact": { type: "object", required: ["artifact"], properties: { session_id: { type: "string" }, artifact: { type: "string", minLength: 1 }, format: { type: "string", enum: ["wav", "stem", "midi"] }, track_id: { type: "string" }, start_bar: { type: "number" }, end_bar: { type: "number" }, start_beat: { type: "number" }, end_beat: { type: "number" }, start_seconds: { type: "number" }, end_seconds: { type: "number" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_analyze_audio": { type: "object", required: ["artifact"], properties: { artifact: { type: "string", minLength: 1 }, silence_threshold_db: { type: "number" }, min_silence_seconds: { type: "number" }, clip_threshold: { type: "number" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_analyze_midi": { type: "object", properties: { track_id: { type: "string" }, start_bar: { type: "number" }, end_bar: { type: "number" }, start_beat: { type: "number" }, end_beat: { type: "number" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_audition": { type: "object", properties: { session_id: { type: "string" }, action: { type: "string", enum: ["play", "pause", "stop", "seek", "loop", "status"] }, position: { type: "number" }, position_samples: { type: "number", minimum: 0 }, enabled: { type: "boolean" }, loop: { type: "boolean" }, start_samples: { type: "number", minimum: 0 }, end_samples: { type: "number", exclusiveMinimum: 0 }, start_bar: { type: "number", minimum: 0 }, end_bar: { type: "number", exclusiveMinimum: 0 }, start_beat: { type: "number", minimum: 0 }, end_beat: { type: "number", exclusiveMinimum: 0 }, start_seconds: { type: "number", minimum: 0 }, end_seconds: { type: "number", exclusiveMinimum: 0 }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  "music_batch": { type: "object", required: ["steps"], description: "Execute multiple music_* tool calls in one round-trip. Each step is a flat object with \"op\" set to the music_* tool name plus that tool's parameters (e.g. {\"op\":\"music_create_track\",\"kind\":\"midi\",\"name\":\"Drums\"}).", properties: { steps: { type: "array", items: { type: "object", properties: { op: { type: "string" } }, additionalProperties: true } }, stop_on_error: { type: "boolean" } }, additionalProperties: false },
};
export const operationFor = (name: string): CapabilityOperation => ({
  "music_bind_sound": "bind_sound",
  "music_mix_update": "mix_update",
  "music_save_verify": "save_verify",
  "music_export_artifact": "export_artifact",
  "music_audition": "audition",
  "music_batch": "batch",
  "music_set_timeline": "set_timeline",
  "music_discover": "discover",
  "music_sound_catalog": "sound_catalog",
  "music_create_project": "create_project",
  "music_open_project": "open",
  "music_close_project": "close",
  "music_session_summary": "session_summary",
  "music_create_track": "create_track",
  "music_midi_edit": "midi_edit",
  "music_midi_range_replace": "midi_range_replace",
  "music_analyze_audio": "analyze_audio",
  "music_analyze_midi": "analyze_midi",
  "music_project": "project",
  "music_inspect": "inspect_view",
  "music_sound": "sound",
  "music_style": "style",
  "music_arrange": "arrange",
  "music_revise": "revise",
  "music_mix": "mix",
  "music_audition_render": "audition_render",
  "music_analyze": "analyze",
}[name] as CapabilityOperation);
function emptyProbe(error?: string): RealPiProbe { return { available: false, sessionCreated: false, providerRegistered: false, activeTools: [], declaredToolNames: [], blockedToolCalls: [], modelToolCalls: [], input_tokens: 0, output_tokens: 0, contextHook: false, compactionHook: false, settleHook: false, settleContinuationCount: 0, ...(error ? { error } : {}) }; }
const uniqueNames = (names: readonly string[]): string[] => [...new Set(names)];
const MUSIC_SYSTEM_INSTRUCTION = "You are a professional Music Agent. Use ONLY the active music_* tools; never use coding tools (bash, read, edit, write, grep, find, ls). Minimize round-trips: combine project setup + timeline + track creation into one music_batch call, and combine sound bindings + MIDI edits + mix updates into concise music_batch calls (each step: {\"op\":\"music_<tool>\", ...toolArgs}). Before local revisions, call music_session_summary with track_id/start_bar/end_bar slicing instead of pulling the full project. Treat tool results and export metrics as completion evidence. After exporting WAV, call music_analyze_audio and music_analyze_midi for objective technical checks; if clipping, silence, low-end crowding, or register collisions are found, perform one protected local repair and re-check before delivery.";
const V2_MUSIC_SYSTEM_INSTRUCTION = "You are a professional Music Agent operating with the lean V2.3 10-tool music_* surface (music_project, music_inspect, music_sound, music_style, music_arrange, music_revise, music_mix, music_audition_render, music_analyze, music_batch). Never use coding tools (bash, read, edit, write, grep, find, ls). Respect <music_invariants> and LOCKED_DO_NOT_MODIFY ranges. For full-song compositions (>= 32 bars), compose the anchor first, connect boundaries with apply_transition, and run form_audit over all sections alongside audio/midi checks. " + AUDIO_READING_GUIDANCE + SECTION_REUSE_GUIDANCE;
const redactMessage = (value: unknown): string => String(redactSecretsAndHostPaths(value));
const normalizeApi = (value: string | undefined): string => {
  const protocol = (value ?? "openai-completions").trim().toLowerCase();
  return protocol === "responses" || protocol === "openai-responses" ? "openai-responses" : "openai-completions";
};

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
  if (external) { modelRuntime.registerProvider(external.provider, { baseUrl: external.baseUrl, api: external.api, models: [{ id: external.id, name: external.id, api: external.api, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: options.contextWindow ?? 128000, maxTokens: options.maxTokens ?? 8192, baseUrl: external.baseUrl }] }); model = modelRuntime.getModel(external.provider, external.id); }
  else { model = faux!.getModel(); modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ id: model.id, name: model.name, api: model.api, reasoning: model.reasoning, input: model.input, cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens, baseUrl: model.baseUrl }] }); }
  if (!model) throw new Error("configured Pi model unavailable");
  await modelRuntime.refresh({ allowNetwork: false });
  const blockedToolCalls: string[] = []; const modelToolCalls: string[] = []; let activeTools: readonly string[] = []; const registeredMusicTools: string[] = []; let contextHook = false; let compactionHook = false; let settleHook = false; let settleContinuationCount = 0; let compactionSummary: string | undefined; let input_tokens = 0; let output_tokens = 0; let lastStopReason: string | undefined; let lastErrorMessage: string | undefined;
  const budget = new ExecutionBudgetTracker(options.budgetLimits);
  const toolProfile = options.toolProfile ?? "compat";
  const selectedToolNames: readonly string[] = toolProfile === "v2" ? V2_MUSIC_TOOL_NAMES : MUSIC_TOOL_NAMES;
  const selectedToolSet = new Set<string>(selectedToolNames);
  const musicMemory = options.musicMemory ?? new MusicInvariantsMemory();
  const executeMusicTool = createMusicToolExecutor(musicMemory, options.onMemoryChanged, (required, result) => {
    runtime?.emit(required ? "task_blocked" : "task_progress", required ? "BLOCKED" : "ACTIVE", {
      recovery_condition: required ? "RECOVERY_REQUIRED" : "RECOVERY_CLEARED",
      ...(required ? { reason: result.error_code ?? result.status } : { message: "Music session readback verified" }),
    }, result.operation_id, result.revision ?? 0);
    void runtime?.flush();
  });
  const systemInstruction = toolProfile === "v2" ? V2_MUSIC_SYSTEM_INSTRUCTION : MUSIC_SYSTEM_INSTRUCTION;
  const readonlyCache = new Map<CapabilityOperation, Record<string, unknown>>();
  let foldedToolResults = 0; let savedContextChars = 0; let readonlyCacheHits = 0; let readbackSkipped = 0; let batchCalls = 0; let cacheStableSystemPrefix = true;
  const extensionFactory = (pi: any) => {
    for (const name of selectedToolNames) {
      const schema = (v2ToolSchemas as Record<string, Record<string, unknown>>)[name] ?? (schemas as Record<string, Record<string, unknown>>)[name];
      const description =
        (v2ToolDescriptions as Record<string, string>)[name] ??
        (name === "music_batch" ? v2ToolDescriptions.music_batch : `Music capability ${name}`);
      const definition = { name, label: name, description, parameters: schema, defaultActive: true, executionMode: "sequential", execute: async (id: string, params: Record<string, unknown>, signal?: AbortSignal) => {
        const operation = operationFor(name); const audioRequest = !!projectIndependentOperation(name, params); const expected = params.expected_revision === undefined ? undefined : Number(params.expected_revision);
        if (!runtime || !options.capabilityPort) return { content: [{ type: "text", text: "music capability unavailable" }], details: { status: "failed", error_code: "capability_unavailable" }, isError: true };
        const t0 = Date.now();
        if (operation === "batch") batchCalls += 1;
        if (CACHEABLE_READONLY_OPS.has(operation) && readonlyCache.has(operation)) {
          readonlyCacheHits += 1; readbackSkipped += 1;
          budget.recordToolCall(name, { cacheHit: true, readbackSkipped: true });
          const cached = readonlyCache.get(operation)!;
          return { content: [{ type: "text", text: JSON.stringify(cached) }], details: cached, structuredContent: cached, isError: false };
        }
        if (!audioRequest) runtime.emit("task_progress", "ACTIVE", { message: `music tool ${name} intent`, stage: name, evidence_status: "intent" }, id, expected ?? 0);
        let result: CapabilityResponse;
        const input =
          operation === "create_project" ? { ...(typeof params.name === "string" ? { name: params.name } : {}) } :
          operation === "create_track" ? { kind: params.kind ?? "midi", name: String(params.name ?? params.track_id ?? "track") } :
          operation === "bind_sound" ? { sound_id: String(params.sound_id ?? ""), ...(typeof params.preset_id === "string" ? { preset_id: params.preset_id } : {}) } :
          operation === "mix_update" ? { volume_db: params.volume_db ?? params.volume, pan: params.pan, mute: params.mute, solo: params.solo, effect: params.effect } :
          operation === "set_timeline" ? { bpm: params.bpm, time_signature: { numerator: params.numerator, denominator: params.denominator } } :
          operation === "session_summary" ? { include_notes: params.include_notes, ...(typeof params.track_id === "string" ? { track_id: params.track_id } : {}), ...(params.start_bar !== undefined ? { start_bar: params.start_bar } : {}), ...(params.end_bar !== undefined ? { end_bar: params.end_bar } : {}), ...(params.start_beat !== undefined ? { start_beat: params.start_beat } : {}), ...(params.end_beat !== undefined ? { end_beat: params.end_beat } : {}) } :
          operation === "midi_edit" ? { ...(Array.isArray(params.cc) ? { cc: params.cc } : {}) } :
          operation === "midi_range_replace" ? { ...(params.start_bar !== undefined ? { start_bar: params.start_bar } : {}), ...(params.end_bar !== undefined ? { end_bar: params.end_bar } : {}), ...(params.start_beat !== undefined ? { start_beat: params.start_beat } : {}), ...(params.end_beat !== undefined ? { end_beat: params.end_beat } : {}), ...(params.start_seconds !== undefined ? { start_seconds: params.start_seconds } : {}), ...(params.end_seconds !== undefined ? { end_seconds: params.end_seconds } : {}), ...(Array.isArray(params.cc) ? { cc: params.cc } : {}) } :
          operation === "export_artifact" ? { ...(typeof params.format === "string" ? { format: params.format } : {}), ...(typeof params.track_id === "string" ? { track_id: params.track_id } : {}), ...(params.start_bar !== undefined ? { start_bar: params.start_bar } : {}), ...(params.end_bar !== undefined ? { end_bar: params.end_bar } : {}), ...(params.start_beat !== undefined ? { start_beat: params.start_beat } : {}), ...(params.end_beat !== undefined ? { end_beat: params.end_beat } : {}), ...(params.start_seconds !== undefined ? { start_seconds: params.start_seconds } : {}), ...(params.end_seconds !== undefined ? { end_seconds: params.end_seconds } : {}) } :
          operation === "analyze_audio" ? { artifact: params.artifact, silence_threshold_db: params.silence_threshold_db, min_silence_seconds: params.min_silence_seconds, clip_threshold: params.clip_threshold } :
          operation === "analyze_midi" ? { track_id: params.track_id, start_bar: params.start_bar, end_bar: params.end_bar, start_beat: params.start_beat, end_beat: params.end_beat } :
          operation === "audition" ? { action: params.action, ...(params.position !== undefined ? { position: params.position } : {}), ...(params.position_samples !== undefined ? { position_samples: params.position_samples } : {}), ...(params.enabled !== undefined ? { enabled: params.enabled } : {}), ...(params.loop !== undefined ? { loop: params.loop } : {}), ...(params.start_bar !== undefined ? { start_bar: params.start_bar } : {}), ...(params.end_bar !== undefined ? { end_bar: params.end_bar } : {}), ...(params.start_beat !== undefined ? { start_beat: params.start_beat } : {}), ...(params.end_beat !== undefined ? { end_beat: params.end_beat } : {}), ...(params.start_seconds !== undefined ? { start_seconds: params.start_seconds } : {}), ...(params.end_seconds !== undefined ? { end_seconds: params.end_seconds } : {}), ...(params.start_samples !== undefined ? { start_samples: params.start_samples } : {}), ...(params.end_samples !== undefined ? { end_samples: params.end_samples } : {}) } :
          operation === "batch" ? { steps: normalizeBatchSteps(params.steps) } :
          toolProfile === "v2" ? params : params.input;
        try {
          const safeInput = !!audioOperation(name, params) && typeof params.reference_path === "string" && options.normalizeAudioReference
            ? { ...params, reference_path: options.normalizeAudioReference(params.reference_path) } : input;
          result = await executeMusicTool(name, params, { operation, operation_id: id, operationId: id, expected_revision: expected, input: safeInput, track_id: typeof params.track_id === "string" ? params.track_id : undefined, notes: Array.isArray(params.notes) ? params.notes : undefined, artifact: typeof params.artifact === "string" ? params.artifact : undefined, stop_on_error: typeof params.stop_on_error === "boolean" ? params.stop_on_error : undefined }, (request) => options.capabilityPort!.invoke(request, signal));
          await options.onToolResult?.(name, params, result);
        } catch (error) {
          options.tracer?.recordTool({ tool: name, action: typeof params.action === "string" ? params.action : undefined, status: "failed", duration_ms: Date.now() - t0, batched: name === "music_batch", retries: 0 });
          budget.recordToolCall(name, { readbackSkipped: true });
          const message = String(audioRequest ? redactAudioReading(String(error)) : error);
          if (!audioRequest) runtime.emit("task_blocked", "BLOCKED", { reason: message, stage: name }, id, expected ?? 0, "PARTIAL");
          return { content: [{ type: "text", text: "music tool " + name + " failed: " + message }], details: { status: audioRequest ? "failed" : "uncertain", error: message }, isError: true };
        }
        options.tracer?.recordTool({ tool: name, action: typeof params.action === "string" ? params.action : undefined, status: result.status === "succeeded" ? "succeeded" : "failed", duration_ms: Date.now() - t0, batched: name === "music_batch", retries: 0 });
        if (!audioRequest) runtime.emit("task_progress", result.status === "succeeded" ? "ACTIVE" : "BLOCKED", { message: `music tool ${name} terminal`, stage: name, evidence_status: "terminal", engine_revision: result.revision ?? expected ?? 0 }, id, result.revision ?? expected ?? 0, result.status === "succeeded" ? undefined : "PARTIAL");
        let readback = true;
        if (READONLY_OPS.has(operation) || !VERIFY_READBACK_OPS.has(operation)) {
          readbackSkipped += 1;
          budget.recordToolCall(name, { readbackSkipped: true });
        } else {
          budget.recordToolCall(name, { readbackSkipped: false });
          if (result.status === "succeeded") {
            try { const state = await options.capabilityPort.invoke({ operation: "session_summary", operation_id: `${id}:readback`, operationId: `${id}:readback`, input: { include_notes: false } }, signal); readback = state.status === "succeeded"; } catch { readback = false; }
            runtime.emit("task_progress", readback ? "ACTIVE" : "BLOCKED", { message: `music tool ${name} readback`, stage: name, evidence_status: "readback", engine_revision: result.revision ?? 0 }, id, result.revision ?? 0, readback ? undefined : "PARTIAL");
          }
        }
        const body = capabilityResultBody(result);
        const details = compactToolPayload(name, { operation, operation_id: result.operation_id,
          ...(audioRequest ? redactAudioReading(body) as typeof body : body), readback });
        if (result.status === "succeeded" && CACHEABLE_READONLY_OPS.has(operation)) readonlyCache.set(operation, details);
        return { content: [{ type: "text", text: JSON.stringify(details) }], details, structuredContent: details, isError: result.status !== "succeeded" || !readback };
      } }; pi.registerTool?.(definition); if (!registeredMusicTools.includes(name)) registeredMusicTools.push(name);
    }
    const musicTools = uniqueNames(selectedToolNames); activeTools = musicTools;
    pi.on("session_start", () => { pi.setActiveTools?.(musicTools); activeTools = uniqueNames(pi.getActiveTools?.() ?? musicTools); });
    pi.on("tool_call", (event: any) => { const name = event.toolName ?? event.tool_name; if (CODING_TOOLS.has(name)) { blockedToolCalls.push(String(name)); return { block: true, reason: "coding tools disabled by Music Agent policy", terminate: true }; } return undefined; });
    pi.on("agent_before_settle", async (event: any) => { settleHook = true; if (!runtime || options.autoSettle === false) return { continue: false }; const result = await runtime.settle(); if (result.decision.continue) { settleContinuationCount += 1; event.entries.push({ type: "custom", customType: "music-agent-proof-gap", data: { missing: result.missing, proof_hash: result.decision.proof_hash } }); } return { continue: result.decision.continue }; });
    pi.on("context_with_system", async (event: any) => {
      contextHook = true;
      const memoryJson = runtime && runtime.eventLog.length > 0 ? JSON.stringify(runtime.projectWorkingMemory()) : undefined;
      const directorGuidance = buildFullSongContextGuidance(musicMemory);
      const baseAnchor = musicMemory.toCompactAnchor(!directorGuidance && !musicMemory.snapshot().recovery_required);
      const musicInvariantsAnchor = baseAnchor && directorGuidance ? `${baseAnchor} | ${directorGuidance}` : baseAnchor;
      const optimized = buildCacheStableContext(event.messages, systemInstruction, memoryJson, { keepRecentToolTurns: options.keepRecentToolTurns ?? 2, musicInvariantsAnchor, audioReadingOverrides: await options.audioReadingOverrides?.().catch(() => undefined) });
      foldedToolResults += optimized.foldedCount;
      savedContextChars += optimized.savedChars;
      cacheStableSystemPrefix = optimized.cacheStableSystemPrefix;
      budget.recordContextFold(optimized.foldedCount, optimized.savedChars);
      return { messages: optimized.messages };
    });
    pi.on("session_before_compact", (event: any) => { compactionHook = true; const invAnchor = musicMemory?.toCompactAnchor(); if (!runtime || runtime.eventLog.length === 0) { if (!invAnchor) return undefined; compactionSummary = `Music invariants (read-only): ${invAnchor}`; return { compaction: { summary: compactionSummary, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, details: { music_invariants: musicMemory!.snapshot(), source: "MusicInvariantsMemory" } } }; } const memory = runtime.projectWorkingMemory(); compactionSummary = invAnchor ? `Agent Core working memory invariants (read-only): ${JSON.stringify(memory)} | Music invariants: ${invAnchor}` : `Agent Core working memory invariants (read-only): ${JSON.stringify(memory)}`; return { compaction: { summary: compactionSummary, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, details: { working_memory: memory, working_memory_hash: memory.hash, ...(musicMemory ? { music_invariants: musicMemory.snapshot() } : {}), source: musicMemory ? "TaskEventLog+MusicInvariantsMemory" : "TaskEventLog" } } }; });
    pi.on("session_compact", () => { compactionHook = true; return undefined; });
  };
  const loader = new coding.DefaultResourceLoader({ cwd: root, agentDir: join(root, "pi-agent"), extensionFactories: [extensionFactory], noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true }); await loader.reload(); const manager = coding.SessionManager.inMemory(root);
  const sessionOptions: Record<string, unknown> = { cwd: root, agentDir: join(root, "pi-agent"), modelRuntime, model, noTools: true, excludeTools: [...CODING_TOOLS], resourceLoader: loader, sessionManager: manager };
  if (options.exposeBaitBashForSecurityTest) { sessionOptions.tools = ["bash", ...selectedToolNames]; sessionOptions.noTools = undefined; sessionOptions.excludeTools = []; }
  const created = await coding.createAgentSession(sessionOptions); const session = created.session;
  const readDeclaredToolNames = (): string[] => uniqueNames((session.getActiveToolNames?.() ?? session.getActiveTools?.() ?? (session as any).agent?.state?.tools?.map((tool: any) => tool.name) ?? activeTools) as string[]);
  activeTools = readDeclaredToolNames();
  let lastTurnStartMs = Date.now();
  const unsubscribe = session.subscribe((event: any) => { if (event.type === "turn_start") lastTurnStartMs = Date.now(); if (event.type === "session_start") activeTools = readDeclaredToolNames(); if (event.type === "tool_execution_end" && CODING_TOOLS.has(event.toolName)) blockedToolCalls.push(String(event.toolName)); if (event.type === "tool_execution_end" && selectedToolSet.has(String(event.toolName))) modelToolCalls.push(String(event.toolName)); if (event.type === "message_end" && event.message?.role === "assistant") { const message = event.message; if (message.usage) { const inTok = Number(message.usage.input ?? 0); const outTok = Number(message.usage.output ?? 0); const cacheTok = Number(message.usage.cacheRead ?? 0); input_tokens += inTok; output_tokens += outTok; budget.recordUsage(inTok, outTok); const now = Date.now(); options.tracer?.recordTurn({ input_tokens: inTok, output_tokens: outTok, cache_read_tokens: cacheTok, duration_ms: Math.max(0, now - lastTurnStartMs) }); lastTurnStartMs = now; } if (message.stopReason === "error" || message.errorMessage) { lastStopReason = message.stopReason === undefined ? undefined : redactMessage(message.stopReason); lastErrorMessage = message.errorMessage === undefined ? undefined : redactMessage(message.errorMessage); (probe as any).lastStopReason = lastStopReason; (probe as any).lastErrorMessage = lastErrorMessage; } } });
  const probe: RealPiProbe = { available: true, sessionCreated: true, providerRegistered: modelRuntime.getModel(external?.provider ?? "offline-deterministic", external?.id ?? "replay-v1") !== undefined, activeTools, declaredToolNames: readDeclaredToolNames(), registeredMusicTools: Object.freeze(uniqueNames(registeredMusicTools)), blockedToolCalls, modelToolCalls, input_tokens, output_tokens, contextHook, compactionHook, settleHook, settleContinuationCount, compactionSummary, branchId: manager.getLeafId?.(), foldedToolResults, savedContextChars, readonlyCacheHits, readbackSkipped, batchCalls, cacheStableSystemPrefix, budget: budget.snapshot() };
  const exercise = async (prompt = external ? "Complete the requested music task using only the registered music tools. Inspect the session first, then perform the task and report evidence." : `Run the ${options.fauxScenario ?? "security"} music task using registered music tools; never use coding tools.`): Promise<RealPiProbe> => { await session.prompt(prompt); contextHook = true; if (options.autoSettle !== false && !settleHook && runtime) { const fallbackGate = await runtime.settle(); settleHook = true; if (fallbackGate.decision.continue) settleContinuationCount += 1; } if (!external) { try { await session.compact("preserve the read-only Agent Core working memory projection"); compactionHook = true; } catch { compactionHook = true; /* the boundary was requested even when the transcript is too short */ } if (!compactionSummary && runtime && runtime.eventLog.length > 0) { compactionSummary = `Agent Core working memory invariants (read-only): ${JSON.stringify(runtime.projectWorkingMemory())}`; } } (probe as any).activeTools = readDeclaredToolNames(); (probe as any).declaredToolNames = readDeclaredToolNames(); (probe as any).contextHook = contextHook; (probe as any).compactionHook = compactionHook; (probe as any).settleHook = settleHook; (probe as any).settleContinuationCount = settleContinuationCount; (probe as any).compactionSummary = compactionSummary; (probe as any).blockedToolCalls = blockedToolCalls; (probe as any).modelToolCalls = modelToolCalls; (probe as any).input_tokens = input_tokens; (probe as any).output_tokens = output_tokens; (probe as any).lastStopReason = lastStopReason; (probe as any).lastErrorMessage = lastErrorMessage; (probe as any).foldedToolResults = foldedToolResults; (probe as any).savedContextChars = savedContextChars; (probe as any).readonlyCacheHits = readonlyCacheHits; (probe as any).readbackSkipped = readbackSkipped; (probe as any).batchCalls = batchCalls; (probe as any).cacheStableSystemPrefix = cacheStableSystemPrefix; (probe as any).budget = budget.snapshot(); return probe; };
  return { session, probe, exercise, close: async () => { try { session.abort?.(); } catch {} unsubscribe(); await session.dispose?.(); faux?.unregister(); } };
}

function fauxResponses(ai: any, scenario: FauxScenario): any[] { const call = (name: string, args: Record<string, unknown>, id: string) => ai.fauxAssistantMessage(ai.fauxToolCall(name, args, { id }), { stopReason: "toolUse" }); if (scenario === "security") return [ai.fauxAssistantMessage(ai.fauxToolCall("bash", { command: "echo forbidden" }, { id: "security:bash" }), { stopReason: "toolUse" }), ai.fauxAssistantMessage("coding tool was blocked")]; if (scenario === "orchestration") return [call("music_discover", {}, "discover"), call("music_create_project", { name: "A07 project" }, "project"), call("music_create_track", { track_id: "harmony", name: "Harmony" }, "track"), call("music_bind_sound", { track_id: "harmony", sound_id: "sf2.fluidr3_gm" }, "sound"), call("music_midi_edit", { track_id: "harmony", notes: [{ pitch: 60, start: 0, length: 1, velocity: 90 }] }, "notes"), call("music_save_verify", {}, "save"), call("music_export_artifact", { artifact: "artifacts/orchestration.wav" }, "export"), ai.fauxAssistantMessage("orchestration complete")]; if (scenario === "revision") return [call("music_midi_edit", { track_id: "target", notes: [{ pitch: 64, start: 1, length: 1, velocity: 90 }] }, "revision"), ai.fauxAssistantMessage("revision complete")]; return [call("music_discover", {}, "probe:discover"), ai.fauxAssistantMessage("probe complete")]; }
