import { masterHeadroom } from '../core/true-peak.js';
import type { AudioOperation } from './tool-validation.js';
import { balanceOption } from '../core/balance-option.js';
import { extractReferenceBundle, type ReferenceBundleLibrary } from '../core/reference-bundle.js';
import type { SoundCapabilityIndex } from '../core/sound-capabilities.js';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { renderMeters, type EngineAdapter, type RenderMeters, type VocalQueryRequest } from '../core/engine-adapter.js';
import { IntegrationError, type Note, type TrackSummary } from '../core/contracts.js';
import { validateTranscriptionFileName, type Sandbox, type AudioSnapshotSource } from '../core/sandbox.js';
import { ingestAudio, type AudioDecodeProcessRegistry } from '../core/audio-ingest.js';
import { measureEnsembleBalance } from '../core/audition-loudness.js';
import { readAudioWithBeatGrid, type AudioReadingReport, type BeatGrid } from '../core/audio-reader.js';
import {
  extractStyleProfileFromAudioReading, extractFormProfileFromAudioReading,
} from '../core/audio-learner.js';
import { planTranscriptionImport } from '../core/transcription-timeline.js';
import type { AudioTranscriptionReport, TranscriptionRegistry } from '../core/audio-transcriber.js';
import { defaultExportRange, validateTimeline, rangeUnit, rangeToSamples, barsToBeats, barsToSamples, beatsToSamples, secondsToSamples } from '../core/time.js';
import { barAt, secondsBeat } from '../core/transport.js';
import {
  analyzeWavBuffer, inferRoleFromTrack, stemBandOverlap, auditFrames, concurrentBands, sectionLoudness, measureWavPeak,
  analyzeStemAudibility, analyzeStemAudibilityWithFiles, analyzeStemSignal, inspectNoteWindows, stemActivityWindows,
  type StemActivity, safeBackingBoostDb,
} from '../core/analysis.js';
import { resolveSoundboxBalancePolicy, soundboxRoleBalance } from '../core/arrangement-seams.js';
import { parseMidiBuffer } from '../core/midi-io.js';
import type { StyleLibrary } from '../core/style-engine.js';
import type { FormLibrary } from '../core/form-engine.js';
import { parseToolInput, vocalPage } from './tool-schemas.ts';
import type { BlueprintSetup } from './style-arrange-handlers.ts';

function checkAuditCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new IntegrationError('execution_failed', 'audit_cancelled');
}

export const AUDIO_EXPORT_TIMEOUT_MS = 120_000;

interface TranscriptionImportSummary {
  timeline: Parameters<typeof planTranscriptionImport>[1];
  tracks: TrackSummary[];
}

export type TranscriptionImportSubmit = <T>(
  scope: { projectPath: string | undefined; sessionId: string | undefined; expectedRevision: number },
  checkAbort: () => void,
  apply: (summary: TranscriptionImportSummary) => Promise<T>,
) => Promise<T>;

interface AudioDeliveryContext {
  adapter: EngineAdapter;
  sandbox: Sandbox;
  styles: StyleLibrary;
  forms: FormLibrary;
  referenceBundles: ReferenceBundleLibrary;
  soundCapabilities: SoundCapabilityIndex;
  transcriptions: TranscriptionRegistry;
  audioDecodeProcesses: AudioDecodeProcessRegistry;
  currentSessionId(): string | undefined;
  sid(input: any): string;
  summary(options?: { include_notes?: boolean; cache_roles?: boolean }): Promise<any>;
  rolesFor(sessionId: string): ReadonlyMap<string, string> | undefined;
  blueprintSetup(sessionId: string): BlueprintSetup | undefined;
  requestSignature(value: unknown): string;
  safeSlug(value: string): string;
  requireRecovery(): void;
  sanitizedError(error: unknown): IntegrationError;
  errorResponse(error: unknown): unknown;
}

export class AudioDeliveryHandlers {
  constructor(private readonly context: AudioDeliveryContext) {}

  async analyzeVocalNotes(input: VocalQueryRequest & { expected_revision?: number }, signal?: AbortSignal) {
    const { track_id, region_id, start_frame = 0, end_frame, max_notes = 64 } = input;
    // Already serialized by invoke. The adapter inherits the active candidate
    // route and verifies the media identity before serving even a cached page.
    const page = await this.context.adapter.vocalQuery({
      track_id, region_id, start_frame, end_frame, max_notes, include_pitch_frames: false, max_pitch_frames: 0,
    }, input.expected_revision, signal);
    const result = vocalPage.safeParse({
      ...page, has_more: page.has_more_notes, next_start_frame: page.next_note_start_frame,
    });
    if (!result.success || page.notes.length > max_notes || page.start_frame !== start_frame ||
        page.end_frame !== (end_frame ?? page.total_frames) || page.end_frame > page.total_frames ||
        (page.has_more_notes ? page.next_note_start_frame === null || page.next_note_start_frame <= start_frame ||
          page.next_note_start_frame >= page.end_frame : page.next_note_start_frame !== null))
      throw new IntegrationError('execution_failed', 'invalid_vocal_page');
    return { mode: 'vocal_notes', revision: this.context.adapter.getRevision(), track_id, region_id, ...result.data };
  }

  async executeAudioJob(name: string, operation: AudioOperation, input: object, signal: AbortSignal,
    submitImport: TranscriptionImportSubmit) {
    try {
      const parsed = parseToolInput(name, input);
      const checkAbort = () => {
        if (signal.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
      };
      checkAbort();
      if ((parsed.artifact === undefined) === (parsed.reference_path === undefined)) {
        throw new IntegrationError('invalid_input', 'audio_read_source_conflict');
      }
      let source: AudioSnapshotSource;
      if (parsed.reference_path !== undefined) {
        if (Object.hasOwn(input, 'session_id')) {
          throw new IntegrationError('invalid_input', 'audio_read_reference_forbids_session');
        }
        source = { kind: 'reference', referencePath: parsed.reference_path };
      } else {
        const sessionId = this.context.sid(parsed);
        if (parsed.session_id !== undefined && parsed.session_id !== this.context.currentSessionId()) {
          throw new IntegrationError('conflict', 'session_mismatch');
        }
        source = { kind: 'artifact', sessionId, artifact: parsed.artifact };
      }
      if (!Number.isFinite(parsed.start_seconds ?? 0) ||
          (parsed.end_seconds !== undefined && (!Number.isFinite(parsed.end_seconds) ||
            parsed.end_seconds <= (parsed.start_seconds ?? 0)))) {
        throw new IntegrationError('invalid_input', 'audio_analysis_range_invalid');
      }
      const importOptions = parsed.project_import;
      const importSession = importOptions ? this.context.currentSessionId() : undefined;
      const importProject = importOptions ? this.context.adapter.getProjectPath() : undefined;
      if (importOptions && (this.context.adapter.getEngineKind() !== 'lite' || !importProject || !importSession)) {
        throw new IntegrationError('precondition', 'transcription_import_requires_open_lite_project');
      }
      if (importOptions) this.context.adapter.checkRevision(importOptions.expected_revision);
      const output = parsed.output_artifact;
      if (output !== undefined) validateTranscriptionFileName(output);
      const scope = output !== undefined ? this.context.sandbox.captureTranscriptionScope(source) : undefined;
      const snapshot = await this.context.sandbox.readAuthorizedAudioSnapshot(source, undefined, signal);
      if (parsed.expected_sha256 !== undefined && parsed.expected_sha256.toLowerCase() !== snapshot.sha256) {
        throw new IntegrationError('conflict', 'audio_read_sha256_mismatch');
      }
      const audio = await ingestAudio(snapshot, this.context.audioDecodeProcesses, {
        startSeconds: parsed.start_seconds, endSeconds: parsed.end_seconds, signal,
      });
      const bundleCalibration = operation === 'learn_reference_bundle'
        ? parsed.calibration ?? await this.context.referenceBundles.calibration(snapshot.sha256, audio.range) : undefined;
      const effectiveOverrides = bundleCalibration?.overrides ?? parsed.overrides;
      const bpmHint = effectiveOverrides?.bpm ?? parsed.bpm_hint;
      const calibrated = effectiveOverrides;
      const downbeat = calibrated?.downbeat_seconds;
      if (downbeat !== undefined && (downbeat < audio.range.start || downbeat >= audio.range.end ||
          calibrated?.bpm === undefined || !calibrated.meter)) {
        throw new IntegrationError('invalid_input', 'reference_downbeat_requires_range_bpm_and_meter');
      }
      const { report: reading, beatGrid, originalBars } = await readAudioWithBeatGrid(audio, {
        bpm_hint: bpmHint, meter_hint: effectiveOverrides?.meter ?? parsed.meter_hint,
        calibrated_bar_grid: calibrated?.bpm !== undefined && calibrated.meter
          ? { bpm: calibrated.bpm, meter: calibrated.meter, downbeat_seconds: downbeat } : undefined,
        detail_level: operation === 'audio_read' ? parsed.detail_level : 'standard', signal,
      });
      checkAbort();
      if (operation === 'audio_read') return this.context.sandbox.sanitize(reading);
      if (operation === 'audio_transcribe') {
        const { midi, report, sourceBeatGrid } = await this.context.transcriptions.transcribe(audio, reading, {
          provider: parsed.provider, source_mode: parsed.source_mode, bpm_hint: bpmHint, signal, beatGrid, snapshot, decoder: this.context.audioDecodeProcesses,
        });
        const published = scope && await this.context.sandbox.publishTranscriptionMidi({
          scope, fileName: output, bytes: midi, overwrite: parsed.overwrite === true, signal,
          soundRegistry: this.context.adapter.getSoundRegistryPath(),
        });
        let projectImport;
        const raw = importOptions && report.raw_seconds;
        if (importOptions && raw) {
          projectImport = await submitImport({
            projectPath: importProject, sessionId: importSession, expectedRevision: importOptions.expected_revision,
          }, checkAbort, summary =>
            this.applyTranscriptionImport(importOptions, raw, report, sourceBeatGrid, reading, summary, checkAbort));
        }
        return this.context.sandbox.sanitize({
          ...report,
          ...(projectImport ? { project_import: projectImport, session_id: importSession, revision: projectImport.revision } : {}),
          ...(published ? { artifact: published.artifact, workspace_artifact: published.workspace_artifact } : {}),
        });
      }
      if (operation === 'learn_reference_bundle') {
        const completed = ['reading'];
        let stage = 'transcription';
        try {
          const current = await this.context.referenceBundles.calibration(reading.sha256, reading.analyzed_range_seconds);
          const calibration = bundleCalibration!;
          if (parsed.overrides && this.context.requestSignature(parsed.overrides) !== this.context.requestSignature(calibration.overrides)) {
            throw new IntegrationError('conflict', 'reference_calibration_overrides_mismatch');
          }
          if (this.context.requestSignature(calibration) !== this.context.requestSignature(current)) {
            throw new IntegrationError('conflict', 'reference_calibration_changed');
          }
          const transcription = await this.context.transcriptions.transcribe(audio, reading, {
            provider: parsed.provider, source_mode: parsed.source_mode, bpm_hint: bpmHint,
            signal, beatGrid, snapshot, decoder: this.context.audioDecodeProcesses, includeWeightVersions: true, measureStems: true,
          });
          completed.push('transcription'); stage = 'bundle_validation';
          const bundle = extractReferenceBundle(reading, transcription, { originalBars, beatGrid: transcription.sourceBeatGrid, calibration,
            name: parsed.name, track_confidence_threshold: parsed.track_confidence_threshold });
          checkAbort();
          const latest = await this.context.referenceBundles.calibration(reading.sha256, reading.analyzed_range_seconds);
          if (this.context.requestSignature(calibration) !== this.context.requestSignature(latest)) throw new IntegrationError('conflict', 'reference_calibration_changed');
          return this.context.sandbox.sanitize({ ...this.context.referenceBundles.preview(bundle),
            amt_device: transcription.report.amt_device, loaded_trusted_weights: transcription.report.loaded_weights });
        } catch (error) {
          checkAbort();
          const failure = error instanceof IntegrationError ? error.code : 'reference_extraction_failed';
          return this.context.sandbox.sanitize({ report_kind: 'reference_bundle_preview', schema_version: 1,
            status: 'partial_failure', partial_failure: true, saved: false, completed_stages: completed,
            failed_stage: stage, error_code: failure, human_audition_required: true });
        }
      }
      const learnStyle = operation === 'learn_audio';
      let transcription: Awaited<ReturnType<TranscriptionRegistry['transcribe']>> | undefined;
      if (learnStyle && parsed.transcription_assist && parsed.transcription_assist !== 'none') {
        transcription = await this.context.transcriptions.transcribe(audio, reading, {
          provider: parsed.transcription_assist, source_mode: parsed.source_mode, bpm_hint: bpmHint, signal, beatGrid, snapshot, decoder: this.context.audioDecodeProcesses,
        });
      }
      const options = { name: parsed.name, tags: parsed.tags, overrides: parsed.overrides };
      const learned = learnStyle
        ? extractStyleProfileFromAudioReading(reading, { ...options, style_id: parsed.save_as ?? parsed.style_id,
          ...(transcription ? { transcribedMidi: parseMidiBuffer(transcription.midi), transcriptionTracks: transcription.report.tracks,
            transcriptionTier: transcription.report.transcription_tier } : {}) })
        : extractFormProfileFromAudioReading(reading, { ...options, form_id: parsed.save_as ?? parsed.form_id });
      const saved = parsed.save === true || parsed.save_as !== undefined;
      const minConfidence = parsed.min_confidence ?? 0.5;
      if (saved && learned.confidence < minConfidence && parsed.allow_low_confidence_save !== true) {
        throw new IntegrationError('invalid_input',
          learnStyle ? 'low_confidence_style_requires_review' : 'low_confidence_form_requires_review',
          false, 'preview_or_set_allow_low_confidence_save',
          { confidence: learned.confidence, min_confidence: minConfidence, warnings: learned.warnings });
      }
      checkAbort();
      const profile = saved
        ? 'style_id' in learned.profile
          ? await this.context.styles.save(learned.profile, parsed.overwrite === true, signal)
          : await this.context.forms.save(learned.profile, parsed.overwrite === true, signal)
        : learned.profile;
      return this.context.sandbox.sanitize({
        ...learned, profile, saved, schema_version: 1,
        report_kind: learnStyle ? 'audio_style_learning' : 'audio_form_learning',
        human_audition_required: true,
        sha256: reading.sha256, audio_id: reading.audio_id, reading_key: reading.reading_key,
        source_ref: reading.source_ref, analyzed_range_seconds: reading.analyzed_range_seconds,
        ...(transcription ? { transcription: transcription.report } : {}),
      });
    } catch (error) {
      if (!(error instanceof IntegrationError)) throw new IntegrationError('execution_failed', operation + '_failed');
      throw this.context.sanitizedError(error);
    }
  }

  private async applyTranscriptionImport(importOptions: {
    import_id: string; expected_revision: number; insert_beat: number; use_tempo_map?: boolean;
  }, raw: NonNullable<AudioTranscriptionReport['raw_seconds']>, report: AudioTranscriptionReport,
    sourceBeatGrid: BeatGrid | undefined, reading: AudioReadingReport, summary: TranscriptionImportSummary, checkAbort: () => void) {
    const { tracks, timeline, ...metadata } = planTranscriptionImport(raw, summary.timeline, {
      emptyLite: summary.tracks.length === 0, useTempoMap: importOptions.use_tempo_map,
      insertBeat: importOptions.insert_beat, bpm: report.bpm, meter: report.meter, grid: sourceBeatGrid,
      originSeconds: report.analyzed_range_seconds.start, sections: reading.musical.sections,
    });
    if (!tracks.length) throw new IntegrationError('precondition', 'no_transcribable_notes');
    const importId = importOptions.import_id;
    const idHash = crypto.createHash('sha256').update(importId).digest('hex').slice(0, 24);
    const assignments = tracks.map(({ channel, notes, cc, pitch_bend, ...track }, index) => ({
      ...track, kind: 'midi', track_id: `amt-${idHash}-${index}`,
      notes: notes.map((note) => ({ ...note, channel })),
      cc: cc.map((event) => ({ ...event, channel: event.channel ?? channel })),
      pitch_bend: pitch_bend.map((event) => ({ ...event, channel: event.channel ?? channel })),
    }));
    const trackIds = assignments.map(({ track_id }) => track_id);
    if (summary.tracks.some(({ track_id }: TrackSummary) => track_id.startsWith(`amt-${idHash}-`))) {
      throw new IntegrationError('conflict', 'transcription_import_id_already_used');
    }
    checkAbort();
    try {
      await this.context.adapter.call('project_apply', { mode: 'merge', project: {
        tracks: assignments, ...(timeline ? { timeline: {
          bpm: timeline.bpm, numerator: timeline.numerator, denominator: timeline.denominator,
          tempo_map: timeline.tempo_map,
        } } : {}),
      } }, importOptions.expected_revision);
    } catch (error) {
      if (!(error instanceof IntegrationError) || error.category !== 'uncertain') throw error;
      const actual = (await this.context.adapter.call('project_dump', {}).catch(() => undefined))?.project;
      const fieldsMatch = (expected: Record<string, unknown>, received: Record<string, unknown>) =>
        Object.entries(expected).every(([key, value]) => typeof value === 'number' && typeof received[key] === 'number'
          ? Math.abs(value - received[key]) < 1e-7 : value === received[key]);
      const verified = assignments.every((expected) => {
        const received = actual?.tracks?.find((track: TrackSummary) => track.track_id === expected.track_id);
        if (received?.name !== expected.name || received.kind !== expected.kind) return false;
        return (['notes', 'cc', 'pitch_bend'] as const).every((field) => {
          const wanted = expected[field].map((event) => field === 'pitch_bend' && 'beat' in event
            ? { ...event, beat: Math.round(event.beat * 1920) / 1920 } : event);
          const events = received[field] ?? [];
          if (events.length !== wanted.length || !wanted.length) return events.length === wanted.length;
          const keys = Object.keys(wanted[0]);
          const compare = (a: Record<string, number>, b: Record<string, number>) => {
            for (const key of keys) {
              if (Math.abs(a[key] - b[key]) >= 1e-7) return a[key] - b[key];
            }
            return 0;
          };
          const sorted = [...events].sort(compare);
          return wanted.sort(compare).every((event, index) => fieldsMatch(event, sorted[index]));
        });
      });
      const matchesTimeline = !timeline || (fieldsMatch({ bpm: timeline.bpm, numerator: timeline.numerator,
        denominator: timeline.denominator }, actual?.timeline ?? {}) &&
        actual.timeline.tempo_map?.length === timeline.tempo_map.length &&
        timeline.tempo_map.every((point, index) => fieldsMatch(point, actual.timeline.tempo_map[index])));
      if (!verified || !matchesTimeline) {
        this.context.requireRecovery();
        throw error;
      }
    }
    return { import_id: importId, track_ids: trackIds, revision: this.context.adapter.getRevision(),
      tempo_map_applied: Boolean(timeline), ...metadata };
  }

  async exportArtifact(input: any, signal?: AbortSignal, binding?: Record<string, unknown>) {
    const sid = this.context.sid(input);
    const art = input.artifact ?? 'artifacts/export.wav';
    const full = this.context.sandbox.safeOutput(art, sid);
    await fs.mkdir(path.dirname(full), { recursive: true });
    const sum = await this.context.summary({ include_notes: false, cache_roles: binding?.mix_only !== true });
    const selected = this.exportTracks(input, sum.tracks ?? []);
    if (input.track_ids !== undefined && input.format === 'midi' && !selected.some(track => track.kind === 'midi'))
      throw new IntegrationError('invalid_input', 'export_no_midi_tracks');
    const t = validateTimeline(sum.timeline ?? {});
    const body: any = { path: full, ...this.exportJob(input),
      ...(input.track_ids !== undefined ? { track_ids: input.track_ids } : {}) };
    const hasRange =
      input.start_bar !== undefined || input.end_bar !== undefined ||
      input.start_beat !== undefined || input.end_beat !== undefined ||
      input.start_seconds !== undefined || input.end_seconds !== undefined;
    if (input.format === 'wav') Object.assign(body, { master_trim_db: input.master_trim_db, tail_seconds: input.tail_seconds });
    // Omit the entire window for Lite Masters. The engine then uses exactly
    // the commit window, including clips, pitch bends and automatic tails.
    const nativeWindow = input.format === 'wav' && !hasRange && this.context.adapter.getEngineKind() === 'lite';
    if (input.action === 'render_wav' || nativeWindow ||
        input.format === 'wav' && (input.start_samples !== undefined || input.end_samples !== undefined)) {
      Object.assign(body, await this.renderWindow(input));
    } else if (input.format === 'midi' && hasRange) {
      if (!this.context.adapter.supportsMidiRange()) throw new IntegrationError('unavailable', 'midi_range_export_unavailable');
      const range = rangeToSamples(t, input);
      body.start_beat = range.start_beat;
      body.end_beat = range.end_beat;
    } else if (input.format !== 'midi') {
      const range = hasRange ? rangeToSamples(t, input) : defaultExportRange(t, sum.tracks ?? []);
      body.start_samples = range.start_samples;
      body.end_samples = range.end_samples;
    }
    const op = input.format === 'midi' ? 'export_midi' : input.format === 'stem' ? 'export_stem' : input.action === 'render_wav' ? 'render_wav' : 'export_wav';
    if (op === 'export_stem' && input.track_id) body.track_id = input.track_id;
    const temporary = binding?.mix_only === true;
    signal?.throwIfAborted();
    const r = await this.context.adapter.call(op, body, input.expected_revision ?? sum.revision,
      temporary ? () => fs.rm(full, { force: true }) : undefined,
      temporary ? AUDIO_EXPORT_TIMEOUT_MS : input.export_job_id ? 960_000 : op === 'export_midi' ? undefined : AUDIO_EXPORT_TIMEOUT_MS);
    const headroom = input.format === 'wav' ? masterHeadroom(r.ebu_r128?.true_peak_dbtp, r.suggested_master_trim_db) : {};
    if (temporary) return { ...headroom, revision: sum.revision, engine: renderMeters(r), render_tail_mode: this.exportTailMode(r) };
    if (op === 'export_midi') {
      const raw = await fs.readFile(full);
      const result = this.context.sandbox.sanitize({
        artifact: art,
        bytes: raw.length,
        sha256: crypto.createHash('sha256').update(raw).digest('hex'),
        engine: r,
      });
      return { ...result, revision: sum.revision, workspace_artifact: this.context.sandbox.workspaceRelative(full) };
    }
    if (input.project_snapshot) {
      if (op !== 'export_wav' || !input.export_job_id || art !== `.tmp/export-${input.export_job_id}/mix.wav` ||
          input.track_ids || !process.env.HME_EXPORT_CANCEL_DIR)
        throw new IntegrationError('invalid_input', 'invalid_snapshot_export');
      // The engine creates a sibling without switching sessions. Keep the
      // original project (including private media references) inside this job.
      const { snapshot_id } = await this.context.adapter.call('snapshot', {}, sum.revision);
      // state::unique emits PID and nanoseconds, plus a counter in newer engines.
      if (typeof snapshot_id !== 'string' || !/^snapshot-[0-9]+-[0-9]+(?:-[0-9]+)?$/.test(snapshot_id))
        throw new IntegrationError('invalid_input', 'invalid_snapshot_id');
      const source = this.context.sandbox.sessionPath(sid) + '.' + snapshot_id;
      try {
        await fs.rename(source, path.join(path.dirname(full), 'snapshot'));
      } finally {
        await fs.rm(source, { recursive: true, force: true });
        await fs.rm(path.join(path.dirname(source), '.' + path.basename(source) + '.headless_engine.lock'), { force: true });
      }
    }
    const meta = await this.context.sandbox.metadata(sid, art);
    return {
      artifact: art,
      workspace_artifact: this.context.sandbox.workspaceRelative(full),
      sha256: meta.sha256,
      sample_rate: meta.sample_rate,
      channels: meta.channels,
      frames: meta.frames,
      duration_seconds: meta.duration_seconds,
      non_silent: meta.non_silent,
      ...renderMeters(r), ...headroom,
      render_tail_mode: this.exportTailMode(r),
      ...(r?.effective_track_count !== undefined ? { effective_track_count: r.effective_track_count } : {}),
      revision: sum.revision,
      peak: meta.peak,
      rms: meta.rms,
      engine: r,
    };
  }

  async audition(input: any) {
    const op = input.action ?? input.transport ?? 'play';
    try {
      if (op === 'status') {
        const r = await this.context.adapter.call('transport_get', {});
        const isJack = typeof r?.backend === 'string' && /jack/i.test(r.backend);
        return { availability: isJack ? 'available' : 'unavailable', ...r };
      }
      if (op === 'seek') {
        let position_samples = input.position_samples;
        if (position_samples === undefined) {
          if (input.start_seconds !== undefined || input.start_beat !== undefined || input.start_bar !== undefined) {
            const sum = await this.context.summary({ include_notes: false });
            const t = validateTimeline(sum.timeline ?? {});
            position_samples =
              input.start_seconds !== undefined ? secondsToSamples(input.start_seconds, t.sample_rate) :
              input.start_beat !== undefined ? beatsToSamples(t, input.start_beat) : barsToSamples(t, input.start_bar);
          } else position_samples = input.position ?? 0;
        }
        const r = await this.context.adapter.call('seek', { position_samples });
        return { availability: 'available', ...r };
      }
      if (op === 'loop') {
        const enabled = input.enabled ?? input.loop ?? true;
        if (!enabled) {
          const r = await this.context.adapter.call('loop', { enabled: false });
          return { availability: 'available', ...r, loop: { enabled: false } };
        }
        let start_samples = input.start_samples;
        let end_samples = input.end_samples;
        if (start_samples === undefined || end_samples === undefined) {
          const sum = await this.context.summary({ include_notes: false });
          const t = validateTimeline(sum.timeline ?? {});
          const hasRange =
            input.start_bar !== undefined ||
            input.end_bar !== undefined ||
            input.start_beat !== undefined ||
            input.end_beat !== undefined ||
            input.start_seconds !== undefined ||
            input.end_seconds !== undefined;
          const maxBeat = Math.max(4, ...(sum.tracks ?? []).map((tr: any) => Number(tr.beat_range?.end ?? 0)));
          const range = hasRange ? rangeToSamples(t, input) : rangeToSamples(t, { start_beat: 0, end_beat: maxBeat });
          start_samples = start_samples ?? range.start_samples;
          end_samples = end_samples ?? range.end_samples;
        }
        const r = await this.context.adapter.call('loop', { enabled: true, start_samples, end_samples });
        return { availability: 'available', ...r, loop: { enabled: true, start_samples, end_samples } };
      }
      const r = await this.context.adapter.call(op === 'play' ? 'play' : op, {});
      return { availability: 'available', ...r };
    } catch (e) {
      if (e instanceof IntegrationError && e.category === 'unavailable') {
        return {
          availability: 'unavailable',
          error_code: e.code,
          reason: e.message,
          offline_wav_hint: 'use music_export_artifact for offline audition',
        };
      }
      throw e;
    }
  }

  async analyzeAudio(input: any) {
    const sid = this.context.sid(input);
    const full = this.context.sandbox.safeArtifact(sid, input.artifact);
    const buf = await fs.readFile(full);
    const analyzed = analyzeWavBuffer(buf, {
      silenceThresholdDb: input.silence_threshold_db,
      minSilenceSeconds: input.min_silence_seconds,
      clipThreshold: input.clip_threshold,
    });
    return this.context.sandbox.sanitize({ artifact: input.artifact, ...analyzed });
  }

  private async renderWindow(input: any) {
    if (input.start_samples !== undefined || input.end_samples !== undefined) {
      if (rangeUnit(input)) throw new IntegrationError('invalid_input', 'mixed_time_units');
      return { start_samples: input.start_samples, end_samples: input.end_samples };
    }
    if (!rangeUnit(input)) return {};
    const state = await this.context.summary({ include_notes: false });
    const { start_samples, end_samples } = rangeToSamples(validateTimeline(state.timeline), input);
    return { start_samples, end_samples };
  }

  async handleAuditionRenderTool(input: any, signal?: AbortSignal, binding?: Record<string, unknown>): Promise<any> {
    if (binding?.mix_only === true && input.action === 'export_wav') {
      return this.mixRender(signal, async export_job_id => {
        const artifact = 'artifacts/mix-meter-' + export_job_id + '.wav';
        const file = this.context.sandbox.safeOutput(artifact, this.context.sid(input));
        try {
          const result = await this.exportArtifact({ ...input, format: 'wav', artifact, export_job_id }, signal, binding);
          // Only the desktop pre-creates this private directory. Never recreate it on
          // a late reply: cancellation may already have removed the destination.
          if (typeof input.artifact === 'string' && /^\.tmp\/mix-preview-[a-f0-9-]{36}\/mix\.wav$/.test(input.artifact)) {
            signal?.throwIfAborted();
            const target = this.context.sandbox.safeOutput(input.artifact, this.context.sid(input));
            await fs.rename(file, target);
          }
          return result;
        } finally {
          await fs.rm(file, { force: true, maxRetries: 3 });
        }
      });
    }
    switch (input.action) {
      case 'audition':
        return await this.audition({ ...input, action: input.transport_action ?? input.transport ?? 'status' });
      case 'render_bundle': {
        const sid = this.context.sid(input);
        const directory = input.directory ?? input.out_dir ?? 'artifacts/bundle-' + crypto.randomUUID();
        if (input.deliverables !== undefined) {
          // Check the directory as an ancestor. The artifact leaf check treats link counts above one as unsafe.
          const out_dir = path.dirname(this.context.sandbox.safeOutput(directory + '/.vocal-export-' + crypto.randomUUID(), sid));
          const { deliverables, vocal_track_ids, master_trim_db, tail_seconds } = input;
          const manifest = await this.context.adapter.renderVocalBundle({
            out_dir, deliverables, vocal_track_ids, master_trim_db, tail_seconds,
          }, input.expected_revision);
          return { ...manifest, directory, revision: this.context.adapter.getRevision() };
        }
        const out_dir = this.context.sandbox.safeOutput(directory, sid);
        const { track_ids, source_track_ids, output_targets, master_trim_db, tail_seconds } = input;
        const range = await this.renderWindow(input);
        const result = await this.context.adapter.call('render_bundle', {
          out_dir, track_ids, source_track_ids, output_targets, master_trim_db, tail_seconds, ...range, ...this.exportJob(input),
        }, input.expected_revision, undefined, AUDIO_EXPORT_TIMEOUT_MS);
        return { ...result, ...masterHeadroom(result.master?.metrics?.ebu_r128?.true_peak_dbtp, result.suggested_master_trim_db),
          directory, revision: this.context.adapter.getRevision() };
      }
      case 'render_wav':
      case 'export_wav':
        return await this.exportArtifact({ ...input, format: 'wav' });
      case 'export_stem':
        return await this.exportArtifact({ ...input, format: 'stem' });
      case 'export_midi':
        return await this.exportArtifact({ ...input, format: 'midi' });
      case 'export_all_stems': {
        const sid = this.context.sid(input);
        const sum = await this.context.summary({ include_notes: false });
        const tracks = this.exportTracks(input, sum.tracks ?? []);
        const job = this.exportJob(input);
        const tl = validateTimeline(sum.timeline ?? {});
        const hasRange =
          input.start_bar !== undefined ||
          input.end_bar !== undefined ||
          input.start_beat !== undefined ||
          input.end_beat !== undefined ||
          input.start_seconds !== undefined ||
          input.end_seconds !== undefined;
        const range = hasRange ? rangeToSamples(tl, input) : defaultExportRange(tl, sum.tracks ?? []);
        const prefix = (input.directory ?? 'artifacts/stems').replace(/\/+$/, '');
        // Follow post-fader audio edges only. The renderer resolves detector dependencies
        // independently, including unselected keys and per-node latency compensation.
        const solo = sum.tracks.some((t: TrackSummary) => t.mix?.solo);
        const mutedGroups = new Set((sum.mix_buses?.groups ?? []).filter((g: any) => g.mute).map((g: any) => g.bus_id));
        const live = new Set(tracks.filter(t => !mutedGroups.has(t.output_bus) && !t.mix?.mute && (!solo || t.mix?.solo)).map(t => t.track_id));
        const muted = new Set((sum.mix_buses?.returns ?? []).filter((r: any) => r.mute).map((r: any) => r.bus_id));
        const buses: string[] = [];
        for (let prior = -1; prior !== live.size;) {
          prior = live.size;
          for (const { track_id, source_id, bus_id } of sum.mix_buses?.sends ?? []) {
            if (live.has(track_id ?? source_id) && !live.has(bus_id) && !muted.has(bus_id)) {
              live.add(bus_id);
              buses.push(bus_id);
            }
          }
        }
        const outputs = [];
        let frames = 0;
        for (let i = 0; i < tracks.length + buses.length; i++) {
          const tr = tracks.at(i);
          const bus = buses[i - tracks.length];
          const number = String(i + 1).padStart(2, '0');
          const relArt = `${prefix}/${number}_${tr ? this.context.safeSlug(tr.name ?? tr.track_id) : 'Return'}.wav`;
          const full = this.context.sandbox.safeOutput(relArt, sid);
          await fs.mkdir(path.dirname(full), { recursive: true });
          const render = () => this.context.adapter.call('export_stem', {
            path: full, track_id: tr ? tr.track_id : bus,
            ...(!tr && input.track_ids && { source_track_ids: input.track_ids }),
            start_samples: range.start_samples, end_samples: range.end_samples, ...job,
          }, input.expected_revision ?? sum.revision, undefined, input.export_job_id ? 960_000 : undefined);
          let rendered = await render();
          let audio = analyzeWavBuffer(await fs.readFile(full));
          if (!audio.non_silent && Number(tr?.note_count ?? 0) > 0) {
            rendered = await render();
            audio = analyzeWavBuffer(await fs.readFile(full));
          }
          frames = Math.max(frames, audio.frames);
          outputs.push({ full, relArt, tr, bus, rendered, audio });
        }
        const stems: Record<string, unknown>[] = [], returns: Record<string, unknown>[] = [];
        for (const { full, relArt, tr, bus, rendered, audio } of outputs) {
          const padding_samples = frames - audio.frames;
          // Lite writes a fixed 44-byte stereo float32 header. Extend only the end
          // and recompute file evidence after padding (including the RIFF sizes).
          let analyzed = audio;
          if (padding_samples) {
            const handle = await fs.open(full, 'r+');
            try {
              const h = Buffer.alloc(44);
              await handle.read(h, 0, h.length, 0);
              if (h.toString('ascii', 0, 4) !== 'RIFF' || h.toString('ascii', 36, 40) !== 'data' ||
                  h.readUInt16LE(20) !== 3 || h.readUInt16LE(32) !== 8 ||
                  h.readUInt32LE(40) !== audio.frames * 8 || (await handle.stat()).size !== 44 + audio.frames * 8)
                throw new IntegrationError('invalid_input', 'unsupported_stem_padding');
              await handle.truncate(44 + frames * 8);
              h.writeUInt32LE(36 + frames * 8, 4);
              h.writeUInt32LE(frames * 8, 40);
              await handle.write(h, 0, h.length, 0);
            } finally { await handle.close(); }
            analyzed = analyzeWavBuffer(await fs.readFile(full));
          }
          const stem = this.context.sandbox.sanitize({
            ...(tr ? { track_id: tr.track_id, track_name: tr.name ?? tr.track_id } : { bus_id: bus }),
            artifact: relArt, start_samples: range.start_samples, frames, padding_samples,
            tail_samples: audio.frames - (range.end_samples - range.start_samples),
            ...renderMeters(rendered), render_tail_mode: this.exportTailMode(rendered),
            sha256: analyzed.sha256, sample_rate: analyzed.sample_rate,
            duration_seconds: analyzed.duration_seconds, non_silent: analyzed.non_silent,
            peak_dbfs: analyzed.peak_dbfs, rms_dbfs: analyzed.rms_dbfs,
            approx_lufs: analyzed.approx_lufs, headroom_db: analyzed.headroom_db,
            has_clipping: analyzed.has_clipping, export_readiness: analyzed.export_readiness,
          });
          (tr ? stems : returns).push({ ...stem, workspace_artifact: this.context.sandbox.workspaceRelative(full) });
        }
        return {
          revision: sum.revision, stem_count: stems.length,
          range: { start_samples: range.start_samples, end_samples: range.end_samples },
          stems, returns,
        };
      }
      default:
        throw new IntegrationError('invalid_input', `unknown_audition_render_action:${input.action}`);
    }
  }

  private exportTracks(input: any, tracks: TrackSummary[]): TrackSummary[] {
    if (input.track_ids === undefined) return tracks;
    if (!this.context.adapter.supportsExportTrackSelection())
      throw new IntegrationError('unavailable', 'export_track_selection_unavailable');
    const ids = new Set<string>(input.track_ids);
    const selected = tracks.filter(track => ids.has(track.track_id));
    if (selected.length !== ids.size) throw new IntegrationError('invalid_input', 'track_missing');
    return selected;
  }

  private exportTailMode(result: RenderMeters) {
    if (!this.context.adapter.supportsMixBusesV1()) return 'engine_default';
    return result?.tail_truncated ? 'truncated_tail' : 'natural_tail';
  }

  private exportJob(input: any) {
    if (input.export_job_id === undefined) return {};
    if (!this.context.adapter.supportsExportCancellation())
      throw new IntegrationError('unavailable', 'export_cancellation_unavailable');
    return { export_job_id: input.export_job_id };
  }

  private async scanAuditStem(file: string, activity: StemActivity, timeline: ReturnType<typeof validateTimeline>,
    range: { start_beat: number; end_beat: number }, notes: Note[],
    mapping: Awaited<ReturnType<SoundCapabilityIndex['inspect']>>, signal?: AbortSignal) {
    const buffer = await fs.readFile(file);
    checkAuditCancellation(signal);
    return {
      file,
      analysis: analyzeStemSignal(buffer, activity), frames: auditFrames(buffer),
      note_evidence: { ...inspectNoteWindows(buffer, timeline, range, notes, mapping.examples),
        note_counts: mapping.note_counts, anomaly_count: mapping.anomaly_count },
    };
  }

  // Owned by the trusted desktop turn. Keep the marker until the renderer
  // settles, even if the client has already cancelled its MCP request.
  async mixRender<T>(signal: AbortSignal | undefined, render: (id: string) => Promise<T>) {
    const directory = process.env.HME_EXPORT_CANCEL_DIR;
    if (!directory || !this.context.adapter.supportsExportCancellation())
      throw new IntegrationError('unavailable', 'export_cancellation_unavailable');
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const marker = path.join(directory, id);
    const cancel = () => {
      try { writeFileSync(marker, '', { mode: 0o600, flag: 'wx' }); } catch { /* still stop between calls */ }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      checkAuditCancellation(signal);
      return await render(id);
    } finally {
      signal?.removeEventListener('abort', cancel);
      await fs.rm(marker, { force: true, maxRetries: 3 });
    }
  }

  private async runStemAudit(input: any, signal?: AbortSignal): Promise<any> {
    const sessionId = this.context.sid(input);
    const transport = await this.context.adapter.call('transport_get', {});
    if (transport?.state === 'playing' || transport?.state === 'rolling') {
      throw new IntegrationError('precondition', 'stem_audit_while_playing');
    }
    const summary = await this.context.summary({ include_notes: true, cache_roles: false });
    const timeline = validateTimeline(summary.timeline ?? {});
    const blueprintEntry = this.context.blueprintSetup(sessionId);
    const selectedSection = input.section_id
      ? blueprintEntry?.blueprint.sections.find((section) => section.id === input.section_id)
      : undefined;
    if (input.section_id && !selectedSection) throw new IntegrationError('invalid_input', 'stem_audit_section_not_found');
    const maxBeat = Math.max(4, ...(summary.tracks ?? []).map((track: any) => Number(track.beat_range?.end ?? secondsBeat(timeline, (track.sample_range?.end ?? 0) / timeline.sample_rate))));
    const range = selectedSection
      ? rangeToSamples(timeline, { start_bar: selectedSection.start_bar, end_bar: selectedSection.end_bar })
      : rangeToSamples(timeline, {
        start_bar: input.start_bar ?? 0,
        end_bar: input.end_bar ?? (input.start_bar !== undefined ? input.start_bar + 1 :
          blueprintEntry?.blueprint.total_bars ?? barAt(timeline, maxBeat - 1e-7) + 1),
      });
    if (range.end_samples <= range.start_samples) throw new IntegrationError('invalid_input', 'stem_audit_invalid_range');

    const policyFromInput = input.balance_policy ?? input.policy_id;
    const policy = resolveSoundboxBalancePolicy(policyFromInput);
    const spec = blueprintEntry?.useGenericSeams ? blueprintEntry.arrangementSpec : undefined;
    const sections = spec?.section_plans.map(({ effective_active_roles, ...section }) =>
      ({ ...section, active_roles: effective_active_roles })) ?? blueprintEntry?.blueprint.sections ?? [];
    const sectionStartBeat = (section: { start_bar: number }) => barsToBeats(timeline, section.start_bar);
    const sectionEndBeat = (section: { end_bar: number }) => barsToBeats(timeline, section.end_bar);
    const intersectingSections = sections.filter((section) =>
      sectionStartBeat(section) < range.end_beat && sectionEndBeat(section) > range.start_beat);
    const budget = policyFromInput === undefined ? spec?.soundbox_budget : undefined;
    const tracks = (summary.tracks ?? []).filter((track: any) => track.kind === 'midi' &&
      (!input.track_ids?.length || input.track_ids.includes(track.track_id)));
    const selected = (id: string) => !input.track_ids?.length || input.track_ids.includes(id);
    const audioTracks: TrackSummary[] = summary.tracks.filter((t: TrackSummary) => t.kind === 'audio' && selected(t.track_id));
    const returnIds = new Set<string>((summary.mix_buses?.sends ?? []).map((s: { bus_id: string }) => s.bus_id));
    const extraStems = [
      ...audioTracks.map(t => ({ track_id: t.track_id, role: t.role || 'audio', kind: 'audio', muted: t.mix?.mute })),
      ...[...returnIds].filter(selected).map(track_id => ({ track_id, role: 'return', kind: 'return',
        muted: summary.mix_buses?.returns?.find((r: { bus_id: string }) => r.bus_id === track_id)?.mute ?? false })),
    ];
    if (input.track_ids?.length && !tracks.length && !extraStems.length) {
      throw new IntegrationError('invalid_input', 'no_matching_midi_tracks');
    }
    if (Object.keys(input.phrase_roles ?? {}).some(id => !tracks.some((t: TrackSummary) => t.track_id === id)))
      throw new IntegrationError('invalid_input','phrase_role_track_missing');
    const activeTracks = (tracks as TrackSummary[]).map(track => {
      const declared = input.phrase_roles?.[track.track_id];
      const role = [declared === 'rhythm' ? 'drums' : declared, track.role, this.context.rolesFor(sessionId)?.get(track.track_id)]
        .find(value => value?.trim() && value.trim().toLowerCase() !== 'unknown') ?? inferRoleFromTrack(track);
      const expected = !declared && intersectingSections.length
        ? intersectingSections.filter((section) => section.active_roles.includes(role))
          .map((section) => [Math.max(range.start_beat, sectionStartBeat(section)),
            Math.min(range.end_beat, sectionEndBeat(section))] as [number, number])
          .filter(([start, end]) => end > start)
        : undefined;
      const balance = budget && Object.hasOwn(budget, role) ? budget[role]! : soundboxRoleBalance(policy, role);
      return { track, role, balance, activity: stemActivityWindows(track.notes ?? [], {
        start_beat: range.start_beat, end_beat: range.end_beat, bpm: timeline.bpm, timeline,
      }, balance.activity_kind, expected) };
    });

    const parent = this.context.sandbox.safeOutput('.tmp_stem_audit');
    await fs.mkdir(parent, { recursive: true });
    const directory = path.join(parent, 'audit-' + crypto.randomUUID());
    await fs.mkdir(directory, { mode: 0o700 });
    const audio = new Map<string, Awaited<ReturnType<AudioDeliveryHandlers['scanAuditStem']>> & { meters: RenderMeters }>();
    const onLateSettlement = async () => {
      await fs.rm(directory, { recursive: true, force: true });
    };
    const blockingFlags = new Set<string>();
    const warnings = new Set<string>();
    const stems: any[] = [];
    // Keep all measurements on the same interval, independent of automatic export tails.
    const render_tail_mode = this.context.adapter.supportsMixBusesV1() ? 'zero_tail' : 'engine_default';
    const crop = { ...(render_tail_mode === 'zero_tail' && { tail_seconds: 0 }),
      ...(input.export_job_id && { export_job_id: input.export_job_id }) };
    const stemMeters = (rendered?: RenderMeters) => ({
      render_tail_mode, ...renderMeters(rendered),
      ebu_r128: summary.schema_version === '1.0' ? null : rendered?.ebu_r128 ?? null,
    });
    let masterMeters: RenderMeters;
    let masterAudio: ReturnType<typeof analyzeWavBuffer>;
    const frames = new Map<string, ReturnType<typeof auditFrames>>();
    let section_loudness: ReturnType<typeof sectionLoudness>;
    let true_peak_location: { bar: number; beat: number } | undefined;
    let ensemble: Record<string, unknown> | undefined;
    try {
      checkAuditCancellation(signal);
      // Ardour renders stems through temporary solo state. Capture the full mix before changing it.
      const masterPath = path.join(directory, `master-${crypto.randomUUID()}.wav`);
      const master = await this.context.adapter.call('export_wav', {
        ...crop, path: masterPath, start_samples: range.start_samples, end_samples: range.end_samples,
      }, undefined, onLateSettlement, AUDIO_EXPORT_TIMEOUT_MS);
      checkAuditCancellation(signal);
      // Legacy 1.0 meters the master even though it does not meter individual stems.
      masterMeters = renderMeters(master);
      const ebu = masterMeters.ebu_r128;
      const masterBuffer = await fs.readFile(masterPath);
      masterAudio = analyzeWavBuffer(masterBuffer);
      // The engine reports the amplitude but not its position. Measure the same
      // zero-tail samples, then convert the absolute position using both maps.
      const peak = await measureWavPeak(masterBuffer, signal);
      if (peak.sample !== null) {
        const beat = secondsBeat(timeline, (range.start_samples + peak.sample) / timeline.sample_rate);
        true_peak_location = { bar: barAt(timeline, beat), beat };
      }
      const first = barAt(timeline, range.start_beat), last = barAt(timeline, range.end_beat - 1e-7) + 1;
      const stride = Math.max(4, Math.ceil((last - first) / 12));
      section_loudness = sectionLoudness(masterBuffer, intersectingSections.length
        ? intersectingSections.map(section => ({
          id: ('section_id' in section ? section.section_id : section.id) ?? String(section.start_bar),
          start: beatsToSamples(timeline, sectionStartBeat(section)) - range.start_samples,
          end: beatsToSamples(timeline, sectionEndBeat(section)) - range.start_samples,
        })) : Array.from({ length: Math.ceil((last - first) / stride) }, (_, i) => {
          const bar = first + i * stride;
          return { id: 'bars_' + bar + '_' + Math.min(bar + stride, last),
            start: barsToSamples(timeline, bar) - range.start_samples,
            end: barsToSamples(timeline, Math.min(bar + stride, last)) - range.start_samples };
        }));
      // Non-Lite exporters may only provide sample peaks.
      const masterPeak = ebu?.true_peak_dbtp ?? masterAudio.peak_dbfs;
      if (masterPeak >= -0.3) blockingFlags.add('master_clipping');

      for (const item of activeTracks) {
        checkAuditCancellation(signal);
        if (item.activity.planned_tacet) {
          stems.push({
            track_id: item.track.track_id, kind: 'midi', role: item.role,
            note_evidence: { applicable: false, reason: 'planned_tacet' },
            ...stemMeters(), ...analyzeStemAudibility(item.activity, item.balance),
          });
          continue;
        }
        const file = path.join(directory, `track-${crypto.randomUUID()}.wav`);
        const meters = await this.context.adapter.call('export_stem', {
          ...crop, path: file, track_id: item.track.track_id,
          start_samples: range.start_samples, end_samples: range.end_samples,
        }, undefined, onLateSettlement, AUDIO_EXPORT_TIMEOUT_MS);
        if (this.context.adapter.getEngineKind() === 'ardour') {
          // Ardour restores its temporary solo/mute controls asynchronously after a stem export.
          // Confirm restoration before another render or a caller can close the session.
          const expected = ((summary.tracks ?? []) as TrackSummary[]).filter((track) => track.mix);
          const deadline = Date.now() + 1000;
          while (expected.length) {
            let restored: any;
            try {
              restored = await this.context.adapter.call('session_summary');
            } catch (error) {
              throw new IntegrationError('uncertain', 'stem_mix_restore_uncertain', true,
                'RECOVERY_REQUIRED_reopen_and_inspect_disk_state', this.context.errorResponse(error));
            }
            const current = new Map<string, TrackSummary>((restored.tracks ?? []).map((track: TrackSummary) =>
              [track.track_id, track]));
            if (expected.every((track) => current.get(track.track_id)?.mix?.solo === track.mix?.solo &&
                current.get(track.track_id)?.mix?.mute === track.mix?.mute)) break;
            if (Date.now() >= deadline) {
              throw new IntegrationError('uncertain', 'stem_mix_restore_uncertain', true,
                'RECOVERY_REQUIRED_reopen_and_inspect_disk_state');
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        }
        checkAuditCancellation(signal);
        const notes = (item.track.notes ?? []).filter(note => note.start >= range.start_beat && note.start < range.end_beat);
        const binding = item.track.sound_binding;
        const mapping = await this.context.soundCapabilities.inspect(binding?.preset_id ?
          { ...binding, preset_id: binding.preset_id } : undefined, notes, [], true);
        checkAuditCancellation(signal);
        audio.set(item.track.track_id, { meters,
          ...await this.scanAuditStem(file, item.activity, timeline, range, notes, mapping, signal) });
      }
      const references = activeTracks.filter(item => item.role === 'lead').flatMap(item => {
        const rendered = audio.get(item.track.track_id);
        return rendered ? [{ track_id: item.track.track_id, activity: item.activity, file: rendered.file }] : [];
      });
      for (const item of activeTracks) {
        checkAuditCancellation(signal);
        const rendered = audio.get(item.track.track_id);
        if (!rendered) continue;
        const { file, analysis, note_evidence } = rendered;
        frames.set(item.track.track_id, rendered.frames);
        const result = analyzeStemAudibilityWithFiles(item.activity, item.balance, file,
          item.role === 'lead' ? undefined : references);
        if (note_evidence.anomaly_count) warnings.add('note_mapping_anomaly');
        if (note_evidence.below_threshold) warnings.add('quiet_onset_window');
        if (result.status === 'silent_signal') blockingFlags.add('stem_silent_signal');
        if (item.activity.note_count && (item.track.missing_dependency ||
            (this.context.adapter.getEngineKind() === 'lite' && !item.track.sound_binding?.sound_id))) {
          blockingFlags.add('instrument_missing');
        }
        if (analysis.peak_dbfs > -1) warnings.add('stem_hot_headroom');
        stems.push({
          track_id: item.track.track_id, kind: 'midi', role: item.role, sound_binding: item.track.sound_binding,
          note_evidence: item.activity.note_count ? note_evidence : { applicable: false, reason: 'no_active_notes' },
          ...analysis, ...stemMeters(rendered.meters),
          target_relative_rms_db: item.balance.target_relative_rms_db,
          volume_db: item.track.mix?.volume_db, muted: item.track.mix?.mute,
          max_safe_boost_db: Number.isFinite(item.track.mix?.volume_db) && Number.isFinite(analysis.peak_dbfs)
            ? Math.max(0, Math.floor(Math.min(6 - item.track.mix!.volume_db, -3 - analysis.peak_dbfs) * 100) / 100)
            : null,
          solo_active: summary.tracks.some((track: TrackSummary) => track.mix?.solo),
          ...result,
        });
      }
      const audible = stems.filter(s => !s.muted && (s.status === 'audible' || s.status === 'under_target'));
      const leads = audible.filter(s => s.role === 'lead');
      const backing = audible.filter(s => ['bass', 'harmony', 'strings', 'drums', 'response'].includes(s.role));
      if (leads.length === 1 && backing.length && !input.track_ids?.length &&
          !audible.some(s => s.solo_active)) {
        const file = (id: string) => audio.get(id)!.file;
        const meter = await measureEnsembleBalance(file(leads[0].track_id), backing.map(s => file(s.track_id)), {
          start_sample: range.start_samples, end_sample: range.end_samples, sample_rate: timeline.sample_rate,
        }, this.context.audioDecodeProcesses, signal);
        checkAuditCancellation(signal);
        ensemble = { ...meter, lead_track_id: leads[0].track_id, backing_track_ids: backing.map(s => s.track_id),
          ...(meter.status === 'measured' ? {
            max_safe_backing_boost_db: safeBackingBoostDb(masterPeak, meter.backing_true_peak_dbtp,
              backing.map(s => s.max_safe_boost_db ?? 0)),
          } : {}),
        };
      }
      const duration = (range.end_samples - range.start_samples) / timeline.sample_rate;
      for (const target of extraStems) {
        checkAuditCancellation(signal);
        const file = path.join(directory, `extra-${crypto.randomUUID()}.wav`);
        const meters = await this.context.adapter.call('export_stem', { ...crop, path: file, track_id: target.track_id,
          start_samples: range.start_samples, end_samples: range.end_samples }, undefined, onLateSettlement, AUDIO_EXPORT_TIMEOUT_MS);
        checkAuditCancellation(signal);
        const buffer = await fs.readFile(file);
        frames.set(target.track_id, auditFrames(buffer));
        const analysis = analyzeStemSignal(buffer, {
          planned_tacet: false, note_count: 0, windows_seconds: [[0, duration]],
        });
        if (analysis.peak_dbfs > -1) warnings.add('stem_hot_headroom');
        stems.push({ ...target, note_evidence: { applicable: false, reason: target.kind },
          ...analysis, ...stemMeters(meters), status: analysis.has_signal ? 'audible' : 'silent_signal' });
      }
    } finally {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }

    checkAuditCancellation(signal);
    const suggestedMixDeltas = stems.flatMap((stem) => stem.status === 'under_target'
      ? [{ track_id: stem.track_id, suggested_volume_delta_db: stem.suggested_volume_delta_db }] : []);
    return this.context.sandbox.sanitize({
      evidence_layer: 'fact', session_id: sessionId, revision: this.context.adapter.getRevision(),
      policy_id: budget ? spec!.policy_id : policy.policy_id, range: { start_bar: barAt(timeline,range.start_beat),
        end_bar: barAt(timeline,range.end_beat - 1e-7)+1 },
      passed: blockingFlags.size === 0, blocking_flags: [...blockingFlags], warnings: [...warnings],
      render_tail_mode,
      ...masterHeadroom(masterMeters.ebu_r128?.true_peak_dbtp, masterMeters.suggested_master_trim_db),
      true_peak_location,
      ...(masterMeters.gr_stats && { gr_stats: masterMeters.gr_stats }),
      master_audio: masterAudio ? {
        peak_dbfs: masterAudio.peak_dbfs, rms_dbfs: masterAudio.rms_dbfs,
        crest_factor_db: masterAudio.crest_factor_db, phase_correlation: masterAudio.phase_correlation,
        duration_seconds: masterAudio.duration_seconds, sha256: masterAudio.sha256,
        render_tail_mode, ebu_r128: masterMeters.ebu_r128 ?? null,
        k_weighted_lufs: masterMeters.ebu_r128 ? masterMeters.ebu_r128.integrated_lufs : masterAudio.k_weighted_lufs,
        spectrum_bands: masterAudio.spectrum_bands, spectrum_bands_dbfs: masterAudio.spectrum_bands_dbfs,
        spectral_tilt_db: masterAudio.spectral_tilt_db,
        spectral_centroid_hz: masterAudio.spectral_centroid_hz, stereo_width: masterAudio.stereo_width,
      } : null,
      stems, ...concurrentBands(frames), section_loudness, band_overlap: stemBandOverlap(stems.filter(stem => stem.spectrum_bands)),
      suggested_mix_deltas: suggestedMixDeltas, ...(ensemble ? { ensemble_balance: ensemble } : {}),
    });
  }

  // Only meter completed chat writes. A candidate must never enter the export
  // path, and a failed observation must never turn a successful edit into a retry.
  async mixHeadroom(signal?: AbortSignal) {
    const file = this.context.sandbox.safeOutput('artifacts/mix-meter-' + crypto.randomUUID() + '.wav', this.context.sid({}));
    const cleanup = () => fs.rm(file, { force: true, maxRetries: 3 });
    const render = async (export_job_id?: string) => {
      signal?.throwIfAborted();
      await fs.mkdir(path.dirname(file), { recursive: true });
      const result = await this.context.adapter.call('export_wav', { path: file, export_job_id },
        this.context.adapter.getRevision(), cleanup, AUDIO_EXPORT_TIMEOUT_MS);
      if (!Number.isFinite(result.ebu_r128?.true_peak_dbtp)) throw Error('missing_master_peak');
      return { ...masterHeadroom(result.ebu_r128.true_peak_dbtp, result.suggested_master_trim_db),
        render_tail_mode: this.exportTailMode(result) };
    };
    try {
      return await (process.env.HME_EXPORT_CANCEL_DIR && this.context.adapter.supportsExportCancellation()
        ? this.mixRender(signal, render) : render());
    } finally { await cleanup(); }
  }

  async handleStemAudit(input: any, signal?: AbortSignal, binding?: Record<string, unknown>) {
    if (binding?.mix_only === true)
      return this.mixRender(signal, export_job_id => this.runStemAudit({ ...input, export_job_id }, signal));
    const audit = await this.runStemAudit(input, signal);
    return {...audit, balance_option:balanceOption(audit)};
  }

  listTranscriptionProviders(name: string, input: object, signal?: AbortSignal) {
    for (const key of ['artifact', 'reference_path', 'session_id', 'output_artifact', 'project_import']) {
      if (Object.hasOwn(input, key)) return Promise.reject(new IntegrationError('invalid_input', 'provider_list_forbids_audio_source_fields'));
    }
    try {
      parseToolInput(name, input);
      const querySignal = signal ?? new AbortController().signal;
      return this.context.transcriptions.listProviders(querySignal).then((providers) => this.context.sandbox.sanitize({
        report_kind: 'audio_transcription_providers', schema_version: 1, providers,
      }));
    } catch (error) { return Promise.reject(this.context.sanitizedError(error)); }
  }
}
