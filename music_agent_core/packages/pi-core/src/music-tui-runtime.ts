import { musicSkillTool } from "./skills.ts";
import { createProjectSession } from "./project-session.ts";
import { randomUUID } from "node:crypto";
import { SoundInstaller } from "./sound-installer.ts";
import { registerWorkbenchTools } from "./tui-music-tools.ts";
import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CapabilityPort, CapabilityResponse } from "../../integration-port/src/index.ts";
import { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import { assertIsolatedPath, redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import type { IsolatedPreferenceStore } from "../../runtime-core/src/preferences.ts";
import { ExecutionTracer } from "../../runtime-core/src/trace.ts";
import type { ModelRouter } from "../../runtime-core/src/resilience.ts";
import { ExecutionBudgetTracker, type ExecutionBudgetLimits } from "../../runtime-core/src/budget.ts";
import { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { SECTION_REUSE_GUIDANCE } from "../../music-domain/src/section-planner.ts";
import { AudioReadingStore } from "../../runtime-core/src/audio-reading-store.ts";
import { normalizeAudioPathsInPrompt } from "../../runtime-core/src/audio-reference.ts";
import type { LocalAudioPlayer } from "../../runtime-core/src/local-player.ts";
import type { WorkbenchStateStore } from "../../runtime-core/src/workbench-state.ts";
import { AUDIO_READING_GUIDANCE, WorkbenchCommands, type Summary, type WorkbenchNotify } from "./workbench-commands.ts";
import { buildSessionBeforeCompactHook, FORMAL_REPLY_GUIDANCE, createAutoFallbackController, getFallbackTarget, CODING_TOOLS, registerMusicSkills, registerMusicSessionSecurity } from "./pi-session-bridge.ts";
import { installBuiltinCommandOverrides, notifyProtectedCompaction, registerSlashCommands } from "./slash-commands.ts";
import { buildVocalContextHook, loadIsolatedPi, meterPiRequests, resolveModelLimits } from "./real-pi.ts";
import { APP_NAME, renderMasterMusicHeader, type MasterMusicHeaderInfo } from "./branding.ts";
import { discoverHqPacks } from "./hq-packs.ts";
import {
  V2_MUSIC_TOOL_NAMES,
  v2ToolDescriptions,
  v2ToolSchemas,
  checkLockedScopeViolation,
  capabilityResultBody,
  createMusicToolExecutor,
} from "./v2-tools-contract.ts";

export { V2_MUSIC_TOOL_NAMES, v2ToolSchemas, v2ToolDescriptions, checkLockedScopeViolation };


const MUSIC_SYSTEM_INSTRUCTION =
  `You are a professional Music Agent inside the isolated ${APP_NAME} workbench. ` +
  "Use ONLY the registered music_* tools to discover capabilities/styles/sounds dynamically (never hardcode genre rules when music_style is available), compose, arrange, mix, save/verify, export WAV/MIDI/stem artifacts, and control audition. " +
  "Respect <music_invariants> (key, BPM, active style, checkpoints, and LOCKED_DO_NOT_MODIFY ranges). " +
  "Use music_style(action=seam_list) to discover optional arrangement presets and mix capabilities. " +
  "Prefer music_batch to reduce round-trips. Never attempt coding or shell tools. Report factual tool results and artifact paths clearly. " +
  "Check music_analyze(mode=audio_transcribe, list_providers_only=true) for mounted AMT engines. Use available basic_pitch_onnx for solos and demucs_basic_pitch for full mixes; never assume external models are installed. " +
  FORMAL_REPLY_GUIDANCE + AUDIO_READING_GUIDANCE + SECTION_REUSE_GUIDANCE;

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
  readonly toolProfile?: "v2";
  readonly musicMemory?: MusicInvariantsMemory;
  readonly preferences?: IsolatedPreferenceStore;
  readonly tracer?: ExecutionTracer;
  readonly budgetLimits?: ExecutionBudgetLimits;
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
        const api = cfg?.api && cfg.api !== "offline-deterministic" ? cfg.api : external.api;
        return {
          id,
          name: id,
          api,
          reasoning: cfg?.reasoning ?? false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          ...resolveModelLimits(id, api, cfg),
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

  const toolProfile = options.toolProfile ?? "v2";
  const selectedToolNames = V2_MUSIC_TOOL_NAMES;
  const musicMemory = options.musicMemory ?? new MusicInvariantsMemory();
  const budget = new ExecutionBudgetTracker(options.budgetLimits);
  const metering = meterPiRequests(modelRuntime, budget, options.budgetLimits);
  const tracer = options.tracer ?? new ExecutionTracer(options.taskId);
  let estCtxPct = 0;
  let runtimeHost: any;
  let switchQueue = Promise.resolve();
  const enqueueModelSwitch = (operation: () => Promise<void>): Promise<void> => {
    const scheduled = switchQueue.then(operation);
    switchQueue = scheduled.catch(() => {});
    return scheduled;
  };
  const fallbackController = createAutoFallbackController({ onThreshold: () => {
    const activeModel = runtimeHost?.session?.model;
    const fallback = getFallbackTarget(options.modelRouter?.getFallback(), activeModel);
    if (!fallback || !runtimeHost?.session) return;
    void enqueueModelSwitch(async () => {
      const resolved = modelRuntime.getModel(fallback.providerId, fallback.modelId);
      if (!resolved || !await modelRuntime.checkAuth(resolved.provider)) return;
      const session = runtimeHost.session;
      await session.waitForIdle();
      if (runtimeHost.session !== session || !session.isIdle || fallbackController.consecutiveFailures < 2) return;
      const current = runtimeHost.session.model;
      if (current?.provider === resolved.provider && current?.id === resolved.id) return;
      await runtimeHost.session.setModel(resolved, { persist: false });
      options.modelRouter!.select("fallback");
      tracer.recordFailover();
      refreshStatusUi();
      activeUiCtx?.notify?.(safeText("服务连续失败，已自动切换到备用模型。输入 /model use planner 切回规划模型。"), "warning");
    }).catch(() => {});
  } });
  const executeMusicTool = createMusicToolExecutor(musicMemory, options.onMemoryChanged, (required, result) => {
    options.runtime.emit(required ? "task_blocked" : "task_progress", required ? "BLOCKED" : "ACTIVE", {
      recovery_condition: required ? "RECOVERY_REQUIRED" : "RECOVERY_CLEARED",
      ...(required ? { reason: result.error_code ?? result.status } : { message: "Music session readback verified" }),
    }, result.operation_id, result.revision ?? 0);
    void options.runtime.flush();
  }, {
    onCacheHit: () => budget.recordHit(),
  });
  const projectSession = options.capabilityPort && createProjectSession(options.capabilityPort, executeMusicTool);
  let projectSummary = options.resumedSummary;
  const invokeCommand = async (name: string, operationId: string, input: Record<string, unknown>): Promise<CapabilityResponse> => {
    if (!projectSession) throw new Error("请以 --mode mcp 启动以使用工程工具");
    const result = await projectSession.invoke(name, operationId, input);
    if (result.status !== "succeeded") {
      const body = capabilityResultBody(result);
      if (name === "music_arrange" && input.action === "rearrange_with_style" && result.error_code === "pack_role_missing") return result;
      if (body.partial_failure && body.report_kind === "reference_bundle_preview") {
        throw new Error(`参考提取在 ${body.failed_stage ?? "unknown"} 阶段失败：${body.error_code ?? result.status}；未保存任何资产`);
      }
      throw new Error([body.error_code ?? result.status, body.recovery_condition, body.recovery_hint].filter(Boolean).join(" "));
    }
    if (name === "music_inspect" && input.view === "summary" && !input.track_id && !input.track_ids && !input.track_name) {
      projectSummary = result.result as Summary | undefined;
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
  const installerShutdown = new AbortController();
  const pendingPackCommands = new Set<Promise<void>>();
  const stopInstaller = async () => {
    installerShutdown.abort();
    await Promise.allSettled(pendingPackCommands);
  };
  const packInstaller = options.hqPacksRoot ? new SoundInstaller({
    root: options.hqPacksRoot, signal: installerShutdown.signal,
    registration: options.mode === "mcp" && engineKind === "lite" && options.capabilityPort ? {
      mode: "mcp", engine: "lite",
      call: (input) => options.capabilityPort!.invoke({ operation: "sound", operation_id: "tui:pack:" + randomUUID(), input }, installerShutdown.signal),
    } : undefined,
  }) : undefined;
  const workbench = new WorkbenchCommands({
    taskId: options.taskId, engineKind, invoke: invokeCommand, memory: musicMemory,
    store: options.workbenchStateStore, initialState: await options.workbenchStateStore?.load(),
    resumedSummary: options.resumedSummary, player: options.localPlayer, workspace: options.mcpWorkspace,
    allowedAudioDirs: options.allowedAudioDirs, audioReadings: new AudioReadingStore(root, options.taskId),
    packsRoot: options.hqPacksRoot, packInstaller, workbenchesRoot: options.workbenchesRoot, onArtifact: recordExportedArtifact,
    transportTool: "music_audition_render",
  });
  await refreshLocalPackSummary();
  const safeText = (text: string) => String(redactSecretsAndHostPaths(text));
  const uiNotify = (ctx: any): WorkbenchNotify => (message, level = "info") => ctx?.ui?.notify?.(safeText(message), level);
  let disposePlayerListener: (() => void) | undefined;
  const builtinCommandOverrides = new Map<string, any>();

  const musicExtensionFactory = (pi: any) => {
    const skills = registerMusicSkills(pi, root, undefined, budget);
    registerWorkbenchTools(pi, { ...options, musicMemory, tracer }, workbench, executeMusicTool, (ui) => { activeUiCtx = ui; }, refreshStatusUi,
      budget);

    // 2. Hard pure-music policy guards (block coding tools + !bash escape)
    pi.on("session_start", (_event: any, ctx: any) => {
      activeUiCtx = ctx?.ui;
      pi.setActiveTools?.([...selectedToolNames, musicSkillTool.name]);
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
      installBuiltinCommandOverrides(coding.CustomEditor, ctx, builtinCommandOverrides, (args) => {
        const sessionId = runtimeHost.session.sessionId;
        const command = workbench.installFromTui(args, sessionId, (message, level = "info") => ctx?.ui?.notify?.(message, level))
          .then(refreshLocalPackSummary).then(() => refreshStatusUi()).catch((error) => uiNotify(ctx)(String(error), "error"));
        pendingPackCommands.add(command);
        void command.then(() => pendingPackCommands.delete(command), () => pendingPackCommands.delete(command));
      });
    });
    pi.on("model_select", () => { metering.resetPrefix(); refreshStatusUi(); });
    pi.on("session_tree", metering.resetPrefix);
    pi.on("cache_warming_decision", () => ({ action: "stop" }));
    pi.on("after_provider_response", (event: { status: number }) => fallbackController.observeProviderResponse(event.status));
    pi.on("session_shutdown", async () => {
      budget.dispose();
      await stopInstaller();
      try { await options.localPlayer?.close(); }
      finally { await options.onShutdown?.(); }
    });
    registerMusicSessionSecurity(pi);
    pi.on("input", (event: { text: string }) => {
      if (!options.mcpWorkspace) return;
      const text = normalizeAudioPathsInPrompt(event.text, options.allowedAudioDirs ?? [], options.mcpWorkspace);
      if (text !== event.text) return { action: "transform", text };
    });
    pi.on("context_with_system", buildVocalContextHook({
      skills,
      instruction: MUSIC_SYSTEM_INSTRUCTION,
      memory: musicMemory,
      runtime: options.runtime,
      onOptimized: (context) => budget.recordContextFold(context.foldedCount, context.savedChars),
      onContextOccupancy: (percentage) => { estCtxPct = percentage; },
      sessionState: () => workbench.sessionState(),
      audioReadingOverrides: () => workbench.readingOverridesContext(),
    }, () => projectSummary));
    pi.on("session_before_compact", buildSessionBeforeCompactHook(musicMemory, options.runtime, {
      projectBranch: coding.buildSessionProjection,
      activeTurn: metering.isActive,
      onProtectedBoundary: () => notifyProtectedCompaction(uiNotify({ ui: activeUiCtx })),
    }));
    pi.on("session_compact", metering.resetPrefix);

    registerSlashCommands(pi, registeredCommands, builtinCommandOverrides, {
      options: { ...options, budget, tracer }, workbench, setActiveUiCtx: (ui: any) => { activeUiCtx = ui; }, uiNotify, refreshStatusUi,
      invokeCommand, musicMemory, executeMusicTool, eventsDir, modelRuntime, refreshLocalPackSummary,
      getSession: () => runtimeHost.session,
      enqueueModelSwitch,
      onManualModelSwitch: () => fallbackController.manualSwitch(),
      getBudgetMetrics: () => ({ est_ctx_pct: estCtxPct }),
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
  let disposeMetering: (() => void) | undefined;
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
    let lastTurnStartMs = Date.now();
    let finalOutcome: "completed" | "error" | "aborted" | "truncated" = "aborted";
    disposeMetering?.();
    disposeMetering = metering.attach(created.session, () => {
      fallbackController.beginTurn();
      executeMusicTool.beginTurn();
    }, (event: any) => {
      if (event.type === "turn_start") lastTurnStartMs = Date.now();
      if (event.type === "agent_end" && !event.willRetry) {
        const assistant = [...(event.messages ?? [])].reverse().find((message: any) => message?.role === "assistant");
        if (!assistant || assistant.stopReason === "aborted") finalOutcome = "aborted";
        else if (assistant.stopReason === "length") finalOutcome = "truncated";
        else finalOutcome = assistant.stopReason === "error" ? "error" : "completed";
      }
      if (event.type === "agent_settled") {
        fallbackController.completeTurn(event.aborted || finalOutcome === "truncated" ? "aborted" : finalOutcome);
        if (budget.signal.reason?.message === "input_tokens_exceeded") {
          activeUiCtx?.notify?.("已达到本轮模型输入预算，可用 /trace 查看 raw 与 miss 用量。", "warning");
        }
        finalOutcome = "aborted";
      }
      if (event.type === "message_end" && event.message?.role === "assistant" && event.message.usage) {
        const now = Date.now();
        tracer.recordTurn({
          input_tokens: Number(event.message.usage.input ?? 0),
          output_tokens: Number(event.message.usage.output ?? 0),
          cache_read_tokens: Number(event.message.usage.cacheRead ?? 0),
          duration_ms: Math.max(0, now - lastTurnStartMs),
        });
        lastTurnStartMs = now;
      }
    });
    return { ...created, services, diagnostics: [...services.diagnostics] };
  };

  runtimeHost = await coding.createAgentSessionRuntime(createRuntime, {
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

  const activeTools: string[] = runtimeHost.session.getActiveToolNames?.() ?? [...selectedToolNames, musicSkillTool.name];

  return {
    runtimeHost,
    interactiveMode,
    registeredCommands: Object.freeze([...new Set(registeredCommands)]),
    activeTools: Object.freeze([...new Set(activeTools)]),
    close: async () => {
      budget.dispose();
      await stopInstaller();
      disposePlayerListener?.();
      try { await options.localPlayer?.close(); } catch {}
      try { disposeMetering?.(); } catch {}
      try { interactiveMode.stop?.(); } catch {}
      try { await runtimeHost.dispose?.(); } catch {}
      try { faux?.unregister(); } catch {}
    },
  };
}
