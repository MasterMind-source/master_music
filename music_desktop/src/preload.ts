import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { HostActionProposal, ProjectAddress, Desktop, DesktopRecordingApi, Theme, AudioPreset, ScoreGrid, ExportFormat, ReferenceHarmonyChoice, ReferenceRange } from "./desktop-types";
import type { AudioEnvelopeEdit, AudioWaveformWindowRequest, SampleImportOptions } from "./desktop-types";
import type { LearnNoiseProfileRequest, LearnNoiseProfileResult } from "./desktop-types";
import type { VocalBundleExportRequest } from "./desktop-types";
import type { VocalAnalyzeRequest, VocalQueryRequest, VocalDryPreviewRequest, VocalPatchInput, VocalCandidatePreviewRequest, VocalCandidateBinding, SyncState } from "./desktop-types";
import type { EditorSelection, ChatProgress, ChatToolEvent, LockScopeInput } from "./sync-types";
import type { CreationMode, TurnPreferences } from "./composer-options";
import type { ReplyStyleId } from "./reply-styles";

// Sandboxed preloads cannot require local modules. Apply at parser start, even
// when Chromium has not yet inserted <html> into the empty document.
const args = process.argv.slice().reverse();
const argument = args.find(arg => arg.startsWith("--music-theme="))?.slice("--music-theme=".length);
const initialTheme: Theme = argument === "dark" || argument === "eyecare" || argument === "neon" ? argument : "light";
const showOfflineExample = args.find(arg => arg.startsWith("--music-offline-example=")) === "--music-offline-example=true";
if (typeof document !== "undefined") {
  if (document.documentElement) document.documentElement.dataset.theme = initialTheme;
  else {
    const observer = new MutationObserver(() => {
      if (!document.documentElement) return;
      observer.disconnect();
      document.documentElement.dataset.theme = initialTheme;
    });
    observer.observe(document, { childList: true });
  }
}

// Keep the gesture in the isolated world. Neither a renderer-supplied boolean
// nor transient activation left over from an unrelated click is sufficient.
let recordClick: { event: MouseEvent; taskId: string } | undefined;
if (typeof window !== "undefined") {
  window.addEventListener("click", event => {
    const taskId = event.target instanceof Element
      ? event.target.closest("button[data-record-mic]")?.getAttribute("data-record-mic")
      : null;
    recordClick = event.isTrusted && taskId ? { event, taskId } : undefined;
  }, true);
}

const recording: DesktopRecordingApi = {
  async requestMicGrant(id) {
    const click = recordClick;
    recordClick = undefined;
    if (!click || click.taskId !== id || click.event.eventPhase === Event.NONE ||
        !navigator.userActivation.isActive)
      return { granted: false, expiresAt: 0, reason: "user_gesture_required" };
    return ipcRenderer.invoke("desktop-recording", id, "requestMicGrant");
  },
  revokeMicGrant: id => ipcRenderer.invoke("desktop-recording", id, "revokeMicGrant"),
  beginCapture: (id, options) => ipcRenderer.invoke("desktop-recording", id, "beginCapture", options),
  writeCaptureChunk: (id, sessionId, seq, pcm) =>
    ipcRenderer.invoke("desktop-recording", id, "writeCaptureChunk", sessionId, seq, pcm),
  finishCapture: (id, sessionId) => ipcRenderer.invoke("desktop-recording", id, "finishCapture", sessionId),
  cancelCapture: (id, sessionId) => ipcRenderer.invoke("desktop-recording", id, "cancelCapture", sessionId),
  commitTake: (id, input) => ipcRenderer.invoke("desktop-recording", id, "commitTake", input),
  discardTake: (id, takeId) => ipcRenderer.invoke("desktop-recording", id, "discardTake", takeId),
  prepareBackingPreview: (id, options) => ipcRenderer.invoke("desktop-recording", id, "prepareBackingPreview", options),
};

const skills: Desktop["skills"] = {
  list: (id) => ipcRenderer.invoke("desktop-project", id, "skills:list"),
  get: (id, skillId) => ipcRenderer.invoke("desktop-project", id, "skills:get", skillId),
  saveUser: (id, input) => ipcRenderer.invoke("desktop-project", id, "skills:saveUser", input),
  deleteUser: (id, skillId) => ipcRenderer.invoke("desktop-project", id, "skills:deleteUser", skillId),
  setMode: (id, skillId, mode, expected) => ipcRenderer.invoke("desktop-project", id, "skills:setMode", skillId, mode, expected),
  setProjectPinned: (id, skillId, pinned, expected) => ipcRenderer.invoke("desktop-project", id, "skills:setProjectPinned", skillId, pinned, expected),
  migrateLegacy: (id, items) => ipcRenderer.invoke("desktop-project", id, "skills:migrateLegacy", items),
};

const nativeAudio: Pick<Desktop, "audioCapabilityStatus" | "verifyAudioEndpoint" | "analyzeListeningNote" | "cancelListeningNote"> = {
  audioCapabilityStatus: (id, pick) => ipcRenderer.invoke("desktop-project", id, "audioCapabilityStatus", pick),
  verifyAudioEndpoint: (id, pick) => ipcRenderer.invoke("desktop-project", id, "verifyAudioEndpoint", pick),
  analyzeListeningNote: (id, request, pick) => ipcRenderer.invoke("desktop-project", id, "analyzeListeningNote", request, pick),
  cancelListeningNote: (id, turnId) => ipcRenderer.invoke("desktop-project", id, "cancelListeningNote", turnId),
};

async function invokeEdit(id: ProjectAddress, op: string, ...args: unknown[]) {
  const value = await ipcRenderer.invoke("desktop-project", id, op, ...args);
  if (value?.error_code === "locked_scope" || value?.error_code === "locked_scope_violation")
    throw Object.assign(Error(value.error_code), { code: value.error_code, details: value.details });
  return value;
}

const desktop: Desktop = {
  recording,
  ...nativeAudio,
  initialTheme,
  showOfflineExample,
  async setTheme(theme) {
    await ipcRenderer.invoke("desktop:set-theme", theme);
    document.documentElement.dataset.theme = theme;
    window.dispatchEvent(new Event("music-theme"));
  },
  getTelemetryEnabled: () => ipcRenderer.invoke("desktop:get-telemetry-enabled"),
  setTelemetryEnabled: (enabled) => ipcRenderer.invoke("desktop:set-telemetry-enabled", enabled),
  renameProject: (id, name, revision) => invokeEdit(id, "renameProject", name, revision),
  getSongMeta: id => ipcRenderer.invoke("desktop-project", id, "getSongMeta"),
  setSongMeta: (id, meta) => ipcRenderer.invoke("desktop-project", id, "setSongMeta", meta),
  listenStatus: (id,pick) => ipcRenderer.invoke("desktop-project",id,"listenStatus",pick),
  listenAuto: (id,pick,key) => ipcRenderer.invoke("desktop-project",id,"listenAuto",pick,key),
  listenRefine: (id,pick,options) => ipcRenderer.invoke("desktop-project",id,"listenRefine",pick,options),
  cancelRefine: (id,run) => ipcRenderer.invoke("desktop-project",id,"cancelRefine",run),
  refineStates: id => ipcRenderer.invoke("desktop-project",id,"refineStates"),
  onListenCapability: listener => {
    const relay=()=>listener();
    ipcRenderer.on("listen-capability",relay);
    return ()=>ipcRenderer.removeListener("listen-capability",relay);
  },
  onRefine: listener => {
    const relay=(_event:unknown,id:string,state?:import("./listen-contract").RefineState)=>listener(id,state);
    ipcRenderer.on("listen-refine",relay);
    return ()=>ipcRenderer.removeListener("listen-refine",relay);
  },
  copyText: (text) => ipcRenderer.invoke("desktop:copy-text", text),
  skills,
  pickProjectFolder: (id:string) => ipcRenderer.invoke("desktop-project",id,"pickProjectFolder"),
  newFolderChat: (id:string, folder:string) => ipcRenderer.invoke("desktop-project",id,"newFolderChat",folder),
  sounds: (id:string) => ipcRenderer.invoke("desktop-project", id, "sounds"),
  soundPreviewPresets: (id: string, soundId: string) =>
    ipcRenderer.invoke("desktop-project", id, "soundPreviewPresets", soundId),
  soundPreview: (id: string, soundId: string, presetId: string) =>
    ipcRenderer.invoke("desktop-project", id, "soundPreview", soundId, presetId),
  soundLibraryCatalog: (id: string) => ipcRenderer.invoke("desktop-project", id, "soundLibraryCatalog"),
  installSound: (id: string, sound: string) => ipcRenderer.invoke("desktop-project", id, "installSound", sound),
  openSoundSource: (id: string, sound: string) => ipcRenderer.invoke("desktop-project", id, "openSoundSource", sound),
  onSoundsChanged: (listener: (id: string) => void) => {
    const relay = (_event: Electron.IpcRendererEvent, id: string) => listener(id);
    ipcRenderer.on("sounds-changed", relay);
    return () => ipcRenderer.removeListener("sounds-changed", relay);
  },
  importSound: (id:string) => ipcRenderer.invoke("desktop-project", id, "importSound"),
  importSounds: (id: string) => ipcRenderer.invoke("desktop-project", id, "importSounds"),
  renameSound: (id:string, sound:string, name:string) => ipcRenderer.invoke("desktop-project", id, "renameSound", sound, name),
  relinkSound: (id:string, sound:string) => ipcRenderer.invoke("desktop-project", id, "relinkSound", sound),
  removeSound: (id:string, sound:string) => ipcRenderer.invoke("desktop-project", id, "removeSound", sound),
  providers: {
    onGeneration: listener => {
      const relay = (_event: Electron.IpcRendererEvent, generation: number) => listener(generation);
      ipcRenderer.on("connection-generation", relay);
      return () => ipcRenderer.removeListener("connection-generation", relay);
    },
    list: (id: string, pick?: unknown) =>
      ipcRenderer.invoke("desktop-project", id, "providerList", pick),
    save: (id: string, input: unknown) =>
      ipcRenderer.invoke("desktop-project", id, "providerSave", input),
    delete: (id: string, provider: string) =>
      ipcRenderer.invoke("desktop-project", id, "providerDelete", provider),
    activate: (id: string, provider: string) =>
      ipcRenderer.invoke("desktop-project", id, "providerActivate", provider),
    test: (id: string, provider: unknown) =>
      ipcRenderer.invoke("desktop-project", id, "providerTest", provider),
    fetchModels: (id: string, provider: unknown) =>
      ipcRenderer.invoke(
        "desktop-project",
        id,
        "providerFetchModels",
        provider,
      ),
  },
  reopen: (id: ProjectAddress) => ipcRenderer.invoke("desktop-project", id, "reopen"),
  timeline: (id: string) => ipcRenderer.invoke("desktop-project", id, "timeline"),
  exportDiagnostics: (id: string) => ipcRenderer.invoke("desktop-project", id, "exportDiagnostics"),
  diagnostics: (id: string) => ipcRenderer.invoke("desktop-project", id, "diagnostics"),
  syncState: (id: ProjectAddress) =>
    ipcRenderer.invoke("desktop-project", id, "syncState"),
  lockScope: (id: string, input: LockScopeInput) =>
    ipcRenderer.invoke("desktop-project", id, "lockScope", input),
  unlockScope: (id: string, scopeId: string) =>
    ipcRenderer.invoke("desktop-project", id, "unlockScope", scopeId),
  onChatTool: (listener: (id: string, event: ChatToolEvent) => void) => {
    const f = (_: unknown, id: string, event: ChatToolEvent) => listener(id, event);
    ipcRenderer.on("chat-tool", f);
    return () => {
      ipcRenderer.removeListener("chat-tool", f);
    };
  },
  onSyncState: (listener: (id: string, state: SyncState) => void) => {
    const f = (_: unknown, id: string, state: SyncState) => listener(id, state);
    ipcRenderer.on("sync-state", f);
    return () => {
      ipcRenderer.removeListener("sync-state", f);
    };
  },
  modelSettings: (
    id: string,
    action: "modelInfo" | "modelWW" | "modelId" | "modelFile",
    value?: string,
  ) =>
    ["modelInfo", "modelWW", "modelId", "modelFile"].includes(action)
      ? ipcRenderer.invoke("desktop-project", id, action, value)
      : Promise.reject(Error("无效模型操作")),
  openExample: id => ipcRenderer.invoke("desktop-project", id, "openExample"),
  importProject: (id: string) =>
    ipcRenderer.invoke("desktop-project", id, "importProject"),
  reference: (id: string) =>
    ipcRenderer.invoke("desktop-project", id, "reference"),
  readReference: (id: string) => ipcRenderer.invoke("desktop-project", id, "readReference"),
  currentReference: (id: string) => ipcRenderer.invoke("desktop-project", id, "currentReference"),
  listReferenceBundles: (id: string) => ipcRenderer.invoke("desktop-project", id, "listReferenceBundles"),
  selectReferenceBundle: (id: string, bundleId: string) => ipcRenderer.invoke("desktop-project", id, "selectReferenceBundle", bundleId),
  readReferenceRange: (id: string, reference: string, range: ReferenceRange | null) =>
    ipcRenderer.invoke("desktop-project", id, "readReferenceRange", reference, range),
  referenceAudio: (id: string, reference: string) => ipcRenderer.invoke("desktop-project", id, "referenceAudio", reference),
  releaseReferenceAudio: (id: string, url: string) => ipcRenderer.invoke("desktop-project", id, "releaseReferenceAudio", url),
  extractReference: (id, reading, calibration, mode) => ipcRenderer.invoke("desktop-project", id, "extractReference", reading, calibration, mode),
  cancelReferencePreview: id => ipcRenderer.invoke("desktop-project", id, "cancelReferencePreview"),
  getAmtStatus: id => ipcRenderer.invoke("desktop-project", id, "getAmtStatus"),
  setupAmtRuntime: id => ipcRenderer.invoke("desktop-project", id, "setupAmtRuntime"),
  cancelAmtSetup: id => ipcRenderer.invoke("desktop-project", id, "cancelAmtSetup"),
  getReferenceStems: (id, asset) => ipcRenderer.invoke("desktop-project", id, "getReferenceStems", asset),
  importReferenceTracks: (id, input) => ipcRenderer.invoke("desktop-project", id, "importReferenceTracks", input),
  generateReferenceSkillDraft: (id, asset, note) => ipcRenderer.invoke("desktop-project", id, "generateReferenceSkillDraft", asset, note),
  saveProjectSkill: (id, input) => ipcRenderer.invoke("desktop-project", id, "saveProjectSkill", input),
  deleteProjectSkill: (id, skillId) => ipcRenderer.invoke("desktop-project", id, "deleteProjectSkill", skillId),
  saveReference: (id: string, preview: string, allowLowConfidence: boolean) =>
    ipcRenderer.invoke("desktop-project", id, "saveReference", preview, allowLowConfidence),
  presets: (id: string) => ipcRenderer.invoke("desktop-project", id, "presets"),
  clips: (id: string, track: string) =>
    ipcRenderer.invoke("desktop-project", id, "clips", track),
  adjustVelocity: (id: string, track: string, start: number, end: number, delta: number, revision: number) =>
    ipcRenderer.invoke("desktop-project", id, "adjustVelocity", track, start, end, delta, revision),
  referenceHarmonySources: (id: string) =>
    ipcRenderer.invoke("desktop-project", id, "referenceHarmonySources"),
  previewBass: (id: string, track: string, start: number, end: number, chords: string[], revision: number, reference?: ReferenceHarmonyChoice) =>
    ipcRenderer.invoke("desktop-project", id, "previewBass", track, start, end, chords, revision, reference),
  applyBassPreview: (id: string, candidate: string) =>
    ipcRenderer.invoke("desktop-project", id, "applyBassPreview", candidate),
  discardBassPreview: (id: string, candidate: string) =>
    ipcRenderer.invoke("desktop-project", id, "discardBassPreview", candidate),
  edit: (
    id: ProjectAddress,
    track: string,
    action: string,
    payload: unknown[] | AudioEnvelopeEdit | VocalPatchInput,
    revision: number,
    groupId?: string,
  ) =>
    invokeEdit(id, "edit", track, action, payload, revision, groupId),
  preview: (id: string, preset: string) =>
    ipcRenderer.invoke("desktop-project", id, "preview", preset),
  bindDefaults: (id: string) =>
    ipcRenderer.invoke("desktop-project", id, "bindDefaults"),
  bind: (id: string, t: string, p: string, r: number) =>
    ipcRenderer.invoke("desktop-project", id, "bind", t, p, r),
  mix: (id: string, t: string, p: string, v: boolean, r: number) =>
    invokeEdit(id, "mix", t, p, v, r),
  exportFiles: (id: string, f: ExportFormat, a: number, b: number, trackIds?: string[], jobId?: string, packageAudio?: AudioPreset, grid?: ScoreGrid, master_trim_db?: number) =>
    ipcRenderer.invoke("desktop-project", id, "exportFiles", f, a, b, trackIds, jobId, packageAudio, grid, master_trim_db),
  exportVocalBundle: (id: string, request: VocalBundleExportRequest, jobId?: string) =>
    ipcRenderer.invoke("desktop-project", id, "exportVocalBundle", request, jobId),
  cancelExport: (id: string, jobId: string) => ipcRenderer.invoke("desktop-project", id, "cancelExport", jobId),
  notifyTaskDone: (payload) => ipcRenderer.invoke("desktop:notify-task-done", payload),
  addAudio: (id: string, name: string) =>
    ipcRenderer.invoke("desktop-project", id, "addAudio", name),
  regions: (id: string, t: string, w = false) =>
    ipcRenderer.invoke("desktop-project", id, "regions", t, w),
  audioWaveformWindow: (id: string, request: AudioWaveformWindowRequest) =>
    ipcRenderer.invoke("desktop-project", id, "audioWaveformWindow", request),
  vocalAnalyze: (id: string, request: VocalAnalyzeRequest) =>
    ipcRenderer.invoke("desktop-project", id, "vocalAnalyze", request),
  vocalQuery: (id: string, request: VocalQueryRequest) =>
    ipcRenderer.invoke("desktop-project", id, "vocalQuery", request),
  vocalDryPreview: (id: string, request: VocalDryPreviewRequest) =>
    ipcRenderer.invoke("desktop-project", id, "vocalDryPreview", request),
  previewVocal: (id: ProjectAddress, request: VocalCandidatePreviewRequest) =>
    ipcRenderer.invoke("desktop-project", id, "previewVocal", request),
  applyVocalCandidate: (id: ProjectAddress, binding: VocalCandidateBinding) =>
    ipcRenderer.invoke("desktop-project", id, "applyVocalCandidate", binding),
  discardVocalCandidate: (id: ProjectAddress, binding: VocalCandidateBinding) =>
    ipcRenderer.invoke("desktop-project", id, "discardVocalCandidate", binding),
  cancelVocalAnalysis: (id: string) => ipcRenderer.invoke("desktop-project", id, "cancelVocalAnalysis"),
  cancelVocalPreview: (id: string) => ipcRenderer.invoke("desktop-project", id, "cancelVocalPreview"),
  learnNoiseProfile: (id: string, input: LearnNoiseProfileRequest): Promise<LearnNoiseProfileResult> =>
    invokeEdit(id, "learnNoiseProfile", input),
  importAudio: (id: string, t: string, at: number, r: number) =>
    ipcRenderer.invoke("desktop-project", id, "importAudio", t, at, r),
  setTimeline: (
    id: string,
    bpm: number,
    numerator: number,
    denominator: number,
    rev: number,
  ) =>
    ipcRenderer.invoke(
      "desktop-project",
      id,
      "setTimeline",
      bpm,
      numerator,
      denominator,
      rev,
    ),
  listVersions: (id, page) => ipcRenderer.invoke("desktop-project", id, "listVersions", page),
  auditionVersion: (id, versionId) => ipcRenderer.invoke("desktop-project", id, "auditionVersion", versionId),
  restoreVersion: (id, versionId, revision) => invokeEdit(id, "restoreVersion", versionId, revision),
  checkpoints: (
    id: string,
    action: "list" | "save" | "restore",
    labelOrId?: string,
  ) =>
    ipcRenderer.invoke("desktop-project", id, "checkpoints", action, labelOrId),
  importSample: (id: string, track: string | null, beat: number, rev: number, options?: SampleImportOptions) =>
    ipcRenderer.invoke("desktop-project", id, "importSample", track, beat, rev, undefined, options),
  pickMidi: id => ipcRenderer.invoke("desktop-project", id, "pickMidi"),
  dropMidi: (id, file) => {
    const filename = webUtils.getPathForFile(file);
    return filename
      ? ipcRenderer.invoke("desktop-project", id, "dropMidi", filename)
      : Promise.reject(Error("请选择本地 MIDI 文件"));
  },
  previewMidi: (id, source, options) => ipcRenderer.invoke("desktop-project", id, "previewMidi", source, options),
  commitMidi: (id, source, preview) => ipcRenderer.invoke("desktop-project", id, "commitMidi", source, preview),
  discardMidi: (id, source) => ipcRenderer.invoke("desktop-project", id, "discardMidi", source),
  onLockConflict: listener => {
    const receive = (_: unknown, id: string, details: Parameters<typeof listener>[1]) => listener(id, details);
    ipcRenderer.on("lock-conflict", receive);
    return () => ipcRenderer.removeListener("lock-conflict", receive);
  },
  onSampleProgress: listener => {
    const receive = (_: unknown, id: string, item: Parameters<typeof listener>[1]) => listener(id, item);
    ipcRenderer.on("sample-progress", receive);
    return () => ipcRenderer.removeListener("sample-progress", receive);
  },
  cancelSamples: id => ipcRenderer.invoke("desktop-project", id, "cancelSamples"),
  dropAudioSample: (id, files, track, beat, rev, options?: SampleImportOptions) => {
    const localPaths = files.map(file => webUtils.getPathForFile(file));
    return localPaths.every(Boolean)
      ? ipcRenderer.invoke("desktop-project", id, "importSample", track, beat, rev, localPaths, options)
      : Promise.reject(Error("请选择本地音频文件"));
  },
  command: (id: ProjectAddress, text: string, readOnly?: boolean) =>
    ipcRenderer.invoke("desktop-project", id, "command", text, readOnly),
  chat: (id: ProjectAddress, text: string, style?: ReplyStyleId, turnId?: string, selection?: EditorSelection, readOnly?: boolean, preferences?: TurnPreferences) =>
    ipcRenderer.invoke("desktop-project", id, "chat", text, style, turnId, selection, readOnly, preferences),
  compactChat: (id: ProjectAddress, pick?: TurnPreferences["model"]) =>
    ipcRenderer.invoke("desktop-project", id, "compactChat",pick),
  retryChatSave: (id: ProjectAddress, turnId: string) => ipcRenderer.invoke("desktop-project", id, "retryChatSave", turnId),
  resetChat: (id: ProjectAddress) =>
    ipcRenderer.invoke("desktop-project", id, "resetChat"),
  forkProject: id => ipcRenderer.invoke("desktop-project", id, "forkProject"),
  forkThread: id => ipcRenderer.invoke("desktop-project", id, "forkProject"),
  listWorkspace: legacy => ipcRenderer.invoke("desktop-workspace", "listWorkspace", ...(legacy ? [legacy] : [])),
  saveGroup: group => ipcRenderer.invoke("desktop-workspace", "saveGroup", group),
  initWorkspaceProject: (id, groupId, title) => ipcRenderer.invoke("desktop-project", id, "initWorkspaceProject", groupId, title),
  updateWorkspaceProject: (id, patch) => ipcRenderer.invoke("desktop-project", id, "updateWorkspaceProject", patch),
  saveThreadDraft: (id, thread, state) => ipcRenderer.invoke("desktop-project", id, "saveThreadDraft", thread, state),
  listThreads: id => ipcRenderer.invoke("desktop-project", id, "listThreads"),
  verifyRecoveryDisk: (id, source) => ipcRenderer.invoke("desktop-project", id, "verifyRecoveryDisk", source),
  verifyAndContinueInNewThread: (id, source) => ipcRenderer.invoke("desktop-project", id, "verifyAndContinueInNewThread", source),
  createThread: (id, title) => ipcRenderer.invoke("desktop-project", id, "createThread", title),
  switchThread: (id, threadId) => ipcRenderer.invoke("desktop-project", id, "switchThread", threadId),
  accessThread: (id, threadId) => ipcRenderer.invoke("desktop-project", id, "accessThread", threadId),
  renameThread: (id, threadId, title) => ipcRenderer.invoke("desktop-project", id, "renameThread", threadId, title),
  archiveThread: (id, threadId) => ipcRenderer.invoke("desktop-project", id, "archiveThread", threadId),
  restoreThread: (id, threadId) => ipcRenderer.invoke("desktop-project", id, "restoreThread", threadId),
  deleteThread: (id, threadId) => ipcRenderer.invoke("desktop-project", id, "deleteThread", threadId),
  deleteGroup: groupId => ipcRenderer.invoke("desktop-workspace", "deleteGroup", groupId),
  deleteProject: request => ipcRenderer.invoke("desktop-project", request.projectId, "deleteProject", request),
  steerChat: (id: ProjectAddress, turnId: string, text: string, creationMode?: CreationMode) => ipcRenderer.invoke("desktop-project", id, "steerChat", turnId, text, creationMode),
  cancelChat: (id: ProjectAddress, turnId?: string) =>
    ipcRenderer.invoke("desktop-project", id, "cancelChat", turnId),
  confirmHostAction: (token: string) => ipcRenderer.invoke("confirm-host-action", token),
  dismissHostAction: (token: string) => ipcRenderer.invoke("dismiss-host-action", token),
  liveAssetStatus: id => ipcRenderer.invoke("desktop-project", id, "liveAssetStatus"),
  onLiveAssetsChanged: listener => {
    const receive = (_: unknown, id: string) => listener(id);
    ipcRenderer.on("live-assets-changed", receive);
    return () => ipcRenderer.removeListener("live-assets-changed", receive);
  },
  onHostAction: (listener: (proposal: HostActionProposal | null) => void) => {
    const receive = (_: unknown, proposal: HostActionProposal | null) => listener(proposal);
    ipcRenderer.on("host-action", receive);
    return () => ipcRenderer.removeListener("host-action", receive);
  },
  onChatProgress: (listener: (id: string, turnId: string, event: ChatProgress) => void) => {
    const f = (_: unknown, id: string, payload: { turnId: string; event: ChatProgress }) =>
      listener(id, payload.turnId, payload.event);
    ipcRenderer.on("chat-progress", f);
    return () => ipcRenderer.removeListener("chat-progress", f);
  },
  onTracksChanged: (listener: (id: string) => void) => {
    const notify = (_: unknown, id: string) => listener(id);
    ipcRenderer.on("tracks-changed", notify);
    return () => ipcRenderer.removeListener("tracks-changed", notify);
  },
  onAudio: (listener: (id: string, url: string | null) => void) => {
    const f = (_: unknown, id: string, url: string | null) => listener(id, url);
    ipcRenderer.on("command-audio", f);
    return () => ipcRenderer.removeListener("command-audio", f);
  },
  onChatThinking: (listener: (id: string, text: string, turnId: string) => void) => {
    const f = (_: unknown, id: string, payload: { text: string; turnId: string }) =>
      listener(id, payload.text, payload.turnId);
    ipcRenderer.on("chat-thinking", f);
    return () => ipcRenderer.removeListener("chat-thinking", f);
  },
  onChatDelta: (listener: (id: string, text: string, turnId: string) => void) => {
    const f = (_: unknown, id: string, payload: { text: string; turnId: string }) =>
      listener(id, payload.text, payload.turnId);
    ipcRenderer.on("chat-delta", f);
    return () => ipcRenderer.removeListener("chat-delta", f);
  },
  platform: process.platform,
  summary: (id: ProjectAddress) => ipcRenderer.invoke("desktop-project", id, "summary"),
  add: (id: string, name: string, preset: string) =>
    ipcRenderer.invoke("desktop-project", id, "add", name, preset),
  pan: (id: string, track: string, value: number, revision: number) =>
    invokeEdit(id, "pan", track, value, revision),
  gain: (id: string, track: string, db: number, revision: number) =>
    invokeEdit(id, "gain", track, db, revision),
  note: (
    id: string,
    track: string,
    pitch: number,
    start: number,
    length: number,
    velocity: number,
    revision: number,
  ) =>
    ipcRenderer.invoke(
      "desktop-project",
      id,
      "note",
      track,
      pitch,
      start,
      length,
      velocity,
      revision,
    ),
  midi: (id: string) => ipcRenderer.invoke("desktop-project", id, "midi"),
  cancelPreview: (id: string) =>
    ipcRenderer.invoke("desktop-project", id, "cancelPreview"),
  optimizeMix: (id, pick, note, revision, options) => invokeEdit(id, "optimizeMix", pick, note, revision, options),
  previewMix: (id, binding, range) => invokeEdit(id, "previewMix", binding, range),
  applyMix: (id, binding) => invokeEdit(id, "applyMix", binding),
  discardMix: (id, binding) => invokeEdit(id, "discardMix", binding),
  resignMix: id => invokeEdit(id, "resignMix"),
  refreshMix: (id, revision) => invokeEdit(id, "refreshMix", revision),
  previewStatus: (id, url) => ipcRenderer.invoke("desktop-project", id, "previewStatus", url),
  monoCheck: (id, url) => ipcRenderer.invoke("desktop-project", id, "monoCheck", url),
  mixerEdit: (id, edit, revision) => invokeEdit(id, "mixerEdit", edit, revision),
  sendLevel: (id: string, track: string, bus: string, db: number | null, revision: number) =>
    invokeEdit(id, "sendLevel", track, bus, db, revision),
  clearSolo: (id: string, revision: number) => invokeEdit(id, "clearSolo", revision),
  renderUrl: (id: string, a: number, b: number, trackId?: string) =>
    ipcRenderer.invoke("desktop-project", id, "renderUrl", a, b, trackId),
  render: (id: string, ...range: number[]) =>
    ipcRenderer.invoke("desktop-project", id, "render", ...range),
};
contextBridge.exposeInMainWorld("desktop", desktop);
