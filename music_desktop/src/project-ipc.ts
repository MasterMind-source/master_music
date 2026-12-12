import { checkedSkills, type TurnPreferences } from "./composer-options";
import type { PreviewAudio } from "./preview-file";
import type { ChatReply, Desktop, SoundImportResult } from "./desktop-types";
import type { EditorSelection, ChatProgress, LockScopeInput } from "./sync-types";
import { projectFolders } from "./project-folders";
import { modelConnection } from "./model-connection";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  writeFile,
  rm,
  readFile,
  copyFile,
  rename,
  mkdtemp,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PreviewMedia } from "./media";
import { app, dialog, ipcMain, protocol, shell, type BrowserWindow } from "electron";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveReplyStyle, type ReplyStyleId } from "./reply-styles";

type ChatConfig = Awaited<ReturnType<ReturnType<typeof modelConnection>["current"]>>["config"];
function editorSelection(raw: unknown): EditorSelection | undefined {
  if (raw == null) return undefined;
  const s = raw as Partial<EditorSelection>;
  const id = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256 && !/[\x00-\x1f]/.test(v);
  if (!id(s.track_id) || !Number.isSafeInteger(s.revision) || s.revision! < 0 ||
      (s.clip_id !== undefined && !id(s.clip_id)) || (s.region_id !== undefined && !id(s.region_id)) ||
      (s.clip_id && s.region_id)) throw Error("无效编曲选区");
  return { track_id: s.track_id, revision: s.revision!, clip_id: s.clip_id, region_id: s.region_id, ...(s.verify === true ? { verify: true } : {}) };
}

type EnqueuedTurn = { id: string; abort: AbortController };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const runtimeSession = () => import(pathToFileURL(path.join(resources(), "session.mjs")).href);

type Task = {
  getSyncState(): import("./sync-types").SyncState;
  lockScope(input: LockScopeInput): ReturnType<Desktop["lockScope"]>;
  unlockScope(scopeId: string): Promise<boolean>;
  cancelPreview(): void;
  reference(file: string): Promise<string>;
  renderPreview(
    a: number,
    b: number,
    trackId?: string,
  ): Promise<{ bytes: PreviewAudio; revision: number }>;
  presets(): Promise<unknown>;
  sounds(): ReturnType<Desktop["sounds"]>;
  soundPreviewPresets(soundId: string): ReturnType<Desktop["soundPreviewPresets"]>;
  soundPreview(soundId: string, presetId: string): Promise<Uint8Array>;
  importSound(path: string): Promise<string>;
  installSound(id: string): Promise<string>;
  removeSound(id: string): Promise<void>;
  command(text: string, config?: ChatConfig): Promise<string>;
  chat(
    text: string,
    config: ChatConfig,
    delta: (s: string) => void,
    thinking: (s: string) => void,
    replyStyle?: ReplyStyleId,
    options?: { readOnly?: boolean; selection?: EditorSelection; turnId: string; signal: AbortSignal; onProgress: (event: ChatProgress) => void },
  ): Promise<ChatReply>;
  retryChatSave: (turnId: string) => ReturnType<Desktop["retryChatSave"]>;
  resetChat(): Promise<void>;
  compactChat(config?: ChatConfig): Promise<string>;
  saveProject(): Promise<unknown>;
  pan(track: string, value: number, rev: number): Promise<unknown>;
  cancelChat(): void;
  steerChat(turnId: string, text: string): Promise<void>;
  preview(preset: string): Promise<Uint8Array>;
  bindDefaults(): Promise<unknown>;
  bind(track: string, preset: string, rev: number): Promise<unknown>;
  mix(
    track: string,
    param: "mute" | "solo",
    value: boolean,
    rev: number,
  ): Promise<unknown>;
  exportFiles(
    format: string,
    destination: string,
    start: number,
    end: number,
  ): Promise<unknown>;
  regions(track: string, waveform?: boolean): Promise<unknown>;
  addAudio(name: string): Promise<unknown>;
  importAudio(
    track: string,
    file: string,
    at: number,
    rev: number,
  ): Promise<unknown>;
  importSample(
    track: string | null,
    file: string,
    beat: number,
    rev: number,
  ): Promise<unknown>;
  setTimeline(
    bpm: number,
    numerator: number,
    denominator: number,
    rev: number,
  ): Promise<unknown>;
  checkpoints(
    action: "list" | "save" | "restore",
    labelOrId?: string,
  ): Promise<unknown>;
  clips(track: string): Promise<unknown>;
  edit(
    track: string,
    action: string,
    steps: unknown[],
    revision: number,
  ): Promise<unknown>;
  summary(): Promise<unknown>;
  add(name: string, preset: string): Promise<unknown>;
  appendNote(
    id: string,
    pitch: number,
    start: number,
    length: number,
    velocity: number,
    revision: number,
  ): Promise<unknown>;
  gain(id: string, db: number, revision: number): Promise<unknown>;
  midi(): Promise<Uint8Array>;
  render(start?: number, end?: number): Promise<Uint8Array>;
  close(): Promise<void>;
};
type Session = {
  task: Task;
  lastUsed: number;
  busyChat: boolean;
  completion?: Promise<ChatReply>;
  activeChat?: EnqueuedTurn;
};
const resources = () =>
  app.isPackaged
    ? path.join(process.resourcesPath, "runtime")
    : path.resolve(__dirname, "../build/runtime");
function isScopeIdentifier(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit &&
    value === value.trim() && !/[\x00-\x1f\x7f]/u.test(value);
}

function isLockScopeInput(value: unknown): value is LockScopeInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { target, start_bar, end_bar, reason } = value as Record<string, unknown>;
  return Object.keys(value).every((key) => ["target", "start_bar", "end_bar", "reason"].includes(key)) &&
    isScopeIdentifier(target, 128) &&
    typeof start_bar === "number" && typeof end_bar === "number" &&
    Number.isFinite(start_bar) && Number.isFinite(end_bar) &&
    start_bar >= 0 && start_bar < end_bar && end_bar <= 512 &&
    (reason === undefined || (typeof reason === "string" && reason.length <= 256 && !/[\x00-\x1f\x7f]/u.test(reason)));
}

export function installProjects(
  window: () => BrowserWindow | null,
  uiFile: string,
) {
  const models = modelConnection(app.getPath("home"), app.getPath("userData"));
  const folders = projectFolders(app.getPath("userData"));
  const media = new PreviewMedia();
  protocol.handle("master-media", (request) => media.fetch(request));
  const deleted = new Set<string>();
  const sessions = new Map<string, Session>();
  const queues = new Map<string, Promise<void>>();
  const chatTurns = new Map<string, Map<string, EnqueuedTurn>>();
  let opening = Promise.resolve();
  let clock = 0;
  function emit(channel: string, id: string, payload: unknown) {
    const w = window();
    if (sessions.has(id) && w && !w.isDestroyed())
      w.webContents.send(channel, id, payload);
  }
  function changed(id: string) {
    emit("tracks-changed", id, undefined);
  }
  let closing = false;
  const uiUrl = pathToFileURL(uiFile).href;
  const providerOps = new Set([
    "providerList",
    "providerSave",
    "providerDelete",
    "providerActivate",
    "providerTest",
    "providerFetchModels",
    "modelInfo",
    "modelWW",
    "modelId",
    "modelFile",
  ]);
  async function providerOperation(op: string, args: unknown[]) {
    if (op === "providerList") return models.listState();
    if (op === "providerSave") return models.saveProvider(args[0]);
    if (op === "providerDelete") return models.deleteProvider(args[0]);
    if (op === "providerActivate") return models.activateProvider(args[0]);
    if (op === "providerTest") return models.testProvider(args[0]);
    if (op === "providerFetchModels") return models.fetchModels(args[0]);
    if (op === "modelInfo") return (await models.current()).info;
    if (op === "modelWW") return models.selectWW();
    if (op === "modelId") return models.setModel(args[0]);
    if (op === "modelFile") {
      const pick = await dialog.showOpenDialog(window()!, {
        title: "选择模型连接 .env 文件",
        properties: ["openFile", "showHiddenFiles"],
        filters: [{ name: "模型连接", extensions: ["env"] }],
      });
      return pick.canceled ? null : models.selectFile(pick.filePaths[0]);
    }
    throw Error("无效模型操作");
  }
  async function closeSession(id: string) {
    const entry = sessions.get(id);
    if (!entry) return;
    sessions.delete(id);
    media.clear(id);
    entry.task.cancelPreview();
    entry.task.cancelChat();
    await entry.completion?.catch(() => {});
    await entry.task.close();
  }
  function acquire(id: string) {
    const existing = sessions.get(id);
    if (existing) {
      existing.lastUsed = ++clock;
      return Promise.resolve(existing);
    }
    // Serialize admissions while letting work on open tasks proceed independently.
    const work = opening.then(async () => {
      if (closing) throw Error("窗口已关闭");
      if (sessions.size >= 4) {
        const oldest = [...sessions]
          .filter(([key, entry]) => !entry.busyChat && !queues.has(key))
          .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
        if (!oldest) throw Error("四个创作会话均在使用中，请等待其中一个完成");
        await closeSession(oldest[0]);
      }
      const { openTask } = await runtimeSession();
      const task: Task = await openTask(
        await folders.directory(id),
        resources(),
        process.execPath,
        (bytes: PreviewAudio | null) => {
          if (sessions.has(id))
            emit("command-audio", id, bytes ? media.issue(bytes, id) : null);
        },
        () => changed(id),
        (event: unknown) => emit("chat-tool", id, event),
        (state: unknown) => emit("sync-state", id, state),
      );
      const entry: Session = { task, lastUsed: ++clock, busyChat: false };
      sessions.set(id, entry);
      return entry;
    });
    opening = work.then(
      () => {},
      () => {},
    );
    return work;
  }
  async function copyProject(
    source: string,
    destination: string,
    extra: string[] = [],
  ) {
    try {
      await promisify(execFile)(
        path.join(
          resources(),
          process.platform === "win32" ? "music-engine.exe" : "music-engine",
        ),
        ["copy-project", source, destination, ...extra],
        {
          timeout: 120000,
          windowsHide: true,
          env: process.env.SystemRoot
            ? { SystemRoot: process.env.SystemRoot }
            : {},
        },
      );
    } catch (e) {
      let code: string;
      try {
        code = JSON.parse(String((e as { stdout?: string }).stdout)).error_code;
      } catch {
        code = "project_copy_failed";
      }
      throw Error(code);
    }
  }
  async function forkThread(id: string, entry: Session) {
    if (entry.task.getSyncState().pendingSaveTurnId) throw Error("请先补存上一轮聊天记录，再复制任务。");
    if (entry.busyChat) throw Error("请先暂停当前对话");
    const source = await folders.directory(id);
    const tasks = path.dirname(source);
    await entry.task.saveProject();
    const ref = await readFile(
      path.join(source, "desktop-project-ref"),
      "utf8",
    );
    const project = path.resolve(source, ref);
    if (!project.startsWith(source + path.sep)) throw Error("无效工程引用");
    await closeSession(id); // copy-project requires the source engine lease to be released.
    const taskId = randomUUID();
    const projectFolder = await folders.folderOf(id);
    if(projectFolder) await folders.attach(projectFolder,taskId);
    const destination = await folders.directory(taskId);
    const staging = await mkdtemp(path.join(tasks, ".fork-"));
    const targetRef = "projects/forked";
    try {
      await mkdir(path.join(staging, "projects"), { mode: 0o700 });
      const copied = path.join(staging, targetRef);
      await copyProject(project, copied, [source]);
      // The engine writes canonical media paths. Point them at the published
      // directory before publishing the complete task with a single rename.
      const manifest = path.join(copied, "project.mproj.json");
      const data = JSON.parse(await readFile(manifest, "utf8"));
      for (const track of data.tracks) {
        for (const region of track.audio_regions ?? []) {
          region.source_path = path.join(
            destination,
            targetRef,
            path.basename(region.source_path),
          );
        }
      }
      await writeFile(manifest, JSON.stringify(data));
      await copyFile(
        path.join(source, "desktop-chat.json"),
        path.join(staging, "desktop-chat.json"),
      ).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      const { migrateForkContext } = await runtimeSession();
      await migrateForkContext(source, staging, ref, targetRef, taskId);
      await writeFile(path.join(staging, "desktop-project-ref"), targetRef, {
        mode: 0o600,
      });
      await rename(staging, destination);
      return { id: taskId };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  async function run(id: string, op: string, args: unknown[], turn?: EnqueuedTurn) {
    if (closing) throw new Error("窗口已关闭");
    if (op === "importProject") {
      const select = await dialog.showOpenDialog(window()!, {
        title: "选择包含 project.mproj.json 的 Lite 工程目录",
        properties: ["openDirectory"],
      });
      if (select.canceled) return null;
      const taskId = randomUUID(), projectFolder = await folders.folderOf(id);
      if(projectFolder) await folders.attach(projectFolder, taskId);
      const source = select.filePaths[0],
        root = await folders.directory(taskId),
        ref = "projects/imported";
      await mkdir(path.join(root, "projects"), {
        recursive: true,
        mode: 0o700,
      });
      try {
        try {
          await copyProject(source, path.join(root, ref));
        } catch (e) {
          if ((e as Error).message === "ENGINE_BUSY")
            throw Error(
              "源工程正由其他进程写入。已保留原件，关闭写入者后可重试。",
            );
          if ((e as Error).message !== "external_media_authorization_required")
            throw e;
          const media = await dialog.showOpenDialog(window()!, {
            title: "此工程引用外部音频。选择允许复制素材的目录",
            properties: ["openDirectory"],
          });
          if (media.canceled) {
            await rm(root, { recursive: true, force: true });
            return null;
          }
          await copyProject(source, path.join(root, ref), [media.filePaths[0]]);
        }
        await writeFile(path.join(root, "desktop-project-ref"), ref, {
          flag: "wx",
          mode: 0o600,
        });
        return { id: taskId, title: path.basename(source) + " 副本" };
      } catch (e) {
        await rm(root, { recursive: true, force: true });
        throw e;
      }
    }
    const entry = await acquire(id);
    const task = entry.task;
    if (op === "forkThread") return forkThread(id, entry);
    if (op === "retryChatSave" && typeof args[0] === "string" && uuid.test(args[0])) return task.retryChatSave(args[0]);
    if (op === "resetChat") return task.resetChat();
    if (op === "compactChat" || op === "command" && args[0] === "/compact") {
      const pick = op === "compactChat" ? args[0] as TurnPreferences["model"] : undefined;
      const model = pick ? await models.current(pick) : await models.current().catch(() => undefined);
      return task.compactChat(model?.config);
    }
    if (
      op === "command" &&
      typeof args[0] === "string" &&
      args[0].startsWith("/") &&
      args[0].length <= 16000
    )
      return task.command(args[0]);
    if (
      op === "chat" && turn &&
      typeof args[0] === "string" &&
      args[0].trim() &&
      args[0].length <= 16000
    ) {
      if (entry.busyChat) {
        if (turn.abort.signal.aborted) return { completion: Promise.resolve({ paused: true } as const) };
        throw Error("此对话正在运行");
      }
      const preferences = (args[5] ?? {}) as TurnPreferences;
      const skills = checkedSkills(preferences.skills);
      if (preferences.ptc !== undefined && typeof preferences.ptc !== "boolean") throw Error("PTC 设置无效");
      const config = await models.current(preferences.model).then((model) => ({ ...model.config, skills, ptc: preferences.ptc !== false })).catch((error) => {
        if (!turn.abort.signal.aborted) throw error;
        return { modelId: "", baseUrl: "", protocol: "openai-completions" as const, apiKey: undefined };
      });
      if (closing) throw Error("窗口已关闭");
      entry.busyChat = true;
      entry.activeChat = turn;
      const completion = Promise.resolve()
        .then(() =>
          task.chat(
            args[0] as string,
            config,
            (text) => emit("chat-delta", id, { text, turnId: turn.id }),
            (text) => emit("chat-thinking", id, { text, turnId: turn.id }),
            resolveReplyStyle(args[1]),
            { readOnly: args[4] === true, selection: editorSelection(args[3]), turnId: turn.id, signal: turn.abort.signal,
              onProgress: (event) => emit("chat-progress", id, { turnId: turn.id, event }) },
          ),
        )
        .finally(() => {
          entry.busyChat = false;
          entry.activeChat = undefined;
          entry.completion = undefined;
          entry.lastUsed = ++clock;
        });
      entry.completion = completion;
      return { completion };
    }
    if (op === "setTimeline") {
      const [bpm, numerator, denominator, rev] = args as number[];
      if (
        typeof bpm !== "number" ||
        !Number.isFinite(bpm) ||
        bpm < 20 ||
        bpm > 300 ||
        !Number.isInteger(numerator) ||
        numerator < 1 ||
        numerator > 32 ||
        ![1, 2, 4, 8, 16, 32].includes(denominator) ||
        !Number.isSafeInteger(rev)
      )
        throw Error("无效速度或拍号");
      return task.setTimeline(bpm, numerator, denominator, rev);
    }
    if (op === "checkpoints") {
      const [action, value] = args;
      if (action === "list") return task.checkpoints(action);
      if (
        (action === "save" || action === "restore") &&
        typeof value === "string" &&
        value.trim() &&
        value.length <= 100
      )
        return task.checkpoints(action, value.trim());
      throw Error("无效快照操作");
    }
    if (op === "importSample" || op === "dropAudioSample") {
      const [track, beat, rev, dropped] = args;
      if (
        (track !== null && typeof track !== "string") ||
        typeof beat !== "number" ||
        !Number.isFinite(beat) ||
        beat < 0 ||
        beat > 100000 ||
        !Number.isSafeInteger(rev)
      )
        throw Error("无效采样导入位置");
      let file = dropped;
      if (op === "importSample") {
        const choice = await dialog.showOpenDialog(window()!, {
          properties: ["openFile"],
          filters: [{ name: "采样", extensions: ["wav", "flac"] }],
        });
        if (choice.canceled) return null;
        file = choice.filePaths[0];
      }
      if (typeof file !== "string" || !path.isAbsolute(file))
        throw Error("请选择本地 WAV 或 FLAC 文件");
      return task.importSample(track, file, beat, Number(rev));
    }
    if (op === "clips" && typeof args[0] === "string")
      return task.clips(args[0]);
    if (
      op === "edit" &&
      typeof args[0] === "string" &&
      ["apply", "undo", "redo"].includes(String(args[1])) &&
      Array.isArray(args[2]) &&
      args[2].length <= 128 &&
      Number.isSafeInteger(args[3])
    )
      return task.edit(args[0], String(args[1]), args[2], Number(args[3]));
    if (op === "bindDefaults") return task.bindDefaults();
    if (op === "sounds") return task.sounds();
    if (op === "soundPreviewPresets" && typeof args[0] === "string")
      return task.soundPreviewPresets(args[0]);
    if (op === "soundPreview" && typeof args[0] === "string" && typeof args[1] === "string")
      return task.soundPreview(args[0], args[1]);
    if (op === "installSound" && typeof args[0] === "string") return task.installSound(args[0]);
    if (op === "importSound") {
      const result = await dialog.showOpenDialog(window()!, {title:"导入 SoundFont 音源", properties:["openFile"], filters:[{ name:"SoundFont", extensions:["sf2"] }]});
      return result.canceled ? null : task.importSound(result.filePaths[0]);
    }
    if (op === "importSounds") {
      const pick = await dialog.showOpenDialog(window()!, {
        title: "添加 SoundFont 音源",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "SoundFont", extensions: ["sf2"] }],
      });
      if (pick.canceled) return null;
      const result: SoundImportResult = { added: [], failed: [] };
      for (const file of pick.filePaths) {
        try { result.added.push(await task.importSound(file)); }
        catch (error) {
          result.failed.push({ name: path.basename(file), message: error instanceof Error ? error.message : String(error) });
        }
      }
      return result;
    }
    if (op === "removeSound" && typeof args[0] === "string") return task.removeSound(args[0]);
    if (op === "presets") return task.presets();
    if (op === "syncState") return task.getSyncState();
    if (op === "lockScope") {
      if (args.length !== 1 || !isLockScopeInput(args[0]))
        throw Error("无效锁定区间");
      return task.lockScope(args[0]);
    }
    if (op === "unlockScope") {
      if (args.length !== 1 || !isScopeIdentifier(args[0], 256))
        throw Error("无效锁定区间 ID");
      return task.unlockScope(args[0]);
    }
    if (op === "summary") return task.summary();
    if (op === "midi") return task.midi();
    if (
      op === "renderUrl" &&
      (args.length === 2 ||
        (args.length === 3 &&
          (args[2] === undefined ||
            (typeof args[2] === "string" &&
              args[2].length > 0 &&
              args[2].length <= 128 &&
              !["master", "master_bus"].includes(args[2]))))) &&
      args.slice(0, 2).every(Number.isSafeInteger) &&
      Number(args[0]) >= 0 &&
      Number(args[1]) > Number(args[0])
    ) {
      const { bytes, revision } = await task.renderPreview(
        Number(args[0]),
        Number(args[1]),
        args[2] as string | undefined,
      );
      return { url: media.issue(bytes, id), revision };
    }
    if (
      op === "render" &&
      (args.length === 0 ||
        (args.length === 2 &&
          args.every(Number.isSafeInteger) &&
          Number(args[0]) >= 0 &&
          Number(args[1]) > Number(args[0]) &&
          Number(args[1]) - Number(args[0]) <= 32))
    )
      return task.render(args[0] as number, args[1] as number);
    const validPreset = (p: unknown) =>
      typeof p === "string" &&
      /^(?:(?:desktop\.[0-9a-f-]{36}|library\.[a-z0-9-]{1,64})::)?(?:gm\.[a-z0-9_]{1,64}|sf2\.b[0-9]{1,5}\.p[0-9]{1,3})$/u.test(p);
    if (op === "preview" && validPreset(args[0]))
      return task.preview(String(args[0]));
    if (
      op === "bind" &&
      typeof args[0] === "string" &&
      validPreset(args[1]) &&
      Number.isSafeInteger(args[2])
    )
      return task.bind(args[0], String(args[1]), Number(args[2]));
    if (
      op === "mix" &&
      typeof args[0] === "string" &&
      (args[1] === "mute" || args[1] === "solo") &&
      typeof args[2] === "boolean" &&
      Number.isSafeInteger(args[3])
    )
      return task.mix(args[0], args[1], args[2], Number(args[3]));
    if (
      op === "addAudio" &&
      typeof args[0] === "string" &&
      args[0].trim() &&
      args[0].length <= 80
    )
      return task.addAudio(args[0]);
    if (op === "regions" && typeof args[0] === "string")
      return task.regions(args[0], args[1] === true);
    if (
      op === "exportFiles" &&
      ["wav", "stems", "midi"].includes(String(args[0])) &&
      Number.isSafeInteger(args[1]) &&
      Number.isSafeInteger(args[2]) &&
      Number(args[1]) >= 0 &&
      Number(args[2]) > Number(args[1])
    ) {
      const choice = await dialog.showOpenDialog(window()!, {
        properties: ["openDirectory", "createDirectory"],
      });
      if (choice.canceled) return null;
      return task.exportFiles(
        String(args[0]),
        choice.filePaths[0],
        Number(args[1]),
        Number(args[2]),
      );
    }
    if (op === "reference") {
      const selected = await dialog.showOpenDialog(window()!, {
        properties: ["openFile"],
        filters: [
          {
            name: "参考音频",
            extensions: ["wav", "flac", "mp3", "ogg", "m4a"],
          },
        ],
      });
      return selected.canceled ? null : task.reference(selected.filePaths[0]);
    }
    if (
      op === "importAudio" &&
      typeof args[0] === "string" &&
      Number.isSafeInteger(args[1]) &&
      Number(args[1]) >= 0 &&
      Number.isSafeInteger(args[2])
    ) {
      const choice = await dialog.showOpenDialog(window()!, {
        properties: ["openFile"],
        filters: [{ name: "音频", extensions: ["wav", "flac"] }],
      });
      if (choice.canceled) return null;
      return task.importAudio(
        args[0],
        choice.filePaths[0],
        Number(args[1]),
        Number(args[2]),
      );
    }
    if (
      op === "add" &&
      typeof args[0] === "string" &&
      args[0].trim() &&
      args[0].length <= 80 &&
      validPreset(args[1])
    )
      return task.add(args[0], String(args[1]));
    if (
      op === "note" &&
      typeof args[0] === "string" &&
      args[0].length <= 128 &&
      args.slice(1).every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      const [pitch, start, length, velocity, revision] = args.slice(
        1,
      ) as number[];
      if (
        args.length === 6 &&
        Number.isInteger(pitch) &&
        pitch >= 0 &&
        pitch <= 127 &&
        start >= 0 &&
        start <= 100000 &&
        length > 0 &&
        length <= 10000 &&
        Number.isInteger(velocity) &&
        velocity >= 1 &&
        velocity <= 127 &&
        Number.isSafeInteger(revision)
      )
        return task.appendNote(
          args[0],
          pitch,
          start,
          length,
          velocity,
          revision,
        );
    }
    if (
      op === "pan" &&
      typeof args[0] === "string" &&
      args[0].length <= 128 &&
      typeof args[1] === "number" &&
      Number.isFinite(args[1]) &&
      Number.isSafeInteger(args[2])
    )
      return task.pan(args[0], args[1], Number(args[2]));
    if (
      op === "gain" &&
      typeof args[0] === "string" &&
      args[0].length <= 128 &&
      typeof args[1] === "number" &&
      Number.isFinite(args[1]) &&
      args[1] >= -120 &&
      args[1] <= 6 &&
      Number.isSafeInteger(args[2])
    )
      return task.gain(args[0], args[1], Number(args[2]));
    throw new Error("无效工程操作");
  }
  ipcMain.handle("desktop-project", async (event, id, op, ...args) => {
    if (
      !window() ||
      event.sender !== window()!.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame.url !== uiUrl ||
      typeof id !== "string" ||
      !uuid.test(id)
    )
      throw new Error("无效任务");
    if (closing) throw Error("窗口已关闭");
    if (op === "pickProjectFolder") {
      const picked = await dialog.showOpenDialog(window()!, {title:"选择项目文件夹",properties:["openDirectory","createDirectory"]});
      return picked.canceled ? null : folders.register(picked.filePaths[0]);
    }
    if (op === "newFolderChat" && typeof args[0] === "string") {
      const taskId = randomUUID(); await folders.attach(args[0],taskId); return taskId;
    }
    if (providerOps.has(op)) return providerOperation(op, args);
    if (op === "soundLibraryCatalog" || op === "openSoundSource") {
      const { soundLibraryCatalog } = await runtimeSession();
      const catalog = soundLibraryCatalog() as Awaited<ReturnType<Desktop["soundLibraryCatalog"]>>;
      if (op === "soundLibraryCatalog") return catalog;
      const sound = catalog.find(sound => sound.id === args[0]);
      if (!sound) throw Error("音源不在精选索引中");
      return shell.openExternal(sound.source);
    }
    if (op === "cancelPreview") return sessions.get(id)?.task.cancelPreview();
    if (op === "steerChat") {
      const entry = sessions.get(id);
      if (!entry || entry.activeChat?.id !== args[0] || typeof args[0] !== "string" || typeof args[1] !== "string")
        throw Error("当前回合不匹配");
      return entry.task.steerChat(args[0], args[1]);
    }
    if (op === "cancelChat") {
      const turns = chatTurns.get(id);
      const target = typeof args[0] === "string" ? turns?.get(args[0]) :
        sessions.get(id)?.activeChat ?? turns?.values().next().value;
      target?.abort.abort();
      return;
    }
    let turn: EnqueuedTurn | undefined;
    if (op === "chat") {
      const idFromRenderer = args[2];
      if (idFromRenderer !== undefined && (typeof idFromRenderer !== "string" || !uuid.test(idFromRenderer)))
        throw Error("无效对话轮次");
      const turnId = typeof idFromRenderer === "string" ? idFromRenderer : randomUUID();
      const turns = chatTurns.get(id) ?? new Map<string, EnqueuedTurn>();
      if (turns.has(turnId)) throw Error("此对话正在运行");
      turn = { id: turnId, abort: new AbortController() };
      turns.set(turnId, turn);
      chatTurns.set(id, turns);
    }
    const work = (queues.get(id) ?? Promise.resolve()).then(async () => {
      if (deleted.has(id)) {
        if (op === "deleteThread") return;
        throw Error("对话已删除");
      }
      if (op === "deleteThread") {
        await closeSession(id);
        await rm(await folders.directory(id), {
          recursive: true,
          force: true,
        });
        deleted.add(id);
        return;
      }
      const value = await run(id, op, args, turn);
      if (op === "installSound" || op === "removeSound" ||
          (op === "importSound" && value) || (op === "importSounds" && (value as SoundImportResult | null)?.added.length))
        emit("sounds-changed", id, undefined);
      if (
        [
          "command",
          "edit",
          "bind",
          "bindDefaults",
          "mix",
          "addAudio",
          "importAudio",
          "importSample",
          "dropAudioSample",
          "setTimeline",
          "add",
          "gain",
          "pan",
          "note",
        ].includes(op) ||
        (op === "checkpoints" && args[0] === "restore")
      )
        changed(id);
      return value;
    });
    const settled = work.then(
      () => {},
      () => {},
    );
    queues.set(id, settled);
    void settled.then(() => {
      if (queues.get(id) === settled) queues.delete(id);
    });
    if (!turn) return work;
    const turnId = turn.id;
    return work.then((value) => (value as { completion: Promise<ChatReply> }).completion)
      .catch(error => {
        // Electron drops custom Error fields on invoke rejection. Return terminal
        // failures as data so the renderer does not depend on progress-event timing.
        if (typeof error?.retryable !== "boolean" || typeof error.code !== "string") throw error;
        return { failure: { code: error.code, message: error.message, retryable: error.retryable,
          resume: error.resume === true }, text: error.text };
      })
      .finally(() => {
        const turns = chatTurns.get(id);
        turns?.delete(turnId);
        if (!turns?.size) chatTurns.delete(id);
      });
  });
  return async () => {
    closing = true;
    for (const turns of chatTurns.values()) for (const turn of turns.values()) turn.abort.abort();
    for (const { task } of sessions.values()) {
      task.cancelPreview();
      task.cancelChat();
    }
    await Promise.all(queues.values());
    await Promise.allSettled([...sessions.keys()].map(closeSession));
  };
}
