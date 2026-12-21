import type { ListenDesktop } from "./listen-contract";
import type { AudioFailure, AudioStatus, ListeningNote, ListeningRequest, AudioVerification } from "./native-audio";
import type { ModelPick, StyleFeature } from "./composer-options";
import type { LegacySkill, SaveUserSkillInput, SkillAuthorization, SkillDetail, SkillMode, SkillSummary } from "../../music_agent_core/types.js" with { "resolution-mode": "import" };
export type { LegacySkill, SaveUserSkillInput, SkillAuthorization, SkillDetail, SkillMode, SkillSummary };
import type { ProviderInput, ProviderState } from "./model-connection";
import type { ChatFailure, EditorSelection, ChatProgress, ChatToolEvent, LockScopeInput, MusicInvariantsView, SyncState, VelocityEditResult } from "./sync-types";
import type { CreationMode, TurnPreferences } from "./composer-options";
import type { ReplyStyleId } from "./reply-styles";
export type { ChatToolEvent, SyncState } from "./sync-types";

export type InsertEffect = { effect_id: string; spatial_mode?: "plate" | "room" | "hall"; parameters?: Record<string, number> & { blend?: number }; bypassed?: boolean };
export type MixReturn = { bus_id: string; gain_db?: number; mute?: boolean; pan?: number; effects: InsertEffect[] };
// An absent Return list means the engine's two implicit, fully wet buses.
// An explicit list (including []) is authoritative.
export function mixerReturns(state: Summary): MixReturn[] {
  if (state.schema_version !== "2.0") return [];
  return state.mix_buses?.returns ?? ["reverb", "delay"]
    .filter(id => !state.tracks.some(t => t.track_id === id))
    .map(bus_id => ({ bus_id, effects: [{ effect_id: bus_id, parameters: { blend: 1 } }] }));
}
export type MixerEdit = {
  target: "track" | "group" | "return" | "master";
  id: string;
} & (
  | { action?: undefined; gain_db: number }
  | { action?: undefined; effect: InsertEffect } // existing editor upsert
  | { action: "trim"; target: "track"; input_trim_db: number }
  | { action: "pan"; target: "return" | "group"; pan: number }
  | { action: "mute"; target: "return" | "group"; mute: boolean }
  | { action: "output"; target: "track"; output_bus: string | null }
  | { action: "space"; target: "track" | "return"; bus_id: string; range: [number, number] | null }
  | { action: "fade"; target: "master"; range: [number, number] | null }
  | { action: "add"; effect: InsertEffect; index?: number }
  | { action: "remove"; index: number }
  | { action: "move"; index: number; direction: "up" | "down" }
  | { action: "bypass"; index: number; bypassed: boolean }
  | { action: "parameters"; index: number; parameters: Record<string, number>; spatial_mode?: InsertEffect["spatial_mode"] }
  | { action: "sidechain"; source_id: string | null }
);
export type MixAlignment = {
  enabled: boolean;
  target_lufs: number | null;
  before_gain_db: number;
  after_gain_db: number;
};
export type PreviewStatus = "ready" | "preview_expired";
export type MixChange = {
  target: "track" | "group" | "return" | "master" | "routing";
  node_id?: string;
  slots?: number[];
  id: string;
  field: "input_trim_db" | "volume_db" | "pan" | "mute" | "solo" | "effects" | "sends" |
    "output_bus" | "send_automation" | "gain_automation" | "automation" | "bus" | "sidechains" | "dsp";
  before: unknown;
  after: unknown;
};
export type MixOptions = { targetTrackIds?: string[]; referenceTrack?: string };
export type MixWindow = { start_beat: number; end_beat: number } | { start_bar: number; end_bar: number };
export type MixBinding = { txn_id: string; candidate_revision: number; audio_digest: string };
export type MixCategory = {
  title: "音量与声像" | "音色与动态" | "空间与自动化" | "母带与安全余量";
  items: string[];
};
export type MixResult = (({ state: "ACTIVE" } & MixBinding) |
  { state: "COMMITTED" | "CURRENT" | "UNCHANGED" }) & {
  categories: MixCategory[];
  loop?: MixWindow;
  start_samples?: number;
  end_samples?: number;
  tail_samples?: number;
  no_op: boolean;
  touched_track_ids: string[];
  changes: MixChange[];
  locked_track_ids: string[];
  limitations: string[];
  reason: string;
  reason_source: "model" | "host";
  before_audio?: string;
  after_audio?: string;
  alignment: MixAlignment;
  before: MasterReading;
  after?: MasterReading;
  revision: number;
  group_id?: string;
};
export type Track = {
  output_bus?: string | null;
  role?: string;
  role_hint?: string;
  automation?: { parameter: string; points: unknown[] }[];
  effects?: InsertEffect[];
  kind: string;
  track_id: string;
  name: string;
  note_count: number;
  midi_region_count?: number;
  mix: { volume_db: number; input_trim_db?: number; pan?: number; mute: boolean; solo: boolean };
  missing_dependency?: boolean;
  sound_binding?: { sound_id?:string; resource_digest?:string; catalog_revision?:number; display_name?:string; availability?:string; preset_id: string; midi_channel?: number };
};
export type GainReduction = {
  node_id: string; effect_id: "compressor" | "limiter"; slot: number; peak_gr_db: number; avg_gr_db: number;
};
export type AuditSpectrum = Record<"sub" | "low" | "low_mid" | "mid" | "presence" | "air", number>;
export type AuditReading = {
  integrated_lufs: number | null; lra_lu: number; true_peak_dbtp: number; rms_dbfs: number;
};
export type AuditTailMode = "zero_tail" | "engine_default";
export type StemAuditReading = {
  track_id: string; kind: string; peak_dbfs?: number; rms_dbfs?: number; status: string;
  render_tail_mode: AuditTailMode;
  ebu_r128: AuditReading | null;
  gr_stats?: GainReduction[];
  spectrum_bands?: AuditSpectrum;
  spectrum_bands_dbfs?: AuditSpectrum;
  spectral_tilt_db?: number | null;
};
export type MasterReading = {
  suggested_master_trim_db?: number;
  render_tail_mode?: "zero_tail" | "natural_tail" | "truncated_tail" | "engine_default";
  gr_stats?: GainReduction[];
  integrated_lufs: number | null; lra_lu: number | null; true_peak_dbtp: number | null;
};
export type LockConflict = {
  conflict_kind: "global_freeze" | "global" | "master" | "track" | "sidechain" | "shared_return" | "group";
  bus_id?: string;
  locked_track_ids: string[];
};
export type HistoryGroups = { undo_group_ids: string[]; redo_group_ids: string[] };
type GainPoint = { beat: number; value: number; curve?: "linear" | "step" };
export type Summary = {
  mix_v025_bus_auto_v1?: boolean;
  routing?: { track_outputs: { track_id: string; destination: string }[] };
  name?: string;
  master?: { mix: { gain_db: number; pan?: number; mute?: boolean; solo?: boolean }; effects: InsertEffect[] };
  mix_buses?: {
    sends?: { track_id: string; bus_id: string; gain_db: number }[];
    groups?: MixReturn[];
    send_automation?: { source_id: string; bus_id: string; points: GainPoint[] }[];
    master?: { gain_automation?: GainPoint[] };
    returns?: MixReturn[];
    sidechains?: { source_id: string; target_id: string; target_slot?: number }[];
    dsp?: { version?: number };
  } | null;
  schema_version?: "1.0" | "2.0";
  catalog_revision?: number;
  undoable_transaction_group?: boolean;
  mix_v022_fx_v1?: boolean;
  minimum_app_version?: string;
  edit_history?: Partial<HistoryGroups> & { undo: string | null; redo: string | null; undo_group_id?: string | null; redo_group_id?: string | null };
  addedTrack?: string;
  bindError?: string;
  timeline: {
    bpm: number;
    sample_rate: number;
    numerator: number;
    denominator: number;
    tempo_map?: Array<{ beat: number; bpm: number; curve?: string }>;
    meter_map?: Array<{ beat: number; numerator: number; denominator: number }>;
  };
  revision: number;
  tracks: Track[];
};
export type MidiPreviewOptions = {
  track_indexes: number[];
  timeline_policy: "keep" | "apply";
  trim_leading_silence: boolean;
};
export type MidiImportPreview = MidiPreviewOptions & {
  staged_ref: string;
  source_sha256: string;
  preview_id: string;
  session_id: string;
  expected_revision: number;
  project_track_count: number;
  tempo_map_count: number;
  meter_map_count: number;
  leading_silence: { beat: number } | null;
  missing_instrument_indexes: number[];
  logical_tracks: Array<{
    logical_track: number;
    name: string;
    channel: number;
    note_count: number;
    cc_count: number;
    pitch_bend_count: number;
    pitch_range: { min: number; max: number } | null;
    instrument: { label: string; preset_id: string; standard_kit_fallback: boolean } | null;
  }>;
};
export type MidiImportDraft = { name: string; preview: MidiImportPreview };
export type MidiImportResult = {
  status: "succeeded" | "uncertain" | "partial" | "failed";
  import_id: string;
  source_revision: number;
  revision: number;
  track_ids: string[];
};
declare global {
  interface Window {
    desktop: Desktop;
  }
}
export type VersionPage = { offset?: number; limit?: number };
export type ProjectVersion = {
  id: string;
  revision: number;
  createdAt: string;
  kind: "manual" | "manual-edit" | "chat" | "mix" | "listen" | "protection" | "restore" | "partial";
  summary: string;
  turnId?: string;
  messageId?: string;
  valid: boolean;
  reason?: string;
  missingAssets: string[];
};
export type VersionList = { items: ProjectVersion[]; total: number; hasMore: boolean };
export type VersionAudition = { version: ProjectVersion; url: string };
export type VersionRestore = { project: Summary; protectionVersionId: string; warnings: string[] };
export type Checkpoint = {
  checkpoint_id: string;
  label: string;
  created_at: string;
};
export type SampleProgress = {
  index: number; total: number; name: string; status: "导入中" | "已导入" | "已取消" | "失败"; reason?: string;
};
export type ImportedSample = { track_id: string; region_id: string };
export type ReferenceHarmonyChoice = {
  bundle_id: string;
  start_bar: number;
  calibration_revision: number;
};
export type ReferenceHarmonySource = Omit<ReferenceHarmonyChoice, "start_bar"> & {
  name: string;
  source_sha256: string;
  analyzed_range_seconds: ReferenceRange;
  last_bar: number;
  usable_bar_ranges: Array<{ start_bar: number; end_bar: number }>;
};
export type ReferenceRange = { start: number; end: number };
export const audioPresets = ["wav", "flac", "mp3", "m4a"] as const;
export type AudioPreset = typeof audioPresets[number];
export const scoreGrids = ["1/16", "1/8", "1/32"] as const;
export type ScoreGrid = typeof scoreGrids[number];
export type ExportFormat = AudioPreset | "musicxml" | "pdf" | "stems" | "midi" | "daw" | "package" | "markdown";
export type ExportResult = {
  copyRange?: { start_bar: number; end_bar: number; revision: number };
  master_trim_db?: number;
  true_peak_dbtp?: number;
  true_peak_warning?: "master_clipping";
  suggested_master_trim_db?: number;
  count: number;
  folder: string;
  resample?: { from: number; to: number };
  mix?: { effectiveTrackCount: number; nonSilent: boolean };
};
export type TaskDoneNotification = { taskId: string; title: string; body: string };
export const referenceMeters = ["2/4", "3/4", "4/4", "5/4", "6/8", "7/8", "12/8"] as const;
type ReferenceMeter = typeof referenceMeters[number];
export function isReferenceMeter(value: unknown): value is ReferenceMeter {
  return referenceMeters.some(meter => meter === value);
}
export type ReferenceCalibrationInput = { bpm?: number; meter?: ReferenceMeter; downbeat_seconds?: number | null;
  trim_leading_silence?: "none" | "first_note" | "bar"; chords?: Record<string, string> };
export type ReferenceReading = {
  source_type?: "audio" | "midi";
  name: string;
  reference_id: string;
  reading_key: string;
  tempo?: { bpm: number; confidence: number };
  meter?: { numerator: number; denominator: number; confidence: number };
  key?: { key_string: string; confidence: number };
  range: ReferenceRange;
  duration_seconds?: number;
  segment: boolean;
  calibration: ReferenceCalibrationInput;
  truncated: boolean;
  saved?: boolean;
  bundle?: ReferenceBundleSummary;
  preview?: ReferenceDraft;
  binding_pending?: boolean;
};
export type ReferenceSourceMode = "full_mix" | "solo_piano" | "solo_monophonic";
export type ReferenceAsset = { previewId: string; bundleId?: never } | { bundleId: string; previewId?: never };
export type ReferenceImportInput = ReferenceAsset & {
  revision: number; importId: string; trackIndexes: number[]; insertBeat?: number; applyTempoMap?: boolean;
};
export type ReferenceImportReceipt = {
  status: "succeeded" | "partial" | "failed" | "uncertain";
  idempotent_replay?: boolean;
  import_id: string; source_revision: number; revision: number; track_ids: string[]; tempo_map_applied: boolean;
};
export type ReferenceFactProfile = import("../../music_integration/types.js", { with: { "resolution-mode": "import" } }).ReferenceFactProfile;
export type ReferenceStem = {
  name: string; url: string; integrated_lufs: number | null; relative_lufs: number | null;
  start_seconds: number; end_seconds: number;
};
export type ReferenceSkillDraft = SaveUserSkillInput & { markdown: string; bodySha256: string; listeningNote?: string };

// Transient command payloads. No skill bodies, grants or confirmed skeletons cross this boundary.
export type StyleRequest =
  | { action: "start"; kind: StyleFeature; text: string }
  | { action: "skeleton"; token: string; text: string }
  | { action: "confirm"; token: string }
  | { action: "useReference"; asset: ReferenceAsset }
  | { action: "cancel" };
export type StyleGuidance = {
  taskId: string;
  revision: number;
  token: string;
  kind: StyleFeature;
  phase: "style" | "skeleton" | "confirm" | "reference" | "ready" | "audition" | "inspect" | "done";
  message: string;
  asset?: ReferenceAsset;
  skillId?: string;
  protectionId?: string;
};
export type AmtStatus = {
  python: string | null; modelDir: string | null; device: "cpu" | "cuda" | "unknown";
  availableProviders: string[];
  providers: Array<{ id: string; available: boolean; device?: "cpu" | "cuda" | "unknown"; reason?: string }>;
  loadedTrustedWeights: Record<string, string>;
};
export type ReferenceDraft = {
  midi?: {
    ppq: number; source_bpm: number; alignment: number; leading_beats: number; trim_beats: number;
    tempo_points: number; meter_points: number;
  };
  preview_id: string;
  calibration_revision: number;
  fact_profile?: ReferenceFactProfile |
    import("../../music_integration/types.js", { with: { "resolution-mode": "import" } }).MidiReferenceFactProfile;
  source_mode?: ReferenceSourceMode;
  provider?: string;
  tracks?: Array<{ index: number; name: string; role: string; stem_name?: string; note_count: number }>;
  calibration_bpm?: number;
  calibration: ReferenceCalibrationInput;
  bpm: number;
  meter: { numerator: number; denominator: number };
  grid?: { confidence: number; pickup: number };
  fixed_grid: boolean;
  confidence: number;
  bars: number;
  usable_bars: number;
  has_transcribed_notes?: boolean;
  first_bars: { index: number; start_seconds: number; end_seconds: number; chord: string; confidence: number }[];
};
export type ReferenceBundleEntry = {
  bundle_id: string;
  name: string;
  analyzed_range_seconds?: ReferenceRange;
  validity: "valid" | "invalidated";
};
export type ReferenceBundleSummary = Omit<ReferenceDraft, "preview_id"> & {
  bundle_id: string;
  validity: ReferenceBundleEntry["validity"];
  can_generate_skill: boolean;
};
export type AuditionLoudnessReading =
  | { status: "ok"; integrated_lufs: number; true_peak_dbtp: number }
  | { status: "silence" | "too_short" | "below_gate"; integrated_lufs: null; true_peak_dbtp: number | null }
  | { status: "unavailable"; integrated_lufs: null; true_peak_dbtp: null; reason: "decoder_unavailable" | "measurement_failed" };
export type AuditionLoudness = {
  method: "ffmpeg_loudnorm";
  range: { start_sample: number; end_sample: number; sample_rate: number };
  original: AuditionLoudnessReading;
  candidate: AuditionLoudnessReading;
  match: {
    target_lufs: number;
    true_peak_ceiling_dbtp: number;
    original_gain_db: number;
    candidate_gain_db: number;
  } | null;
};
export type BassPreviewReport = {
  candidate_id: string;
  track_id: string;
  start_bar: number;
  end_bar: number;
  revision: number;
  notes_added: number;
  notes_removed: number;
  harmony_source: "manual" | "project" | "reference";
  loudness?: AuditionLoudness;
  reference_harmony?: ReferenceHarmonyChoice & {
    name: string;
    source_sha256: string;
    end_bar: number;
    chords: string[];
    source_range_seconds: ReferenceRange;
    min_confidence: number;
  };
};
export type BassComparison = BassPreviewReport & { originalUrl: string; candidateUrl: string };
export type LocalSound = {
  aliases?: string[];
  tags?: string[];
  digest?: string;
  contentSha256?: string;
  managed?: boolean;
  opcodeReport?: { ignored: Record<string, number>; partial: boolean };
  id: string;
  name: string;
  format: string;
  availability: string;
  count: number;
  origin: "builtin" | "imported" | "catalog" | "registered";
  categories: string[];
  usedBy: string[];
  removable: boolean;
  purpose?: string;
  capabilityOnly?: boolean;
  auditionUnavailable?: string;
};
export type SoundPreviewPreset = { id: string; label: string };
export type CatalogSound = {
  id: string;
  name: string;
  purpose: string;
  author: string;
  license: string;
  source: string;
  size: number;
  category: string;
};
export type SoundImportResult = { added: string[]; failed: { name: string; message: string }[] };
export type ChatReply = string | { paused: true; historyError?: string };
export type Theme = "light" | "dark" | "eyecare" | "neon";
export const songFields = {
  lyricist: "作词", composer: "作曲", arranger: "编曲", vocalist: "演唱",
  artist: "艺人", genre: "风格", comment: "备注",
} as const;
export type SongMeta = Partial<Record<keyof typeof songFields, string>>;

export interface Desktop extends ListenDesktop {
  readonly initialTheme: Theme;
  readonly showOfflineExample: boolean;
  setTheme(theme: Theme): Promise<void>;
  getTelemetryEnabled(): Promise<boolean>;
  setTelemetryEnabled(enabled: boolean): Promise<boolean>;
  renameProject(id: string, name: string, revision: number): Promise<void>;
  getSongMeta(id: string): Promise<SongMeta>;
  setSongMeta(id: string, meta: SongMeta): Promise<void>;
  audioCapabilityStatus(id: string, pick?: ModelPick): Promise<AudioStatus | AudioFailure>;
  verifyAudioEndpoint(id: string, pick?: ModelPick): Promise<AudioVerification | AudioFailure>;
  analyzeListeningNote(id: string, request: ListeningRequest, pick?: ModelPick): Promise<ListeningNote | AudioFailure>;
  cancelListeningNote(id: string, turnId?: string): Promise<void>;
  skills: {
    list(id: string): Promise<SkillSummary[]>;
    get(id: string, skillId: string): Promise<SkillDetail>;
    saveUser(id: string, input: SaveUserSkillInput): Promise<SkillDetail>;
    deleteUser(id: string, skillId: string): Promise<void>;
    setMode(id: string, skillId: string, mode: SkillMode, expected?: SkillAuthorization): Promise<SkillSummary[]>;
    setProjectPinned(id: string, skillId: string, pinned: boolean, expected?: SkillAuthorization): Promise<SkillSummary[]>;
    migrateLegacy(id: string, legacyItems: LegacySkill[]): Promise<{ migrated: number; skills: SkillSummary[] }>;
  };
  platform: string;
  providers: {
    onGeneration(listener: (generation: number) => void): () => void;
    list(id: string, pick?: ModelPick | null): Promise<ProviderState>;
    save(id: string, input: ProviderInput): Promise<ProviderState>;
    delete(id: string, provider: string): Promise<ProviderState>;
    activate(id: string, provider: string): Promise<ProviderState>;
    test(
      id: string,
      provider: string | ProviderInput,
    ): Promise<{
      ok: boolean;
      latencyMs: number;
      status?: number;
      message: string;
    }>;
    fetchModels(
      id: string,
      provider: string | ProviderInput,
    ): Promise<{ models: string[]; message?: string }>;
  };
  syncState(id: string): Promise<SyncState>;
  reopen(id: string): Promise<void>;
  timeline(id: string): Promise<import("./sync-types").RunEvent[]>;
  exportDiagnostics(id: string): Promise<boolean>;
  diagnostics(id: string): Promise<unknown>;
  lockScope(id: string, input: LockScopeInput): Promise<MusicInvariantsView["lockedScopes"][number]>;
  unlockScope(id: string, scopeId: string): Promise<boolean>;
  onChatTool(listener: (id: string, event: ChatToolEvent) => void): () => void;
  onSyncState(listener: (id: string, state: SyncState) => void): () => void;
  modelSettings: (
    id: string,
    action: "modelInfo" | "modelWW" | "modelId" | "modelFile",
    value?: string,
  ) => Promise<import("./model-connection").ModelInfo | null>;
  openExample: (id: string) => Promise<{ id: string; title: string }>;
  importProject: (id: string) => Promise<{ id: string; title: string } | null>;
  reference: (id: string) => Promise<string | null>;
  readReference(id: string): Promise<ReferenceReading | null>;
  currentReference(id: string): Promise<ReferenceReading | null>;
  listReferenceBundles(id: string): Promise<ReferenceBundleEntry[]>;
  selectReferenceBundle(id: string, bundleId: string): Promise<ReferenceReading>;
  readReferenceRange(id: string, reference: string, range: ReferenceRange | null): Promise<ReferenceReading>;
  referenceAudio(id: string, reference: string): Promise<string>;
  releaseReferenceAudio(id: string, url: string): Promise<void>;
  extractReference(id: string, reading: string, calibration: ReferenceCalibrationInput, source_mode?: ReferenceSourceMode): Promise<ReferenceDraft>;
  cancelReferencePreview(id: string): Promise<void>;
  getAmtStatus(id: string): Promise<AmtStatus>;
  setupAmtRuntime(id: string): Promise<AmtStatus | null>;
  cancelAmtSetup(id: string): Promise<void>;
  getReferenceStems(id: string, asset: ReferenceAsset): Promise<ReferenceStem[]>;
  importReferenceTracks(id: string, input: ReferenceImportInput): Promise<ReferenceImportReceipt>;
  generateReferenceSkillDraft(id: string, asset: ReferenceAsset, listeningNote?: string): Promise<ReferenceSkillDraft>;
  saveProjectSkill(id: string, input: SaveUserSkillInput): Promise<SkillDetail>;
  deleteProjectSkill(id: string, skillId: string): Promise<void>;
  saveReference(id: string, preview: string, allowLowConfidence: boolean): Promise<string>;
  onTracksChanged: (listener: (id: string) => void) => () => void;
  onAudio: (f: (id: string, url: string | null) => void) => () => void;
  pickProjectFolder(id:string):Promise<{id:string;title:string}|null>;
  newFolderChat(id:string,folder:string):Promise<string>;
  sounds(id: string): Promise<LocalSound[]>;
  soundPreviewPresets(id: string, soundId: string): Promise<SoundPreviewPreset[]>;
  soundPreview(id: string, soundId: string, presetId: string): Promise<Uint8Array<ArrayBuffer>>;
  soundLibraryCatalog(id: string): Promise<CatalogSound[]>;
  openSoundSource(id: string, sound: string): Promise<void>;
  onSoundsChanged(listener: (id: string) => void): () => void;
  installSound(id: string, sound: string): Promise<string>;
  importSound(id:string): Promise<string | null>;
  importSounds(id: string): Promise<SoundImportResult | null>;
  renameSound(id:string, sound:string, name:string): Promise<void>;
  relinkSound(id:string, sound:string): Promise<string | null>;
  removeSound(id:string, sound:string): Promise<void>;
  presets: (
    id: string,
  ) => Promise<{ id: string; label: string; category: string; source?:string; soundId?:string; aliases?:string[]; tags?:string[]; contentSha256?:string }[]>;
  command(id: string, text: string | StyleRequest, readOnly?: boolean): Promise<string | StyleGuidance>;
  copyText(text: string): Promise<void>;
  chat: (id: string, text: string, style?: ReplyStyleId, turnId?: string, selection?: EditorSelection, readOnly?: boolean, preferences?: TurnPreferences) => Promise<ChatReply | { failure: ChatFailure; text?: string }>;
  compactChat(id: string,pick?:TurnPreferences["model"]): Promise<string>;
  retryChatSave(id: string, turnId: string): Promise<import("./sync-types").TurnOutcome>;
  resetChat(id: string): Promise<void>;
  forkThread(sourceTaskId: string): Promise<{ id: string }>;
  deleteThread: (id: string) => Promise<void>;
  steerChat: (id: string, turnId: string, text: string, creationMode?: CreationMode) => Promise<void>;
  cancelChat: (id: string, turnId?: string) => Promise<void>;
  onChatProgress: (f: (id: string, turnId: string, event: ChatProgress) => void) => () => void;
  onChatThinking: (f: (id: string, text: string, turnId: string) => void) => () => void;
  onChatDelta: (f: (id: string, text: string, turnId: string) => void) => () => void;
  preview: (id: string, preset: string) => Promise<Uint8Array<ArrayBuffer>>;
  bindDefaults: (id: string) => Promise<Summary>;
  bind: (id: string, t: string, p: string, r: number) => Promise<Summary>;
  mix: (
    id: string,
    t: string,
    p: "mute" | "solo",
    v: boolean,
    r: number,
  ) => Promise<Summary>;
  addAudio: (id: string, name: string) => Promise<Summary>;
  setTimeline(
    id: string,
    bpm: number,
    numerator: number,
    denominator: number,
    rev: number,
  ): Promise<Summary>;
  listVersions(id: string, page?: VersionPage): Promise<VersionList>;
  auditionVersion(id: string, versionId: string): Promise<VersionAudition>;
  restoreVersion(id: string, versionId: string, expectedRevision: number): Promise<VersionRestore>;
  checkpoints(
    id: string,
    action: "list",
  ): Promise<{ checkpoints: Checkpoint[] }>;
  checkpoints(id: string, action: "save", label: string): Promise<Checkpoint>;
  checkpoints(
    id: string,
    action: "restore",
    checkpointId: string,
  ): Promise<{ restored: boolean }>;
  onLockConflict(listener: (id: string, details?: LockConflict) => void): () => void;
  onSampleProgress(listener: (id: string, progress: SampleProgress) => void): () => void;
  cancelSamples(id: string): Promise<void>;
  importSample(
    id: string,
    track: string | null,
    beat: number,
    rev: number,
  ): Promise<ImportedSample | null>;
  dropAudioSample(
    id: string,
    files: File[],
    track: string | null,
    beat: number,
    rev: number,
  ): Promise<ImportedSample | null>;
  pickMidi(id: string): Promise<MidiImportDraft | null>;
  dropMidi(id: string, file: File): Promise<MidiImportDraft>;
  previewMidi(id: string, source: string, options: MidiPreviewOptions): Promise<MidiImportPreview | null>;
  commitMidi(id: string, source: string, preview: string): Promise<MidiImportResult>;
  discardMidi(id: string, source: string): Promise<void>;
  importAudio: (
    id: string,
    t: string,
    at: number,
    r: number,
  ) => Promise<unknown>;
  exportFiles: (
    id: string,
    format: ExportFormat,
    startBar: number,
    endBar: number,
    trackIds?: string[],
    jobId?: string,
    packageAudio?: AudioPreset,
    grid?: ScoreGrid, master_trim_db?: number,
  ) => Promise<ExportResult | null>;
  cancelExport(id: string, jobId: string): Promise<void>;
  notifyTaskDone: (payload: TaskDoneNotification) => Promise<void>;
  regions: (
    id: string,
    t: string,
    waveform?: boolean,
  ) => Promise<{ regions: Region[] }>;
  clips: (
    id: string,
    track: string,
  ) => Promise<{ clips: Clip[]; revision: number }>;
  adjustVelocity(id: string, track: string, start: number, end: number, delta: number, revision: number): Promise<VelocityEditResult>;
  referenceHarmonySources(id: string): Promise<ReferenceHarmonySource[]>;
  previewBass(id: string, track: string, start: number, end: number, chords: string[], revision: number, reference?: ReferenceHarmonyChoice): Promise<BassComparison>;
  applyBassPreview(id: string, candidate: string): Promise<{ revision: number }>;
  discardBassPreview(id: string, candidate: string): Promise<void>;
  edit: (
    id: string,
    track: string,
    action: string,
    steps: unknown[],
    revision: number,
    groupId?: string,
  ) => Promise<{
    revision: number;
    steps?: Array<{ clip_id?: string; region_id?: string }>;
  }>;
  summary: (id: string) => Promise<Summary>;
  add: (id: string, name: string, preset: string) => Promise<Summary>;
  optimizeMix(id: string, pick: ModelPick | undefined, note: string, revision: number, options?: MixOptions): Promise<MixResult>;
  previewMix(id: string, binding: NonNullable<SyncState["pendingMix"]>, range?: MixWindow): Promise<MixResult>;
  applyMix(id: string, binding: MixBinding): Promise<MixResult>;
  discardMix(id: string, binding: Pick<MixBinding, "txn_id" | "candidate_revision">): Promise<void>;
  resignMix(id: string): Promise<MixResult>;
  refreshMix(id: string, revision: number): Promise<MixResult>;
  previewStatus(id: string, url: string): Promise<PreviewStatus>;
  monoCheck(id: string, url: string): Promise<{ status: "ready"; url: string } | { status: "preview_expired" }>;
  mixerEdit(id: string, edit: MixerEdit, revision: number): Promise<void>;
  sendLevel(id: string, track: string, bus: string, db: number | null, revision: number): Promise<void>;
  clearSolo(id: string, revision: number): Promise<void>;
  pan(
    id: string,
    track: string,
    value: number,
    revision: number,
  ): Promise<Summary>;
  gain: (
    id: string,
    track: string,
    db: number,
    revision: number,
  ) => Promise<Summary>;
  note: (
    id: string,
    track: string,
    pitch: number,
    start: number,
    length: number,
    velocity: number,
    revision: number,
  ) => Promise<Summary>;
  cancelPreview: (id: string) => Promise<void>;
  renderUrl: (
    id: string,
    a: number,
    b: number,
    trackId?: string,
  ) => Promise<{ url: string; revision: number; meter?: MasterReading }>;
  midi: (id: string) => Promise<Uint8Array<ArrayBuffer>>;
  render: (id: string, ...range: number[]) => Promise<Uint8Array<ArrayBuffer>>;
}
export type Region = {
  start_beat: number;
  end_beat: number;
  peaks?: number[];
  region_id: string;
  position_samples: number;
  length_samples: number;
  max_length_samples?: number;
  offset_samples: number;
  source: string;
};

export type Note = {
  note_id: number;
  start: number;
  length: number;
  pitch: number;
  velocity: number;
  channel: number;
};
export type Clip = {
  clip_id: string;
  start: number;
  length: number;
  source_offset: number;
  notes: Note[];
};
