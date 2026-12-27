import type { BackingPreviewOptions, VocalCaptureFinishedTake, VocalTakeCommitRequest, ProjectVersion, VersionPage, VersionRestore } from "./desktop-types.ts";
import type { HostAction, HostActionResult, LiveAssetStatus, StyleGuidance, StyleRequest } from "./desktop-types.ts";
import { commandPhase, plainSkeleton, styleSkeletonDraft, taskGuidance, type StyleBinding } from "./workspace-task.ts";
import { readSongMeta } from "./preferences.ts";
import { checkExportSpace, selectHandoffMidi, songMarkdown, stagePortableProject, type FullMaster } from "./delivery.ts";
import { musicXML, scoreParts } from "./score.ts";
import { scorePages } from "./score-pages.ts";
import { mixerReturns, audioPresets, type AudioPreset, scoreGrids, type ScoreGrid } from "./desktop-types.ts";
import { stageSample } from "./sample-import.ts";
import { audibleTracks, refineBlock, refineBounds, roundLimit, type Diagnosis, type Finding, type Phase, type RefineOptions } from "./listen-contract.ts";
import { barTimes, diagnosticPrompt, peaks, samplePlan, validateDiagnosis } from "./listen-refine.ts";
import type { AudioConnection, NativeAudio } from "./native-audio.ts";
import { mixListening, previewDirectory, type MixPublisher } from "./mix-listening.ts";
import type { MixOptions } from "./desktop-types.ts";
import { mixCategories, mixAlignment, objectiveAudit, mixerSnapshot, mixChanges, mixReason, mixContext } from "./mix-evidence.ts";
import { PEAK_LIMIT_DBTP, projectError, projectTransactions, type PeakGate, type VocalPreviewPublisher } from "./candidate-project.ts";
import { writerLease } from "../../music_agent_core/packages/runtime-core/src/segments.ts";
import { isProjectId, projectFolders } from "./project-folders.ts";
import { createThreadStore, threadPaths } from "./thread-store.ts";
import { continuationJournal, finishContinuation, requireSettledHistory, sameSelection, stageContinuation, verifyDisk } from "./chat-settlement.ts";
import type { ChatToolEvent, ThreadManifest, RecoverySource, RecoveryConfirmation, RecoveryVerification } from "./desktop-types.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { bindOperation, desktopLedger, type AgentCall, type Binding } from "./desktop-ledger.ts";
import { buildDiagnosticBundle } from "./diagnostics.ts";
import { findUnifiedErrorCode } from "./error-codes.ts";
import { normalizeModelFamily, type TelemetryEmitter, type TelemetrySample } from "./telemetry.ts";
export { buildDiagnosticBundle } from "./diagnostics.ts";
export { bindOperation } from "./desktop-ledger.ts";
import { isReferenceMeter, type MixerEdit, type MixResult } from "./desktop-types.js";
import { isLearnNoiseProfileRequest, mixerPatch, vocalFxAvailable } from "./mixer-edit.js";
import { execFile, spawn } from "node:child_process";
import { AudioError, monoWaveHeader, blockRawRecording, checkOutboundAudioFile, vocalFilePrefix, classifyExportError, decodeExportAudio, encodeExportAudio, ExportAudioError, nativeAudioFFmpeg, probeExportEncoder, type AudioClipRange, type ListeningAudioSource, type ListeningSource } from "./native-audio.ts";
export { copyProjectSkills, createSkillStore } from "../../music_agent_core/index.ts";
import { PreviewFile, type PreviewAudio, type ReferenceAudioType } from "./preview-file.ts";
import {
  CheckpointStore, type VersionEntry, type VersionKind,
  amtCacheDirectory, openCachedStem, type AudioReferenceBundle, type ReferenceBundle,
  hasReferenceHarmonyEvidence, recipeSkeletonSchema, MidiStagingStore, type StagedMidi, parseMidiBuffer,
  sendLevelPatch, masterHeadroom, TruePeakMeter, measureWavPeak,
  IntegrationError, desktopVocalPatchAction, desktopVocalPatchStep, requireManualVocalPatch,
  vocalAnalyzeRequest, vocalQueryRequest, vocalDryPreviewRequest, vocalBundleManifestSchema,
} from "../../music_integration/index.ts";
import type { AudioRegion, AudioWaveformWindowRequest, AudioWaveformWindowResult, DesktopEditResult, ImportedSample, MidiImportDraft, MidiImportPreview, MidiImportResult, MidiPreviewOptions, Region, SampleImportOptions } from "./desktop-types.ts";
import type { LearnNoiseProfileRequest, LearnNoiseProfileResult } from "./desktop-types.ts";
import type {
  VocalAnalyzeRequest, VocalAnalyzeResult, VocalQueryRequest, VocalQueryResult,
  VocalDryPreviewRequest, VocalDryPreviewResult,
  VocalCandidatePreviewRequest, VocalCandidatePreviewResult, SyncState, VocalBundleExportRequest, VocalBundleExportResult,
} from "./desktop-types.ts";
import { barAt, barBeat, beatSeconds, projectBars, listenDuration, type ProjectExtent } from "./transport.ts";
import type { AmtStatus, ReferenceAsset, ReferenceBundleEntry, ReferenceImportInput, ReferenceImportReceipt, ReferenceSkillDraft, ReferenceSourceMode, ReferenceStem, BassPreviewReport, ExportFormat, ExportResult, MasterReading, LocalSound, ReferenceCalibrationInput, ReferenceDraft, ReferenceHarmonyChoice, ReferenceHarmonySource, ReferenceRange, ReferenceReading, Summary } from "./desktop-types.ts";
import { catalogSound, downloadCatalogSound } from "./sound-library.ts";
export { soundLibraryCatalog } from "./sound-library.ts";
import {
  createSkillStore, type ReferenceSkillGrant, WorkbenchCommands, WORKBENCH_COMMANDS, AudioReadingStore, type AudioReadingOverrides,
  WorkbenchStateStore, isReadOnlyMusicTool, normalizeBatchSteps, createProjectSession,
  MusicInvariantsMemory, capabilityResultBody, createMusicToolExecutor, groupLocks, restoredMusicMemory, ExecutionBudgetTracker,
  buildFullSongContextGuidance, isWorkspaceRelativePath, type CapabilityRequest,
  McpCapabilityPort, StdioMcpClient, hostArguments,
} from "../../music_agent_core/index.ts";
import { checkedVocalBundleRequest, checkSlash, type HostActionBinding, type HostActionExecutor } from "./host-action-bridge.ts";
import { redactSecretsAndHostPaths } from "../../music_agent_core/packages/runtime-core/src/security.ts";
import { createDesktopChat, refineWithAgent, type ManualEditCursor, type ManualEditSync } from "./chat-service.ts";
import { emptyHistory, freezeAssetSummary, readJson, reconcileTurnSnapshots, repairHistory, writeJsonAtomic, type ChatConfig, type ChatHistory, type PendingEdits } from "./context-manager.ts";
import type { EditorSelection, LockScopeInput, ManualEdit, ProjectResultSnapshot, TurnOutcome, VelocityEditResult } from "./sync-types.ts";
import { constants, writeFileSync, rmSync, existsSync } from "node:fs";
import {
  copyFile,
  open,
  opendir,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  writeFile,
  rename,
  rm,
  realpath,
  lstat,
  stat,
} from "node:fs/promises";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";

// The Main IPC handler loads these from the same bundled session as openTask.
export const vocalRequestSchemas = {
  vocalAnalyze: vocalAnalyzeRequest,
  vocalQuery: vocalQueryRequest,
  vocalDryPreview: vocalDryPreviewRequest,
  vocalPatch: desktopVocalPatchAction.pick({ region_id: true, patch: true }),
  vocalPatchStep: desktopVocalPatchStep,
};

type VocalReads = {
  vocal_analyze: [VocalAnalyzeRequest, VocalAnalyzeResult];
  vocal_query: [VocalQueryRequest, VocalQueryResult];
  vocal_dry_preview: [VocalDryPreviewRequest, VocalDryPreviewResult];
};

const referenceSelector = (asset: ReferenceAsset) => asset.previewId ? { preview_id: asset.previewId } : { bundle_id: asset.bundleId };

type PublishedExport = ExportResult & { peak_gate?: PeakGate; manifest?: string };

function rejectPeak(reason: string, peak?: number): never {
  throw projectError("true_peak_rejected", {
    reason, true_peak_dbtp: peak, tail_truncated: reason === "tail_truncated",
    non_finite: reason === "non_finite_audio",
  });
}

function renderPeak(render: Record<string, any>, content: number, padding = 0, legacyStem = false) {
  const meter = render.engine ?? render;
  const peak = meter.ebu_r128?.true_peak_dbtp;
  if (meter.non_finite || render.non_finite) rejectPeak("non_finite_audio");
  if (meter.tail_truncated || render.render_tail_mode === "truncated_tail")
    rejectPeak("tail_truncated", peak);
  if (render.render_tail_mode !== "natural_tail" || !Number.isSafeInteger(content) || content <= 0 ||
      !Number.isSafeInteger(meter.tail_samples) || meter.tail_samples < 0 ||
      !Number.isSafeInteger(padding) || padding < 0) rejectPeak("unverified_tail", peak);
  if (render.frames !== content + meter.tail_samples + padding) rejectPeak("tail_truncated", peak);
  // Schema 1.0 only meters the master. Its stems are copied float-for-float
  // and measured below with the same four-phase detector.
  if (legacyStem && peak === undefined) return undefined;
  if (!Number.isFinite(peak)) rejectPeak(typeof peak === "number" ? "non_finite_audio" : "missing_true_peak");
  return peak as number;
}

// The decoded file can overshoot even when the float source is safe. Count
// decoded frames too, allowing encoder padding and MP3 sample-rate conversion.
async function stagedPeak(file: string, frames: number, rate: number, ffmpeg: string,
  encoded: Exclude<AudioPreset, "wav"> | undefined, signal: AbortSignal) {
  let nonFinite = false;
  try {
    if (!encoded) {
      if ((await stat(file)).size !== 44 + frames * 8) rejectPeak("tail_truncated");
      return (await measureWavPeak(file, signal)).true_peak_dbtp;
    }
    const outputRate = encoded === "mp3" ? Math.min(rate, 48000) : rate;
    const meter = new TruePeakMeter(outputRate);
    let count = 0;
    await decodeExportAudio(ffmpeg, file, signal, (left, right) => {
      if (!Number.isFinite(left) || !Number.isFinite(right)) nonFinite = true;
      meter.add(left, right);
      count++;
    });
    if (!count) rejectPeak("tail_truncated");
    const peak = meter.finish().true_peak_dbtp;
    if (count < Math.floor(frames * outputRate / rate)) rejectPeak("tail_truncated", peak);
    return peak;
  } catch (error) {
    if (signal.aborted) throw classifyExportError(error, signal);
    if (nonFinite || error instanceof Error && error.message === "invalid_peak_sample") rejectPeak("non_finite_audio");
    if (error instanceof ExportAudioError || error instanceof Error && error.message === "true_peak_rejected") throw error;
    throw new ExportAudioError("export_meter_failed");
  }
}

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
const workspaceReferenceFile = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:wav|flac|mp3|ogg|m4a)$/u;
const referencePrefix = "ref://workspace_refs/";

type ReferenceSource = {
  summary: ReferenceReading;
  facts?: Record<string, unknown>;
  fileName?: string;
  sha256: string;
  requestedRange?: ReferenceRange;
  preview?: { id: string; bundleId: string; savable: boolean; draft: ReferenceDraft };
};

type ReferenceSourceAssociation = {
  schema_version: 1;
  file_name: string;
  sha256: string;
  reading_key?: string;
  range: ReferenceRange;
  requested_range?: ReferenceRange;
  duration_seconds?: number;
  truncated: boolean;
};

function sameReferenceRange(a: ReferenceRange | undefined, b: ReferenceRange) {
  return a?.start === b.start && a.end === b.end;
}

function stemFileName(index: number, trackName: string) {
  const cleaned = trackName.replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, "-").trim();
  const short = Array.from(cleaned).slice(0, 48).join("").replace(/[. ]+$/u, "");
  return `${String(index + 1).padStart(2, "0")} ${short || "未命名音轨"}.wav`;
}

function referenceCalibration(overrides?: AudioReadingOverrides): ReferenceCalibrationInput {
  const meter = overrides?.meter && `${overrides.meter.numerator}/${overrides.meter.denominator}`;
  return {
    bpm: overrides?.bpm,
    meter: isReferenceMeter(meter) ? meter : undefined,
    downbeat_seconds: overrides?.downbeat_seconds ?? undefined,
  };
}

function midiReferenceSource(bundle: Exclude<ReferenceBundle, AudioReferenceBundle>, previewId?: string): ReferenceSource {
  const { manifest, skeleton, fact_profile: facts } = bundle;
  const { bundle_id: bundleId, source_sha256: sha256, calibration, validity } = manifest;
  const analysis: Omit<ReferenceDraft, "preview_id"> = {
    calibration_revision: calibration.revision, calibration: calibration.overrides, fact_profile: facts,
    bpm: facts.bpm, meter: facts.meter, fixed_grid: false, confidence: 1,
    bars: facts.harmony.length, usable_bars: facts.harmony.filter(b => (b.override ?? b.candidate) !== "N").length,
    has_transcribed_notes: true, first_bars: [],
    tracks: skeleton.tracks.map(t => ({ index: t.index, name: t.name, note_count: t.note_count,
      role: `逻辑轨 ${t.logical_track + 1} · 通道 ${t.channel + 1} · Program ${t.program ?? 0} · ${t.cc_count} CC` })),
    midi: {
      ppq: skeleton.ticks_per_quarter, source_bpm: skeleton.bpm,
      alignment: skeleton.grid_alignment.within_tolerance_ratio, leading_beats: skeleton.first_note!.beat,
      trim_beats: facts.trim_beats, tempo_points: skeleton.tempo_map.length, meter_points: skeleton.meter_map.length,
    },
  };
  const summary: ReferenceReading = {
    source_type: "midi", reference_id: "", reading_key: sha256 + ":" + bundleId, name: manifest.name,
    range: { start: 0, end: facts.duration_seconds }, segment: false, truncated: false, calibration: calibration.overrides,
    ...(!previewId && { saved: true, bundle: { ...analysis, bundle_id: bundleId, validity, can_generate_skill: validity === "valid" } }),
  };
  if (!previewId) return { summary, sha256 };
  const draft = { ...analysis, preview_id: previewId };
  return { summary: { ...summary, preview: draft }, sha256, preview: { id: previewId, bundleId, savable: true, draft } };
}

function summarizeReferenceBundle(bundle: AudioReferenceBundle): Omit<ReferenceDraft, "preview_id"> {
  const { manifest, skeleton: { time_mapping, bars, raw_seconds, tracks } } = bundle;
  const { beat_grid: grid } = time_mapping;
  const { source_mode, provider } = manifest.amt;
  return {
    fact_profile: bundle.fact_profile, source_mode, provider,
    tracks: raw_seconds?.tracks.map(({ name, role, stem_name, notes }, index) =>
      ({ index, name, role, stem_name, note_count: notes.length })),
    calibration_revision: manifest.calibration.revision,
    calibration_bpm: manifest.calibration.overrides.bpm,
    calibration: referenceCalibration(manifest.calibration.overrides),
    bpm: time_mapping.bpm,
    meter: time_mapping.meter,
    grid: grid && grid.source !== "manual" ? { confidence: grid.confidence, pickup: grid.anacrusisBeats } : undefined,
    fixed_grid: bundle.warnings.includes("fixed_bar_grid_from_calibration"),
    confidence: bundle.confidence,
    bars: bars.length,
    usable_bars: bars.filter(({ chord }) => chord.trim() && chord !== "N").length,
    has_transcribed_notes: (source_mode !== "full_mix" || provider !== "deterministic_draft") &&
      tracks.some(track => track.notes.length > 0),
    first_bars: bars.slice(0, 16).map(({ index, start_seconds, end_seconds, chord, confidence }) =>
      ({ index, start_seconds, end_seconds, chord, confidence })),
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
  display_name?: string;
  aliases?: string[];
  content_sha256?: string;
  resource_digest?: string;
  managed?: boolean;
  fork_copy?: boolean;
  opcode_report?: { ignored: Record<string, number>; partial: boolean };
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

const activeClients = new Map<StdioMcpClient, () => Promise<void>>();
export async function shutdownClients() {
  await Promise.allSettled([...activeClients.values()].map(close => close()));
}

type SessionOptions = [
  onAudio?: (bytes: PreviewAudio | null) => void,
  onModelEdit?: (threadId?: string) => void,
  onToolEvent?: (event: ChatToolEvent) => void,
  onSyncChange?: (state: SyncState) => void,
  ledgerDirectory?: string,
  onCatalogChange?: () => void,
  captureTelemetry?: () => TelemetryEmitter | undefined,
  requireSettled?: boolean,
];
type ProjectSession = Awaited<ReturnType<typeof openProject>>;
type ProjectSlot = { root: string; opening: Promise<ProjectSession>; closing?: Promise<void> };
const projects = new Map<string, ProjectSlot>();

function projectStorageLease(root: string, resources: string) {
  const binary = process.platform === "linux" ? undefined
    : join(resources, process.platform === "win32" ? "music-engine.exe" : "music-engine");
  return writerLease(join(root, "desktop.events.json.lock"), binary);
}

export async function withProjectStorage<T>(root: string, resources: string, work: (ownsProject: () => boolean) => Promise<T>) {
  if (!(await lstat(root)).isDirectory()) throw Error("invalid_project_directory");
  const lease = await projectStorageLease(await realpath(root), resources);
  try { return await work(lease.active); }
  finally { await lease.close(); }
}

async function diskFile(file: string) {
  return lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

function storedChatPaths(root: string, manifest?: ThreadManifest) {
  return manifest ? manifest.threads.map(t => threadPaths(root, t.threadId))
    : [{ historyFile: join(root, "desktop-chat.json"), receiptFile: join(root, "desktop-chat-pending.json") }];
}

export async function assertThreadReceiptsSettled(root: string, manifest?: ThreadManifest) {
  if (await diskFile(join(root, ".pending-project-group.json"))) throw Error("pending_project_work");
  for (const { receiptFile } of storedChatPaths(root, manifest))
    if (await diskFile(receiptFile)) throw Error("pending_project_work");
}

async function assertDiskSettled(root: string, manifest?: ThreadManifest) {
  await assertThreadReceiptsSettled(root, manifest);
  const snapshot = await readJson(join(root, "music_invariants.json")) as { recovery_required?: boolean; disk_reopen_required?: boolean } | undefined;
  if (snapshot?.recovery_required || snapshot?.disk_reopen_required) throw Error("pending_project_work");
  for (const { historyFile } of storedChatPaths(root, manifest)) {
    const info = await diskFile(historyFile);
    if (!info) continue;
    if (!info.isFile()) throw Error("invalid_desktop_chat_history");
    const history = await readJson(historyFile) as ChatHistory | unknown[];
    if (Array.isArray(history)) continue;
    if (history?.schemaVersion !== 2 || !Array.isArray(history.messages)) throw Error("invalid_desktop_chat_history");
    const interrupted = history.interruptedWrite?.turnId ?? history.lastCommittedTurnId;
    if (history.ptcRecovery?.pendingExports?.length ||
        ((history.interruptedWrite || history.lastTurnOutcome?.writeState === "uncertain" ||
          history.lastTurnOutcome?.failure?.code === "write_interrupted") &&
          (!interrupted || history.reconciledTurnId !== interrupted)))
      throw Error("pending_project_work");
  }
}

// Reserve a slot before starting MCP, including concurrent opens. Main still
// chooses the idle project to evict. A thread never consumes a second slot.
export async function openTask(root: string, resources: string, runtime: string, ...options: SessionOptions): Promise<ProjectSession> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  root = await realpath(root);
  const id = basename(root);
  if (/^thread-[a-f0-9]{32}$/.test(id)) throw Error("project_id_required");
  const key = isProjectId(id) ? id : root;
  const existing = projects.get(key);
  if (existing) {
    if (existing.root !== root) throw Error("project_directory_mismatch");
    if (!existing.closing) return existing.opening;
    await existing.closing;
    return openTask(root, resources, runtime, ...options);
  }
  if (projects.size >= 4) throw Error("四个创作会话均在使用中，请等待其中一个完成");
  async function start() {
    const lease = await projectStorageLease(root, resources);
    try {
      const task = await openProject(root, resources, runtime, lease.active, options);
      const close = task.close;
      task.close = () => slot.closing ??= close().finally(async () => {
        try { await lease.close(); } finally { projects.delete(key); }
      });
      return task;
    } catch (error) {
      await lease.close();
      throw error;
    }
  }
  const opening = start().catch(error => { projects.delete(key); throw error; });
  const slot: ProjectSlot = { root, opening };
  projects.set(key, slot);
  return opening;
}

async function openProject(root: string, resources: string, runtime: string, ownsProject: () => boolean,
  [onAudio, onModelEdit, onToolEvent, onSyncChange, ledgerDirectory, onCatalogChange, captureTelemetry, requireSettled]: SessionOptions) {
  const taskId = basename(root);
  // Native picker resolution already happened in Main, including external
  // projects. Bind store calls to that exact leased directory.
  const folders = projectFolders(dirname(ledgerDirectory ?? dirname(root)));
  const threads = isProjectId(taskId) ? createThreadStore({
    ...folders,
    async directory(id) {
      if (id !== taskId) throw Error("project_id_mismatch");
      return root;
    },
  }, id => id === taskId && ownsProject()) : undefined;
  if (requireSettled) {
    const stored = threads && await threads.readManifest(taskId).catch(error => {
      if (error.message !== "thread_manifest_missing") throw error;
      return undefined;
    });
    await assertDiskSettled(root, stored);
  }
  // Standalone, non-workspace callers have no UUID or thread manifest.
  const manifest = threads && await finishContinuation(root,
    await threads.migrateProject(taskId, undefined, await folders.folderOf(taskId)));
  let activeThreadId = manifest?.activeThreadId ?? "";
  let closing = false;
  const threadContext = new AsyncLocalStorage<string>();
  const threadId = () => threadContext.getStore() ?? activeThreadId;
  type Chat = Awaited<ReturnType<typeof createDesktopChat>>;
  const chats = new Map<string, Chat>();
  function currentChat() {
    const chat = chats.get(threadId());
    if (!chat) throw Error("thread_not_open");
    return chat;
  }
  const cancelFile = join(root, ".desktop-preview.cancel");
  const exportCancelDir = join(root, ".tmp", "export-cancel");
  const refFile = join(root, "desktop-project-ref");
  const pendingFile = join(root, "pending-manual-edits.json");
  const engineBinary = join(resources, process.platform === "win32" ? "music-engine.exe" : "music-engine");
  const library = join(dirname(ledgerDirectory ?? root), ".sound-library");
  await mkdir(library, { recursive: true, mode: 0o700 });
  const userRegistry = join(library, "sound_registry.json");
  function importManaged(id: string, file: string, meta: Record<string, unknown> = {}) {
    transactions.cancelVocalPreview();
    return runProject(async () => {
      await transactions.beforeManualWrite();
      return importManagedFile(id, file, meta);
    });
  }
  async function importManagedFile(id: string, file: string, meta: Record<string, unknown>) {
    if ((await stat(file)).isFile()) await checkOutboundAudioFile(file);
    try {
      await promisify(execFile)(engineBinary, ["library-import", id, file, JSON.stringify(meta)], {
        env: { ...windowsEnv, HME_SOUND_REGISTRY: userRegistry, HME_FLUIDR3_GM_SF2: join(resources, "FluidR3_GM.sf2") },
        timeout: 120_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      });
    } catch (error) {
      let code = "sound_import_failed";
      try { code = JSON.parse(String((error as { stdout?: string }).stdout)).error_code ?? code; } catch {}
      throw Error(code);
    }
    invalidateSounds();
    onCatalogChange?.();
    return id;
  }
  const midiStaging = new MidiStagingStore(root, engineBinary);
  let midiDraft: { source: StagedMidi; preview?: MidiImportPreview; unresolved?: true } | undefined;
  const store = new WorkbenchStateStore(root, taskId, "lite");
  const audioReadings = new AudioReadingStore(root, taskId);
  const storedEdits = await loadPendingEdits(pendingFile);
  let pending = boundedManualEdits("version" in storedEdits ? storedEdits : {
    version: 1, headSeq: storedEdits.lastIssuedSeq, floorSeq: storedEdits.lastAckedSeq,
    baselineGeneration: 0, edits: storedEdits.edits, watermarks: {},
  });
  if (existsSync(pendingFile) && JSON.stringify(storedEdits) !== JSON.stringify(pending))
    await writeJsonAtomic(pendingFile, pending);
  let previousSessionEditSeq = pending.headSeq;
  let editWrites = Promise.resolve();
  let unsavedEdits = false;

  type TurnTelemetry = {
    report: TelemetryEmitter;
    modelFamily: NonNullable<TelemetrySample["modelFamily"]>;
    started?: boolean;
    totals: Pick<TelemetrySample, "outputBytes" | "toolArgBytes" | "ptcSourceBytes" | "outputTokens" | "reasoningTokens">;
    effectiveMaxTokens?: number;
  };
  const turnTelemetry = new AsyncLocalStorage<TurnTelemetry>();
  let bassPreview: BassPreviewReport | undefined;
  let referenceReading: ReferenceSource | undefined;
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

  const memoryFile = join(root, "music_invariants.json"),
    memory = await MusicInvariantsMemory.loadFromFile(memoryFile);
  const ledger = desktopLedger(ledgerDirectory ?? join(root, "..", ".run-ledger"), taskId, engineBinary, () => { if (chats.size) syncChanged(); }, threadId);
  const checkpoints = new CheckpointStore(root);
  const historyAudio = new Map<string, { file: string; size: number }>();
  let nativeSession = "";
  let initialEmptyRevision: number | undefined;
  let pendingTurn: { threadId: string; turnId: string; revision: number } | undefined;
  const agentCall = new AsyncLocalStorage<AgentCall>();
  let generation = randomUUID();
  type RestylePlan = { styleId: string; options: Record<string, unknown>; skeleton?: ReturnType<typeof recipeSkeletonSchema.parse> };
  const guidance = taskGuidance<{ plan: RestylePlan } | { grant: ReferenceSkillGrant }>();
  const rearrangement = new AsyncLocalStorage<{ binding: StyleBinding; signal: AbortSignal; protectionId?: string }>();
  const confirmedAction = new AsyncLocalStorage<{ check: () => void; signal: AbortSignal }>();
  function styleBinding(): StyleBinding {
    return { taskId, root, generation, revision: head.project_revision };
  }
  // Only acknowledged saves and clean Engine business snapshots qualify.
  // Never infer a resume point from a progress event or a candidate revision.
  let resumePoint: SyncState["resumePoint"];
  function verifiedDisk(state: Record<string, any>) {
    if (state.dirty === false && state.project_revision === state.revision &&
        Number.isSafeInteger(state.revision) && Number.isSafeInteger(state.engine_revision))
      resumePoint = { revision: state.revision, engine: state.engine_revision, source: "disk" };
  }
  let head = { project_revision: 0, engine_revision: 0 };
  let engineVersion: string | undefined;
  let manualSequence = 0;
  let audioStreamV1 = false;
  const waveformBinding = new AsyncLocalStorage<AudioWaveformWindowRequest>();
  const vocalReadBinding = new AsyncLocalStorage<{ [K in keyof VocalReads]?: VocalReads[K][0] }>();
  const recordingImport = new AsyncLocalStorage<{ ref: string; sourceOffsetSamples: number }>();
  const longMediaImport = new AsyncLocalStorage<boolean>();
  const mediaReadShutdown = new AbortController();
  const bindings = new Map<string, Binding>();
  function bindCall(turn: string, call: string, revision: number) {
    const key = JSON.stringify([threadId(), turn, call]);
    const binding = bindings.get(key) ?? bindOperation(taskId, generation, revision, head.engine_revision, key, threadId());
    bindings.set(key, binding);
    return binding;
  }
  let previewDir = await previewDirectory(root);
  const makeClient = () => new StdioMcpClient({
    desktop: {
      bind(name, args, midiReceiptOnly) {
        if (name === "music_arrange" && args.action === "rearrange_with_style") {
          const confirmed = rearrangement.getStore();
          confirmed?.signal.throwIfAborted();
          if (confirmed && (!confirmed.protectionId || confirmed.binding.generation !== generation ||
              confirmed.binding.revision !== head.project_revision)) throw Error("stale_expected_revision");
        }
        const recording = recordingImport.getStore();
        if (usesRecordingMedia(name, args) &&
            (name !== "music_arrange" || recording?.ref !== args.media_ref || agentCall.getStore()))
          throw Error("recording_forbidden");
        const context = agentCall.getStore();
        if (context && context.binding.session_generation !== generation) throw Error("session_generation_mismatch");
        if (!ownsProject()) throw Error("project_exclusive_required");
        const operation_id = String(args.operation_id ?? (args.reference_import as any)?.import_id ??
          bindOperation(taskId, generation, head.project_revision, head.engine_revision, JSON.stringify([name, args]), threadId()).operation_id);
        args.operation_id = operation_id;
        const binding = context?.binding.operation_id === operation_id ? context.binding :
          { task_id: taskId, session_generation: generation, ...head, operation_id };
        const scope = transactions.binding();
        const receiptLookup = midiReceiptOnly && name === "music_arrange" && args.action === "import_midi" &&
          args.import_id === operation_id;
        if ((transactions.mixFrozen() || memory.snapshot().disk_reopen_required) && !receiptLookup && !isReadOnlyMusicTool(name, args) &&
            !(name === "music_project" && ["reopen", "close"].includes(String(args.action))))
          throw Error("recovery_required");
        if (!scope.txn_id && !scope.transaction && !isReadOnlyMusicTool(name, args)) {
          transactions.assertProjectWrite();
          transactions.drop();
        }
        const audioRegions = name === "music_inspect" && args.view === "audio_regions";
        const waveform = audioRegions ? waveformBinding.getStore() : undefined;
        const vocal = audioRegions ? vocalReadBinding.getStore() : undefined;
        const longMedia = name === "music_arrange" && args.action === "import_audio" && longMediaImport.getStore();
        return { ...binding, ...(threadId() && { threadId: threadId() }), ...scope, ...(waveform && { audio_waveform_window: waveform }), ...vocal,
          ...(longMedia && { long_media: true }),
          ...(longMedia && recording && recording.ref === args.media_ref &&
            { source_offset_samples: recording.sourceOffsetSamples }),
          call_id: context?.call ?? operation_id, turn_id: context?.turn ?? "manual",
          step_id: context?.step ?? operation_id };
      },
      observe(binding, event) {
        if (binding.session_generation !== generation) return;
        transactions.observe(event);
        if (typeof event.engine_version === "string") engineVersion = event.engine_version;
        const project = event.project_revision_after, engine = event.engine_revision_after;
        if (typeof project === "number" && Number.isSafeInteger(project) && project >= head.project_revision) {
          if (project !== head.project_revision) guidance.clear();
          head.project_revision = project;
          if (typeof engine === "number" && Number.isSafeInteger(engine)) head.engine_revision = engine;
        }
        ledger.record(String(binding.turn_id), String(binding.call_id), String(binding.step_id), String(binding.operation_id),
          { ...event, stage: "integration", status: String(event.status) });
      },
    },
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
      TMPDIR: process.env.TMPDIR, CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS,
      RUST_TEST_THREADS: process.env.RUST_TEST_THREADS, RAYON_NUM_THREADS: process.env.RAYON_NUM_THREADS,
      OMP_THREAD_LIMIT: process.env.OMP_THREAD_LIMIT,
      OMP_NUM_THREADS: process.env.OMP_NUM_THREADS, OPENBLAS_NUM_THREADS: process.env.OPENBLAS_NUM_THREADS,
      MUSIC_TASK_ID: taskId, MUSIC_SESSION_GENERATION: generation,
      HME_DESKTOP_PREVIEW_CANCEL: cancelFile,
      HME_TXN_PREVIEW_DIR: previewDir,
      HME_EXPORT_CANCEL_DIR: exportCancelDir,
      ELECTRON_RUN_AS_NODE: "1",
      WORKSPACE: root,
      HME_AUDIO_BACKEND: "dummy",
      HME_ENGINE_KIND: "lite",
      ...(process.env.MUSIC_LIFECYCLE_LOG ? { MUSIC_LIFECYCLE_LOG: process.env.MUSIC_LIFECYCLE_LOG } : {}),
      HME_BINARY: engineBinary,
      HME_FLUIDR3_GM_SF2: join(resources, "FluidR3_GM.sf2"),
      HME_ALLOWED_SOUND_DIRS: [resources, library].join(delimiter),
      HME_USER_SOUND_REGISTRY: userRegistry,
    },
  });
  const transactions = projectTransactions({taskId, threadId, resources, memoryFile, memory,
    generation: () => generation, client: () => client, enqueue:runProject, freeze:freezeWrites,
    preserveVersion, archiveVersion,
    dropped: id => {
      listening.dropped(id);
      for (const [key, chat] of chats) threadContext.run(key, () => chat.vocalCandidateDropped(id));
    },
    changed(mixRevision) {
      if (mixRevision !== undefined) resumePoint = { revision: mixRevision, source: "save" };
      // Candidate commits bypass the live tool executor. Drop pre-adoption
      // bindings and measurements before the next turn takes its snapshot.
      bindings.clear();
      fullMaster = undefined;
      clearCatalogReads();
      syncChanged();
    } });
  const listening = mixListening(transactions, () => previewDir, syncChanged);
  let client: StdioMcpClient = makeClient();
  activeClients.set(client, closeClient);
  async function closeClient() {
    const closing = client;
    const directory = previewDir;
    try { await closing.close(); } finally {
      activeClients.delete(closing);
      listening.clear();
      historyAudio.clear();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  // DAW locks share the queue with tool preflight and execution so a lock
  // cannot take effect in the middle of an already dispatched write.
  let projectQueue = Promise.resolve();
  function runProject<T>(operation: () => Promise<T>): Promise<T> {
    const result = projectQueue.then(operation);
    projectQueue = result.then(() => {}, () => {});
    return result;
  }
  let port = new McpCapabilityPort(client);
  async function freezeWrites() {
    if (memory.snapshot().disk_reopen_required) return;
    memory.setRecoveryRequired(true, true);
    syncChanged();
    await memory.saveToFile(memoryFile);
  }
  let clearCatalogReads: () => void;
  const makeSession = () => {
    const execute = createMusicToolExecutor(memory, async () => {
      await memory.saveToFile(memoryFile);
      syncChanged();
    }, undefined, { authoritativeIds: true, onCacheHit() {
      const context = agentCall.getStore();
      context?.cacheHit();
      if (context) ledger.record(context.turn, context.call, context.step, context.binding.operation_id,
        { stage: "tool", status: "cached" });
    } });
    clearCatalogReads = execute.clearReadCache;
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
  let fullMaster: FullMaster | undefined;
  let session = makeSession();
  let workbench: WorkbenchCommands | undefined;
  let openChat: (id: string) => Promise<Chat>;
  const invoke = async (
    name: string,
    params: Record<string, unknown>,
    revision?: number,
  ) => {
    const host = confirmedAction.getStore();
    host?.check();
    if (!isReadOnlyMusicTool(name, params)) {
      transactions.assertProjectWrite();
      transactions.cancelVocalPreview();
    }
    const result = await runProject(async () => {
      const context = agentCall.getStore();
      if (name === "music_batch" && containsRestore(name, params))
        throw Error("请单独恢复版本，以便先备份当前工程。");
      if (name === "music_project" && params.action === "checkpoint_restore") {
        transactions.assertRestorable();
        const id = String(params.checkpoint_id ?? "");
        const record = await checkpoints.get(nativeSession, id);
        if (record.native_snapshot) {
          if (params.rearrangement_only) throw Error("此版本是完整工程，不能仅恢复编曲。");
          const restored = await restoreVersion(id, revision ?? head.project_revision, context);
          return restored.receipt;
        }
        // Older partial arrangement commands retain their scoped engine semantics.
        await protectCurrent(revision ?? head.project_revision);
      }
      const mutation = !isReadOnlyMusicTool(name, params, "dedup") && name !== "music_audition_render" &&
        !(name === "music_project" && ["checkpoint_save", "save"].includes(String(params.action)));
      if (!isReadOnlyMusicTool(name, params)) {
        if (pendingTurn && (pendingTurn.threadId !== threadId() || pendingTurn.turnId !== context?.turn)) await flushTurn();
        if (context && mutation && !pendingTurn && revision === head.project_revision) await preserveVersion();
        await transactions.beforeManualWrite();
        if (name === "music_arrange" && params.action === "desktop_edit" &&
            (params.edit_action === "undo" || params.edit_action === "redo")) {
          const group = await transactions.history(params.edit_action, revision,
            typeof params.track_id === "string" ? params.track_id : undefined,
            typeof params.group_id === "string" ? params.group_id : undefined);
          if (group && context) pendingTurn = { threadId: threadId(), turnId: context.turn, revision: group.revision };
          if (group) return { status:"succeeded" as const, result:group, revision:group.revision, operation_id:group.commit_identity.operation_id,
            operationId:group.commit_identity.operation_id, summary:"group restored", error_code:undefined, revision_confirmed:true };
        }
      }
      if (name === "music_sound" && params.action === "remove") {
        const current = await recoverRead(() => unwrap(session.tracks()));
        if ((current.tracks as Summary["tracks"]).some(track => track.sound_binding?.sound_id === params.sound_id))
          throw Error("音轨正在使用这个音源，请先更换音色");
      }
      if (name === "music_mix" || name === "music_batch") params = hostArguments(params, memory.snapshot().session_id);
      const logicalId = typeof params.operation_id === "string" ? params.operation_id :
        revision !== undefined ? JSON.stringify([name, params, revision]) : "manual-" + ++manualSequence;
      const binding = context?.binding ?? bindOperation(taskId, generation, revision ?? head.project_revision, head.engine_revision, logicalId, threadId());
      const operation = async () => {
        host?.check();
        if (context && generation !== binding.session_generation) throw Error("session_generation_mismatch");
        const before = head.engine_revision;
        const response = await session.invoke(name, binding.operation_id, params, revision, context?.signal ?? host?.signal);
        if (name === "music_project" && params.action === "checkpoint_restore")
          await recordRestoredBaseline(response, params.checkpoint_id);
        const returnsEditHistory = name === "music_arrange" && (params.action === "import_audio" || params.action === "desktop_edit") ||
          name === "music_mix" && params.action === "audio_learn_noise_profile";
        if (returnsEditHistory &&
            response.status === "succeeded" && !response.error_code && response.revision_confirmed !== false) {
          const receipt = capabilityResultBody(response);
          // A replay can return an old receipt. Only the live head may prune desktop history groups.
          if (receipt.revision === head.project_revision && receipt.engine_revision === head.engine_revision &&
              receipt.history_groups) transactions.observe(receipt);
        }
        if (context && (mutation || pendingTurn) && head.engine_revision > before &&
            (response.status === "succeeded" && !response.error_code || name === "music_batch") &&
            response.revision_confirmed !== false)
          pendingTurn = { threadId: threadId(), turnId: context.turn, revision: head.project_revision };
        if (lostSession(response.error_code)) throw Error(response.error_code);
        if (name === "music_project" && params.action === "save" && response.status === "succeeded" &&
            !response.error_code && response.revision_confirmed !== false && Number.isSafeInteger(response.revision))
          resumePoint = { revision: response.revision!, source: "save" };
        return response;
      };
      if (isReadOnlyMusicTool(name, params)) return recoverRead(operation);
      if (reconnectNeeded) throw Error("工程会话已断开，请先重新读取工程状态。");
      return operation();
    });
    if (result.status === "succeeded" && name === "music_sound" &&
        ["update", "remove", "register", "pack_import", "pack_delete"].includes(String(params.action))) {
      invalidateSounds();
      onCatalogChange?.();
    }
    if (!isScopedWavExport(name, params)) await workbench?.observe(name, params, result);
    return result;
  };
  const unwrap = async (result: ReturnType<typeof session.invoke>) => {
    const value = await result;
    if (value.status !== "succeeded" || value.error_code)
      throw projectError(value.error_code ?? value.status, capabilityResultBody(value).details);
    return value.result as Record<string, any>;
  };
  const call = (
    tool: string,
    input: Record<string, unknown>,
    revision?: number,
  ) => unwrap(invoke(tool, input, revision));
  let projectRef = "";
  async function attach(ref: string) {
    bassPreview = undefined;
    if (!isWorkspaceRelativePath(ref)) throw Error("invalid_project_ref");
    // The persisted ref identifies the project. A new MCP process supplies a
    // new session and revision, so verify both before rebinding the memory.
    const opened = await unwrap(port.invoke({
      operation: "project", operation_id: randomUUID(), input: { action: "reopen", project_ref: ref },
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
    previousSessionEditSeq = pending.headSeq;
    if (attached.project_revision !== attached.revision || !Number.isSafeInteger(attached.engine_revision) ||
        attached.engine_revision < 0) throw Error("project_revision_unverified");
    head = { project_revision: attached.revision, engine_revision: attached.engine_revision };
    audioStreamV1 = attached.audio_stream_v1 === true;
    projectRef = ref;
    await identifyNativeSession();
    await transactions.reconcile(attached);
    memory.reconcileDiskSession(attached.session_id, attached.revision);
    // Reopen verifies the on-disk identity even when an autosaved edit is still marked dirty.
    resumePoint = { revision: attached.project_revision, engine: attached.engine_revision, source: "disk" };
    ledger.record("desktop", generation, "reopen", opened.session_id, { stage: "reopen", status: "succeeded",
      project_revision_after: attached.revision, engine_revision_after: attached.engine_revision });
  }
  // Reattach using the task's saved identity. Only a read is replayed, and only once.
  let reconnectNeeded = false;
  async function recoverRead<T>(read: () => Promise<T>): Promise<T> {
    if (!reconnectNeeded) {
      try { return await read(); } catch (error) {
        if (!lostSession(error)) throw error;
      }
    }
    requireOpen();
    reconnectNeeded = true;
    transactions.drop();
    session.dispose();
    await closeClient();
    guidance.clear();
    generation = randomUUID();
    head = { project_revision: 0, engine_revision: 0 };
    previewDir = await previewDirectory(root);
    client = makeClient();
    activeClients.set(client, closeClient);
    port = new McpCapabilityPort(client);
    session = makeSession();
    await client.connect();
    await attach(await readFile(refFile, "utf8"));
    await memory.saveToFile(memoryFile);
    clearPreviews();
    fullMaster = undefined;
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
    if (ref) {
      await attach(ref);
    } else {
      const created = await unwrap(session.create("我的创作"));
      await call("music_project", { action: "save" });
      projectRef = created.project_ref;
      await writeFile(refFile + ".tmp", created.project_ref);
      await rename(refFile + ".tmp", refFile);
    }
    const s = await unwrap(session.tracks());
    if (!validSession(s) || memory.snapshot().recovery_required) throw Error("project_recovery_unconfirmed");
    audioStreamV1 = s.audio_stream_v1 === true;
    verifiedDisk(s);
    if (!ref) await identifyNativeSession();
    // The task writer now owns the lease. Never sweep a live task on a reconnect.
    await sweepRecordings();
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
    const initialPatch = {
      active_project_ref: projectRef,
      active_project_name: "我的创作",
      reference_preview_id: undefined,
    };
    workbench = new WorkbenchCommands({
      player,
      taskId,
      engineKind: "lite",
      memory,
      store,
      workspace: root,
      workbenchesRoot: join(root, ".."),
      audioReadings,
      // Opening the verified project still works if the workbench state cannot be replaced.
      initialState: await store.update(initialPatch).catch(async () => ({ ...await store.load(), ...initialPatch })),
      resumedSummary: s,
      invoke: (tool, operation, input, signal) =>
        runProject(async () => {
          const host = confirmedAction.getStore();
          host?.check();
          signal ??= host?.signal;
          const cancelled = { operation_id: operation, operationId: operation, status: "rejected" as const,
            error_code: "command_cancelled", summary: "引导已取消" };
          if (signal?.aborted) return cancelled;
          if (isReadOnlyMusicTool(tool, input)) return session.invoke(tool, operation, input, undefined, signal);
          // Workbench exports, library imports and reference jobs leave the score untouched.
          const writesProject = tool === "music_arrange" || tool === "music_project" ||
            tool === "music_sound" && (input.action === "bind" || input.action === "pack_apply");
          const restyle = tool === "music_arrange" && input.action === "rearrange_with_style";
          const confirmed = restyle ? rearrangement.getStore() : undefined;
          if (restyle) {
            // This queue owns the project until the in-place command and its readback finish.
            if (!confirmed) throw Error("desktop_skeleton_confirmation_required");
            const check = () => {
              host?.check();
              confirmed.signal.throwIfAborted();
              if (input.skeleton_confirmed !== true || !input.source_skeleton ||
                  (host && input.allow_lead_swing === true) ||
                  input.expected_revision !== head.project_revision ||
                  (confirmed.binding.generation !== generation || confirmed.binding.revision !== head.project_revision))
                throw Error("工程已更新，请重新确认骨架。");
              if (currentChat().syncState().activeTurnId || currentChat().syncState().pendingSaveTurnId || currentChat().requiresReopen() || listening.pending())
                throw Error("请先结束对话、保存工程并处理待定混音。");
            };
            check();
            await flushTurn();
            if (signal?.aborted) return cancelled;
            check();
            const saved = await captureVersion("protection", head.project_revision, "重编前保护版本");
            confirmed.protectionId = saved.checkpoint_id;
            if (signal?.aborted) return cancelled;
            check();
          } else if (writesProject) await preserveVersion(signal);
          else await flushTurn();
          if (signal?.aborted) return cancelled;
          await transactions.beforeManualWrite();
          if (signal?.aborted) return cancelled;
          host?.check();
          const before = head.engine_revision;
          const response = await session.invoke(tool, operation, input, restyle ? head.project_revision : undefined, signal);
          if (writesProject && head.engine_revision > before && response.status === "succeeded" &&
              !response.error_code && response.revision_confirmed !== false)
            await captureVersion("chat", head.project_revision, "工作台命令");
          return response;
        }),
    });
    openChat = id => createDesktopChat(
      root, resources, runtime, invokeAgentTool, async selection => {
        await editWrites;
        const log = pending;
        const state = await chatSnapshot(selection, true);
        return { ...state, manualEditSync: pendingAt(log, id, state.revision) };
      }, contextAnchors,
      () => { syncChanged(); onModelEdit?.(id || undefined); }, event => {
        const turn = turnTelemetry.getStore();
        if (turn && event.name === "music_arrange" && event.phase === "done" && !event.needsReview) {
          turn.report({ eventType: "style_workflow", workflowKind: "arrange", modelFamily: turn.modelFamily,
            stopReason: "stop", durationMs: event.durationMs });
        }
        onToolEvent?.(event);
      },
      undefined, cursor => ackEdits(id, cursor), syncChanged, projectResult, {
        threadId: id || undefined, reopened: !!ref, bind: bindCall, freezeWrites,
        validateManualEditCursor: cursor => validateEditCursor(cursor, pending),
        vocalCandidate: {
          begin: expectedRevision => transactions.api.beginCandidate({ expectedRevision }),
          active: transactions.isVocalCandidateActive,
          call: (id, tool, args, signal) => {
            if (usesRecordingMedia(tool, args)) throw Error("recording_forbidden");
            return transactions.api.candidateCall(id, tool, args, signal).then(agentReply);
          },
          abort: transactions.api.abortCandidate,
          async accept({ txn_id, candidate_revision }) {
            const { revision } = await transactions.api.commitCandidate(txn_id, undefined, {
              candidate_revision, acceptVocalRetune: true, verify_true_peak_before_commit: true,
            });
            return { revision };
          },
        },
        takeReference(actionId, revision) {
          const binding = styleBinding();
          if (revision !== binding.revision) throw Error("参考创作已过期，请重新选择。");
          const selected = guidance.take(binding, actionId);
          if (!("grant" in selected) || selected.grant.actionId !== actionId) throw Error("参考技能未授权");
          return { selectedIds: [selected.grant.id], generation: { actionId, grants: [selected.grant] } };
        },
        finishVersion: (turnId, settlement) => runProject(async () => {
          if (pendingTurn?.threadId !== id || pendingTurn.turnId !== turnId) return;
          if (settlement.writeState !== "confirmed") { pendingTurn = undefined; return; }
          await flushTurn();
        }),
        beginTurn() {
          const turn = turnTelemetry.getStore();
          if (turn) turn.started = true;
          bindings.clear();
          session.beginTurn();
        },
        event(turn, call, step, fields) {
          const sample = turnTelemetry.getStore();
          // Consume worker accounting as it arrives alongside the local ledger writer.
          if (sample && fields.stage === "request_output") {
            const metrics = {
              outputBytes: fields.output_bytes,
              toolArgBytes: fields.tool_argument_bytes,
              ptcSourceBytes: fields.ptc_source_bytes,
              outputTokens: fields.output_tokens,
              reasoningTokens: fields.reasoning_tokens,
            };
            for (const key of Object.keys(metrics) as (keyof typeof metrics)[]) {
              const value = metrics[key];
              if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
                sample.totals[key] = Math.min(Number.MAX_SAFE_INTEGER, (sample.totals[key] ?? 0) + value);
            }
            if (fields.effectiveMaxTokens !== undefined) sample.effectiveMaxTokens = fields.effectiveMaxTokens;
            if (fields.stopReason === "length") {
              sample.report({ eventType: "truncation_event", modelFamily: sample.modelFamily,
                stopReason: "length", effectiveMaxTokens: fields.effectiveMaxTokens, ...metrics });
            }
          }
          const operation = bindings.get(JSON.stringify([id, turn, call]))?.operation_id ??
            bindOperation(taskId, generation, head.project_revision, head.engine_revision, JSON.stringify([turn, call]), id).operation_id;
          ledger.record(turn, call, step, operation, fields);
        },
      },
    );
    await threads?.switchThread(taskId, activeThreadId);
    const initialChat = await openChat(activeThreadId);
    chats.set(activeThreadId, initialChat);
  } catch (e) {
    await closeClient();
    await ledger.close();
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
    const result = await call("music_style", { action: "get_reference_bundle", ...referenceSelector(asset) }).catch(() => undefined);
    const bundle = result?.bundle as ReferenceBundle | undefined;
    if (bundle?.manifest.validity !== "valid" || !("style" in bundle)) return [];
    const key = bundle.manifest.amt.stem_cache_key;
    const python = amtEnv.HME_AMT_PYTHON;
    if (!key || !/^[a-f0-9]{64}$/u.test(key) || !python) return [];
    const { start, end } = bundle.manifest.analyzed_range_seconds;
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
      for (const name of ["bass", "drums", "guitar", "other", "piano", "vocals"] as const) {
        const file = await openCachedStem(join(directory, name + ".wav")).catch(() => undefined);
        if (!file) continue;
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size < 44 || info.size > 300 * 44100 * 4 + 4096)
            throw Error("无效分轨音频");
          const header = Buffer.alloc(12);
          await file.read(header, 0, header.length, 0);
          if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE")
            throw Error("无效分轨音频");
          const integrated_lufs = bundle.fact_profile?.stems[name]?.integrated_lufs ?? null;
          owners++;
          opened.push({ name, integrated_lufs, relative_lufs: null,
            start_seconds: start, end_seconds: end, audio: new PreviewFile(file, info.size, release) });
        } catch {
          await file.close().catch(() => {});
        }
      }
      const loudest = Math.max(-Infinity, ...opened.flatMap(stem => stem.integrated_lufs ?? []));
      for (const stem of opened)
        if (stem.integrated_lufs !== null) stem.relative_lufs = Number((stem.integrated_lufs - loudest).toFixed(2));
      return opened;
    } catch {
      for (const { audio } of opened) audio.release();
      return [];
    } finally {
      release();
    }
  }

  async function artifact(relativePath: string, suffix: string, project?: string) {
    const file = await artifactPath(project ? join(project, relativePath) : relativePath, suffix);
    if (project && !file.startsWith(join(root, project) + sep)) throw Error("invalid_artifact");
    if ((await stat(file)).size > 32 * 1024 * 1024) throw Error("invalid_artifact");
    return new Uint8Array(await readFile(file));
  }
  async function previewAudio(relativePath: string): Promise<PreviewAudio> {
    return openAudio(await artifactPath(relativePath, ".wav"));
  }
  async function openAudio(file: string): Promise<PreviewAudio> {
    const handle = await open(file, "r");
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
  const readSummary = async () => {
    const state = await unwrap(session.tracks());
    audioStreamV1 = state.audio_stream_v1 === true;
    const previous = resumePoint;
    verifiedDisk(state);
    if (resumePoint?.revision !== previous?.revision || resumePoint?.engine !== previous?.engine) syncChanged();
    // The engine summary supplies both the undo/redo cursor and each region's envelope.
    state.audio_stream_v1 = audioStreamV1;
    state.audio_envelope_v1 = state.audio_envelope_v1 === true;
    // MusicService includes the persisted vocal edits on the region snapshots.
    state.vocal_edit_v1 = state.schema_version === "2.0" && state.vocal_edit_v1 === true;
    state.vocal_analysis_v1 = state.vocal_analysis_v1 === true;
    state.vocal_preview_v1 = state.vocal_preview_v1 === true;
    state.world_vocal_v1 = state.world_vocal_v1 === true;
    state.vocal_fx_v1 = state.schema_version === "2.0" && state.vocal_fx_v1 === true;
    state.vocalExportV1 = state.schema_version === "2.0" && state.vocal_export_v1 === true;
    return state;
  };
  const summary = () => runProject(() => recoverRead(readSummary));
  // All callers already own runProject. Never enqueue a nested session operation here.
  function projectDirectory() { return join(root, projectRef); }
  type WaveformSource = { source_sample_rate: number; source_frames: number; content_sha256: string };
  let waveformSources: { key: string; read: Promise<Map<string, WaveformSource>> } | undefined;
  async function readWaveformSources(engineRevision: number, sessionId: string) {
    const sources = new Map<string, WaveformSource>();
    // audio_regions exposes project-frame offsets. The confirmed Lite head
    // contains the matching native rates, source lengths and immutable digests.
    const disk = JSON.parse(await readFile(join(projectDirectory(), "project.mproj.json"), "utf8"));
    if (disk.session_id !== sessionId || disk.revision !== engineRevision) return sources;
    for (const track of disk.tracks) {
      for (const region of track.audio_regions ?? []) {
        sources.set(JSON.stringify([track.track_id, region.region_id, region.source]), {
          source_sample_rate: region.source_sample_rate, source_frames: region.source_frames,
          content_sha256: region.sha256,
        });
      }
    }
    return sources;
  }
  async function regions(track_id: string, waveform = false) {
    const result = await call("music_inspect", { view: "audio_regions", track_id, waveform }) as {
      regions: Region[]; revision: number;
    };
    if (waveform || !audioStreamV1 || !result.regions.length || result.revision !== head.project_revision) return result;
    const key = JSON.stringify([generation, head.engine_revision]);
    if (waveformSources?.key !== key)
      waveformSources = { key, read: readWaveformSources(head.engine_revision, nativeSession)
        .catch(() => new Map<string, WaveformSource>()) };
    const sources = await waveformSources.read;
    return { ...result, regions: result.regions.map(region => ({
      ...region, ...sources.get(JSON.stringify([track_id, region.region_id, region.source])),
    })) };
  }
  async function audioWaveformWindow(request: AudioWaveformWindowRequest): Promise<AudioWaveformWindowResult> {
    if (!request || typeof request !== "object" || Array.isArray(request) ||
        Object.keys(request).some(key => !["track_id", "region_id", "start_sample", "end_sample",
          "buckets", "txn_id", "candidate_revision"].includes(key))) throw Error("invalid_waveform_window");
    const { track_id, region_id, start_sample, end_sample, buckets, txn_id, candidate_revision } = request;
    const validId = (id: unknown) => typeof id === "string" && /\S/.test(id);
    if (!validId(track_id) || !validId(region_id) ||
        !Number.isSafeInteger(start_sample) || !Number.isSafeInteger(end_sample) || start_sample < 0 || end_sample <= start_sample ||
        !Number.isInteger(buckets) || buckets < 1 || buckets > 4096 ||
        (txn_id === undefined) !== (candidate_revision === undefined) ||
        (txn_id !== undefined && (!validId(txn_id) || typeof candidate_revision !== "number" ||
          !Number.isSafeInteger(candidate_revision) || candidate_revision < 0)))
      throw Error("invalid_waveform_window");
    const binding = { track_id, region_id, start_sample, end_sample, buckets,
      ...(txn_id !== undefined && { txn_id, candidate_revision }) };
    const requestGeneration = generation;
    const revision = head.project_revision;
    const caller = agentCall.getStore()?.signal;
    const signal = caller ? AbortSignal.any([caller, mediaReadShutdown.signal]) : mediaReadShutdown.signal;
    return runProject(async () => {
      signal.throwIfAborted();
      if (requestGeneration !== generation || revision !== head.project_revision) throw Error("stale_expected_revision");
      if (!audioStreamV1) throw Error("audio_stream_v1_unavailable");
      if (txn_id !== undefined) transactions.assertOwner();
      const result = await waveformBinding.run(binding, () => client.invokeMcpTool("music_inspect", {
        view: "audio_regions", track_id, region_id, operation_id: randomUUID(),
      }, signal));
      signal.throwIfAborted();
      if (result.error_code) throw projectError(result.error_code, result.details);
      if (result.candidate_revision !== candidate_revision) throw Error("stale_candidate_revision");
      return result as AudioWaveformWindowResult;
    });
  }
  async function readVocal<K extends keyof VocalReads>(
    key: K, request: VocalReads[K][0], caller?: AbortSignal,
  ): Promise<VocalReads[K][1]> {
    if (agentCall.getStore()) throw Error("vocal_read_manual_only");
    const { track_id, region_id, candidate_revision } = request;
    const requestGeneration = generation;
    const revision = head.project_revision;
    const signal = caller ? AbortSignal.any([caller, mediaReadShutdown.signal]) : mediaReadShutdown.signal;
    return runProject(async () => {
      signal.throwIfAborted();
      if (requestGeneration !== generation || revision !== head.project_revision) throw Error("stale_expected_revision");
      // The nested binding selects the read-only candidate path in MusicService.
      // Return the payload directly to IPC, outside the agent session and observers.
      if (candidate_revision !== undefined) transactions.assertOwner();
      const result = await vocalReadBinding.run({ [key]: request }, () => client.invokeMcpTool("music_inspect", {
        view: "audio_regions", track_id, region_id, operation_id: randomUUID(),
      }, signal, 130_000));
      signal.throwIfAborted();
      if (result.error_code) throw projectError(result.error_code, result.details);
      if (result.candidate_revision !== candidate_revision) throw Error("stale_candidate_revision");
      return result;
    }).catch(error => {
      if (signal.aborted) throw Error("render_cancelled");
      if (error instanceof Error && error.message === "MCP request deadline exceeded: tools/call")
        throw Error(key === "vocal_dry_preview" ? "vocal_preview_timeout" : "vocal_analysis_timeout");
      throw error;
    });
  }

  let vocalDryPreviewReads = new AbortController();
  async function vocalDryPreview(request: VocalDryPreviewRequest): Promise<VocalDryPreviewResult> {
    const preview = await readVocal("vocal_dry_preview", request, vocalDryPreviewReads.signal);
    // The MCP client redacts strings. Reject altered audio before playback.
    if (typeof preview.wav_base64 !== "string" ||
        createHash("sha256").update(Buffer.from(preview.wav_base64, "base64")).digest("hex") !== preview.content_sha256)
      throw Error("invalid_vocal_preview_audio");
    return preview;
  }

  async function previewVocal(request: VocalCandidatePreviewRequest, publish: VocalPreviewPublisher,
    signal?: AbortSignal): Promise<VocalCandidatePreviewResult> {
    if (agentCall.getStore()) throw Error("vocal_read_manual_only");
    return transactions.previewVocal(request, async (artifact, audioDigest, previewSignal) => {
      const file = join(previewDir, artifact);
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1 || await realpath(file) !== file) throw Error("invalid_preview_artifact");
      const handle = await open(file, "r");
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.size === 0 ||
            opened.ino !== info.ino || opened.dev !== info.dev) throw Error("invalid_preview_artifact");
        const digest = createHash("sha256");
        for await (const block of handle.createReadStream({ autoClose: false })) {
          previewSignal.throwIfAborted();
          digest.update(block);
        }
        if (digest.digest("hex") !== audioDigest) throw Error("preview_digest_mismatch");
        return new PreviewFile(handle, opened.size);
      } catch (error) {
        await handle.close();
        throw error;
      }
    }, publish, signal);
  }
  function versionEntries() { return checkpoints.versions(nativeSession, projectDirectory()); }
  async function identifyNativeSession() {
    const disk = JSON.parse(await readFile(join(projectDirectory(), "project.mproj.json"), "utf8"));
    nativeSession = disk.session_id;
    initialEmptyRevision = !disk.tracks.length && disk.name === "我的创作" && disk.revision <= 1 ? disk.revision : undefined;
  }
  async function captureVersion(kind: VersionKind, revision: number, label?: string, turnId?: string) {
    const dir = projectDirectory();
    const bytes = await readFile(join(dir, "project.mproj.json"));
    const disk = JSON.parse(bytes.toString("utf8"));
    if (disk.session_id !== nativeSession || disk.revision !== head.engine_revision ||
        revision !== head.project_revision ||
        (kind !== "mix" && kind !== "listen" && (memory.snapshot().recovery_required || transactions.mixFrozen())))
      throw Error("无法确认工程修订，请重新读取工程。");
    // The public revision restarts on reopen. The native revision and payload
    // identify a durable head across sessions, including clean vs dirty saves.
    if (kind !== "manual") {
      const digest = createHash("sha256").update(bytes).digest("hex");
      const existing = (await versionEntries()).find(v => v.valid && v.engineRevision === disk.revision && v.digest === digest &&
        (kind === "manual-edit" || v.kind === kind));
      if (existing) return { checkpoint_id: existing.checkpoint_id, revision };
    }
    const labels = { manual: "手动快照", "manual-edit": "手动编辑", chat: "对话创作",
      listen: "听审优化", mix: "采纳混音", protection: "恢复前备份", restore: "恢复版本" };
    const tracks = disk.tracks.map((track: Record<string, any>) => ({
      track_id: track.track_id, name: track.name, kind: track.kind, sound_binding: track.sound_binding,
      note_count: track.notes.length + (track.clips ?? []).reduce((n: number, c: { notes: unknown[] }) => n + c.notes.length, 0),
      clip_count: track.clips?.length, ...(kind === "manual" && { notes: track.notes, cc: track.cc }),
    }));
    const result = await checkpoints.archive(dir, bytes, {
      session_id: nativeSession, revision, schema_version: disk.schema_version, dirty: disk.dirty, name: disk.name,
      timeline: { ...disk.timeline, sample_rate: disk.sample_rate }, tracks,
    }, label?.trim() || labels[kind], { kind, turnId, engineRevision: disk.revision, memory: memory.snapshot(),
      arrangement: await checkpoints.arrangement(nativeSession) });
    const indexed = (await versionEntries()).find(item => item.checkpoint_id === result.checkpoint_id);
    if (!indexed?.valid) throw Error("版本快照校验失败");
    return result;
  }
  async function archiveVersion(kind: VersionKind, revision: number, turnId?: string) {
    await captureVersion(kind, revision, undefined, turnId);
  }
  async function flushTurn() {
    if (!pendingTurn) return;
    await archiveVersion("chat", pendingTurn.revision, pendingTurn.turnId);
    pendingTurn = undefined;
  }
  async function preserveVersion(signal?: AbortSignal) {
    await flushTurn();
    if (!signal?.aborted && head.engine_revision !== initialEmptyRevision)
      await archiveVersion("manual-edit", head.project_revision);
  }

  async function describeVersion(row: VersionEntry, catalog?: Map<string, SoundResource>): Promise<ProjectVersion> {
    const missing = new Set<string>();
    for (const source of row.audio) {
      const file = resolve(projectDirectory(), source);
      const canonical = await realpath(file).catch(() => "");
      if (!canonical.startsWith(root + sep) || !(await stat(canonical).catch(() => undefined))?.isFile())
        missing.add("音频素材 " + basename(source));
    }
    for (const { id, preset, digest } of row.sounds) {
      const resource = catalog?.get(id);
      if (id === builtinGM && !existsSync(join(resources, "FluidR3_GM.sf2")) ||
          catalog && (!resource || resource.availability !== "available" ||
            !resource.presets?.some(p => p.preset_id === preset) ||
            digest && resource.resource_digest && digest !== resource.resource_digest))
        missing.add((id === builtinGM ? "SoundFont " : "音源 ") + id + " / " + preset);
    }
    return { id: row.checkpoint_id, revision: row.revision, createdAt: row.created_at,
      kind: row.kind, summary: row.label, valid: row.valid, reason: row.reason,
      turnId: row.turnId, messageId: row.messageId, missingAssets: [...missing] };
  }
  async function listVersions({ offset = 0, limit = 30 }: VersionPage = {}) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw Error("无效版本分页");
    const rows = await versionEntries();
    const page = rows.slice(offset, offset + limit);
    let catalog: Map<string, SoundResource> | undefined;
    if (page.some(row => row.sounds.length)) {
      const result = await client.invokeMcpTool("music_sound", { action: "catalog", operation_id: randomUUID() }).catch(() => undefined);
      if (Array.isArray(result?.resources))
        catalog = new Map(result.resources.map((item: SoundResource) => [item.sound_id, item]));
    }
    const items = await Promise.all(page.map(row => describeVersion(row, catalog)));
    return { items, total: rows.length, hasMore: offset + items.length < rows.length };
  }
  async function loadVersion(id: string) {
    const row = (await versionEntries()).find(item => item.checkpoint_id === id);
    if (!row?.valid) throw Error(row?.reason ?? "找不到此工程版本");
    const version = await describeVersion(row);
    if (version.missingAssets.length) throw Error("版本缺少资源，请先找回" + version.missingAssets.join("、"));
    const record = await checkpoints.get(nativeSession, id);
    const { project, hash } = await checkpoints.nativeProject(projectDirectory(), record);
    if (hash !== row.digest) throw Error("版本快照已变化，请刷新列表");
    // Rebase relative media onto the original project, never onto the renderer cwd.
    for (const track of project.tracks)
      for (const region of track.audio_regions ?? []) region.source_path = resolve(projectDirectory(), region.source_path);
    return { version, record, project, hash };
  }
  async function isolatedVersion(target: Awaited<ReturnType<typeof loadVersion>>, output?: string) {
    const dir = await mkdtemp(join(previewDir, "history-"));
    try {
      const input = join(dir, "project.mproj.json");
      await writeFile(input, JSON.stringify(target.project), { flag: "wx", mode: 0o400 });
      const args = output ? ["render", input, "-o", dir] : ["validate", input];
      // The standalone CLI reads a document. No session, ledger, transaction or live project lock.
      await promisify(execFile)(engineBinary, args, {
        cwd: dir, timeout: 180000, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
        env: { ...windowsEnv, HME_AUDIO_BACKEND: "dummy", HME_SOUND_REGISTRY: join(root, "sound_registry.json"),
          HME_USER_SOUND_REGISTRY: userRegistry, HME_FLUIDR3_GM_SF2: join(resources, "FluidR3_GM.sf2"),
          HME_ALLOWED_SOUND_DIRS: [root, resources, library].join(delimiter) },
      }).catch(() => { throw Error("无法读取此版本，请检查工程快照、音频素材和 SoundFont 乐器资源。"); });
      if (output) await rename(join(dir, "master.wav"), output);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  async function auditionVersion(id: string) {
    const target = await loadVersion(id);
    const key = JSON.stringify([nativeSession, id, target.hash]);
    let entry = historyAudio.get(key);
    if (!entry || !existsSync(entry.file)) {
      const file = join(previewDir, randomUUID() + ".wav");
      await isolatedVersion(target, file);
      entry = { file, size: (await stat(file)).size };
    }
    historyAudio.delete(key);
    historyAudio.set(key, entry);
    let size = [...historyAudio.values()].reduce((n, item) => n + item.size, 0);
    for (const [old, item] of historyAudio) {
      if (old === key || historyAudio.size <= 6 && size <= 256 * 1024 * 1024) break;
      await rm(item.file, { force: true });
      historyAudio.delete(old);
      size -= item.size;
    }
    return { version: target.version, path: entry.file, bytes: await openAudio(entry.file) };
  }
  async function protectCurrent(revision: number) {
    await flushTurn();
    try {
      return (await captureVersion("protection", revision)).checkpoint_id;
    } catch {
      throw Error("恢复前备份失败，已停止恢复。请检查工程目录权限与可用空间。");
    }
  }
  async function restoreVersion(id: string, expectedRevision: number, context?: AgentCall) {
    transactions.assertRestorable();
    const sync = currentChat().syncState();
    if ((sync.activeTurnId && sync.activeTurnId !== context?.turn) || sync.pendingSaveTurnId || currentChat().requiresReopen()) throw Error("请先结束对话并保存当前工程");
    if (expectedRevision !== head.project_revision) throw Error("stale_expected_revision");
    if (memory.snapshot().locked_scopes.length) throw Error("工程中有锁定范围，请先解除锁定再恢复版本。");
    const target = await loadVersion(id);
    await isolatedVersion(target);
    const saved = target.record.version?.memory;
    if (saved) MusicInvariantsMemory.fromSnapshot(saved); // Reject damaged metadata before the write.
    const protectionVersionId = await protectCurrent(expectedRevision);
    const currentRecord = await checkpoints.get(nativeSession, id);
    if (currentRecord.native_snapshot !== target.record.native_snapshot ||
        (await checkpoints.nativeProject(projectDirectory(), currentRecord)).hash !== target.hash)
      throw Error("版本快照已变化，请刷新列表");
    context?.signal.throwIfAborted();
    const receipt = await session.invoke("music_project", context?.binding.operation_id ?? randomUUID(),
      { action: "checkpoint_restore", checkpoint_id: id }, expectedRevision);
    if (receipt.status !== "succeeded" || receipt.error_code)
      throw projectError(receipt.error_code ?? receipt.status, capabilityResultBody(receipt).details);
    const result = capabilityResultBody(receipt);
    if (!result.restored) throw Error("未收到版本恢复确认");
    transactions.restored();
    listening.clear();
    invalidateSounds();
    fullMaster = undefined;
    const warnings: string[] = saved ? [] : ["旧版快照没有音乐记忆，已按恢复后的工程重新校准。"];
    try {
      await resetEditBaseline(head.project_revision, id);
      const project = await readSummary();
      const next = restoredMusicMemory(memory, saved, project, id);
      memory.adoptGroup(next);
      await memory.saveToFile(memoryFile);
      await checkpoints.setArrangement(nativeSession, target.record.version?.arrangement);
      for (const chat of chats.values()) await chat.projectRestored();
      syncChanged();
      await archiveVersion("restore", project.revision, context?.turn).catch(() => warnings.push("工程已恢复，新版本留档失败。"));
      const restored: VersionRestore = { project: project as Summary, protectionVersionId, warnings };
      return { restored, receipt };
    } catch {
      await freezeWrites().catch(() => {});
      throw Error("工程已恢复，音乐记忆同步未完成，请重新打开工程核对。备份版本 " + protectionVersionId);
    }
  }

  async function soundResources(): Promise<SoundResource[]> {
    // Another task (or an external file change) may have invalidated this catalog.
    clearCatalogReads();
    const { resources = [] } = await call("music_sound", { action: "catalog" });
    return resources as SoundResource[];
  }
  async function listReferenceBundles(): Promise<ReferenceBundleEntry[]> {
    const { bundles, bundle_names } = await call("music_style", { action: "list_reference_bundles" }) as {
      bundles: ReferenceBundle["manifest"][]; bundle_names?: Record<string, string>;
    };
    return bundles.map(m => ({ bundle_id: m.bundle_id, validity: m.validity, name: bundle_names?.[m.bundle_id] ?? m.bundle_id,
      ...(m.schema_version === 1 && { analyzed_range_seconds: m.analyzed_range_seconds }) }));
  }
  async function pendingTakeLabels() {
    const directory = join(root, "media", ".vocal-capture");
    if (!await realpath(directory).then(path => path === directory, () => false)) return [];
    // Finished staging files are removed on commit/discard. Never read their contents.
    const takes: { id: string }[] = [];
    let scanned = 0;
    for await (const file of await opendir(directory)) {
      if (++scanned > 64 || takes.length === 3) break;
      if (file.isFile() && file.name.startsWith(vocalFilePrefix + "-") &&
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.wav$/u.test(file.name)) takes.push({ id: file.name });
    }
    return takes.sort((a, b) => a.id.localeCompare(b.id));
  }
  async function assetSources(revision: number) {
    const source = referenceReading;
    const selected = source && {
      id: source.summary.bundle?.bundle_id ?? source.preview?.id ?? source.summary.reference_id,
      name: source.summary.name,
      ready: source.summary.bundle?.validity !== "invalidated" && (!!source.summary.bundle || !!source.preview),
    };
    const owner = transactions.owner();
    const candidate = {
      transaction: !!owner,
      mix: !!listening.pending(),
      vocal: !!owner && chats.get(owner.ownerThreadId)?.syncState().vocalCandidate?.state === "pending",
      bass: bassPreview?.revision === revision,
      otherThread: !!owner && owner.ownerThreadId !== threadId(),
    };
    const [bundles, styles, takes, sounds, boundBundleId] = await Promise.all([
      listReferenceBundles().catch(() => undefined),
      call("music_style", { action: "list" }).then(({ styles }) =>
        (styles as { builtin: boolean; style_id: string; name: string }[]).filter(style => !style.builtin)
          .slice(0, 6).map(style => ({ id: style.style_id, name: style.name }))).catch(() => undefined),
      pendingTakeLabels().catch(() => undefined),
      soundResources().then(list => list.filter(sound => sound.availability === "available").slice(0, 6)
        .map(sound => ({ id: sound.sound_id, name: sound.display_name ?? sound.name,
          playable: !auditionUnavailable(sound) }))).catch(() => undefined),
      selected?.id ? undefined : store.load().then(state => state.reference_bundle_id).catch(() => undefined),
    ]);
    const bundleLabel = (bundle: ReferenceBundleEntry) =>
      ({ id: bundle.bundle_id, name: bundle.name, ready: bundle.validity === "valid" });
    const boundBundle = boundBundleId && bundles?.find(bundle => bundle.bundle_id === boundBundleId);
    const reference = selected?.id ? selected : boundBundle ? bundleLabel(boundBundle) : undefined;
    return { reference, bundles: bundles?.slice(0, 6).map(bundleLabel), styles, takes, sounds, candidate };
  }
  async function turnAssetSummary(revision: number, vocalBundle: boolean) {
    return freezeAssetSummary({ ...await assetSources(revision), delivery: { vocalBundle } });
  }
  async function liveAssetStatus(): Promise<LiveAssetStatus> {
    const { reference, bundles, styles, takes, sounds, candidate } = await assetSources(styleBinding().revision);
    return {
      reference: reference ? true : bundles && bundles.some(bundle => bundle.ready),
      styles: styles && styles.length > 0,
      takes: takes && takes.length > 0,
      sounds: sounds && sounds.some(sound => sound.playable),
      candidate: candidate.otherThread ? "other-thread" : candidate.mix ? "mix" : candidate.vocal ? "vocal" :
        candidate.bass ? "bass" : candidate.transaction ? "active" : "none",
    };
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
    });
    if (!isWorkspaceRelativePath(projectRef) || !isWorkspaceRelativePath(out.artifact)) throw Error("invalid_artifact");
    return artifact(out.artifact, ".wav", projectRef);
  }
  // Tool replies are JSON. Keep clip geometry and edit/history IDs available
  // to the arranger, but never hand the model a reusable recording locator.
  function agentReply<T>(value: T): T {
    const json = JSON.stringify(value);
    if (!json || !json.includes(vocalFilePrefix + "-") && !json.includes(".vocal-capture")) return value;
    return JSON.parse(json, (_key, field) => typeof field === "string" &&
      (field.includes(vocalFilePrefix + "-") || field.includes(".vocal-capture")) ? "[local recording]" : field);
  }
  async function invokeAgentTool(name: string, params: Record<string, unknown>, revision?: number, context?: AgentCall) {
    try {
      requireManualVocalPatch(name, params);
    } catch (error) {
      if (!(error instanceof IntegrationError)) throw error;
      return { status: "rejected", error_code: error.code, error_category: error.category,
        retryable: error.retryable, recovery_hint: error.hint };
    }
    if (usesRecordingMedia(name, params)) return {
      status: "rejected", error_code: "recording_forbidden", retryable: false,
    };
    if (name === "music_arrange" && params.action === "rearrange_with_style") return {
      status: "rejected", error_code: "desktop_skeleton_confirmation_required", retryable: false,
      recovery_hint: "整曲重编须由用户通过「保留旋律换风格」核对骨架并保存保护版本。",
    };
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
    const result = await (context ? agentCall.run(context, () => invoke(name, params, revision)) : invoke(name, params, revision));
    return { ...agentReply(capabilityResultBody(result)), ...(result.revision_confirmed === false ? { revision_confirmed: false } : {}) };
  }
  function getSyncState(): SyncState {
    const owner = transactions.owner();
    const chat = chats.get(threadId());
    // Main must keep the project resident even when another thread is
    // selected. A pending card remains bound to its original chat.
    const card = owner && chats.get(owner.ownerThreadId)?.syncState().vocalCandidate;
    const snapshot = memory.snapshot();
    // A new append does not change the business state sent to the renderer.
    const { dropped, gap, degraded } = ledger.snapshot();
    return {
      // A confirmed mix advances the project without writing musical memory.
      revision: Math.max(snapshot.revision ?? 0, resumePoint?.revision ?? 0),
      ...(threads && { threadId: threadId(), candidateOwner: owner }),
      pendingMix: listening.pending(),
      pendingManualEdits: pending.edits.filter(edit => edit.seq > threadEditCursor(pending, threadId()).ackedSeq)
        .map(edit => ({ ...edit })),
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
      ...(card?.state === "pending" && { vocalCandidate: card }),
      resumePoint: transactions.mixFrozen() || snapshot.recovery_required || snapshot.disk_reopen_required || chat?.requiresReopen() ? undefined : resumePoint,
      ledger: { dropped, gap, degraded }, diskReopenRequired: transactions.mixFrozen() || !!snapshot.disk_reopen_required || chat?.requiresReopen(),
    };
  }
  function syncChanged() {
    onSyncChange?.(getSyncState());
  }
  function updateEdits(update: (value: ManualEditLog) => ManualEditLog, preserveOnFailure = false) {
    const write = editWrites.then(async () => {
      const changed = update(pending);
      if (changed === pending && !unsavedEdits) return;
      const next = changed === pending ? pending : boundedManualEdits(changed);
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
  function ackEdits(id: string, cursor: ManualEditCursor) {
    return updateEdits((value) => {
      validateEditCursor(cursor, value);
      if (cursor.baselineGeneration !== value.baselineGeneration ||
          cursor.ackedSeq < value.floorSeq || cursor.ackedSeq <= (value.watermarks[id]?.ackedSeq ?? 0)) return value;
      return { ...value, watermarks: { ...value.watermarks, [id]: cursor } };
    });
  }
  function recordEdit(revision: number, description: string, trackId?: string) {
    return updateEdits((value) => {
      const seq = nextEditNumber(value.headSeq);
      const edit = {
        seq, revision, summary: description.length > 640 ? description.slice(0, 639) + "…" : description,
        trackId, timestamp: Date.now(),
      };
      return { ...value, headSeq: seq, edits: [...value.edits, edit] };
    }, true);
  }
  async function saveManualEdit(
    result: Record<string, any>,
    description: string,
    trackId?: string,
  ) {
    try {
      result = await call("music_project", { action: "save" });
    } finally {
      // A save failure still leaves the successful engine mutation in session.
      await recordEdit(result.revision, description, trackId);
    }
  }
  function resetEditBaseline(revision: number, versionId: string) {
    const baselineNote = "已恢复工程版本 " + versionId.slice(0, 160) + "，已重新同步完整工程快照。请以当前快照为准。";
    return updateEdits(value => {
      const seq = nextEditNumber(value.headSeq);
      return {
        version: 1, headSeq: seq, floorSeq: value.headSeq, baselineNote, watermarks: {},
        baselineGeneration: nextEditNumber(value.baselineGeneration),
        edits: [{ seq, revision, timestamp: Date.now(), summary: baselineNote }],
      };
    }, true);
  }
  async function recordRestoredBaseline(response: Awaited<ReturnType<typeof session.invoke>>, id: unknown) {
    if (response.status !== "succeeded" || response.error_code || response.revision_confirmed === false ||
        !capabilityResultBody(response).restored) return;
    try {
      await resetEditBaseline(head.project_revision, String(id ?? ""));
    } catch (error) {
      await freezeWrites().catch(() => {});
      throw error;
    }
  }
  function threadEditCursor(log: ManualEditLog, id: string): ManualEditCursor {
    const committed = chats.get(id)?.editCursor() ?? { ackedSeq: 0, baselineGeneration: 0 };
    const published = log.watermarks[id];
    return published && published.baselineGeneration >= committed.baselineGeneration &&
      published.ackedSeq >= committed.ackedSeq ? published : committed;
  }
  function pendingAt(log: ManualEditLog, id: string, revision: number): ManualEditSync {
    const cursor = threadEditCursor(log, id);
    const { baselineGeneration } = log;
    const nextEdit = log.edits.find(edit => edit.seq > previousSessionEditSeq && edit.revision > revision);
    const throughSeq = nextEdit ? nextEdit.seq - 1 : log.headSeq;
    const note = cursor.baselineGeneration !== baselineGeneration ? log.baselineNote :
      cursor.ackedSeq < log.floorSeq
        ? "部分手动编辑已超出保留范围，已重新同步完整工程快照。请以当前快照为准。" : undefined;
    return note !== undefined ? { baselineGeneration, edits: [], resync: { throughSeq, note } } :
      { baselineGeneration, edits: log.edits.filter(edit => edit.seq > cursor.ackedSeq && edit.seq <= throughSeq) };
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
  async function chatSnapshot(pick?: EditorSelection, includeAssets = false) {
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
      ...(t.kind === "audio" && { audio_region_count: t.audio_region_count ?? 0 }),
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
      dirty: s.dirty,
      session_id: s.session_id as string,
      bpm,
      ...(includeAssets && { assetSummary: await turnAssetSummary(s.revision, s.vocalExportV1 === true) }),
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
  const exportJobs = new Map<string, { abort: AbortController; work: Promise<ExportResult | VocalBundleExportResult> }>();
  const cancelExports = () => { for (const job of exportJobs.values()) job.abort.abort(); };

  async function privateExportDirectory(prefix: string) {
    const ref = await readFile(refFile, "utf8");
    if (!isWorkspaceRelativePath(ref)) throw Error("invalid_project_ref");
    const project = await realpath(join(root, ref));
    if (!project.startsWith(root + sep)) throw Error("invalid_project_ref");
    const tempRoot = join(project, ".tmp");
    await mkdir(tempRoot, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(tempRoot)).isDirectory() || await realpath(tempRoot) !== tempRoot)
      throw Error("invalid_export_artifact");
    await mkdir(join(project, prefix), { mode: 0o700 });
    return join(project, prefix);
  }

  function rememberMaster(state: Record<string, any>, reading?: MasterReading) {
    fullMaster = reading && { revision: state.revision, catalog_revision: state.catalog_revision,
      session_id: state.session_id, reading };
  }
  async function cancelExport(id: string) {
    const job = exportJobs.get(id);
    if (!job) return;
    job.abort.abort();
    await job.work.catch(() => {});
  }

  function exportVocalBundle(request: VocalBundleExportRequest, destination: string,
    cancellation?: AbortSignal, jobId: string = randomUUID()): Promise<VocalBundleExportResult> {
    request = structuredClone(checkedVocalBundleRequest(request));
    const host = confirmedAction.getStore();
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(jobId) || exportJobs.has(jobId))
      return Promise.reject(Error("invalid_export_job"));
    const abort = new AbortController();
    const signal = cancellation ? AbortSignal.any([abort.signal, cancellation]) : abort.signal;
    const work = deliver().finally(() => { exportJobs.delete(jobId); });
    exportJobs.set(jobId, { abort, work });
    return work;

    async function deliver(): Promise<VocalBundleExportResult> {
      let temporary: string | undefined;
      let staging: string | undefined;
      try {
        signal.throwIfAborted();
        if (typeof destination !== "string" || !isAbsolute(destination) ||
            destination.split(/[\\/]/).some(part => part === ".." || part === ".") ||
            /[\u0000-\u001f\u007f-\u009f]/u.test(destination) ||
            process.platform === "win32" && !/^[a-z]:[\\/]/i.test(destination))
          throw Error("invalid_output_directory");
        const selected = resolve(destination);
        const identity = await lstat(selected, { bigint: true });
        if (!identity.isDirectory()) throw Error("invalid_output_directory");
        const parent = await realpath(selected);
        if (parent.split(sep).some(part => /^media[. ]*$/i.test(part))) throw Error("invalid_protected_output");
        if (dirname(parent) === parent || process.platform === "win32" && !/^[a-z]:[\\/]/i.test(parent))
          throw Error("invalid_output_directory");
        const outDir = join(parent, "Master Music 人声交付-" + randomUUID().slice(0, 12));
        const prefix = ".tmp/vocal-export-" + randomUUID();
        const directory = prefix + "/bundle";

        const { source, manifest } = await runProject(async () => {
          signal.throwIfAborted();
          const state = await recoverRead(readSummary);
          host?.check();
          if (state.schema_version !== "2.0") throw Error("unsupported_legacy_session");
          if (!state.vocalExportV1) throw Error("vocal_export_v1_unavailable");
          temporary = await privateExportDirectory(prefix);
          signal.throwIfAborted();
          host?.check();
          const result = await unwrap(port.invoke({
            operation: "audition_render", operation_id: randomUUID(), expected_revision: state.revision,
            input: { action: "render_bundle", directory, session_id: state.session_id,
              deliverables: request.deliverables, vocal_track_ids: request.vocalTrackIds,
              master_trim_db: request.masterTrimDb, tail_seconds: request.tailSeconds },
            deadline: Date.now() + 180_000,
          }));
          if (result.revision !== state.revision) throw Error("stale_export_revision");
          const parsed = vocalBundleManifestSchema.safeParse(result);
          if (!parsed.success || parsed.data.limit_dbtp !== PEAK_LIMIT_DBTP ||
              parsed.data.deliverables.length !== request.deliverables.length ||
              parsed.data.deliverables.some((form, i) => form !== request.deliverables[i]) ||
              parsed.data.vocal_track_ids.length !== request.vocalTrackIds.length ||
              parsed.data.vocal_track_ids.some(id => !request.vocalTrackIds.includes(id)))
            throw Error("invalid_vocal_bundle_manifest");
          for (const file of parsed.data.files)
            if (file.true_peak_dbtp >= PEAK_LIMIT_DBTP) rejectPeak("true_peak_exceeded", file.true_peak_dbtp);
          return { source: join(temporary, "bundle"), manifest: parsed.data };
        });
        signal.throwIfAborted();
        if (await realpath(source) !== source) throw Error("invalid_export_artifact");
        const files = [...manifest.files, { filename: manifest.manifest }];
        let totalBytes = 0;
        for (const file of files) {
          const info = await lstat(join(source, file.filename));
          if (!info.isFile() || info.nlink !== 1 || info.size === 0 ||
              ("bytes" in file && info.size !== file.bytes)) throw Error("invalid_export_artifact");
          totalBytes += info.size;
        }
        const checkParent = async () => {
          const current = await lstat(parent, { bigint: true });
          if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino ||
              await realpath(parent) !== parent) throw Error("invalid_output_directory");
        };
        await checkParent();
        await checkExportSpace(parent, totalBytes);
        staging = await mkdtemp(join(parent, ".master-vocal-export-"));
        for (const { filename } of files) {
          signal.throwIfAborted();
          await copyFile(join(source, filename), join(staging, filename), constants.COPYFILE_EXCL);
        }
        await checkParent();
        const existing = await lstat(outDir).catch(error => {
          if (error.code !== "ENOENT") throw error;
        });
        if (existing) throw Error("destination_exists");
        signal.throwIfAborted();
        host?.check();
        // Only the native exclusive rename decides ownership, including races after lstat.
        await promisify(execFile)(engineBinary, ["publish-vocal-bundle", staging, outDir], {
          windowsHide: true, env: windowsEnv,
        }).catch(error => {
          if (error.stdout && JSON.parse(error.stdout).error_code === "destination_exists")
            throw Error("destination_exists");
          throw error;
        });
        staging = undefined;
        const { sidechain_detectors, vocal_dry, ...routingPolicy } = manifest.routing_policy;
        return {
          outDir, manifestPath: join(outDir, manifest.manifest),
          deliverables: manifest.deliverables, vocalTrackIds: manifest.vocal_track_ids,
          files: manifest.files.map(({ sample_rate, true_peak_dbtp, ...file }) =>
            ({ ...file, sampleRate: sample_rate, truePeakDbtp: true_peak_dbtp })),
          limitDbtp: manifest.limit_dbtp, nonlinearSumCaveat: manifest.nonlinear_sum_caveat,
          routingPolicy: { ...routingPolicy, sidechainDetectors: sidechain_detectors, vocalDry: vocal_dry },
        };
      } catch (error) {
        throw classifyExportError(error, signal);
      } finally {
        const cleanup = await Promise.allSettled([staging, temporary].filter(path => path !== undefined)
          .map(path => rm(path, { recursive: true, force: true, maxRetries: 3 })));
        if (cleanup.some(result => result.status === "rejected")) console.warn("export_staging_cleanup_failed");
      }
    }
  }

  function exportFiles(format: ExportFormat, destination: string, start_bar: number, end_bar: number,
    trackIds?: string[], cancellation?: AbortSignal, jobId: string = randomUUID(), packageAudio: AudioPreset = "wav",
    grid: ScoreGrid = "1/16", printer?: (html: string, signal: AbortSignal) => Promise<Buffer>, master_trim_db?: number) {
    if (master_trim_db !== undefined && (!audioPresets.includes(format as AudioPreset) ||
        !Number.isFinite(master_trim_db) || master_trim_db < -120 || master_trim_db >= 0))
      return Promise.reject(Error("invalid_master_trim_db"));
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(jobId) || exportJobs.has(jobId))
      return Promise.reject(Error("invalid_export_job"));
    const abort = new AbortController();
    const signal = cancellation ? AbortSignal.any([abort.signal, cancellation]) : abort.signal;
    let sourceIdentity: string | undefined;
    async function deliver(): Promise<PublishedExport> {
      for (let attempt = 0; attempt < 3; attempt++) {
        const delivered = await exportJob(attempt);
        if (delivered) return delivered;
      }
      throw new ExportAudioError("export_meter_failed");
    }
    const work = deliver().finally(() => { exportJobs.delete(jobId); });
    exportJobs.set(jobId, { abort, work });
    return work;

    async function exportJob(attempt: number): Promise<PublishedExport | undefined> {
      const marker = join(exportCancelDir, jobId);
      const checkCancelled = () => { if (signal.aborted) throw classifyExportError(undefined, signal); };
      let temporary: string | undefined;
      let staging: string | undefined;
      let published = false;
      let renderDeadline: ReturnType<typeof setTimeout> | undefined;
      const handoff = format === "daw";
      const bundle = format === "package";
      const brief = format === "markdown" || bundle;
      const score = format === "musicxml" || format === "pdf" || bundle;
      const audio = bundle ? packageAudio : audioPresets.find(value => value === format);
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
        if (!scoreGrids.includes(grid) || (!score && !audio && !brief && !handoff && format !== "stems" && format !== "midi") ||
            (brief && track_ids) || !audioPresets.includes(packageAudio)) throw Error("invalid_export_options");
        const encoded = audio === "wav" ? undefined : audio;
        const ffmpeg = nativeAudioFFmpeg(resources);
        if (encoded) await probeExportEncoder(ffmpeg, encoded, signal);
        await mkdir(exportCancelDir, { recursive: true, mode: 0o700 });
        const artifacts = await runProject(async () => {
          checkCancelled();
          const before = await recoverRead(readSummary);
          const identity = JSON.stringify([before.session_id, before.revision, before.catalog_revision]);
          if (sourceIdentity && identity !== sourceIdentity) throw Error("stale_export_revision");
          sourceIdentity = identity;
          const bars = projectBars(before as ProjectExtent);
          const range = bundle ? { start_bar: 0, end_bar: Math.max(1, bars) } : args;
          const timeline = before.timeline;
          const seconds = (bar: number) => beatSeconds(timeline, barBeat(timeline, bar));
          const count = handoff || format === "stems"
            ? (track_ids?.length ?? before.tracks.length) + new Set(before.mix_buses?.sends?.map((v: { bus_id: string }) => v.bus_id)).size
            : Number(!!audio);
          const estimate = count ? count * 8 * timeline.sample_rate * (seconds(range.end_bar) - seconds(range.start_bar)) : 0;
          await checkExportSpace(root, estimate);
          await checkExportSpace(destination, estimate);
          const meta = brief || encoded || score ? await readSongMeta(root) : {};
          // Schema 1.0 stores only IDs. Resolve its bindings against the same
          // catalog generation used by the render, inside the project queue.
          const legacyDigests = new Map<string, string>();
          if (bundle && before.schema_version === "1.0") {
            const assets = JSON.parse(await readFile(join(resources, "runtime-manifest.json"), "utf8")).assets;
            const gm = assets.find((asset: { name: string }) => asset.name === "FluidR3_GM.sf2");
            if (gm) legacyDigests.set(builtinGM, gm.sha256);
            if (before.tracks.some((t: Summary["tracks"][number]) => t.sound_binding && t.sound_binding.sound_id !== builtinGM)) {
              const catalog = await client.invokeMcpTool("music_sound", { action: "catalog", operation_id: randomUUID() });
              for (const resource of catalog.resources ?? [])
                if (resource.resource_digest) legacyDigests.set(resource.sound_id, resource.resource_digest);
            }
          }
          const prefix = ".tmp/export-" + jobId;
          temporary = await privateExportDirectory(prefix);
          signal.addEventListener("abort", cancelRender, { once: true });
          renderDeadline = setTimeout(() => abort.abort(new ExportAudioError("export_timeout")), 15 * 60_000);
          renderDeadline.unref();
          const routedMidi = handoff && track_ids && (before.mix_buses?.sends?.length || before.mix_buses?.sidechains?.length);
          async function render(action: string, input: Record<string, unknown>) {
            checkCancelled();
            // Formal exports have private artifacts and bypass the audition and delivery observers.
            const result = await unwrap(port.invoke({
              operation: "audition_render", operation_id: randomUUID(), expected_revision: before.revision,
              input: { action, session_id: before.session_id, export_job_id: jobId,
                ...(track_ids === undefined || action === "export_midi" && routedMidi ? {} : { track_ids }), ...input },
              deadline: Date.now() + 17 * 60_000,
            }));
            checkCancelled();
            if (result.revision !== before.revision) throw Error("stale_export_revision");
            return result;
          }
          const stems = handoff || format === "stems"
            ? await render("export_all_stems", { directory: prefix + "/stems", ...args }) : undefined;
          const midi = bundle || handoff || format === "midi"
            ? await render("export_midi", { artifact: prefix + "/project.mid", ...(handoff ? args : {}) }) : undefined;
          const trim = master_trim_db === undefined ? {} : { master_trim_db };
          // Always certify the native txn_commit extent. Preserve an explicit
          // bar selection, including silence after the last note in a bar.
          const full = audio || stems
            ? await render("export_wav", { artifact: prefix + "/mix.wav", ...trim,
                ...(bundle && { project_snapshot: true }) })
            : undefined;
          const fullPeak = full && renderPeak(full, full.engine?.content_samples);
          const sameWindow = bundle || range.start_bar === 0 && Number.isSafeInteger(range.end_bar) && range.end_bar > 0 &&
            Math.round(seconds(range.end_bar) * timeline.sample_rate) === full?.engine?.content_samples;
          const mixFile = sameWindow ? "mix.wav" : "selection.wav";
          const wav = !audio ? undefined : sameWindow ? full
            : await render("export_wav", { artifact: prefix + "/" + mixFile, ...range, ...trim });
          const sourcePeak = sameWindow ? fullPeak : wav && renderPeak(wav, wav.engine?.content_samples);
          const parts = score ? await scoreParts(before as Summary & { session_id: string }, track_ids, range,
            input => client.invokeMcpTool("music_inspect", input, signal), signal) : undefined;
          const after = await readSummary();
          if (before.revision !== after.revision || before.session_id !== after.session_id || before.catalog_revision !== after.catalog_revision)
            throw Error("导出期间工程已更新，请重新导出。");
          if (full && !track_ids && master_trim_db === undefined)
            rememberMaster(before, full.engine.ebu_r128);
          const scoreMemory = parts && memory.snapshot();
          const tonality = scoreMemory && { key: scoreMemory.key, mode: scoreMemory.mode,
            key_unspecified: scoreMemory.key_unspecified };
          return { before, stems, midi, routedMidi, wav, mixFile, fullPeak, sourcePeak, meta, legacyDigests, master: fullMaster,
            parts, range, sections: scoreMemory?.sections ?? [], tonality };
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
        const files: { source: string; filename: string; frames?: number; tail_samples?: number;
          source_true_peak_dbtp?: number }[] = [];
        async function collect(rows: Record<string, any>[], returns: boolean) {
          const manifest = [];
          for (const [index, row] of rows.entries()) {
            const { track_id, track_name, bus_id, start_samples, frames, tail_samples, padding_samples } = row;
            const filename = returns ? `Return-${String(index + 1).padStart(2, "0")}.wav` : stemFileName(index, track_name);
            const content = stems!.range.end_samples - stems!.range.start_samples;
            files.push({ source: await artifactPath(row.workspace_artifact), filename, frames, tail_samples,
              source_true_peak_dbtp: renderPeak(row, content, padding_samples, before.schema_version === "1.0") });
            manifest.push({ filename, ...(returns ? { bus_id } : { track_id, track_name }),
              start_samples, frames, tail_samples, padding_samples });
          }
          return manifest;
        }
        const tracks = await collect(stems?.stems ?? [], false);
        const returns = await collect(stems?.returns ?? [], true);
        if (midi) {
          const source = await artifactPath(midi.workspace_artifact, "project.mid");
          if (artifacts.routedMidi && track_ids) await selectHandoffMidi(source, before.tracks, track_ids);
          files.push({ source, filename: "工程.mid" });
        }
        if (wav) files.push({ source: await artifactPath(wav.workspace_artifact, artifacts.mixFile), filename: "混音." + audio,
          frames: wav.frames, tail_samples: wav.engine.tail_samples, source_true_peak_dbtp: artifacts.sourcePeak });
        let bytes = 0;
        for (const file of files) bytes += (await stat(file.source)).size;
        await checkExportSpace(destination, bytes);
        checkCancelled();
        staging = await mkdtemp(join(destination, ".master-export-"));
        const output = join(staging, "ready");
        await mkdir(output, { mode: 0o700 });
        const rate = before.timeline.sample_rate;
        const measurements = [];
        let headroom: ReturnType<typeof masterHeadroom> = {};
        let maximum = artifacts.fullPeak;
        for (const file of files) {
          checkCancelled();
          const target = join(output, file.filename);
          if (encoded && file.filename === "混音." + encoded) {
            await encodeExportAudio(ffmpeg, file.source, target, signal, encoded,
              before.timeline.sample_rate, before.name, artifacts.meta);
            if (!(await stat(target)).size) throw new ExportAudioError("export_encode_failed");
          } else await copyFile(file.source, target, constants.COPYFILE_EXCL);
          if (file.frames === undefined) continue; // MIDI
          const peak = await stagedPeak(target, file.frames, rate, ffmpeg, encoded, signal);
          if (!Number.isFinite(peak)) rejectPeak("non_finite_audio");
          if (maximum === undefined) rejectPeak("missing_true_peak");
          maximum = Math.max(maximum, file.source_true_peak_dbtp ?? peak, peak);
          if (wav) headroom = masterHeadroom(peak);
          measurements.push({ filename: file.filename, source_frames: file.frames, tail_samples: file.tail_samples,
            source_true_peak_dbtp: file.source_true_peak_dbtp ?? peak, true_peak_dbtp: peak });
        }
        let peak_gate: PeakGate | undefined;
        if (wav || stems) {
          if (!measurements.length || maximum === undefined || !Number.isFinite(maximum)) rejectPeak("missing_true_peak");
          if (maximum >= PEAK_LIMIT_DBTP) {
            // Only an explicitly requested safe copy may retry, always from the original.
            if (master_trim_db !== undefined && attempt < 2 && master_trim_db - maximum - 0.5 >= -120) {
              master_trim_db -= maximum + 0.5;
              return;
            }
            rejectPeak("true_peak_exceeded", maximum);
          }
          peak_gate = { reason: "passed", true_peak_dbtp: maximum, limit_dbtp: PEAK_LIMIT_DBTP,
            tail_truncated: false, non_finite: false };
          await writeFile(join(output, "manifest.json"), JSON.stringify({
            schema_version: 1, revision: before.revision, format, sample_rate: rate,
            render_tail_mode: "natural_tail", master_trim_db, full_true_peak_dbtp: artifacts.fullPeak,
            peak_gate, files: measurements,
          }, null, 2) + "\n", { flag: "wx", signal });
        }
        if (handoff) await writeFile(join(output, "交接清单.json"), JSON.stringify({
          schema_version: 1, midi: "工程.mid", sample_rate: before.timeline.sample_rate, origin_samples: 0,
          source_range: { ...args, start_samples: stems!.range.start_samples,
            end_samples: stems!.range.end_samples, revision: before.revision },
          stems: tracks, returns,
          note: "所有分轨从 0 对齐。Return 为实际总线输出，含效果和推子，可能混入干声。分轨求和不保证复现非线性 Master 总线处理。",
        }, null, 2) + "\n", { flag: "wx" });
        let count = files.length + Number(handoff) + Number(!!peak_gate);
        if (brief) {
          await writeFile(join(output, "歌曲简介.md"),
            songMarkdown(before as Summary & { session_id: string }, artifacts.meta, artifacts.master), { flag: "wx" });
          count++;
        }
        if (bundle) count += await stagePortableProject(
          engineBinary, root, directory, staging, output, signal, artifacts.legacyDigests,
        );
        checkCancelled();
        if (artifacts.parts) {
          const xml = musicXML(before as Summary, artifacts.parts, artifacts.meta, artifacts.sections, artifacts.range, grid, artifacts.tonality);
          if (format !== "pdf") {
            await writeFile(join(output, "曲谱.musicxml"), xml, { flag: "wx", signal });
            count++;
          }
          if (format !== "musicxml") {
            if (!printer) throw Error("PDF 曲谱需要 Electron 主进程打印。");
            checkCancelled();
            const pdf = await printer(scorePages(xml), signal);
            await writeFile(join(output, "曲谱.pdf"), pdf, { flag: "wx", signal });
            count++;
          }
        }
        checkCancelled();
        const folder = (master_trim_db !== undefined ? "Master Music 安全副本-" : handoff ? "Master Music 交接-" : bundle ? "Master Music 作品-" : "Master Music 导出-") + randomUUID().slice(0, 12);
        const mix = wav && (track_ids !== undefined || encoded) && typeof wav.effective_track_count === "number" &&
          typeof wav.non_silent === "boolean" ? { effectiveTrackCount: wav.effective_track_count, nonSilent: wav.non_silent } : undefined;
        await rename(output, join(destination, folder));
        published = true;
        return { folder, count, ...headroom, ...(peak_gate && { peak_gate, manifest: "manifest.json" }),
          ...(master_trim_db !== undefined && { master_trim_db }), ...(mix ? { mix } : {}),
          ...(encoded === "mp3" && rate > 48000 && { resample: { from: rate, to: 48000 } }) };
      } catch (error) {
        if (!signal.aborted && error instanceof Error && ["non_finite_audio", "tail_truncated"].includes(error.message))
          rejectPeak(error.message);
        throw classifyExportError(error, signal);
      } finally {
        clearTimeout(renderDeadline);
        signal.removeEventListener("abort", cancelRender);
        const cleanup = await Promise.allSettled([
          staging ? rm(staging, { recursive: true, force: true, maxRetries: 3 }) : undefined,
          temporary ? rm(temporary, { recursive: true, force: true, maxRetries: 3 }) : undefined,
          rm(marker, { force: true }),
        ]);
        // A cleanup failure cannot turn a completed atomic rename into a
        // rejected export. Preserve the original failure on preflight errors.
        if (cleanup.some(result => result.status === "rejected"))
          console.warn(published ? "export_cleanup_failed" : "export_staging_cleanup_failed");
      }
    }
  }
  const cache = new Map<string, { bytes: PreviewAudio; meter?: MasterReading }>();
  function invalidateSounds() {
    clearCatalogReads();
    cancelPreview();
    clearPreviews();
    bassPreview = undefined;
  }
  function clearPreviews() {
    for (const { bytes } of cache.values()) releaseAudio(bytes);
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
  async function backingPreview({ startBar = 0, endBar, muteTrackIds = [] }: BackingPreviewOptions) {
    const state = await summary();
    const tracks = state.tracks as Summary["tracks"];
    const timeline = state.timeline as Summary["timeline"];
    const sampleRate = timeline.sample_rate;
    const end = endBar ?? (projectBars(state as ProjectExtent) || 4);
    if (end <= startBar) throw Error("recording_invalid_args");
    const boundary = (bar: number) => Math.round(beatSeconds(timeline, barBeat(timeline, bar)) * sampleRate);
    const last = boundary(end), frames = last - boundary(startBar);
    if (!Number.isSafeInteger(frames) || frames < 1 || last > sampleRate * 3600)
      throw Error("recording_invalid_args");
    const muted = new Set(muteTrackIds);
    const selected = tracks.map(t => t.track_id).filter(id => !muted.has(id));
    if (selected.length + muted.size !== tracks.length) throw Error("track_missing");
    if (!selected.length) {
      // Empty projects and vocal-only punch-ins still need a clock. The engine
      // rejects empty selections, so provide a sparse silent PCM16 WAV locally.
      const file = join(previewDir, randomUUID() + ".wav");
      const handle = await open(file, "wx+", 0o600);
      try {
        await handle.writeFile(monoWaveHeader(sampleRate, frames));
        await handle.truncate(44 + frames * 2);
        await rm(file);
        return { bytes: new PreviewFile(handle, 44 + frames * 2), sampleRate, durationSec: frames / sampleRate };
      } catch (error) {
        await handle.close();
        await rm(file, { force: true });
        throw error;
      }
    }
    const { bytes } = await renderPreview(startBar, end, undefined, undefined, undefined,
      { revision: state.revision, selected: muted.size ? selected : undefined });
    if (bytes instanceof PreviewFile) bytes.retain();
    return { bytes, sampleRate, durationSec: frames / sampleRate };
  }

  async function renderPreview(start_bar = 0, end_bar = 4, track_id?: string, signal?: AbortSignal, listenEnd?: number,
    backing?: { revision: number; selected?: string[] }) {
    signal?.throwIfAborted();
    if (rendering) throw Error("preview_busy");
    rmSync(cancelFile, { force: true });
    rendering = true;
    cancelled = false;
    signal?.addEventListener("abort", cancelPreview, { once: true });
    try {
      const previewState = await summary();
      const { revision, tracks, catalog_revision } = previewState;
      if (backing && backing.revision !== revision) throw Error("stale_expected_revision");
      if ((tracks as Summary["tracks"]).some(t => t.missing_dependency &&
          (!backing?.selected || backing.selected.includes(t.track_id)) && (track_id ? t.track_id === track_id : !t.mix.mute &&
          (!tracks.some((row: Summary["tracks"][number]) => row.mix.solo) || t.mix.solo)))) {
        clearPreviews();
        throw Error("missing_dependency");
      }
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
      const key = JSON.stringify([start_bar, end_bar, track_id ?? "master", catalog_revision, listenEnd, backing]);
      if (cancelled) throw Error("render_cancelled");
      const cached = cache.get(key);
      if (cached) return { revision, ...cached };
      const { workspace_artifact, engine } = listenEnd!==undefined ? await runProject(async()=>{
        signal?.throwIfAborted();
        const result=await client.invokeMcpTool("music_audition_render",{
          action:"export_wav", artifact:"artifacts/desktop-preview.wav", start_seconds:0, end_seconds:listenEnd,
          expected_revision:revision, operation_id:randomUUID(),
        },signal,180000);
        if(result.error_code) throw Error(result.error_code);
        return result;
      }) : await call(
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
          ...(backing && { tail_seconds: 0 }),
          ...(backing?.selected && { track_ids: backing.selected }),
        },
        revision,
      );
      if (cancelled) throw Error("render_cancelled");
      const bytes = await previewAudio(workspace_artifact);
      try {
        const fresh = await summary();
        if (fresh.revision !== revision || fresh.catalog_revision !== catalog_revision)
          throw Error("工程或音源已修改，请重新渲染");
        if (cancelled) throw Error("render_cancelled");
      } catch (error) {
        releaseAudio(bytes);
        throw error;
      }
      if (cache.size >= 4) {
        const oldest = cache.keys().next().value!;
        releaseAudio(cache.get(oldest)!.bytes);
        cache.delete(oldest);
      }
      const reading = engine?.ebu_r128;
      const meter: MasterReading | undefined = reading ? {
        integrated_lufs: reading.integrated_lufs,
        lra_lu: reading.lra_lu,
        true_peak_dbtp: reading.true_peak_dbtp,
        ...(Number.isFinite(engine.suggested_master_trim_db) && { suggested_master_trim_db: engine.suggested_master_trim_db }),
        ...(engine.gr_stats && { gr_stats: engine.gr_stats }),
      } : undefined;
      if (!backing && !track_id && !engine?.tail_truncated && (listenEnd === undefined
        ? start_bar === 0 && end_bar === projectBars(previewState as ProjectExtent)
        : listenEnd === listenDuration(previewState as ProjectExtent))) rememberMaster(previewState, meter);
      cache.set(key, { bytes, meter });
      return { revision, bytes, meter };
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
  async function recordingDirectory() {
    const media = join(root, "media"), staging = join(media, ".vocal-capture");
    for (const dir of [media, staging]) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) throw Error("recording_io_error");
    }
    return staging;
  }

  async function sweepRecordings() {
    const media = join(root, "media");
    for (const dir of [media, join(media, ".vocal-capture")]) {
      const info = await lstat(dir).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!info?.isDirectory() || await realpath(dir) !== dir) return;
      for (const file of await readdir(dir, { withFileTypes: true })) {
        if (!file.isFile()) continue;
        if (file.name.endsWith(".part") || (dir !== media && file.name.startsWith(vocalFilePrefix + "-") &&
            file.name.endsWith(".wav"))) await rm(join(dir, file.name), { force: true });
      }
    }
  }

  // No task path or renderer-provided media reference enters this path. The
  // only transition into durable media is a same-filesystem rename, never a copy.
  async function commitRecording(input: VocalTakeCommitRequest, fileName: string,
    take: Pick<VocalCaptureFinishedTake, "sha256" | "frames" | "sampleRate">, signal: AbortSignal) {
    if (agentCall.getStore() || !fileName.startsWith(vocalFilePrefix + "-") ||
        !/^[a-f0-9-]{36}\.wav$/.test(fileName)) throw Error("recording_forbidden");
    const state = await summary();
    const revision = input.expectedRevision;
    if (state.revision !== revision) throw Error("stale_expected_revision");
    if (!(state.tracks as Summary["tracks"]).some(t => t.track_id === input.trackId && t.kind === "audio"))
      throw Error("track_missing");
    if (!state.audio_stream_v1 || state.schema_version !== "2.0") throw Error("audio_stream_v1_unavailable");
    const timeline = state.timeline as Summary["timeline"];
    const start = input.startSample ?? Math.round(beatSeconds(timeline, input.startBeat!) * timeline.sample_rate);
    const rawPosition = start - (input.latencySamples ?? 0);
    if (!Number.isSafeInteger(rawPosition)) throw Error("invalid_audio_position");
    // Match the engine's nearest-frame resampling using the writer's trusted take metadata.
    const takeProjectFrames = Math.round(take.frames * timeline.sample_rate / take.sampleRate);
    if (!Number.isSafeInteger(takeProjectFrames) || takeProjectFrames < 1) throw Error("recording_empty");
    const position_samples = Math.max(0, rawPosition);
    const sourceOffsetSamples = rawPosition < 0 ? Math.min(-rawPosition, takeProjectFrames - 1) : 0;
    signal.throwIfAborted();
    const staged = join(await recordingDirectory(), fileName);
    const ref = "media/" + fileName, destination = join(root, ref);
    const file = await open(staged, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 512 * 1024 ** 2 ||
          await realpath(staged) !== staged || existsSync(destination)) throw Error("recording_invalid_take");
      const hash = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk);
      if (hash.digest("hex") !== take.sha256) throw Error("recording_invalid_take");
    } finally { await file.close(); }
    signal.throwIfAborted();
    await rename(staged, destination);
    let submitted = false, committed = false;
    try {
      signal.throwIfAborted();
      submitted = true;
      const result = await recordingImport.run({ ref, sourceOffsetSamples }, () => importStagedAudio(ref, { track_id: input.trackId },
        position_samples, revision, true));
      committed = true;
      await recordEdit(result.revision, "录音入轨", result.undo_track_id ?? result.track_id);
      return result;
    } catch (error) {
      // A lost receipt or post-commit failure must never make committed audio disposable.
      if (committed || submitted && !knownImportRejection(error))
        throw Object.assign(Error("recording_commit_uncertain"), { uncertain: true });
      await rename(destination, staged);
      throw error;
    }
  }

  function knownImportRejection(error: unknown) {
    return ["audio_channels_unsupported", "audio_budget_exceeded", "audio_import_failed", "audio_stream_v1_unavailable",
      "audio_missing", "track_missing", "invalid_audio_position", "invalid_audio_offset", "history_budget_exceeded", "json_budget_exceeded",
      "locked_scope", "locked_scope_violation", "stale_expected_revision"].includes((error as Error).message);
  }

  async function importStagedAudio(ref: string, target: { track_id: string } | { name: string },
    position_samples: number, revision: number, longMedia: boolean) {
    const result = await longMediaImport.run(longMedia, () => call(
      "music_arrange", { action: "import_audio", ...target, media_ref: ref, position_samples }, revision,
    )) as ImportedSample;
    if (!Number.isSafeInteger(result.revision) || result.revision <= revision) throw Error("unconfirmed_revision");
    return result;
  }

  async function importAudio(
    track_id: string | null,
    authorizedFile: string,
    position: number,
    revision: number,
    signal = new AbortController().signal,
    inBeats = false,
    options?: SampleImportOptions,
  ): Promise<ImportedSample> {
    const ext = extname(authorizedFile);
    const state = await summary();
    if (state.revision !== revision) throw Error("stale_expected_revision");
    const longMedia = options?.longMedia === true;
    if (longMedia && (state.audio_stream_v1 !== true || state.schema_version !== "2.0")) throw Error("audio_stream_v1_unavailable");
    const timeline = state.timeline as Summary["timeline"];
    const position_samples = inBeats
      ? Math.round(beatSeconds(timeline, position) * timeline.sample_rate)
      : position;
    // The staging function accepts these same arguments with optional import options.
    const stage: (root: string, resources: string, engine: string, source: string,
      signal: AbortSignal, options?: SampleImportOptions) => ReturnType<typeof stageSample> = stageSample;
    const ref = await stage(root, resources, engineBinary, authorizedFile, signal, options);
    const name =
      Array.from(basename(authorizedFile).slice(0, -ext.length))
        .slice(0, 80)
        .join("")
        .trim() || "采样";
    const target = track_id === null ? { name } : { track_id };
    let submitted = false;
    try {
      signal.throwIfAborted();
      await checkOutboundAudioFile(join(root, ref));
      signal.throwIfAborted();
      submitted = true;
      const result = await importStagedAudio(ref, target, position_samples, revision, longMedia);
      await recordEdit(result.revision, `importAudio: ${basename(authorizedFile)} at sample ${position_samples}`,
        result.undo_track_id ?? result.track_id);
      return result;
    } catch (error) {
      // A transport or post-commit failure may leave the project referencing this file.
      if (submitted && !knownImportRejection(error))
        throw Object.assign(Error("提交结果不明，已停止导入并保留素材，请重新打开工程核对。"), { uncertain: true });
      await rm(join(root, ref), { force: true });
      throw error;
    }
  }
  async function discardMidi(ref?: string) {
    if (!midiDraft || (ref !== undefined && ref !== midiDraft.source.staged_ref)) return;
    await midiStaging.discard(midiDraft.source);
    midiDraft = undefined;
  }
  async function previewMidi(ref: string, options?: MidiPreviewOptions): Promise<MidiImportPreview | null> {
    const draft = midiDraft;
    if (!draft || ref !== draft.source.staged_ref || draft.unresolved) throw Error("midi_draft_expired");
    draft.preview = undefined;
    if (options?.track_indexes.length === 0) return null;
    const input = { action: "preview_midi", ...draft.source, ...options };
    const preview = async (params: typeof input) => await call("music_arrange", params) as MidiImportPreview;
    try {
      draft.preview = await preview(input);
    } catch (error) {
      if (options?.timeline_policy === "apply" && (error as Error).message === "midi_nonempty_project_requires_keep") {
        draft.preview = await preview({ ...input, timeline_policy: "keep" });
      } else if (!options && (error as Error).message === "midi_project_track_limit") {
        // A file may contain more tracks than the project can accept at once.
        const midi = parseMidiBuffer(await midiStaging.read(draft.source));
        const first = midi.tracks.find(track => track.note_count || track.cc_count || track.pitch_bend_count);
        if (!first) throw error;
        draft.preview = await preview({ ...input, track_indexes: [first.logical_track] });
      } else throw error;
    }
    return draft.preview;
  }
  async function stageMidi(file: string): Promise<MidiImportDraft> {
    await discardMidi();
    const source = await midiStaging.stageFile(file);
    midiDraft = { source };
    try {
      const preview = await previewMidi(source.staged_ref);
      return { name: basename(file), preview: preview! };
    } catch (error) {
      await discardMidi(source.staged_ref).catch(() => {});
      throw error;
    }
  }
  async function commitMidi(ref: string, token: string): Promise<MidiImportResult> {
    const draft = midiDraft;
    const preview = draft?.preview;
    if (!draft || !preview || ref !== draft.source.staged_ref || token !== preview.preview_id) throw Error("midi_preview_expired");
    draft.preview = undefined;
    const { preview_id, expected_revision, track_indexes, timeline_policy, trim_leading_silence } = preview;
    const import_id = randomUUID();
    const input = { action: "import_midi", ...draft.source, preview_id, expected_revision,
      track_indexes, timeline_policy, trim_leading_silence, import_id };
    const receipt = await runProject(async (): Promise<MidiImportResult> => {
      await transactions.beforeManualWrite();
      const result = await session.invoke("music_arrange", import_id, input, expected_revision);
      let body = result.result as Record<string, any>;
      const transportLost = result.status === "uncertain" &&
        (result.error_code === "timeout" && /MCP request deadline exceeded/.test(String(body?.error)) ||
          result.error_code === "write_outcome_uncertain" && lostSession(body?.error));
      if (transportLost) {
        // Preserve the original preview, selection and ID. Batch 5 checks its
        // durable receipt before consulting the preview or the staged source.
        if (lostSession(body?.error)) reconnectNeeded = true;
        const session_id = reconnectNeeded ? undefined : preview.session_id;
        const send = () => client.invokeMcpTool("music_arrange", {
          ...input, operation_id: import_id, ...(session_id ? { session_id } : {}),
        }, undefined, 75_000, true);
        body = await (reconnectNeeded ? recoverRead(send) : send()).catch(() => ({}));
      }
      if (body?.status === "uncertain") await freezeWrites();
      if (body?.import_id === import_id && body.source_revision === expected_revision) return body as MidiImportResult;
      if (transportLost || result.status === "uncertain" || result.status === "partial_failure")
        return { status: "uncertain", import_id, source_revision: expected_revision, revision: expected_revision, track_ids: [] };
      throw Error(result.error_code ?? "midi_import_receipt_invalid");
    });
    if (receipt.status === "succeeded") {
      await discardMidi(ref).catch(() => {});
      // Both the ordinary write and a reconciled replay refresh the shared
      // workbench summary and the pending manual-edit record.
      const state = await summary().catch(() => undefined);
      if (state) await workbench?.observe("music_inspect", { view: "summary" }, {
        status: "succeeded", result: state, revision: state.revision,
      });
      await recordEdit(state?.revision ?? receipt.revision, `导入 MIDI · ${receipt.track_ids.length} 轨`).catch(() => {});
    } else if (receipt.status === "uncertain" || receipt.status === "partial") {
      draft.unresolved = true;
    }
    return receipt;
  }
  // A render strips RIFF metadata and may route vocals through sends or sidechains.
  // Fail closed on the confirmed project head before either native listening flow.
  async function checkOutboundProject(state: Record<string, any>) {
    const disk = JSON.parse(await readFile(join(projectDirectory(), "project.mproj.json"), "utf8"));
    if (disk.session_id !== nativeSession || disk.revision !== state.engine_revision ||
        head.project_revision !== state.revision) throw Error("stale_expected_revision");
    const seen = new Set<string>();
    for (const track of disk.tracks) {
      for (const region of track.audio_regions ?? []) {
        if (region.source.startsWith(vocalFilePrefix + "-")) throw new AudioError("raw_recording_outbound_blocked");
        const file = resolve(projectDirectory(), region.source_path);
        if (!seen.has(file)) await checkOutboundAudioFile(file);
        seen.add(file);
      }
    }
  }

  function checkChatText(text: string) {
    if (text.includes(vocalFilePrefix + "-") || /\.vocal-capture|master-media:\/\/preview\/|data:audio\/|UklGR[A-Za-z0-9+/]{6}XQVZF/i.test(text))
      throw new AudioError("raw_recording_outbound_blocked");
  }

  async function reference(file: string) {
    const ext = extname(file).toLowerCase();
    const info = await stat(file);
    if (!info.isFile() || info.size > 256 * 1024 * 1024 ||
        !Object.hasOwn(referenceAudioTypes, ext)) throw Error("无效参考音频");
    const name = randomUUID() + ext;
    await mkdir(join(root, "references"), { recursive: true, mode: 0o700 });
    await checkOutboundAudioFile(file);
    confirmedAction.getStore()?.check();
    const target = join(root, "references", name);
    await copyFile(file, target, constants.COPYFILE_EXCL);
    try {
      await checkOutboundAudioFile(target);
      confirmedAction.getStore()?.check();
    }
    catch (error) {
      await rm(target, { force: true });
      throw error;
    }
    return referencePrefix + name;
  }
  async function readReferenceSource(ref: string, name: string, segment?: ReferenceRange): Promise<ReferenceSource> {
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
    return { summary, fileName: basename(ref), sha256: entry.sha256, requestedRange: segment,
      facts: report.facts as Record<string, unknown> | undefined };
  }

  const associationFile = (bundleId: string) => join(root, "references", bundleId + ".source.json");
  async function saveSourceAssociation(bundleId: string, source: ReferenceSource) {
    if (!source.fileName) return;
    const { reading_key, range, duration_seconds, truncated } = source.summary;
    const association: ReferenceSourceAssociation = {
      schema_version: 1, file_name: source.fileName, sha256: source.sha256, reading_key, range,
      requested_range: source.requestedRange, duration_seconds, truncated,
    };
    await writeJsonAtomic(associationFile(bundleId), association);
  }

  async function recoverSourceAssociation(manifest: AudioReferenceBundle["manifest"]): Promise<ReferenceSourceAssociation | undefined> {
    const { bundle_id, source_sha256, analyzed_range_seconds, reading_key } = manifest;
    const file = associationFile(bundle_id);
    const info = await lstat(file).catch(() => undefined);
    if (info?.isFile() && info.nlink === 1 && info.size <= 4096 && await realpath(file).catch(() => undefined) === file) {
      const saved = await readJson(file).catch(() => undefined) as ReferenceSourceAssociation | undefined;
      if (saved?.schema_version === 1 && saved.sha256 === source_sha256 &&
          typeof saved.file_name === "string" && workspaceReferenceFile.test(saved.file_name) &&
          sameReferenceRange(saved.range, analyzed_range_seconds)) {
        const requested = saved.requested_range;
        if (requested && (!Number.isFinite(requested.start) || !Number.isFinite(requested.end) ||
            requested.start < 0 || requested.end <= requested.start)) delete saved.requested_range;
        return saved;
      }
    }
    // Pre-existing bundles may still have a workspace source in the bounded reading history.
    const entries = await audioReadings.list().catch(() => []);
    const candidates = entries.flatMap(entry => {
      const ref = entry.source_locator?.kind === "reference" ? entry.source_locator.reference_path : entry.source_ref;
      const fileName = ref.startsWith(referencePrefix) && ref.slice(referencePrefix.length);
      if (!fileName || !workspaceReferenceFile.test(fileName) || entry.sha256 !== source_sha256 ||
          !sameReferenceRange(entry.analyzed_range_seconds ?? entry.report.analyzed_range_seconds as ReferenceRange | undefined,
            analyzed_range_seconds)) return [];
      const { start, end } = entry.requested_range_seconds ?? {};
      const duration = entry.report.source_duration_seconds;
      return [{ entry, association: {
        schema_version: 1 as const, file_name: fileName, sha256: source_sha256, reading_key: entry.reading_key,
        range: analyzed_range_seconds,
        requested_range: typeof start === "number" && typeof end === "number" ? { start, end } : undefined,
        duration_seconds: typeof duration === "number" && Number.isFinite(duration) ? duration : undefined,
        truncated: entry.report.truncated === true,
      } }];
    });
    return (candidates.find(({ entry }) => entry.reading_key === reading_key) ?? candidates[0])?.association;
  }

  async function loadSavedReference(bundleId: string): Promise<ReferenceSource> {
    const { bundle } = await call("music_style", { action: "get_reference_bundle", bundle_id: bundleId }) as { bundle: ReferenceBundle };
    if (bundle.manifest.bundle_id !== bundleId) throw Error("reference_bundle_identity_mismatch");
    if (!("style" in bundle)) return midiReferenceSource(bundle);
    const { manifest, style } = bundle;
    const analysis = summarizeReferenceBundle(bundle);
    const association = await recoverSourceAssociation(manifest);
    const fileName = association?.file_name;
    const readingKey = association?.reading_key;
    const summary: ReferenceReading = {
      name: style.name,
      reference_id: fileName ? basename(fileName, extname(fileName)) : "",
      reading_key: typeof readingKey === "string" && readingKey.length <= 256 && readingKey.startsWith(manifest.source_sha256 + ":")
        ? readingKey : manifest.reading_key,
      range: manifest.analyzed_range_seconds,
      duration_seconds: Number.isFinite(association?.duration_seconds) ? association?.duration_seconds : undefined,
      segment: !!association?.requested_range || manifest.analyzed_range_seconds.start > 0,
      truncated: association?.truncated === true,
      calibration: analysis.calibration,
      saved: true,
      bundle: {
        ...analysis, bundle_id: bundleId, validity: manifest.validity,
        can_generate_skill: manifest.validity === "valid" && !!bundle.fact_profile &&
          hasReferenceHarmonyEvidence(bundle.skeleton.harmonic_evidence),
      },
    };
    return { summary, fileName, sha256: manifest.source_sha256, requestedRange: association?.requested_range };
  }

  async function openReferenceAudio(reference: string) {
    const source = referenceReading;
    if (!source || source.summary.reference_id !== reference) throw Error("参考曲已切换");
    if (!source.fileName || !workspaceReferenceFile.test(source.fileName)) throw Error("参考音频暂不可用");
    const file = join(root, "references", source.fileName);
    const contentType = referenceAudioTypes[extname(file)];
    if (!contentType || await realpath(file).catch(() => undefined) !== file) throw Error("参考原音副本暂不可用");
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 256 * 1024 * 1024) throw Error("无效参考音频");
      const hash = createHash("sha256");
      const buffer = Buffer.alloc(64 * 1024);
      for (let offset = 0; offset < info.size;) {
        const { bytesRead } = await handle.read(buffer, 0, Math.min(info.size - offset, buffer.length), offset);
        if (!bytesRead) throw Error("参考音频已变更");
        if (!offset) blockRawRecording(buffer.subarray(0, bytesRead));
        hash.update(buffer.subarray(0, bytesRead));
        offset += bytesRead;
      }
      if (hash.digest("hex") !== source.sha256 || (await handle.stat()).size !== info.size) throw Error("参考音频已变更");
      return { audio: new PreviewFile(handle, info.size), contentType };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
  async function mixerEdit(edit: MixerEdit, revision: number) {
    const state = await summary() as Summary;
    if (state.revision !== revision) throw Error("stale_expected_revision");
    const patch = mixerPatch(state, edit);
    const result = await call("music_mix", { action: "mix_composite", ...patch }, revision);
    const label = "effect" in edit ? edit.effect.effect_id : "gain_db" in edit ? edit.gain_db + " dB" : edit.action;
    await saveManualEdit(result, edit.id + " · " + label, edit.target === "track" ? edit.id : undefined);
  }

  async function learnNoiseProfile(input: LearnNoiseProfileRequest): Promise<LearnNoiseProfileResult> {
    if (!isLearnNoiseProfileRequest(input)) throw Error("invalid_noise_profile_window");
    const state = await summary() as Summary;
    if (state.revision !== input.expected_revision) throw Error("stale_expected_revision");
    if (!vocalFxAvailable(state)) throw Error("vocal_fx_v1_required");
    // Use the task's live MusicService session and its existing revision and lock binding.
    const result = await call("music_mix", {
      ...input, action: "audio_learn_noise_profile",
    }, input.expected_revision) as LearnNoiseProfileResult;
    if (!Number.isSafeInteger(result.revision) || result.revision <= input.expected_revision ||
        !Number.isSafeInteger(result.engine_revision)) throw Error("unconfirmed_revision");
    // Learning already persists the profile. Keep its revision current for the slot edit.
    await recordEdit(result.revision, "抓取底噪 · " + result.profile_id, input.track_id);
    return result;
  }

  async function measureMix(at: number, render: (name: string, input: Record<string, unknown>,
    expected_revision: number) => Promise<Record<string, any>>) {
    const prefix = [".tmp", "mix-preview-" + randomUUID()].join("/");
    const directory = await privateExportDirectory(prefix);
    try {
      const result = await render("music_audition_render", { action: "export_wav",
        artifact: prefix + "/mix.wav" }, at);
      const reading = result.engine?.ebu_r128;
      if (result.render_tail_mode !== "natural_tail" || !Number.isFinite(reading?.true_peak_dbtp))
        throw Error("全曲真峰值计量不可用");
      const audio = await previewAudio(relative(root, join(directory, "mix.wav")));
      const { integrated_lufs, lra_lu, true_peak_dbtp } = reading;
      return { audio, meter: { integrated_lufs: Number.isFinite(integrated_lufs) ? integrated_lufs : null,
        lra_lu, true_peak_dbtp, render_tail_mode: result.render_tail_mode,
        ...(Number.isFinite(result.engine.suggested_master_trim_db) && { suggested_master_trim_db: result.engine.suggested_master_trim_db }),
        ...(result.engine.gr_stats && { gr_stats: result.engine.gr_stats }) } };
    } finally {
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  async function refreshMix(revision: number, publish?: MixPublisher) {
    return transactions.runMix(new AbortController().signal, async () => {
      const project = await transactions.readMixer();
      if (project.error_code || project.revision !== revision) throw Error(project.error_code ?? "stale_expected_revision");
      const current = await measureMix(revision, (name, input, expected_revision) => runProject(async () => {
        const result = await client.invokeMcpTool(name, { ...input, expected_revision, operation_id: randomUUID() }, undefined, 130000);
        if (result.error_code || result.revision !== expected_revision) throw Error(result.error_code ?? "stale_expected_revision");
        return result;
      }));
      return listening.refresh(project as Summary, current, publish);
    });
  }
  async function optimizeMix(config: ChatConfig, note: string, revision: number, cancel: AbortSignal,
    publish?: MixPublisher, options: MixOptions = {}): Promise<MixResult> {
    checkChatText(note);
    const budget = new ExecutionBudgetTracker().start();
    const deadline = Date.now() + budget.caps.wall;
    const signal = AbortSignal.any([cancel, budget.signal]);
    const start = generation;
    // The desktop owns only its private destination. Integration cleans up
    // the original render and cancellation marker even on lost replies.
    let baseline: Awaited<ReturnType<typeof measureMix>> | undefined;
    function render(name: string, input: Record<string, unknown>, expected_revision: number) {
      return runProject(async () => {
        signal.throwIfAborted();
        if (generation !== start || head.project_revision !== expected_revision) throw Error("stale_expected_revision");
        try {
          const result = await client.invokeMcpTool(name, { ...input, expected_revision, operation_id: randomUUID() },
            signal, Math.max(1, deadline - Date.now()));
          signal.throwIfAborted();
          if (result.error_code) throw Error(result.error_code);
          if (result.revision !== expected_revision) throw Error("stale_expected_revision");
          return result;
        } catch (error) {
          // The MCP cancellation notification precedes this queued read. Allow
          // the remote finally to settle before returning to the editor.
          if (signal.aborted || String(error).includes("deadline exceeded"))
            await client.invokeMcpTool("music_inspect", { view: "summary", include_notes: false,
              operation_id: randomUUID() }, undefined, 5000).catch(() => {});
          throw signal.reason ?? error;
        }
      });
    }
    return transactions.runMix(signal, async () => {
      signal.throwIfAborted();
      const initial = await transactions.readMixer();
      if (initial.error_code) throw Error(initial.error_code);
      const project = initial as Summary;
      const block = refineBlock(project);
      if (block) throw Error(block);
      function check() {
        budget.check();
        signal.throwIfAborted();
        if (start !== generation || initial.revision !== revision || head.project_revision !== revision ||
            head.engine_revision !== initial.engine_revision) throw Error("stale_expected_revision");
      }
      check();
      const { targetTrackIds, referenceTrack } = options;
      if (targetTrackIds !== undefined && (!Array.isArray(targetTrackIds) || !targetTrackIds.length ||
          new Set(targetTrackIds).size !== targetTrackIds.length ||
          targetTrackIds.some(id => !project.tracks.some(t => t.track_id === id)))) throw Error("invalid_target_tracks");
      const selectedReference = referenceTrack ? referenceReading : undefined;
      const reference = selectedReference?.summary;
      if (referenceTrack !== undefined && (!referenceTrack || !reference ||
          ![reference.reference_id, reference.reading_key, reference.bundle?.bundle_id].includes(referenceTrack)))
        throw Error("invalid_reference_track");
      const original = mixerSnapshot(project);
      const audit = await render("music_analyze", { mode: "stem_audit", session_id: initial.session_id,
        start_bar: 0, end_bar: Math.max(1, projectBars(initial as ProjectExtent)) }, revision);
      check();
      baseline = await measureMix(revision, render);
      const before = baseline.meter;
      check();
      const live = memory.snapshot();
      const locks = groupLocks(live, live);
      const locked_track_ids = project.tracks.map(t => t.track_id).filter(id => locks.includes("all") || locks.includes(id));
      const evidence = objectiveAudit(audit, project.tracks, locked_track_ids, project.schema_version === "2.0"
        ? { ...project.mix_buses, returns: mixerReturns(project) } : null);
      const state = mixContext(project, original, locked_track_ids, reference, selectedReference?.facts, targetTrackIds);
      const intent = (note.trim().slice(0, 500) || "按当前编配平衡各轨") +
        (targetTrackIds ? "。优先调整选中音轨 target_track_ids " + JSON.stringify(targetTrackIds) : "") +
        (referenceTrack ? "。以现有参考曲 " + JSON.stringify(reference!.name.slice(0, 96)) + " 的 reference_audio 为听感目标" : "");
      const text = "让 AI 混音优化。方向：" + intent +
        (project.schema_version === "1.0" ? "。旧版不支持输入 Trim、发送、返回、M/S、饱和及扩展 EQ 参数。" : "") +
        "\n原版全尾音计量 " + JSON.stringify({ ...before, gr_stats: undefined }) +
        "\n客观预审计 stem_audit " + JSON.stringify(evidence);
      check();
      const { txn_id } = await transactions.api.beginCandidate();
      let draft;
      try {
        check();
        const reason = await refineWithAgent(root, resources, runtime, config, state,
          { invariants: "", lockedScopes: locked_track_ids }, text, signal, (name, args, sig) => {
            check();
            return transactions.api.candidateCall(txn_id, name, args, sig).then(agentReply);
          }, note, true);
        check();
        const { mixer, candidate_revision } = await transactions.stagedMix(txn_id);
        const diff = mixChanges(original, mixer);
        const no_op = !diff.changes.length;
        const result = { revision, no_op, ...diff, ...mixReason(diff.changes, no_op, reason),
          locked_track_ids, limitations: state.limitations };
        if (no_op) {
          await transactions.api.abortCandidate(txn_id);
          return { ...result, state: "UNCHANGED" as const, before, after: before,
            alignment: mixAlignment(before.integrated_lufs, before.integrated_lufs),
            categories: mixCategories([], before, before) };
        }
        draft = { project, intent, txn_id, candidate_revision, result };
      } catch (error) {
        await transactions.api.abortCandidate(txn_id).catch(() => {});
        if (transactions.mixFrozen() || memory.snapshot().recovery_required) throw Error("recovery_required");
        throw signal.reason ?? error;
      }
      // A failed or cancelled preview retains the draft for retry or discard.
      const take = baseline;
      baseline = undefined;
      return listening.start(draft, take, publish);
    }).finally(() => {
      if (baseline) releaseAudio(baseline.audio);
      budget.dispose();
    });
  }
  async function listenRefine(
    audio: NativeAudio,
    config: AudioConnection,
    options: RefineOptions,
    auto: boolean,
    run: string,
    signal: AbortSignal,
    report: (phase: Phase) => void,
    current: () => Promise<number>,
  ) {
    const { revision, targetEndpoint, consent, note } = options;
    checkChatText(note ?? "");
    const rounds = roundLimit(auto, options.rounds);
    const startGeneration = generation;
    let candidate: string | undefined;
    let phase: Phase = "render";
    let phaseStarted = Date.now();
    function record(stage: Phase, status: string) {
      ledger.record(run, stage, stage, run + "/" + stage, {
        stage,
        status,
        duration_ms: status === "started" ? undefined : Date.now() - phaseStarted,
        project_revision_before: revision,
        project_revision_after: head.project_revision,
        engine_revision_after: head.engine_revision,
      });
    }
    function step(next: Phase) {
      signal.throwIfAborted();
      if (next !== phase) record(phase, "succeeded");
      phase = next;
      phaseStarted = Date.now();
      record(next, "started");
      report(next);
    }
    function check() {
      signal.throwIfAborted();
      const status = audio.status(config);
      if (!status.verified || consent !== true || status.endpointKey !== targetEndpoint) throw Error("invalid_grant");
      if (startGeneration !== generation || head.project_revision !== revision) throw Error("stale_expected_revision");
    }
    const cancelled = () => record("cancel", "aborted");
    signal.addEventListener("abort", cancelled, { once: true });
    try {
      step("render");
      const initial = await summary();
      check();
      await checkOutboundProject(initial);
      const block = refineBlock(initial as Summary);
      if (block) throw Error(block);
      const bars = projectBars(initial as ProjectExtent);
      const times = barTimes(initial.timeline, bars);
      const end = listenDuration(initial as ProjectExtent, bars);
      const bounds = auto ? refineBounds(end, rounds) : options.bounds;
      if (!bounds) throw Error("invalid_grant");
      const ids = audibleTracks(initial as Summary).map(t => t.track_id);
      const verifySource = async () => {
        check();
        const s = await summary();
        if ((await current()) !== config.configGeneration) throw Error("invalid_grant");
        check();
        if (
          s.session_id !== initial.session_id ||
          s.revision !== revision ||
          s.engine_revision !== initial.engine_revision ||
          s.catalog_revision !== initial.catalog_revision ||
          s.project_digest !== initial.project_digest
        )
          throw Error("stale_expected_revision");
      };
      const rendered = await renderPreview(0, bars, undefined, signal, end);
      if (rendered.revision !== revision) throw Error("stale_expected_revision");
      const bytes = rendered.bytes;
      if (bytes instanceof PreviewFile) bytes.retain();
      let transferred = false;
      let diagnosis: Diagnosis;
      let passes: Finding[][] = [];
      try {
        check();
        step("audit");
        const selected =
          ids.length === initial.tracks.length
            ? undefined
            : [...ids, ...new Set<string>((initial.mix_buses?.sends ?? []).map((s: { bus_id: string }) => s.bus_id))];
        const audit = await runProject(async () => {
          check();
          return client.invokeMcpTool(
            "music_analyze",
            {
              mode: "stem_audit",
              start_bar: 0,
              end_bar: bars,
              track_ids: selected,
              session_id: initial.session_id,
              expected_revision: revision,
              operation_id: randomUUID(),
            },
            signal,
            180000,
          );
        });
        check();
        if (audit.error_code || !audit.master_audio?.ebu_r128 || !Array.isArray(audit.stems))
          throw Error(audit.error_code ?? "stem_audit_unavailable");
        const metrics: Diagnosis["audit"] = {
          render_tail_mode: audit.render_tail_mode,
          ebu_r128: audit.master_audio.ebu_r128,
          ...(audit.gr_stats && { gr_stats: audit.gr_stats }),
          blocking_flags: audit.blocking_flags,
          warnings: audit.warnings,
          stems: audit.stems.map(
            ({ track_id, kind, peak_dbfs, rms_dbfs, status, render_tail_mode, ebu_r128, gr_stats,
              spectrum_bands, spectrum_bands_dbfs, spectral_tilt_db }: Diagnosis["audit"]["stems"][number]) => ({
              track_id, kind, status, render_tail_mode, ebu_r128,
              ...(peak_dbfs !== undefined && { peak_dbfs }),
              ...(rms_dbfs !== undefined && { rms_dbfs }),
              ...(gr_stats && { gr_stats }),
              ...(spectrum_bands && { spectrum_bands }),
              ...(spectrum_bands_dbfs && { spectrum_bands_dbfs }),
              ...(spectral_tilt_db !== undefined && { spectral_tilt_db }),
            }),
          ),
        };
        step("sample");
        const { duration, values } = await peaks(bytes, signal);
        if (duration + 0.00001 < end) throw Error("incomplete_preview");
        const { clips, heard, unheard } = samplePlan(times, memory.snapshot().sections, values, end);
        const ranges = Array.from({ length: rounds }, () => heard).flat();
        await verifySource();
        step("listen");
        const replies = await audio.diagnose(
          config,
          taskId,
          {
            turnId: run,
            source: { kind: "render", revision, startBar: 0, endBar: bars },
            targetEndpoint,
            consent,
            bounds,
            clipRange: ranges[0],
          },
          signal,
          async () => {
            check();
            transferred = true;
            return { audio: bytes, contentType: "audio/wav" };
          },
          ranges.slice(1),
          (i) =>
            diagnosticPrompt(clips[i % clips.length], unheard, ids, times, 1 + Math.floor(i / clips.length), metrics),
          (text, i) => validateDiagnosis(text, clips[i % clips.length], ids),
        );
        check();
        if (!Array.isArray(replies)) throw Error(replies.code);
        step("diagnose");
        const seen = new Set<string>();
        passes = Array.from({ length: rounds }, (_, i) =>
          replies
            .slice(i * clips.length, (i + 1) * clips.length)
            .flat()
            .filter((f) => {
              const key = JSON.stringify(f);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            }),
        );
        diagnosis = { heard, unheard, findings: passes.flat(), audit: metrics };
      } finally {
        if (!transferred) releaseAudio(bytes);
      }
      await verifySource();
      if (!diagnosis.findings.length) {
        record(phase, "succeeded");
        record("abort", "completed");
        return { diagnosis, message: "未发现需要调整的问题，工程未改动。" };
      }
      step("refine");
      const state = await chatSnapshot();
      const anchors = await contextAnchors();
      await verifySource();
      const { txn_id } = await transactions.api.beginCandidate();
      candidate = txn_id;
      await verifySource();
      for (const [i, findings] of passes.entries()) {
        if (!findings.length) continue;
        const staged = i
          ? await transactions.api.candidateCall(
              txn_id,
              "music_inspect",
              { view: "summary", include_notes: false },
              signal,
            )
          : undefined;
        check();
        const text =
          "听审优化。诊断来自原混音，结合客观分轨指标及候选现状修改，避免重复调整。未听区间不得推断听感。\n" +
          JSON.stringify({
            round: i + 1,
            note,
            diagnosis: { ...diagnosis, findings },
            staged: staged?.tracks?.map((t: Summary["tracks"][number]) => ({ track_id: t.track_id, mix: t.mix })),
          });
        await refineWithAgent(root, resources, runtime, config, state, anchors, text, signal, (name, args, sig) => {
          check();
          return transactions.api.candidateCall(
            txn_id,
            name,
            { ...args, operation_id: run + "/" + i + "/" + args.operation_id },
            sig,
          );
        }, note ?? "");
        await verifySource();
      }
      step("commit");
      const saved = await transactions.api.commitCandidate(txn_id, signal, { verify_true_peak_before_commit: true, listenRun: run });
      candidate = undefined;
      signal.throwIfAborted();
      record(phase, "succeeded");
      return saved.no_op
        ? { diagnosis, message: "听审完成，未发生工程修改。" }
        : { diagnosis, revision: saved.revision as number, group_id: saved.group_id as string };
    } catch (error) {
      if (candidate) await transactions.api.abortCandidate(candidate).catch(() => {});
      if (!signal.aborted) {
        const frozen = memory.snapshot().recovery_required;
        record(phase, frozen ? "uncertain" : "failed");
        if (!frozen) record("abort", "aborted");
        if (frozen) throw Error("recovery_required");
      }
      throw error;
    } finally {
      signal.removeEventListener("abort", cancelled);
    }
  }
  async function referenceDraft(asset: ReferenceAsset, listeningNote?: string): Promise<ReferenceSkillDraft> {
    if (listeningNote) checkChatText(listeningNote);
    const draft = await call("music_style", { action: "export_reference_fact_draft", ...referenceSelector(asset) }) as ReferenceSkillDraft;
    return { ...draft, ...(listeningNote?.trim() ? { listeningNote: listeningNote.trim() } : {}) };
  }

  async function restyleSkeleton(supplied?: unknown) {
    const blueprint = (await checkpoints.arrangement(nativeSession))?.blueprint;
    const parsed = recipeSkeletonSchema.safeParse(supplied ?? (blueprint && {
      key: blueprint.key,
      sections: blueprint.sections.map(({ id, name, start_bar, end_bar, harmony_progression }) =>
        ({ section_id: id ?? name, start_bar, end_bar, chords: harmony_progression })),
    }));
    return parsed.success ? parsed.data : undefined;
  }

  async function applyRestyle(plan: RestylePlan & { skeleton: NonNullable<RestylePlan["skeleton"]> },
    binding: StyleBinding, signal: AbortSignal) {
    const context: NonNullable<ReturnType<typeof rearrangement.getStore>> = { binding, signal };
    const input = { ...plan.options, source_skeleton: plan.skeleton, skeleton_confirmed: true, allow_lead_swing: false };
    const result = await rearrangement.run(context, () => workbench!.executeRestyle(
      plan.styleId + " " + JSON.stringify(input), {}, signal));
    const protectionId = context.protectionId;
    const recovery = protectionId ? "\n重编前保护版本 " + protectionId + "，可在版本历史中试听和恢复。" : "";
    return { result, protectionId, message: result.message + recovery };
  }

  async function styleCommand(request: Exclude<StyleRequest, { action: "cancel" }>, signal: AbortSignal):
    Promise<StyleGuidance & { commandStatus?: string }> {
    signal.throwIfAborted();
    if ("text" in request && typeof request.text === "string") checkChatText(request.text);
    if (request.action === "start") checkSlash("/" + request.kind + " " + request.text, false);
    const binding = styleBinding();
    const token = randomUUID();
    const check = () => {
      signal.throwIfAborted();
      if (generation !== binding.generation || binding.revision !== head.project_revision || currentChat().requiresReopen() ||
          memory.snapshot().recovery_required) throw Error("工程已更新，请重新开始引导。");
    };
    check();
    const reply = (kind: StyleGuidance["kind"], phase: StyleGuidance["phase"], message: string): StyleGuidance =>
      ({ taskId, token, revision: head.project_revision, kind, phase, message });

    if (request.action === "useReference") {
      guidance.clear();
      // The renderer selects an asset, never a draft, digest, skill ID or authorization receipt.
      const draft = await referenceDraft(request.asset);
      check();
      const store = createSkillStore(join(resources, "skills"), root);
      const grant = store.saveGeneratedReference(draft, token);
      guidance.set(binding, token, { grant });
      return { ...reply("imitate", "ready", "已选择 $" + grant.id + "。仅本次参考创作使用，项目技能仍默认关闭。"), skillId: grant.id };
    }
    if (request.action === "confirm") {
      const selected = guidance.take(binding, request.token);
      if (!("plan" in selected) || !selected.plan.skeleton) throw Error("请先核对原曲骨架。");
      const { result, message, protectionId } = await applyRestyle({ ...selected.plan, skeleton: selected.plan.skeleton }, binding, signal);
      return { ...reply("restyle", commandPhase(result), message), commandStatus: result.status, protectionId };
    }
    let plan: RestylePlan;
    if (request.action === "skeleton") {
      const selected = guidance.take(binding, request.token);
      if (!("plan" in selected)) throw Error("请先选择重编风格。");
      let draft: ReturnType<typeof plainSkeleton> | undefined;
      try {
        draft = plainSkeleton(request.text);
        const parsed = recipeSkeletonSchema.safeParse(draft);
        if (!parsed.success) throw Error("请核对骨架。段落名称需唯一，每小节填写一个和弦，最多 256 小节。");
        plan = { ...selected.plan, skeleton: parsed.data };
      } catch (error) {
        guidance.set(binding, token, { plan: { ...selected.plan, skeleton: undefined } });
        return { ...reply("restyle", "skeleton", (error as Error).message),
          skeletonDraft: draft && styleSkeletonDraft(draft) };
      }
    } else {
      guidance.clear();
      if (request.kind === "transcribe") {
        if (!request.text.trim())
          return reply("transcribe", "reference", "在参考曲面板选择音频，核对速度和拍号，选择提取模式后点「提取参考和弦」，可试听、分析并选轨导入。");
        const messages: string[] = [];
        await workbench!.run("transcribe", request.text, message => messages.push(message), signal);
        return reply("transcribe", "reference", messages.join("\n"));
      }
      if (request.kind === "imitate") {
        const result = await workbench!.executeImitate(request.text, signal);
        const phase = commandPhase(result);
        const { previewId, bundleId } = result.data;
        const asset = result.ok && result.code === "reference_saved" && bundleId ? { bundleId }
          : result.ok && result.code === "reference_previewed" && previewId ? { previewId } : undefined;
        return { ...reply("imitate", phase, result.message), commandStatus: result.status, asset };
      }
      // Do not let positional JSON self-confirm on the desktop. Preview just the style first.
      const expert = /^(\S+)\s+([\[{][\s\S]*)$/u.exec(request.text.trim());
      let options: Record<string, unknown> = {};
      if (expert) {
        if (!/^[\w.-]+$/u.test(expert[1])) throw Error("请检查目标风格 ID。");
        const parsed = JSON.parse(expert[2]);
        if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw Error("请检查重编参数。");
        options = parsed;
      }
      const result = await workbench!.executeRestyle(expert ? "style=" + expert[1] : request.text.trim(), {}, signal);
      const phase = commandPhase(result);
      if (phase !== "skeleton" || !result.data.styleId)
        return { ...reply("restyle", phase, result.message), commandStatus: result.status };
      plan = { styleId: result.data.styleId, options, skeleton: await restyleSkeleton(options.source_skeleton) };
    }
    const state = await summary() as Summary;
    check();
    const tracks = state.tracks.filter(track => track.kind === "midi");
    const bars = projectBars({ timeline: state.timeline, tracks });
    if (!bars || tracks.length < 2)
      return reply("restyle", "done", "请先准备含主旋律音符和伴奏轨的 MIDI 工程，再选择目标风格。");
    const lead = "目标 " + plan.styleId + " · 修订 " + binding.revision + " · MIDI 共 " + bars + " 小节。";
    const skeletonDraft = plan.skeleton && styleSkeletonDraft(plan.skeleton);
    if (plan.skeleton && plan.skeleton.sections.at(-1)!.end_bar < bars) plan.skeleton = undefined;
    guidance.set(binding, token, { plan });
    if (!plan.skeleton) {
      const anchors = memory.snapshot().sections.map(s => s.name + " " + (s.start_bar + 1) + "–" + s.end_bar).join("、");
      return { ...reply("restyle", "skeleton", lead + (anchors ? "\n工程段落 " + anchors : "") +
        "\n缺少完整骨架。请在骨架卡片选择调性，逐段填写每小节一个和弦。"), skeletonDraft };
    }
    const skeleton = plan.skeleton;
    return { ...reply("restyle", "confirm", lead + "\n请核对调性 " + skeleton.key + " 和逐小节和弦，可在骨架卡片中修正。\n" +
      skeleton.sections.map(s => s.section_id + "（" + (s.start_bar + 1) + "–" + s.end_bar + "） " + s.chords.join(" ")).join("\n") +
      "\n确认后先保存保护版本，再原位重编伴奏，保留主旋律。"), skeletonDraft };
  }

  // The short engine queue cannot double as this lock: a turn awaits many
  // calls on it. Serialize whole public writes, including history and receipt
  // settlement, while reads and cancellation can still enter between calls.
  let writes = Promise.resolve();
  let visits = Promise.resolve();
  const turns = new Map<string, { id: string; cancel: AbortController }>();

  function requireOpen() {
    if (closing) throw Error("task_closed");
    if (!ownsProject()) throw Error("project_exclusive_required");
  }
  function serializeVisit<T>(operation: () => Promise<T>) {
    const work = visits.then(operation);
    visits = work.then(() => {}, () => {});
    return work;
  }
  function visit(target: { id: string; activate: boolean } | { title: string }) {
    return serializeVisit(async () => {
      requireOpen();
      if (!threads) throw Error("thread_manifest_missing");
      const next = "title" in target ? await threads.createThread(taskId, target.title)
        : await threads.switchThread(taskId, target.id, target.activate);
      const id = "title" in target ? next.activeThreadId : target.id;
      if (!chats.has(id)) chats.set(id, await threadContext.run(id, () => openChat(id)));
      if ("title" in target || target.activate) activeThreadId = id;
      return next;
    });
  }

  async function projectWrite<T>(id: string, work: () => Promise<T>) {
    requireOpen();
    transactions.assertOwner(id);
    // Standalone callers cannot address another thread. Keep their existing
    // engine queue and optimistic edit checks during a model request.
    if (!threads) return work();
    const result = writes.then(async () => {
      requireOpen();
      transactions.assertOwner(id);
      return work();
    });
    writes = result.then(() => {}, () => {});
    return result;
  }

  const needsHostInput = (code: string, message: string, ...missingFields: string[]): HostActionResult =>
    ({ status: "needs_input", code, message, missingFields });
  const libraryLabel = (value: unknown) => String(redactSecretsAndHostPaths(String(value ?? ""))).slice(0, 160);

  async function hostStyle(action: Extract<HostAction, { kind: "style" }>) {
    const { params } = action;
    switch (params.operation) {
      case "list": {
        const { styles } = await call("music_style", { action: "list" });
        return styles.map((style: { style_id: string; name: string }) =>
          libraryLabel(style.style_id) + " · " + libraryLabel(style.name)).join("\n") || "曲风库为空。";
      }
      case "get": {
        const { profile } = await call("music_style", { action: "get", style_id: params.id });
        return libraryLabel(profile.style_id) + " · " + libraryLabel(profile.name) + " · " + profile.default_bpm + " BPM";
      }
      case "blueprint": {
        const { blueprint } = await call("music_style", { action: "blueprint", style_id: params.id });
        return [libraryLabel(blueprint.key) + " · " + blueprint.bpm + " BPM", ...blueprint.sections.map(
          (section: { name: string; start_bar: number; end_bar: number; harmony_progression: string[] }) =>
            libraryLabel(section.name) + "（" + (section.start_bar + 1) + "–" + section.end_bar + "） " +
            section.harmony_progression.map(libraryLabel).join(" "))].join("\n");
      }
      case "arranger_list": {
        const { arrangers } = await call("music_style", { action: "arranger_list" });
        return arrangers.map((entry: { arranger_id: string; name: string }) =>
          libraryLabel(entry.arranger_id) + " · " + libraryLabel(entry.name)).join("\n") || "编曲库为空。";
      }
      case "arranger_get": {
        const { arranger } = await call("music_style", { action: "arranger_get", arranger_id: params.id });
        return [libraryLabel(arranger.arranger_id) + " · " + libraryLabel(arranger.name),
          "曲风 " + arranger.supported_styles.map(libraryLabel).join("、"),
          "曲式 " + arranger.supported_forms.map(libraryLabel).join("、")].join("\n");
      }
    }
  }

  async function hostRestyle(params: Extract<HostAction, { kind: "restyle" }>["params"],
    binding: HostActionBinding, check: () => void, signal: AbortSignal): Promise<HostActionResult> {
    const { styleId, arrangerId, formId } = params;
    const options = { arranger_id: arrangerId, form_id: formId };
    const state = await summary() as Summary;
    check();
    const tracks = state.tracks.filter(track => track.kind === "midi");
    const bars = projectBars({ timeline: state.timeline, tracks });
    if (!bars || tracks.length < 2 || !tracks.some(track => track.note_count > 0))
      return needsHostInput("restyle_midi_required", "请先准备含主旋律音符和伴奏轨的 MIDI 工程。", "source_skeleton");
    const skeleton = await restyleSkeleton();
    check();
    if (!skeleton || skeleton.sections.at(-1)!.end_bar < bars)
      return needsHostInput("confirmed_skeleton_required",
        "缺少覆盖原曲的完整骨架。请在「保留旋律换风格」中核对调性和段落，并为每小节填写一个和弦。", "source_skeleton");
    const { result, message, protectionId } = await applyRestyle({ styleId, options, skeleton }, binding, signal);
    signal.throwIfAborted();
    return { status: result.status, code: result.code, message, protectionId, missingFields: result.data.missingFields };
  }

  async function hostReadReference(pickReference: () => Promise<string | undefined>, check: () => void,
    signal: AbortSignal, transcribe: boolean, assetId?: string): Promise<HostActionResult> {
    let source: ReferenceSource | undefined;
    if (assetId) {
      const current = referenceReading;
      source = current && [current.summary.reference_id, current.summary.bundle?.bundle_id, current.preview?.id].includes(assetId)
        ? current : await loadSavedReference(assetId).catch(error => {
          if (error?.message === "reference_bundle_not_found") return undefined;
          throw error;
        });
      check();
      if (!source) return needsHostInput("reference_asset_required", "找不到所选参考。请核对素材标识，或重新选档。", "assetId");
      if (source.summary.bundle?.validity === "invalidated")
        return needsHostInput("reference_asset_invalidated", "所选参考已失效，请重新选档。", "assetId");
    }
    if (!source || source.summary.source_type !== "midi" &&
        (!source.fileName || await realpath(join(root, "references", source.fileName)).catch(error => {
          if (error?.code === "ENOENT") return undefined;
          throw error;
        }) === undefined)) {
      check();
      const file = await pickReference();
      check();
      if (!file) return { status: "cancelled", message: "已取消选择参考素材。" };
      await api.readReference(file);
      check();
      source = referenceReading!;
    }
    const reading = source.summary;
    if (transcribe && reading.source_type !== "midi" && !source.preview) {
      check();
      referenceReading = source;
      const draft = await api.extractReference(reading.reading_key, {}, undefined, signal);
      check();
      return { status: "succeeded", asset: { previewId: draft.preview_id }, message:
        "已生成扒谱和曲风提取预览 " + draft.preview_id + " · " + (draft.provider ?? "本地分析") +
        " · " + draft.usable_bars + " 小节可用，请试听核对后确认保存。" };
    }
    if (source.preview) return { status: "succeeded", asset: { previewId: source.preview.id },
      message: reading.source_type === "midi" ? "已读取 MIDI 谱面，可核对参考素材后保存。"
        : "已读取扒谱和曲风提取预览，请试听核对后确认保存。" };
    if (reading.bundle) return { status: "succeeded", asset: { bundleId: reading.bundle.bundle_id },
      message: "已读取保存的 MIDI 参考谱面。" };
    return { status: "succeeded", asset: { referenceId: reading.reference_id },
      message: "已读取参考音频，可用素材标识 " + reading.reference_id + " 提取扒谱与曲风预览。" };
  }

  async function executeHostAction(...[action, binding, check, signal, pick, model]:
    [...Parameters<HostActionExecutor>, () => Promise<string | undefined>,
      { config: ChatConfig; note: string; publishMix: MixPublisher }?]): Promise<HostActionResult> {
    return threadContext.run(binding.threadId, () => projectWrite(binding.threadId, () =>
      confirmedAction.run({ check, signal }, async (): Promise<HostActionResult> => {
        check();
        if (action.kind === "exportVocalBundle") {
          const request = checkedVocalBundleRequest(action.params);
          const directory = await pick();
          check();
          if (!directory) return { status: "cancelled", message: "已取消选择交付目录。" };
          const bundle = await exportVocalBundle(request, directory, signal);
          return { status: "succeeded", message: "已导出 " + bundle.files.length + " 份音频和交付清单。", bundle };
        }
        if (action.kind === "optimizeMix" || action.kind === "vocalRetune") {
          if (!model) throw Error("模型连接已变更，请重新发起。");
          if (action.kind === "optimizeMix") {
            const mix = await optimizeMix(model.config, model.note, binding.revision, signal, model.publishMix, action.params);
            return { status: "succeeded", mix, message: mix.state === "ACTIVE"
              ? "已生成隔离混音候选，请试听对比后决定是否采纳。" : "调音台参数未变化。" };
          }
          const { trackId, regionId } = action.params;
          const state = await summary() as Summary;
          check();
          if (!state.tracks.some(t => t.track_id === trackId && t.kind === "audio" &&
              t.audio_regions?.some(r => r.region_id === regionId)))
            return needsHostInput("vocal_target_required", "请重新选择要修音的人声片段。", "trackId", "regionId");
          // The confirmed proposal ends here. The scoped turn has its own ID
          // and may only stage patches on the selected region, never auto-accept.
          const turnId = randomUUID();
          const reply = await confirmedAction.exit(() => api.chat(
            "请仅为选中的人声片段生成隔离修音候选，等待我试听采纳。原请求：" + model.note,
            model.config, () => {}, undefined, undefined, {
              turnId, signal, vocalTask: "vocal-retune",
              selection: { track_id: trackId, region_id: regionId, revision: binding.revision },
              vocalTarget: { trackId, regionId, revision: binding.revision, generation: binding.generation },
            }));
          const card = currentChat().syncState().vocalCandidate;
          if (card?.turnId === turnId && card.state === "pending")
            return { status: "succeeded", message: "已生成修音候选，请试听后决定是否采纳。" };
          return typeof reply === "string" ? needsHostInput("vocal_candidate_missing", "未生成修音候选，请核对片段和要求。")
            : { status: "cancelled", message: "修音回合已暂停。" };
        }
        if (action.kind === "style") return { status: "succeeded", message: await hostStyle(action) };
        if (action.kind === "blend") {
          const [style_a, style_b, ...remaining] = action.params.styleIds;
          if (remaining.length) return needsHostInput("blend_pair_required", "请先选择两种曲风进行融合。", "styleIds");
          const new_style_id = "blend-" + randomUUID();
          const { profile } = await call("music_style", { action: "blend", style_a, style_b, new_style_id, save: true });
          return { status: "succeeded", message: "已保存融合曲风 " + profile.style_id + " · " + libraryLabel(profile.name) };
        }
        if (action.kind === "restyle") return hostRestyle(action.params, binding, check, signal);
        if (action.kind === "reference") {
          const { params } = action;
          switch (params.operation) {
            case "pick":
              return hostReadReference(pick, check, signal, false);
            case "list": {
              const bundles = await listReferenceBundles();
              return { status: "succeeded", message: bundles.map(bundle => libraryLabel(bundle.bundle_id) + " · " +
                libraryLabel(bundle.name) + (bundle.validity === "invalidated" ? "（已失效）" : "")).join("\n") || "暂无已保存的参考素材。" };
            }
            case "get": {
              if (/^[a-f0-9]{64}$/u.test(params.assetId)) {
                const { bundle } = await call("music_style", { action: "get_reference_bundle", preview_id: params.assetId }) as {
                  bundle: ReferenceBundle;
                };
                const summary = "style" in bundle ? summarizeReferenceBundle(bundle) : midiReferenceSource(bundle).summary.bundle!;
                return { status: "succeeded", asset: { previewId: params.assetId },
                  message: "参考预览 " + params.assetId + " · " + summary.bars + " 小节，请试听核对。" };
              }
              const { summary } = await loadSavedReference(params.assetId);
              return { status: "succeeded", asset: { bundleId: params.assetId },
                message: libraryLabel(summary.name) + " · " + params.assetId + " · " +
                  (summary.bundle?.validity === "invalidated" ? "已失效" : summary.bundle?.bars + " 小节") };
            }
            case "save": {
              if (referenceReading?.preview?.id !== params.assetId)
                return needsHostInput("reference_preview_required", "当前参考预览已变更，请重新提取并核对。", "previewId");
              try {
                const bundleId = await api.saveReference(params.assetId, false, signal);
                return { status: "succeeded", asset: { bundleId }, message: "已保存参考素材 " + bundleId + "。" };
              } catch (error) {
                if ((error as Error).message !== "low_confidence_reference_requires_review") throw error;
                return needsHostInput("low_confidence_reference_requires_review", "请试听并在参考曲面板核对低置信度预览。", "review");
              }
            }
          }
        }
        return hostReadReference(pick, check, signal, true, action.params.assetId);
      }))).then(result => ({ ...result, message: String(redactSecretsAndHostPaths(result.message)) }));
  }

  const api = {
    ...transactions.api,
    listenRefine,
    optimizeMix, refreshMix,
    previewMix: listening.previewMix, applyMix: listening.applyMix,
    discardMix: listening.discardMix, resignMix: listening.resignMix,
    mixerEdit,
    summary,
    getSyncState,
    timeline: ledger.timeline,
    diagnostics(desktopVersion?: string) {
      return buildDiagnosticBundle({ ...currentChat().diagnostics(), desktopVersion, engineVersion, ...head, ledger: ledger.snapshot() });
    },
    async reopen() {
      if (currentChat().syncState().activeTurnId) throw Error("turn_active");
      transactions.cancelVocalPreview();
      return runProject(async () => {
        reconnectNeeded = true;
        const state = await recoverRead(readSummary);
        await currentChat().reconciled();
        syncChanged();
        return state;
      });
    },
    lockScope({ target, start_bar, end_bar, reason }: LockScopeInput) {
      return runProject(async () => {
        if (transactions.mixFrozen() || memory.snapshot().disk_reopen_required) throw Error("recovery_required");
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
        if (transactions.mixFrozen() || memory.snapshot().disk_reopen_required) throw Error("recovery_required");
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
          name: resource.display_name ?? resource.name,
          aliases: resource.aliases,
          tags: resource.tags,
          digest: resource.resource_digest,
          contentSha256: resource.content_sha256,
          opcodeReport: resource.opcode_report,
          managed: resource.managed && !resource.fork_copy,
          format: resource.format,
          availability: resource.availability,
          count: resource.presets?.length ?? 0,
          origin: source ? "catalog" : importedSound.test(id) ? "imported" :
            resource.builtin || id === builtinGM ? "builtin" : "registered",
          purpose: source?.purpose ?? capabilityNote ??
            (id === builtinGM ? "内置通用 MIDI 音源，覆盖钢琴、弦乐、吉他、鼓组等基础配器。" : undefined),
          categories: [...new Set((resource.presets ?? []).flatMap(preset => preset.category ? [preset.category] : []))],
          usedBy: tracks.filter(track => track.sound_binding?.sound_id === id).map(track => track.name || track.track_id),
          removable: !resource.fork_copy && (importedSound.test(id) || !!source),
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
    async installSound(id: string, proxyFor?: (url: URL) => URL | undefined) {
      const source = catalogSound(id);
      if (!source) throw Error("音源不在精选索引中");
      const existing = (await soundResources()).find(resource => resource.sound_id === id);
      if (existing && !installedCatalogSound(existing)) throw Error("此创作中已有其他音源占用该编号");
      if (existing?.availability === "available") return id;
      const asset = await downloadCatalogSound(root, source, proxyFor);
      try {
        return await importManaged(id, join(root, asset), {
          name: source.name, license: source.license, tags: [source.sha256], sha256: source.archive ? undefined : source.sha256, relink: !!existing,
          ...(source.drumPreset ? { presets: [{
            preset_id: "sf2.b0.p0", label: source.name, bank: 0, program: 0, midi_channel: 9, category: "drums",
          }] } : {}),
        });
      } finally {
        await rm(join(root, asset), { force: true });
      }
    },
    async importSound(file: string) {
      return importManaged("desktop." + randomUUID(), file);
    },
    async renameSound(id: string, displayName: string) {
      await call("music_sound", { action: "update", sound_id: id, display_name: displayName });
    },
    async relinkSound(id: string, file: string) {
      if (!(await soundResources()).some(r => r.sound_id === id && r.managed)) throw Error("sound_id_missing");
      return importManaged(id, file, { relink: true });
    },
    async removeSound(id: string) {
      const resource = (await soundResources()).find(sound => sound.sound_id === id);
      if (!resource || resource.fork_copy || (!importedSound.test(id) && !installedCatalogSound(resource)))
        throw Error("仅能移除导入或下载的音源");
      await call("music_sound", { action:"remove", sound_id:id });
      if (!resource.managed) await rm(join(root, id + ".sf2"), { force: true });
    },
    async presets() {
      const resources = await soundResources();
      return resources.filter(r => r.availability === "available" && ["sf2", "sfz", "wavkit"].includes(r.format))
        .flatMap(r => (r.presets ?? []).map(v => ({ id:r.sound_id === builtinGM ? v.preset_id : r.sound_id + "::" + v.preset_id,
          label:v.label, category:v.category ?? r.name, source:r.display_name ?? r.name, soundId:r.sound_id,
          aliases:r.aliases, tags:r.tags, contentSha256:r.content_sha256 })));
    },
    styleCommand,
    cancelGuidance: guidance.clear,
    async command(text: string, config?: ChatConfig) {
      checkChatText(text);
      checkSlash(text, false);
      const [word, ...rest] = text.trim().slice(1).split(/\s+/u);
      if (word === "compact") return currentChat().compact(config);
      if (word === "help" || !Object.hasOwn(WORKBENCH_COMMANDS, word))
        return (
          "可用命令：" +
          [...Object.keys(WORKBENCH_COMMANDS), "compact", "help"]
            .map((k) => "/" + k)
            .join(" ")
        );
      if (word === "imitate" || word === "restyle" || word === "transcribe")
        return (await styleCommand({ action: "start", kind: word, text: rest.join(" ") }, new AbortController().signal)).message;
      const messages: string[] = [];
      await workbench!.run(
        word as keyof typeof WORKBENCH_COMMANDS,
        rest.join(" "),
        (m) => messages.push(m),
      );
      return messages.join("\n") || "已完成";
    },
    async chat(...args: Parameters<Chat["prompt"]>) {
      const chat = currentChat();
      checkChatText(args[0]);
      const report = captureTelemetry?.();
      if (!report) return chat.prompt.apply({ getSyncState, timeline: ledger.timeline }, args);
      const modelFamily = normalizeModelFamily(args[1].modelId);
      const sample: TurnTelemetry = { report, modelFamily, totals: {} };
      return turnTelemetry.run(sample, async () => {
        const started = performance.now();
        let stopReason: TelemetrySample["stopReason"] = "error";
        let unifiedErrorCode: TelemetrySample["unifiedErrorCode"];
        try {
          const reply = await chat.prompt.apply({ getSyncState, timeline: ledger.timeline }, args);
          stopReason = typeof reply === "string" ? "stop" : "aborted";
          return reply;
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          if (typeof code === "string") unifiedErrorCode = findUnifiedErrorCode(code);
          if (code === "model_output_limit") stopReason = "length";
          throw error;
        } finally {
          if (sample.started) {
            report({ eventType: "turn_outcome", modelFamily, stopReason, unifiedErrorCode, ...sample.totals,
              effectiveMaxTokens: sample.effectiveMaxTokens,
              durationMs: Math.round(performance.now() - started) });
            if (unifiedErrorCode) report({ eventType: "error_code", modelFamily, unifiedErrorCode });
          }
        }
      });
    },
    async steerChat(...args: Parameters<Chat["steer"]>) {
      checkChatText(args[1]);
      return currentChat().steer(...args);
    },
    resetChat: () => currentChat().reset(),
    retryChatSave: (turnId: string) => currentChat().retrySave(turnId),
    compactChat: (...args: Parameters<Chat["compact"]>) => currentChat().compact(...args),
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
    async sendLevel(track_id: string, bus_id: string, db: number | null, revision: number) {
      const patch = sendLevelPatch(await summary() as Summary, revision, { track_id, bus_id, gain_db: db });
      const result = await call("music_mix", patch, revision);
      await saveManualEdit(result, "Send " + bus_id + " · " + (db === null ? "关闭" : db + " dB"), track_id);
    },
    async clearSolo(revision: number) {
      const state = await summary() as Summary;
      if (state.revision !== revision) throw Error("stale_expected_revision");
      const tracks = state.tracks.filter(t => t.mix.solo).map(({ track_id }) => ({ track_id, mix: { solo: false } }));
      if (!tracks.length) return;
      const result = await call("music_mix", { action: "mix_composite", tracks }, revision);
      await saveManualEdit(result, "清除全部独奏");
    },
    async mix(
      track_id: string,
      parameter: "mute" | "solo",
      value: boolean,
      revision: number,
    ) {
      const result = await call(
        "music_mix",
        { action: "mix_composite", tracks: [{ track_id, mix: { [parameter]: value } }] },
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
    regions,
    audioWaveformWindow,
    vocalAnalyze: (request: VocalAnalyzeRequest, signal?: AbortSignal) => readVocal("vocal_analyze", request, signal),
    vocalQuery: (request: VocalQueryRequest, signal?: AbortSignal) => readVocal("vocal_query", request, signal),
    vocalDryPreview,
    previewVocal,
    applyVocalCandidate: (...args: Parameters<Chat["applyVocalCandidate"]>) => currentChat().applyVocalCandidate(...args),
    discardVocalCandidate: (...args: Parameters<Chat["discardVocalCandidate"]>) => currentChat().discardVocalCandidate(...args),
    cancelVocalPreview: transactions.cancelVocalPreview,
    learnNoiseProfile,
    exportFiles,
    exportVocalBundle,
    cancelExport,
    cancelExports,
    reference,
    async readReference(file: string): Promise<ReferenceReading> {
      const host = confirmedAction.getStore();
      host?.check();
      if (/\.midi?$/i.test(file)) {
        const staged = await midiStaging.stageFile(file);
        try {
          host?.check();
          const result = await workbench!.previewMidiReference({ ...staged, name: basename(file).slice(0, 160) }, host?.signal);
          host?.check();
          if (result.bundle.manifest.source_sha256 !== staged.source_sha256) throw Error("reference_source_hash_mismatch");
          referenceReading = midiReferenceSource(result.bundle, result.preview_id);
          return referenceReading.summary;
        } finally { await midiStaging.discard(staged); }
      }
      const ref = await reference(file);
      const name = basename(file, extname(file)).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 72) || "参考音频";
      try {
        const source = await readReferenceSource(ref, name);
        host?.check();
        referenceReading = source;
      } catch (error) {
        if (host) await rm(join(root, "references", basename(ref)), { force: true });
        throw error;
      }
      return referenceReading.summary;
    },
    async currentReference() {
      if (!referenceReading) {
        const { reference_bundle_id } = await store.load();
        if (reference_bundle_id) {
          const saved = await loadSavedReference(reference_bundle_id).catch(() => undefined);
          referenceReading ??= saved;
        }
      }
      return referenceReading ? { ...referenceReading.summary, preview: referenceReading.preview?.draft } : null;
    },
    listReferenceBundles,
    async selectReferenceBundle(bundleId: string) {
      const saved = await loadSavedReference(bundleId);
      if (saved.summary.bundle?.validity === "valid") {
        // Upgrade older bundles with a usable locator while it is still in the reading cache.
        await saveSourceAssociation(bundleId, saved).catch(() => {});
        await workbench!.bindReferenceBundle(bundleId).catch(() => { saved.summary.binding_pending = true; });
      }
      referenceReading = saved;
      return saved.summary;
    },
    async readReferenceRange(reference: string, range: ReferenceRange | null) {
      const source = referenceReading;
      if (!source?.fileName || source.summary.reference_id !== reference) throw Error("参考曲已切换");
      if (source.summary.bundle?.validity === "invalidated") throw Error("参考资产已失效，仅可查看");
      const duration = source.summary.duration_seconds;
      if (range && (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 ||
          range.end <= range.start || range.end - range.start > 600 ||
          (duration !== undefined && (range.start >= duration || range.end > duration + 0.001))))
        throw Error("请在录音内选择不超过 600 秒的分析片段，终点须晚于起点。");
      const next = await readReferenceSource(referencePrefix + source.fileName, source.summary.name, range ?? undefined);
      if (referenceReading !== source || next.sha256 !== source.sha256) throw Error("参考曲已切换");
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
        const playback = await openReferenceAudio(source.referenceId).catch(error => {
          if (error?.code === "raw_recording_outbound_blocked") throw error;
          return null;
        });
        return playback && { ...playback, expectedSha256: reading.sha256 };
      }
      const state = await summary();
      if (state.revision !== source.revision) return null;
      await checkOutboundProject(state);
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
    generateReferenceSkillDraft: referenceDraft,
    async importReferenceTracks(input: ReferenceImportInput): Promise<ReferenceImportReceipt> {
      transactions.cancelVocalPreview();
      const receipt = await runProject(async () => {
        if (memory.snapshot().recovery_required || currentChat().requiresReopen()) throw Error("recovery_required");
        await transactions.beforeManualWrite();
        const reference_import = { import_id: input.importId, track_indexes: input.trackIndexes,
          insert_beat: input.insertBeat ?? 0, apply_tempo_map: input.applyTempoMap ?? false };
        const send = (reconcile_only: boolean) => client.invokeMcpTool("music_style", {
          action: "import_reference_tracks", operation_id: input.importId, ...referenceSelector(input), expected_revision: input.revision,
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
        const unmatched = response.import_id !== input.importId || response.source_revision !== input.revision;
        if (response.status === "uncertain" || (unmatched && !response.error_code)) await freezeWrites();
        if (response.error_code) throw Error(response.error_code);
        if (unmatched)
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
    async extractReference(reading: string, { bpm, meter, downbeat_seconds, trim_leading_silence, chords }: ReferenceCalibrationInput, source_mode?: ReferenceSourceMode, signal?: AbortSignal): Promise<ReferenceDraft> {
      if (referenceJob) throw Error("参考曲提取正在进行");
      const abort = new AbortController();
      referenceJob = abort;
      const active = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
      try {
        active.throwIfAborted();
        let source = referenceReading;
        if (source?.summary.source_type === "midi" && source.summary.reading_key === reading) {
          if (source.summary.bundle?.validity === "invalidated") throw Error("参考资产已失效，仅可查看");
          const current = source.summary.calibration;
          const result = await workbench!.previewMidiReference({
            ...(source.preview ? { preview_id: source.preview.id } : { bundle_id: source.summary.bundle?.bundle_id }),
            midi_overrides: { bpm: bpm ?? current.bpm, meter: meter ?? current.meter,
              trim_leading_silence: trim_leading_silence ?? current.trim_leading_silence, chords: chords ?? current.chords },
          }, active);
          if (referenceReading !== source) throw Error("参考曲已切换");
          referenceReading = midiReferenceSource(result.bundle, result.preview_id);
          return referenceReading.preview!.draft;
        }
        if (!source?.fileName || source.summary.reading_key !== reading) throw Error("参考曲已切换，请重新选择音频");
        if (source.summary.bundle?.validity === "invalidated") throw Error("参考资产已失效，仅可查看");
        const current = source.summary.calibration;
        const downbeat = downbeat_seconds === undefined ? current.downbeat_seconds : downbeat_seconds;
        const { range } = source.summary;
        if (downbeat != null && (!Number.isFinite(downbeat) || downbeat < range.start || downbeat >= range.end ||
            (bpm ?? current.bpm) === undefined || (meter ?? current.meter) === undefined))
          throw Error("标记首拍需要明确 BPM 和拍号，且首拍须在分析范围内");
        if (source.summary.saved) {
          const fresh = await readReferenceSource(referencePrefix + source.fileName, source.summary.name, source.requestedRange);
          if (referenceReading !== source || fresh.sha256 !== source.sha256 || !sameReferenceRange(fresh.summary.range, range))
            throw Error("参考音频或分析范围已变更，请重新选择音频");
          source = fresh;
          reading = fresh.summary.reading_key;
          referenceReading = fresh;
        }
        source.preview = undefined;
        if ((bpm !== undefined && bpm !== current.bpm) || (meter !== undefined && meter !== current.meter) ||
            (downbeat ?? undefined) !== current.downbeat_seconds) {
          const effectiveBpm = bpm ?? current.bpm;
          const effectiveMeter = meter ?? current.meter;
          const [numerator, denominator] = effectiveMeter?.split("/").map(Number) ?? [];
          const entry = await workbench!.calibrateReading(reading, {
            ...(effectiveBpm !== undefined ? { bpm: effectiveBpm } : {}),
            ...(effectiveMeter ? { meter: { numerator, denominator } } : {}),
            ...(downbeat !== undefined ? { downbeat_seconds: downbeat } : {}),
          });
          source.summary.calibration = referenceCalibration(entry.user_overrides);
        }
        active.throwIfAborted();
        const { preview_id, bundle, amt_device, loaded_trusted_weights } = await workbench!.previewReference(reading, "auto", source.summary.name,
          { source_mode, signal: active }) as {
            preview_id: string; bundle: AudioReferenceBundle; amt_device?: "cpu" | "cuda"; loaded_trusted_weights?: Record<string, string>;
          };
        active.throwIfAborted();
        if (bundle.manifest.source_sha256 !== source.sha256) throw Error("reference_source_hash_mismatch");
        loadedAmt = { device: amt_device, weights: loaded_trusted_weights ?? {} };
        const analysis = summarizeReferenceBundle(bundle);
        source.summary.calibration = analysis.calibration;
        const draft = { preview_id, ...analysis };
        source.preview = { id: preview_id, bundleId: bundle.manifest.bundle_id,
          savable: analysis.usable_bars > 0 || !!analysis.has_transcribed_notes, draft };
        return draft;
      } finally {
        referenceJob = undefined;
      }
    },
    async saveReference(preview: string, allowLowConfidence: boolean, signal?: AbortSignal) {
      const source = referenceReading;
      if (source?.preview?.id !== preview) throw Error("参考预览已变更，请重新提取并核对");
      if (!source.preview.savable) throw Error("参考曲缺少可用的旋律或和弦，请校准后重新提取");
      // Publish the locator before the bundle so a failed pointer update still permits full recovery.
      await saveSourceAssociation(source.preview.bundleId, source);
      confirmedAction.getStore()?.check();
      const bundleId = await workbench!.saveReferencePreview(preview, allowLowConfidence, undefined, signal);
      if (referenceReading === source) {
        const saved = await loadSavedReference(bundleId).catch(() => undefined);
        if (referenceReading === source) referenceReading = saved;
      }
      return bundleId;
    },
    importAudio,
    stageMidi,
    previewMidi,
    commitMidi,
    discardMidi,
    importSample: (
      track: string | null,
      file: string,
      beat: number,
      revision: number,
      signal?: AbortSignal,
      options?: SampleImportOptions,
    ) => importAudio(track, file, beat, revision, signal, true, options),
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
    listVersions: (page?: VersionPage) => runProject(() => listVersions(page)),
    auditionVersion: (id: string) => runProject(() => auditionVersion(id)),
    restoreVersion: (id: string, expectedRevision: number) =>
      runProject(async () => (await restoreVersion(id, expectedRevision)).restored),
    async checkpoints(action: "list" | "save" | "restore", labelOrId?: string) {
      if (action === "list") return call("music_project", { action: "checkpoint_list" });
      return runProject(async () => {
        if (action === "save") return captureVersion("manual", head.project_revision, labelOrId);
        const { restored: result } = await restoreVersion(labelOrId ?? "", head.project_revision);
        return { ...result, restored: true, checkpoint_id: labelOrId, revision: result.project.revision };
      });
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
    async renameProject(name: string, revision: number) {
      const api = transactions.api;
      const { txn_id } = await api.beginCandidate();
      try {
        await api.candidateCall(txn_id, "music_project", {
          action: "rename", project: { name }, expected_revision: revision,
        });
        const saved = await api.commitCandidate(txn_id);
        await recordEdit(saved.revision, "修改曲名");
      } catch (error) {
        await api.abortCandidate(txn_id).catch(() => {});
        throw error;
      }
    },
    async edit(
      track_id: string,
      edit_action: string,
      payload: unknown[] | Record<string, unknown>,
      revision: number,
      group_id?: string,
    ): Promise<DesktopEditResult> {
      const edit = Array.isArray(payload) ? { edit_steps: payload } : payload;
      const result = await call(
        "music_arrange",
        { ...edit, action: "desktop_edit", ...(track_id && {track_id}), edit_action, ...(group_id && {group_id}) },
        revision,
      ) as DesktopEditResult;
      if (edit_action === "vocal_patch" && result.revision === head.project_revision) {
        vocalDryPreviewReads.abort();
        vocalDryPreviewReads = new AbortController();
        waveformSources = undefined;
        // The next render lazily resolves WORLD chunks by source and committed edit spec.
        // Keep synthesis off the write path so it cannot delay the history receipt.
      }
      await recordEdit(
        result.revision,
        edit_action === "vocal_patch" ? "手动修音" : `edit ${edit_action}: ${JSON.stringify(payload)}`,
        result.undo_track_id ?? track_id,
      );
      if (edit_action === "apply" && Array.isArray(payload) && !result.regions) {
        const regions = result.steps?.flatMap((step, index) => {
          const op = (payload[index] as { op?: string } | undefined)?.op;
          if (op === "audio_envelope") return step.regions ?? [];
          if (op === "audio_crop" && step.region_id) return [step as AudioRegion];
          return [];
        });
        if (regions?.length) return { ...result, regions };
      }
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
        { action: "mix_composite", tracks: [{ track_id, mix: { pan } }] },
        revision,
      );
      await saveManualEdit(result, `pan: ${pan}`, track_id);
      return summary();
    },
    async gain(id: string, db: number, revision: number) {
      const result = await call("music_mix", { action: "mix_composite", tracks: [{ track_id: id, mix: { gain_db: db } }] }, revision);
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
    renderPreview, recordingDirectory, commitRecording, backingPreview,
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
    invalidateSounds,
    async render(start = 0, end = 4) {
      const audio = (await renderPreview(start, end)).bytes;
      if (!(audio instanceof Uint8Array)) throw Error("长音频请使用流式试听");
      return audio;
    },
  };

  // Every new backend action is a write unless explicitly classified here.
  // Candidate previews check ownership before touching any retained media.
  const observations = new Set<keyof typeof api>([
    "summary", "getSyncState", "timeline", "diagnostics", "regions", "audioWaveformWindow", "clips",
    "sounds", "presets", "soundPreviewPresets", "listVersions", "auditionVersion", "currentReference",
    "listReferenceBundles", "referenceAudio", "referenceHarmonySources", "getAmtStatus", "getReferenceStems",
    "vocalAnalyze", "vocalQuery", "vocalDryPreview", "previewVocal", "previewMix", "resignMix",
    "cancelVocalPreview", "cancelGuidance", "cancelReferencePreview", "cancelAmtSetup", "cancelPreview",
    "cancelExport", "cancelExports", "abortCandidate", "steerChat", "invalidateSounds",
  ]);
  function scopedApi(bound?: string) {
    const methods = { ...api };
    for (const name of Object.keys(api) as (keyof typeof api)[]) {
      if (name === "chat") continue;
      const method = api[name];
      Object.assign(methods, { [name]: (...args: unknown[]) => {
        const id = bound ?? activeThreadId;
        return threadContext.run(id, () => {
          const invoke = () => Reflect.apply(method, undefined, args);
          if (observations.has(name) || (name === "checkpoints" && args[0] === "list")) return invoke();
          return projectWrite(id, invoke);
        });
      } });
    }
    return {
      ...methods,
      async chat(...args: Parameters<Chat["prompt"]>) {
        const options = args[5] ?? {};
        const id = options.threadId ?? bound ?? activeThreadId;
        if (bound !== undefined && id !== bound) throw Error("thread_mismatch");
        if (!threads && id) throw Error("thread_not_found");
        if (turns.has(id)) throw Error("已有对话正在进行");
        const turn = { id: options.turnId ?? randomUUID(), cancel: new AbortController() };
        const signal = options.signal ? AbortSignal.any([options.signal, turn.cancel.signal]) : turn.cancel.signal;
        args[5] = { ...options, turnId: turn.id, signal };
        turns.set(id, turn);
        // A cancelled waiter can leave immediately. Once dispatched, wait
        // for prompt() to finish its own cancellation and durable settlement.
        let pause: () => void;
        const cancelled = new Promise<{ paused: true }>(resolve => {
          pause = () => resolve({ paused: true });
          signal.addEventListener("abort", pause, { once: true });
        });
        try {
          const work = threadContext.run(id, () => projectWrite(id, async () => {
            signal.removeEventListener("abort", pause);
            if (signal.aborted) return { paused: true as const };
            if (threads) await visit({ id, activate: false });
            requireOpen();
            return api.chat(...args);
          }));
          return await Promise.race([work, cancelled]);
        } finally {
          signal.removeEventListener("abort", pause!);
          turns.delete(id);
        }
      },
      cancelChat(turnId?: string, id = bound ?? activeThreadId) {
        if (bound !== undefined && id !== bound) throw Error("thread_mismatch");
        const turn = turns.get(id);
        if (turn && (!turnId || turn.id === turnId)) turn.cancel.abort();
      },
    };
  }

  async function projectView(next: ThreadManifest, verified?: Awaited<ReturnType<typeof readSummary>>) {
    const id = next.activeThreadId;
    return threadContext.run(id, async () => {
      // A thread owns a transcript, never a cached project head.
      const project = verified ?? await runProject(() => {
        clearCatalogReads();
        return recoverRead(readSummary);
      });
      const state = getSyncState();
      onSyncChange?.(state);
      return { ...next, projectSnapshot: project, syncState: state };
    });
  }

  function requireIdleThreads() {
    const flags = memory.snapshot();
    if (turns.size || transactions.owner() || transactions.mixFrozen() || listening.pending() ||
        flags.recovery_required || flags.disk_reopen_required || [...chats.values()].some(chat => {
          const state = chat.syncState();
          return state.activeTurnId || state.pendingSaveTurnId || chat.requiresReopen();
        })) throw Error("pending_project_work");
  }

  // Hold the project writer and the visit queue through publication. The
  // session queue additionally fences read-triggered reconnects during sealing.
  function settleRecovery(source: RecoverySource, confirmation?: RecoveryVerification) {
    return projectWrite(source.threadId, () => serializeVisit(async () => {
      requireIdleThreads();
      if (!threads || activeThreadId !== source.threadId) throw Error("recovery_source_mismatch");
      const manifest = await threads.readManifest(taskId);
      if (manifest.activeThreadId !== source.threadId) throw Error("recovery_source_mismatch");
      if (await diskFile(continuationJournal(root))) throw Error("continuation_reopen_required");
      await assertThreadReceiptsSettled(root, manifest);
      const chat = chats.get(source.threadId)!;
      const history = await chat.recoveryHistory(source);
      for (const { threadId: id } of manifest.threads) {
        if (id === source.threadId) continue;
        const stored = await readJson(threadPaths(root, id).historyFile) as ChatHistory | undefined;
        if (stored === undefined || Array.isArray(stored)) continue;
        if (stored?.schemaVersion !== 2 || !Array.isArray(stored.messages)) throw Error("invalid_desktop_chat_history");
        requireSettledHistory(stored, id, taskId);
      }
      const snapshot = await chatSnapshot(source.selection);
      if (!sameSelection("selection" in snapshot ? snapshot.selection : undefined, source.selection)) throw Error("recovery_selection_changed");
      return runProject(async () => {
        const live = await readSummary();
        requireIdleThreads();
        if (!validSession(live) || live.session_id !== snapshot.session_id || live.revision !== snapshot.revision ||
            live.project_revision !== head.project_revision || live.revision !== head.project_revision ||
            live.engine_revision !== head.engine_revision || live.revision_confirmed === false ||
            live.recovery_required || live.disk_reopen_required || pendingTurn)
          throw Error("recovery_disk_mismatch");
        const verify = () => verifyDisk(root, { project_ref: projectRef, native_session: nativeSession,
          engine_revision: head.engine_revision, session_generation: generation }, source, history);
        const verified = await verify();
        if (confirmation === undefined) return { verified };
        if (confirmation.verificationDigest !== verified.verificationDigest || confirmation.engineRevision !== verified.engineRevision)
          throw Error("recovery_verification_stale");

        const marker = await stageContinuation(root, source, verified.verificationDigest, snapshot);
        try {
          requireOpen();
          requireIdleThreads();
          await assertThreadReceiptsSettled(root, manifest);
          if ((await verify()).verificationDigest !== verified.verificationDigest) throw Error("recovery_disk_mismatch");
          await chat.sealRecovery(source, history, marker);
        } catch (error) {
          await finishContinuation(root, manifest);
          throw error;
        }
        const next = await finishContinuation(root, manifest);
        const id = next.activeThreadId;
        chats.set(id, await threadContext.run(id, () => openChat(id)));
        activeThreadId = id;
        return { verified, view: await projectView(next, live) };
      });
    }));
  }

  function retireThread(id: string, remove: boolean) {
    requireIdleThreads();
    return projectWrite(activeThreadId, async () => {
      requireIdleThreads();
      if (!threads) throw Error("thread_manifest_missing");
      await assertThreadReceiptsSettled(root, await threads.readManifest(taskId));
      const next = await (remove ? threads.deleteThread(taskId, id) : threads.archiveThread(taskId, id));
      if (remove) {
        await chats.get(id)?.close();
        chats.delete(id);
      }
      activeThreadId = next.activeThreadId;
      if (!chats.has(activeThreadId))
        chats.set(activeThreadId, await threadContext.run(activeThreadId, () => openChat(activeThreadId)));
      syncChanged();
      return next;
    });
  }

  return {
    ...scopedApi(),
    liveAssetStatus,
    executeHostAction,
    // Main-only. Never send the directory or session generation to the renderer.
    hostActionBinding() {
      const chat = chats.get(activeThreadId);
      const state = chat?.syncState();
      if (!state?.lastCommittedTurnId || state.lastTurnOutcome?.status !== "completed" ||
          closing || !ownsProject() || reconnectNeeded || turns.size || state.activeTurnId ||
          state.pendingSaveTurnId || chat?.requiresReopen() || memory.snapshot().recovery_required ||
          memory.snapshot().disk_reopen_required || transactions.owner() || transactions.mixFrozen() || listening.pending()) return;
      return { ...styleBinding(), threadId: activeThreadId, turnId: state.lastCommittedTurnId };
    },
    async verifyRecoveryDisk(source: RecoverySource) {
      return (await settleRecovery(source)).verified;
    },
    async verifyAndContinueInNewThread(source: RecoveryConfirmation) {
      const { verificationDigest, engineRevision, ...origin } = source;
      return (await settleRecovery(origin, { verificationDigest, engineRevision })).view!;
    },
    getSyncState(id = activeThreadId) {
      if (!chats.has(id)) throw Error("thread_not_open");
      return threadContext.run(id, getSyncState);
    },
    listThreads: () => threads?.listThreads(taskId) ?? Promise.resolve([]),
    async readThreadHistory(id = activeThreadId) {
      if (threads) {
        const m = await threads.readManifest(taskId);
        if (!m.threads.some(t => t.threadId === id)) throw Error("thread_not_found");
      }
      const chat = chats.get(id);
      if (chat) return chat.readHistory();
      if (!threads) throw Error("thread_not_found");
      // Observation must not normalize a history or settle a receipt.
      return await readJson(threadPaths(root, id).historyFile) ?? emptyHistory();
    },
    async forThread(id: string) {
      await visit({ id, activate: false });
      return scopedApi(id);
    },
    async switchThread(id: string) {
      return projectView(await visit({ id, activate: true }));
    },
    createThread(title = "新对话") {
      return projectWrite(activeThreadId, async () => projectView(await visit({ title })));
    },
    renameThread(id: string, title: string) {
      return projectWrite(activeThreadId, () => threads!.renameThread(taskId, id, title));
    },
    restoreThread(id: string) {
      return projectWrite(activeThreadId, () => threads!.restoreThread(taskId, id));
    },
    archiveThread: (id: string) => retireThread(id, false),
    deleteThread: (id: string) => retireThread(id, true),
    async saveForFork() {
      requireIdleThreads();
      return projectWrite(activeThreadId, async () => {
        requireIdleThreads();
        const manifest = await threads!.readManifest(taskId);
        await assertDiskSettled(root, manifest);
        await flushTurn();
        await api.saveProject();
        await assertDiskSettled(root, manifest);
      });
    },
    async close() {
      closing = true;
      for (const turn of turns.values()) turn.cancel.abort();
      mediaReadShutdown.abort();
      transactions.close();
      referenceJob?.abort();
      setupJob?.abort();
      cancelExports();
      await Promise.allSettled([...exportJobs.values()].map(job => job.work));
      await Promise.all([...chats.values()].map(chat => chat.close()));
      try {
        await writes;
        await visits;
        await projectQueue;
        for (const chat of chats.values()) await chat.flushEditCursor();
        await updateEdits(value => value);
      } finally {
        await discardMidi().catch(() => {});
        clearPreviews();
        session.dispose();
        await closeClient();
        await ledger.close();
      }
    },
  };
}

export function summarizeProjectResult(state: ProjectExtent & { name?: string; title?: string; revision: number }): ProjectResultSnapshot {
  const { timeline, revision, tracks } = state;
  const title = [state.name, state.title].map(value => typeof value === "string" ? value.trim() : "")
    .find(value => value && value !== "我的创作" && value.toLowerCase() !== "untitled");
  const { bpm, numerator, denominator } = timeline;
  return { ...(title ? { title } : {}), revision, trackCount: tracks.length,
    barCount: projectBars(state), bpm, numerator, denominator };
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

function containsRestore(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "music_project") return args.action === "checkpoint_restore";
  return tool === "music_batch" && normalizeBatchSteps(args.steps).some(step => containsRestore(String(step.op), step));
}

function changesTaskProject(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "music_project") return ["create", "open", "close"].includes(String(args.action));
  return tool === "music_batch" && normalizeBatchSteps(args.steps).some(step => changesTaskProject(String(step.op), step));
}

function usesRecordingMedia(tool: string, args: Record<string, unknown>): boolean {
  if (tool === "music_arrange") return args.action === "import_audio" &&
    String(args.media_ref).startsWith("media/" + vocalFilePrefix + "-");
  return tool === "music_batch" && normalizeBatchSteps(args.steps).some(step => usesRecordingMedia(String(step.op), step));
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
    name === "music_audition_render" || name === "music_mix" ||
    name === "music_analyze" && /^(audio|stem_audit)/.test(String(params.mode)) ||
    name === "music_style" && ["learn_audio", "learn_form_audio", "learn_reference_bundle"].includes(String(params.action)) ||
    name === "music_project" && params.action === "checkpoint_restore" ||
    name === "music_sound" && ["preview", "calibrate"].includes(String(params.action)) ||
    name === "music_batch" && Array.isArray(params.steps) &&
      params.steps.some((step) => step && typeof step === "object" && long(String(step.op), step));
  return long("music_" + request.operation, input ?? {}) ? 180_000 : 75_000;
}

type ManualEditLog = {
  version: 1;
  headSeq: number;
  floorSeq: number; // Highest sequence no longer retained.
  baselineGeneration: number;
  baselineNote?: string;
  edits: ManualEdit[];
  watermarks: Record<string, ManualEditCursor>;
};
const manualEditLimit = 128;
const manualEditBytes = 64 * 1024;
const manualEditWatermarkLimit = 256;

function editNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function nextEditNumber(value: number): number {
  if (!editNumber(value + 1)) throw Error("manual_edit_sequence_exhausted");
  return value + 1;
}
function editObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validateEditCursor(cursor: unknown, log: ManualEditLog): asserts cursor is ManualEditCursor {
  if (!editObject(cursor) || !editNumber(cursor.ackedSeq) || !editNumber(cursor.baselineGeneration))
    throw Error("invalid_manual_edit_cursor");
  if (cursor.ackedSeq > log.headSeq || cursor.baselineGeneration > log.baselineGeneration)
    throw Error("manual_edit_cursor_ahead");
}
function boundedManualEdits(log: ManualEditLog): ManualEditLog {
  let start = log.edits.length;
  let bytes = 2; // JSON array brackets.
  let floorSeq = log.headSeq;
  while (start > 0 && log.edits.length - start < manualEditLimit) {
    const edit = log.edits[start - 1];
    bytes += Buffer.byteLength(JSON.stringify(edit)) + Number(start < log.edits.length);
    if (bytes > manualEditBytes || edit.seq !== floorSeq) break;
    start--;
    floorSeq--;
  }
  // Retention follows the size limits alone. Chat history remains the durable
  // source for watermarks that age out of this bounded index.
  const watermarks = Object.entries(log.watermarks)
    .filter(([, cursor]) => cursor.baselineGeneration === log.baselineGeneration && cursor.ackedSeq >= floorSeq)
    .slice(-manualEditWatermarkLimit)
    .map(([id, { ackedSeq, baselineGeneration }]) => [id, { ackedSeq, baselineGeneration }]);
  return {
    version: 1, headSeq: log.headSeq, floorSeq, baselineGeneration: log.baselineGeneration,
    ...(log.baselineNote !== undefined && { baselineNote: log.baselineNote }),
    edits: log.edits.slice(start), watermarks: Object.fromEntries(watermarks),
  };
}
async function loadPendingEdits(file: string): Promise<PendingEdits | ManualEditLog> {
  const raw = await readJson(file);
  if (raw === undefined) return { lastIssuedSeq: 0, lastAckedSeq: 0, edits: [] };
  if (!editObject(raw)) throw Error("invalid_pending_manual_edits");
  const versioned = Object.hasOwn(raw, "version");
  const head = versioned ? raw.headSeq : raw.lastIssuedSeq;
  const floor = versioned ? raw.floorSeq : raw.lastAckedSeq;
  if (!editNumber(head) || !editNumber(floor) || floor > head || !Array.isArray(raw.edits) ||
      !raw.edits.every((edit, index, edits) => editObject(edit) && editNumber(edit.seq) &&
        edit.seq > (edits[index - 1]?.seq ?? floor) && edit.seq <= head &&
        (!versioned || edit.seq === floor + index + 1) &&
        editNumber(edit.revision) && typeof edit.summary === "string" && editNumber(edit.timestamp) &&
        (edit.trackId === undefined || typeof edit.trackId === "string")))
    throw Error("invalid_pending_manual_edits");
  if (!versioned) return raw as PendingEdits;
  const log = raw as ManualEditLog;
  if (log.version !== 1 || !editNumber(log.baselineGeneration) || !editObject(log.watermarks) ||
      head - floor !== log.edits.length ||
      (log.baselineGeneration !== 0 && (typeof log.baselineNote !== "string" || !log.baselineNote)) ||
      (log.baselineNote !== undefined && (typeof log.baselineNote !== "string" || log.baselineNote.length > 256)))
    throw Error("invalid_pending_manual_edits");
  for (const [id, cursor] of Object.entries(log.watermarks)) {
    if (id !== "" && !/^thread-[0-9a-f]{32}$/.test(id)) throw Error("invalid_manual_edit_cursor");
    validateEditCursor(cursor, log);
  }
  return log;
}

function forkOutcome(outcome: TurnOutcome) {
  const { writeReceipts, suggestion, failure, activity, ...settled } = outcome;
  const cleanActivity = activity && { ...activity, tools: (activity.tools ?? []).map(tool => {
    const { threadId, ...event } = tool as ChatToolEvent;
    return event;
  }) };
  if (!failure) return { ...settled, activity: cleanActivity };
  const { writeReceipts: receipts, suggestion: recoveryHint, resume, ...historicalFailure } = failure;
  return { ...settled, activity: cleanActivity, failure: { ...historicalFailure, retryable: false } };
}

async function inheritForkThreads(source: string, staging: string, manifest: ThreadManifest, taskId: string) {
  const ids = new Map(manifest.threads.map(thread => [thread.threadId, "thread-" + randomUUID().replaceAll("-", "")]));
  const base = join(staging, "threads");
  const now = Date.now();
  await mkdir(base, { mode: 0o700 });
  const threads: ThreadManifest["threads"] = [];
  for (const thread of manifest.threads) {
    const id = ids.get(thread.threadId)!;
    const target = threadPaths(staging, id);
    await mkdir(dirname(target.historyFile), { mode: 0o700 });
    const historyFile = threadPaths(source, thread.threadId).historyFile;
    const stored = await readJson(historyFile) as ChatHistory | unknown[] | undefined;
    if (stored !== undefined) {
      // Normalize in memory so recovery records never enter the staging tree.
      const original = Array.isArray(stored) ? { ...emptyHistory(), messages: repairHistory(stored) }
        : { ...stored, messages: repairHistory(stored.messages) };
      reconcileTurnSnapshots(original);
      const compaction = original.compaction && {
        ...original.compaction, anchor: "", lockedScopes: [], calibration: undefined,
      };
      const turnSnapshots = original.turnSnapshots && Object.fromEntries(
        Object.entries(original.turnSnapshots).map(([turn, { session_id, manualEdits, ...snapshot }]) => [turn, snapshot]));
      await writeJsonAtomic(target.historyFile, {
        ...emptyHistory(), messages: original.messages, compaction, turnSnapshots,
        lastCommittedTurnId: original.lastCommittedTurnId,
        lastTurnOutcome: original.lastTurnOutcome && forkOutcome(original.lastTurnOutcome),
        turnOutcomes: original.turnOutcomes && Object.fromEntries(
          Object.entries(original.turnOutcomes).map(([turn, outcome]) => [turn, outcome && forkOutcome(outcome)])),
      });
    }
    const { messages, replies, turnIds, sentAt, readOnlyTurns, creationModes, compaction } = thread.state;
    threads.push({
      threadId: id, title: thread.title, status: thread.status, createdAt: now, updatedAt: now, lastAccessedAt: 0,
      state: { messages, replies, turnIds, sentAt, readOnlyTurns, creationModes, compaction,
        draft: "", queue: [], lastAckedEditSeq: 0 },
    });
  }
  const { groupId, title, customTitle, projectName } = manifest.project;
  await writeJsonAtomic(join(base, "manifest.json"), {
    version: 1, project: { id: taskId, groupId, title: title + " · 分支", customTitle, projectName },
    defaultThreadId: ids.get(manifest.defaultThreadId)!, activeThreadId: ids.get(manifest.activeThreadId)!, threads,
  } satisfies ThreadManifest);
}

export async function migrateForkContext(
  source: string, staging: string, sourceRef: string, targetRef: string, taskId: string, manifest?: ThreadManifest,
) {
  await assertDiskSettled(source, manifest);
  if (manifest) await inheritForkThreads(source, staging, manifest, taskId);
  // The reference library, source associations and receipts belong to the original task.
  // The fork only inherits readable audio sources, which can be analyzed in its own library.
  await new WorkbenchStateStore(staging, taskId, "lite").update({
    active_project_ref: targetRef,
    reference_bundle_id: undefined, reference_preview_id: undefined, reference_pack_id: undefined,
  });
  const memoryFile = join(source, "music_invariants.json");
  if (await readJson(memoryFile) !== undefined) {
    const original = await MusicInvariantsMemory.loadFromFile(memoryFile);
    const memory = MusicInvariantsMemory.fromSnapshot({
      ...original.snapshot(),
      session_id: undefined, project_group_id: undefined, project_operation_id: undefined, calibration_evidence: undefined, anchor_gate: undefined,
      audit_revision: undefined, export_revision: undefined, active_checkpoint_id: undefined,
      checkpoints: [], transition_ids: undefined, transition_boundaries: undefined,
      recovery_required: undefined, disk_reopen_required: undefined,
    });
    memory.invalidateEvidence();
    await memory.saveToFile(join(staging, "music_invariants.json"));
  }
  await writeJsonAtomic(join(staging, "pending-manual-edits.json"), {
    version: 1, headSeq: 0, floorSeq: 0, baselineGeneration: 0, edits: [], watermarks: {},
  } satisfies ManualEditLog);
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
    if (reference.startsWith(referencePrefix)) {
      const file = reference.slice(referencePrefix.length);
      if (!isWorkspaceRelativePath(file)) throw Error("invalid_fork_audio_reference");
      if (!Object.hasOwn(referenceAudioTypes, extname(file).toLowerCase())) continue;
      const target = await copyAsset(join(root, "references", file), "references/" + file, false)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.message !== "invalid_fork_audio_source") throw error;
        });
      if (!target) continue;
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
