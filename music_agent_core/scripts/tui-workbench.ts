import { mkdir, realpath } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { prepareHqPacksRoot } from "../packages/pi-core/src/sound-installer.ts";
import { buildAllowedSoundDirs } from "../packages/pi-core/src/hq-packs.ts";
import { reopenWorkbenchProject } from "../packages/pi-core/src/workbench-commands.ts";
import type { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { filterAllowedAudioDirs } from "../packages/runtime-core/src/audio-reference.ts";
import { assertIsolatedEnvironment, assertIsolatedPath, redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";
import { WorkbenchStateStore } from "../packages/runtime-core/src/workbench-state.ts";
import type { resolveTuiEngineConfig } from "./music-engine-env.ts";

export { resolveAllowedAudioDirs, toAuthorizedAudioRef } from "../packages/runtime-core/src/audio-reference.ts";

const projectRoot = resolve(import.meta.dirname, "..");
export const workbenchesRoot = join(projectRoot, "build", "workbench");
export const hqPacksRoot = join(projectRoot, "build", "hq_sound_packs");

/** Private launch-only values; never include this object in workbench state or notices. */
export function amtProcessEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(["HME_AMT_PYTHON", "HME_AMT_MODEL_DIR", "HME_AMT_TIMEOUT_MS"]
    .flatMap((key) => env[key] === undefined ? [] : [[key, env[key]]]));
}

export function tuiArgument(args: string[], name: string, fallback?: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(name + " 缺少参数");
  return value;
}

export async function initTuiIsolation(taskId: string, customRoot?: string) {
  if (!taskId.trim() || taskId === "." || taskId === ".." || /[/\\\u0000-\u001f\u007f]/u.test(taskId)) {
    throw new Error("--task 需要不含路径分隔符的任务名");
  }
  const slug = taskId.replace(/[^a-zA-Z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  const directory = !slug || slug === "." || slug === ".." ? "music-tui" : slug;
  const root = resolve(customRoot ?? process.env.A07_ISOLATION_ROOT ?? process.env.ISOLATION_ROOT ?? join(workbenchesRoot, directory));
  const env = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    PI_CODING_AGENT_DIR: join(root, "pi-agent"),
    PI_CODING_AGENT_SESSION_DIR: join(root, "pi-sessions"),
    TMPDIR: join(root, "tmp"),
    PATH: "/usr/bin:/bin",
  };
  assertIsolatedEnvironment(root, env);
  for (const entry of ["events", "traces", "music_invariants.json", "workbench_state.json", "audio_readings.json", "preferences.json", "mcp-workspace"]) {
    assertIsolatedPath(root, join(root, entry), entry);
  }
  for (const suffix of [".events.json", ".events.json.lock"]) {
    assertIsolatedPath(root, join(root, "events", taskId + suffix), "任务事件");
  }
  await Promise.all(Object.entries(env).filter(([key]) => key !== "PATH").map(([, dir]) => mkdir(dir, { recursive: true })));
  delete process.env.PI_PACKAGE_DIR;
  Object.assign(process.env, env, { PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" });
  return root;
}

export async function connectTuiMcp(
  root: string, config: ReturnType<typeof resolveTuiEngineConfig>, toolProfile: "v2" = "v2", signal?: AbortSignal, allowedAudioDirs: readonly string[] = [],
  amtEnv = amtProcessEnvironment(), packsRoot = hqPacksRoot,
) {
  const workspace = join(root, "mcp-workspace");
  assertIsolatedPath(root, workspace, "MCP workspace");
  await mkdir(workspace, { recursive: true });
  packsRoot = await prepareHqPacksRoot(packsRoot);
  const audioDirs = filterAllowedAudioDirs(allowedAudioDirs, await realpath(workspace));
  const integrationDir = resolve(process.env.MUSIC_INTEGRATION_DIR ?? join(projectRoot, "..", "music_integration"));
  const connect = async (backend: "dummy" | "jack") => {
    signal?.throwIfAborted();
    const client = new StdioMcpClient({
      command: process.execPath,
      args: ["--import", "tsx", "packages/mcp-server/index.ts"],
      cwd: integrationDir,
      env: {
        ...amtProcessEnvironment(amtEnv),
        MUSIC_MCP_TOOL_PROFILE: "v2",
        PATH: "/usr/bin:/bin", HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME,
        XDG_STATE_HOME: process.env.XDG_STATE_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
        HME_ENGINE_KIND: config.kind, HME_BINARY: config.binary, HME_AUDIO_BACKEND: backend,
        HME_ALLOWED_SOUND_DIRS: buildAllowedSoundDirs(packsRoot),
        HME_ALLOWED_AUDIO_DIRS: audioDirs.join(delimiter),
        WORKSPACE: workspace,
        ...(backend === "jack" && process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
      },
      toolProfile, hqPacksRoot: packsRoot, defaultDeadlineMs: 120_000,
    });
    await client.connect(signal);
    return new McpCapabilityPort(client);
  };
  try {
    return { port: await connect(config.backend), backend: config.backend, workspace, allowedAudioDirs: audioDirs };
  } catch (error) {
    if (config.backend !== "jack" || signal?.aborted || !/realtime_backend_unavailable|audio_backend_unavailable/iu.test(String(error))) throw error;
    return {
      port: await connect("dummy"), backend: "dummy" as const, workspace, allowedAudioDirs: audioDirs,
      fallbackNotice: "JACK/PipeWire 不可用，已切换为 Dummy，可使用 /play 本地试听",
    };
  }
}

export async function restoreTuiWorkbench(
  store: WorkbenchStateStore,
  engine: "lite" | "ardour",
  memory: MusicInvariantsMemory,
  port?: McpCapabilityPort,
) {
  const previous = await store.load();
  if (!previous.active_project_ref) return { state: await store.update({ engine_kind: engine }) };
  if (!port) return { state: previous };
  try {
    const summary = await reopenWorkbenchProject(port, previous.active_project_ref);
    memory.resumeSession(summary.session_id, summary.revision);
    memory.setRecoveryRequired(false);
    if (typeof summary.timeline?.bpm === "number") memory.updateTimeline({ bpm: summary.timeline.bpm });
    const state = await store.update({
      engine_kind: engine,
      ...(previous.engine_kind !== engine || previous.last_exported_revision !== summary.revision ? { last_exported_revision: undefined } : {}),
    });
    return { state, summary };
  } catch (error) {
    return { state: previous, warning: "自动续开工程失败 " + String(redactSecretsAndHostPaths(String(error))) };
  }
}
