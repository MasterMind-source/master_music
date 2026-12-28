import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  createSkillStore, type AudioReadingOverrides, type AudioReadingStore, type MusicInvariantsMemory,
  type ReferenceSkillGrant, type StdioMcpClient, type WorkbenchCommands, type WorkbenchStateStore,
} from "../../music_agent_core/index.ts";
import { redactSecretsAndHostPaths } from "../../music_agent_core/packages/runtime-core/src/security.ts";
import {
  amtCacheDirectory, hasReferenceHarmonyEvidence, openCachedStem, recipeSkeletonSchema,
  type AudioReferenceBundle, type CheckpointStore, type MidiStagingStore, type ReferenceBundle,
} from "../../music_integration/index.ts";
import type { projectTransactions } from "./candidate-project.ts";
import { readJson, writeJsonAtomic } from "./context-manager.ts";
import type {
  AmtStatus, HostAction, HostActionResult, ReferenceAsset, ReferenceBundleEntry, ReferenceCalibrationInput,
  ReferenceDraft, ReferenceHarmonySource, ReferenceImportInput, ReferenceImportReceipt, ReferenceRange, ReferenceReading,
  ReferenceSkillDraft, ReferenceSourceMode, ReferenceStem, StyleGuidance, StyleRequest, Summary,
} from "./desktop-types.ts";
import { isReferenceMeter } from "./desktop-types.js";
import { checkSlash, type HostActionBinding } from "./host-action-bridge.ts";
import { blockRawRecording, checkOutboundAudioFile, type AudioClipRange, type ListeningAudioSource, type ListeningSource } from "./native-audio.ts";
import { PreviewFile, type ReferenceAudioType } from "./preview-file.ts";
import { projectBars } from "./transport.ts";
import { commandPhase, plainSkeleton, styleSkeletonDraft, taskGuidance, type StyleBinding } from "./workspace-task.ts";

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

export async function resolveAmtEnvironment(root: string, resources: string) {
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
  return { amtEnv, managedModelDir };
}

export const referenceAudioTypes: Readonly<Record<string, ReferenceAudioType>> = {
  ".wav": "audio/wav", ".flac": "audio/flac", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
};
const workspaceReferenceFile = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.(?:wav|flac|mp3|ogg|m4a)$/u;
export const referencePrefix = "ref://workspace_refs/";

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

const referenceSelector = (asset: ReferenceAsset) => asset.previewId ? { preview_id: asset.previewId } : { bundle_id: asset.bundleId };

type RestylePlan = { styleId: string; options: Record<string, unknown>; skeleton?: ReturnType<typeof recipeSkeletonSchema.parse> };
export type RestyleExecution = { binding: StyleBinding; signal: AbortSignal; protectionId?: string };

type ReferenceDependencies = {
  root: string;
  resources: string;
  taskId: string;
  amt: Awaited<ReturnType<typeof resolveAmtEnvironment>>;
  windowsEnv: NodeJS.ProcessEnv;
  audioReadings: Pick<AudioReadingStore, "list">;
  midiStaging: Pick<MidiStagingStore, "stageFile" | "discard">;
  store: Pick<WorkbenchStateStore, "load">;
  memory: Pick<MusicInvariantsMemory, "snapshot">;
  workbench(): Pick<WorkbenchCommands, "readReference" | "bindReferenceBundle" | "calibrateReading" | "previewMidiReference" |
    "previewReference" | "saveReferencePreview" | "run" | "executeRestyle" | "executeImitate">;
  arrangement(): ReturnType<CheckpointStore["arrangement"]>;
  call(tool: string, input: Record<string, unknown>): Promise<Record<string, any>>;
  runProject<T>(work: () => Promise<T>): Promise<T>;
  recoverRead<T>(read: () => Promise<T>): Promise<T>;
  invokeMcpTool: StdioMcpClient["invokeMcpTool"];
  readAmtProviders(signal?: AbortSignal): Promise<Record<string, any>>;
  reconnect(): Promise<void>;
  lostSession(error: unknown): boolean;
  markReconnectNeeded(): void;
  freezeWrites(): Promise<void>;
  transactions: Pick<ReturnType<typeof projectTransactions>, "cancelVocalPreview" | "beforeManualWrite">;
  summary(): Promise<Record<string, any>>;
  recordEdit(revision: number, description: string): Promise<void>;
  requiresReopen(): boolean;
  checkChatText(text: string): void;
  activeHostAction(): { check(): void; signal: AbortSignal } | undefined;
  styleBinding(): StyleBinding;
  stillBound(binding: StyleBinding): boolean;
  runRestyle<T>(context: RestyleExecution, work: () => T): T;
  needsHostInput(code: string, message: string, ...missingFields: string[]): HostActionResult;
};

export function createReferenceWorkflow({
  root, resources, taskId, amt: { amtEnv, managedModelDir }, windowsEnv,
  audioReadings, midiStaging, store, memory, workbench, arrangement, call, runProject, recoverRead, invokeMcpTool,
  readAmtProviders, reconnect, lostSession, markReconnectNeeded, freezeWrites, transactions, summary, recordEdit,
  requiresReopen, checkChatText, activeHostAction, styleBinding, stillBound, runRestyle, needsHostInput,
}: ReferenceDependencies) {
  let referenceReading: ReferenceSource | undefined;
  let referenceJob: AbortController | undefined;
  let setupJob: AbortController | undefined;
  let loadedAmt: { device?: "cpu" | "cuda"; weights: Record<string, string> } = { weights: {} };
  const amtWorker = join(resources, "amt_worker.py");
  const amtInstaller = join(resources, "amt_setup.py");
  const amtProcessEnv = () => ({
    ...windowsEnv, ...amtEnv, PATH: process.env.PATH, LANG: "C", LC_ALL: "C", HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1",
  });
  const guidance = taskGuidance<{ plan: RestylePlan } | { grant: ReferenceSkillGrant }>();

  async function getAmtStatus(signal?: AbortSignal): Promise<AmtStatus> {
    const { providers } = await readAmtProviders(signal) as { providers: AmtStatus["providers"] };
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

  async function listReferenceBundles(): Promise<ReferenceBundleEntry[]> {
    const { bundles, bundle_names } = await call("music_style", { action: "list_reference_bundles" }) as {
      bundles: ReferenceBundle["manifest"][]; bundle_names?: Record<string, string>;
    };
    return bundles.map(m => ({ bundle_id: m.bundle_id, validity: m.validity, name: bundle_names?.[m.bundle_id] ?? m.bundle_id,
      ...(m.schema_version === 1 && { analyzed_range_seconds: m.analyzed_range_seconds }) }));
  }

  async function reference(file: string) {
    const ext = extname(file).toLowerCase();
    const info = await stat(file);
    if (!info.isFile() || info.size > 256 * 1024 * 1024 ||
        !Object.hasOwn(referenceAudioTypes, ext)) throw Error("无效参考音频");
    const name = randomUUID() + ext;
    await mkdir(join(root, "references"), { recursive: true, mode: 0o700 });
    await checkOutboundAudioFile(file);
    activeHostAction()?.check();
    const target = join(root, "references", name);
    await copyFile(file, target, constants.COPYFILE_EXCL);
    try {
      await checkOutboundAudioFile(target);
      activeHostAction()?.check();
    }
    catch (error) {
      await rm(target, { force: true });
      throw error;
    }
    return referencePrefix + name;
  }
  async function readReferenceSource(ref: string, name: string, segment?: ReferenceRange): Promise<ReferenceSource> {
    const { report, entry } = await workbench().readReference(ref, segment);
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

  async function referenceDraft(asset: ReferenceAsset, listeningNote?: string): Promise<ReferenceSkillDraft> {
    if (listeningNote) checkChatText(listeningNote);
    const draft = await call("music_style", { action: "export_reference_fact_draft", ...referenceSelector(asset) }) as ReferenceSkillDraft;
    return { ...draft, ...(listeningNote?.trim() ? { listeningNote: listeningNote.trim() } : {}) };
  }

  async function restyleSkeleton(supplied?: unknown) {
    const blueprint = (await arrangement())?.blueprint;
    const parsed = recipeSkeletonSchema.safeParse(supplied ?? (blueprint && {
      key: blueprint.key,
      sections: blueprint.sections.map(({ id, name, start_bar, end_bar, harmony_progression }) =>
        ({ section_id: id ?? name, start_bar, end_bar, chords: harmony_progression })),
    }));
    return parsed.success ? parsed.data : undefined;
  }

  async function applyRestyle(plan: RestylePlan & { skeleton: NonNullable<RestylePlan["skeleton"]> },
    binding: StyleBinding, signal: AbortSignal) {
    const context: RestyleExecution = { binding, signal };
    const input = { ...plan.options, source_skeleton: plan.skeleton, skeleton_confirmed: true, allow_lead_swing: false };
    const result = await runRestyle(context, () => workbench().executeRestyle(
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
      if (!stillBound(binding) || requiresReopen() || memory.snapshot().recovery_required)
        throw Error("工程已更新，请重新开始引导。");
    };
    check();
    const reply = (kind: StyleGuidance["kind"], phase: StyleGuidance["phase"], message: string): StyleGuidance =>
      ({ taskId, token, revision: styleBinding().revision, kind, phase, message });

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
        await workbench().run("transcribe", request.text, message => messages.push(message), signal);
        return reply("transcribe", "reference", messages.join("\n"));
      }
      if (request.kind === "imitate") {
        const result = await workbench().executeImitate(request.text, signal);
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
      const result = await workbench().executeRestyle(expert ? "style=" + expert[1] : request.text.trim(), {}, signal);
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

  function takeReference(actionId: string, revision: number) {
    const binding = styleBinding();
    if (revision !== binding.revision) throw Error("参考创作已过期，请重新选择。");
    const selected = guidance.take(binding, actionId);
    if (!("grant" in selected) || selected.grant.actionId !== actionId) throw Error("参考技能未授权");
    return { selectedIds: [selected.grant.id], generation: { actionId, grants: [selected.grant] } };
  }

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
      await readReference(file);
      check();
      source = referenceReading!;
    }
    const reading = source.summary;
    if (transcribe && reading.source_type !== "midi" && !source.preview) {
      check();
      referenceReading = source;
      const draft = await extractReference(reading.reading_key, {}, undefined, signal);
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

  async function executeConfirmedAction(
    action: Extract<HostAction, { kind: "style" | "blend" | "restyle" | "reference" | "transcribe" }>,
    binding: HostActionBinding, check: () => void, signal: AbortSignal, pick: () => Promise<string | undefined>,
  ): Promise<HostActionResult> {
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
            const bundleId = await saveReference(params.assetId, false, signal);
            return { status: "succeeded", asset: { bundleId }, message: "已保存参考素材 " + bundleId + "。" };
          } catch (error) {
            if ((error as Error).message !== "low_confidence_reference_requires_review") throw error;
            return needsHostInput("low_confidence_reference_requires_review", "请试听并在参考曲面板核对低置信度预览。", "review");
          }
        }
      }
    }
    return hostReadReference(pick, check, signal, true, action.params.assetId);
  }

  async function readReference(file: string): Promise<ReferenceReading> {
    const host = activeHostAction();
    host?.check();
    if (/\.midi?$/i.test(file)) {
      const staged = await midiStaging.stageFile(file);
      try {
        host?.check();
        const result = await workbench().previewMidiReference({ ...staged, name: basename(file).slice(0, 160) }, host?.signal);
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
  }

  async function currentReference() {
    if (!referenceReading) {
      const { reference_bundle_id } = await store.load();
      if (reference_bundle_id) {
        const saved = await loadSavedReference(reference_bundle_id).catch(() => undefined);
        referenceReading ??= saved;
      }
    }
    return referenceReading ? { ...referenceReading.summary, preview: referenceReading.preview?.draft } : null;
  }

  async function selectReferenceBundle(bundleId: string) {
    const saved = await loadSavedReference(bundleId);
    if (saved.summary.bundle?.validity === "valid") {
      // Upgrade older bundles with a usable locator while it is still in the reading cache.
      await saveSourceAssociation(bundleId, saved).catch(() => {});
      await workbench().bindReferenceBundle(bundleId).catch(() => { saved.summary.binding_pending = true; });
    }
    referenceReading = saved;
    return saved.summary;
  }

  async function readReferenceRange(reference: string, range: ReferenceRange | null) {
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
  }

  async function listeningReferenceSource(source: Extract<ListeningSource, { kind: "reference" }>, range: AudioClipRange): Promise<ListeningAudioSource | null> {
    const reading = referenceReading;
    if (!reading || reading.summary.reading_key !== source.readingKey ||
        range.start < reading.summary.range.start || range.end > reading.summary.range.end) return null;
    const playback = await openReferenceAudio(source.referenceId).catch(error => {
      if (error?.code === "raw_recording_outbound_blocked") throw error;
      return null;
    });
    return playback && { ...playback, expectedSha256: reading.sha256 };
  }

  async function setupAmtRuntime(source: string) {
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
        await reconnect();
      }
      return await getAmtStatus(abort.signal);
    } finally {
      setupJob = undefined;
    }
  }

  async function importReferenceTracks(input: ReferenceImportInput): Promise<ReferenceImportReceipt> {
    transactions.cancelVocalPreview();
    const receipt = await runProject(async () => {
      if (memory.snapshot().recovery_required || requiresReopen()) throw Error("recovery_required");
      await transactions.beforeManualWrite();
      const reference_import = { import_id: input.importId, track_indexes: input.trackIndexes,
        insert_beat: input.insertBeat ?? 0, apply_tempo_map: input.applyTempoMap ?? false };
      const send = (reconcile_only: boolean) => invokeMcpTool("music_style", {
        action: "import_reference_tracks", operation_id: input.importId, ...referenceSelector(input), expected_revision: input.revision,
        reference_import: { ...reference_import, reconcile_only },
      }, undefined, 75_000);
      let response: Record<string, any>;
      try {
        response = await send(false);
      } catch (error) {
        if (lostSession(error)) markReconnectNeeded();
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
  }

  async function extractReference(reading: string, { bpm, meter, downbeat_seconds, trim_leading_silence, chords }: ReferenceCalibrationInput, source_mode?: ReferenceSourceMode, signal?: AbortSignal): Promise<ReferenceDraft> {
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
        const result = await workbench().previewMidiReference({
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
        const entry = await workbench().calibrateReading(reading, {
          ...(effectiveBpm !== undefined ? { bpm: effectiveBpm } : {}),
          ...(effectiveMeter ? { meter: { numerator, denominator } } : {}),
          ...(downbeat !== undefined ? { downbeat_seconds: downbeat } : {}),
        });
        source.summary.calibration = referenceCalibration(entry.user_overrides);
      }
      active.throwIfAborted();
      const { preview_id, bundle, amt_device, loaded_trusted_weights } = await workbench().previewReference(reading, "auto", source.summary.name,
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
  }

  async function saveReference(preview: string, allowLowConfidence: boolean, signal?: AbortSignal) {
    const source = referenceReading;
    if (source?.preview?.id !== preview) throw Error("参考预览已变更，请重新提取并核对");
    if (!source.preview.savable) throw Error("参考曲缺少可用的旋律或和弦，请校准后重新提取");
    // Publish the locator before the bundle so a failed pointer update still permits full recovery.
    await saveSourceAssociation(source.preview.bundleId, source);
    activeHostAction()?.check();
    const bundleId = await workbench().saveReferencePreview(preview, allowLowConfidence, undefined, signal);
    if (referenceReading === source) {
      const saved = await loadSavedReference(bundleId).catch(() => undefined);
      if (referenceReading === source) referenceReading = saved;
    }
    return bundleId;
  }

  async function referenceHarmonySources(): Promise<ReferenceHarmonySource[]> {
    const { harmony_sources } = await call("music_style", { action: "list_reference_bundles", include_harmony_sources: true });
    return harmony_sources ?? [];
  }

  return {
    reference, readReference, currentReference, listReferenceBundles, selectReferenceBundle, readReferenceRange,
    referenceAudio: openReferenceAudio, listeningReferenceSource, getAmtStatus, setupAmtRuntime,
    cancelAmtSetup: () => setupJob?.abort(),
    cancelReferencePreview: () => referenceJob?.abort(),
    getReferenceStems: openReferenceStems,
    generateReferenceSkillDraft: referenceDraft,
    importReferenceTracks, extractReference, saveReference, referenceHarmonySources,
    activeSource: () => referenceReading,
    styleCommand, cancelGuidance: guidance.clear, takeReference, executeConfirmedAction,
  };
}
