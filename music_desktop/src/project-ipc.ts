import { isTheme, saveTheme, themeBackground, readSongMeta, writeSongMeta } from "./preferences";
import { ListenRefineLease } from "./listen-lease";
import { roundLimit, type Phase, type RefineOptions, type RefineState } from "./listen-contract";
import { printScore } from "./score-print";
import { scoreGrids, type ScoreGrid, audioPresets, type AudioPreset, isReferenceMeter, type MixerEdit, type MixOptions, type MixBinding, type MixWindow, type MixResult } from "./desktop-types.js";
import { AUDIO_MAX_BYTES, AudioError, NativeAudio, audioFailure, nativeAudioFFmpeg, type AudioClipRange, type ListeningAudioSource, type ListeningRequest, type ListeningSource } from "./native-audio";
import type { SkillStore } from "../../music_agent_core/types.js" with { "resolution-mode": "import" };
import { checkedCreationMode, checkedSkills, type CreationMode, type ModelPick, type TurnPreferences } from "./composer-options";
import type { PreviewAudio, PreviewFile, ReferenceAudioType } from "./preview-file";
import type { StyleGuidance, StyleRequest } from "./desktop-types";
import type { VersionPage, ProjectVersion, ImportedSample, SampleProgress, BassPreviewReport, ChatReply, Desktop, ExportFormat, ExportResult, MidiImportDraft, MidiImportPreview, MidiImportResult, MidiPreviewOptions, ReferenceAsset, ReferenceCalibrationInput, ReferenceHarmonyChoice, ReferenceImportInput, ReferenceRange, ReferenceSourceMode, ReferenceStem, SoundImportResult } from "./desktop-types";
import type { EditorSelection, ChatProgress, LockScopeInput } from "./sync-types";
import { projectFolders } from "./project-folders";
import { modelConnection } from "./model-connection";
import { connectionFetch } from "./network";
import { Telemetry } from "./telemetry";
import { writeJsonAtomic } from "./atomic-json";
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
import { isMixerEdit } from "./mixer-edit";
import { PreviewMedia } from "./media";
import { app, clipboard, dialog, ipcMain, Notification, protocol, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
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
  const range = s.bar_range;
  if (range !== undefined && !validBarRange(range?.start_bar, range?.end_bar)) throw Error("无效小节范围");
  return {
    track_id: s.track_id, revision: s.revision!, clip_id: s.clip_id, region_id: s.region_id,
    ...(range ? { bar_range: { start_bar: range.start_bar, end_bar: range.end_bar } } : {}),
    ...(s.verify === true ? { verify: true } : {}),
  };
}

function validBarRange(start: unknown, end: unknown) {
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && Number(start) >= 0 && Number(end) > Number(start);
}
type EnqueuedTurn = { id: string; abort: AbortController };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const runtimeSession = () => import(pathToFileURL(path.join(resources(), "session.mjs")).href);

type PublishMix = (before: PreviewAudio, after: PreviewAudio) => ReturnType<PreviewMedia["issueMix"]>;
type Task = {
  renameProject(name: string, revision: number): Promise<void>;
  optimizeMix(config: ChatConfig, note: string, revision: number, signal: AbortSignal,
    publish: PublishMix, options?: MixOptions): Promise<MixResult>;
  previewMix(binding: Partial<MixBinding>, range: MixWindow | undefined, publish: PublishMix): Promise<MixResult>;
  applyMix(binding: MixBinding, publish: PublishMix): Promise<MixResult>;
  discardMix(binding: Partial<MixBinding>): Promise<void>;
  refreshMix(revision: number, publish: PublishMix): Promise<MixResult>;
  resignMix(publish: PublishMix): MixResult;
  mixerEdit(edit: MixerEdit, revision: number): Promise<void>;
  listenRefine(audio: NativeAudio, config: ChatConfig, options: RefineOptions, auto: boolean, run: string,
    signal: AbortSignal, report: (phase: Phase) => void, current: () => Promise<number>): Promise<Partial<RefineState>>;
  listeningAudioSource(source: ListeningSource, range: AudioClipRange, signal: AbortSignal): Promise<ListeningAudioSource | null>;
  getSyncState(): import("./sync-types").SyncState;
  reopen(): Promise<unknown>;
  timeline(): ReturnType<Desktop["timeline"]>;
  diagnostics(version: string): Record<string, unknown>;
  lockScope(input: LockScopeInput): ReturnType<Desktop["lockScope"]>;
  unlockScope(scopeId: string): Promise<boolean>;
  cancelPreview(): void;
  invalidateSounds(): void;
  reference(file: string): Promise<string>;
  readReference(file: string): ReturnType<Desktop["readReference"]>;
  currentReference(): ReturnType<Desktop["currentReference"]>;
  listReferenceBundles(): ReturnType<Desktop["listReferenceBundles"]>;
  selectReferenceBundle(bundleId: string): ReturnType<Desktop["selectReferenceBundle"]>;
  readReferenceRange(reference: string, range: ReferenceRange | null): ReturnType<Desktop["readReferenceRange"]>;
  referenceAudio(reference: string): Promise<{ audio: PreviewFile; contentType: ReferenceAudioType }>;
  extractReference(reading: string, calibration: ReferenceCalibrationInput, mode?: ReferenceSourceMode, signal?: AbortSignal): ReturnType<Desktop["extractReference"]>;
  cancelReferencePreview(): void;
  cancelAmtSetup(): void;
  getAmtStatus(): ReturnType<Desktop["getAmtStatus"]>;
  setupAmtRuntime(source: string): ReturnType<Desktop["setupAmtRuntime"]>;
  getReferenceStems(asset: ReferenceAsset): Promise<Array<Omit<ReferenceStem, "url"> & { audio: PreviewFile }>>;
  importReferenceTracks(input: ReferenceImportInput): ReturnType<Desktop["importReferenceTracks"]>;
  generateReferenceSkillDraft(asset: ReferenceAsset, listeningNote?: string): ReturnType<Desktop["generateReferenceSkillDraft"]>;
  saveReference(preview: string, allowLowConfidence: boolean): ReturnType<Desktop["saveReference"]>;
  renderPreview(
    a: number,
    b: number,
    trackId?: string,
  ): Promise<{ bytes: PreviewAudio; revision: number; meter?: import("./desktop-types").MasterReading }>;
  presets(): Promise<unknown>;
  sounds(): ReturnType<Desktop["sounds"]>;
  soundPreviewPresets(soundId: string): ReturnType<Desktop["soundPreviewPresets"]>;
  soundPreview(soundId: string, presetId: string): Promise<Uint8Array>;
  importSound(path: string): Promise<string>;
  installSound(id: string, proxyFor: (url: URL) => URL | undefined): Promise<string>;
  renameSound(id: string, name: string): Promise<void>;
  relinkSound(id: string, path: string): Promise<string>;
  removeSound(id: string): Promise<void>;
  command(text: string, config?: ChatConfig): Promise<string>;
  styleCommand(request: Exclude<StyleRequest, { action: "cancel" }>, signal: AbortSignal):
    Promise<StyleGuidance & { commandStatus?: string }>;
  cancelGuidance(): void;
  chat(
    text: string,
    config: ChatConfig,
    delta: (s: string) => void,
    thinking: (s: string) => void,
    replyStyle?: ReplyStyleId,
    options?: { creationMode?: CreationMode; referenceAction?: string; readOnly?: boolean; selection?: EditorSelection; turnId: string; signal: AbortSignal;
      isListeningActive: () => boolean; onProgress: (event: ChatProgress) => void },
  ): Promise<ChatReply>;
  retryChatSave: (turnId: string) => ReturnType<Desktop["retryChatSave"]>;
  resetChat(): Promise<void>;
  compactChat(config?: ChatConfig): Promise<string>;
  saveProject(): Promise<unknown>;
  pan(track: string, value: number, rev: number): Promise<unknown>;
  adjustVelocity(track: string, start: number, end: number, delta: number, revision: number): ReturnType<Desktop["adjustVelocity"]>;
  referenceHarmonySources(): ReturnType<Desktop["referenceHarmonySources"]>;
  previewBass(track: string, start: number, end: number, chords: string[], revision: number, reference?: ReferenceHarmonyChoice): Promise<{
    report: BassPreviewReport;
    original: PreviewAudio;
    candidate: PreviewAudio;
  }>;
  applyBassPreview(candidate: string): ReturnType<Desktop["applyBassPreview"]>;
  discardBassPreview(candidate: string): Promise<void>;
  cancelChat(): void;
  steerChat(turnId: string, text: string, creationMode?: CreationMode): Promise<void>;
  preview(preset: string): Promise<Uint8Array>;
  bindDefaults(): Promise<unknown>;
  bind(track: string, preset: string, rev: number): Promise<unknown>;
  sendLevel(track: string, bus: string, db: number | null, revision: number): Promise<void>;
  clearSolo(revision: number): Promise<void>;
  mix(
    track: string,
    param: "mute" | "solo",
    value: boolean,
    rev: number,
  ): Promise<unknown>;
  exportFiles(
    format: ExportFormat,
    destination: string,
    start: number,
    end: number,
    trackIds?: string[], signal?: AbortSignal, jobId?: string, packageAudio?: AudioPreset,
    grid?: ScoreGrid, printer?: typeof printScore, master_trim_db?: number,
  ): Promise<ExportResult>;
  cancelExports?(): void;
  regions(track: string, waveform?: boolean): Promise<unknown>;
  addAudio(name: string): Promise<unknown>;
  importAudio(
    track: string,
    file: string,
    at: number,
    rev: number,
    signal: AbortSignal,
  ): Promise<ImportedSample & { revision: number }>;
  importSample(
    track: string | null,
    file: string,
    beat: number,
    rev: number,
    signal: AbortSignal,
  ): Promise<ImportedSample & { revision: number }>;
  stageMidi(file: string): Promise<MidiImportDraft>;
  previewMidi(source: string, options: MidiPreviewOptions): Promise<MidiImportPreview | null>;
  commitMidi(source: string, preview: string): Promise<MidiImportResult>;
  discardMidi(source?: string): Promise<void>;
  setTimeline(
    bpm: number,
    numerator: number,
    denominator: number,
    rev: number,
  ): Promise<unknown>;
  listVersions(page?: VersionPage): ReturnType<Desktop["listVersions"]>;
  auditionVersion(versionId: string): Promise<{ version: ProjectVersion; bytes: PreviewAudio }>;
  restoreVersion(versionId: string, expectedRevision: number): ReturnType<Desktop["restoreVersion"]>;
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
    groupId?: string,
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
  safeCopy?: { request: string; directory: string; revision: number };
  bassMedia?: { id: string; urls: string[] };
  referenceMedia?: string;
  referenceStemUrls?: string[];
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

function checkedListeningRequest(value: unknown): ListeningRequest {
  const request = value as Partial<ListeningRequest> | null;
  const source = request?.source;
  if (!request || request.consent !== true || typeof request.turnId !== "string" ||
      !uuid.test(request.turnId) || !request.clipRange || !source ||
      !isScopeIdentifier(request.targetEndpoint, 4096))
    throw new AudioError("invalid_grant");
  // The standalone renderer control authorizes one clip and at most one format retry.
  const bounds = request.bounds;
  if (bounds !== undefined && (!bounds || bounds.maxBytes > AUDIO_MAX_BYTES || bounds.maxTransmissions > 2 ||
      !Array.isArray(bounds.intervals) || bounds.intervals.length !== 1 ||
      bounds.intervals[0]?.start !== request.clipRange.start || bounds.intervals[0]?.end !== request.clipRange.end))
    throw new AudioError("invalid_grant");
  if (source.kind === "reference") {
    if (!isScopeIdentifier(source.referenceId, 128) || !isScopeIdentifier(source.readingKey, 256))
      throw new AudioError("invalid_grant");
  } else if ((source.kind !== "stem" && source.kind !== "render") ||
      !Number.isSafeInteger(source.revision) || source.revision < 0 ||
      !validBarRange(source.startBar, source.endBar) || source.endBar - source.startBar > 32 ||
      (source.kind === "stem" && (!isScopeIdentifier(source.trackId, 128) || ["master", "master_bus"].includes(source.trackId))))
    throw new AudioError("invalid_grant");
  return { turnId: request.turnId, consent: true, source, clipRange: request.clipRange, bounds, targetEndpoint: request.targetEndpoint };
}

function checkedReferenceAsset(input: unknown): ReferenceAsset {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("无效参考素材");
  const { previewId, bundleId } = input as Partial<ReferenceAsset>;
  if (typeof previewId === "string" && /^[a-f0-9]{64}$/u.test(previewId) && bundleId === undefined) return { previewId };
  if (typeof bundleId === "string" && /^[a-z0-9][a-z0-9_.-]{0,63}$/u.test(bundleId) && previewId === undefined) return { bundleId };
  throw Error("无效参考素材");
}

function checkedStyleRequest(input: unknown): StyleRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("无效创作引导");
  const { action, kind, text, token, asset } = input as Record<string, unknown>;
  if (action === "cancel") return { action };
  if (action === "useReference") return { action, asset: checkedReferenceAsset(asset) };
  if (action === "start" && (kind === "imitate" || kind === "restyle" || kind === "transcribe") &&
      typeof text === "string" && text.length <= 16000) return { action, kind, text };
  if (typeof token === "string" && uuid.test(token)) {
    if (action === "confirm") return { action, token };
    if (action === "skeleton" && typeof text === "string" && text.length <= 16000) return { action, token, text };
  }
  throw Error("无效创作引导");
}

function checkedReferenceImport(input: unknown): ReferenceImportInput {
  const asset = checkedReferenceAsset(input);
  const { revision, importId, trackIndexes, insertBeat, applyTempoMap } = input as ReferenceImportInput;
  if (!Number.isSafeInteger(revision) || revision < 0 || typeof importId !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u.test(importId) || !Array.isArray(trackIndexes) ||
      !trackIndexes.length || trackIndexes.length > 64 || new Set(trackIndexes).size !== trackIndexes.length ||
      !trackIndexes.every(index => Number.isSafeInteger(index) && index >= 0) ||
      insertBeat !== undefined && (!Number.isFinite(insertBeat) || insertBeat < 0 || insertBeat > 1e6) ||
      applyTempoMap !== undefined && typeof applyTempoMap !== "boolean") throw Error("无效参考音轨导入请求");
  return { ...asset, revision, importId, trackIndexes, insertBeat, applyTempoMap };
}

function checkedMidiOptions(input: unknown): MidiPreviewOptions {
  const { track_indexes, timeline_policy, trim_leading_silence } = (input ?? {}) as Partial<MidiPreviewOptions>;
  if (!Array.isArray(track_indexes) || track_indexes.length > 64 ||
      new Set(track_indexes).size !== track_indexes.length ||
      !track_indexes.every(index => Number.isSafeInteger(index) && index >= 0) ||
      (timeline_policy !== "keep" && timeline_policy !== "apply") || typeof trim_leading_silence !== "boolean")
    throw Error("无效 MIDI 预检选项");
  return { track_indexes, timeline_policy, trim_leading_silence };
}

export function installProjects(
  window: () => BrowserWindow | null,
  uiFile: string,
) {
  const folders = projectFolders(app.getPath("userData"));
  const media = new PreviewMedia();
  const mixJobs = new Map<string, AbortController>();
  const leases = new Map<string, ListenRefineLease>();
  const results = new Map<string, RefineState>();
  const automatic = new Map<string, string>();
  const deleting = new Set<string>();
  function startRefine(id: string, entry: Session, config: ChatConfig, options: RefineOptions, auto = false) {
    if (closing || deleting.has(id) || deleted.has(id) || sessions.get(id) !== entry) throw Error("会话已关闭");
    const status = audio.status(config);
    if (!status.verified || options?.consent !== true || options.targetEndpoint !== status.endpointKey)
      throw Error("请先在模型连接中完成音频检测，并授权本次听审");
    if (leases.has(id) || entry.busyChat || audioJobs.has(id)) throw Error("当前任务正在运行，请稍后再试");
    roundLimit(auto, options.rounds);
    if (!Number.isSafeInteger(options.revision) || typeof options.note !== "string" || options.note.length > 500)
      throw Error("无效的听审请求");
    if (
      !auto &&
      (!options.bounds ||
        options.bounds.maxBytes > options.rounds * AUDIO_MAX_BYTES ||
        options.bounds.maxTransmissions > options.rounds * 12 ||
        options.bounds.intervals?.length > 33)
    )
      throw Error("听审授权超限");
    const lease = new ListenRefineLease(
      options.revision,
      auto,
      (run, signal, report) =>
        entry.task.listenRefine(audio, config, options, auto, run, signal, report, models.currentGeneration)
          .catch(error => reportConflict(id, error)),
      (state) => {
        if (closing || deleting.has(id) || leases.get(id) !== lease || sessions.get(id) !== entry) return;
        results.set(id, state);
        emit("listen-refine", id, state);
        if (state.group_id) changed(id);
      },
      status.endpointKey,
    );
    leases.set(id, lease);
    void lease.work.finally(() => {
      if (leases.get(id) === lease) leases.delete(id);
    });
  }
  const audio: NativeAudio = new NativeAudio(nativeAudioFFmpeg(resources()), () => models.currentGeneration());
  const models = modelConnection(app.getPath("home"), app.getPath("userData"), process.env, generation => {
    automatic.clear();
    for (const job of mixJobs.values()) job.abort();
    for (const job of leases.values()) job.cancel();
    audio.invalidate();
    const w = window();
    if (w && !w.isDestroyed()) w.webContents.send("connection-generation", generation);
  });
  const appVersion: string = typeof app.getVersion === "function" ? app.getVersion() : require("../package.json").version;
  const telemetry = new Telemetry({
    appVersion,
    packaged: app.isPackaged,
    async request(url, init) {
      const route = await models.downloadRoute();
      init.signal?.throwIfAborted();
      return connectionFetch(url, init, route(new URL(url))?.href);
    },
  });
  const telemetryFile = path.join(app.getPath("userData"), "telemetry-preferences.json");
  let preferenceRevision = 0;
  const preferenceReady = readFile(telemetryFile, "utf8").then(raw => {
    if (preferenceRevision === 0) telemetry.setEnabled(JSON.parse(raw)?.telemetryEnabled === true);
  }).catch(() => {});

  const audioJobs = new Map<string, { turnId?: string; abort: AbortController; work: Promise<unknown> }>();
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
  // contextBridge may strip custom Error fields. Send structured data before
  // propagating the rejection so existing controls keep their failure semantics.
  function reportConflict(id: string, error: Error & { details?: unknown }): never {
    if (error?.message?.includes("locked_scope")) emit("lock-conflict", id, error.details);
    throw error;
  }
  function changed(id: string) {
    emit("tracks-changed", id, undefined);
  }
  let closing = false;
  let amtSetupOwner: string | undefined;
  const exportJobs = new Map<string, { abort: AbortController; done: Promise<unknown> }>();
  const sampleJobs = new Map<string, AbortController>();
  const referenceJobs = new Map<string, AbortController>();
  const styleJobs = new Map<string, AbortController>();
  function cancelGuidance(id: string) {
    styleJobs.get(id)?.abort();
    sessions.get(id)?.task.cancelGuidance();
  }
  function enqueue<T>(id: string, operation: () => Promise<T>) {
    const work = (queues.get(id) ?? Promise.resolve()).then(operation);
    const settled = work.then(() => {}, () => {});
    queues.set(id, settled);
    void settled.then(() => {
      if (queues.get(id) === settled) queues.delete(id);
    });
    return work;
  }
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
    if (op === "providerList") return models.listState(args[0] as ModelPick | null | undefined);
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
    cancelGuidance(id);
    const entry = sessions.get(id);
    if (!entry) return;
    const lease = leases.get(id);
    lease?.cancel();
    await lease?.work;
    sessions.delete(id);
    media.clear(id);
    entry.task.cancelPreview();
    entry.task.cancelReferencePreview();
    entry.task.cancelAmtSetup();
    entry.task.cancelChat();
    await entry.completion?.catch(() => {});
    await entry.task.close();
  }
  function clearBassMedia(id: string, entry: Session) {
    for (const url of entry.bassMedia?.urls ?? []) media.revoke(url, id);
    entry.bassMedia = undefined;
  }
  function clearReferenceStems(id: string, entry: Session) {
    for (const url of entry.referenceStemUrls ?? []) media.revoke(url, id);
    entry.referenceStemUrls = undefined;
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
          .filter(([key, entry]) => !entry.busyChat && !leases.has(key) && !queues.has(key) && !entry.task.getSyncState().pendingMix)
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
        path.join(app.getPath("userData"), ".run-ledger"),
        () => {
          for (const [key, session] of sessions) {
            if (key !== id) session.task.invalidateSounds();
            media.clearPreviews(key);
            emit("sounds-changed", key, undefined);
            changed(key);
          }
        },
        () => telemetry.capture(),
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
    taskRoot?: string,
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
          env: {
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            HME_FLUIDR3_GM_SF2: path.join(resources(), "FluidR3_GM.sf2"),
            HME_USER_SOUND_REGISTRY: path.join(app.getPath("userData"), ".sound-library", "sound_registry.json"),
            ...(taskRoot ? {
              HME_SOUND_REGISTRY: path.join(taskRoot, "sound_registry.json"),
              HME_ALLOWED_SOUND_DIRS: [taskRoot, path.dirname(destination), resources(), path.join(app.getPath("userData"), ".sound-library")].join(path.delimiter),
            } : {}),
          },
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
    return folders.withNewTask(projectFolder, taskId, async destination => {
      const staging = await mkdtemp(path.join(tasks, ".fork-"));
      const targetRef = "projects/forked";
      try {
        await mkdir(path.join(staging, "projects"), { mode: 0o700 });
        const copied = path.join(staging, targetRef);
        await copyProject(project, copied, [source], source);
        // The engine writes canonical media paths. Point them at the published
        // directory before publishing the complete task with a single rename.
        const manifest = path.join(copied, "project.mproj.json");
        const data = JSON.parse(await readFile(manifest, "utf8"));
        if (!["1.0", "2.0"].includes(data.schema_version)) throw Error("unsupported_schema_version");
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
        // Keep all settled outcomes, including the project snapshot from each turn.
        await copyFile(
          path.join(source, "desktop-chat.json"),
          path.join(staging, "desktop-chat.json"),
        ).catch((error) => {
          if (error.code !== "ENOENT") throw error;
        });
        const meta = await readSongMeta(source);
        if (Object.keys(meta).length) await writeSongMeta(staging, meta);
        const { copyProjectSkills, migrateForkContext } = await runtimeSession();
        copyProjectSkills(source, staging, path.join(resources(), "skills"));
        await migrateForkContext(source, staging, ref, targetRef, taskId);
        await writeFile(path.join(staging, "desktop-project-ref"), targetRef, {
          mode: 0o600,
        });
        await rename(staging, destination);
        return { id: taskId };
      } catch (error) {
        await rm(staging, { recursive: true, force: true });
        throw error;
      }
    });
  }
  async function run(id: string, op: string, args: unknown[], turn?: EnqueuedTurn) {
    if (closing) throw new Error("窗口已关闭");
    if (op === "getSongMeta" && !args.length) return readSongMeta(await folders.directory(id));
    if (op === "setSongMeta" && args.length === 1) return writeSongMeta(await folders.directory(id), args[0]);
    if (op === "previewStatus" || op === "monoCheck") {
      if (args.length !== 1 || typeof args[0] !== "string") throw Error("invalid_preview");
      return op === "previewStatus" ? media.status(args[0], id) : media.monoCheck(args[0], id);
    }
    if (op === "importProject" || op === "openExample") {
      const select = op === "openExample" ? undefined : await dialog.showOpenDialog(window()!, {
        title: "选择包含 project.mproj.json 的 Lite 工程目录",
        properties: ["openDirectory"],
      });
      if (select?.canceled) return null;
      const taskId = randomUUID(), projectFolder = await folders.folderOf(id);
      return folders.withNewTask(projectFolder, taskId, async root => {
        const ref = "projects/imported";
        await mkdir(path.dirname(root), { recursive: true });
        await mkdir(root, { mode: 0o700 });
        let published = false;
        try {
          await mkdir(path.join(root, "projects"), { mode: 0o700 });
          if (!select) {
            // copy-project leases its source. Only the private copy may be leased.
            const staging = await mkdtemp(path.join(app.getPath("userData"), "example-"));
            try {
              // The engine creates the lease beside the source directory.
              const source = path.join(staging, "source");
              await mkdir(source, { mode: 0o700 });
              await copyFile(path.join(resources(), "tide-letter.mproj.json"), path.join(source, "project.mproj.json"));
              await copyProject(source, path.join(root, ref));
            } finally {
              await rm(staging, { recursive: true, force: true });
            }
          } else try {
            await copyProject(select.filePaths[0], path.join(root, ref));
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
            if (media.canceled) return null;
            await copyProject(select.filePaths[0], path.join(root, ref), [media.filePaths[0]]);
          }
          await writeFile(path.join(root, "desktop-project-ref"), ref, {
            flag: "wx",
            mode: 0o600,
          });
          const title = select ? path.basename(select.filePaths[0]) + " 副本" : "潮汐来信";
          published = true;
          return { id: taskId, title };
        } finally {
          if (!published) await rm(root, { recursive: true, force: true });
        }
      });
    }
    if (op === "saveProjectSkill" || op === "deleteProjectSkill" || typeof op === "string" && op.startsWith("skills:")) {
      const { createSkillStore } = await runtimeSession() as { createSkillStore(builtin: string, projectRoot: string): SkillStore };
      const store = createSkillStore(path.join(resources(), "skills"), await folders.directory(id));
      switch (op) {
        case "skills:list": return store.list();
        case "skills:get": return store.get(args[0]);
        case "skills:saveUser": return store.saveUser(args[0]);
        case "skills:deleteUser": return store.deleteUser(args[0]);
        case "saveProjectSkill": return store.saveProject(args[0]);
        case "deleteProjectSkill": return store.deleteProject(args[0]);
        case "skills:setMode": return store.setMode(args[0], args[1], args[2]);
        case "skills:setProjectPinned": return store.setProjectPinned(args[0], args[1], args[2]);
        case "skills:migrateLegacy": return store.migrateLegacy(args[0]);
        default: throw Error("无效技能操作");
      }
    }
    // Historical playback must never reopen a closed writer or evict another session.
    if (op === "auditionVersion" && !sessions.has(id)) throw Error("工程会话已关闭，请重新打开版本列表。");
    const entry = await acquire(id);
    const task = entry.task;
    const publishMix: PublishMix = (a, b) => media.issueMix(a, b, id);
    if (op === "resignMix") return task.resignMix(publishMix);
    if (["previewMix", "applyMix", "discardMix", "refreshMix"].includes(op)) {
      if (entry.busyChat || leases.has(id) || audioJobs.has(id)) throw Error("请等待当前任务结束");
      if (op === "refreshMix") {
        if (!Number.isSafeInteger(args[0])) throw Error("invalid_revision");
        return task.refreshMix(Number(args[0]), publishMix);
      }
      const binding = args[0] as MixBinding;
      if (!binding || typeof binding.txn_id !== "string" || !Number.isSafeInteger(binding.candidate_revision))
        throw Error("invalid_preview_binding");
      if (op === "discardMix") return task.discardMix(binding);
      if (op === "applyMix") return task.applyMix(binding, publishMix);
      return task.previewMix(binding, args[1] as MixWindow | undefined, publishMix);
    }
    if (op === "optimizeMix") {
      const [pick, note, revision, options] = args;
      if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options) ||
          Object.keys(options).some(k => !["targetTrackIds", "referenceTrack"].includes(k)))) throw Error("无效的混音请求");
      if (typeof note !== "string" || note.length > 500 || !Number.isSafeInteger(revision)) throw Error("无效的混音请求");
      if (entry.busyChat || leases.has(id) || audioJobs.has(id)) throw Error("请等待当前任务结束");
      const { config } = await models.current(pick as ModelPick | undefined);
      if (closing || deleting.has(id)) throw Error("会话已关闭");
      const job = new AbortController();
      mixJobs.set(id, job);
      try {
        return await task.optimizeMix(config, note, Number(revision), job.signal,
          publishMix, options as MixOptions | undefined);
      } finally {
        mixJobs.delete(id);
      }
    }
    if (op === "listenRefine") {
      const { config } = await models.current(args[0] as ModelPick | undefined);
      return startRefine(id, entry, config, args[1] as RefineOptions);
    }
    if (op === "renameProject") {
      const [name, revision] = args;
      if (args.length !== 2 || typeof name !== "string" || !name.trim() || name.length > 256 ||
          /[\p{Cc}]/u.test(name) || !Number.isSafeInteger(revision) || Number(revision) < 0)
        throw Error("无效曲名或工程修订");
      if (entry.busyChat || leases.has(id)) throw Error("请等待当前任务结束");
      return task.renameProject(name.trim(), Number(revision));
    }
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
    ) {
      const [command, action] = args[0].trim().split(/\s+/u);
      if (args[1] === true && (command === "/restyle" || command === "/fuse" ||
          command === "/pack" && action === "use" || command === "/imitate" && (action === "use" || action === "generate")))
        throw Error("本轮仅提供建议，不能执行修改工程的命令");
      return task.command(args[0]);
    }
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
      // ChatService resolves the creation budget from this mode, the request and continuation history.
      // Keep the token cap host-owned so ordinary edits in guided mode retain their edit budget.
      const creationMode = checkedCreationMode(preferences.creationMode);
      const referenceAction = preferences.referenceAction;
      if (referenceAction !== undefined && (args[4] === true || typeof referenceAction !== "string" || !uuid.test(referenceAction)))
        throw Error("参考创作已过期，请重新选择。");
      const skills = checkedSkills(preferences.skills);
      if (preferences.ptc !== undefined && typeof preferences.ptc !== "boolean") throw Error("PTC 设置无效");
      const config = await models.current(preferences.model).then((model) => ({ ...model.config, skills, ptc: preferences.ptc !== false })).catch((error) => {
        if (!turn.abort.signal.aborted) throw error;
        return { providerId: "", modelId: "", baseUrl: "", configGeneration: 0, proxyUrl: undefined, protocol: "openai-completions" as const, effortDefault: false, apiKey: undefined };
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
            { creationMode, referenceAction, readOnly: args[4] === true, selection: editorSelection(args[3]), turnId: turn.id, signal: turn.abort.signal,
              isListeningActive: () => leases.has(id) || audioJobs.get(id)?.turnId !== undefined,
              onProgress: (event) => emit("chat-progress", id, { turnId: turn.id, event }) },
          ),
        )
        .finally(() => {
          entry.busyChat = false;
          entry.activeChat = undefined;
          entry.completion = undefined;
          entry.lastUsed = ++clock;
        });
      void completion
        .then((reply) => {
          if (
            typeof reply !== "string" ||
            closing ||
            deleting.has(id) ||
            turn.abort.signal.aborted ||
            args[4] === true ||
            !automatic.has(id) ||
            leases.has(id) ||
            sessions.get(id) !== entry
          )
            return;
          const state = task.getSyncState();
          const outcome = state.lastTurnOutcome;
          const activity = outcome?.activity;
          const key = automatic.get(id);
          if (
            state.lastCommittedTurnId === turn.id &&
            outcome?.status === "completed" &&
            activity?.delivery?.saved &&
            activity.delivery.formAudit === "complete" &&
            activity.projectResult &&
            key === audio.status(config).endpointKey
          )
            startRefine(
              id,
              entry,
              config,
              { revision: activity.projectResult.revision, rounds: 1, note: "", consent: true, targetEndpoint: key },
              true,
            );
        })
        .catch(() => {
          /* A failed or superseded turn cannot authorize a new run. */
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
    if (op === "listVersions") {
      const page = args[0] as VersionPage | undefined;
      if (page !== undefined && (!page || typeof page !== "object" || Array.isArray(page))) throw Error("无效版本分页");
      return task.listVersions(page);
    }
    if (op === "auditionVersion" || op === "restoreVersion") {
      const version = args[0];
      if (typeof version !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/.test(version)) throw Error("无效版本编号");
      if (op === "restoreVersion") {
        if (entry.busyChat || leases.has(id) || audioJobs.has(id) || mixJobs.has(id)) throw Error("请等待当前任务结束");
        if (!Number.isSafeInteger(args[1]) || Number(args[1]) < 0) throw Error("无效工程修订");
        return task.restoreVersion(version, Number(args[1]));
      }
      const { bytes, version: metadata } = await task.auditionVersion(version);
      try { return { url: media.issue(bytes, id), version: metadata }; }
      finally { if (!(bytes instanceof Uint8Array)) bytes.release(); }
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
    if (op === "importSample" || op === "dropAudioSample" || op === "importAudio") {
      const [track, position, rev, dropped] = args;
      if ((typeof track !== "string" && !(op !== "importAudio" && track === null)) ||
          typeof position !== "number" || !Number.isFinite(position) || position < 0 ||
          (op === "importAudio" ? !Number.isSafeInteger(position) : position > 100000) || !Number.isSafeInteger(rev))
        throw Error("无效采样导入位置");
      const signal = sampleJobs.get(id)!.signal;
      if (signal.aborted) return null;
      let files = dropped;
      if (op !== "dropAudioSample") {
        const choice = await dialog.showOpenDialog(window()!, {
          properties: ["openFile", "multiSelections"],
          filters: [{ name: "采样", extensions: ["wav", "flac", "mp3", "ogg", "m4a", "aif", "aiff"] }],
        });
        if (choice.canceled) return null;
        files = choice.filePaths;
      }
      if (!Array.isArray(files) || !files.length || files.length > 64 ||
          !files.every(f => typeof f === "string" && path.isAbsolute(f))) throw Error("请一次选择 1–64 个本地音频文件");
      let revision = Number(rev), last: ImportedSample | null = null;
      for (const [index, file] of files.entries()) {
        if (signal.aborted) break;
        const report = (status: SampleProgress["status"], reason?: string) =>
          emit("sample-progress", id, { index: index + 1, total: files.length, name: path.basename(file), status, reason });
        report("导入中");
        try {
          const item = op === "importAudio"
            ? await task.importAudio(String(track), file, position, revision, signal)
            : await task.importSample(track, file, position, revision, signal);
          revision = item.revision;
          last = item;
          report("已导入");
        } catch (cause) {
          const error = cause as Error & { uncertain?: boolean; details?: unknown };
          const reasons: Record<string, string> = {
            audio_channels_unsupported: "仅支持单声道或双声道采样",
            audio_budget_exceeded: "请检查采样率（8000–192000 Hz）和工程累计帧数（上限 16,777,216）",
            audio_import_failed: "音频无法解码", stale_expected_revision: "工程已更新，请核对后再导入",
            locked_scope: "目标音轨已锁定", locked_scope_violation: "操作涉及已锁定范围",
          };
          const locked = error.message === "locked_scope" || error.message === "locked_scope_violation";
          if (locked) emit("lock-conflict", id, error.details);
          report(signal.aborted && !error.uncertain ? "已取消" : "失败", reasons[error.message] ?? error.message);
          if (error.uncertain || error.message === "stale_expected_revision" || locked) break;
        }
      }
      return last;
    }
    if (op === "pickMidi" || op === "dropMidi") {
      let file = args[0];
      if (op === "pickMidi") {
        const choice = await dialog.showOpenDialog(window()!, {
          properties: ["openFile"],
          filters: [{ name: "MIDI", extensions: ["mid", "midi"] }],
        });
        if (choice.canceled) return null;
        file = choice.filePaths[0];
      }
      if (typeof file !== "string" || !path.isAbsolute(file) || !/\.midi?$/i.test(file))
        throw Error("请选择本地 MIDI 文件");
      return task.stageMidi(file);
    }
    if (op === "previewMidi" || op === "commitMidi" || op === "discardMidi") {
      const [source, input] = args;
      if (typeof source !== "string" || !uuid.test(source)) throw Error("无效 MIDI 暂存凭证");
      if (op === "previewMidi") return task.previewMidi(source, checkedMidiOptions(input));
      if (op === "discardMidi") return task.discardMidi(source);
      if (typeof input !== "string" || !/^[a-f0-9]{64}$/.test(input)) throw Error("无效 MIDI 预检凭证");
      return task.commitMidi(source, input);
    }
    if (op === "clips" && typeof args[0] === "string")
      return task.clips(args[0]);
    if (op === "adjustVelocity") {
      const [track, start, end, delta, revision] = args;
      if (typeof track !== "string" || !track || track.length > 256 || !validBarRange(start, end) ||
          !Number.isSafeInteger(delta) || Number(delta) === 0 || Math.abs(Number(delta)) > 126 ||
          !Number.isSafeInteger(revision) || Number(revision) < 0) throw Error("无效选区力度请求");
      return task.adjustVelocity(track, Number(start), Number(end), Number(delta), Number(revision));
    }
    if (op === "referenceHarmonySources") return task.referenceHarmonySources();
    if (op === "currentReference") return task.currentReference();
    if (op === "listReferenceBundles") return task.listReferenceBundles();
    if (op === "selectReferenceBundle") {
      const asset = checkedReferenceAsset({ bundleId: args[0] });
      if (!asset.bundleId) throw Error("无效参考素材");
      return task.selectReferenceBundle(asset.bundleId);
    }
    if (op === "readReferenceRange") {
      const [reference, range] = args;
      if (typeof reference !== "string" || !uuid.test(reference) ||
          (range !== null && (!range || typeof range !== "object" || Array.isArray(range))))
        throw Error("无效参考曲片段请求");
      const reading = await task.readReferenceRange(reference, range as ReferenceRange | null);
      clearReferenceStems(id, entry);
      return reading;
    }
    if (op === "referenceAudio") {
      const [reference] = args;
      if (typeof reference !== "string" || !uuid.test(reference)) throw Error("无效参考音频");
      const { audio, contentType } = await task.referenceAudio(reference);
      try {
        const url = media.issue(audio, id, contentType);
        entry.referenceMedia = url;
        return url;
      } finally {
        audio.release();
      }
    }
    if (op === "getAmtStatus") return task.getAmtStatus();
    if (op === "setupAmtRuntime") {
      if (amtSetupOwner !== undefined) throw Error("AMT 安装正在进行");
      amtSetupOwner = id;
      try {
        const selection = await dialog.showOpenDialog(window()!, {
          title: "选择包含 AMT 模型权重的本地目录", properties: ["openDirectory"],
        });
        if (selection.canceled || amtSetupOwner !== id) return null;
        return await task.setupAmtRuntime(selection.filePaths[0]);
      } finally {
        amtSetupOwner = undefined;
      }
    }
    if (op === "getReferenceStems") {
      const stems = await task.getReferenceStems(checkedReferenceAsset(args[0]));
      const urls: string[] = [];
      try {
        const result = stems.map(({ audio, ...stem }) => {
          const url = media.issue(audio, id, "audio/wav", true);
          urls.push(url);
          return { ...stem, url };
        });
        clearReferenceStems(id, entry);
        entry.referenceStemUrls = urls;
        return result;
      } catch (error) {
        for (const url of urls) media.revoke(url, id);
        throw error;
      } finally {
        for (const { audio } of stems) audio.release();
      }
    }
    if (op === "generateReferenceSkillDraft") {
      const note = args[1];
      if (note !== undefined && (typeof note !== "string" || Buffer.byteLength(note) > 4096))
        throw Error("听感笔记超过字节上限");
      return task.generateReferenceSkillDraft(checkedReferenceAsset(args[0]), note);
    }
    if (op === "importReferenceTracks") return task.importReferenceTracks(checkedReferenceImport(args[0]));
    if (op === "extractReference") {
      const [reading, calibration, mode] = args;
      if (typeof reading !== "string" || reading.length > 256 || !/^[a-f0-9]{64}:/u.test(reading) ||
          !calibration || typeof calibration !== "object" || Array.isArray(calibration))
        throw Error("无效参考曲校准请求");
      const { bpm, meter, downbeat_seconds, trim_leading_silence, chords } = calibration as ReferenceCalibrationInput;
      if (trim_leading_silence !== undefined && !["none", "first_note", "bar"].includes(trim_leading_silence))
        throw Error("无效前导静音设置");
      if (chords !== undefined && (!chords || typeof chords !== "object" || Array.isArray(chords) ||
          Object.entries(chords).some(([bar, symbol]) => !/^[1-9]\d{0,4}$/.test(bar) || typeof symbol !== "string" || symbol.length > 12)))
        throw Error("无效小节和弦");
      if (bpm !== undefined && (!Number.isFinite(bpm) || bpm < 40 || bpm > 240) ||
          meter !== undefined && !isReferenceMeter(meter))
        throw Error("请核对校准 BPM 和拍号");
      if (downbeat_seconds != null && (!Number.isFinite(downbeat_seconds) || downbeat_seconds < 0))
        throw Error("无效参考首拍");
      if (mode !== undefined && mode !== "full_mix" && mode !== "solo_piano" && mode !== "solo_monophonic")
        throw Error("无效参考曲来源模式");
      clearReferenceStems(id, entry);
      const signal = referenceJobs.get(id)?.signal;
      return telemetry.observeStyle("transcribe", signal, () =>
        task.extractReference(reading, { bpm, meter, downbeat_seconds, trim_leading_silence, chords }, mode, signal));
    }
    if (op === "saveReference") {
      const [preview, allowLowConfidence] = args;
      if (typeof preview !== "string" || !/^[a-f0-9]{64}$/u.test(preview) || typeof allowLowConfidence !== "boolean")
        throw Error("无效参考曲保存请求");
      return task.saveReference(preview, allowLowConfidence);
    }
    if (op === "previewBass") {
      const [track, start, end, chords, revision, rawReference] = args;
      if (!isScopeIdentifier(track, 256) || !validBarRange(start, end) || Number(end) - Number(start) > 8 ||
          !Array.isArray(chords) || chords.length > Number(end) - Number(start) ||
          !chords.every(chord => isScopeIdentifier(chord, 32)) ||
          !Number.isSafeInteger(revision) || Number(revision) < 0) throw Error("无效的重编选区或和弦");
      let reference: ReferenceHarmonyChoice | undefined;
      if (rawReference !== undefined) {
        const { bundle_id, start_bar, calibration_revision } = (rawReference ?? {}) as Partial<ReferenceHarmonyChoice>;
        if (chords.length || typeof bundle_id !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(bundle_id) ||
            typeof start_bar !== "number" || !Number.isSafeInteger(start_bar) || start_bar < 0 ||
            typeof calibration_revision !== "number" || !Number.isSafeInteger(calibration_revision) || calibration_revision < 0) {
          throw Error("无效的参考和声");
        }
        reference = { bundle_id, start_bar, calibration_revision };
      }
      clearBassMedia(id, entry);
      const { report, original, candidate } = await task.previewBass(track, Number(start), Number(end), chords, Number(revision), reference);
      try {
        const originalUrl = media.issue(original, id);
        const candidateUrl = media.issue(candidate, id);
        entry.bassMedia = { id: report.candidate_id, urls: [originalUrl, candidateUrl] };
        return { ...report, originalUrl, candidateUrl };
      } finally {
        if (!(original instanceof Uint8Array)) original.release();
        if (!(candidate instanceof Uint8Array)) candidate.release();
      }
    }
    if (op === "applyBassPreview" || op === "discardBassPreview") {
      const [candidate] = args;
      if (typeof candidate !== "string" || !uuid.test(candidate)) throw Error("无效的重编候选");
      if (op === "discardBassPreview") {
        if (entry.bassMedia?.id === candidate) clearBassMedia(id, entry);
        return task.discardBassPreview(candidate);
      }
      const applied = await task.applyBassPreview(candidate);
      if (entry.bassMedia?.id === candidate) clearBassMedia(id, entry);
      return applied;
    }
    if (
      op === "edit" &&
      typeof args[0] === "string" &&
      ["apply", "undo", "redo"].includes(String(args[1])) &&
      Array.isArray(args[2]) &&
      args[2].length <= 128 &&
      Number.isSafeInteger(args[3]) &&
      (args[4] === undefined || (args[1] !== "apply" && typeof args[4] === "string" && /^[a-f0-9]{64}$/.test(args[4])))
    )
      return task.edit(args[0], String(args[1]), args[2], Number(args[3]), args[4]);
    if (op === "bindDefaults") return task.bindDefaults();
    if (op === "sounds") return task.sounds();
    if (op === "soundPreviewPresets" && typeof args[0] === "string")
      return task.soundPreviewPresets(args[0]);
    if (op === "soundPreview" && typeof args[0] === "string" && typeof args[1] === "string")
      return task.soundPreview(args[0], args[1]);
    if (op === "installSound" && typeof args[0] === "string") return task.installSound(args[0], await models.downloadRoute());
    if (op === "renameSound" && typeof args[0] === "string" && typeof args[1] === "string")
      return task.renameSound(args[0], args[1]);
    if (op === "relinkSound" && typeof args[0] === "string") {
      const pick = await dialog.showOpenDialog(window()!, { title: "重连相同内容的音源", properties: ["openFile"],
        filters: [{ name: "音源", extensions: ["sf2", "sfz", "wav", "flac"] }] });
      return pick.canceled ? null : task.relinkSound(args[0], pick.filePaths[0]);
    }
    if (op === "importSound") {
      const result = await dialog.showOpenDialog(window()!, {title:"导入音源", properties:["openFile"], filters:[{ name:"音源", extensions:["sf2", "sfz", "wav", "flac"] }]});
      return result.canceled ? null : task.importSound(result.filePaths[0]);
    }
    if (op === "importSounds") {
      const pick = await dialog.showOpenDialog(window()!, {
        title: "添加音源",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "音源", extensions: ["sf2", "sfz", "wav", "flac"] }],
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
    if (op === "timeline") return task.timeline();
    if (op === "exportDiagnostics") {
      const pick = await dialog.showSaveDialog(window()!, {
        title: "导出脱敏诊断包", defaultPath: "master-music-diagnostics.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (pick.canceled || !pick.filePath) return false;
      await writeFile(pick.filePath, JSON.stringify(task.diagnostics(appVersion), null, 2) + "\n", { mode: 0o600 });
      return true;
    }
    if (op === "diagnostics") return task.diagnostics(appVersion);
    if (op === "reopen") {
      if (entry.busyChat) throw Error("请先暂停当前对话");
      if (!task.getSyncState().diskReopenRequired) throw Error("当前工程无需核盘");
      await task.reopen();
      changed(id);
      return;
    }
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
      const { bytes, revision, meter } = await task.renderPreview(
        Number(args[0]),
        Number(args[1]),
        args[2] as string | undefined,
      );
      return { url: media.issue(bytes, id), revision, meter };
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
      /^(?:(?:desktop\.[0-9a-f-]{36}|library\.[a-z0-9-]{1,64})::)?(?:gm\.[a-z0-9_]{1,64}|sf2\.b[0-9]{1,5}\.p[0-9]{1,3}|(?:sfz|wavkit)\.default)$/u.test(p);
    if (op === "preview" && validPreset(args[0]))
      return task.preview(String(args[0]));
    if (
      op === "bind" &&
      typeof args[0] === "string" &&
      validPreset(args[1]) &&
      Number.isSafeInteger(args[2])
    )
      return task.bind(args[0], String(args[1]), Number(args[2]));
    if (op === "clearSolo" && args.length === 1 && Number.isSafeInteger(args[0]))
      return task.clearSolo(Number(args[0]));
    if (op === "mixerEdit" && args.length === 2 && Number.isSafeInteger(args[1])) {
      if (!isMixerEdit(args[0])) throw Error("无效的调音台参数");
      return task.mixerEdit(args[0], Number(args[1]));
    }
    if (op === "sendLevel" && args.length === 4 && typeof args[0] === "string" &&
        typeof args[1] === "string" && args[1].length <= 128 && Number.isSafeInteger(args[3]) &&
        (args[2] === null || (typeof args[2] === "number" && args[2] >= -120 && args[2] <= 6)))
      return task.sendLevel(args[0], args[1], args[2], Number(args[3]));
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
      typeof args[0] === "string" && [...audioPresets, "stems", "midi", "daw", "package", "markdown", "musicxml", "pdf"].includes(args[0]) &&
      Number.isSafeInteger(args[1]) &&
      Number.isSafeInteger(args[2]) &&
      Number(args[1]) >= 0 &&
      Number(args[2]) > Number(args[1])
    ) {
      const trackIds = args[3];
      const jobId = args[4] as string;
      const signal = exportJobs.get(id + "/" + jobId)!.abort.signal;
      if (signal.aborted) throw Error("导出已取消。");
      const trim = args[7] as number | undefined;
      if (trim !== undefined && (!audioPresets.includes(args[0] as AudioPreset) || !Number.isFinite(trim) ||
          trim < -120 || trim >= 0)) throw Error("invalid_master_trim_db");
      if (args.length > 8 || args[6] !== undefined && !scoreGrids.includes(args[6] as ScoreGrid) ||
          args[5] !== undefined && !audioPresets.includes(args[5] as AudioPreset) ||
          trackIds !== undefined && (args[0] === "package" || args[0] === "markdown")) throw Error("无效导出选项");
      if (trackIds !== undefined && (!Array.isArray(trackIds) || !trackIds.length ||
        trackIds.some(id => typeof id !== "string" || !id.trim() || /[\u0000-\u001f\u007f-\u009f]/u.test(id)) ||
        new Set(trackIds).size !== trackIds.length)) throw Error("无效导出音轨");
      // Reuse the user-selected directory once, only for the warned audio export.
      const request = (format: unknown, start: unknown, end: unknown, db: unknown) =>
        JSON.stringify([format, start, end, trackIds, db]);
      const copy = entry.safeCopy;
      let directory: string;
      if (trim !== undefined && copy?.request === request(args[0], args[1], args[2], trim)) {
        if (task.getSyncState().revision !== copy.revision) throw Error("工程已更新，请重新导出。");
        directory = copy.directory;
      } else {
        const choice = await dialog.showOpenDialog(window()!, {
          properties: ["openDirectory", "createDirectory"],
        });
        if (choice.canceled) return null;
        directory = choice.filePaths[0];
      }
      const exported = await task.exportFiles(
        args[0] as ExportFormat,
        directory,
        Number(args[1]),
        Number(args[2]),
        trackIds as string[] | undefined, signal, jobId, args[5] as AudioPreset | undefined,
        args[6] as ScoreGrid | undefined, printScore, trim,
      );
      const range = exported.copyRange;
      entry.safeCopy = range && exported.true_peak_warning ? {
        directory, revision: range.revision, request: request(args[0] === "package" ? args[5] ?? "wav" : args[0],
          range.start_bar, range.end_bar, exported.suggested_master_trim_db),
      } : undefined;
      return exported;
    }
    if (op === "reference" || op === "readReference") {
      const selected = await dialog.showOpenDialog(window()!, {
        properties: ["openFile"],
        filters: [
          {
            name: op === "readReference" ? "参考音频或 MIDI" : "参考音频",
            extensions: ["wav", "flac", "mp3", "ogg", "m4a", ...(op === "readReference" ? ["mid", "midi"] : [])],
          },
        ],
      });
      if (selected.canceled) return null;
      if (op === "reference") return task.reference(selected.filePaths[0]);
      const reading = await task.readReference(selected.filePaths[0]);
      clearReferenceStems(id, entry);
      if (entry.referenceMedia) media.revoke(entry.referenceMedia, id);
      entry.referenceMedia = undefined;
      return reading;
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
  function trustedSender(event: IpcMainInvokeEvent) {
    const sender = window()?.webContents;
    return sender && event.sender === sender &&
      event.senderFrame === sender.mainFrame && event.senderFrame?.url === uiUrl;
  }
  ipcMain.handle("desktop:get-telemetry-enabled", async (event) => {
    if (!trustedSender(event) || closing) throw Error("无效匿名诊断设置请求");
    await preferenceReady;
    return telemetry.enabled;
  });
  ipcMain.handle("desktop:set-telemetry-enabled", (event, enabled: unknown) => {
    if (!trustedSender(event) || closing || typeof enabled !== "boolean") throw Error("无效匿名诊断设置请求");
    const revision = ++preferenceRevision;
    if (!enabled) telemetry.setEnabled(false);
    return enqueue("telemetry-preference", async () => {
      await preferenceReady;
      if (revision !== preferenceRevision) return telemetry.enabled;
      await writeJsonAtomic(telemetryFile, { telemetryEnabled: enabled }).catch(async error => {
        if (enabled) throw error;
        // Deleting the preference also restores the default-off state on restart.
        await rm(telemetryFile, { force: true });
      });
      if (revision === preferenceRevision && !closing) telemetry.setEnabled(enabled);
      return telemetry.enabled;
    });
  });
  ipcMain.handle("desktop:set-theme", (event, theme: unknown) => {
    if (!trustedSender(event) || closing || !isTheme(theme)) throw Error("无效主题请求");
    return enqueue("theme", async () => {
      await saveTheme(app.getPath("userData"), theme);
      window()?.setBackgroundColor(themeBackground[theme]);
    });
  });
  ipcMain.handle("desktop:copy-text", (event, text: unknown) => {
    if (!trustedSender(event) || closing) throw Error("无效剪贴板请求");
    if (typeof text !== "string" || text.length > 256 * 1024) throw Error("无效剪贴板文本");
    clipboard.writeText(text);
  });
  ipcMain.handle("desktop:notify-task-done", (event, payload: unknown) => {
    if (!trustedSender(event) || closing) throw Error("无效任务通知请求");
    const data = payload as Partial<import("./desktop-types").TaskDoneNotification> | undefined;
    if (!data || typeof data.taskId !== "string" || !uuid.test(data.taskId) ||
        typeof data.title !== "string" || !data.title.trim() || data.title.length > 120 ||
        typeof data.body !== "string" || data.body.length > 512 ||
        /\0/u.test(data.title + data.body)) throw Error("无效任务通知内容");
    const target = window();
    if (!target || target.isDestroyed() || target.isFocused()) return;
    try {
      if (!Notification?.isSupported()) return;
      const notification = new Notification({ title: data.title, body: data.body });
      notification.once("click", () => {
        if (closing || target.isDestroyed() || target !== window()) return;
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
      });
      notification.show();
    } catch {
      // Headless systems may report support without a usable notification service.
    }
  });
  ipcMain.handle("desktop-project", async (event, id, op, ...args) => {
    if (!trustedSender(event) || typeof id !== "string" || !uuid.test(id))
      throw new Error("无效任务");
    if (closing) throw Error("窗口已关闭");
    if (["deleteThread", "resetChat", "reopen", "cancelChat", "cancelReferencePreview", "selectReferenceBundle",
         "readReference", "readReferenceRange", "extractReference", "generateReferenceSkillDraft"].includes(op) ||
        op === "chat" && args[4] === true || op === "command" && args[1] === true) cancelGuidance(id);
    const slash = op === "command" && args[1] !== true && typeof args[0] === "string" &&
      /^\/(imitate|restyle|transcribe)(?:\s+([\s\S]*))?$/u.exec(args[0].trim());
    if (op === "command" && (typeof args[0] === "object" || slash)) {
      const request = checkedStyleRequest(slash ? { action: "start", kind: slash[1], text: slash[2] ?? "" } : args[0]);
      if (request.action === "cancel") {
        cancelGuidance(id);
        return "";
      }
      if (args[1] === true) throw Error("本轮仅提供建议，不能执行修改工程的命令");
      if (styleJobs.has(id) || deleted.has(id) || deleting.has(id)) throw Error("当前任务不可用或引导正在执行");
      const job = new AbortController();
      styleJobs.set(id, job);
      return enqueue(id, async () => {
        job.signal.throwIfAborted();
        const entry = await acquire(id);
        job.signal.throwIfAborted();
        if (entry.busyChat || leases.has(id)) throw Error("请等待当前任务结束");
        const kind = request.action === "start" ? request.kind : request.action === "useReference" ? "imitate" : "restyle";
        const { commandStatus, ...result } = await telemetry.observeStyle(kind, job.signal, () => entry.task.styleCommand(request, job.signal));
        if (result.phase === "audition" || result.phase === "inspect") changed(id);
        return slash ? result.message : result;
      }).finally(() => styleJobs.delete(id));
    }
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
    if (op === "refineStates") return Object.fromEntries(results);
    if (op === "cancelRefine") {
      const job = leases.get(id);
      if (job && args[0] === job.run) {
        job.cancel();
        await job.work;
      }
      return;
    }
    if (op === "listenStatus" || op === "listenAuto") {
      if (deleted.has(id) || deleting.has(id)) throw Error("会话已关闭");
      if (op === "listenAuto" && args[1] === null) {
        automatic.delete(id);
        const job = leases.get(id);
        if (job?.auto) job.cancel();
        return;
      }
      const model = await models.current(args[0] as ModelPick | undefined, op === "listenStatus").catch(() => undefined);
      if (!model) {
        if (op === "listenStatus") return { enabled: false, verified: false, auto: false, endpointKey: "" };
        throw Error("请先配置模型连接");
      }
      const status = audio.status(model.config);
      if (op === "listenStatus") return { ...status, auto: automatic.get(id) === status.endpointKey };
      if (!status.verified || args[1] !== status.endpointKey) throw Error("请先完成音频检测");
      automatic.set(id, status.endpointKey);
      return;
    }
    if (op === "audioCapabilityStatus") {
      try {
        return audio.status((await models.current(args[0] as ModelPick | undefined)).config);
      } catch (error) {
        return audioFailure(error);
      }
    }
    if (op === "cancelListeningNote") {
      const job = audioJobs.get(id);
      if (job && (args[0] === undefined || args[0] === job.turnId)) job.abort.abort();
      return;
    }
    if (op === "verifyAudioEndpoint" || op === "analyzeListeningNote") {
      if (audioJobs.has(id) || deleted.has(id)) return audioFailure(new AudioError("invalid_grant"));
      const abort = new AbortController();
      let request: ListeningRequest | undefined;
      try {
        if (op === "analyzeListeningNote") request = checkedListeningRequest(args[0]);
      } catch (error) {
        return audioFailure(error);
      }
      const selection = args[request ? 1 : 0] as ModelPick | undefined;
      const work = (async () => {
        const { config } = await models.current(selection);
        if (!request) {
          const endpoint = audio.status(config).endpointKey;
          for (const [key, value] of automatic) if (value === endpoint) automatic.delete(key);
          for (const job of leases.values()) if (job.targetEndpoint === endpoint) job.cancel();
          try { return await audio.verifyAudioEndpoint(config, abort.signal); }
          finally {
            const w = window();
            if (!closing && w && !w.isDestroyed()) w.webContents.send("listen-capability");
          }
        }
        const input = request;
        return audio.analyze(config, id, input, abort.signal, signal => enqueue(id, async () => {
          signal.throwIfAborted();
          if (deleted.has(id)) throw new AudioError("invalid_grant");
          const entry = await acquire(id);
          const source = await entry.task.listeningAudioSource(input.source, input.clipRange, signal);
          if (!source) throw new AudioError("invalid_grant");
          return source;
        }));
      })().catch(error => audioFailure(error, abort.signal));
      audioJobs.set(id, { turnId: request?.turnId, abort, work });
      try {
        return await work;
      } finally {
        audioJobs.delete(id);
      }
    }
    if (op === "deleteThread" || op === "cancelSamples") {
      sampleJobs.get(id)?.abort();
      if (op === "cancelSamples") return;
    }
    if (op === "deleteThread" || op === "cancelReferencePreview") {
      referenceJobs.get(id)?.abort();
      sessions.get(id)?.task.cancelReferencePreview();
    }
    if (op === "deleteThread" || op === "cancelAmtSetup") {
      if (amtSetupOwner === id) amtSetupOwner = "";
      sessions.get(id)?.task.cancelAmtSetup();
    }
    if (op === "cancelReferencePreview" || op === "cancelAmtSetup") return;
    if (op === "deleteThread") {
      deleting.add(id);
      mixJobs.get(id)?.abort();
      automatic.delete(id);
      leases.get(id)?.cancel();
      results.delete(id);
      emit("listen-refine", id, undefined);
      audioJobs.get(id)?.abort.abort();
    }
    if (op === "cancelExport") {
      if (typeof args[0] !== "string" || !uuid.test(args[0])) throw Error("无效导出任务");
      const pending = exportJobs.get(id + "/" + args[0]);
      pending?.abort.abort();
      await pending?.done.catch(() => {});
      return;
    }
    if (op === "cancelPreview") return sessions.get(id)?.task.cancelPreview();
    if (op === "releaseReferenceAudio") {
      const entry = sessions.get(id);
      if (entry?.referenceStemUrls && typeof args[0] === "string" && entry.referenceStemUrls.includes(args[0])) {
        media.revoke(args[0], id);
        entry.referenceStemUrls = entry.referenceStemUrls.filter(url => url !== args[0]);
      }
      if (entry?.referenceMedia && entry.referenceMedia === args[0]) {
        media.revoke(entry.referenceMedia, id);
        entry.referenceMedia = undefined;
      }
      return;
    }
    if (op === "steerChat") {
      const entry = sessions.get(id);
      if (!entry || entry.activeChat?.id !== args[0] || typeof args[0] !== "string" || typeof args[1] !== "string")
        throw Error("当前回合不匹配");
      return entry.task.steerChat(args[0], args[1], checkedCreationMode(args[2]));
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
    let exportKey: string | undefined;
    if (op === "exportFiles") {
      args[4] ??= randomUUID();
      if (typeof args[4] !== "string" || !uuid.test(args[4])) throw Error("无效导出任务");
      exportKey = id + "/" + args[4];
      if (exportJobs.has(exportKey)) throw Error("导出任务已存在");
    }
    const samples = ["importSample", "importAudio", "dropAudioSample"].includes(op);
    if (samples) {
      if (sampleJobs.has(id)) throw Error("正在导入采样");
      sampleJobs.set(id, new AbortController());
    }
    const referenceJob = op === "extractReference" ? new AbortController() : undefined;
    if (referenceJob) {
      if (referenceJobs.has(id)) throw Error("参考曲提取正在进行");
      referenceJobs.set(id, referenceJob);
    }
    const work = enqueue(id, async () => {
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
      const value = await run(id, op, args, turn).catch(error => reportConflict(id, error));
      if (
        [
          "command",
          "edit",
          "renameProject",
          "setSongMeta",
          "adjustVelocity",
          "applyBassPreview",
          "bind",
          "bindDefaults",
          "mix",
          "sendLevel",
          "mixerEdit",
          "applyMix",
          "clearSolo",
          "addAudio",
          "importAudio",
          "importReferenceTracks",
          "importSample",
          "dropAudioSample",
          "setTimeline",
          "add",
          "gain",
          "pan",
          "note",
        ].includes(op) ||
        op === "restoreVersion" || (op === "checkpoints" && args[0] === "restore") ||
        (op === "commitMidi" && (value as MidiImportResult).status !== "failed")
      )
        changed(id);
      return value;
    });
    if (op === "deleteThread") return work.finally(() => deleting.delete(id));
    if (exportKey) {
      exportJobs.set(exportKey, { abort: new AbortController(), done: work });
      return work.finally(() => { exportJobs.delete(exportKey); });
    }
    if (samples) return work.finally(() => { sampleJobs.delete(id); });
    if (referenceJob) return work.finally(() => { referenceJobs.delete(id); });
    // Electron serializes rejected Errors without their custom fields.
    if (["restoreVersion", "optimizeMix", "applyMix", "mixerEdit", "mix", "edit", "renameProject", "sendLevel", "clearSolo", "pan", "gain"].includes(op)) {
      return work.catch(error => {
        if (!["locked_scope", "locked_scope_violation"].includes(error?.code) || !error.details) throw error;
        return { error_code: error.code, details: error.details };
      });
    }
    if (!turn) return work;
    const turnId = turn.id;
    return work.then((value) => (value as { completion: Promise<ChatReply> }).completion)
      .catch(error => {
        // Electron drops custom Error fields on invoke rejection. Return terminal
        // failures as data so the renderer does not depend on progress-event timing.
        if (!error?.failure) throw error;
        return { failure: error.failure, text: error.text };
      })
      .finally(() => {
        const turns = chatTurns.get(id);
        turns?.delete(turnId);
        if (!turns?.size) chatTurns.delete(id);
      });
  });
  async function shutdown() {
    closing = true;
    telemetry.dispose();
    for (const job of styleJobs.values()) job.abort();
    for (const job of mixJobs.values()) job.abort();
    for (const lease of leases.values()) lease.cancel();
    for (const job of audioJobs.values()) job.abort.abort();
    for (const job of exportJobs.values()) job.abort.abort();
    for (const job of sampleJobs.values()) job.abort();
    for (const job of referenceJobs.values()) job.abort();
    for (const turns of chatTurns.values()) for (const turn of turns.values()) turn.abort.abort();
    for (const { task } of sessions.values()) {
      task.cancelPreview();
      task.cancelReferencePreview();
      task.cancelAmtSetup();
      task.cancelExports?.();
      task.cancelChat();
    }
    // Break a stuck project RPC before the outer Electron exit deadline.
    const force = setTimeout(() => {
      void runtimeSession().then(runtime => runtime.shutdownClients()).catch(() => {});
    }, 3500);
    try {
      await Promise.allSettled([...leases.values()].map(job => job.work));
      await Promise.allSettled([...audioJobs.values()].map(job => job.work));
      await Promise.allSettled(queues.values());
      await Promise.allSettled([...sessions.keys()].map(closeSession));
    } finally { clearTimeout(force); }
  }
  return Object.assign(shutdown, {
    disposeTelemetry: () => telemetry.dispose(),
    discardMidiImports() {
      if (closing) return;
      for (const id of new Set([...sessions.keys(), ...queues.keys()]))
        void enqueue(id, async () => sessions.get(id)?.task.discardMidi()).catch(() => {});
    },
  });
}
