/** Native Pi InteractiveMode entrypoint for the isolated master_music workbench. */
import { assertTuiEngineBinary, resolveTuiEngineConfig } from "./music-engine-env.ts";
import { amtProcessEnvironment, connectTuiMcp, hqPacksRoot, initTuiIsolation, resolveAllowedAudioDirs, restoreTuiWorkbench, tuiArgument, workbenchesRoot } from "./tui-workbench.ts";
import { join } from "node:path";
import { APP_NAME } from "../packages/pi-core/src/branding.ts";
import type { McpCapabilityPort } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createPiMusicInteractiveSession, parseWwEnvFile, type PiMusicInteractiveHandle } from "../packages/pi-core/src/music-tui-runtime.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { scanWorkbenchRecovery } from "../packages/runtime-core/src/pi-tui.ts";
import { IsolatedPreferenceStore } from "../packages/runtime-core/src/preferences.ts";
import { ModelRouter } from "../packages/runtime-core/src/resilience.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";
import { LocalAudioPlayer } from "../packages/runtime-core/src/local-player.ts";
import { listWorkbenchTasks, WorkbenchStateStore } from "../packages/runtime-core/src/workbench-state.ts";
import { ExecutionTracer } from "../packages/runtime-core/src/trace.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const get = (name: string, fallback?: string) => tuiArgument(args, name, fallback);
  if (args.includes("--list-tasks")) {
    console.log((await listWorkbenchTasks(workbenchesRoot)).join("\n") || `暂无 ${APP_NAME} 工作台任务`);
    return;
  }

  const taskId = get("--task", "music-tui")!;
  const mode = get("--mode", "mcp");
  if (mode !== "mcp" && mode !== "offline") throw new Error("--mode 必须为 mcp 或 offline");
  const tuiMode = get("--tui-mode", "main-screen");
  if (tuiMode !== "main-screen" && tuiMode !== "alt-screen") throw new Error("--tui-mode 必须为 main-screen 或 alt-screen");
  const wwEnvPath = get("--ww-env");
  const audioDirs = resolveAllowedAudioDirs(args, process.env.HME_ALLOWED_AUDIO_DIRS);
  const amtEnv = amtProcessEnvironment();
  const root = await initTuiIsolation(taskId, get("--isolation-root"));

  // Load isolated persistent preferences, musical invariants memory, and execution tracer
  const preferences = new IsolatedPreferenceStore(root);
  const loadedPrefs = await preferences.load();
  const explicitProfile = get("--tool-profile");
  const toolProfile = ((explicitProfile ?? process.env.MUSIC_MCP_TOOL_PROFILE ?? loadedPrefs.tool_profile ?? "v2") === "compat"
    ? "compat"
    : "v2") as "v2" | "compat";
  const engine = resolveTuiEngineConfig({ cliEngine: get("--engine"), cliBackend: get("--backend"), mode, preferences: loadedPrefs });
  if (mode === "mcp") assertTuiEngineBinary(engine);
  const workbenchStateStore = new WorkbenchStateStore(root, taskId, engine.kind);

  const invariantsPath = join(root, "music_invariants.json");
  const musicMemory = await MusicInvariantsMemory.loadFromFile(invariantsPath);
  if (loadedPrefs.default_style_id && !musicMemory.snapshot().active_style_id) {
    musicMemory.setActiveStyle(loadedPrefs.default_style_id);
  }
  const persistMemory = async (): Promise<void> => {
    await musicMemory.saveToFile(invariantsPath);
  };

  const tracer = new ExecutionTracer(taskId);

  const eventsDir = join(root, "events");
  const recoveryScan = await scanWorkbenchRecovery(eventsDir, taskId);
  const eventLog = await TaskEventLog.open({ directory: eventsDir, taskId, branchId: "branch-main" });
  const sessionId = eventLog.entries.at(-1)?.session_id ?? "pi-tui-session";
  const runtime = await RuntimeEngine.create(taskId, sessionId, "branch-main", eventLog, {
    maxRemediation: 1,
    maxSteps: 512,
    allowedTools: ["music.*"],
    taskType: "orchestration",
  });

  const player = new LocalAudioPlayer();
  const shutdown = new AbortController();
  let connecting: ReturnType<typeof connectTuiMcp> | undefined;
  let mcpPort: McpCapabilityPort | undefined;
  let handle: PiMusicInteractiveHandle | undefined;
  let cleanup: Promise<void> | undefined;

  function cleanupAll(): Promise<void> {
    return cleanup ??= (async () => {
      shutdown.abort();
      try { await player.close(); } catch {}
      try {
        const port = mcpPort ?? (await connecting)?.port;
        await port?.close();
      } catch {}
      try { await persistMemory(); } catch {}
      try { await tracer.save(root); } catch {}
      try { await runtime.flush(); } catch {}
      try { await eventLog.close(); } catch {}
    })();
  }

  function onExit(): void {
    player.forceKillSync();
    try { mcpPort?.client.process?.kill("SIGTERM"); } catch {}
  }

  function onSignal(): void {
    void (async () => {
      try { await cleanupAll(); }
      finally {
        try { await handle?.close(); } finally { process.exit(0); }
      }
    })();
  }

  process.on("exit", onExit);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    if (mode === "mcp") connecting = connectTuiMcp(root, engine, toolProfile, shutdown.signal, audioDirs, amtEnv);
    const mcp = await connecting;
    mcpPort = mcp?.port;
    shutdown.signal.throwIfAborted();
    const restored = await restoreTuiWorkbench(workbenchStateStore, engine.kind, musicMemory, mcpPort);
    const effectiveBackend = mcp?.backend ?? engine.backend;
    if (runtime.eventLog.length === 0) {
      runtime.emit("task_progress", "ACTIVE", { message: `${APP_NAME} Pi TUI ready (${mode}/${engine.kind}/${effectiveBackend}/${toolProfile})` });
    } else if (recoveryScan.requiresReadback || runtime.state === "BLOCKED") {
      runtime.emit("task_progress", "ACTIVE", restored.summary
        ? { message: `resumed task ${taskId}: 已续开并读回工程摘要`, recovery_condition: "RECOVERY_CLEARED" }
        : { message: `resumed task ${taskId}: 先用 /summary 核对工程状态`, recovery_condition: "RECOVERY_REQUIRED" });
    }
    await runtime.flush();

    const wwProfile = wwEnvPath ? await parseWwEnvFile(wwEnvPath) : undefined;
    const modelRouter = new ModelRouter();
    if (wwProfile) {
      for (const [role, modelId] of [
        ["planner", wwProfile.modelId],
        ["reviser", process.env.WW_REVISER_MODEL ?? wwProfile.modelId],
        ["fallback", process.env.WW_FALLBACK_MODEL ?? wwProfile.modelId],
      ] as const) {
        modelRouter.register({ role, providerId: wwProfile.providerId, modelId, baseUrl: wwProfile.baseUrl, api: wwProfile.api });
      }
    }
    handle = await createPiMusicInteractiveSession({
      isolationRoot: root, taskId, mode, backend: effectiveBackend, fallbackNotice: mcp?.fallbackNotice,
      runtime, capabilityPort: mcpPort, wwProfile, tuiMode, toolProfile, musicMemory, preferences, tracer,
      modelRouter: wwProfile ? modelRouter : undefined,
      persistSession: true, engineKind: engine.kind, mcpWorkspace: mcp?.workspace, allowedAudioDirs: mcp?.allowedAudioDirs, hqPacksRoot,
      workbenchStateStore, localPlayer: player, workbenchesRoot, resumedSummary: restored.summary, startupWarning: restored.warning,
      onMemoryChanged: persistMemory, onShutdown: cleanupAll,
    });
    shutdown.signal.throwIfAborted();
    await handle.interactiveMode.run();
  } catch (error) {
    if (!shutdown.signal.aborted) {
      console.error(redactSecretsAndHostPaths(String(error)));
      process.exitCode = 1;
    }
  } finally {
    try { await handle?.close(); } finally { await cleanupAll(); }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("exit", onExit);
  }
}

await main().catch((error) => {
  console.error(redactSecretsAndHostPaths(String(error)));
  process.exitCode = 1;
});
