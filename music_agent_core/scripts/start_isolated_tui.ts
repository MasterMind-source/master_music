import { createProjectSession } from "../packages/pi-core/src/project-session.ts";
import { randomUUID } from "node:crypto";
import { SoundInstaller } from "../packages/pi-core/src/sound-installer.ts";
import { trustedPackInstallArgs } from "../packages/pi-core/src/slash-commands.ts";
/** Isolated interactive master_music TUI workbench entrypoint. */
import { assertTuiEngineBinary, resolveTuiEngineConfig } from "./music-engine-env.ts";
import { amtProcessEnvironment, connectTuiMcp, hqPacksRoot, initTuiIsolation, resolveAllowedAudioDirs, restoreTuiWorkbench, toAuthorizedAudioRef, tuiArgument, workbenchesRoot } from "./tui-workbench.ts";
import { join } from "node:path";
import { APP_NAME } from "../packages/pi-core/src/branding.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { InteractiveMusicTui, renderWorkbenchPanel, scanWorkbenchRecovery, type TuiAction } from "../packages/runtime-core/src/pi-tui.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";
import { normalizeAudioPathsInPrompt } from "../packages/runtime-core/src/audio-reference.ts";
import { AudioReadingStore } from "../packages/runtime-core/src/audio-reading-store.ts";
import { LocalAudioPlayer } from "../packages/runtime-core/src/local-player.ts";
import { IsolatedPreferenceStore } from "../packages/runtime-core/src/preferences.ts";
import { listWorkbenchTasks, WorkbenchStateStore } from "../packages/runtime-core/src/workbench-state.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import type { McpCapabilityPort } from "../packages/integration-port/src/mcp-client.ts";
import { WORKBENCH_COMMANDS, WorkbenchCommands, type WorkbenchNotify } from "../packages/pi-core/src/workbench-commands.ts";
import { createMusicToolExecutor } from "../packages/pi-core/src/v2-tools-contract.ts";
import { parseWwEnvFile } from "../packages/pi-core/src/music-tui-runtime.ts";
import { createRealPiSession, type RealPiSessionHandle } from "../packages/pi-core/src/real-pi.ts";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const get = (name: string, fallback?: string) => tuiArgument(args, name, fallback);
  if (args.includes("--list-tasks")) {
    console.log((await listWorkbenchTasks(workbenchesRoot)).join("\n") || `暂无 ${APP_NAME} 工作台任务`);
    return;
  }

  // Capture piped stdin immediately before top-level awaits so fast EOF is never missed.
  const earlyChunks: string[] = [];
  let stdinEnded = false;
  let onLiveData: ((chunk: string) => void) | undefined;
  let onLiveEnd: (() => void) | undefined;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    const text = String(chunk);
    if (onLiveData) onLiveData(text);
    else earlyChunks.push(text);
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    onLiveEnd?.();
  });

  const taskId = get("--task", "music-tui")!;
  const width = Number(get("--width", "100")) || 100;
  const mode = get("--mode", "offline");
  if (mode !== "offline" && mode !== "mcp") throw new Error("--mode 必须为 mcp 或 offline");
  const wwEnvPath = get("--ww-env");
  const audioDirs = resolveAllowedAudioDirs(args, process.env.HME_ALLOWED_AUDIO_DIRS);
  const amtEnv = amtProcessEnvironment();
  const root = await initTuiIsolation(taskId, get("--isolation-root"));
  const preferences = new IsolatedPreferenceStore(root);
  const loaded = await preferences.load();
  const engine = resolveTuiEngineConfig({ cliEngine: get("--engine"), cliBackend: get("--backend"), mode, preferences: loaded });
  if (mode === "mcp") assertTuiEngineBinary(engine);
  const profile = "v2" as const;
  const store = new WorkbenchStateStore(root, taskId, engine.kind);
  const invariantsPath = join(root, "music_invariants.json");
  const memory = await MusicInvariantsMemory.loadFromFile(invariantsPath);
  const saveMemory = async () => { await memory.saveToFile(invariantsPath); };
  const executeMusicTool = createMusicToolExecutor(memory, saveMemory);

  const eventsDir = join(root, "events");
  const recoveryScan = await scanWorkbenchRecovery(eventsDir, taskId);
  const eventLog = await TaskEventLog.open({ directory: eventsDir, taskId, branchId: "branch-main" });
  const sessionId = eventLog.entries.at(-1)?.session_id ?? "tui-session";
  const runtime = await RuntimeEngine.create(taskId, sessionId, "branch-main", eventLog, {
    maxRemediation: 1,
    maxSteps: 512,
    allowedTools: ["music.*"],
    taskType: "orchestration",
  });

  let mcpPort: McpCapabilityPort | undefined;
  let piHandle: RealPiSessionHandle | undefined;
  const player = new LocalAudioPlayer();
  const stopping = new AbortController();
  let connecting: ReturnType<typeof connectTuiMcp> | undefined;
  let cleanup: Promise<void> | undefined;
  let packCommand: Promise<void> | undefined;

  function shutdown(): Promise<void> {
    return cleanup ??= (async () => {
      stopping.abort();
      process.stdin.destroy();
      await packCommand?.catch(() => {});
      try { await player.close(); } catch {}
      try {
        const port = mcpPort ?? (await connecting)?.port;
        await port?.close();
      } catch {}
      try { await piHandle?.close(); } catch {}
      try { await saveMemory(); } catch {}
      try { await runtime.flush(); } finally { await eventLog.close(); }
    })();
  }
  const onSignal = () => { void shutdown().finally(() => process.exit(0)); };
  const onExit = () => {
    player.forceKillSync();
    try { mcpPort?.client.process?.kill("SIGTERM"); } catch {}
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("exit", onExit);

  try {
    if (mode === "mcp") connecting = connectTuiMcp(root, engine, profile, stopping.signal, audioDirs, amtEnv);
    const mcp = await connecting;
    mcpPort = mcp?.port;
    stopping.signal.throwIfAborted();
    const restored = await restoreTuiWorkbench(store, engine.kind, memory, mcpPort);
    const notify: WorkbenchNotify = (message) => console.log(redactSecretsAndHostPaths(message));
    if (restored.warning) notify(restored.warning);
    const projectSession = mcpPort && createProjectSession(mcpPort, executeMusicTool, stopping.signal);
    const invoke = async (tool: string, operation_id: string, input: Record<string, unknown>) => {
      if (!projectSession) throw new Error("请以 --mode mcp 启动以使用工程工具");
      const result = await projectSession.invoke(tool, operation_id, input);
      const missingRestyleRole = tool === "music_arrange" && input.action === "rearrange_with_style" &&
        result.error_code === "pack_role_missing";
      if (result.status !== "succeeded" && !missingRestyleRole) throw new Error(result.error_code ?? result.summary);
      return result;
    };
    const packSessionId = randomUUID();
    const packInstaller = new SoundInstaller({
      root: hqPacksRoot, signal: stopping.signal,
      registration: mode === "mcp" && engine.kind === "lite" && mcpPort ? {
        mode: "mcp", engine: "lite",
        call: (input) => mcpPort!.invoke({ operation: "sound", operation_id: "tui:pack:" + randomUUID(), input }, stopping.signal),
      } : undefined,
    });
    const workbench = new WorkbenchCommands({
      taskId, engineKind: engine.kind, invoke, memory, store, initialState: restored.state, resumedSummary: restored.summary,
      player, workspace: mcp?.workspace, allowedAudioDirs: mcp?.allowedAudioDirs,
      audioReadings: new AudioReadingStore(root, taskId), packsRoot: hqPacksRoot, packInstaller, workbenchesRoot,
      transportTool: "music_audition_render",
      onArtifact: (body) => {
        const files: Array<Record<string, unknown>> = Array.isArray(body.stems) ? body.stems : [body];
        for (const file of files) {
          if (typeof file.artifact !== "string") continue;
          runtime.emit("artifact_ready", "ACTIVE", {
            artifact_id: file.artifact, relative_path: file.artifact, evidence_status: "technical_rendered", availability: "available",
            ...(typeof file.sha256 === "string" ? { sha256: file.sha256 } : {}),
          });
        }
      },
    });
    if (mcpPort && wwEnvPath) {
      const config = await parseWwEnvFile(wwEnvPath);
      if (config) {
        piHandle = await createRealPiSession(root, runtime, {
          ...config, capabilityPort: mcpPort, autoSettle: false, musicMemory: memory, onMemoryChanged: saveMemory,
          onToolResult: (tool, params, result) => workbench.observe(tool, params, result),
          sessionState: () => workbench.sessionState(),
          audioReadingOverrides: () => workbench.readingOverridesContext(),
          normalizeAudioReference: mcp ? (path) => toAuthorizedAudioRef(path, mcp.allowedAudioDirs, mcp.workspace) : undefined,
        });
      }
    }

    if (runtime.eventLog.length === 0 || mcp?.fallbackNotice) {
      runtime.emit("task_progress", "ACTIVE", {
        message: mcp?.fallbackNotice ?? `${APP_NAME} TUI ready (${mode}/${engine.kind}/${mcp?.backend ?? engine.backend})`,
        ...(mcp?.fallbackNotice ? { audition: { status: "unavailable (fallback_to_dummy)" } } : {}),
      });
    }
    if (recoveryScan.requiresReadback || runtime.state === "BLOCKED") {
      runtime.emit("task_progress", "ACTIVE", restored.summary
        ? { message: `resumed task ${taskId}: 已续开并读回工程摘要`, recovery_condition: "RECOVERY_CLEARED" }
        : { message: `resumed task ${taskId}: 先只读核对 session_summary 再继续`, recovery_condition: "RECOVERY_REQUIRED" });
    }
    await runtime.flush();

    const controller = new InteractiveMusicTui(runtime);
    const print = () => console.log(renderWorkbenchPanel(controller.state.view, width));
    print();

    async function runPiPrompt(text: string): Promise<void> {
      if (!piHandle) return;
      runtime.emit("task_progress", "ACTIVE", { message: `prompt dispatched: ${text.slice(0, 64)}` });
      controller.syncFromRuntime();
      try {
        const probe = await piHandle.exercise(text);
        if (!probe.available || probe.error || probe.lastStopReason === "error" || probe.lastErrorMessage) {
          const errMsg = String(redactSecretsAndHostPaths(probe.lastErrorMessage ?? probe.error ?? probe.lastStopReason ?? "model_error"));
          runtime.emit("task_progress", "ACTIVE", { message: `model error: ${errMsg.slice(0, 140)}` });
        }
      } catch (error) {
        const msg = String(redactSecretsAndHostPaths(String(error)));
        if (/edit_while_playing/iu.test(msg)) {
          runtime.emit("task_progress", "ACTIVE", {
            message: "播放中禁止修改工程：请先执行 /audition pause 或 /audition stop 后再重试",
            audition: { status: "playing (write_protected)" },
          });
        } else {
          runtime.emit("task_progress", "ACTIVE", { message: `prompt error: ${msg.slice(0, 120)}` });
        }
      }
      controller.syncFromRuntime();
    }

    let buffer = "";
    let pending = Promise.resolve();
    let quitting = false;
    let finish: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });

    const HELP_TEXT = [
      `${APP_NAME} 工作台`,
      "命令速查: /approve [id] | /reject [reason] | /revise <指令> | /adopt <cand>",
      "         /play | /stop | /audition | /tracks | /pack | /export | /read | /tasks | /style list",
      "         /feedback <artifact> <文本> | /steer <指令> | /abort [reason] | /recover | /summary | /help | /quit",
      "         直接输入自然语言文本 = 发起创作或修订请求",
    ].join("\n");

    const handle = async (line: string): Promise<void> => {
      if (!line.trim() || quitting || stopping.signal.aborted) return;
      try {
        if (mcp && !line.trimStart().startsWith("/read")) line = normalizeAudioPathsInPrompt(line, mcp.allowedAudioDirs, mcp.workspace);
        const match = /^\/(\S+)(?:\s+(.*))?$/u.exec(line.trim());
        const command = match?.[1];
        const args = match?.[2] ?? "";
        if (command && Object.hasOwn(WORKBENCH_COMMANDS, command)) {
          const install = trustedPackInstallArgs(line);
          if (install !== undefined) {
            packCommand = workbench.installFromTui(install, packSessionId, (message) => console.log(message));
            try { await packCommand; } finally { packCommand = undefined; }
          } else await workbench.run(command as keyof typeof WORKBENCH_COMMANDS, args, notify);
          await runtime.flush();
          controller.syncFromRuntime();
          return;
        }
        if (command === "audition" && !/^offline(?:\s|$)/u.test(args)) {
          await workbench.audition(args || "play", notify);
          return;
        }
        if (command === "style" && (!args || args === "list")) {
          const presets = (await invoke("music_style", "tui:seams:" + Date.now(), { action: "seam_list" })).result as
            { arrangement_presets?: Array<{ preset_id: string }> };
          notify("V3.1 编曲预设 " + (presets.arrangement_presets ?? []).map((preset) => preset.preset_id).join("，"));
          return;
        }
        if (command === "music-help") {
          console.log(HELP_TEXT);
          return;
        }
        const parsed = controller.parseWorkbenchInput(line);
        if (parsed.type === "quit") {
          quitting = true;
          finish();
          return;
        }
        if (parsed.type === "help") {
          console.log(HELP_TEXT);
          return;
        }
        if (parsed.type === "summary") {
          if (mcpPort) {
            try {
              const summary = await workbench.inspect();
              const tracks = summary.tracks?.length ?? 0;
              notify(`MCP summary rev=${summary.revision ?? 0} tracks=${tracks} BPM=${summary.timeline?.bpm ?? "-"}`);
              runtime.emit("task_progress", "ACTIVE", { message: `MCP summary rev=${summary.revision ?? 0} tracks=${tracks}` });
              controller.syncFromRuntime();
            } catch (error) {
              runtime.emit("task_progress", "ACTIVE", { message: `summary readback: ${String(redactSecretsAndHostPaths(String(error))).slice(0, 120)}` });
              controller.syncFromRuntime();
            }
          }
          await runtime.flush();
          print();
          return;
        }
        if (parsed.type === "prompt") {
          if (piHandle) {
            await runPiPrompt(parsed.text);
          } else {
            runtime.emit("task_waiting_user", "WAITING_USER", {
              approval_request: {
                approval_id: `plan:${runtime.eventLog.length + 1}`,
                task_id: taskId,
                plan_version: 1,
                expected_revision: 0,
                protection_scope: ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"],
                side_effect_summary: `规划草稿：${parsed.text}`,
              },
              reason: `received prompt: ${parsed.text}`,
            });
            controller.syncFromRuntime();
          }
          await runtime.flush();
          print();
          return;
        }
        if (parsed.type === "revise" && piHandle) {
          runtime.steer(parsed.instruction);
          await runPiPrompt(parsed.instruction);
          await runtime.flush();
          print();
          return;
        }
        controller.dispatch(parsed as TuiAction);
        await runtime.flush();
        print();
      } catch {
        console.log("TUI_ACTION=REJECTED");
      }
    };

    const enqueueData = (text: string) => {
      buffer += text;
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? "";
      for (const line of lines) pending = pending.then(() => handle(line));
    };
    const enqueueEnd = () => {
      pending = pending.then(async () => {
        await handle(buffer);
        finish();
      });
    };
    onLiveData = enqueueData;
    onLiveEnd = enqueueEnd;
    for (const chunk of earlyChunks) enqueueData(chunk);
    if (stdinEnded) enqueueEnd();
    await done;
  } catch (error) {
    if (!stopping.signal.aborted) {
      console.error(redactSecretsAndHostPaths(String(error)));
      process.exitCode = 1;
    }
  } finally {
    await shutdown();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("exit", onExit);
  }
}

await main().catch((error) => {
  console.error(redactSecretsAndHostPaths(String(error)));
  process.exitCode = 1;
});
