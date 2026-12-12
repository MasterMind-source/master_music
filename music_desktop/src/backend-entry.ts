import { PreviewFile, type PreviewAudio } from "./preview-file.ts";
import { beatSeconds } from "./transport.ts";
import type { LocalSound, Summary } from "./desktop-types.ts";
import { catalogSound, downloadCatalogSound } from "./sound-library.ts";
export { soundLibraryCatalog } from "./sound-library.ts";
import {
  WorkbenchCommands,
  WORKBENCH_COMMANDS,
} from "../../music_agent_core/packages/pi-core/src/workbench-commands.ts";
import { AudioReadingStore } from "../../music_agent_core/packages/runtime-core/src/audio-reading-store.ts";
import { WorkbenchStateStore } from "../../music_agent_core/packages/runtime-core/src/workbench-state.ts";
import { createDesktopChat } from "./chat-service.ts";
import { emptyPendingEdits, readJson, writeJsonAtomic, type ChatConfig, type PendingEdits } from "./context-manager.ts";
import type { EditorSelection, ChatToolEvent, LockScopeInput, ManualEdit, SyncState } from "./sync-types.ts";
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
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { randomUUID } from "node:crypto";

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
  const refFile = join(root, "desktop-project-ref");
  const pendingFile = join(root, "pending-manual-edits.json");
  let pending = await loadPendingEdits(pendingFile);
  let previousSessionEditSeq = pending.lastIssuedSeq;
  let editWrites = Promise.resolve();
  let unsavedEdits = false;
  let chat: Awaited<ReturnType<typeof createDesktopChat>>;
  const makeClient = () => new StdioMcpClient({
    command: runtime,
    args: [join(resources, "mcp.mjs"), "--explicit-copy-targets"],
    cwd: root,
    toolProfile: "v2",
    defaultDeadlineMs: 75_000,
    env: {
      HME_DECODER_DIR: existsSync(join(resources, "decoders"))
        ? join(resources, "decoders")
        : process.platform === "linux"
          ? "/usr/bin"
          : process.platform === "darwin"
            ? ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"].find(dir =>
                ["ffmpeg", "ffprobe"].every(tool => existsSync(join(dir, tool)))) ?? join(resources, "decoders")
            : join(resources, "decoders"),
      HME_DESKTOP_PREVIEW_CANCEL: cancelFile,
      ELECTRON_RUN_AS_NODE: "1",
      WORKSPACE: root,
      HME_AUDIO_BACKEND: "dummy",
      HME_ENGINE_KIND: "lite",
      HME_BINARY: join(
        resources,
        process.platform === "win32" ? "music-engine.exe" : "music-engine",
      ),
      HME_FLUIDR3_GM_SF2: join(resources, "FluidR3_GM.sf2"),
      HME_ALLOWED_SOUND_DIRS: resources,
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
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
  const makeSession = () => createProjectSession(
    {
      invoke(request, signal) {
        return port.invoke({ ...request, deadline: Date.now() + desktopToolDeadline(request) }, signal);
      },
    },
    createMusicToolExecutor(memory, async () => {
      await memory.saveToFile(memoryFile);
      syncChanged();
    }),
  );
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
    await workbench?.observe(name, params, result);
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
      invoke: (tool, operation, input) =>
        runProject(() => session.invoke(tool, operation, input)),
    });
    chat = await createDesktopChat(
      root, resources, runtime, invokeAgentTool, chatSnapshot, contextAnchors,
      () => { syncChanged(); onModelEdit?.(); }, onToolEvent,
      pendingAt, ackEdits, syncChanged,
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
    if (changesTaskProject(name, params)) {
      return { status: "rejected", error_code: "desktop_task_owns_project", retryable: false,
        recovery_hint: "桌面任务绑定一个工程。请在工作台新建、打开或关闭任务。" };
    }
    if (revision !== undefined && params.expected_revision !== undefined && params.expected_revision !== revision) {
      return {
        status: "rejected", error_code: "stale_expected_revision", error_category: "conflict",
        retryable: false, current_revision: memory.snapshot().revision ?? revision,
        recovery_hint: "read_current_session_summary_before_any_write",
        next_action: "call music_inspect(view='summary', include_notes=false)",
      };
    }
    return capabilityResultBody(await invoke(name, params, revision));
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
    const tracks = [];
    let clipQueries = 0;
    const selectedTrack = pick && s.tracks.find((t: { track_id: string }) => t.track_id === pick.track_id);
    const visible = s.tracks.slice(0, 128);
    if (selectedTrack && !visible.includes(selectedTrack)) visible[127] = selectedTrack;
    let selection: Omit<EditorSelection, "revision"> | undefined;
    for (const t of visible) {
      const clipCount =
        t.clip_count ?? t.midi_region_count ?? t.audio_region_count ?? 0;
      let clipRanges;
      // clip_query also returns note/CC data. Limit it to small MIDI tracks
      // and a few requests per turn. Summary counts cover larger projects.
      if (
        t.kind === "midi" &&
        clipCount > 0 &&
        clipCount <= 16 &&
        t.note_count + t.cc_count <= 256 &&
        clipQueries < 8
      ) {
        clipQueries++;
        try {
          const view = await call("music_inspect", {
            view: "clips",
            track_id: t.track_id,
          });
          if (view.revision === s.revision)
            clipRanges = view.clips.map((c: Record<string, any>) => ({
              clip_id: c.clip_id,
              start: c.start,
              length: c.length,
            }));
        } catch (error) {
          // A concurrent deletion can invalidate the track between the reads.
          if ((await summary()).revision === s.revision) throw error;
        }
      }
      if (pick && t === selectedTrack) {
        // A queued message can outlive its original clip. Never silently broaden it to the whole track.
        let valid = !pick.clip_id && !pick.region_id;
        if ((pick.clip_id && t.kind === "midi") || (pick.region_id && t.kind === "audio")) {
          if (pick.clip_id && clipRanges) valid = clipRanges.some((c: { clip_id: string }) => c.clip_id === pick.clip_id);
          else if (!pick.verify && pick.revision === s.revision) valid = true;
          else {
            const view = await call("music_inspect", { view: pick.clip_id ? "clips" : "audio_regions", track_id: t.track_id })
              .catch(() => undefined);
            valid = !!view && view.revision === s.revision && (pick.clip_id
              ? view.clips.some((c: { clip_id: string }) => c.clip_id === pick.clip_id)
              : view.regions.some((r: { region_id: string }) => r.region_id === pick.region_id));
          }
        }
        if (valid) selection = { track_id: t.track_id, clip_id: pick.clip_id, region_id: pick.region_id };
      }
      tracks.push({
        track_id: t.track_id,
        name: String(t.name ?? "").slice(0, 120),
        kind: t.kind,
        note_count: t.note_count,
        clip_count: clipCount,
        clip_ranges: clipRanges,
        beat_range: t.beat_range,
        sample_range: t.sample_range,
        preset_id: t.sound_binding?.preset_id,
        volume_db: t.mix?.volume_db,
        mute: t.mix?.mute,
        solo: t.mix?.solo,
        pan: t.mix?.pan,
      });
    }
    const { bpm, numerator, denominator } = s.timeline;
    return {
      revision: s.revision as number,
      bpm,
      timeline: { bpm, numerator, denominator },
      ...(selection ? { selection } : pick ? { selection_unavailable: true } : {}),
      track_count: s.tracks.length,
      tracks,
    };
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
  async function renderPreview(start_bar = 0, end_bar = 4, track_id?: string) {
    if (rendering) throw Error("preview_busy");
    rmSync(cancelFile, { force: true });
    rendering = true;
    cancelled = false;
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
    async exportFiles(
      format: "wav" | "stems" | "midi",
      destination: string,
      start_bar: number,
      end_bar: number,
    ) {
      const stamp = randomUUID(),
        args = { start_bar, end_bar };
      const response = await call(
        "music_audition_render",
        format === "stems"
          ? {
              action: "export_all_stems",
              directory: "artifacts/stems-" + stamp,
              ...args,
            }
          : {
              action: format === "midi" ? "export_midi" : "export_wav",
              artifact:
                "artifacts/export." + (format === "midi" ? "mid" : "wav"),
              ...args,
            },
      );
      const output = await mkdtemp(join(destination, "Master Music 导出-"));
      const files = format === "stems" ? response.stems : [response];
      for (const [i, file] of files.entries()) {
        const source = await realpath(join(root, file.workspace_artifact));
        if (!source.startsWith((await realpath(root)) + sep))
          throw Error("invalid_export_artifact");
        await copyFile(
          source,
          join(
            output,
            format === "stems"
              ? "Stem-" + (i + 1) + ".wav"
              : format === "midi"
                ? "工程.mid"
                : "混音.wav",
          ),
        );
      }
      return { folder: output.split(sep).pop(), count: files.length };
    },
    async reference(file: string) {
      const ext = extname(file).toLowerCase(),
        info = await stat(file);
      if (
        !info.isFile() ||
        info.size > 256 * 1024 * 1024 ||
        ![".wav", ".flac", ".mp3", ".ogg", ".m4a"].includes(ext)
      )
        throw Error("无效参考音频");
      const dir = join(root, "references"),
        name = randomUUID() + ext;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await copyFile(file, join(dir, name));
      return "ref://workspace_refs/" + name;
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
    cancelPreview,
    async render(start = 0, end = 4) {
      const audio = (await renderPreview(start, end)).bytes;
      if (!(audio instanceof Uint8Array)) throw Error("长音频请使用流式试听");
      return audio;
    },
    async close() {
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

function changesTaskProject(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "music_project") return ["create", "open", "close"].includes(String(args.action));
  return tool === "music_batch" && normalizeBatchSteps(args.steps).some(step => changesTaskProject(String(step.op), step));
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
