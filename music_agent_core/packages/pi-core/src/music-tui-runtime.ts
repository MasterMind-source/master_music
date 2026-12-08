import { audioOperation, projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CapabilityPort, CapabilityOperation, CapabilityRequest, CapabilityResponse } from "../../integration-port/src/index.ts";
import { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import { scanWorkbenchRecovery } from "../../runtime-core/src/pi-tui.ts";
import { assertIsolatedPath, redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import type { IsolatedPreferenceStore } from "../../runtime-core/src/preferences.ts";
import type { ExecutionTracer } from "../../runtime-core/src/trace.ts";
import { type ModelRouter, withExponentialBackoff } from "../../runtime-core/src/resilience.ts";
import { activeGlueRoles, defaultMelodyDirective, MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { activeArrangerOf, discoverArrangers, GENERIC_ARRANGER, resolveArrangementStrategy } from "../../music-domain/src/full-song-orchestrator.ts";
import { SECTION_REUSE_GUIDANCE } from "../../music-domain/src/section-planner.ts";
import { AudioReadingStore } from "../../runtime-core/src/audio-reading-store.ts";
import { normalizeAudioPathsInPrompt, redactAudioReading, toAuthorizedAudioRef } from "../../runtime-core/src/audio-reference.ts";
import type { LocalAudioPlayer } from "../../runtime-core/src/local-player.ts";
import type { WorkbenchStateStore } from "../../runtime-core/src/workbench-state.ts";
import { AUDIO_READING_GUIDANCE, WORKBENCH_COMMANDS, WorkbenchCommands, type Summary, type WorkbenchNotify } from "./workbench-commands.ts";
import { buildCacheStableContext, compactToolPayload, normalizeBatchSteps } from "./context-optimizer.ts";
import { loadIsolatedPi, MUSIC_TOOL_NAMES } from "./real-pi.ts";
import { APP_NAME, renderMasterMusicHeader, type MasterMusicHeaderInfo } from "./branding.ts";
import { discoverHqPacks } from "./hq-packs.ts";
import {
  V2_MUSIC_TOOL_NAMES,
  v2ToolDescriptions,
  v2ToolSchemas,
  buildFullSongContextGuidance,
  checkLockedScopeViolation,
  capabilityResultBody,
  createMusicToolExecutor,
  isReadOnlyMusicTool,
} from "./v2-tools-contract.ts";

export { V2_MUSIC_TOOL_NAMES, v2ToolSchemas, v2ToolDescriptions, checkLockedScopeViolation };

const CODING_TOOLS = new Set(["bash", "read", "edit", "write", "grep", "find", "ls"]);

const MUSIC_SYSTEM_INSTRUCTION =
  `You are a professional Music Agent inside the isolated ${APP_NAME} workbench. ` +
  "Use ONLY the registered music_* tools to discover capabilities/styles/sounds dynamically (never hardcode genre rules when music_style is available), compose, arrange, mix, save/verify, export WAV/MIDI/stem artifacts, and control audition. " +
  "Respect <music_invariants> (key, BPM, active style, checkpoints, and LOCKED_DO_NOT_MODIFY ranges). " +
  "Discover V3.1 arrangement_presets with music_style(action=seam_list) and prefer an appropriate dedicated preset for full arrangements. " +
  "Prefer the V3.2 soundbox_mix_profile v32_glued for the default mix. On Lite, check the mounted HQ Sound Pack and prefer its role bindings when appropriate. " +
  "Prefer music_batch to reduce round-trips. Never attempt coding or shell tools. Report factual tool results and artifact paths clearly. " +
  "Check music_analyze(mode=audio_transcribe, list_providers_only=true) for mounted AMT engines. Use available basic_pitch_onnx for solos and demucs_basic_pitch for full mixes; never assume external models are installed. " +
  AUDIO_READING_GUIDANCE + SECTION_REUSE_GUIDANCE;

export interface WwProfile {
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly api: "openai-responses" | "openai-completions";
}

export async function parseWwEnvFile(envPath: string): Promise<WwProfile | undefined> {
  if (!existsSync(envPath)) return undefined;
  const raw = await readFile(envPath, "utf8");
  const values: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/u)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (m) values[m[1]!] = m[2]!.replace(/^['"]|['"]$/gu, "");
  }
  if (!values.API_KEY || !values.API_BASE_URL || !values.API_MODEL) return undefined;
  const protocol = (values.API_PROTOCOL ?? "openai-completions").trim().toLowerCase();
  return {
    providerId: values.API_PROVIDER ?? "ww",
    modelId: values.API_MODEL,
    baseUrl: new URL(values.API_BASE_URL).toString().replace(/\/$/u, ""),
    apiKey: values.API_KEY,
    api: protocol === "responses" || protocol === "openai-responses" ? "openai-responses" : "openai-completions",
  };
}

export interface PiMusicInteractiveOptions {
  readonly isolationRoot: string;
  readonly taskId: string;
  readonly mode: "offline" | "mcp";
  readonly backend: "dummy" | "jack";
  readonly fallbackNotice?: string;
  readonly runtime: RuntimeEngine;
  readonly capabilityPort?: CapabilityPort;
  readonly wwProfile?: WwProfile;
  readonly terminal?: unknown;
  readonly tuiMode?: "main-screen" | "alt-screen";
  readonly initialMessage?: string;
  readonly toolProfile?: "compat" | "v2";
  readonly musicMemory?: MusicInvariantsMemory;
  readonly preferences?: IsolatedPreferenceStore;
  readonly tracer?: ExecutionTracer;
  readonly modelRouter?: ModelRouter;
  readonly persistSession?: boolean;
  readonly engineKind?: "lite" | "ardour";
  readonly mcpWorkspace?: string;
  readonly allowedAudioDirs?: readonly string[];
  readonly hqPacksRoot?: string;
  readonly workbenchStateStore?: WorkbenchStateStore;
  readonly localPlayer?: LocalAudioPlayer;
  readonly workbenchesRoot?: string;
  readonly resumedSummary?: Summary;
  readonly startupWarning?: string;
  readonly onMemoryChanged?: () => Promise<void> | void;
  readonly onShutdown?: () => Promise<void> | void;
}

export interface PiMusicInteractiveHandle {
  readonly runtimeHost: any;
  readonly interactiveMode: any;
  readonly registeredCommands: readonly string[];
  readonly activeTools: readonly string[];
  readonly close: () => Promise<void>;
}

const toolSchemas: Record<(typeof MUSIC_TOOL_NAMES)[number], Record<string, unknown>> = {
  music_discover: { type: "object", properties: {}, additionalProperties: false },
  music_sound_catalog: { type: "object", properties: {}, additionalProperties: false },
  music_session_summary: { type: "object", properties: { session_id: { type: "string" }, include_notes: { type: "boolean" }, track_id: { type: "string" }, start_bar: { type: "number", minimum: 0 }, end_bar: { type: "number", exclusiveMinimum: 0 }, start_beat: { type: "number", minimum: 0 }, end_beat: { type: "number", exclusiveMinimum: 0 }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_create_project: { type: "object", properties: { name: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_open_project: { type: "object", properties: { session_id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_save_verify: { type: "object", properties: { session_id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_close_project: { type: "object", properties: { session_id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_set_timeline: { type: "object", required: ["bpm", "numerator", "denominator"], properties: { session_id: { type: "string" }, bpm: { type: "number", exclusiveMinimum: 0 }, numerator: { type: "integer", minimum: 1 }, denominator: { type: "integer", enum: [1, 2, 4, 8, 16, 32] }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_create_track: { type: "object", properties: { session_id: { type: "string" }, kind: { type: "string", enum: ["midi", "audio"] }, name: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_bind_sound: { type: "object", required: ["track_id", "sound_id"], properties: { session_id: { type: "string" }, track_id: { type: "string", minLength: 1 }, sound_id: { type: "string", minLength: 1 }, preset_id: { type: "string" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_midi_edit: { type: "object", required: ["track_id"], properties: { session_id: { type: "string" }, track_id: { type: "string", minLength: 1 }, notes: { type: "array", items: { type: "object" } }, cc: { type: "array", items: { type: "object" } }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_midi_range_replace: { type: "object", required: ["track_id", "notes"], properties: { session_id: { type: "string" }, track_id: { type: "string", minLength: 1 }, notes: { type: "array", items: { type: "object" } }, cc: { type: "array", items: { type: "object" } }, start_bar: { type: "number" }, end_bar: { type: "number" }, start_beat: { type: "number" }, end_beat: { type: "number" }, start_seconds: { type: "number" }, end_seconds: { type: "number" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_mix_update: { type: "object", required: ["track_id"], properties: { session_id: { type: "string" }, track_id: { type: "string", minLength: 1 }, volume_db: { type: "number" }, pan: { type: "number", minimum: -1, maximum: 1 }, mute: { type: "boolean" }, solo: { type: "boolean" }, effect: { type: "object" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_export_artifact: { type: "object", required: ["artifact"], properties: { session_id: { type: "string" }, artifact: { type: "string", minLength: 1 }, format: { type: "string", enum: ["wav", "stem", "midi"] }, track_id: { type: "string" }, start_bar: { type: "number" }, end_bar: { type: "number" }, start_beat: { type: "number" }, end_beat: { type: "number" }, start_seconds: { type: "number" }, end_seconds: { type: "number" }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_audition: { type: "object", properties: { session_id: { type: "string" }, action: { type: "string", enum: ["play", "pause", "stop", "seek", "loop", "status"] }, position: { type: "number" }, position_samples: { type: "number", minimum: 0 }, enabled: { type: "boolean" }, loop: { type: "boolean" }, start_samples: { type: "number", minimum: 0 }, end_samples: { type: "number", exclusiveMinimum: 0 }, start_bar: { type: "number", minimum: 0 }, end_bar: { type: "number", exclusiveMinimum: 0 }, start_beat: { type: "number", minimum: 0 }, end_beat: { type: "number", exclusiveMinimum: 0 }, start_seconds: { type: "number", minimum: 0 }, end_seconds: { type: "number", exclusiveMinimum: 0 }, expected_revision: { type: "integer", minimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_analyze_audio: { type: "object", required: ["artifact"], properties: { session_id: { type: "string" }, artifact: { type: "string", minLength: 1 }, silence_threshold_db: { type: "number" }, min_silence_seconds: { type: "number", exclusiveMinimum: 0 }, clip_threshold: { type: "number", exclusiveMinimum: 0, maximum: 1 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_analyze_midi: { type: "object", properties: { session_id: { type: "string" }, track_id: { type: "string" }, start_bar: { type: "number", minimum: 0 }, end_bar: { type: "number", exclusiveMinimum: 0 }, start_beat: { type: "number", minimum: 0 }, end_beat: { type: "number", exclusiveMinimum: 0 }, operation_id: { type: "string" } }, additionalProperties: false },
  music_batch: { type: "object", required: ["steps"], properties: { steps: { type: "array", items: { type: "object" } }, stop_on_error: { type: "boolean" } }, additionalProperties: false },
};

const READONLY_RETRYABLE_OPS = new Set([
  "discover",
  "sound_catalog",
  "session_summary",
  "inspect_view",
  "analyze_audio",
  "analyze_midi",
]);

function isRetryableMusicToolOp(operation: string, params: Record<string, unknown>): boolean {
  if (operation === "analyze") return isReadOnlyMusicTool("music_analyze", params);
  if (READONLY_RETRYABLE_OPS.has(operation)) return true;
  const action = typeof params.action === "string" ? params.action : "";
  if (operation === "sound" && action !== "calibrate") return isReadOnlyMusicTool("music_sound", params);
  if (operation === "style" && ["list", "get", "blueprint", "arranger_list", "arranger_get"].includes(action)) return true;
  if (operation === "project" && action === "checkpoint_list") return true;
  return false;
}

const opMap: Record<string, string> = {
  music_discover: "discover",
  music_sound_catalog: "sound_catalog",
  music_session_summary: "session_summary",
  music_create_project: "create_project",
  music_open_project: "open",
  music_save_verify: "save_verify",
  music_close_project: "close",
  music_set_timeline: "set_timeline",
  music_create_track: "create_track",
  music_bind_sound: "bind_sound",
  music_midi_edit: "midi_edit",
  music_midi_range_replace: "midi_range_replace",
  music_mix_update: "mix_update",
  music_export_artifact: "export_artifact",
  music_audition: "audition",
  music_analyze_audio: "analyze_audio",
  music_analyze_midi: "analyze_midi",
  music_batch: "batch",
  music_project: "project",
  music_inspect: "inspect_view",
  music_sound: "sound",
  music_style: "style",
  music_arrange: "arrange",
  music_revise: "revise",
  music_mix: "mix",
  music_audition_render: "audition_render",
  music_analyze: "analyze",
};

/**
 * Mount the real isolated Pi v1.7.0 InteractiveMode with master_music tools,
 * slash commands, status widget, and strict pure-music / zero-host-Pi isolation.
 */
export async function createPiMusicInteractiveSession(options: PiMusicInteractiveOptions): Promise<PiMusicInteractiveHandle> {
  const root = resolve(options.isolationRoot);
  const agentDir = join(root, "pi-agent");
  const sessionsDir = join(root, "pi-sessions");
  const eventsDir = join(root, "events");
  const modules = await loadIsolatedPi(root);
  if (!modules) throw new Error(`${APP_NAME}: isolated Pi v1.7.0 build missing; run scripts/build.sh first`);
  const [coding, ai, auth] = modules;
  await mkdir(agentDir, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });

  const external = options.wwProfile;
  const faux = external
    ? undefined
    : ai.registerFauxProvider({
        provider: "offline-music-preview",
        models: [{ id: "offline-preview", reasoning: false, contextWindow: 32768, maxTokens: 4096 }],
      });
  if (faux) {
    faux.setResponses([
      ai.fauxAssistantMessage(
        `${APP_NAME} 当前使用离线预览模型。输入 /music-help 查看工作台命令。连接模型时使用 --ww-env 指定配置文件。`,
      ),
    ]);
  }

  const credentials = auth.AuthStorage.inMemory();
  await credentials.modify(external?.providerId ?? "offline-music-preview", async () => ({
    type: "api_key",
    key: external ? external.apiKey : "offline",
  }));

  const modelRuntime = await coding.ModelRuntime.create({
    credentials,
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: Boolean(external),
    refreshOnCreate: false,
  });

  let model: any;
  if (external) {
    const routedModels = options.modelRouter?.list().filter((m) => m.providerId === external.providerId) ?? [];
    const modelIds = new Set<string>([external.modelId, ...routedModels.map((m) => m.modelId)]);
    modelRuntime.registerProvider(external.providerId, {
      baseUrl: external.baseUrl,
      api: external.api,
      models: [...modelIds].map((id) => {
        const cfg = routedModels.find((m) => m.modelId === id);
        return {
          id,
          name: id,
          api: cfg?.api && cfg.api !== "offline-deterministic" ? cfg.api : external.api,
          reasoning: cfg?.reasoning ?? false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: cfg?.contextWindow ?? 128000,
          maxTokens: cfg?.maxTokens ?? 8192,
          baseUrl: cfg?.baseUrl ?? external.baseUrl,
        };
      }),
    });
    const activeRouted = options.modelRouter?.list().length ? options.modelRouter.getActive() : undefined;
    model =
      (activeRouted ? modelRuntime.getModel(activeRouted.providerId, activeRouted.modelId) : undefined) ??
      modelRuntime.getModel(external.providerId, external.modelId);
  } else {
    model = faux!.getModel();
    modelRuntime.registerProvider(model.provider, {
      baseUrl: model.baseUrl,
      api: model.api,
      models: [{
        id: model.id,
        name: model.name,
        api: model.api,
        reasoning: model.reasoning,
        input: model.input,
        cost: model.cost,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        baseUrl: model.baseUrl,
      }],
    });
  }

  const toolProfile = options.toolProfile ?? "compat";
  const selectedToolNames: readonly string[] = toolProfile === "v2" ? V2_MUSIC_TOOL_NAMES : MUSIC_TOOL_NAMES;
  const musicMemory = options.musicMemory ?? new MusicInvariantsMemory();
  const executeMusicTool = createMusicToolExecutor(musicMemory, options.onMemoryChanged, (required, result) => {
    options.runtime.emit(required ? "task_blocked" : "task_progress", required ? "BLOCKED" : "ACTIVE", {
      recovery_condition: required ? "RECOVERY_REQUIRED" : "RECOVERY_CLEARED",
      ...(required ? { reason: result.error_code ?? result.status } : { message: "Music session readback verified" }),
    }, result.operation_id, result.revision ?? 0);
    void options.runtime.flush();
  });
  const invokeCommand = async (name: string, operationId: string, input: Record<string, unknown>): Promise<CapabilityResponse> => {
    if (!options.capabilityPort) throw new Error("请以 --mode mcp 启动以使用工程工具");
    const result = await executeMusicTool(name, input, {
      operation: opMap[name] as CapabilityOperation, operation_id: operationId, input,
    }, (request) => options.capabilityPort!.invoke(request));
    if (result.status !== "succeeded") {
      const body = capabilityResultBody(result);
      throw new Error([body.error_code ?? result.status, body.recovery_condition, body.recovery_hint].filter(Boolean).join(" "));
    }
    return result;
  };

  let activeUiCtx: any;
  let headerTui: any;
  let localPackSummary = "none";
  const registeredCommands: string[] = [];

  const refreshLocalPackSummary = async () => {
    const packs = options.hqPacksRoot ? await discoverHqPacks(options.hqPacksRoot).catch(() => []) : [];
    localPackSummary = packs.length ? `${packs.length} HQ: ${packs.map((pack) => pack.name).join(", ")}` : "none";
  };

  const buildHeaderInfo = (): MasterMusicHeaderInfo => {
    const player = options.localPlayer?.status;
    return {
      taskId: options.taskId,
      engineKind,
      mode: options.mode,
      toolProfile,
      audioBackend: player?.backend ? `${player.backend} (${player.state})` : options.backend,
      packSummary: workbench.status.pack ?? localPackSummary,
      modelLabel: runtimeHost.session.model?.id ?? model?.id ?? "offline-preview",
    };
  };

  const refreshStatusUi = (ui?: any) => {
    const target = ui ?? activeUiCtx;
    if (!target) return;
    const inv = musicMemory.snapshot();
    const { playState, tracks, revision, pack } = workbench.status;
    target.setStatus?.("music", safeText(
      `♪ ${APP_NAME} ${options.taskId} | ${engineKind} | ${playState} | t=${tracks} r=${revision} | ${inv.active_style_id ?? "-"} | ${pack ?? "-"}`,
    ));
    target.setTitle?.(safeText(`${APP_NAME} — ${options.taskId}`));
    headerTui?.requestRender?.();
  };

  const recordExportedArtifact = (res: Record<string, unknown>): void => {
    let emitted = false;
    if (typeof res.artifact === "string" && res.artifact) {
      options.runtime.emit("artifact_ready", "ACTIVE", {
        artifact_id: res.artifact,
        relative_path: res.artifact,
        evidence_status: "technical_rendered",
        availability: "available",
        ...(typeof res.sha256 === "string" ? { sha256: res.sha256 } : {}),
      });
      emitted = true;
    }
    if (Array.isArray(res.stems)) {
      for (const stem of res.stems as Array<Record<string, unknown>>) {
        if (typeof stem?.artifact === "string" && stem.artifact) {
          options.runtime.emit("artifact_ready", "ACTIVE", {
            artifact_id: stem.artifact,
            relative_path: stem.artifact,
            evidence_status: "technical_rendered",
            availability: "available",
            ...(typeof stem.sha256 === "string" ? { sha256: stem.sha256 } : {}),
          });
          emitted = true;
        }
      }
    }
    if (emitted) {
      void options.runtime.flush();
      refreshStatusUi();
    }
  };

  const engineKind = options.engineKind ?? "ardour";
  const workbench = new WorkbenchCommands({
    taskId: options.taskId, engineKind, invoke: invokeCommand, memory: musicMemory,
    store: options.workbenchStateStore, initialState: await options.workbenchStateStore?.load(),
    resumedSummary: options.resumedSummary, player: options.localPlayer, workspace: options.mcpWorkspace,
    allowedAudioDirs: options.allowedAudioDirs, audioReadings: new AudioReadingStore(root, options.taskId),
    packsRoot: options.hqPacksRoot, workbenchesRoot: options.workbenchesRoot, onArtifact: recordExportedArtifact,
    transportTool: toolProfile === "compat" ? "music_audition" : "music_audition_render",
  });
  await refreshLocalPackSummary();
  const safeText = (text: string) => String(redactSecretsAndHostPaths(text));
  const uiNotify = (ctx: any): WorkbenchNotify => (message, level = "info") => ctx?.ui?.notify?.(safeText(message), level);
  let disposePlayerListener: (() => void) | undefined;
  let switchModel = Promise.resolve();
  const builtinCommandOverrides = new Map<string, any>();

  const musicExtensionFactory = (pi: any) => {
    // 1. Register selected music_* MCP tools (10 lean V2.1 tools in v2 profile, 18 legacy in compat)
    for (const name of selectedToolNames) {
      const operation = opMap[name] as any;
      const schema = (v2ToolSchemas as Record<string, Record<string, unknown>>)[name] ?? (toolSchemas as Record<string, Record<string, unknown>>)[name];
      const description =
        (v2ToolDescriptions as Record<string, string>)[name] ??
        (name === "music_batch"
          ? v2ToolDescriptions.music_batch
          : `Music capability ${name}`);
      pi.registerTool({
        name,
        label: name,
        description,
        parameters: schema,
        defaultActive: true,
        executionMode: "sequential",
        execute: async (id: string, params: Record<string, unknown>, signal?: AbortSignal, _onUpdate?: unknown, ctx?: any) => {
          if (ctx?.ui) activeUiCtx = ctx.ui;
          if (!options.capabilityPort) {
            return {
              content: [{ type: "text", text: "music capability unavailable (offline mode)" }],
              details: { status: "failed", error_code: "capability_unavailable" },
              isError: true,
            };
          }
          const audioRequest = !!projectIndependentOperation(name, params);
          const t0 = Date.now();
          const expected = params.expected_revision === undefined ? undefined : Number(params.expected_revision);
          const input =
            operation === "create_project" ? { ...(typeof params.name === "string" ? { name: params.name } : {}) } :
            operation === "create_track" ? { kind: params.kind ?? "midi", name: String(params.name ?? "track") } :
            operation === "bind_sound" ? { sound_id: String(params.sound_id ?? ""), ...(typeof params.preset_id === "string" ? { preset_id: params.preset_id } : {}) } :
            operation === "mix_update" ? { volume_db: params.volume_db, pan: params.pan, mute: params.mute, solo: params.solo, effect: params.effect } :
            operation === "set_timeline" ? { bpm: params.bpm, time_signature: { numerator: params.numerator, denominator: params.denominator } } :
            operation === "batch" ? { steps: normalizeBatchSteps(params.steps) } :
            params;
          if (!audioRequest) options.runtime.emit("task_progress", "ACTIVE", { message: `tool ${name} intent`, stage: name, evidence_status: "intent" }, id, expected ?? 0);
          let retries = 0;
          try {
            const safeInput = !!audioOperation(name, params) && typeof params.reference_path === "string" && options.mcpWorkspace
              ? { ...params, reference_path: toAuthorizedAudioRef(params.reference_path, options.allowedAudioDirs ?? [], options.mcpWorkspace) }
              : input;
            const result = await executeMusicTool(name, params, {
              operation,
              operation_id: id,
              operationId: id,
              expected_revision: expected,
              input: safeInput,
              track_id: typeof params.track_id === "string" ? params.track_id : undefined,
              notes: Array.isArray(params.notes) ? params.notes : undefined,
              artifact: typeof params.artifact === "string" ? params.artifact : undefined,
              stop_on_error: typeof params.stop_on_error === "boolean" ? params.stop_on_error : undefined,
            }, async (request) => {
              const invokeOnce = () => options.capabilityPort!.invoke(request, signal);
              if (audioRequest || !isReadOnlyMusicTool(name, params) || !isRetryableMusicToolOp(operation, params)) return invokeOnce();
              const r = await withExponentialBackoff(invokeOnce, {
                maxRetries: 2,
                baseDelayMs: 120,
                maxDelayMs: 600,
                signal,
              });
              retries = r.retries;
              return r.value;
            });
            await workbench.observe(name, params, result);
            options.tracer?.recordTool({
              tool: name,
              action: typeof params.action === "string" ? params.action : undefined,
              status: result.status === "succeeded" ? "succeeded" : "failed",
              duration_ms: Date.now() - t0,
              batched: name === "music_batch",
              retries,
            });
            if (!audioRequest) options.runtime.emit("task_progress", result.status === "succeeded" ? "ACTIVE" : "BLOCKED", { message: `tool ${name} ${result.status}`, stage: name, evidence_status: "terminal", engine_revision: result.revision ?? expected ?? 0 }, id, result.revision ?? expected ?? 0);
            void options.runtime.flush();
            refreshStatusUi(ctx?.ui);
            const body = capabilityResultBody(result);
            const safe = compactToolPayload(name, { operation, ...(audioRequest ? redactAudioReading(body) as typeof body : body) });
            if (result.error_code === "locked_scope_violation") ctx?.ui?.notify?.("已拦截对锁定区间的写入", "warning");
            return { content: [{ type: "text", text: JSON.stringify(safe) }], details: safe, isError: result.status !== "succeeded" };
          } catch (error) {
            options.tracer?.recordTool({
              tool: name,
              action: typeof params.action === "string" ? params.action : undefined,
              status: "failed",
              duration_ms: Date.now() - t0,
              batched: name === "music_batch",
              retries,
            });
            const msg = String(audioRequest ? redactAudioReading(String(error)) : redactSecretsAndHostPaths(String(error)));
            if (/edit_while_playing/iu.test(msg)) {
              ctx?.ui?.notify?.("播放中禁止修改工程：请先执行 /audition pause 或 /audition stop", "warning");
            }
            refreshStatusUi(ctx?.ui);
            return { content: [{ type: "text", text: `music tool ${name} failed: ${msg}` }], details: { status: "failed", error: msg }, isError: true };
          }
        },
      });
    }

    // 2. Hard pure-music policy guards (block coding tools + !bash escape)
    pi.on("session_start", (_event: any, ctx: any) => {
      activeUiCtx = ctx?.ui;
      pi.setActiveTools?.([...selectedToolNames]);
      ctx?.ui?.setHeader?.((tui: any, _theme: any) => {
        headerTui = tui;
        return {
          render: (width: number) => renderMasterMusicHeader(buildHeaderInfo(), width, { color: !process.env.NO_COLOR }),
          invalidate: () => {},
          dispose: () => { headerTui = undefined; },
        };
      });
      refreshStatusUi(ctx?.ui);
      if (options.fallbackNotice) ctx?.ui?.notify?.(options.fallbackNotice, "warning");
      // Pi handles its built-in /model and /export before it reaches extension commands.
      ctx?.ui?.setEditorComponent?.((tui: any, theme: any, keybindings: any) => {
        class WorkbenchEditor extends coding.CustomEditor {
          constructor() { super(tui, theme, keybindings); }
          handleInput(data: string): void {
            const submit = this.onSubmit;
            this.onSubmit = (text: string) => {
              const command = /^\/(model|export)(?:\s+(.*))?$/su.exec(text.trim());
              const override = command && builtinCommandOverrides.get(command[1]);
              if (!override) return submit?.(text);
              this.addToHistory(text);
              void override.handler(command[2] ?? "", ctx);
            };
            try { super.handleInput(data); }
            finally { this.onSubmit = submit; }
          }
        }
        return new WorkbenchEditor();
      });
      ctx?.ui?.addAutocompleteProvider?.((base: any) => ({
        triggerCharacters: base.triggerCharacters,
        getSuggestions: async (lines: string[], line: number, cursor: number, request: any) => {
          const match = /^\/(model|export)\s+(.*)$/u.exec(lines[line]?.slice(0, cursor) ?? "");
          const override = match && builtinCommandOverrides.get(match[1]);
          if (!override) return base.getSuggestions(lines, line, cursor, request);
          const prefix = match[2];
          const items = await override.getArgumentCompletions(prefix);
          return items.length ? { items, prefix } : null;
        },
        applyCompletion: base.applyCompletion.bind(base),
        shouldTriggerFileCompletion: base.shouldTriggerFileCompletion?.bind(base),
      }));
    });
    pi.on("model_select", () => refreshStatusUi());
    pi.on("session_shutdown", async () => {
      try { await options.localPlayer?.close(); }
      finally { await options.onShutdown?.(); }
    });
    pi.on("tool_call", (event: any) => {
      const name = event.toolName ?? event.tool_name;
      if (CODING_TOOLS.has(name)) return { block: true, reason: `coding tools disabled by ${APP_NAME} policy` };
      return undefined;
    });
    pi.on("user_bash", () => ({
      result: { output: `${APP_NAME} 隔离策略：已禁用宿主机 Shell 执行。`, exitCode: 1, cancelled: false, truncated: false },
    }));
    pi.on("input", (event: { text: string }) => {
      if (!options.mcpWorkspace) return;
      const text = normalizeAudioPathsInPrompt(event.text, options.allowedAudioDirs ?? [], options.mcpWorkspace);
      if (text !== event.text) return { action: "transform", text };
    });
    pi.on("context_with_system", async (event: any) => {
      const memoryJson = options.runtime.eventLog.length > 0 ? JSON.stringify(options.runtime.projectWorkingMemory()) : undefined;
      const directorGuidance = buildFullSongContextGuidance(musicMemory);
      const baseAnchor = musicMemory.toCompactAnchor(!directorGuidance && !musicMemory.snapshot().recovery_required);
      const musicInvariantsAnchor = directorGuidance ? `${baseAnchor} | ${directorGuidance}` : baseAnchor;
      const pack = workbench.status.pack;
      const instruction = pack ? MUSIC_SYSTEM_INSTRUCTION + " Active HQ Sound Pack: " + safeText(pack) + "." : MUSIC_SYSTEM_INSTRUCTION;
      const optimized = buildCacheStableContext(event.messages, instruction, memoryJson, {
        keepRecentToolTurns: 2,
        musicInvariantsAnchor,
        audioReadingOverrides: await workbench.readingOverridesContext().catch(() => undefined),
      });
      return { messages: optimized.messages };
    });
    pi.on("session_before_compact", (event: any) => {
      const invAnchor = musicMemory.toCompactAnchor();
      const invSnap = musicMemory.snapshot();
      if (options.runtime.eventLog.length === 0) {
        return {
          compaction: {
            summary: `Music invariants (read-only): ${invAnchor}`,
            firstKeptEntryId: event.preparation.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore,
            details: { music_invariants: invSnap, music_invariants_hash: invSnap.hash, source: "MusicInvariantsMemory" },
          },
        };
      }
      const memory = options.runtime.projectWorkingMemory();
      return {
        compaction: {
          summary: `Agent Core working memory invariants (read-only): ${JSON.stringify(memory)} | Music invariants: ${invAnchor}`,
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
          details: {
            working_memory: memory,
            working_memory_hash: memory.hash,
            music_invariants: invSnap,
            music_invariants_hash: invSnap.hash,
            source: "TaskEventLog+MusicInvariantsMemory",
          },
        },
      };
    });

    // 3. Native Pi /slash commands (appear in Pi's native autocomplete menu)
    const addCmd = (name: string, def: any) => {
      registeredCommands.push(name);
      if (name === "model" || name === "export") builtinCommandOverrides.set(name, def);
      pi.registerCommand(name, def);
    };

    for (const [name, description] of Object.entries(WORKBENCH_COMMANDS)) {
      const command = name as keyof typeof WORKBENCH_COMMANDS;
      addCmd(command, {
        description,
        getArgumentCompletions: (prefix: string) => workbench.completions(command, prefix),
        handler: async (args: string, ctx: any) => {
          activeUiCtx = ctx?.ui;
          await workbench.run(command, args, uiNotify(ctx));
          if (command === "pack") await refreshLocalPackSummary();
          refreshStatusUi();
        },
      });
    }

    addCmd("audition", {
      description: "试听控制 /audition play|pause|stop|status|seek|loop",
      getArgumentCompletions: (prefix: string) => ["play", "pause", "stop", "status", "seek", "loop", "loop off"]
        .filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        await workbench.audition(args, uiNotify(ctx));
        refreshStatusUi();
      },
    });

    addCmd("summary", {
      description: "查看当前工程摘要、风格和导出记录",
      handler: async (_args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const notify = uiNotify(ctx);
        if (!options.capabilityPort) {
          notify("任务 " + options.taskId + "（离线模式），事件数=" + options.runtime.eventLog.length);
          return;
        }
        try {
          const { tracks = [] } = await workbench.inspect();
          const status = workbench.status;
          const inv = musicMemory.snapshot();
          notify([
            "工程 " + (status.project ?? "-") + " | rev=" + status.revision + " | BPM=" + (status.bpm ?? "-"),
            "音轨(" + tracks.length + ") " + (tracks.map((track) => track.name ?? track.track_id).join("，") || "无"),
            "风格 " + (inv.active_style_id ?? "-") + " | 音源包 " + (status.pack ?? "-") + " | 锁定区间 " + inv.locked_scopes.length,
            "最新导出 " + (status.artifact ?? "-") + " | 快照 " + (inv.active_checkpoint_id ?? "-"),
          ].join("\n"));
        } catch (error) {
          notify(String(error), "warning");
        }
        refreshStatusUi();
      },
    });

    addCmd("feedback", {
      description: "记录锚定 WAV 版本的人工听感反馈: /feedback <artifact> <听感说明>",
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const [art, ...rest] = args.trim().split(/\s+/u).filter(Boolean);
        const text = rest.join(" ").trim();
        if (!art || !text) {
          ctx?.ui?.notify?.("用法: /feedback <artifact路径> <听感反馈>", "warning");
          return;
        }
        options.runtime.emit("task_progress", "ACTIVE", { feedback: { status: "submitted", artifact_id: art, text } }, `tui:feedback:${art}`, 0);
        musicMemory.addFeedback(art, text);
        await options.onMemoryChanged?.();
        await options.runtime.flush();
        ctx?.ui?.notify?.(`已记录对 ${art} 的听感反馈`, "info");
      },
    });

    addCmd("revise", {
      description: "基于当前工程发起受保护局部修订: /revise <修改要求>",
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const instruction = args.trim();
        if (!instruction) {
          ctx?.ui?.notify?.("用法: /revise <具体局部修订要求>", "warning");
          return;
        }
        options.runtime.steer(instruction);
        await options.runtime.flush();
        const promptText =
          toolProfile === "v2"
            ? `请基于当前工程执行受保护局部修订（优先使用 music_inspect(view="track_detail") 切片查询与 music_revise 执行受保护修改，严格遵守 <music_invariants> 锁定区间，修订后通过 music_project(action="save") 保存并通过 music_audition_render(action="export_wav") 导出新版本 WAV）：${instruction}`
            : `请基于当前工程执行受保护局部修订（优先使用 music_session_summary 切片查询与 music_midi_range_replace，保留未提及的音轨与小节，修订后保存并导出新版本 WAV）：${instruction}`;
        pi.sendUserMessage?.(promptText);
      },
    });

    addCmd("recover", {
      description: "扫描任务事件日志并检查崩溃恢复状态",
      handler: async (_args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const scan = await scanWorkbenchRecovery(eventsDir, options.taskId);
        ctx?.ui?.notify?.(`恢复扫描 task=${options.taskId}: status=${scan.status}${scan.reason ? ` (${scan.reason})` : ""}`, scan.requiresReadback ? "warning" : "info");
      },
    });

    addCmd("style", {
      description: "风格库管理 /style list | use <style_id> | learn <ref.mid> [save_as]",
      getArgumentCompletions: (prefix: string) => ["list", "use", "learn"].filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const [sub, ...rest] = args.trim().split(/\s+/u).filter(Boolean);
        const action = sub ?? "list";
        if (action === "use" && rest[0]) {
          musicMemory.setActiveStyle(rest[0]);
          refreshStatusUi(ctx?.ui);
          ctx?.ui?.notify?.(`已切换当前风格锚点为 ${rest[0]}`, "info");
          return;
        }
        if (!options.capabilityPort) {
          ctx?.ui?.notify?.(`离线模式: 当前风格=${musicMemory.snapshot().active_style_id ?? "未设定"}`, "info");
          return;
        }
        try {
          if (action === "learn" && rest[0]) {
            const res = await invokeCommand("music_style", `tui:style:learn:${Date.now()}`, {
              action: "learn_midi", reference_paths: [rest[0]], ...(rest[1] ? { save_as: rest[1] } : {}),
            });
            const body = (res.result ?? {}) as Record<string, any>;
            const sid = body.profile?.style_id;
            if (sid) musicMemory.setActiveStyle(sid);
            refreshStatusUi(ctx?.ui);
            ctx?.ui?.notify?.(`已学习风格 ${sid ?? "-"} (BPM=${body.measured_facts?.bpms?.[0] ?? "-"}, key=${body.measured_facts?.estimated_key ?? "-"})`, "info");
            return;
          }
          const res = await invokeCommand("music_style", `tui:style:list:${Date.now()}`, { action: "list" });
          const styles = Array.isArray((res.result as any)?.styles) ? (res.result as any).styles : [];
          const seams = await invokeCommand("music_style", `tui:style:seams:${Date.now()}`, { action: "seam_list" });
          const presets = (seams.result as { arrangement_presets?: Array<{ preset_id: string }> })?.arrangement_presets ?? [];
          uiNotify(ctx)(`可用风格(${styles.length}) ${styles.map((s: any) => s.style_id).join(", ")}\nV3.1 编曲预设(${presets.length}) ${presets.map((preset) => preset.preset_id).join(", ")}`);
        } catch (error) {
          ctx?.ui?.notify?.(`风格操作失败: ${String(redactSecretsAndHostPaths(String(error))).slice(0, 140)}`, "warning");
        }
      },
    });

    addCmd("checkpoint", {
      description: "工程快照管理: /checkpoint save [label] | list | restore <id>",
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const [sub, ...rest] = args.trim().split(/\s+/u).filter(Boolean);
        const action = sub ?? "list";
        if (!options.capabilityPort) {
          ctx?.ui?.notify?.(`离线模式快照: ${musicMemory.snapshot().checkpoints.join(", ") || "无"}`, "info");
          return;
        }
        try {
          if (action === "save") {
            const label = rest.join(" ").trim() || undefined;
            const res = await invokeCommand("music_project", `tui:ckpt:save:${Date.now()}`, { action: "checkpoint_save", ...(label ? { label } : {}) });
            const ckId = (res.result as any)?.checkpoint_id;
            refreshStatusUi(ctx?.ui);
            ctx?.ui?.notify?.(`已保存快照 ${ckId ?? "-"}`, "info");
          } else if (action === "restore" && rest[0]) {
            await invokeCommand("music_project", `tui:ckpt:restore:${Date.now()}`, { action: "checkpoint_restore", checkpoint_id: rest[0] });
            refreshStatusUi(ctx?.ui);
            ctx?.ui?.notify?.(`已恢复快照 ${rest[0]}`, "info");
          } else {
            const res = await invokeCommand("music_project", `tui:ckpt:list:${Date.now()}`, { action: "checkpoint_list" });
            const list = Array.isArray((res.result as any)?.checkpoints) ? (res.result as any).checkpoints : [];
            ctx?.ui?.notify?.(`快照(${list.length}): ${list.map((c: any) => `${c.checkpoint_id}(${c.label})`).join(", ") || "无"}`, "info");
          }
        } catch (error) {
          ctx?.ui?.notify?.(`快照操作失败: ${String(redactSecretsAndHostPaths(String(error))).slice(0, 140)}`, "warning");
        }
      },
    });

    addCmd("ab", {
      description: "A/B 零件拼装: /ab <checkpoint_id> <track_id> [start_bar end_bar]",
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const [ckptId, trackId, sb, eb] = args.trim().split(/\s+/u).filter(Boolean);
        if (!ckptId || !trackId) {
          ctx?.ui?.notify?.("用法: /ab <checkpoint_id> <track_id> [start_bar end_bar]", "warning");
          return;
        }
        if (!options.capabilityPort) {
          ctx?.ui?.notify?.("离线模式无法执行 A/B 拼装", "warning");
          return;
        }
        try {
          const res = await invokeCommand("music_project", `tui:ab:${Date.now()}`, {
              action: "cherry_pick",
              checkpoint_id: ckptId,
              track_id: trackId,
              ...(sb !== undefined && eb !== undefined ? { start_bar: Number(sb), end_bar: Number(eb) } : {}),
          });
          const body = (res.result ?? {}) as Record<string, any>;
          ctx?.ui?.notify?.(`A/B 拼装完成: copied=${body.copied_notes ?? 0} notes, protection_passed=${String(body.protection_passed)}`, "info");
        } catch (error) {
          ctx?.ui?.notify?.(`A/B 拼装失败: ${String(redactSecretsAndHostPaths(String(error))).slice(0, 140)}`, "error");
        }
      },
    });

    addCmd("arranger", {
      description: "查看或切换编排器 /arranger [list | use <id> [augment|delegate_stage] | generic]",
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const [action = "list", id, mode, ...extra] = args.trim().split(/\s+/u).filter(Boolean);
        const discovery = options.capabilityPort ? { invoke: (request: CapabilityRequest) =>
          invokeCommand("music_style", request.operation_id ?? "", request.input as Record<string, unknown>) } : undefined;
        const notify = (message: string, level = "info") => ctx?.ui?.notify?.(message, level);
        const blocked = () => notify("恢复门开启或有未完成写入，暂不能切换编排器。", "warning");
        try {
          if (action === "list" && !id) {
            const current = musicMemory.snapshot().active_arranger ?? GENERIC_ARRANGER;
            const available = await discoverArrangers(discovery);
            const entries = available.map((arranger) => {
              const source = arranger.source === "learned_midi" ? "learned" : arranger.source ?? "unknown";
              return `${arranger.arranger_id} (${arranger.supported_modes.join("/")}, source=${source}, glue_roles=${activeGlueRoles(arranger).join("/")})`;
            });
            notify(`当前编排器 ${current.arranger_id} (${current.mode}) | 专项包 ${entries.join(", ") || "无"}`);
            return;
          }
          const use = action === "use" && id && !extra.length && (mode === undefined || mode === "augment" || mode === "delegate_stage");
          if ((action !== "generic" || id) && !use) {
            notify("用法 /arranger list | use <id> [augment|delegate_stage] | generic", "warning");
            return;
          }
          if (!executeMusicTool.canSwitchArranger()) return blocked();
          const active = action === "generic" ? GENERIC_ARRANGER :
            activeArrangerOf(await resolveArrangementStrategy(discovery, { arranger_id: id, mode: mode as "augment" | "delegate_stage" | undefined }));
          if (action === "use" && active.mode === "generic") {
            notify(`编排器或模式不可用 ${id}${mode ? ` (${mode})` : ""}`, "warning");
            return;
          }
          if (!await executeMusicTool.switchArranger(active)) return blocked();
          notify(`已切换编排器 ${active.arranger_id} (${active.mode}, glue_roles=${activeGlueRoles(active).join("/")})`);
        } catch (error) {
          notify(`编排器操作失败 ${String(redactSecretsAndHostPaths(String(error))).slice(0, 140)}`, "warning");
        }
      },
    });

    addCmd("form", {
      description: "只读查看当前整曲曲式结构、段落状态与核心动机: /form",
      handler: async (_args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const snap = musicMemory.snapshot();
        const arranger = snap.active_arranger ?? GENERIC_ARRANGER;
        const formLabel = snap.active_form_id ?? "未设定";
        const secLines = snap.sections.length
          ? snap.sections
              .map(
                (s) =>
                  `${s.name}[${s.start_bar}-${s.end_bar}](${s.status ?? "pending"}) ` +
                  `melody_directive=${JSON.stringify(s.melody_directive ?? defaultMelodyDirective(s))} ` +
                  `accompaniment_done=${s.accompaniment_done ?? "-"} lead_done=${s.lead_done ?? "-"}`,
              )
              .join(" -> ")
          : "暂无曲式段落";
        const motifSummary = snap.motifs.length
          ? ` | Motifs(${snap.motifs.length}): ${snap.motifs.map((m) => `${m.motif_id}@${m.section_id}:${m.summary}`).join("; ")}`
          : "";
        ctx?.ui?.notify?.(
          `曲式=${formLabel} | 编排器=${arranger.arranger_id} (${arranger.mode}) | 阶段=${snap.song_stage} | 总小节=${snap.total_bars} | 段落 ${secLines}${motifSummary}`,
          "info",
        );
      },
    });

    addCmd("lock", {
      description: "锁定保留段落/音轨: /lock list | add <track|all> <start_bar> <end_bar> [reason] | section <name_or_id> [reason] | clear",
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const [sub, target, sb, eb, ...reasonParts] = args.trim().split(/\s+/u).filter(Boolean);
        const action = sub ?? "list";
        if (action === "clear") {
          musicMemory.clearLocks();
          await options.onMemoryChanged?.();
          refreshStatusUi(ctx?.ui);
          ctx?.ui?.notify?.("已清空所有锁定区间", "info");
          return;
        }
        if (action === "section" && target) {
          const restTokens = args.trim().slice("section".length).trim();
          const quoted = /^"([^"]+)"\s*(.*)$/u.exec(restTokens);
          const secQuery = quoted ? quoted[1]! : target;
          const secReason = quoted ? quoted[2]?.trim() : [sb, eb, ...reasonParts].filter(Boolean).join(" ").trim();
          const lock = musicMemory.lockSection(secQuery, secReason || undefined);
          if (!lock) {
            ctx?.ui?.notify?.(`未找到曲式段落 "${secQuery}"；请先运行 /form 查看段落名或 ID`, "warning");
            return;
          }
          await options.onMemoryChanged?.();
          refreshStatusUi(ctx?.ui);
          ctx?.ui?.notify?.(`已按段落锁定 ${secQuery}: ${lock.target}@${lock.start_bar}-${lock.end_bar} (${lock.reason})`, "info");
          return;
        }
        if (action === "add" && target && sb !== undefined && eb !== undefined) {
          const lock = musicMemory.lockScope({
            target,
            start_bar: Number(sb),
            end_bar: Number(eb),
            reason: reasonParts.join(" ") || "user_confirmed_keep",
          });
          await options.onMemoryChanged?.();
          refreshStatusUi(ctx?.ui);
          ctx?.ui?.notify?.(`已锁定 ${lock.target}@${lock.start_bar}-${lock.end_bar} (${lock.reason})`, "info");
          return;
        }
        const locks = musicMemory.snapshot().locked_scopes;
        ctx?.ui?.notify?.(`当前锁定(${locks.length}): ${locks.map((l) => `${l.target}@${l.start_bar}-${l.end_bar}`).join(", ") || "无"}`, "info");
      },
    });

    addCmd("model", {
      description: "多模型路由 /model list | use <role> | switch <role> <modelId>",
      getArgumentCompletions: (prefix: string) => [
        "list", ...["planner", "reviser", "fallback"].flatMap((role) => ["use " + role, "switch " + role]),
      ].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        const notify = uiNotify(ctx);
        const router = options.modelRouter;
        if (!router) return notify("当前会话未配置模型路由");
        const [action = "list", role, modelId, extra] = args.trim().split(/\s+/u).filter(Boolean);
        const apply = switchModel.then(async () => {
          const routes = router.list();
          if (action === "list" && !role) {
            notify("路由模型 " + routes.map((item) => item.role + "=" + item.providerId + "/" + item.modelId).join(", ") +
              (routes.length ? " | active=" + router.getActive().role : ""));
            return;
          }
          const route = routes.find((item) => item.role === role);
          if (!route || extra || !(action === "use" && !modelId || action === "switch" && modelId)) {
            throw new Error("用法 /model list | use <role> | switch <role> <modelId>");
          }
          const resolved = action === "use" ? modelRuntime.getModel(route.providerId, route.modelId) :
            modelRuntime.getModel(route.providerId, modelId) ??
            modelRuntime.getModels().find((item: any) => item.provider + "/" + item.id === modelId);
          if (!resolved || !await modelRuntime.checkAuth(resolved.provider)) throw new Error("目标模型未注册或 Provider 缺少鉴权");
          await runtimeHost.session.setModel(resolved, { persist: false });
          if (action === "switch") {
            router.hotSwitch(route.role, {
              providerId: resolved.provider, modelId: resolved.id, baseUrl: resolved.baseUrl,
              ...(resolved.api === "openai-responses" || resolved.api === "openai-completions" ? { api: resolved.api } : {}),
              reasoning: resolved.reasoning, contextWindow: resolved.contextWindow, maxTokens: resolved.maxTokens,
            }, "slash_model_switch");
          }
          router.select(route.role);
          refreshStatusUi();
          notify("已切换模型 " + route.role + " → " + resolved.provider + "/" + resolved.id);
        });
        switchModel = apply.catch(() => {});
        try { await apply; }
        catch (error) { notify(String(error), "error"); }
      },
    });

    addCmd("prefs", {
      description: "隔离工作台偏好: /prefs show | set <key> <value>",
      handler: async (args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        if (!options.preferences) {
          ctx?.ui?.notify?.("未启用持久化偏好存储（默认内存配置）", "info");
          return;
        }
        const [sub, key, value] = args.trim().split(/\s+/u).filter(Boolean);
        if (sub === "set" && key && value !== undefined) {
          const patch: Record<string, unknown> = {};
          if (key === "default_backend" && (value === "jack" || value === "dummy")) patch.default_backend = value;
          else if (key === "default_engine" && (value === "lite" || value === "ardour")) patch.default_engine = value;
          else if (key === "tool_profile" && (value === "v2" || value === "compat")) patch.tool_profile = value;
          else if (key === "default_style_id") patch.default_style_id = value;
          else if (key === "auto_self_check") patch.auto_self_check = value === "true";
          else {
            ctx?.ui?.notify?.(`不支持的偏好键或值: ${key}=${value}`, "warning");
            return;
          }
          const updated = await options.preferences.update(patch as any);
          ctx?.ui?.notify?.(`已保存隔离偏好: ${JSON.stringify(updated)}`, "info");
          return;
        }
        const current = await options.preferences.load();
        ctx?.ui?.notify?.(`隔离偏好: engine=${current.default_engine ?? "lite"}, backend=${current.default_backend}, profile=${current.tool_profile}, style=${current.default_style_id ?? "-"}`, "info");
      },
    });

    addCmd("trace", {
      description: "查看当前任务工具调用耗时、batch 命中率与重试统计",
      handler: async (_args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        if (!options.tracer) {
          ctx?.ui?.notify?.("当前会话未挂载 ExecutionTracer", "info");
          return;
        }
        const s = options.tracer.summarize();
        ctx?.ui?.notify?.(`trace: calls=${s.tool_calls} failed=${s.failed_tool_calls} batch_ratio=${s.batch_hit_ratio} retries=${s.total_retries} elapsed=${s.total_duration_ms}ms`, "info");
      },
    });

    addCmd("music-help", {
      description: `查看 ${APP_NAME} 工作台快捷命令说明`,
      handler: async (_args: string, ctx: any) => {
        activeUiCtx = ctx?.ui;
        ctx?.ui?.notify?.(`${APP_NAME} | 直接输入自然语言创作 | /play | /stop | /audition | /tracks | /pack | /export | /tasks | /summary | /style | /checkpoint | /ab | /lock | /model | /feedback | /revise | /prefs | /trace | /recover | Esc 中断 | Ctrl+C 退出`, "info");
      },
    });
  };

  let sessionManager = coding.SessionManager.inMemory(root);
  let sessionWarning: string | undefined;
  if (options.persistSession) {
    assertIsolatedPath(root, sessionsDir, "Pi sessions");
    if (!(await lstat(sessionsDir)).isDirectory()) throw new Error("Pi sessions 必须是隔离工作区内的实际目录");
    try {
      // Pi's recent-session lookup follows file links. Only allow private transcripts.
      for (const name of await readdir(sessionsDir)) {
        if (!name.endsWith(".jsonl")) continue;
        const stat = await lstat(join(sessionsDir, name));
        if (!stat.isFile() || stat.nlink !== 1) throw new Error("unsafe Pi transcript");
      }
      sessionManager = coding.SessionManager.continueRecent(root, sessionsDir);
    } catch {
      sessionWarning = "无法读取最近的隔离对话，已开启新对话";
      sessionManager = coding.SessionManager.create(root, sessionsDir);
    }
  }
  const createRuntime = async (runtimeOpts: { cwd: string; agentDir: string; sessionManager: any; sessionStartEvent?: any }) => {
    const services = await coding.createAgentSessionServices({
      cwd: runtimeOpts.cwd,
      agentDir: runtimeOpts.agentDir,
      modelRuntime,
      resourceLoaderOptions: {
        extensionFactories: [musicExtensionFactory],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    });
    const created = await coding.createAgentSessionFromServices({
      services,
      sessionManager: runtimeOpts.sessionManager,
      sessionStartEvent: runtimeOpts.sessionStartEvent,
      model,
      noTools: "builtin",
      excludeTools: [...CODING_TOOLS],
    });
    return { ...created, services, diagnostics: [...services.diagnostics] };
  };

  const runtimeHost = await coding.createAgentSessionRuntime(createRuntime, {
    cwd: root,
    agentDir,
    sessionManager,
  });

  disposePlayerListener = options.localPlayer?.subscribe(() => refreshStatusUi());
  coding.initTheme(runtimeHost.services.settingsManager.getTheme(), true);

  const startupDiagnostics: Array<{ type: "info" | "warning" | "error"; message: string }> = [
    ...runtimeHost.takeUnreportedDiagnostics(),
    {
      type: "info",
      message: safeText(`${APP_NAME} 隔离 Pi 工作台已就绪 | task=${options.taskId} | mode=${options.mode}/${engineKind}/${options.backend} | 输入自然语言或 /music-help`),
    },
  ];
  for (const message of [options.fallbackNotice, options.startupWarning, sessionWarning]) {
    if (message) startupDiagnostics.push({ type: "warning", message: safeText(message) });
  }

  const interactiveMode = new coding.InteractiveMode(runtimeHost, {
    startupDiagnostics,
    terminal: options.terminal,
    tuiMode: options.tuiMode ?? "main-screen",
    initialMessage: options.initialMessage,
  });
  // Pi v1.7.0 resets its title after session_start and on session updates.
  interactiveMode.updateTerminalTitle = () => {
    interactiveMode.ui.terminal.setTitle(safeText(`${APP_NAME} — ${options.taskId}`));
  };

  let lastTurnStartMs = Date.now();
  const unsubscribeTrace = runtimeHost.session?.subscribe?.((event: any) => {
    if (event?.type === "turn_start") lastTurnStartMs = Date.now();
    if (event?.type === "message_end" && event?.message?.role === "assistant" && event.message.usage) {
      const now = Date.now();
      options.tracer?.recordTurn({
        input_tokens: Number(event.message.usage.input ?? 0),
        output_tokens: Number(event.message.usage.output ?? 0),
        cache_read_tokens: Number(event.message.usage.cacheRead ?? 0),
        duration_ms: Math.max(0, now - lastTurnStartMs),
      });
      lastTurnStartMs = now;
    }
  });

  const activeTools: string[] = runtimeHost.session.getActiveToolNames?.() ?? [...selectedToolNames];

  return {
    runtimeHost,
    interactiveMode,
    registeredCommands: Object.freeze([...new Set(registeredCommands)]),
    activeTools: Object.freeze([...new Set(activeTools)]),
    close: async () => {
      disposePlayerListener?.();
      try { await options.localPlayer?.close(); } catch {}
      try { unsubscribeTrace?.(); } catch {}
      try { interactiveMode.stop?.(); } catch {}
      try { await runtimeHost.dispose?.(); } catch {}
      try { faux?.unregister(); } catch {}
    },
  };
}
