import type { ProviderInput, ProviderState } from "./model-connection";
import type { ChatFailure, EditorSelection, ChatProgress, ChatToolEvent, LockScopeInput, MusicInvariantsView, SyncState } from "./sync-types";
import type { TurnPreferences } from "./composer-options";
import type { ReplyStyleId } from "./reply-styles";
export type { ChatToolEvent, SyncState } from "./sync-types";

export type Track = {
  kind: string;
  track_id: string;
  name: string;
  note_count: number;
  mix: { volume_db: number; pan?: number; mute: boolean; solo: boolean };
  sound_binding?: { sound_id?:string; preset_id: string; midi_channel?: number };
};
export type Summary = {
  edit_history?: { undo: string | null; redo: string | null };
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
declare global {
  interface Window {
    desktop: Desktop;
  }
}
export type Checkpoint = {
  checkpoint_id: string;
  label: string;
  created_at: string;
};
export type ImportedSample = { track_id: string; region_id: string };
export type LocalSound = {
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
export interface Desktop {
  platform: string;
  providers: {
    list(id: string): Promise<ProviderState>;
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
  lockScope(id: string, input: LockScopeInput): Promise<MusicInvariantsView["lockedScopes"][number]>;
  unlockScope(id: string, scopeId: string): Promise<boolean>;
  onChatTool(listener: (id: string, event: ChatToolEvent) => void): () => void;
  onSyncState(listener: (id: string, state: SyncState) => void): () => void;
  modelSettings: (
    id: string,
    action: "modelInfo" | "modelWW" | "modelId" | "modelFile",
    value?: string,
  ) => Promise<import("./model-connection").ModelInfo | null>;
  importProject: (id: string) => Promise<{ id: string; title: string } | null>;
  reference: (id: string) => Promise<string | null>;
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
  removeSound(id:string, sound:string): Promise<void>;
  presets: (
    id: string,
  ) => Promise<{ id: string; label: string; category: string; source?:string; soundId?:string }[]>;
  command: (id: string, text: string) => Promise<string>;
  chat: (id: string, text: string, style?: ReplyStyleId, turnId?: string, selection?: EditorSelection, readOnly?: boolean, preferences?: TurnPreferences) => Promise<ChatReply | { failure: ChatFailure; text?: string }>;
  compactChat(id: string,pick?:TurnPreferences["model"]): Promise<string>;
  retryChatSave(id: string, turnId: string): Promise<import("./sync-types").TurnOutcome>;
  resetChat(id: string): Promise<void>;
  forkThread(sourceTaskId: string): Promise<{ id: string }>;
  deleteThread: (id: string) => Promise<void>;
  steerChat: (id: string, turnId: string, text: string) => Promise<void>;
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
  importSample(
    id: string,
    track: string | null,
    beat: number,
    rev: number,
  ): Promise<ImportedSample | null>;
  dropAudioSample(
    id: string,
    file: File,
    track: string | null,
    beat: number,
    rev: number,
  ): Promise<ImportedSample>;
  importAudio: (
    id: string,
    t: string,
    at: number,
    r: number,
  ) => Promise<unknown>;
  exportFiles: (
    id: string,
    f: string,
    a: number,
    b: number,
  ) => Promise<{ count: number; folder: string } | null>;
  regions: (
    id: string,
    t: string,
    waveform?: boolean,
  ) => Promise<{ regions: Region[] }>;
  clips: (
    id: string,
    track: string,
  ) => Promise<{ clips: Clip[]; revision: number }>;
  edit: (
    id: string,
    track: string,
    action: string,
    steps: unknown[],
    revision: number,
  ) => Promise<{
    revision: number;
    steps?: Array<{ clip_id?: string; region_id?: string }>;
  }>;
  summary: (id: string) => Promise<Summary>;
  add: (id: string, name: string, preset: string) => Promise<Summary>;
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
  ) => Promise<{ url: string; revision: number }>;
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
