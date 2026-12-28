import { constants, writeFileSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { isWorkspaceRelativePath, type CapabilityRequest, type MusicInvariantsMemory, type StdioMcpClient } from "../../music_agent_core/index.ts";
import { masterHeadroom, measureWavPeak, TruePeakMeter, vocalBundleManifestSchema } from "../../music_integration/index.ts";
import { PEAK_LIMIT_DBTP, projectError, type PeakGate } from "./candidate-project.ts";
import { checkExportSpace, selectHandoffMidi, songMarkdown, stagePortableProject, type FullMaster } from "./delivery.ts";
import {
  audioPresets, scoreGrids, type AudioPreset, type ExportFormat, type ExportResult, type MasterReading,
  type ScoreGrid, type Summary, type VocalBundleExportRequest, type VocalBundleExportResult,
} from "./desktop-types.ts";
import { checkedVocalBundleRequest } from "./host-action-bridge.ts";
import {
  classifyExportError, decodeExportAudio, encodeExportAudio, ExportAudioError, nativeAudioFFmpeg, probeExportEncoder,
} from "./native-audio.ts";
import { readSongMeta } from "./preferences.ts";
import { musicXML, scoreParts } from "./score.ts";
import { scorePages } from "./score-pages.ts";
import { barBeat, beatSeconds, projectBars, type ProjectExtent } from "./transport.ts";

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

function stemFileName(index: number, trackName: string) {
  const cleaned = trackName.replace(/[\p{Cc}\p{Cf}<>:"/\\|?*]/gu, "-").trim();
  const short = Array.from(cleaned).slice(0, 48).join("").replace(/[. ]+$/u, "");
  return `${String(index + 1).padStart(2, "0")} ${short || "未命名音轨"}.wav`;
}

type DeliveryDependencies = {
  root: string;
  resources: string;
  engineBinary: string;
  refFile: string;
  exportCancelDir: string;
  windowsEnv: NodeJS.ProcessEnv;
  builtinGM: string;
  runProject<T>(work: () => Promise<T>): Promise<T>;
  recoverRead<T>(read: () => Promise<T>): Promise<T>;
  readSummary(): Promise<Record<string, any>>;
  render(request: CapabilityRequest): Promise<Record<string, any>>;
  invokeMcpTool: StdioMcpClient["invokeMcpTool"];
  activeHostAction(): { check(): void } | undefined;
  scoreMemory(): Pick<ReturnType<MusicInvariantsMemory["snapshot"]>,
    "key" | "mode" | "key_unspecified" | "sections">;
};

export function createVocalDeliveryService({
  root, resources, engineBinary, refFile, exportCancelDir, windowsEnv, builtinGM,
  runProject, recoverRead, readSummary, render: renderCapability, invokeMcpTool, activeHostAction, scoreMemory: readScoreMemory,
}: DeliveryDependencies) {
  let fullMaster: FullMaster | undefined;
  const exportJobs = new Map<string, { abort: AbortController; work: Promise<ExportResult | VocalBundleExportResult> }>();
  const cancelExports = () => { for (const job of exportJobs.values()) job.abort.abort(); };

  async function privateRenderDirectory(prefix: string) {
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
    const host = activeHostAction();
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
          temporary = await privateRenderDirectory(prefix);
          signal.throwIfAborted();
          host?.check();
          const result = await renderCapability({
            operation: "audition_render", operation_id: randomUUID(), expected_revision: state.revision,
            input: { action: "render_bundle", directory, session_id: state.session_id,
              deliverables: request.deliverables, vocal_track_ids: request.vocalTrackIds,
              master_trim_db: request.masterTrimDb, tail_seconds: request.tailSeconds },
            deadline: Date.now() + 180_000,
          });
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
              const catalog = await invokeMcpTool("music_sound", { action: "catalog", operation_id: randomUUID() });
              for (const resource of catalog.resources ?? [])
                if (resource.resource_digest) legacyDigests.set(resource.sound_id, resource.resource_digest);
            }
          }
          const prefix = ".tmp/export-" + jobId;
          temporary = await privateRenderDirectory(prefix);
          signal.addEventListener("abort", cancelRender, { once: true });
          renderDeadline = setTimeout(() => abort.abort(new ExportAudioError("export_timeout")), 15 * 60_000);
          renderDeadline.unref();
          const routedMidi = handoff && track_ids && (before.mix_buses?.sends?.length || before.mix_buses?.sidechains?.length);
          async function render(action: string, input: Record<string, unknown>) {
            checkCancelled();
            // Formal exports have private artifacts and bypass the audition and delivery observers.
            const result = await renderCapability({
              operation: "audition_render", operation_id: randomUUID(), expected_revision: before.revision,
              input: { action, session_id: before.session_id, export_job_id: jobId,
                ...(track_ids === undefined || action === "export_midi" && routedMidi ? {} : { track_ids }), ...input },
              deadline: Date.now() + 17 * 60_000,
            });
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
            input => invokeMcpTool("music_inspect", input, signal), signal) : undefined;
          const after = await readSummary();
          if (before.revision !== after.revision || before.session_id !== after.session_id || before.catalog_revision !== after.catalog_revision)
            throw Error("导出期间工程已更新，请重新导出。");
          if (full && !track_ids && master_trim_db === undefined)
            rememberMaster(before, full.engine.ebu_r128);
          const scoreMemory = parts && readScoreMemory();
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

  return {
    exportFiles, exportVocalBundle, cancelExport, cancelExports, rememberMaster, privateRenderDirectory,
    clearMaster() { fullMaster = undefined; },
    settleExports: () => Promise.allSettled([...exportJobs.values()].map(job => job.work)),
  };
}
