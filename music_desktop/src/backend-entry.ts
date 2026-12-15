import { execFile, spawn } from "node:child_process";
import { classifyExportError, encodeExportMp3, ExportAudioError, nativeAudioFFmpeg, probeMp3Encoder, type AudioClipRange, type ListeningAudioSource, type ListeningSource } from "./native-audio.ts";
export { copyProjectSkills, createSkillStore } from "../../music_agent_core/packages/pi-core/src/skills.ts";
import { PreviewFile, type PreviewAudio, type ReferenceAudioType } from "./preview-file.ts";
import { amtCacheDirectory, openCachedStem } from "../../music_integration/packages/core/amt-cache.ts";
import { barAt, barBeat, beatSeconds, secondsBeat } from "./transport.ts";
import type { AmtStatus, ReferenceAsset, ReferenceFactProfile, ReferenceImportInput, ReferenceImportReceipt, ReferenceSkillDraft, ReferenceSourceMode, ReferenceStem, BassPreviewReport, ExportFormat, ExportResult, LocalSound, ReferenceCalibrationInput, ReferenceDraft, ReferenceHarmonyChoice, ReferenceHarmonySource, ReferenceRange, ReferenceReading, Summary } from "./desktop-types.ts";
import { catalogSound, downloadCatalogSound } from "./sound-library.ts";
export { soundLibraryCatalog } from "./sound-library.ts";
import {
  WorkbenchCommands,
  WORKBENCH_COMMANDS,
} from "../../music_agent_core/packages/pi-core/src/workbench-commands.ts";
import { AudioReadingStore, type AudioReadingOverrides } from "../../music_agent_core/packages/runtime-core/src/audio-reading-store.ts";
import { WorkbenchStateStore } from "../../music_agent_core/packages/runtime-core/src/workbench-state.ts";
import { createDesktopChat } from "./chat-service.ts";
import { emptyPendingEdits, readJson, writeJsonAtomic, type ChatConfig, type PendingEdits } from "./context-manager.ts";
import type { EditorSelection, ChatToolEvent, LockScopeInput, ManualEdit, ProjectResultSnapshot, SyncState, VelocityEditResult } from "./sync-types.ts";
import { isReadOnlyMusicTool } from "../../music_agent_core/packages/pi-core/src/tool-read-policy.ts";
import { normalizeBatchSteps } from "../../music_agent_core/packages/pi-core/src/context-optimizer.ts";
import { createProjectSession } from "../../music_agent_core/packages/pi-core/src/project-session.ts";
import { MusicInvariantsMemory } from "../../music_agent_core/packages/music-domain/src/music-memory.ts";
import { capabilityResultBody, createMusicToolExecutor } from "../../music_agent_core/packages/pi-core/src/tool-executor.ts";
import { buildFullSongContextGuidance } from "../../music_agent_core/packages/pi-core/src/memory-sync.ts";
import { isWorkspaceRelativePath } from "../../music_agent_core/packages/runtime-core/src/local-player.ts";
import type { CapabilityRequest } from "../../music_agent_core/packages/integration-port/src/index.ts";
import {
  McpCapabilityPort,
  StdioMcpClient,
} from "../../music_agent_core/packages/integration-port/src/mcp-client.ts";
import { constants, writeFileSync, rmSync, existsSync } from "node:fs";
import {
  copyFile,
  open,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rename,
  rm,
  realpath,
  lstat,
  stat,
} from "node:fs/promises";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const referenceSelector = (asset: ReferenceAsset) => asset.previewId ? { preview_id: asset.previewId } : { bundle_id: asset.bundleId };

async function findWindowsPython(): Promise<string | undefined> {
  const dirs = (process.env.PATH ?? "").split(delimiter).map(dir => dir.trim().replace(/^"|"$/g, "")).filter(isAbsolute);
  for (const [name, args] of [["python.exe", []], ["py.exe", ["-3"]]] as const) {
    for (const dir of dirs) {
      if (basename(dir).toLowerCase() === "windowsapps") continue;
      const executable = join(dir, name);
      if (!existsSync(executable)) continue;
      try {
        const { stdout } = await promisify(execFile)(executable,
          [...args, "-I", "-S", "-X", "utf8", "-c", "import sys; print(sys.executable)"],
          { cwd: dir, timeout: 3000, maxBuffer: 4096, windowsHide: true });
        const python = stdout.trim();
        if (isAbsolute(python) && (await stat(python)).isFile()) return python;
      } catch {
        // An activation stub or an unconfigured launcher may be on PATH.
      }
    }
  }
}

let windowsPython: Promise<string | undefined> | undefined;

const referenceAudioTypes: Readonly<Record<string, ReferenceAudioType>> = {
  ".wav": "audio/wav", ".flac": "audio/flac", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
};

function stemFileName(index: number, trackName: string) {
  const cleaned = trackName.replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, "-").trim();
  const short = Array.from(cleaned).slice(0, 48).join("").replace(/[. ]+$/u, "");
  return `${String(index + 1).padStart(2, "0")} ${short || "未命名音轨"}.wav`;
}

function referenceCalibration(overrides?: AudioReadingOverrides): ReferenceCalibrationInput {
  const meter = overrides?.meter && `${overrides.meter.numerator}/${overrides.meter.denominator}`;
  return {
    bpm: overrides?.bpm,
    meter: meter === "3/4" || meter === "4/4" || meter === "6/8" ? meter : undefined,
    downbeat_seconds: overrides?.downbeat_seconds ?? undefined,
  };
}

// Specific GM presets take precedence over general instrument names.
const instrumentPresets: ReadonlyArray<readonly [string, RegExp]> = [
  ["drums_electronic", /电子(?:架子)?鼓|电鼓|电子打击乐|\b(?:electronic|electric) (?:drums?|drumkit|percussion)\b/u],
  ["drums_room", /房间鼓|\broom (?:drums?|drumkit)\b/u],
  ["synth_drum", /合成鼓|\bsynth(?:esizer)? drums?\b/u],
  ["drums_standard", /架子鼓|鼓|打击乐|\b(?:drums?|drumkit|percussion|kick|snare)\b/u],
  ["synth_bass", /合成器?(?:贝[斯司]|低音)|\bsynth(?:esizer)? bass\b/u],
  ["electric_bass_pick", /拨片.{0,4}(?:贝[斯司]|低音)|(?:贝[斯司]|低音).{0,4}拨片|\b(?:picked bass|(?:electric )?bass(?: guitar)? (?:pick|picked))\b/u],
  ["electric_bass_finger", /电贝[斯司]|电低音|指弹贝[斯司]|\b(?:electric bass|finger(?:ed|style)? bass|bass guitar)\b/u],
  ["acoustic_bass", /贝[斯司]|低音提琴|低音|\b(?:bass|double bass|contrabass)\b/u],
  ["electric_piano", /电钢琴?|电奏钢琴|\b(?:electric piano|rhodes|wurlitzer|ep)\b/u],
  ["bright_piano", /(?:明亮的?|亮音)钢琴|\bbright (?:acoustic )?piano\b/u],
  ["harpsichord", /羽管键琴|拨弦古钢琴|大键琴|\bharpsichord\b/u],
  ["drawbar_organ", /风琴|\b(?:organ|hammond)\b/u],
  ["overdriven_guitar", /(?:过载|失真)电?吉他|吉他.{0,4}(?:过载|失真)|\b(?:overdriven?|distort(?:ed|ion)) (?:electric )?guitar\b/u],
  ["nylon_guitar", /尼龙弦|古典吉他|\b(?:nylon(?: string)?|classical) (?:acoustic )?guitar\b/u],
  ["steel_guitar", /钢弦|民谣吉他|\bsteel(?: string)? (?:acoustic )?guitar\b/u],
  ["clean_electric_guitar", /电吉他|清音吉他|\b(?:clean (?:electric )?guitar|electric guitar)\b/u],
  ["steel_guitar", /原声吉他|\bacoustic guitar\b/u],
  ["nylon_guitar", /吉他|\bguitars?\b/u],
  ["pizzicato_strings", /拨弦|拨奏|\bpizzicato\b/u],
  ["slow_strings", /慢(?:速|起音)?弦|\bslow strings?\b/u],
  ["cello", /大提琴|\bcellos?\b/u],
  ["violin", /小提琴|\bviolins?\b/u],
  ["string_ensemble", /弦乐|\bstrings?\b/u],
  ["trumpet", /小号|\btrumpets?\b/u],
  ["brass_section", /铜管|\bbrass\b/u],
  ["alto_sax", /萨克斯|\bsax(?:ophone)?s?\b/u],
  ["flute", /长笛|\bflutes?\b/u],
  ["synth_lead", /合成器?主音|合成器?主奏|\bsynth(?:esizer)? lead\b/u],
  ["warm_pad", /暖音垫|暖垫|音垫|铺底|\bpads?\b/u],
];

function presetBinding(key: string) {
  const [first, second] = key.split("::");
  return second ? { sound_id:first, preset_id:second } : { sound_id:"sf2.fluidr3_gm", preset_id:first };
}
const builtinGM = "sf2.fluidr3_gm";
const importedSound = /^desktop\.[0-9a-f-]{36}$/;
type SoundResource = {
  sound_id: string;
  name: string;
  format: string;
  availability: string;
  builtin?: boolean;
  tags?: string[];
  presets?: { preset_id: string; label: string; category?: string }[];
};

function installedCatalogSound(resource: SoundResource) {
  const source = catalogSound(resource.sound_id);
  return source && resource.tags?.includes(source.sha256) ? source : undefined;
}

const soundCapabilityNotes: Readonly<Record<string, string>> = {
  "lv2.reasonablesynth": "当前引擎无法运行 LV2 乐器插件。",
  "audio.user_material": "WAV 和 FLAC 素材可在导入后的音轨上播放。",
  "sf3.unsupported": "当前引擎无法解码 SF3 音色库。",
  "sfz.unsupported": "已注册且校验通过的 SFZ 采样乐器可在设置中试听。",
};

function auditionUnavailable(resource: SoundResource): string | undefined {
  if (!["sf2", "sfz", "wavkit"].includes(resource.format))
    return "当前引擎无法试听此格式。";
  if (resource.availability !== "available")
    return "资源文件缺失、已变更或无法读取。";
  if (!resource.presets?.length) return "此音源中没有可试听的预设。";
}

function defaultPreset(name: string): string {
  const words = name.normalize("NFKC").toLowerCase().replace(/[-_\s]+/gu, " ");
  return "gm." + (instrumentPresets.find(([, pattern]) => pattern.test(words))?.[0] ?? "piano");
}

export async function openTask(
  root: string,
  resources: string,
  runtime: string,
  onAudio?: (bytes: PreviewAudio | null) => void,
  onModelEdit?: () => void,
  onToolEvent?: (event: ChatToolEvent) => void,
  onSyncChange?: (state: SyncState) => void,
) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  root = await realpath(root);
  const cancelFile = join(root, ".desktop-preview.cancel");
  const exportCancelDir = join(root, ".tmp", "export-cancel");
  const refFile = join(root, "desktop-project-ref");
  const pendingFile = join(root, "pending-manual-edits.json");
  let pending = await loadPendingEdits(pendingFile);
  let previousSessionEditSeq = pending.lastIssuedSeq;
  let editWrites = Promise.resolve();
  let unsavedEdits = false;
  let chat: Awaited<ReturnType<typeof createDesktopChat>>;
  let bassPreview: BassPreviewReport | undefined;
  let referenceReading: { summary: ReferenceReading; fileName: string; sha256: string; preview?: { id: string; savable: boolean } } | undefined;
  let referenceJob: AbortController | undefined;
  let setupJob: AbortController | undefined;
  let loadedAmt: { device?: "cpu" | "cuda"; weights: Record<string, string> } = { weights: {} };
  const amtEnv: Record<string, string> = {};
  for (const key of ["HME_AMT_PYTHON", "HME_AMT_MODEL_DIR", "HME_AMT_TIMEOUT_MS", "HME_AMT_CACHE_DIR", "HME_AMT_DEVICE"]) {
    const value = process.env[key];
    if (value) amtEnv[key] = value;
  }
  const managedModelDir = join(root, "..", "..", "amt-runtime", "models", "current");
  if (existsSync(managedModelDir)) amtEnv.HME_AMT_MODEL_DIR ??= managedModelDir;
  const pythonPath = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  const sourceRoot = resolve(resources, "../../..");
  const localAmt = resolve(resources) === join(sourceRoot, "music_desktop", "build", "runtime") &&
    existsSync(join(sourceRoot, "music_integration", "scripts", "amt_worker.py"));
  for (const directory of [join(resources, ".amt_runtime"), ...(localAmt ? [join(sourceRoot, ".amt_runtime")] : [])]) {
    const python = join(directory, "venv", ...pythonPath);
    const current = join(directory, "models", "current");
    const models = existsSync(current) ? current : join(directory, "models");
    if (isAbsolute(directory) && existsSync(python)) {
      amtEnv.HME_AMT_PYTHON ??= python;
      if (existsSync(models)) amtEnv.HME_AMT_MODEL_DIR ??= models;
      break;
    }
  }
  if (!amtEnv.HME_AMT_PYTHON) {
    const python = process.platform === "win32" ? await (windowsPython ??= findWindowsPython())
      : existsSync("/usr/bin/python3") ? "/usr/bin/python3" : undefined;
    if (python) amtEnv.HME_AMT_PYTHON = python;
  }
  amtEnv.HME_AMT_MODEL_DIR ??= managedModelDir;
  const amtWorker = join(resources, "amt_worker.py");
  const amtInstaller = join(resources, "amt_setup.py");
  const windowsEnv = process.platform === "win32" ? {
    SystemRoot: process.env.SystemRoot, LOCALAPPDATA: process.env.LOCALAPPDATA, USERPROFILE: process.env.USERPROFILE,
  } : {};
  const amtProcessEnv = () => ({
    ...windowsEnv, ...amtEnv, PATH: process.env.PATH, LANG: "C", LC_ALL: "C", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
  });

  const makeClient = () => new StdioMcpClient({
    command: runtime,
    args: [join(resources, "mcp.mjs"), "--explicit-copy-targets"],
    cwd: root,
    toolProfile: "v2",
    defaultDeadlineMs: 75_000,
    env: {
      ...windowsEnv,
      ...amtEnv,
      HME_DECODER_DIR: existsSync(join(resources, "decoders"))
        ? join(resources, "decoders")
        : process.platform === "linux"
          ? "/usr/bin"
          : process.platform === "darwin"
            ? ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"].find(dir =>
                ["ffmpeg", "ffprobe"].every(tool => existsSync(join(dir, tool)))) ?? join(resources, "decoders")
            : process.platform === "win32"
              ? (process.env.PATH ?? "").split(";").map(dir => dir.trim().replace(/^"|"$/g, "")).filter(Boolean).find(dir =>
                  ["ffmpeg.exe", "ffprobe.exe"].every(tool => existsSync(join(dir, tool)))) ?? join(resources, "decoders")
              : join(resources, "decoders"),
      HME_DESKTOP_PREVIEW_CANCEL: cancelFile,
      HME_EXPORT_CANCEL_DIR: exportCancelDir,
      ELECTRON_RUN_AS_NODE: "1",
      WORKSPACE: root,
      HME_AUDIO_BACKEND: "dummy",
      HME_ENGINE_KIND: "lite",
      ...(process.env.MUSIC_LIFECYCLE_LOG ? { MUSIC_LIFECYCLE_LOG: process.env.MUSIC_LIFECYCLE_LOG } : {}),
      HME_BINARY: join(
        resources,
        process.platform === "win32" ? "music-engine.exe" : "music-engine",
      ),
      HME_FLUIDR3_GM_SF2: join(resources, "FluidR3_GM.sf2"),
      HME_ALLOWED_SOUND_DIRS: resources,
    },
  });
  let client = makeClient();
  const memoryFile = join(root, "music_invariants.json"),
    memory = await MusicInvariantsMemory.loadFromFile(memoryFile);
  // DAW locks share the queue with tool preflight and execution so a lock
  // cannot take effect in the middle of an already dispatched write.
  let projectQueue = Promise.resolve();
  function runProject<T>(operation: () => Promise<T>): Promise<T> {
    const result = projectQueue.then(operation);
    projectQueue = result.then(() => {}, () => {});
    return result;
  }
  let port = new McpCapabilityPort(client);
  const makeSession = () => {
    const execute = createMusicToolExecutor(memory, async () => {
      await memory.saveToFile(memoryFile);
      syncChanged();
    });
    const observeScopedExports: typeof execute = Object.assign(
      (...[tool, params, request, send]: Parameters<typeof execute>) =>
        execute(tool, exportEvidenceScope(tool, params), request, send),
      execute,
    );
    return createProjectSession({
      invoke(request, signal) {
        return port.invoke({ ...request, deadline: Date.now() + desktopToolDeadline(request) }, signal);
      },
    }, observeScopedExports);
  };
  let session = makeSession();
  let workbench: WorkbenchCommands | undefined;
  const invoke = async (
    name: string,
    params: Record<string, unknown>,
    revision?: number,
  ) => {
    const result = await runProject(async () => {
      if (name === "music_sound" && params.action === "remove") {
        const current = await recoverRead(() => unwrap(session.tracks()));
        if ((current.tracks as Summary["tracks"]).some(track => track.sound_binding?.sound_id === params.sound_id))
          throw Error("音轨正在使用这个音源，请先更换音色");
      }
      const operation = async () => {
        const response = await session.invoke(name, randomUUID(), params, revision);
        if (lostSession(response.error_code)) throw Error(response.error_code);
        return response;
      };
      if (isReadOnlyMusicTool(name, params)) return recoverRead(operation);
      if (reconnectNeeded) throw Error("工程会话已断开，请先重新读取工程状态。");
      return operation();
    });
    if (!isScopedWavExport(name, params)) await workbench?.observe(name, params, result);
    return result;
  };
  const unwrap = async (result: ReturnType<typeof session.invoke>) => {
    const value = await result;
    if (value.status !== "succeeded" || value.error_code)
      throw new Error(value.error_code ?? value.status);
    return value.result as Record<string, any>;
  };
  const call = (
    tool: string,
    input: Record<string, unknown>,
    revision?: number,
  ) => unwrap(invoke(tool, input, revision));
  async function attach(ref: string) {
    bassPreview = undefined;
    if (!isWorkspaceRelativePath(ref)) throw Error("invalid_project_ref");
    // The persisted ref identifies the project. A new MCP process supplies a
    // new session and revision, so verify both before rebinding the memory.
    const opened = await unwrap(port.invoke({
      operation: "project", operation_id: randomUUID(), input: { action: "open", project_ref: ref },
    }));
    if (opened.project_ref !== ref || !validSession(opened)) throw Error("project_identity_mismatch");
    const attached = await unwrap(port.invoke({
      operation: "inspect_view", operation_id: randomUUID(),
      input: { view: "summary", include_notes: false, session_id: opened.session_id },
    }));
    if (!validSession(attached) || attached.session_id !== opened.session_id ||
        attached.revision < opened.revision || !Array.isArray(attached.tracks))
      throw Error("project_identity_mismatch");
    // Revisions restart in the new engine session. Previously recorded edits
    // are ordered by their durable edit sequence, even if their revision is higher.
    await editWrites;
    previousSessionEditSeq = pending.lastIssuedSeq;
    memory.resumeSession(attached.session_id, attached.revision);
  }
  // Reattach using the task's saved identity. Only a read is replayed, and only once.
  let reconnectNeeded = false;
  async function recoverRead<T>(read: () => Promise<T>): Promise<T> {
    if (!reconnectNeeded) {
      try { return await read(); } catch (error) {
        if (!lostSession(error)) throw error;
      }
    }
    reconnectNeeded = true;
    session.dispose();
    await client.close();
    client = makeClient();
    port = new McpCapabilityPort(client);
    session = makeSession();
    await client.connect();
    await attach(await readFile(refFile, "utf8"));
    await memory.saveToFile(memoryFile);
    clearPreviews();
    reconnectNeeded = false;
    return read();
  }
  function lostSession(error: unknown): boolean {
    return /NO_SESSION|MCP process (?:exited|stdin is closed|error)|MCP client closed/i.test(String(error));
  }
  try {
    await client.connect();
    const ref = await readFile(refFile, "utf8").catch((e) => {
      if (e.code === "ENOENT") return "";
      throw e;
    });
    let projectRef = ref;
    if (ref) {
      await attach(ref);
    } else {
      const created = await unwrap(session.create("我的创作"));
      await call("music_project", { action: "save" });
      projectRef = created.project_ref;
      await writeFile(refFile + ".tmp", created.project_ref);
      await rename(refFile + ".tmp", refFile);
    }
    const taskId = root.split(sep).at(-1)!,
      store = new WorkbenchStateStore(root, taskId, "lite");
    const s = await unwrap(session.tracks());
    if (!validSession(s) || memory.snapshot().recovery_required) throw Error("project_recovery_unconfirmed");
    await memory.saveToFile(memoryFile);
    let playing = false;
    const player = onAudio
      ? {
          get status() {
            return {
              state: playing ? ("playing" as const) : ("idle" as const),
              backend: undefined,
              elapsedSeconds: 0,
              error: undefined,
            };
          },
          async play(file: string) {
            const audio = await previewAudio(relative(root, file));
            try { onAudio(audio); } finally { releaseAudio(audio); }
            playing = true;
          },
          async stop() {
            playing = false;
            onAudio(null);
          },
        }
      : undefined;
    workbench = new WorkbenchCommands({
      player,
      taskId,
      engineKind: "lite",
      memory,
      store,
      workspace: root,
      workbenchesRoot: join(root, ".."),
      audioReadings: new AudioReadingStore(root, taskId),
      initialState: await store.update({
        active_project_ref: projectRef,
        active_project_name: "我的创作",
      }),
      resumedSummary: s,
      invoke: (tool, operation, input, signal) =>
        runProject(() => session.invoke(tool, operation, input, undefined, signal)),
    });
    chat = await createDesktopChat(
      root, resources, runtime, invokeAgentTool, chatSnapshot, contextAnchors,
      () => { syncChanged(); onModelEdit?.(); }, onToolEvent,
      pendingAt, ackEdits, syncChanged, projectResult,
    );
    await ackEdits(chat.ackedEditSeq());
  } catch (e) {
    await client.close();
    throw e;
  }
  async function artifactPath(relativePath: string, suffix: string) {
    const file = await realpath(join(root, relativePath));
    if (
      !file.startsWith((await realpath(root)) + sep) ||
      !file.endsWith(suffix)
    )
      throw new Error("invalid_artifact");
    return file;
  }
  async function getAmtStatus(signal?: AbortSignal): Promise<AmtStatus> {
    const result = await runProject(() => session.invoke("music_analyze", randomUUID(),
      { mode: "audio_transcribe", list_providers_only: true }, undefined, signal));
    const { providers } = await unwrap(Promise.resolve(result)) as { providers: AmtStatus["providers"] };
    return {
      python: amtEnv.HME_AMT_PYTHON || null, modelDir: amtEnv.HME_AMT_MODEL_DIR || null,
      providers, availableProviders: providers.filter(provider => provider.available).map(provider => provider.id),
      device: loadedAmt.device ?? providers.find(provider => provider.available && provider.device)?.device ?? "unknown",
      loadedTrustedWeights: { ...loadedAmt.weights },
    };
  }

  async function openReferenceStems(asset: ReferenceAsset): Promise<Array<Omit<ReferenceStem, "url"> & { audio: PreviewFile }>> {
    const { bundle } = await call("music_style", { action: "get_reference_bundle", ...referenceSelector(asset) });
    if (bundle.manifest.validity !== "valid") throw Error("参考素材校准已变更");
    const key = bundle.manifest.amt.stem_cache_key;
    const profile = bundle.fact_profile as ReferenceFactProfile | undefined;
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/u.test(key) || !profile) return [];
    const { start, end } = bundle.manifest.analyzed_range_seconds as ReferenceRange;
    const stems = Object.entries(profile.stems);
    if (!stems.length) return [];
    const python = amtEnv.HME_AMT_PYTHON;
    if (!python) throw Error("分轨试听需要本地 Python");
    const child = spawn(python, ["-B", amtWorker, "--stem-lease", key], {
      cwd: root, env: amtProcessEnv(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true, shell: false,
    });
    child.stdin.on("error", () => {});
    let owners = 1;
    const release = () => {
      if (--owners === 0) child.stdin.end();
    };
    const opened: Array<Omit<ReferenceStem, "url"> & { audio: PreviewFile }> = [];
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => { child.kill(); reject(Error("分轨缓存暂不可用")); }, 5000);
        child.on("error", () => { clearTimeout(timeout); reject(Error("分轨缓存暂不可用")); });
        child.once("exit", () => { clearTimeout(timeout); reject(Error("分轨缓存已失效，请重新提取")); });
        let output = "";
        child.stdout.on("data", chunk => {
          output += String(chunk);
          if (output.length > 256) { child.kill(); clearTimeout(timeout); reject(Error("分轨租约无效")); }
          if (output.includes("\n")) {
            clearTimeout(timeout);
            if (/^\{"leased":\s*true\}\s*$/u.test(output)) resolve();
            else reject(Error("分轨租约无效"));
          }
        });
      });
      const directory = amtCacheDirectory(key, amtEnv.HME_AMT_CACHE_DIR);
      const loudest = Math.max(-Infinity, ...stems.flatMap(([, metrics]) => metrics!.integrated_lufs ?? []));
      for (const [name, metrics] of stems) {
        if (!metrics || !["vocals", "drums", "bass", "guitar", "piano", "other"].includes(name)) continue;
        const file = await openCachedStem(join(directory, name + ".wav"));
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size < 44 || info.size > 300 * 44100 * 4 + 4096)
            throw Error("无效分轨音频");
          const integrated_lufs = metrics.integrated_lufs;
          owners++;
          opened.push({ name, integrated_lufs, relative_lufs: integrated_lufs === null ? null : Number((integrated_lufs - loudest).toFixed(2)),
            start_seconds: start, end_seconds: end, audio: new PreviewFile(file, info.size, release) });
        } catch (error) {
          await file.close();
          throw error;
        }
      }
      return opened;
    } catch (error) {
      for (const { audio } of opened) audio.release();
      throw error;
    } finally {
      release();
    }
  }

  async function artifact(relativePath: string, suffix: string) {
    const file = await artifactPath(relativePath, suffix);
    if ((await stat(file)).size > 32 * 1024 * 1024) throw Error("invalid_artifact");
    return new Uint8Array(await readFile(file));
  }
  async function previewAudio(relativePath: string): Promise<PreviewAudio> {
    const handle = await open(await artifactPath(relativePath, ".wav"), "r");
    let retained = false;
    try {
      const info = await handle.stat();
      if (!info.isFile() || !info.size) throw Error("invalid_artifact");
      if (info.size <= 32 * 1024 * 1024) return new Uint8Array(await handle.readFile());
      retained = true;
      return new PreviewFile(handle, info.size);
    } finally {
      if (!retained) await handle.close();
    }
  }
  function releaseAudio(audio: PreviewAudio) {
    if (!(audio instanceof Uint8Array)) audio.release();
  }
  const readSummary = () => unwrap(session.tracks());
  const summary = () => runProject(() => recoverRead(readSummary));
  async function soundResources(): Promise<SoundResource[]> {
    const { resources = [] } = await call("music_sound", { action: "catalog" });
    return resources as SoundResource[];
  }
  async function auditionPresets(soundId: string) {
    const resource = (await soundResources()).find(sound => sound.sound_id === soundId);
    if (!resource) throw Error("此创作中找不到该音源。");
    const unavailable = auditionUnavailable(resource);
    if (unavailable) throw Error(unavailable);
    return (resource.presets ?? []).map(preset => ({ id: preset.preset_id, label: preset.label }));
  }
  async function renderInstrumentPreview(binding: { sound_id: string; preset_id: string }, duration: number) {
    const out = await call("music_sound", {
      action: "preview",
      ...binding,
      duration_seconds: duration,
      artifact: "previews/desktop-instrument.wav",
    });
    return artifact(out.artifact, ".wav");
  }
  async function invokeAgentTool(name: string, params: Record<string, unknown>, revision?: number) {
    if (usesBassPreview(name, params)) return {
      status: "rejected", error_code: "desktop_bass_preview_control", retryable: false,
      recovery_hint: "请在编曲台使用「重编贝斯」，试听后由用户应用候选。",
    };
    if (changesTaskProject(name, params)) {
      return { status: "rejected", error_code: "desktop_task_owns_project", retryable: false,
        recovery_hint: "当前任务已有绑定工程，不能另建、打开或关闭。若用户要求在当前工程创作，先用 music_inspect 确认修订和已有内容，再继续创建音轨或编辑，最后 save。" };
    }
    if (revision !== undefined && params.expected_revision !== undefined && params.expected_revision !== revision) {
      return {
        status: "rejected", error_code: "stale_expected_revision", error_category: "conflict",
        retryable: false, current_revision: memory.snapshot().revision ?? revision,
        recovery_hint: "read_current_session_summary_before_any_write",
        next_action: "call music_inspect(view='summary', include_notes=false)",
      };
    }
    const result = await invoke(name, params, revision);
    return { ...capabilityResultBody(result), ...(result.revision_confirmed === false ? { revision_confirmed: false } : {}) };
  }
  function getSyncState(): SyncState {
    const snapshot = memory.snapshot();
    return {
      revision: snapshot.revision ?? 0,
      pendingManualEdits: unackedEdits().map((edit) => ({ ...edit })),
      invariants: {
        key: snapshot.key,
        mode: snapshot.mode,
        activeStyleId: snapshot.active_style_id,
        activeFormId: snapshot.active_form_id,
        songStage: snapshot.song_stage,
        sections: snapshot.sections,
        lockedScopes: snapshot.locked_scopes,
        trackRoles: snapshot.track_roles,
      },
      ...chat?.syncState(),
    };
  }
  function syncChanged() {
    onSyncChange?.(getSyncState());
  }
  function updateEdits(update: (value: PendingEdits) => PendingEdits, preserveOnFailure = false) {
    const write = editWrites.then(async () => {
      const next = update(pending);
      if (next === pending && !unsavedEdits) return;
      try {
        await writeJsonAtomic(pendingFile, next);
        pending = next;
        unsavedEdits = false;
      } catch (error) {
        if (preserveOnFailure) {
          pending = next;
          unsavedEdits = true;
        }
        throw error;
      } finally {
        syncChanged();
      }
    });
    editWrites = write.catch(() => {});
    return write;
  }
  function ackEdits(through: number) {
    return updateEdits((value) => {
      if (through <= value.lastAckedSeq) return value;
      return {
        lastIssuedSeq: Math.max(value.lastIssuedSeq, through),
        lastAckedSeq: through,
        edits: value.edits.filter((edit) => edit.seq > through),
      };
    });
  }
  function recordEdit(revision: number, description: string, trackId?: string) {
    return updateEdits((value) => {
      const seq = value.lastIssuedSeq + 1;
      const edit = {
        seq, revision, summary: description.length > 640 ? description.slice(0, 639) + "…" : description,
        trackId, timestamp: Date.now(),
      };
      return { ...value, lastIssuedSeq: seq, edits: [...value.edits, edit] };
    }, true);
  }
  async function saveManualEdit(
    result: Record<string, any>,
    description: string,
    trackId: string,
  ) {
    try {
      result = await call("music_project", { action: "save" });
    } finally {
      // A save failure still leaves the successful engine mutation in session.
      await recordEdit(result.revision, description, trackId);
    }
  }
  function unackedEdits() {
    const watermark = chat?.ackedEditSeq() ?? pending.lastAckedSeq;
    return pending.edits.filter((edit) => edit.seq > watermark);
  }
  function pendingAt(revision: number): ManualEdit[] {
    const edits = unackedEdits();
    const end = edits.findIndex((edit) => edit.seq > previousSessionEditSeq && edit.revision > revision);
    return edits.slice(0, end < 0 ? undefined : end);
  }
  async function contextAnchors() {
    const snapshot = memory.snapshot();
    return {
      invariants: memory.toCompactAnchor(),
      lockedScopes: [...snapshot.locked_scopes],
      calibration: snapshot.calibration_evidence,
      director: buildFullSongContextGuidance(memory),
      audioOverrides: await workbench?.readingOverridesContext().catch(() => undefined),
    };
  }
  async function chatSnapshot(pick?: EditorSelection) {
    const s = await summary();
    const selectedIndex = pick ? s.tracks.findIndex((t: { track_id: string }) => t.track_id === pick.track_id) : -1;
    const selectedTrack = s.tracks[selectedIndex];
    const visible = s.tracks.slice(0, 128);
    if (selectedIndex >= visible.length) visible[127] = selectedTrack;
    let selection: Omit<EditorSelection, "revision"> | undefined;
    let selectionDetail;
    if (pick && selectedTrack) {
      let objectRange: { start: number; end: number } | undefined;
      if (pick.clip_id && selectedTrack.kind === "midi") {
        const request = { view: "clips", track_id: pick.track_id };
        const view = await call("music_inspect", { ...request, clip_id: pick.clip_id, include_notes: false })
          .catch(error => String(error).includes("scoped_inspection_unavailable")
            ? call("music_inspect", request).catch(() => undefined) : undefined);
        const clip = view && view.revision === s.revision && view.clips.find((c: { clip_id: string }) => c.clip_id === pick.clip_id);
        if (clip) objectRange = { start: clip.start, end: clip.start + clip.length };
      } else if (pick.region_id && selectedTrack.kind === "audio") {
        const view = await call("music_inspect", { view: "audio_regions", track_id: pick.track_id, region_id: pick.region_id })
          .catch(() => undefined);
        const region = view && view.revision === s.revision && view.regions.find((r: { region_id: string }) => r.region_id === pick.region_id);
        if (region) objectRange = { start: region.start_beat, end: region.end_beat };
      }
      if (objectRange || (!pick.clip_id && !pick.region_id)) {
        selection = {
          track_id: pick.track_id, clip_id: pick.clip_id, region_id: pick.region_id,
          ...(pick.bar_range ? { bar_range: pick.bar_range } : {}),
        };
        const requestedRange = pick.bar_range && {
          start: barBeat(s.timeline, pick.bar_range.start_bar),
          end: barBeat(s.timeline, pick.bar_range.end_bar),
        };
        const effective = objectRange && requestedRange
          ? { start: Math.max(objectRange.start, requestedRange.start), end: Math.min(objectRange.end, requestedRange.end) }
          : objectRange ?? requestedRange;
        selectionDetail = {
          track_number: selectedIndex + 1, name: String(selectedTrack.name ?? "").slice(0, 120),
          object_beat_range: objectRange,
          ...(effective && (effective.end > effective.start ? {
            beat_range: effective,
            bar_range: {
              start_bar: barAt(s.timeline, effective.start),
              end_bar: barAt(s.timeline, Math.max(effective.start, effective.end - 1e-7)) + 1,
            },
          } : { range_disjoint: true })),
        };
      }
    }
    const tracks = visible.map((t: Record<string, any>, index: number) => ({
      track_id: t.track_id,
      track_number: t === selectedTrack ? selectedIndex + 1 : index + 1,
      name: String(t.name ?? "").slice(0, 120),
      kind: t.kind,
      note_count: t.note_count,
      cc_count: t.cc_count,
      clip_count: t.clip_count ?? t.midi_region_count ?? t.audio_region_count ?? 0,
      beat_range: t.beat_range,
      sample_range: t.sample_range,
      preset_id: t.sound_binding?.preset_id,
      volume_db: t.mix?.volume_db,
      automation_summary: t.automation_summary,
      mute: t.mix?.mute,
      solo: t.mix?.solo,
      pan: t.mix?.pan,
    }));
    const { bpm, numerator, denominator } = s.timeline;
    return {
      revision: s.revision as number,
      session_id: s.session_id as string,
      bpm,
      timeline: { bpm, numerator, denominator,
        ...(s.timeline.tempo_map?.length ? { tempo_map: s.timeline.tempo_map } : {}),
        ...(s.timeline.meter_map?.length ? { meter_map: s.timeline.meter_map } : {}) },
      ...(selection ? { selection, selection_detail: selectionDetail } : pick ? { selection_unavailable: true } : {}),
      track_count: s.tracks.length,
      tracks,
      sections: memory.snapshot().sections.map(({ id, name, role, start_bar, end_bar }) =>
        ({ id, name, role, start_bar, end_bar })),
    };
  }
  async function projectResult(revision: number, sessionId?: string) {
    const state = await summary();
    if (state.revision !== revision || state.session_id !== sessionId) return undefined;
    return summarizeProjectResult(state as Parameters<typeof summarizeProjectResult>[0]);
  }
  async function bind(track_id: string, preset: string, revision: number) {
    const result = await call(
      "music_sound",
      {
        action: "bind",
        track_id,
        ...presetBinding(preset),
      },
      revision,
    );
    await recordEdit(result.revision, `bind: ${preset}`, track_id);
    return summary();
  }
  const exportJobs = new Map<string, { abort: AbortController; work: Promise<ExportResult> }>();
  const cancelExports = () => { for (const job of exportJobs.values()) job.abort.abort(); };

  function exportFiles(format: ExportFormat, destination: string, start_bar: number, end_bar: number,
    trackIds?: string[], cancellation?: AbortSignal) {
    const jobId = randomUUID();
    const abort = new AbortController();
    const signal = cancellation ? AbortSignal.any([abort.signal, cancellation]) : abort.signal;
    const work = exportJob().finally(() => { exportJobs.delete(jobId); });
    exportJobs.set(jobId, { abort, work });
    return work;

    async function exportJob(): Promise<ExportResult> {
      const marker = join(exportCancelDir, jobId);
      const checkCancelled = () => { if (signal.aborted) throw classifyExportError(undefined, signal); };
      let temporary: string | undefined;
      let output: string | undefined;
      let renderDeadline: ReturnType<typeof setTimeout> | undefined;
      const handoff = format === "daw";
      const args = { start_bar, end_bar };
      const track_ids = trackIds?.slice();
      const cancelRender = () => {
        try { writeFileSync(marker, "", { mode: 0o600 }); }
        catch (error) { abort.abort(classifyExportError(error)); }
      };
      try {
        checkCancelled();
        if (track_ids !== undefined && (!track_ids.length || new Set(track_ids).size !== track_ids.length ||
            track_ids.some(id => typeof id !== "string" || !id.trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(id))))
          throw Error("invalid_track_ids");
        const ffmpeg = format === "mp3" ? nativeAudioFFmpeg(resources) : undefined;
        if (ffmpeg) await probeMp3Encoder(ffmpeg, signal);
        await mkdir(exportCancelDir, { recursive: true, mode: 0o700 });
        const artifacts = await runProject(async () => {
          checkCancelled();
          const before = await recoverRead(readSummary);
          const ref = await readFile(refFile, "utf8");
          if (!isWorkspaceRelativePath(ref)) throw Error("invalid_project_ref");
          const project = await realpath(join(root, ref));
          if (!project.startsWith(root + sep)) throw Error("invalid_project_ref");
          const prefix = ".tmp/export-" + jobId;
          const tempRoot = join(project, ".tmp");
          await mkdir(tempRoot, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
          if (!(await lstat(tempRoot)).isDirectory() || await realpath(tempRoot) !== tempRoot)
            throw Error("invalid_export_artifact");
          await mkdir(join(project, prefix), { mode: 0o700 });
          temporary = join(project, prefix);
          signal.addEventListener("abort", cancelRender, { once: true });
          renderDeadline = setTimeout(() => abort.abort(new ExportAudioError("export_timeout")), 15 * 60_000);
          renderDeadline.unref();
          async function render(action: string, input: Record<string, unknown>) {
            checkCancelled();
            // Formal exports have private artifacts and bypass the audition and delivery observers.
            const result = await unwrap(port.invoke({
              operation: "audition_render", operation_id: randomUUID(), expected_revision: before.revision,
              input: { action, session_id: before.session_id, export_job_id: jobId,
                ...(track_ids === undefined ? {} : { track_ids }), ...input },
              deadline: Date.now() + 17 * 60_000,
            }));
            checkCancelled();
            if (result.revision !== before.revision) throw Error("stale_export_revision");
            return result;
          }
          const stems = handoff || format === "stems"
            ? await render("export_all_stems", { directory: prefix + "/stems", ...args }) : undefined;
          const midi = handoff || format === "midi"
            ? await render("export_midi", { artifact: prefix + "/project.mid", ...(handoff ? args : {}) }) : undefined;
          const wav = format === "wav" || ffmpeg
            ? await render("export_wav", { artifact: prefix + "/mix.wav", ...args }) : undefined;
          const after = await readSummary();
          if (before.revision !== after.revision || before.session_id !== after.session_id)
            throw Error("导出期间工程已更新，请重新导出。");
          return { before, stems, midi, wav };
        });
        clearTimeout(renderDeadline);
        signal.removeEventListener("abort", cancelRender);
        checkCancelled();
        const { before, stems, midi, wav } = artifacts;
        const directory = temporary!;
        async function artifactPath(source: unknown, expected?: string) {
          if (typeof source !== "string" || !isWorkspaceRelativePath(source)) throw Error("invalid_export_artifact");
          const requested = resolve(root, source);
          const actual = await realpath(requested);
          if (actual !== requested || !actual.startsWith(directory + sep) ||
              expected && actual !== join(directory, expected) || !(await stat(actual)).isFile())
            throw Error("invalid_export_artifact");
          return actual;
        }
        const stemFiles = await Promise.all((stems?.stems ?? []).map(async (file: Record<string, string>, index: number) => ({
          source: await artifactPath(file.workspace_artifact), filename: stemFileName(index, file.track_name),
          track_id: file.track_id, track_name: file.track_name,
        }))) as Array<{ source: string; filename: string; track_id: string; track_name: string }>;
        const files: { source: string; filename: string }[] = [...stemFiles];
        if (midi) files.push({ source: await artifactPath(midi.workspace_artifact, "project.mid"), filename: "工程.mid" });
        if (wav) {
          const source = await artifactPath(wav.workspace_artifact, "mix.wav");
          if (ffmpeg) {
            const encoded = join(directory, "mix.mp3");
            await encodeExportMp3(ffmpeg, source, encoded, signal);
            if (!(await stat(encoded)).size) throw new ExportAudioError("export_encode_failed");
            files.push({ source: encoded, filename: "混音.mp3" });
          } else files.push({ source, filename: "混音.wav" });
        }
        checkCancelled();
        output = await mkdtemp(join(destination, handoff ? "Master Music 交接-" : "Master Music 导出-"));
        for (const file of files) {
          checkCancelled();
          if (file.filename === "混音.mp3") {
            const staging = join(output, ".tmp");
            await mkdir(staging, { mode: 0o700 });
            await copyFile(file.source, join(staging, file.filename));
            checkCancelled();
            await rename(join(staging, file.filename), join(output, file.filename));
            await rm(staging, { recursive: true });
          } else await copyFile(file.source, join(output, file.filename));
        }
        if (handoff) await writeFile(join(output, "交接清单.json"), JSON.stringify({
          schema_version: 1, midi: "工程.mid", sample_rate: before.timeline.sample_rate, origin_samples: 0,
          source_range: { ...args, start_samples: stems!.range.start_samples,
            end_samples: stems!.range.end_samples, revision: before.revision },
          stems: stemFiles.map(({ filename, track_id, track_name }) => ({ filename, track_id, track_name })),
        }, null, 2) + "\n", { flag: "wx" });
        checkCancelled();
        const mix = wav && (track_ids !== undefined || ffmpeg) && typeof wav.effective_track_count === "number" &&
          typeof wav.non_silent === "boolean" ? { effectiveTrackCount: wav.effective_track_count, nonSilent: wav.non_silent } : undefined;
        return { folder: basename(output), count: files.length + Number(handoff), ...(mix ? { mix } : {}) };
      } catch (error) {
        if (output) await rm(output, { recursive: true, force: true });
        throw classifyExportError(error, signal);
      } finally {
        clearTimeout(renderDeadline);
        signal.removeEventListener("abort", cancelRender);
        await Promise.all([
          temporary ? rm(temporary, { recursive: true, force: true }) : undefined,
          rm(marker, { force: true }),
        ]);
      }
    }
  }
  const cache = new Map<string, PreviewAudio>();
  function clearPreviews() {
    for (const audio of cache.values()) releaseAudio(audio);
    cache.clear();
  }
  let cachedRevision: number | undefined;
  let rendering = false,
    cancelled = false;
  function cancelPreview() {
    if (rendering) {
      cancelled = true;
      writeFileSync(cancelFile, "", { mode: 0o600 });
    }
  }
  async function renderPreview(start_bar = 0, end_bar = 4, track_id?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (rendering) throw Error("preview_busy");
    rmSync(cancelFile, { force: true });
    rendering = true;
    cancelled = false;
    signal?.addEventListener("abort", cancelPreview, { once: true });
    try {
      const { revision, tracks } = await summary();
      if (
        track_id &&
        !tracks.some(
          (track: { track_id: string }) => track.track_id === track_id,
        )
      )
        throw Error("track_missing");
      if (revision !== cachedRevision) {
        clearPreviews();
        cachedRevision = revision;
      }
      const key = JSON.stringify([start_bar, end_bar, track_id ?? "master"]);
      if (cancelled) throw Error("render_cancelled");
      const cached = cache.get(key);
      if (cached) return { revision, bytes: cached };
      const { workspace_artifact } = await call(
        "music_audition_render",
        {
          ...(track_id
            ? {
                action: "export_stem",
                track_id,
                artifact: "artifacts/desktop-stem-preview.wav",
              }
            : {
                action: "export_wav",
                artifact: "artifacts/desktop-preview.wav",
              }),
          start_bar,
          end_bar,
        },
        revision,
      );
      if (cancelled) throw Error("render_cancelled");
      const bytes = await previewAudio(workspace_artifact);
      try {
        if ((await summary()).revision !== revision)
          throw Error("工程已修改，请重新渲染");
        if (cancelled) throw Error("render_cancelled");
      } catch (error) {
        releaseAudio(bytes);
        throw error;
      }
      if (cache.size >= 4) {
        const oldest = cache.keys().next().value!;
        releaseAudio(cache.get(oldest)!);
        cache.delete(oldest);
      }
      cache.set(key, bytes);
      return { revision, bytes };
    } finally {
      signal?.removeEventListener("abort", cancelPreview);
      rendering = false;
      rmSync(cancelFile, { force: true });
    }
  }

  async function previewBass(track_id: string, start_bar: number, end_bar: number, chords: string[], revision: number, reference_harmony?: ReferenceHarmonyChoice) {
    if (rendering) throw Error("preview_busy");
    rmSync(cancelFile, { force: true });
    rendering = true;
    cancelled = false;
    bassPreview = undefined;
    let original: PreviewAudio | undefined;
    let candidate: PreviewAudio | undefined;
    let candidateId: string | undefined;
    try {
      const result = await call("music_arrange", {
        action: "preview_bass_range", track_id, start_bar, end_bar,
        ...(reference_harmony ? { reference_harmony } : chords.length ? { chords } : {}),
      }, revision) as BassPreviewReport & {
        session_id: string;
        original_artifact: string;
        candidate_artifact: string;
      };
      const { original_artifact, candidate_artifact, session_id, ...report } = result;
      candidateId = report.candidate_id;
      if (cancelled) throw Error("render_cancelled");
      original = await previewAudio(original_artifact);
      candidate = await previewAudio(candidate_artifact);
      const live = await summary();
      if (live.revision !== revision || live.session_id !== session_id) throw Error("bass_preview_expired");
      if (cancelled) throw Error("render_cancelled");
      bassPreview = report;
      return { report, original, candidate };
    } catch (error) {
      if (original) releaseAudio(original);
      if (candidate) releaseAudio(candidate);
      if (candidateId) await call("music_arrange", { action: "discard_bass_preview", candidate_id: candidateId }).catch(() => {});
      throw error;
    } finally {
      rendering = false;
      rmSync(cancelFile, { force: true });
    }
  }
  async function importAudio(
    track_id: string | null,
    authorizedFile: string,
    position: number,
    revision: number,
    inBeats = false,
  ) {
    const ext = extname(authorizedFile).toLowerCase();
    const info = await stat(authorizedFile);
    if (
      ![".wav", ".flac"].includes(ext) ||
      !info.isFile() ||
      info.size === 0 ||
      info.size > 256 * 1024 * 1024
    )
      throw Error("仅支持 256 MiB 以内的 WAV 或 FLAC");
    const state = await summary();
    if (state.revision !== revision) throw Error("stale_expected_revision");
    const timeline = state.timeline as Summary["timeline"];
    const position_samples = inBeats
      ? Math.round(beatSeconds(timeline, position) * timeline.sample_rate)
      : position;
    const dir = join(root, "media");
    await mkdir(dir, { recursive: true });
    const ref = "media/" + randomUUID() + ext;
    await copyFile(authorizedFile, join(root, ref));
    const name =
      Array.from(basename(authorizedFile).slice(0, -ext.length))
        .slice(0, 80)
        .join("")
        .trim() || "采样";
    const target = track_id === null ? { name } : { track_id };
    const result = await call(
      "music_arrange",
      { action: "import_audio", ...target, media_ref: ref, position_samples },
      revision,
    );
    await recordEdit(
      result.revision,
      `importAudio: ${basename(authorizedFile)} at sample ${position_samples}`,
      result.track_id,
    );
    return result;
  }
  async function reference(file: string) {
    const ext = extname(file).toLowerCase();
    const info = await stat(file);
    if (!info.isFile() || info.size > 256 * 1024 * 1024 ||
        !Object.hasOwn(referenceAudioTypes, ext)) throw Error("无效参考音频");
    const name = randomUUID() + ext;
    await mkdir(join(root, "references"), { recursive: true, mode: 0o700 });
    await copyFile(file, join(root, "references", name));
    return "ref://workspace_refs/" + name;
  }
  async function readReferenceSource(ref: string, name: string, segment?: ReferenceRange) {
    const { report, entry } = await workbench!.readReference(ref, segment);
    const range = entry?.analyzed_range_seconds;
    if (!entry || !range) throw Error("参考曲阅读记录未保存");
    const musical = report.musical as Pick<ReferenceReading, "tempo" | "meter" | "key"> | undefined;
    const duration = report.source_duration_seconds;
    const summary: ReferenceReading = {
      name, reference_id: basename(ref, extname(ref)), reading_key: entry.reading_key, range,
      duration_seconds: typeof duration === "number" && Number.isFinite(duration) ? duration : undefined,
      truncated: report.truncated === true, segment: !!segment,
      calibration: referenceCalibration(entry.user_overrides),
      tempo: Number.isFinite(musical?.tempo?.bpm) ? musical?.tempo : undefined,
      meter: Number.isInteger(musical?.meter?.numerator) ? musical?.meter : undefined,
      key: typeof musical?.key?.key_string === "string" ? musical.key : undefined,
    };
    return { summary, fileName: basename(ref), sha256: entry.sha256 };
  }
  async function openReferenceAudio(reference: string) {
    const source = referenceReading;
    if (!source || source.summary.reference_id !== reference) throw Error("参考曲已切换");
    const file = join(root, "references", source.fileName);
    const contentType = referenceAudioTypes[extname(file)];
    if (!contentType || (await realpath(file)) !== file) throw Error("无效参考音频");
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || !info.size || info.size > 256 * 1024 * 1024) throw Error("无效参考音频");
      return { audio: new PreviewFile(handle, info.size), contentType };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  return {
    summary,
    getSyncState,
    lockScope({ target, start_bar, end_bar, reason }: LockScopeInput) {
      return runProject(async () => {
        if (target !== "all") {
          const state = await readSummary();
          if (!(state.tracks as Summary["tracks"]).some((track) => track.track_id === target))
            throw Error("锁定目标音轨不存在");
        }
        const before = memory.snapshot();
        const lock = memory.lockScope({ target, start_bar, end_bar, reason });
        const previous = before.locked_scopes.find((item) => item.scope_id === lock.scope_id);
        if (previous?.reason === lock.reason) return lock;
        try {
          await memory.saveToFile(memoryFile);
        } catch (error) {
          if (previous) memory.lockScope(previous);
          else memory.unlockScope(lock.scope_id);
          throw error;
        }
        await recordEdit(
          before.revision ?? 0,
          `lockScope: ${lock.target} [${lock.start_bar}, ${lock.end_bar}) · ${lock.reason}`,
          lock.target === "all" ? undefined : lock.target,
        );
        return lock;
      });
    },
    unlockScope(scopeId: string) {
      return runProject(async () => {
        const before = memory.snapshot();
        const lock = before.locked_scopes.find((item) => item.scope_id === scopeId);
        if (!lock) return false;
        memory.unlockScope(scopeId);
        try {
          await memory.saveToFile(memoryFile);
        } catch (error) {
          memory.lockScope(lock);
          throw error;
        }
        await recordEdit(
          before.revision ?? 0,
          `unlockScope: ${lock.target} [${lock.start_bar}, ${lock.end_bar}) · ${scopeId}`,
          lock.target === "all" ? undefined : lock.target,
        );
        return true;
      });
    },
    async sounds(): Promise<LocalSound[]> {
      const [resources, current] = await Promise.all([soundResources(), summary()]);
      const tracks = current.tracks as Summary["tracks"];
      return resources.map(resource => {
        const id = resource.sound_id;
        const source = installedCatalogSound(resource);
        const capabilityNote = resource.builtin ? soundCapabilityNotes[id] : undefined;
        return {
          id,
          name: resource.name,
          format: resource.format,
          availability: resource.availability,
          count: resource.presets?.length ?? 0,
          origin: source ? "catalog" : importedSound.test(id) ? "imported" :
            resource.builtin || id === builtinGM ? "builtin" : "registered",
          purpose: source?.purpose ?? capabilityNote ??
            (id === builtinGM ? "内置通用 MIDI 音源，覆盖钢琴、弦乐、吉他、鼓组等基础配器。" : undefined),
          categories: [...new Set((resource.presets ?? []).flatMap(preset => preset.category ? [preset.category] : []))],
          usedBy: tracks.filter(track => track.sound_binding?.sound_id === id).map(track => track.name || track.track_id),
          removable: importedSound.test(id) || !!source,
          capabilityOnly: !!capabilityNote,
          auditionUnavailable: auditionUnavailable(resource),
        };
      });
    },
    soundPreviewPresets: auditionPresets,
    async soundPreview(soundId: string, presetId: string) {
      const presets = await auditionPresets(soundId);
      if (!presets.some(preset => preset.id === presetId)) throw Error("此音源中找不到该预设。");
      return renderInstrumentPreview({ sound_id: soundId, preset_id: presetId }, 2.25);
    },
    async installSound(id: string) {
      const source = catalogSound(id);
      if (!source) throw Error("音源不在精选索引中");
      const existing = (await soundResources()).find(resource => resource.sound_id === id);
      if (existing && !installedCatalogSound(existing)) throw Error("此创作中已有其他音源占用该编号");
      if (existing?.availability === "available") return id;
      const asset = await downloadCatalogSound(root, source);
      try {
        await call("music_sound", {
          action: "register", sound_id: id, format: "sf2", name: source.name,
          path: asset, license: source.license, tags: [source.sha256], overwrite: !!existing,
          ...(source.drumPreset ? { presets: [{
            preset_id: "sf2.b0.p0", label: source.name, bank: 0, program: 0, midi_channel: 9, category: "drums",
          }] } : {}),
        });
      } catch (error) {
        if (!existing && !reconnectNeeded) await rm(join(root, asset), { force: true });
        throw error;
      }
      return id;
    },
    async importSound(file: string) {
      if (extname(file).toLowerCase() !== ".sf2" || !(await stat(file)).isFile()) throw Error("请选择 SF2 文件");
      const id = "desktop." + randomUUID(), asset = id + ".sf2";
      await copyFile(file, join(root, asset), constants.COPYFILE_EXCL);
      try {
        await call("music_sound", { action:"register", sound_id:id, format:"sf2", name:basename(file, extname(file)), path:asset });
      } catch (error) {
        // A lost engine connection may have committed a registration. Keep its asset in that case.
        if (!reconnectNeeded) rmSync(join(root, asset), { force:true });
        throw error;
      }
      return id;
    },
    async removeSound(id: string) {
      if (!importedSound.test(id)) {
        const resource = (await soundResources()).find(sound => sound.sound_id === id);
        if (!resource || !installedCatalogSound(resource)) throw Error("仅能删除此创作导入或下载的音源");
      }
      await call("music_sound", { action:"remove", sound_id:id });
      await rm(join(root, id + ".sf2"), { force: true });
    },
    async presets() {
      const resources = await soundResources();
      return resources.filter(r => r.availability === "available" &&
          (r.sound_id === builtinGM || importedSound.test(r.sound_id) || installedCatalogSound(r)))
        .flatMap(r => (r.presets ?? []).map(v => ({ id:r.sound_id === builtinGM ? v.preset_id : r.sound_id + "::" + v.preset_id,
          label:v.label, category:v.category ?? r.name, source:r.name, soundId:r.sound_id })));
    },
    async command(text: string, config?: ChatConfig) {
      const [word, ...rest] = text.trim().slice(1).split(/\s+/u);
      if (word === "compact") return chat.compact(config);
      if (word === "help" || !Object.hasOwn(WORKBENCH_COMMANDS, word))
        return (
          "可用命令：" +
          [...Object.keys(WORKBENCH_COMMANDS), "compact", "help"]
            .map((k) => "/" + k)
            .join(" ")
        );
      const messages: string[] = [];
      await workbench!.run(
        word as keyof typeof WORKBENCH_COMMANDS,
        rest.join(" "),
        (m) => messages.push(m),
      );
      return messages.join("\n") || "已完成";
    },
    chat: chat.prompt,
    cancelChat: chat.cancel,
    steerChat: chat.steer,
    resetChat: chat.reset,
    retryChatSave: chat.retrySave,
    compactChat: chat.compact,
    saveProject: () => call("music_project", { action: "save" }),
    preview: (preset: string) => renderInstrumentPreview(presetBinding(preset), 1.5),
    bind,
    async bindDefaults() {
      let state = await summary();
      for (const track of state.tracks as Summary["tracks"]) {
        if (track.kind !== "midi" || track.sound_binding) continue;
        state = await bind(track.track_id, defaultPreset(track.name), state.revision);
      }
      return state;
    },
    async mix(
      track_id: string,
      parameter: "mute" | "solo",
      value: boolean,
      revision: number,
    ) {
      const result = await call(
        "music_mix",
        { action: "update", track_id, [parameter]: value },
        revision,
      );
      await recordEdit(result.revision, `mix: ${parameter}=${value}`, track_id);
      return summary();
    },
    async addAudio(name: string) {
      const result = await call("music_arrange", {
        action: "create_track",
        name,
        kind: "audio",
      });
      await recordEdit(result.revision, `addAudio: ${name}`, result.track_id);
      return summary();
    },
    regions: (track_id: string, waveform = false) =>
      call("music_inspect", { view: "audio_regions", track_id, waveform }),
    exportFiles,
    cancelExports,
    reference,
    async readReference(file: string): Promise<ReferenceReading> {
      const ref = await reference(file);
      const name = basename(file, extname(file)).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 72) || "参考音频";
      referenceReading = await readReferenceSource(ref, name);
      return referenceReading.summary;
    },
    currentReference: () => referenceReading?.summary ?? null,
    async readReferenceRange(reference: string, range: ReferenceRange | null) {
      const source = referenceReading;
      if (!source || source.summary.reference_id !== reference) throw Error("参考曲已切换");
      const duration = source.summary.duration_seconds;
      if (range && (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 ||
          range.end <= range.start || range.end - range.start > 600 ||
          (duration !== undefined && (range.start >= duration || range.end > duration + 0.001))))
        throw Error("请在录音内选择不超过 600 秒的分析片段，终点须晚于起点。");
      const next = await readReferenceSource("ref://workspace_refs/" + source.fileName, source.summary.name, range ?? undefined);
      if (referenceReading !== source) throw Error("参考曲已切换");
      if (next.summary.reading_key === source.summary.reading_key) {
        source.summary.segment = next.summary.segment;
      } else referenceReading = next;
      return referenceReading.summary;
    },
    referenceAudio: openReferenceAudio,
    async listeningAudioSource(source: ListeningSource, range: AudioClipRange, signal: AbortSignal): Promise<ListeningAudioSource | null> {
      signal.throwIfAborted();
      if (source.kind === "reference") {
        const reading = referenceReading;
        if (!reading || reading.summary.reading_key !== source.readingKey ||
            range.start < reading.summary.range.start || range.end > reading.summary.range.end) return null;
        return { ...await openReferenceAudio(source.referenceId), expectedSha256: reading.sha256 };
      }
      if ((await summary()).revision !== source.revision) return null;
      signal.throwIfAborted();
      const trackId = source.kind === "stem" ? source.trackId : undefined;
      const { bytes, revision } = await renderPreview(source.startBar, source.endBar, trackId, signal);
      if (revision !== source.revision) return null;
      signal.throwIfAborted();
      if (bytes instanceof PreviewFile) bytes.retain();
      return { audio: bytes, contentType: "audio/wav" };
    },
    getAmtStatus,
    async setupAmtRuntime(source: string) {
      if (setupJob) throw Error("AMT 安装正在进行");
      const modelDir = process.env.HME_AMT_MODEL_DIR || managedModelDir;
      if (!amtEnv.HME_AMT_PYTHON || !isAbsolute(amtEnv.HME_AMT_PYTHON) || !isAbsolute(modelDir) ||
          basename(modelDir) !== "current" || !existsSync(amtInstaller))
        throw Error("AMT 安装需要现有 Python 和指向模型仓库 current 的配置");
      const abort = new AbortController();
      setupJob = abort;
      try {
        const directory = await realpath(source);
        if (!(await stat(directory)).isDirectory()) throw Error("AMT 模型来源无效");
        abort.signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const child = execFile(amtEnv.HME_AMT_PYTHON, ["-B", amtInstaller, directory, dirname(modelDir)], {
            cwd: dirname(amtInstaller), env: amtProcessEnv(), timeout: 120_000, maxBuffer: 32 * 1024, windowsHide: true,
          }, error => {
            abort.signal.removeEventListener("abort", cancel);
            if (abort.signal.aborted) reject(Error("AMT 安装已取消"));
            else if (error) reject(Error("AMT 模型安装失败"));
            else resolve();
          });
          const cancel = () => { child.kill(); };
          abort.signal.addEventListener("abort", cancel, { once: true });
        });
        loadedAmt = { weights: {} };
        if (amtEnv.HME_AMT_MODEL_DIR !== modelDir) {
          amtEnv.HME_AMT_MODEL_DIR = modelDir;
          await runProject(async () => {
            reconnectNeeded = true;
            await recoverRead(readSummary);
          });
        }
        return await getAmtStatus(abort.signal);
      } finally {
        setupJob = undefined;
      }
    },
    cancelAmtSetup: () => setupJob?.abort(),
    cancelReferencePreview: () => referenceJob?.abort(),
    getReferenceStems: openReferenceStems,
    async generateReferenceSkillDraft(asset: ReferenceAsset, listeningNote?: string): Promise<ReferenceSkillDraft> {
      const draft = await call("music_style", { action: "export_reference_fact_draft", ...referenceSelector(asset) }) as ReferenceSkillDraft;
      // The optional note stays separate from the deterministic fact draft until the user edits it.
      return { ...draft, ...(listeningNote?.trim() ? { listeningNote: listeningNote.trim() } : {}) };
    },
    async importReferenceTracks(input: ReferenceImportInput): Promise<ReferenceImportReceipt> {
      const receipt = await runProject(async () => {
        const reference_import = { import_id: input.importId, track_indexes: input.trackIndexes,
          insert_beat: input.insertBeat ?? 0, apply_tempo_map: input.applyTempoMap ?? false };
        const send = (reconcile_only: boolean) => client.invokeMcpTool("music_style", {
          action: "import_reference_tracks", ...referenceSelector(input), expected_revision: input.revision,
          reference_import: { ...reference_import, reconcile_only },
        }, undefined, 75_000);
        let response: Record<string, any>;
        try {
          response = await send(false);
        } catch (error) {
          if (lostSession(error)) reconnectNeeded = true;
          response = await recoverRead(() => send(true)).catch(() => ({}));
        }
        if (response.status === "uncertain" && !response.import_id)
          response = await recoverRead(() => send(true)).catch(() => ({}));
        if (response.error_code) throw Error(response.error_code);
        if (response.import_id !== input.importId || response.source_revision !== input.revision)
          return { status: "uncertain" as const, import_id: input.importId, source_revision: input.revision,
            revision: input.revision, track_ids: [], tempo_map_applied: false };
        return response as ReferenceImportReceipt;
      });
      if (!receipt.idempotent_replay && (receipt.status === "succeeded" || receipt.status === "partial")) {
        await summary();
        await recordEdit(receipt.revision, `导入参考音轨 · ${receipt.track_ids.length} 轨`);
      }
      return receipt;
    },
    async extractReference(reading: string, { bpm, meter, downbeat_seconds }: ReferenceCalibrationInput, source_mode?: ReferenceSourceMode, signal?: AbortSignal): Promise<ReferenceDraft> {
      if (referenceJob) throw Error("参考曲提取正在进行");
      const abort = new AbortController();
      referenceJob = abort;
      const active = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      try {
        active.throwIfAborted();
        const source = referenceReading;
        if (!source || source.summary.reading_key !== reading) throw Error("参考曲已切换，请重新选择音频");
        const current = source.summary.calibration;
        const downbeat = downbeat_seconds === undefined ? current.downbeat_seconds : downbeat_seconds;
        const { range } = source.summary;
        if (downbeat != null && (!Number.isFinite(downbeat) || downbeat < range.start || downbeat >= range.end ||
            (bpm ?? current.bpm) === undefined || (meter ?? current.meter) === undefined))
          throw Error("标记首拍需要明确 BPM 和拍号，且首拍须在分析范围内");
        source.preview = undefined;
        if ((bpm !== undefined && bpm !== current.bpm) || (meter !== undefined && meter !== current.meter) ||
            (downbeat ?? undefined) !== current.downbeat_seconds) {
          const [numerator, denominator] = meter?.split("/").map(Number) ?? [];
          const entry = await workbench!.calibrateReading(reading, {
            ...(bpm !== undefined ? { bpm } : {}),
            ...(meter ? { meter: { numerator, denominator } } : {}),
            ...(downbeat_seconds !== undefined ? { downbeat_seconds } : {}),
          });
          source.summary.calibration = referenceCalibration(entry.user_overrides);
        }
        active.throwIfAborted();
        const { preview_id, bundle, amt_device, loaded_trusted_weights } = await workbench!.previewReference(reading, "auto", source.summary.name,
          { source_mode, signal: active });
        active.throwIfAborted();
        loadedAmt = { device: amt_device, weights: loaded_trusted_weights ?? {} };
        const { time_mapping, bars } = bundle.skeleton;
        const grid = time_mapping.beat_grid;
        const calibration = referenceCalibration(bundle.manifest.calibration.overrides);
        source.summary.calibration = calibration;
        const usableBars = bars.filter(({ chord }: { chord: string }) => chord.trim() && chord !== "N").length;
        const mode = bundle.manifest.amt.source_mode;
        const rawTracks = bundle.skeleton.raw_seconds?.tracks ?? [];
        const hasTranscribedNotes = (mode !== "full_mix" || bundle.manifest.amt.provider !== "deterministic_draft") &&
          bundle.skeleton.tracks.some((track: { notes: unknown[] }) => track.notes.length > 0);
        source.preview = { id: preview_id, savable: usableBars > 0 || hasTranscribedNotes };
        return {
          preview_id,
          fact_profile: bundle.fact_profile, source_mode: mode, provider: bundle.manifest.amt.provider,
          tracks: rawTracks.map(({ name, role, stem_name, notes }: { name: string; role: string; stem_name?: string; notes: unknown[] }, index: number) =>
            ({ index, name, role, stem_name, note_count: notes.length })),
          calibration_revision: bundle.manifest.calibration.revision,
          calibration_bpm: bundle.manifest.calibration.overrides.bpm,
          calibration,
          bpm: time_mapping.bpm,
          meter: time_mapping.meter,
          grid: grid && { confidence: grid.confidence, pickup: grid.anacrusisBeats },
          fixed_grid: bundle.warnings.includes("fixed_bar_grid_from_calibration"),
          confidence: bundle.confidence,
          bars: bars.length,
          usable_bars: usableBars,
          has_transcribed_notes: hasTranscribedNotes,
          first_bars: bars.slice(0, 16).map(({ index, start_seconds, end_seconds, chord, confidence }: ReferenceDraft["first_bars"][number]) =>
            ({ index, start_seconds, end_seconds, chord, confidence })),
        };
      } finally {
        referenceJob = undefined;
      }
    },
    async saveReference(preview: string, allowLowConfidence: boolean) {
      const source = referenceReading;
      if (source?.preview?.id !== preview) throw Error("参考预览已变更，请重新提取并核对");
      if (!source.preview.savable) throw Error("参考曲缺少可用的旋律或和弦，请校准后重新提取");
      const bundle = await workbench!.saveReferencePreview(preview, allowLowConfidence);
      source.preview = undefined;
      source.summary.saved = true;
      return bundle;
    },
    importAudio,
    importSample: (
      track: string | null,
      file: string,
      beat: number,
      revision: number,
    ) => importAudio(track, file, beat, revision, true),
    async setTimeline(
      bpm: number,
      numerator: number,
      denominator: number,
      revision: number,
    ) {
      const result = await call(
        "music_project",
        { action: "set_timeline", bpm, numerator, denominator },
        revision,
      );
      await recordEdit(
        result.revision,
        `setTimeline: ${bpm} BPM · ${numerator}/${denominator}`,
      );
      return summary();
    },
    async checkpoints(action: "list" | "save" | "restore", labelOrId?: string) {
      const result = await call("music_project", {
        action: "checkpoint_" + action,
        ...(action === "save" ? { label: labelOrId, full_project: true } : {}),
        ...(action === "restore" ? { checkpoint_id: labelOrId } : {}),
      });
      if (action === "restore")
        await recordEdit(
          (await summary()).revision,
          `checkpoint_restore: ${labelOrId}`,
        );
      return result;
    },
    clips: (track_id: string) =>
      call("music_inspect", { view: "clips", track_id }),
    async adjustVelocity(track_id: string, start_bar: number, end_bar: number, velocity_delta: number, revision: number) {
      const result = await call("music_arrange", {
        action: "adjust_velocity", track_id, start_bar, end_bar, velocity_delta,
      }, revision) as VelocityEditResult;
      if (result.notes_changed > 0) await recordEdit(
        result.revision,
        `第 ${start_bar + 1}–${end_bar} 小节 · ${result.notes_changed} 个音符力度 ${velocity_delta > 0 ? "+" : ""}${velocity_delta}`,
        track_id,
      );
      return result;
    },
    async edit(
      track_id: string,
      edit_action: string,
      edit_steps: unknown[],
      revision: number,
    ) {
      const result = await call(
        "music_arrange",
        { action: "desktop_edit", track_id, edit_action, edit_steps },
        revision,
      );
      await recordEdit(
        result.revision,
        `edit ${edit_action}: ${JSON.stringify(edit_steps)}`,
        track_id,
      );
      return result;
    },
    async add(name: string, preset: string) {
      const created = await call("music_arrange", {
        action: "create_track",
        name,
        kind: "midi",
      });
      const track_id = created.track_id;
      let committed = created;
      let bindError: string | undefined;
      try {
        committed = await call("music_project", { action: "save" });
        try {
          committed = await call("music_sound", {
            action: "bind",
            track_id,
            ...presetBinding(preset),
          });
        } catch (error) {
          bindError = String(error);
        }
        if (!bindError)
          committed = await call("music_project", { action: "save" });
      } finally {
        await recordEdit(
          committed.revision,
          `add: ${name}, ${committed === created || bindError ? "unbound" : preset}`,
          track_id,
        );
      }
      return {
        ...(await summary()),
        addedTrack: track_id,
        ...(bindError ? { bindError } : {}),
      };
    },
    async pan(track_id: string, value: number, revision: number) {
      const pan = Math.max(-1, Math.min(1, value));
      const result = await call(
        "music_mix",
        { action: "update", track_id, pan },
        revision,
      );
      await saveManualEdit(result, `pan: ${pan}`, track_id);
      return summary();
    },
    async gain(id: string, db: number, revision: number) {
      const result = await runProject(() => unwrap(session.gain(id, db, revision)));
      await saveManualEdit(result, `gain: ${db} dB`, id);
      return summary();
    },
    async appendNote(
      id: string,
      pitch: number,
      start: number,
      length: number,
      velocity: number,
      revision: number,
    ) {
      const { clips } = await call("music_inspect", {
        view: "clips",
        track_id: id,
      });
      const selected = clips.findLast(
        (c: any) => start >= c.start && start + length <= c.start + c.length,
      );
      const steps = selected
        ? [
            {
              op: "clip_notes",
              clip_id: selected.clip_id,
              notes: [
                {
                  pitch,
                  start: start - selected.start + selected.source_offset,
                  length,
                  velocity,
                },
              ],
            },
          ]
        : [
            { op: "clip_create", start, length },
            {
              op: "clip_notes",
              clip_id: "@created",
              notes: [{ pitch, start: 0, length, velocity }],
            },
          ];
      const result = await call(
        "music_arrange",
        {
          action: "desktop_edit",
          track_id: id,
          edit_action: "apply",
          edit_steps: steps,
        },
        revision,
      );
      await saveManualEdit(
        result,
        `appendNote: pitch=${pitch}, start=${start}, length=${length}, velocity=${velocity}`,
        id,
      );
      return summary();
    },
    async midi() {
      const { workspace_artifact } = await call("music_audition_render", {
        action: "export_midi",
        artifact: "artifacts/desktop-export.mid",
      });
      return artifact(workspace_artifact, ".mid");
    },
    renderPreview,
    async referenceHarmonySources(): Promise<ReferenceHarmonySource[]> {
      const { harmony_sources } = await call("music_style", { action: "list_reference_bundles", include_harmony_sources: true });
      return harmony_sources ?? [];
    },
    previewBass,
    async discardBassPreview(candidate_id: string) {
      if (bassPreview?.candidate_id !== candidate_id) return;
      bassPreview = undefined;
      await call("music_arrange", { action: "discard_bass_preview", candidate_id });
    },
    async applyBassPreview(candidate_id: string) {
      const preview = bassPreview;
      if (!preview || preview.candidate_id !== candidate_id) throw Error("bass_preview_expired");
      const { track_id, start_bar, end_bar, revision } = preview;
      const result = await call("music_arrange", { action: "apply_bass_preview", candidate_id, track_id, start_bar, end_bar }, revision);
      if (bassPreview === preview) bassPreview = undefined;
      await recordEdit(result.revision, `第 ${start_bar + 1}–${end_bar} 小节 · 应用贝斯候选`, track_id);
      return result;
    },
    cancelPreview,
    async render(start = 0, end = 4) {
      const audio = (await renderPreview(start, end)).bytes;
      if (!(audio instanceof Uint8Array)) throw Error("长音频请使用流式试听");
      return audio;
    },
    async close() {
      referenceJob?.abort();
      setupJob?.abort();
      cancelExports();
      await Promise.allSettled([...exportJobs.values()].map(job => job.work));
      await chat.close();
      try {
        await projectQueue;
        await ackEdits(chat.ackedEditSeq());
      } finally {
        clearPreviews();
        session.dispose();
        await client.close();
      }
    },
  };
}

export function summarizeProjectResult(state: {
  title?: string;
  revision: number;
  timeline: Summary["timeline"];
  tracks: Array<{
    kind: string;
    clip_end_beat?: number;
    beat_range?: { start: number; end: number } | null;
    sample_range?: { start: number; end: number } | null;
  }>;
}): ProjectResultSnapshot {
  const { timeline, revision, tracks, title } = state;
  let midiEnd = 0;
  let audioEnd = 0;
  for (const track of tracks) {
    if (track.kind === "midi") midiEnd = Math.max(midiEnd, track.clip_end_beat ?? 0, track.beat_range?.end ?? 0);
    else if (track.kind === "audio") audioEnd = Math.max(audioEnd, track.sample_range?.end ?? 0);
  }
  const midiBar = barAt(timeline, midiEnd);
  const audioBar = barAt(timeline, secondsBeat(timeline, audioEnd / timeline.sample_rate));
  const midiCount = midiBar + Number(barBeat(timeline, midiBar) < midiEnd);
  // Use the renderer's sample rounding to compare a sample endpoint to a bar boundary.
  const audioCount = audioBar + Number(Math.round(beatSeconds(timeline, barBeat(timeline, audioBar)) * timeline.sample_rate) < audioEnd);
  const { bpm, numerator, denominator } = timeline;
  return { ...(title ? { title } : {}), revision, trackCount: tracks.length,
    barCount: Math.max(midiCount, audioCount), bpm, numerator, denominator };
}

function isScopedWavExport(tool: string, input: Record<string, unknown>) {
  return (tool === "music_audition_render" && input.action === "export_wav" || tool === "music_export_artifact") &&
    (Array.isArray(input.track_ids) || typeof input.export_job_id === "string");
}

function exportEvidenceScope(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  if (isScopedWavExport(tool, input)) {
    // The shared evidence observer treats an explicit range as scoped. This
    // metadata stays with the observer. The request still carries the track IDs.
    return { ...input, start_beat: input.start_beat ?? 0 };
  }
  if (tool === "music_batch")
    return { ...input, steps: normalizeBatchSteps(input.steps).map(step => exportEvidenceScope(String(step.op), step)) };
  return input;
}

function changesTaskProject(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "music_project") return ["create", "open", "close"].includes(String(args.action));
  return tool === "music_batch" && normalizeBatchSteps(args.steps).some(step => changesTaskProject(String(step.op), step));
}

function usesBassPreview(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "music_arrange") return ["preview_bass_range", "apply_bass_preview", "discard_bass_preview"].includes(String(args.action));
  return tool === "music_batch" && normalizeBatchSteps(args.steps).some(step => usesBassPreview(String(step.op), step));
}

function validSession(result: Record<string, unknown>) {
  return typeof result.session_id === "string" && result.session_id.length > 0 &&
    Number.isSafeInteger(result.revision) && Number(result.revision) >= 0;
}

function desktopToolDeadline(request: CapabilityRequest): number {
  const input = request.input as Record<string, unknown> | undefined;
  const long = (name: string, params: Record<string, unknown>): boolean =>
    name === "music_audition_render" ||
    name === "music_analyze" && /^(audio|stem_audit)/.test(String(params.mode)) ||
    name === "music_style" && ["learn_audio", "learn_form_audio", "learn_reference_bundle"].includes(String(params.action)) ||
    name === "music_project" && params.action === "checkpoint_restore" ||
    name === "music_sound" && ["preview", "calibrate"].includes(String(params.action)) ||
    name === "music_batch" && Array.isArray(params.steps) &&
      params.steps.some((step) => step && typeof step === "object" && long(String(step.op), step));
  return long("music_" + request.operation, input ?? {}) ? 180_000 : 75_000;
}

async function loadPendingEdits(file: string): Promise<PendingEdits> {
  const raw = await readJson(file) as PendingEdits | undefined;
  if (raw === undefined) return emptyPendingEdits();
  if (!raw || !Number.isSafeInteger(raw.lastIssuedSeq) || !Number.isSafeInteger(raw.lastAckedSeq) ||
      raw.lastAckedSeq < 0 || raw.lastIssuedSeq < raw.lastAckedSeq || !Array.isArray(raw.edits) ||
      !raw.edits.every((edit, index) => edit && Number.isSafeInteger(edit.seq) &&
        edit.seq > (raw.edits[index - 1]?.seq ?? raw.lastAckedSeq) && edit.seq <= raw.lastIssuedSeq &&
        Number.isSafeInteger(edit.revision) && typeof edit.summary === "string"))
    throw Error("invalid_pending_manual_edits");
  return raw;
}

export async function migrateForkContext(
  source: string, staging: string, sourceRef: string, targetRef: string, taskId: string,
) {
  const memoryFile = join(source, "music_invariants.json");
  if (await readJson(memoryFile) !== undefined) {
    const original = await MusicInvariantsMemory.loadFromFile(memoryFile);
    const memory = MusicInvariantsMemory.fromSnapshot({
      ...original.snapshot(),
      session_id: undefined, calibration_evidence: undefined, anchor_gate: undefined,
      audit_revision: undefined, export_revision: undefined, active_checkpoint_id: undefined,
      checkpoints: [], transition_ids: undefined, transition_boundaries: undefined,
    });
    memory.invalidateEvidence();
    await memory.saveToFile(join(staging, "music_invariants.json"));
  }
  const pend = join(source, "pending-manual-edits.json");
  if (await readJson(pend) !== undefined)
    await writeJsonAtomic(join(staging, "pending-manual-edits.json"), await loadPendingEdits(pend));
  const store = new AudioReadingStore(source, basename(source));
  if (!existsSync(store.filePath)) return;
  const root = await realpath(source);
  const copied = new Map<string, string>();
  async function copyAsset(from: string, relativePath: string, inProject: boolean) {
    const existing = copied.get(from);
    if (existing) return existing;
    const resolved = await realpath(from);
    const info = await lstat(from);
    if (resolved !== from || !resolved.startsWith(root + sep) || !info.isFile() || info.nlink !== 1)
      throw Error("invalid_fork_audio_source");
    let target = join(staging, relativePath);
    if (inProject && existsSync(target)) {
      relativePath = targetRef + "/fork-readings/" + randomUUID() + "/" + basename(from);
      target = join(staging, relativePath);
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(from, target, constants.COPYFILE_EXCL);
    copied.set(from, relativePath);
    return relativePath;
  }
  const readings = [];
  for (const entry of await store.list()) {
    const locator = entry.source_locator;
    const reference = locator?.kind === "reference" ? locator.reference_path : entry.source_ref;
    if (reference.startsWith("ref://workspace_refs/")) {
      const file = reference.slice("ref://workspace_refs/".length);
      if (!isWorkspaceRelativePath(file)) throw Error("invalid_fork_audio_reference");
      await copyAsset(join(root, "references", file), "references/" + file, false);
    }
    if (locator?.kind === "artifact") {
      if (locator.project_ref !== sourceRef) throw Error("invalid_fork_audio_project");
      const target = await copyAsset(join(root, sourceRef, locator.artifact), targetRef + "/" + locator.artifact, true);
      readings.push({ ...entry, source_locator: { ...locator, project_ref: targetRef, artifact: target.slice(targetRef.length + 1) } });
    } else {
      readings.push(entry);
    }
  }
  await writeJsonAtomic(join(staging, "audio_readings.json"), { schema_version: 2, task_id: taskId, readings });
}
