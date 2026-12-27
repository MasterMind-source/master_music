import { noiseProfileIdPattern, supportsMixV025, supportsVocalFxV1, usesMixV025, usesVocalFxV1 } from '../../mix-wire.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { z } from 'zod';
import { IntegrationError, failed, type HistoryGroups, type LockConflict, type ResourceBudgetDetails } from './contracts.js';
import { Sandbox } from './sandbox.js';

export function engineLifecycle(event: string, fields: Record<string, string | number | null | undefined> = {}) {
  const filename = process.env.MUSIC_LIFECYCLE_LOG;
  if (!filename) return;
  try {
    appendFileSync(filename, JSON.stringify({
      at: new Date().toISOString(), component: 'integration', event, pid: process.pid, ppid: process.ppid, ...fields,
    }) + '\n', { mode: 0o600 });
  } catch { /* Diagnostics do not own the engine lifecycle. */ }
}

export interface RenderMeters {
  suggested_master_trim_db?: number;
  ebu_r128?: { integrated_lufs: number | null; lra_lu: number; true_peak_dbtp: number; rms_dbfs: number };
  gr_stats?: Array<{
    node_id: string; effect_id: 'compressor' | 'limiter'; slot: number; peak_gr_db: number; avg_gr_db: number;
  }>;
  tail_truncated?: boolean;
}

const vocalDeliverable = z.enum(['master', 'instrumental', 'vocal_dry', 'vocal_wet']);
export type VocalDeliverable = z.infer<typeof vocalDeliverable>;

export const vocalBundleFields = {
  deliverables: z.array(vocalDeliverable).min(1).max(4)
    .refine(ids => new Set(ids).size === ids.length),
  vocal_track_ids: z.array(z.string().regex(/\S/).refine(id => !/[\u0000-\u001f\u007f-\u009f]/u.test(id)))
    .refine(ids => new Set(ids).size === ids.length),
  master_trim_db: z.number().finite().min(-120).max(0).optional(),
  tail_seconds: z.number().finite().min(0).max(60).optional(),
};

export function hasRequiredVocalTracks(input: { deliverables: VocalDeliverable[]; vocal_track_ids?: string[] }) {
  return input.deliverables.every(name => name === 'master') || !!input.vocal_track_ids?.length;
}

const vocalBundleRequestSchema = z.object({
  ...vocalBundleFields,
  vocal_track_ids: vocalBundleFields.vocal_track_ids.optional(),
  out_dir: z.string().refine(value => path.isAbsolute(value) && !value.includes('\0')),
}).strict().refine(hasRequiredVocalTracks, { path: ['vocal_track_ids'] });
export type VocalBundleRequest = z.input<typeof vocalBundleRequestSchema>;

const frameCount = z.number().int().safe().nonnegative();
const positiveCount = frameCount.min(1);
const vocalBundleFile = z.object({
  deliverable: vocalDeliverable,
  filename: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: positiveCount,
  frames: frameCount,
  sample_rate: positiveCount,
  channels: positiveCount,
  true_peak_dbtp: z.number().finite(),
}).refine(file => file.filename === `${file.deliverable}.wav`, { path: ['filename'] });

export const vocalBundleManifestSchema = z.object({
  manifest: z.literal('manifest.json'),
  deliverables: vocalBundleFields.deliverables,
  vocal_track_ids: vocalBundleFields.vocal_track_ids,
  files: z.array(vocalBundleFile).min(1).max(4),
  sample_rate: positiveCount,
  channels: positiveCount,
  content_samples: frameCount,
  common_pdc_samples: frameCount,
  natural_tail_samples: frameCount,
  total_frames: frameCount,
  limit_dbtp: z.number().finite(),
  master_trim_db: vocalBundleFields.master_trim_db.unwrap(),
  routing_policy: z.object({
    solo: z.string(),
    groups: z.string(),
    returns: z.string(),
    sidechain_detectors: z.string(),
    master: z.string(),
    vocal_dry: z.string(),
  }),
  nonlinear_sum_caveat: z.string(),
}).refine(result => result.files.length === result.deliverables.length &&
  result.files.every((file, index) => file.deliverable === result.deliverables[index]));
export type VocalBundleManifest = z.infer<typeof vocalBundleManifestSchema>;

const vocalBundlePeakFailure = z.object({
  deliverable: vocalDeliverable,
  reason: z.enum(['tail_truncated', 'non_finite_audio', 'missing_true_peak', 'true_peak_exceeded']),
  true_peak_dbtp: z.number().finite().nullable(),
  limit_dbtp: z.number().finite(),
  tail_truncated: z.boolean(),
  non_finite: z.boolean(),
}).partial();

export interface TxnPreviewWindow {
  start_sample?: number;
  end_sample?: number;
  start_samples?: number;
  end_samples?: number;
  start_beat?: number;
  end_beat?: number;
  start_bar?: number;
  end_bar?: number;
}

export interface TxnPreviewRequest extends TxnPreviewWindow {
  task_id: string;
  session_generation: string;
  operation_id: string;
  project_revision: number;
  engine_revision: number;
  txn_id: string;
  candidate_revision: number;
  preview_kind?: 'mix' | 'vocal';
  track_ids?: string[];
  bypass_vocal_edit?: boolean;
  tail_seconds?: number;
  export_job_id?: string;
}

export interface TxnPreviewResult extends RenderMeters {
  state: 'ACTIVE';
  txn_id: string;
  candidate_revision: number;
  artifact: string;
  audio_digest: string;
  start_samples: number;
  end_samples: number;
  content_samples: number;
  tail_samples: number;
}

export interface VocalPreviewResult extends TxnPreviewResult {
  preview_kind: 'vocal';
  preview_generation: number;
  preview_digest: string;
  base_revision: number;
  project_revision: number;
  engine_revision: number;
  sample_rate: number;
  bypass_vocal_edit: boolean;
  track_ids?: string[];
}

// Carry the engine's per-render readings only. A stem and the main mix may process different nodes.
export function renderMeters(result: RenderMeters | undefined) {
  return {
    ...(Number.isFinite(result?.suggested_master_trim_db) && { suggested_master_trim_db: result!.suggested_master_trim_db }),
    ...(result?.ebu_r128 && { ebu_r128: result.ebu_r128 }),
    ...(result?.gr_stats?.length && { gr_stats: result.gr_stats }),
  };
}

export interface AdapterOptions {
  binary: string;
  workspace: string;
  backend?: 'dummy' | 'jack';
  timeoutMs?: number;
  soundRegistryPath?: string;
  engineKind?: 'auto' | 'lite' | 'ardour';
}

const waveformId = z.string().regex(/\S/);
const audioWaveformWindowRequest = z.object({
  track_id: waveformId,
  region_id: waveformId,
  start_sample: z.number().int().safe().nonnegative(),
  end_sample: z.number().int().safe().positive(),
  buckets: z.number().int().min(1).max(4096),
  txn_id: waveformId.optional(),
  candidate_revision: z.number().int().safe().nonnegative().optional(),
}).strict().refine(({ start_sample, end_sample, txn_id, candidate_revision }) =>
  start_sample < end_sample && (txn_id === undefined) === (candidate_revision === undefined));

/** Half-open window in source-native frames. Supply both candidate fields for a staged read. */
export type AudioWaveformWindowRequest = z.input<typeof audioWaveformWindowRequest>;

export interface AudioWaveformWindowResult {
  sample_rate: number;
  channels: number;
  total_frames: number;
  content_sha256: string;
  start_sample: number;
  end_sample: number;
  /** Source frames per bucket. The final bucket is clipped to end_sample. */
  bucket_span: number;
  /** Base-2 logarithm of bucket_span. */
  level: number;
  /** Contiguous buckets starting at start_sample, up to the requested count. */
  peaks: Array<{ min: number; max: number }>;
  candidate_revision?: number;
}

type VocalFrameRange = { start_frame: number; end_frame: number };
type VocalScaleMode = 'chromatic' | 'major' | 'minor' | 'pentatonic_major' | 'pentatonic_minor';

export type VocalWarpAnchor = { src_frame: number; dst_frame: number };

export type VocalNoteOverride = VocalFrameRange & {
  pitch_shift_cents?: number;
  target_midi?: number | null;
  drift_scale?: number;
  vibrato_scale?: number;
  gain_db?: number;
  strength?: number | null;
  bypass?: boolean;
};

/** Persisted edits use absolute frames at the original source rate. */
export type VocalEditSpec = {
  base_sample_rate: number;
  algorithm_version: number;
  scale_root?: number;
  scale_mode?: VocalScaleMode;
  strength: number;
  stability: number;
  vibrato_preserve: number;
  note_overrides?: VocalNoteOverride[];
  warp_anchors?: VocalWarpAnchor[];
  split_frames?: number[];
  merge_ranges?: VocalFrameRange[];
};

export type VocalNoteBubble = VocalFrameRange & {
  center_midi: number;
  center_hz: number;
  drift_cents: number;
  vibrato_depth_cents: number;
  vibrato_rate_hz: number;
  voiced_ratio: number;
  rms_db: number;
};

export type VocalPitchFrame = {
  start_frame: number;
  f0_hz: number;
  voiced_probability: number;
  rms: number;
  target_f0_hz: number | null;
};

/** Supply both candidate fields for a staged read. */
type VocalRegionRead = {
  track_id: string;
  region_id: string;
  request_id?: string;
  txn_id?: string;
  candidate_revision?: number;
};

type VocalSourceAnalysis = {
  source_sha256: string;
  sample_rate: number;
  total_frames: number;
  hop_samples: number;
  algorithm_version: number;
  vocal_edit: VocalEditSpec | null;
  candidate_revision?: number;
};

export type VocalAnalyzeRequest = VocalRegionRead & { fmin_hz?: number; fmax_hz?: number };
export type VocalAnalyzeResult = VocalSourceAnalysis & {
  channels: 1 | 2;
  note_count: number;
  frame_count: number;
};

/** Half-open source window. Use next_note_start_frame to continue note paging. */
export type VocalQueryRequest = VocalRegionRead & Partial<VocalFrameRange> & {
  max_notes?: number;
  max_pitch_frames?: number;
  include_pitch_frames?: boolean;
};
export type VocalQueryResult = VocalSourceAnalysis & VocalFrameRange & {
  notes: VocalNoteBubble[];
  pitch_frames: VocalPitchFrame[];
  has_more_notes: boolean;
  next_note_start_frame: number | null;
};

/** Half-open window in native warp destination frames, or raw source frames when bypassed. */
export type VocalDryPreviewRequest = VocalRegionRead & VocalFrameRange & {
  vocal_edit?: VocalEditSpec;
  bypass_edit?: boolean;
};
export type VocalDryPreviewResult = VocalFrameRange & {
  sample_rate: number;
  channels: 1 | 2;
  frames: number;
  dsp_ms: number;
  total_ms: number;
  analysis_cache_hit: boolean;
  content_sha256: string;
  /** Base64-encoded float32 WAV at the native source rate. */
  wav_base64: string;
  candidate_revision?: number;
};

type VocalPatch =
  | {
      op: 'set';
      scale_root?: number | null;
      scale_mode?: VocalScaleMode | null;
      strength?: number | null;
      stability?: number | null;
      vibrato_preserve?: number | null;
      note_overrides?: VocalNoteOverride[];
      remove_note_overrides?: VocalFrameRange[];
    }
  | { op: 'warp'; warp_anchors: VocalWarpAnchor[] }
  | { op: 'split'; split_frames: number[] }
  | { op: 'merge'; merge_ranges: VocalFrameRange[] }
  | { op: 'reset'; scope?: 'all' | null }
  | { op: 'reset'; scope: 'note_range'; note_range: VocalFrameRange }
  | { op: 'reset'; scope: 'note_range'; note_ranges: VocalFrameRange[] };

export type VocalPatchInput = { region_id: string; patch: VocalPatch };
export type VocalPatchStep = VocalPatchInput & {
  op: 'vocal_patch';
  track_id?: string;
  expected_revision?: number;
};

const noiseProfileId = z.string().regex(noiseProfileIdPattern);
const noiseProfileRequestId = waveformId.refine(id => Buffer.byteLength(id) <= 1024);
export const audioLearnNoiseProfileFields = {
  track_id: waveformId,
  region_id: waveformId,
  start_sample: z.number().int().safe().nonnegative(),
  end_sample: z.number().int().safe().positive(),
  expected_revision: z.number().int().safe().nonnegative(),
  profile_id: noiseProfileId.optional(),
};
const audioLearnNoiseProfileRequest = z.object({
  ...audioLearnNoiseProfileFields,
  request_id: noiseProfileRequestId.optional(),
  locked_tracks: z.array(waveformId).optional(),
}).strict().refine(({ start_sample, end_sample }) => start_sample < end_sample);
const audioNoiseProfileQueryRequest = z.object({
  profile_id: noiseProfileId.optional(), request_id: noiseProfileRequestId.optional(),
}).strict();

/** Half-open offsets within the region, in project-rate samples. */
export type AudioLearnNoiseProfileRequest = z.input<typeof audioLearnNoiseProfileRequest>;
export type AudioNoiseProfileQueryRequest = z.input<typeof audioNoiseProfileQueryRequest>;

export interface NoiseProfileMetadata {
  sample_rate: number;
  source_sha256: string;
  start_frame: number;
  frame_count: number;
}
export interface NoiseProfile extends NoiseProfileMetadata {
  /** 128 positive finite bins. */
  bins: number[];
}
export interface AudioLearnNoiseProfileResult {
  profile_id: string;
  profile: NoiseProfile;
  revision: number;
  undo_group_id: string;
  history_groups?: HistoryGroups;
}
export type AudioNoiseProfileQueryResult = { revision: number } & (
  { profile_id: string; profile: NoiseProfile } | { noise_profiles: Record<string, NoiseProfile> }
);

/** Audio region as returned by Lite. Omitted envelope values are zero. */
export interface AudioRegion {
  region_id: string;
  position_samples: number;
  length_samples: number;
  offset_samples: number;
  source: string;
  gain_db?: number;
  fade_in_samples?: number;
  fade_out_samples?: number;
  vocal_edit?: VocalEditSpec;
}

export type AudioImportRequest = {
  path: string;
  position_samples: number;
  source_offset_samples?: number;
  long_media?: boolean;
} & ({ track_id: string; track_name?: never } | { track_id?: never; track_name: string });

export interface AudioImportResult extends AudioRegion {
  track_id: string;
  /** Older engines did not record audio import in their undo history. */
  undo_track_id?: string;
  revision?: number;
  history_groups?: HistoryGroups;
}

export type AudioEnvelopeEdit =
  | { region_id: string; gain_db?: number; fade_in_samples?: number; fade_out_samples?: number; crossfade?: never }
  | { crossfade: { left_region_id: string; right_region_id: string; length_samples?: number };
      region_id?: never; gain_db?: never; fade_in_samples?: never; fade_out_samples?: never };

export type AudioEnvelopeStep = { op: 'audio_envelope' } & AudioEnvelopeEdit;

export interface AudioCropStep {
  op: 'audio_crop';
  region_id: string;
  start_sample?: number;
  length_samples?: number;
  /** Absolute source offset in project-rate samples. */
  source_offset_samples?: number;
}

export const publicDesktopEditOps = [
  'clip_create', 'clip_place', 'clip_copy', 'clip_split', 'clip_delete', 'clip_notes', 'clip_transfer',
  'track_copy', 'track_delete', 'track_reorder', 'track_rename', 'audio_place', 'audio_delete', 'audio_copy', 'audio_split',
] as const;

export type DesktopEditStep = AudioEnvelopeStep | AudioCropStep | VocalPatchStep |
  { op: typeof publicDesktopEditOps[number]; [field: string]: unknown };

export type DesktopEditRequest = { expected_revision: number } & (
  | ({ action: 'audio_envelope'; track_id: string } & AudioEnvelopeEdit)
  | ({ action: 'vocal_patch'; track_id: string } & VocalPatchInput)
  | { action: 'apply'; track_id: string; steps: DesktopEditStep[] }
  | { action: 'undo' | 'redo'; track_id?: string; steps?: []; group_id?: string;
      operation_id?: string; task_id?: unknown; session_generation?: unknown; project_revision?: unknown }
);

export interface DesktopEditStepResult extends Partial<Omit<AudioRegion, 'vocal_edit'>> {
  vocal_edit?: VocalEditSpec | null;
  regions?: AudioRegion[];
  new_track_id?: string;
  [field: string]: unknown;
}

export interface DesktopEditResult {
  revision: number;
  track_id?: string;
  region_id?: string;
  vocal_edit?: VocalEditSpec | null;
  undo_track_id?: string;
  history_groups?: HistoryGroups;
  group_id?: string;
  commit_identity?: unknown;
  steps?: DesktopEditStepResult[];
  regions?: AudioRegion[];
}

export interface VocalPatchResult extends DesktopEditResult {
  track_id: string;
  region_id: string;
  vocal_edit: VocalEditSpec | null;
  undo_track_id: string;
}

export interface AudioEnvelopeResult extends DesktopEditResult {
  undo_track_id: string;
  regions: AudioRegion[];
  history_groups: HistoryGroups;
}

export function engineKindFromEnv(value = process.env.HME_ENGINE_KIND): NonNullable<AdapterOptions['engineKind']> {
  if (value === undefined || value === 'auto') return 'auto';
  if (value === 'lite' || value === 'ardour') return value;
  throw new IntegrationError('invalid_input', 'invalid_engine_kind', false, 'set_HME_ENGINE_KIND_to_auto_lite_or_ardour');
}

interface InflightEntry {
  resolve: (value: any) => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout;
}

type LateSettlement = () => Promise<void>;

const VOCAL_ANALYSIS_TIMEOUT_MS = 120_000;
const VOCAL_PREVIEW_TIMEOUT_MS = 120_000;
const MIX_PREVIEW_TIMEOUT_MS = 120_000;

function checkVocalCancellation(signal?: AbortSignal) {
  if (signal?.aborted) throw new IntegrationError('execution_failed', 'render_cancelled');
}

async function waitForVocalRead<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  checkVocalCancellation(signal);
  if (!signal) return run();
  // The adapter queue keeps ownership of the tagged reply after the caller stops waiting.
  let cancel: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(new IntegrationError('execution_failed', 'render_cancelled'));
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([run(), aborted]);
  } finally {
    signal.removeEventListener('abort', cancel!);
  }
}

const MUTATING_ENGINE_OPS = new Set([
  'create',
  'open',
  'reopen',
  'close',
  'desktop_edit','audio_import','audio_learn_noise_profile',
  'track_create',
  'track_delete',
  'midi_edit',
  'midi_range_replace',
  'sound_bind',
  'sound_preset_set',
  'sound_pack_apply',
  'project_apply',
  'project_checkpoint_restore',
  'mix_set',
  'effect_attach',
  'effect_set',
  'effect_remove',
  'save',
  'timeline_set',
  'set_timeline',
]);

export type CandidateView = {
  txn_id: string; candidate_revision: number; task_id: string; session_generation: string;
  engine_revision: number; project_revision: number; mix_only?: true; tracks: Set<string>;
};
export class EngineAdapter {
  private readonly route = new AsyncLocalStorage<{
    view: CandidateView; operationId: string; step: number; signal?: AbortSignal; failed?: boolean;
  }>();
  // Host metadata follows every subrequest, including nested batches,
  // without adding lock authority to any public tool arguments.
  private readonly locks = new AsyncLocalStorage<string[]>();
  withLocks<T>(ids: unknown, run: () => Promise<T>): Promise<T> {
    if (ids === undefined) return run();
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.trim()))
      throw new IntegrationError('invalid_input','invalid_locks');
    return this.locks.run([...ids], run);
  }
  private transactionGroups = false;
  supportsTransactionGroups() { return this.transactionGroups; }
  inCandidate() { return !!this.route.getStore(); }
  candidateRevision() { return this.route.getStore()?.view.candidate_revision; }
  withCandidate<T>(view: CandidateView, operationId: string, signal: AbortSignal | undefined, run: () => Promise<T>) {
    return this.route.run({ view, operationId, step: 0, signal }, async () => {
      const result = await run();
      if (this.route.getStore()?.failed) throw new IntegrationError('precondition', 'candidate_aborted');
      return result;
    });
  }
  private proc?: ChildProcessWithoutNullStreams;
  private processFinished?: Promise<void>;
  private rl?: readline.Interface;
  private inflight = new Map<string, InflightEntry>();
  private readonly lateSettlements = new Map<string, LateSettlement>();
  private queue: Promise<void> = Promise.resolve();
  private counter = 0;
  private allowUntaggedReplies = true;
  private closed = false;
  private revision = 0;
  private engineRevision?: number;
  private historyGroups?: HistoryGroups;
  takeHistoryGroups() {
    const groups = this.historyGroups;
    this.historyGroups = undefined;
    return groups;
  }
  private engineVersion?: string;
  desktopHead() { return { engine_revision: this.engineRevision, engine_version: this.engineVersion }; }
  private sessionId?: string;
  private readonly createdMidiTracks = new Set<string>();
  private sandbox: Sandbox;
  private projectPath?: string;
  private stderrTail = '';
  private backendUnavailable = false;
  private readonly engineKind: 'lite' | 'ardour';
  private readonly configuredEngineKind: NonNullable<AdapterOptions['engineKind']>;
  private restartRequired = false;
  private desktopEdits = false;
  private velocityPatch = false;
  private rangePreview = false;
  private scopedInspection = false;
  private undoableMidiRange = false;
  private undoableProjectMerge = false;
  private soundMapping = false;
  private soundCatalogV2 = false;
  private mixBusesV1 = false;
  private midiRange = false;
  private exportTrackSelection = false;
  private exportCancellation = false;
  private vocalExportV1 = false;
  private vocalCancelDir = tmpdir();
  private pitchBend = false;
  private mixEffectIds: string[] = [];
  private saturationFx = false;
  private mixV025 = false;
  private mixV022Fx = false;
  private audioStreamV1 = false;
  private audioEnvelopeV1 = false;
  private vocalEditV1 = false;
  private vocalAnalysisV1 = false;
  private vocalPreviewV1 = false;
  private worldVocalV1 = false;
  private vocalFxV1 = false;
  private soundRegistryPath?: string;
  private allowedPackRoots: string[] = [];

  constructor(private opts: AdapterOptions) {
    this.sandbox = new Sandbox(opts.workspace, opts.binary);
    const lib = path.join(path.dirname(path.resolve(opts.binary)), 'ardour-9.10', 'lib', 'ardour9');
    this.configuredEngineKind = opts.engineKind ?? engineKindFromEnv();
    this.engineKind = this.configuredEngineKind !== 'auto'
      ? this.configuredEngineKind
      : existsSync(lib) ? 'ardour' : 'lite';
  }

  async start(): Promise<void> {
    await this.sandbox.init();
    if (!this.allowedPackRoots.length) this.allowedPackRoots = this.sandbox.allowedPackRoots();
    const binaryPath = path.resolve(this.opts.binary);
    const prefix = path.dirname(binaryPath) + '/ardour-9.10';
    const lib = prefix + '/lib/ardour9';
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    const ardourEnv = {
      ARDOUR_DATA_PATH: prefix + '/share/ardour9',
      ARDOUR_CONFIG_PATH: prefix + '/etc',
      ARDOUR_DLL_PATH: lib,
      LV2_PATH: `${lib}/LV2:/usr/lib64/lv2`,
      VAMP_PATH: lib + '/vamp',
      E02_ARDOUR_LOCALE: prefix + '/share/ardour9/locale',
      LD_LIBRARY_PATH: `${lib}:${env.LD_LIBRARY_PATH ?? ''}`,
    };
    if (this.engineKind === 'ardour') {
      Object.assign(env, ardourEnv);
    } else {
      for (const key of Object.keys(env)) {
        if (key.startsWith('ARDOUR_') || Object.hasOwn(ardourEnv, key)) delete env[key];
      }
    }
    Object.assign(env, {
      HME_AUDIO_BACKEND: this.opts.backend ?? 'dummy',
      HME_SOUND_REGISTRY: this.soundRegistryPath ??= this.getSoundRegistryPath(),
    });
    if (this.engineKind === 'lite') {
      env.HME_ALLOWED_SOUND_DIRS = this.allowedPackRoots.join(path.delimiter);
      this.vocalCancelDir = env.HME_EXPORT_CANCEL_DIR || tmpdir();
      env.HME_EXPORT_CANCEL_DIR = this.vocalCancelDir;
    }

    this.proc = spawn(binaryPath, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    engineLifecycle('engine-started', { child: this.proc.pid });
    this.processFinished = new Promise<void>((resolve) => this.proc!.once('close', resolve));
    this.proc.on('error', (error) => { this.stderrTail = String(error); });
    this.proc.stdin.on('error', () => {});
    this.proc.stderr.on('data', (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-8192);
      if (/(?:realtime|audio)_backend_unavailable/i.test(this.stderrTail)) {
        this.backendUnavailable = true;
      }
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }

      const respId = typeof parsed?.request_id === 'string' ? parsed.request_id : undefined;
      if (respId && this.inflight.has(respId)) {
        const entry = this.inflight.get(respId)!;
        this.inflight.delete(respId);
        clearTimeout(entry.timer);
        entry.resolve(parsed);
        return;
      }
      if (respId && this.lateSettlements.has(respId)) {
        const settle = this.lateSettlements.get(respId)!;
        this.lateSettlements.delete(respId);
        void settle().catch(() => {});
        return;
      }

      // Compatibility fallback for legacy mocks that omit request_id:
      // After a timeout an untagged reply could belong to an earlier write.
      if (!respId && this.allowUntaggedReplies && this.inflight.size === 1) {
        const [onlyKey, entry] = this.inflight.entries().next().value as [string, InflightEntry];
        this.inflight.delete(onlyKey);
        clearTimeout(entry.timer);
        entry.resolve(parsed);
      }
    });

    const child = this.proc.pid;
    this.proc.on('close', (code, signal) => {
      engineLifecycle('engine-closed', { child, code, signal, inflight: this.inflight.size, revision: this.revision });
      this.restartRequired = true;
      for (const settle of this.lateSettlements.values()) void settle().catch(() => {});
      this.lateSettlements.clear();
      const closeEnvelope = this.backendUnavailable
        ? failed('unknown', 'unknown', {
            error_code: 'realtime_backend_unavailable',
            error_category: 'unavailable',
            retryable: true,
            recovery_hint: 'restart_with_dummy_or_a_working_jack_pipewire_backend',
          })
        : failed('unknown', 'unknown', {
            error_code: 'engine_exit',
            error_category: 'uncertain',
            retryable: true,
            recovery_hint: 'RECOVERY_REQUIRED_reopen_and_inspect_disk_state',
          });

      const entries = [...this.inflight.entries()];
      this.inflight.clear();
      for (const [, entry] of entries) {
        clearTimeout(entry.timer);
        entry.resolve(closeEnvelope);
      }
    });

    try {
      await this.call('ping');
      const discovery = await this.call('discover');
      this.engineVersion = discovery?.engine_version?.replace(/^music-engine-/, '');
      this.desktopEdits = this.engineKind === 'lite' && discovery?.desktop_edit?.version === 1;
      this.transactionGroups = this.desktopEdits && discovery.desktop_edit.undoable_transaction_group === true;
      this.mixBusesV1 = this.desktopEdits && discovery.desktop_edit.mix_buses_v1 === true;
      this.soundCatalogV2 = this.desktopEdits && discovery.desktop_edit.sound_catalog_v2 === true;
      this.velocityPatch = this.desktopEdits && discovery?.desktop_edit?.velocity_patch === true;
      this.rangePreview = this.desktopEdits && discovery?.desktop_edit?.range_preview === true;
      this.scopedInspection = this.desktopEdits && discovery?.desktop_edit?.scoped_inspection === true;
      this.undoableProjectMerge = this.desktopEdits && discovery.desktop_edit.undoable_project_merge === true;
      this.undoableMidiRange = this.desktopEdits && discovery?.desktop_edit?.undoable_midi_range === true;
      const mixCapability = this.engineKind === 'lite' && Array.isArray(discovery?.capabilities)
        ? discovery.capabilities.find((cap: any) => cap?.capability_id === 'engine.mix.control' &&
          cap.availability === 'available' && Array.isArray(cap.effect_ids))
        : undefined;
      this.mixEffectIds = mixCapability?.effect_ids ?? [];
      this.mixV025 = this.engineKind === 'lite' && supportsMixV025(discovery);
      this.vocalFxV1 = this.engineKind === 'lite' && supportsVocalFxV1(discovery);
      this.mixV022Fx = this.mixBusesV1 && discovery.desktop_edit.mix_v022_fx_v1 === true &&
        mixCapability?.mix_v022_fx_v1 === true;
      this.saturationFx = this.mixBusesV1 && discovery.desktop_edit.saturation_fx_v1 === true &&
        this.mixEffectIds.includes('saturation');
      this.pitchBend = discovery?.midi_pitch_bend?.version === 1;
      this.midiRange = discovery?.midi_export?.range === true;
      this.exportTrackSelection = discovery?.artifact_export?.track_ids === true;
      this.exportCancellation = discovery?.artifact_export?.cancel_job === true;
      this.vocalExportV1 = Array.isArray(discovery?.capabilities) && discovery.capabilities.some((cap: any) =>
        cap?.capability_id === 'engine.export.render' && cap.availability !== 'unavailable' && cap.vocal_export_v1 === true);
      this.soundMapping = discovery?.sound_mapping?.version === 1;
      const audioCapabilities = Array.isArray(discovery?.capabilities)
        ? discovery.capabilities.filter((cap: any) => cap?.capability_id === 'engine.audio.import' && cap.availability === 'available')
        : [];
      this.audioStreamV1 = audioCapabilities.some((cap: any) => cap.audio_stream_v1 === true);
      this.audioEnvelopeV1 = audioCapabilities.some((cap: any) => cap.audio_envelope_v1 === true);
      this.vocalEditV1 = this.engineKind === 'lite' && (discovery?.desktop_edit?.vocal_edit_v1 === true ||
        audioCapabilities.some((cap: any) => cap.vocal_edit_v1 === true));
      this.vocalAnalysisV1 = this.engineKind === 'lite' && (discovery?.desktop_edit?.vocal_analysis_v1 === true ||
        audioCapabilities.some((cap: any) => cap.vocal_analysis_v1 === true));
      this.vocalPreviewV1 = this.transactionGroups && audioCapabilities.some((cap: any) => cap.vocal_preview_v1 === true);
      this.worldVocalV1 = this.engineKind === 'lite' && audioCapabilities.some((cap: any) => cap.world_vocal_v1 === true);
      if (this.configuredEngineKind !== 'auto') {
        const version = discovery?.engine_version;
        const prefix = this.engineKind === 'lite' ? 'music-engine-' : 'headless-music-engine-';
        const capabilities = discovery?.capabilities;
        if (typeof version !== 'string' || !version.startsWith(prefix) ||
            discovery.protocol?.name !== 'stdio-jsonl' || !Array.isArray(capabilities) || !capabilities.length) {
          throw new IntegrationError('precondition', 'engine_kind_mismatch', false, 'check_HME_BINARY_and_HME_ENGINE_KIND');
        }
      }
    } catch (e) {
      await this.stopProcess().catch(() => {});
      if (this.backendUnavailable) {
        throw new IntegrationError(
          'unavailable',
          'realtime_backend_unavailable',
          true,
          'restart_with_dummy_or_a_working_jack_pipewire_backend',
        );
      }
      throw e;
    }
  }

  private nextRequestId(): string {
    return `integration-${++this.counter}-${crypto.randomUUID()}`;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async raw(op: string, body: any = {}, { timeoutMs }: { timeoutMs?: number } = {}): Promise<any> {
    return this.enqueue(() => this.request(op, body, timeoutMs));
  }

  private async request(
    op: string, body: any, timeoutMs?: number, onLateSettlement?: LateSettlement,
  ): Promise<any> {
    const vocalPreview = op === 'txn_preview_render' && body.preview_kind === 'vocal';
    const analysis = op === 'vocal_analyze' || op === 'vocal_query';
    const preview = vocalPreview || op === 'vocal_dry_preview';
    const budget = timeoutMs ?? (analysis ? VOCAL_ANALYSIS_TIMEOUT_MS :
      preview ? VOCAL_PREVIEW_TIMEOUT_MS : this.opts.timeoutMs ?? 30_000);
    if (!this.proc || this.closed) {
      throw new IntegrationError('precondition', 'engine_not_running');
    }
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      if (this.backendUnavailable) {
        throw new IntegrationError(
          'unavailable',
          'realtime_backend_unavailable',
          true,
          'restart_with_dummy_or_a_working_jack_pipewire_backend',
        );
      }
      throw new IntegrationError(
        'uncertain',
        'engine_exit',
        true,
        'RECOVERY_REQUIRED_reopen_and_inspect_disk_state',
      );
    }

    if (op === 'desktop_edit' && body.action === 'mix_composite' || op.startsWith('effect_') ||
        ['project_apply', 'render_bundle', 'render_wav', 'export_wav', 'mix_set'].includes(op)) {
      this.requireMixV025(body);
      this.requireVocalFxV1(body);
    }
    if (op === 'audio_learn_noise_profile' || op === 'audio_noise_profile_query') {
      if (!this.supportsVocalFxV1()) throw new IntegrationError('unsupported', 'vocal_fx_v1_required');
      if (op === 'audio_learn_noise_profile' && this.inCandidate())
        throw new IntegrationError('precondition', 'candidate_operation_forbidden');
      if (body.request_id !== undefined && this.restartRequired)
        throw new IntegrationError('uncertain', 'RECOVERY_REQUIRED');
    }
    if (vocalPreview && !this.supportsVocalPreviewV1())
      throw new IntegrationError('unsupported', 'vocal_preview_v1_unavailable');
    if (op === 'txn_preview_render' && !vocalPreview && !this.supportsMixV025())
      throw new IntegrationError('unsupported', 'mix_v025_bus_auto_v1_required');
    const request_id = body.request_id ?? this.nextRequestId();
    const context = this.route.getStore();
    context?.signal?.throwIfAborted();
    if (context?.failed) throw new IntegrationError('precondition', 'candidate_aborted');
    const req = { ...body, request_id, op };
    const locks = this.locks.getStore();
    if (locks?.length && this.engineKind === 'lite' &&
        (MUTATING_ENGINE_OPS.has(op) || ['batch','midi_batch','track_rename','clip_create','clip_place',
          'audio_move','audio_crop','audio_delete','txn_commit'].includes(op))) req.locked_tracks = locks;
    if (context) {
      // txn_begin binds mix_only for the lifetime of the candidate. It is
      // not an argument of staged operations (notably strict effect queries).
      const { tracks, mix_only, ...binding } = context.view;
      // One tool call can issue many reads and writes. Bind every subrequest
      // to the host operation and the staged head observed at dispatch.
      const operation_id = crypto.createHash('sha256').update(JSON.stringify([
        binding.txn_id, context.operationId, context.step++, binding.candidate_revision,
      ])).digest('hex');
      Object.assign(req, binding, { operation_id, expected_revision: binding.engine_revision });
    }

    const response = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.allowUntaggedReplies = false;
        this.inflight.delete(request_id);
        if (onLateSettlement) this.lateSettlements.set(request_id, onLateSettlement);
        if (analysis || preview) {
          reject(new IntegrationError('execution_failed', analysis ? 'vocal_analysis_timeout' : 'vocal_preview_timeout', true));
          return;
        }
        this.restartRequired = true;
        reject(
          new IntegrationError(
            'uncertain',
            'RECOVERY_REQUIRED',
            true,
            'RECOVERY_REQUIRED_reopen_and_inspect_disk_state_before_retrying',
          ),
        );
      }, budget);
      this.inflight.set(request_id, { resolve, reject, timer });
      try {
        this.proc!.stdin.write(JSON.stringify(req) + '\n');
      } catch (err) {
        this.inflight.delete(request_id);
        clearTimeout(timer);
        reject(err);
      }
    });

    // Preserve the WAV bytes through host-path sanitization.
    const wav = op === 'vocal_dry_preview' && response.status === 'succeeded' ? response.result?.wav_base64 : undefined;
    if (typeof wav === 'string') delete response.result.wav_base64;
    const clean = this.vocalFxV1 && (op.startsWith('effect_') ||
        ['session_summary', 'inspect', 'desktop_edit', 'audio_learn_noise_profile', 'audio_noise_profile_query'].includes(op))
      ? this.sanitizeVocalFxResult(response)
      : this.sandbox.sanitize(response);
    if (typeof wav === 'string') clean.result.wav_base64 = wav;
    const groups = clean.history_groups;
    if (!context && clean.status === 'succeeded' && Array.isArray(groups?.undo_group_ids)
        && Array.isArray(groups.redo_group_ids)) {
      this.historyGroups = groups;
    }
    if (context) {
      if (clean.status !== 'succeeded' || !Number.isSafeInteger(clean.candidate_revision)) context.failed = true;
      else context.view.candidate_revision = Math.max(context.view.candidate_revision, clean.candidate_revision);
    }
    if (clean.status === 'succeeded' && ['create', 'open', 'reopen'].includes(op)) {
      this.projectPath = body.path ?? this.projectPath;
      this.sessionId = clean.result?.session_id ?? this.sessionId;
      if (this.sessionId && this.projectPath) {
        this.sandbox.register(this.sessionId, this.projectPath);
      }
    }
    if (clean.status === 'succeeded' && op === 'close') {
      this.sessionId = undefined;
    }
    return clean;
  }

  async call(op: string, body: any = {}, expectedRevision?: number, onLateSettlement?: LateSettlement, timeoutMs?: number,
    signal?: AbortSignal): Promise<any> {
    return this.enqueue(async () => {
      checkVocalCancellation(signal);
      this.checkRevision(expectedRevision);
      const mutates = MUTATING_ENGINE_OPS.has(op);
      try {
        const r = await this.request(op, body, timeoutMs, onLateSettlement);
        if (r.status !== 'succeeded') {
          const e = r.error ?? {
            error_code: r.error_code ?? 'engine_failed',
            error_category: r.error_category ?? 'execution_failed',
            retryable: r.retryable ?? false,
            recovery_hint: r.recovery_hint ?? 'inspect_the_error_and_retry_only_after_the_precondition_is_resolved',
          };
          if (e.error_code === 'locked_scope') {
            const data = e.details ?? r.details;
            let details: LockConflict | undefined;
            if (data && ['global_freeze','global','master','track','sidechain','shared_return','group'].includes(data.conflict_kind)
                && Array.isArray(data.locked_track_ids) && data.locked_track_ids.length <= 8
                && data.locked_track_ids.every((id: unknown) => typeof id === 'string' && id.length <= 1024)) {
              details = { conflict_kind: data.conflict_kind, locked_track_ids: data.locked_track_ids,
                ...(typeof data.bus_id === 'string' && data.bus_id.length <= 128 && { bus_id: data.bus_id }) };
            }
            throw new IntegrationError(e.error_category, e.error_code, e.retryable, e.recovery_hint, details);
          }
          if (e.error_code === 'instrument_missing') {
            const ids = (e.details ?? r.details ?? r).unbound_track_ids;
            if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) {
              throw new IntegrationError(e.error_category, e.error_code, e.retryable, e.recovery_hint,
                { unbound_track_ids: ids });
            }
          }
          if (e.error_code === 'resource_budget_exceeded') {
            // Lite sends budget counters at the top level. Only expose the documented fields.
            const { scope, limit_bytes, requested_bytes } = e.details ?? r.details ?? r;
            const details: Partial<ResourceBudgetDetails> = {};
            if (scope === 'instrument' || scope === 'render' || scope === 'process') details.scope = scope;
            if (Number.isInteger(limit_bytes) && limit_bytes >= 0) details.limit_bytes = limit_bytes;
            if (Number.isInteger(requested_bytes) && requested_bytes >= 0) details.requested_bytes = requested_bytes;
            throw new IntegrationError('invalid_input', e.error_code, details.scope === 'process',
              'reduce_sound_residency_or_release_concurrent_renders', details);
          }
          const vocalPeak = op === 'render_bundle' && body.deliverables !== undefined && e.error_code === 'true_peak_rejected';
          // Lite sends vocal delivery failure details at the top level.
          const details = vocalPeak ? vocalBundlePeakFailure.safeParse(e.details ?? r.details ?? r).data
            : op === 'txn_preview_render' ? e.details ?? r.details ?? e : e;
          throw new IntegrationError(e.error_category, e.error_code, e.retryable, e.recovery_hint, details);
        }
        const view = this.route.getStore()?.view;
        if (view) {
          if (op === 'track_create' && (r.result?.kind ?? body.kind) === 'midi') view.tracks.add(r.result.track_id);
          if (op === 'track_delete') view.tracks.delete(body.track_id);
          return r.result;
        }
        if (op === 'txn_commit' && r.result.revision !== this.engineRevision) {
          this.engineRevision = r.result.revision;
          this.revision++;
        }
        if (['create', 'open', 'reopen', 'close'].includes(op)) this.createdMidiTracks.clear();
        if (op === 'track_create' && (r.result?.kind ?? body.kind) === 'midi' && r.result?.track_id) {
          this.createdMidiTracks.add(r.result.track_id);
        }
        if (op === 'track_delete') this.createdMidiTracks.delete(body.track_id);
        // The engine may replay a successful learn when the caller supplied request_id.
        const replayedLearn = op === 'audio_learn_noise_profile' && this.engineRevision !== undefined &&
          r.result?.revision <= this.engineRevision;
        if (mutates && !replayedLearn) this.revision += 1;
        const refreshesSummaryRevision = op === 'session_summary' &&
          !(body.track_identity_only === true && r.result?.revision === undefined);
        if (mutates && !replayedLearn || refreshesSummaryRevision) {
          this.engineRevision = Number.isSafeInteger(r.result?.revision) ? r.result.revision : undefined;
        }
        if (['audio_import', 'desktop_edit', 'audio_learn_noise_profile'].includes(op) && r.history_groups !== undefined)
          return { ...r.result, history_groups: r.history_groups };
        return r.result;
      } catch (error) {
        if (this.route.getStore()) { this.route.getStore()!.failed = true; throw error; }
        if (mutates && error instanceof IntegrationError && ['uncertain', 'partial_failure'].includes(error.category)) {
          this.revision += 1;
        }
        throw error;
      }
    });
  }

  checkRevision(expectedRevision?: number): void {
    if (expectedRevision !== undefined && expectedRevision !== this.getRevision()) {
      throw new IntegrationError('conflict', 'stale_expected_revision', true, 'refresh_session_summary_and_retry');
    }
  }

  getProjectPath(): string | undefined {
    return this.projectPath;
  }

  getSandbox(): Sandbox {
    return this.sandbox;
  }

  getEngineKind(): 'lite' | 'ardour' {
    return this.engineKind;
  }

  supportsDesktopEdits(): boolean {return this.desktopEdits;}

  supportsVelocityPatch(): boolean { return this.velocityPatch; }

  supportsRangePreview(): boolean { return this.rangePreview; }
  supportsUndoableProjectMerge(): boolean { return this.undoableProjectMerge; }
  supportsUndoableMidiRange(): boolean { return this.undoableMidiRange; }
  supportsMixBusesV1(): boolean { return this.mixBusesV1; }
  supportsSoundCatalogV2(): boolean { return this.soundCatalogV2; }
  supportsSoundMapping(): boolean { return this.soundMapping; }

  supportsScopedInspection(): boolean { return this.scopedInspection; }
  supportsAudioStreamV1(): boolean { return this.audioStreamV1; }
  supportsAudioEnvelopeV1(): boolean { return this.audioEnvelopeV1; }
  supportsVocalEditV1(): boolean { return this.vocalEditV1; }
  supportsVocalAnalysisV1(): boolean { return this.vocalAnalysisV1; }
  supportsVocalPreviewV1(): boolean { return this.vocalPreviewV1; }
  supportsWorldVocalV1(): boolean { return this.worldVocalV1; }
  supportsVocalFxV1(): boolean { return this.vocalFxV1; }

  sanitizeVocalFxResult<T>(value: T): T {
    const clean = this.sandbox.sanitize(value);
    const preserveIds = (source: any, result: any) => {
      if (!source || !result || typeof result !== 'object') return;
      // Profile IDs are opaque ASCII identifiers. These spellings can also
      // occur in fields and strings the host-path sanitizer normally redacts.
      if (typeof source.profile_id === 'string' && noiseProfileIdPattern.test(source.profile_id))
        result.profile_id = source.profile_id;
      if (result.noise_profiles && typeof result.noise_profiles === 'object' &&
          Object.hasOwn(source.noise_profiles ?? {}, 'internal_path'))
        result.noise_profiles.internal_path = this.sandbox.sanitize(source.noise_profiles.internal_path);
      for (const key of Object.keys(result)) preserveIds(source[key], result[key]);
    };
    preserveIds(value, clean);
    return clean;
  }

  requireVocalFxV1(body: unknown, schemaVersion?: string) {
    if (!usesVocalFxV1(body)) return;
    if (!this.supportsVocalFxV1()) throw new IntegrationError('unsupported', 'vocal_fx_v1_required');
    if (schemaVersion === '1.0') throw new IntegrationError('invalid_input', 'effect_requires_schema_2');
  }

  async audioLearnNoiseProfile(input: AudioLearnNoiseProfileRequest, expectedRevision?: number): Promise<AudioLearnNoiseProfileResult> {
    const parsed = audioLearnNoiseProfileRequest.safeParse(input);
    if (!parsed.success) throw new IntegrationError('invalid_input', 'invalid_noise_profile_request');
    return this.call('audio_learn_noise_profile', parsed.data, expectedRevision);
  }

  async audioNoiseProfileQuery(input: AudioNoiseProfileQueryRequest = {}, expectedRevision?: number): Promise<AudioNoiseProfileQueryResult> {
    const parsed = audioNoiseProfileQueryRequest.safeParse(input);
    if (!parsed.success) throw new IntegrationError('invalid_input', 'invalid_noise_profile_query');
    return this.call('audio_noise_profile_query', parsed.data, expectedRevision);
  }

  audioImport(input: AudioImportRequest, expectedRevision?: number): Promise<AudioImportResult> {
    return this.call('audio_import', input, expectedRevision);
  }

  desktopEdit(input: DesktopEditRequest & { action: 'audio_envelope' }, expectedRevision?: number): Promise<AudioEnvelopeResult>;
  desktopEdit(input: DesktopEditRequest & { action: 'vocal_patch' }, expectedRevision?: number): Promise<VocalPatchResult>;
  desktopEdit(input: DesktopEditRequest, expectedRevision?: number): Promise<DesktopEditResult>;
  async desktopEdit(input: DesktopEditRequest, expectedRevision?: number): Promise<DesktopEditResult> {
    if (!this.supportsAudioEnvelopeV1() && (input.action === 'audio_envelope' ||
        input.action === 'apply' && input.steps.some(step => step.op === 'audio_envelope' || step.op === 'audio_crop'))) {
      throw new IntegrationError('unavailable', 'audio_envelope_v1_unavailable');
    }
    if (!this.supportsVocalEditV1() && (input.action === 'vocal_patch' ||
        input.action === 'apply' && input.steps.some(step => step.op === 'vocal_patch'))) {
      throw new IntegrationError('unavailable', 'vocal_edit_v1_unavailable');
    }
    return this.call('desktop_edit', input, expectedRevision);
  }

  async audioWaveformWindow(input: AudioWaveformWindowRequest, expectedRevision?: number): Promise<AudioWaveformWindowResult> {
    const parsed = audioWaveformWindowRequest.safeParse(input);
    if (!parsed.success) throw new IntegrationError('invalid_input', 'invalid_waveform_window');
    if (!this.supportsAudioStreamV1()) throw new IntegrationError('unavailable', 'audio_stream_v1_unavailable');
    // The engine validates end_sample against the addressed source's total_frames.
    return this.call('audio_waveform_window', parsed.data, expectedRevision);
  }

  async vocalAnalyze(input: VocalAnalyzeRequest, expectedRevision?: number, signal?: AbortSignal): Promise<VocalAnalyzeResult> {
    if (!this.supportsVocalAnalysisV1()) throw new IntegrationError('unavailable', 'vocal_analysis_v1_unavailable');
    return this.vocalRead('vocal_analyze', input, expectedRevision, signal);
  }

  async vocalQuery(input: VocalQueryRequest, expectedRevision?: number, signal?: AbortSignal): Promise<VocalQueryResult> {
    if (!this.supportsVocalAnalysisV1()) throw new IntegrationError('unavailable', 'vocal_analysis_v1_unavailable');
    return this.vocalRead('vocal_query', input, expectedRevision, signal);
  }

  async vocalDryPreview(input: VocalDryPreviewRequest, expectedRevision?: number, signal?: AbortSignal): Promise<VocalDryPreviewResult> {
    if (!this.supportsVocalAnalysisV1()) throw new IntegrationError('unavailable', 'vocal_analysis_v1_unavailable');
    return waitForVocalRead(() => this.call('vocal_dry_preview', input, expectedRevision, undefined, undefined, signal), signal);
  }

  txnPreview(input: TxnPreviewRequest & { preview_kind: 'vocal' }, signal?: AbortSignal): Promise<VocalPreviewResult>;
  txnPreview(input: TxnPreviewRequest, signal?: AbortSignal): Promise<TxnPreviewResult>;
  async txnPreview(input: TxnPreviewRequest, signal?: AbortSignal): Promise<TxnPreviewResult> {
    const { preview_kind, start_sample, end_sample, start_samples, end_samples, ...binding } = input;
    if (start_sample !== undefined && start_samples !== undefined || end_sample !== undefined && end_samples !== undefined)
      throw new IntegrationError('invalid_input', 'invalid_range');
    const body = { ...binding, expected_revision: input.engine_revision,
      ...(preview_kind !== undefined && (preview_kind !== 'mix' || this.supportsVocalPreviewV1()) && { preview_kind }),
      start_samples: start_sample === undefined ? start_samples : start_sample,
      end_samples: end_sample === undefined ? end_samples : end_sample };
    checkVocalCancellation(signal);
    if (preview_kind !== 'vocal') return this.call('txn_preview_render', body, undefined, undefined, MIX_PREVIEW_TIMEOUT_MS, signal);
    if (!this.supportsVocalPreviewV1()) throw new IntegrationError('unsupported', 'vocal_preview_v1_unavailable');
    const directory = process.env.HME_EXPORT_CANCEL_DIR;
    if (!directory || !this.supportsExportCancellation())
      throw new IntegrationError('unavailable', 'export_cancellation_unavailable');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return waitForVocalRead(() => this.cancellableVocalCall('txn_preview_render', body, directory, undefined, signal), signal);
  }

  private vocalRead(op: 'vocal_analyze' | 'vocal_query', input: VocalAnalyzeRequest | VocalQueryRequest,
    expectedRevision?: number, signal?: AbortSignal) {
    if (!signal) return this.call(op, input, expectedRevision);
    checkVocalCancellation(signal);
    // Enqueue synchronously so an immediately following ping stays behind this read.
    mkdirSync(this.vocalCancelDir, { recursive: true, mode: 0o700 });
    return this.cancellableVocalCall(op, input, this.vocalCancelDir, expectedRevision, signal);
  }

  private async cancellableVocalCall(op: 'vocal_analyze' | 'vocal_query' | 'txn_preview_render',
    body: object, directory: string, expectedRevision?: number, signal?: AbortSignal) {
    const export_job_id = crypto.randomUUID();
    const marker = path.join(directory, export_job_id);
    const cancel = () => {
      try { writeFileSync(marker, '', { mode: 0o600, flag: 'wx' }); } catch { /* The native reply still owns cleanup. */ }
    };
    const cleanup = () => rm(marker, { force: true, maxRetries: 3 }).catch(() => undefined);
    let timedOut = false;
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const result = await this.call(op, { ...body, export_job_id }, expectedRevision, cleanup, undefined, signal);
      checkVocalCancellation(signal);
      return result;
    } catch (error) {
      if (error instanceof IntegrationError && (error.code === 'vocal_preview_timeout' || error.code === 'vocal_analysis_timeout')) {
        timedOut = true;
        cancel();
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (!timedOut) await cleanup();
    }
  }

  supportsDelay(): boolean { return this.mixEffectIds.includes('delay'); }
  supportsMixV025(): boolean { return this.mixV025; }
  requireMixV025(body: unknown) {
    if (!this.supportsMixV025() && usesMixV025(body))
      throw new IntegrationError('unsupported', 'mix_v025_bus_auto_v1_required');
  }
  supportsMixV022Fx(): boolean { return this.mixV022Fx; }
  supportsSaturation(): boolean { return this.saturationFx; }
  supportsChorus(): boolean { return this.mixEffectIds.includes('chorus'); }

  supportsPitchBend(): boolean { return this.pitchBend; }

  supportsMidiRange(): boolean { return this.midiRange; }
  supportsExportTrackSelection(): boolean { return this.exportTrackSelection; }
  supportsExportCancellation(): boolean { return this.exportCancellation; }
  supportsVocalExportV1(): boolean { return this.vocalExportV1; }

  async renderVocalBundle(input: VocalBundleRequest, expectedRevision?: number): Promise<VocalBundleManifest> {
    if (!this.supportsVocalExportV1()) throw new IntegrationError('unsupported', 'vocal_export_v1_unavailable');
    const parsed = vocalBundleRequestSchema.safeParse(input);
    if (!parsed.success) throw new IntegrationError('invalid_input', 'invalid_vocal_bundle');
    const request = { ...parsed.data, vocal_track_ids: parsed.data.vocal_track_ids ?? [] };
    const existing = await lstat(request.out_dir).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing) throw new IntegrationError('conflict', 'destination_exists');
    const result = await this.call('render_bundle', request, expectedRevision, undefined, 120_000);
    const manifest = vocalBundleManifestSchema.safeParse(result);
    if (!manifest.success) throw new IntegrationError('execution_failed', 'invalid_vocal_bundle_manifest');
    return manifest.data;
  }

  getConfiguredEngineKind(): NonNullable<AdapterOptions['engineKind']> {
    return this.configuredEngineKind;
  }

  getSoundRegistryPath(): string {
    return this.soundRegistryPath ?? path.resolve(
      process.env.HME_SOUND_REGISTRY ?? this.opts.soundRegistryPath ?? path.join(this.sandbox.root, 'sound_registry.json'),
    );
  }

  getAllowedPackRoots(): string[] {
    return [...this.allowedPackRoots];
  }

  async restartForRecovery(): Promise<boolean> {
    if (!this.restartRequired) return false;
    // Do not send a recovery request while an earlier timed-out request could still be running.
    await this.stopProcess();
    this.allowUntaggedReplies = true;
    this.backendUnavailable = false;
    this.stderrTail = '';
    this.restartRequired = false;
    try {
      await this.start();
    } catch (error) {
      this.restartRequired = true;
      throw error;
    }
    return true;
  }

  getRevision(): number {
    return this.revision;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  isMidiTrackCreatedInCurrentOpenSession(trackId: string): boolean {
    return !!this.route.getStore()?.view.tracks.has(trackId) || this.createdMidiTracks.has(trackId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
        const result = await this.raw('shutdown', {}, { timeoutMs: 5000 });
        if (result.status === 'succeeded') {
          let deadline: NodeJS.Timeout | undefined;
          try {
            await Promise.race([this.processFinished, new Promise<void>(resolve => {
              deadline = setTimeout(resolve, 500);
            })]);
          } finally { clearTimeout(deadline); }
        }
      }
    } catch {
      // ignore shutdown error when already exiting
    }
    this.closed = true;
    for (const [, entry] of this.inflight.entries()) {
      clearTimeout(entry.timer);
      entry.resolve(
        failed('unknown', 'unknown', {
          error_code: 'adapter_closed',
          error_category: 'precondition',
          retryable: false,
          recovery_hint: 'restart_engine_adapter',
        }),
      );
    }
    this.inflight.clear();
    await this.stopProcess();
  }

  private async stopProcess(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.rl?.close();
    if (proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null) {
      engineLifecycle('engine-stop', { child: proc.pid, signal: 'SIGKILL' });
      proc.kill('SIGKILL');
    }
    proc.stdin.destroy();
    proc.stdout.destroy();
    proc.stderr.destroy();
    // Recovery must never start a second writer without confirmed shutdown.
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([this.processFinished, new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          engineLifecycle('engine-stop-timeout', { child: proc.pid });
          proc.unref();
          reject(new Error('Engine shutdown timed out'));
        }, 2000).unref();
      })]);
    } finally {
      clearTimeout(deadline);
    }
    this.proc = undefined;
  }
}
