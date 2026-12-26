import { masterHeadroom } from '../core/true-peak.js';
import { hostArguments, noiseProfileIdPattern, usesVocalFxV1, type FieldPath } from '../../mix-wire.js';
import { masterTrim, mixFields, normalizeMixInput, preflightMix, targetIds, updateFields } from './mix.js';
import {
  audioLearningActions, audioModes, audioOperation, base, checkCopyScope, id, parseToolArguments, rangeFields, type AudioOperation,
  desktopAudioCropStep, desktopAudioEnvelopeAction, desktopAudioEnvelopeStep,
  desktopVocalPatchAction, desktopVocalPatchStep, requireManualVocalPatch,
  vocalDigest, vocalEditSpec, vocalNotesFields, vocalObjectId, vocalPatchRequest, vocalReviseFields, vocalToolSchema,
  validateVocalPreviewDuration, vocalAnalyzeRequest, vocalDryPreviewRequest, vocalPreviewFramesAtMinRate, vocalQueryRequest,
} from './tool-validation.js';
import { scoreSummary } from '../core/score-summary.js';
import { midiOverridesSchema, extractMidiReference, midiSkillDraft } from '../core/midi-reference.js';
import { calibrateSmf } from '../core/midi-io.js';
import { stagedMidiRef } from '../core/midi-staging.js';
import { planMidiImport } from '../core/midi-import.js';
import { matchImportReceipt, ReferenceImportReceipts, referenceImportDigest, referenceImportTrackDigest, referenceImportTimelineDigest, type ReferenceImportPlan } from '../core/reference-import-receipts.js';
import { sourceModeSchema } from '../core/amt-protocol.js';
import { balanceOption } from '../core/balance-option.js';
import { phraseConnection } from '../core/phrase-connection.js';
import { presetIndex } from '../core/sound-capabilities.js';
import { compareMotifs } from '../core/motif-comparison.js';
import { isAudioReference, ReferenceBundleLibrary, exportReferenceFactSkillDraft, extractReferenceBundle, referenceCalibrationSchema, referenceIdSchema } from '../core/reference-bundle.js';
import { hasReferenceHarmonyEvidence } from '../core/reference-facts.js';
import { referencePackMetadataSchema, suggestInstallablePacks, suggestReferencePacks, type ReferencePackMetadata } from '../core/reference-palette.js';
import { loadOpenSoundIndex } from '../core/open-sound-index.js';
import { SoundCapabilityIndex } from '../core/sound-capabilities.js';
import { z } from 'zod';
import { constants, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  EngineAdapter, hasRequiredVocalTracks, publicDesktopEditOps, renderMeters, vocalBundleFields,
  type RenderMeters, type AdapterOptions,
  type AudioEnvelopeResult, type AudioImportResult, type AudioRegion, type DesktopEditResult, type DesktopEditStep,
  type AudioWaveformWindowRequest, type AudioWaveformWindowResult,
  type VocalAnalyzeRequest, type VocalAnalyzeResult, type VocalQueryRequest, type VocalQueryResult,
  type VocalDryPreviewRequest, type VocalDryPreviewResult, type VocalPatchResult, type VocalEditSpec,
  type CandidateView, type TxnPreviewWindow, type VocalPreviewResult,
  type AudioLearnNoiseProfileRequest, type AudioLearnNoiseProfileResult,
  type AudioNoiseProfileQueryRequest, type AudioNoiseProfileQueryResult, type NoiseProfileMetadata,
} from '../core/engine-adapter.js';
import { resolveSound, selectSound } from '../core/sound-resolution.js';
import { assertProjectSchema, ControlChange, IntegrationError, Note, TrackSummary, sanitizeError, type SoundResourceDiagnostics } from '../core/contracts.js';
import { Sandbox, validateTranscriptionFileName, type AudioSnapshotSource } from '../core/sandbox.js';
import { ingestAudio, AudioDecodeProcessRegistry } from '../core/audio-ingest.js';
import { measureAuditionPair, measureEnsembleBalance } from '../core/audition-loudness.js';
import { createAmtProviders } from '../core/amt-providers.js';
import { readAudioWithBeatGrid } from '../core/audio-reader.js';
import {
  audioBpmSchema, audioMeterSchema, audioLearningOverridesSchema,
  extractStyleProfileFromAudioReading, extractFormProfileFromAudioReading,
} from '../core/audio-learner.js';
import { planTranscriptionImport } from '../core/transcription-timeline.js';
import { TranscriptionRegistry } from '../core/audio-transcriber.js';
import { defaultExportRange, validateTimeline, rangeUnit, rangeToSamples, barsToBeats, barsToSamples, beatsToSamples, secondsToSamples } from '../core/time.js';
import { barAt, beatSeconds, secondsBeat } from '../core/transport.js';
import { protectionDiff } from '../core/protection.js';
import {
  analyzeWavBuffer,
  analyzeMidiSummary,
  inferRoleFromTrack,
  analyzeFormAudit,
  compactFormAudit,
  stemBandOverlap,
  auditFrames, concurrentBands, sectionLoudness, measureWavPeak, analyzeStemAudibility, analyzeStemAudibilityWithFiles, analyzeStemSignal, inspectNoteWindows, sliceTrackEvents,
  stemActivityWindows,
  StemActivity,
  FormAuditExportMeta,
  FormAuditSectionInput,
  FormAuditThresholds,
  safeBackingBoostDb,
} from '../core/analysis.js';
import {
  listAvailableSeams, resolveSoundboxBalancePolicy, soundboxBalancePolicySchema, soundboxRoleBalance, tasteProfileSchema,
} from '../core/arrangement-seams.js';
import {
  ArrangementSpec, compileArrangementSpec, compileGenericSeamArranger, GENERIC_SEAM_ARRANGER_ID, renderGenericSeamSection, resolveSectionRealizer,
} from '../core/arrangement-spec.js';
import { registerBuiltinIdiomSeams } from '../core/idiom-realizers.js';
import { authorizedMixPlan, type MixPermissions, cabinetEqForPreset } from '../core/soundbox-mix.js';
import { recipeSkeletonSchema, styleRecipeSchema, resolveRecipeSection, type StyleRecipe } from '../core/style-recipe.js';
import { swingGridBeat } from '../core/arrangement-seam-core.js';
import { ParsedMidi, parseMidiBuffer } from '../core/midi-io.js';
import {
  STYLE_SOURCES,
  cloneStyleRoles,
  StyleBlueprint,
  StyleLibrary,
  StyleProfile,
  extractStyleProfileFromMidi,
  extractStyleProfileFromParsedMidis,
  generateStyleBlueprint,
} from '../core/style-engine.js';
import {
  FormLibrary,
  FormProfile,
  resolveHarmonySlot,
  learnFormFromMidiBuffers,
  learnFormFromParsedMidis,
} from '../core/form-engine.js';
import {
  applySwing,
  defaultSwingRatio,
  maxSwingRatio,
  maxTimingJitter,
  maxVelocityJitter,
  envelopeShapes,
  copySectionEvents,
  demudNotes,
  doubleOctave,
  expandChords,
  generateCcEnvelope,
  generateTransitionEvents,
  humanizeNotes,
  performanceNotes,
  mergeTransitionNotes,
  OverhangPolicy,
  parseChordSymbol,
  TransitionPrimitiveKind,
  transposeNotes,
} from '../core/music-transforms.js';
import { CheckpointStore, type RearrangementCheckpoint } from '../core/checkpoints.js';
import { ArrangementRecipe, ArrangerDescriptor, ArrangerRegistry, rearrangeSectionHarmony, sustainedMelody } from '../core/arranger-engine.js';
import { ArrangerLibrary } from '../core/arranger-library.js';
import type { ArrangerPatternSpec } from '../core/arranger-pattern-spec.js';
import { ACCOMPANIMENT_ROLES, ARRANGER_TRACK_ROLES, arrangerMeterSchema, matchesArrangerFilter, quarterBeatsPerBar, supportsMeter } from '../core/arranger-pattern-spec.js';
import { extractArrangerPatternFromMidi, extractArrangerPatternFromParsedMidis } from '../core/arranger-learner.js';

const performanceActions = ['strum', 'velocity_curve', 'groove_shift'] as const;
const tempoMap = z.array(z.object({ beat: z.number().finite().nonnegative(), bpm: z.number().min(1).max(1000),
  curve: z.enum(['step', 'linear']).optional() }).strict()).max(128).optional();
const meterMap = z.array(z.object({ beat: z.number().finite().nonnegative(), numerator: z.number().int().min(1).max(64),
  denominator: z.number().int().min(1).max(64).refine(n => (n & (n - 1)) === 0) }).strict()).max(128).optional();
const reviseId = id.regex(/\S/);
const note = z
  .object({
    pitch: z.number(),
    start: z.number(),
    length: z.number().positive(),
    velocity: z.number(),
    channel: z.number().int().min(0).max(15).optional(),
  })
  .passthrough();
const ccEvent = z.object({
  controller: z.number().int().min(0).max(127),
  beat: z.number().finite().min(0),
  value: z.number().int().min(0).max(127),
  channel: z.number().int().min(0).max(15).optional(),
});
const pitchBendEvents = z.array(z.object({
  beat: z.number().finite().min(0).max(1e12),
  value: z.number().int().min(-8192).max(8191),
  channel: z.number().int().min(0).max(15).optional(),
}).strict()).max(8192).optional();
const pitchBendPoints = z.array(z.object({
  position: z.number().finite().min(0).max(1),
  value: z.number().int().min(-8192).max(8191),
}).strict()).min(2).max(128);
const MAX_CURVE_EVENTS = 512;

function samplePitchBendCurve(start: number, end: number, points: z.infer<typeof pitchBendPoints>, channel?: number) {
  const ppq = 1920;
  const first = Math.round(start * ppq);
  const last = Math.round(end * ppq) - 1;
  if (last <= first || !Number.isSafeInteger(last) || !Number.isSafeInteger(first) ||
      first < 0 || points[0]!.position !== 0 || points.at(-1)!.position !== 1 ||
      points.some((point, i) => i > 0 && point.position <= points[i - 1]!.position)) {
    throw new IntegrationError('invalid_input', 'invalid_pitch_bend_curve');
  }
  const knots = new Map<number, number>();
  for (const point of points) knots.set(first + Math.round(point.position * (last - first)), point.value);
  const grid = new Set(knots.keys());
  const steps = Math.min(MAX_CURVE_EVENTS - knots.size, Math.floor((last - first) / 60));
  for (let n = 1; n < steps; n++) grid.add(first + Math.round(n * (last - first) / steps));
  const values = [...knots.entries()];
  const result: Array<{ beat: number; value: number; channel?: number }> = [];
  let left = 0;
  for (const tick of [...grid].sort((a, b) => a - b)) {
    while (left + 1 < values.length - 1 && tick > values[left + 1]![0]) left++;
    const [a, from] = values[left]!;
    const [b, to] = values[left + 1]!;
    const value = Math.round(from + (to - from) * (tick - a) / (b - a));
    if (result.at(-1)?.value !== value) result.push({ beat: tick / ppq, value, ...(channel === undefined ? {} : { channel }) });
  }
  return result;
}

// Zero-based General MIDI programs for the Engine's built-in preset IDs.
const GM_PRESET_PROGRAMS = new Map(Object.entries({
  'gm.piano': 0, 'gm.bright_piano': 1, 'gm.electric_piano': 4, 'gm.harpsichord': 6, 'gm.drawbar_organ': 16,
  'gm.nylon_guitar': 24, 'gm.steel_guitar': 25, 'gm.clean_electric_guitar': 27, 'gm.overdriven_guitar': 29,
  'gm.acoustic_bass': 32, 'gm.electric_bass_finger': 33, 'gm.electric_bass_pick': 34, 'gm.synth_bass': 38,
  'gm.violin': 40, 'gm.cello': 42, 'gm.pizzicato_strings': 45, 'gm.string_ensemble': 48, 'gm.slow_strings': 49,
  'gm.trumpet': 56, 'gm.brass_section': 61, 'gm.alto_sax': 65, 'gm.flute': 73,
  'gm.synth_lead': 80, 'gm.warm_pad': 89, 'gm.synth_drum': 118,
  'gm.drums_standard': 0, 'gm.drums_room': 8, 'gm.drums_electronic': 24,
}));
const audioAnalysisFields = {
  expected_sha256: z.string().length(64).regex(/^[0-9a-f]+$/i).optional(),
  bpm_hint: audioBpmSchema.optional(),
  meter_hint: audioMeterSchema.optional(),
};
const referenceTrackImportSchema = z.object({
  import_id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/),
  track_indexes: z.array(z.number().int().nonnegative()).min(1).max(64)
    .refine(indexes => new Set(indexes).size === indexes.length),
  insert_beat: z.number().finite().nonnegative().max(1e6).default(0),
  apply_tempo_map: z.boolean().default(false),
  reconcile_only: z.boolean().default(false),
}).strict();
const referenceActions = ['learn_reference_bundle', 'save_reference_bundle', 'list_reference_bundles', 'get_reference_bundle', 'invalidate_reference_bundles', 'suggest_reference_packs', 'export_reference_fact_draft'];
function writesMix(name: string, action: unknown) {
  return name === 'music_mix' && action !== 'effect_query' || name === 'music_mix_update' ||
    name === 'music_arrange' && action === 'setup_from_blueprint';
}

// Resolve selectors and wrapped arguments once for both preflight and dispatch.
// A flat field takes precedence. "name" is an argument unless it selects the tool.
// Describe the submitted notes only. The engine owns overlap, quantization and acceptance.
type NoteWrite = { track_id: string; notes: Note[]; clip_id?: string; edit_step_index?: number;
  bounds?: { timeline: ReturnType<typeof validateTimeline>; start: number; end: number; offset?: number } };

function describeNotes({ notes, bounds, clip_id, ...target }: NoteWrite) {
  let requested_new_notes = 0;
  let out_of_bounds;
  for (const note of notes) {
    if (note.action === 'delete') continue;
    if (note.action !== 'update') requested_new_notes++;
    if (!bounds || out_of_bounds || !Number.isFinite(note.start) || !Number.isFinite(note.length)) continue;
    const start_beat = note.start + (bounds.offset ?? 0);
    const end_beat = start_beat + note.length;
    if (start_beat < bounds.start || end_beat > bounds.end) {
      out_of_bounds = { bar_number: barAt(bounds.timeline, start_beat) + 1, pitch: note.pitch,
        start_beat, end_beat, boundary_limit: start_beat < bounds.start ? bounds.start : bounds.end };
    }
  }
  return { ...target, ...(clip_id && { clip_id }), requested_new_notes, ...(out_of_bounds && { out_of_bounds }) };
}

async function writeNotes(writes: NoteWrite[], dispatch: () => Promise<any>) {
  const requests = writes.filter(w => w.notes?.length).map(describeNotes);
  if (!requests.length) return dispatch();
  let result;
  try {
    result = await dispatch();
  } catch (error) {
    const e = sanitizeError(error);
    const reason = e.code === 'locked_scope' || e.code === 'locked_scope_violation' ? 'lock_rejected' : 'execution_failed';
    const details = e.details && typeof e.details === 'object' ? e.details : { cause: e.details };
    throw new IntegrationError(e.category, e.code, e.retryable, e.hint, { ...details,
      note_diagnostics: requests.map(request => ({ ...request, reconcilable: false, reason })) });
  }
  const note_diagnostics = requests.map(request => {
    const added = request.edit_step_index === undefined ? result?.added : result?.steps?.[request.edit_step_index]?.added;
    return Number.isSafeInteger(added) && added >= 0
      ? { ...request, reconcilable: true, added, dropped_notes: Math.max(0, request.requested_new_notes - added) }
      : { ...request, reconcilable: false, reason: 'missing_added' };
  });
  return { ...result, note_diagnostics };
}

function batchStep(raw: Record<string, any>) {
  const selector = raw.op ?? raw.tool ?? raw.tool_name;
  const nested = raw.arguments ?? raw.args ?? raw.params ?? raw.input;
  const args = { ...nested, ...Object.fromEntries(Object.entries(raw).filter(([key, value]) =>
    value !== undefined && (key !== 'name' || selector !== undefined))) };
  const toolName = selector ?? raw.name;
  if (['music_revise', 'music_mix', 'music_mix_update'].includes(toolName)) {
    for (const key of ['op', 'tool', 'tool_name', 'arguments', 'args', 'params', 'input']) delete args[key];
  }
  if (toolName === 'music_mix' || toolName === 'music_mix_update') delete args.name;
  return { toolName, args };
}

// Preserve the leaf validation issues without copying a nested batch's successful responses.
function batchFailure(index: number, response: Record<string, any>) {
  const nested = response.partial_failure ? response : response.details;
  if (Array.isArray(nested?.step_path) && typeof nested.original_error_code === 'string') {
    return { failed_step_index: index, step_path: [index, ...nested.step_path],
      original_error_code: nested.original_error_code, field_path: nested.field_path,
      validation_details: nested.validation_details };
  }
  const details = response.details;
  const issue = Array.isArray(details) ? details[0] : details;
  return { failed_step_index: index, step_path: [index], original_error_code: response.error_code,
    field_path: issue?.field_path ?? issue?.path, validation_details: details };
}

function checkBatchSteps(steps: unknown[], explicitCopyTargets = false, adapter?: EngineAdapter): boolean {
  let containsMix = false;
  const stack = [steps.entries()];
  const path: number[] = [];
  try {
    while (stack.length) {
      const next = stack.at(-1)!.next();
      if (next.done) {
        stack.pop();
        path.pop();
        continue;
      }
      const [index, step] = next.value;
      path[stack.length - 1] = index;
      if (!step || typeof step !== 'object') continue;
      const { toolName: selected, args } = batchStep(step);
      requireManualVocalPatch(selected, args);
      if (vocalToolSchema(selected, args))
        throw new IntegrationError('invalid_input', 'vocal_call_not_supported_in_batch');
      rangeUnit(args);
      if (args.txn_id != null || args.candidate_revision != null || args.transaction != null)
        throw new IntegrationError('invalid_input','untrusted_transaction_fields');
      if (explicitCopyTargets) checkCopyScope(selected, args);

      if (adapter && ['music_audition_render', 'music_export_artifact'].includes(selected)) adapter.requireMixV025(args);
      if (adapter && ['music_mix', 'music_mix_update'].includes(selected)) {
        adapter.requireMixV025(args);
        adapter.requireVocalFxV1(args);
        normalizeMixInput(args);
      }
      containsMix ||= writesMix(selected, args.action);
      const { steps: nested, action, mode } = args;
      const blocked = audioOperation(selected, { action, mode }) ??
        (selected === 'music_mix' && action === 'audio_learn_noise_profile' ||
          selected === 'music_style' && (referenceActions.includes(action) || action === 'import_reference_tracks') ||
          selected === 'music_arrange' && ['preview_midi', 'import_midi', 'rearrange_with_style', 'preview_bass_range', 'apply_bass_preview', 'discard_bass_preview'].includes(action) ? action : undefined);
      if (blocked) throw new IntegrationError('invalid_input', blocked + '_not_supported_in_batch');
      if (selected === 'music_batch' && Array.isArray(nested)) stack.push(nested.entries());
    }
  } catch (error) {
    const e = sanitizeError(error);
    throw new IntegrationError(e.category, e.code, e.retryable, e.hint, {
      ...batchFailure(path[0]!, { error_code: e.code, details: e.details }), step_path: path,
    });
  }
  return containsMix;
}

const soundboxPolicyFields = {
  policy_id: id.optional(),
  balance_policy: soundboxBalancePolicySchema.optional(),
};
const arrangementPreferenceFields = {
  arrangement_preset: id.optional(),
  policy_id: id.optional(),
  balance_policy: z.union([id, soundboxBalancePolicySchema]).optional(),
  taste_profile: z.union([id, tasteProfileSchema]).optional(),
  groove_provider: id.optional(),
  realizer_ids: z.record(id, id).optional(),
  section_realizer_overrides: z.record(id, z.record(id, id)).optional(),
};

registerBuiltinIdiomSeams();

type SoundBinding = NonNullable<TrackSummary['sound_binding']>;
type BassPreviewScope = { track_id: string; start_bar: number; end_bar: number; expected_revision: number };
const referenceHarmonySchema = z.object({
  bundle_id: referenceIdSchema,
  calibration_revision: z.number().int().nonnegative().safe(),
  start_bar: z.number().int().nonnegative().safe(),
}).strict();
type ReferenceHarmonyScope = z.infer<typeof referenceHarmonySchema>;
type ReferenceHarmony = ReferenceHarmonyScope & {
  name: string; source_sha256: string; end_bar: number; chords: string[]; min_confidence: number;
  source_range_seconds: { start: number; end: number };
};
function referenceHarmonyRanges(bars: readonly { index: number; chord: string }[]) {
  const ranges: { start_bar: number; end_bar: number }[] = [];
  for (const bar of [...bars].sort((a, b) => a.index - b.index)) {
    if (!bar.chord.trim() || bar.chord === 'N') continue;
    try { parseChordSymbol(bar.chord); } catch { continue; }
    const last = ranges.at(-1);
    if (last?.end_bar === bar.index) last.end_bar = bar.index + 1;
    else ranges.push({ start_bar: bar.index, end_bar: bar.index + 1 });
  }
  return ranges;
}
type BassPreview = {
  id: string;
  session: string;
  scope: BassPreviewScope;
  step: { op: 'replace_range_notes'; start: number; end: number; notes: Note[] };
  files: string[];
  reference?: ReferenceHarmony;
};
interface CalibrationProbe extends SoundResourceDiagnostics {
  sound_id: string;
  preset_id: string | null;
  track_ids: string[];
  role: string;
  midi_channel: number;
  effective_binding: SoundBinding | null;
  used_fallback: boolean;
  preview_duration_seconds: number | null;
  wall_elapsed_ms: number;
  measured_rms_dbfs: number | null;
  measured_peak_dbfs: number | null;
  advisory_volume_db: number | null;
  advisory_only: true;
  advisory_by_track: Array<{ track_id: string; role: string; advisory_volume_db: number | null; advisory_only: true }>;
  binding_fingerprint?: string;
  probe_flags: string[];
  error_code?: string;
}

function checkAuditCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new IntegrationError('execution_failed', 'audit_cancelled');
}

function safeSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'track';
}

function requestSignature(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]))
      : item,
  );
}

export function redactErrorPaths(value: string): string {
  return value
    .replace(/(["'`])(?:file:\/\/|\/|[A-Za-z]:[\\/]|\\\\)[^"'\x60\r\n]*\1/g, '$1[redacted]$1')
    .replace(/(^|[\s=:([{])(?:file:\/\/[^\s"'\x60]+|\/(?!\/)[^\s"'\x60]+|[A-Za-z]:[\\/][^\s"'\x60]+|\\\\[^\s"'\x60]+)/g, '$1[redacted]');
}

export function redactErrorData<T>(value: T): T;
export function redactErrorData(value: unknown): unknown {
  if (typeof value === 'string') return redactErrorPaths(value);
  if (Array.isArray(value)) return value.map(redactErrorData);
  if (value instanceof Error) return redactErrorPaths(value.message);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redactErrorPaths(key), redactErrorData(item)]));
  }
  return value;
}

function lifecycleAction(name: string, action?: string): string | undefined {
  if (name === 'music_create_project' || (name === 'music_project' && action === 'create')) return 'create';
  if (name === 'music_open_project' || (name === 'music_project' && action === 'open')) return 'open';
  if (name === 'music_project' && action === 'reopen') return 'reopen';
  if (name === 'music_close_project' || (name === 'music_project' && action === 'close')) return 'close';
  return undefined;
}

function batchMutates(steps: unknown, depth = 0): boolean {
  if (!Array.isArray(steps) || depth > 32) return true;
  return steps.some(step => {
    if (!step || typeof step !== 'object') return true;
    const { toolName, args } = batchStep(step);
    return toolName === 'music_batch' ? batchMutates(args.steps, depth + 1) : isWriteTool(toolName, args);
  });
}

function isWriteTool(name: string, input: any): boolean {
  switch (name) {
    case 'music_mix': return input.action !== 'effect_query';
    case 'music_arrange': return !['preview_midi', 'preview_bass_range', 'discard_bass_preview'].includes(input.action);
    case 'music_project': return input.action !== 'checkpoint_list';
    case 'music_sound':
      return ['register', 'update', 'remove', 'bind', 'preview',
        'pack_import', 'pack_apply', 'pack_export', 'pack_delete'].includes(input.action) ||
        (input.action === 'scan' && Boolean(input.auto_register));
    case 'music_style':
      return (input.action === 'import_reference_tracks' && !input.reference_import?.reconcile_only) || ['save_reference_bundle', 'invalidate_reference_bundles', 'save', 'update', 'delete', 'form_save', 'form_update', 'form_delete', 'arranger_delete'].includes(input.action) ||
        (input.action === 'blend' && input.save !== false) ||
        (['learn_midi', 'learn_form', 'learn_arranger'].includes(input.action) && Boolean(input.save || input.save_as));
    case 'music_analyze': return input.mode === 'stem_audit' || (input.mode === 'style_profile' && Boolean(input.save_as));
    case 'music_audition': return input.action !== 'status';
    case 'music_audition_render': return input.action !== 'preview_vocal' &&
      (input.action !== 'audition' || (input.transport_action ?? 'status') !== 'status');
    default:
      return [
        'music_create_project', 'music_open_project', 'music_close_project', 'music_save_verify', 'music_set_timeline',
        'music_create_track', 'music_bind_sound', 'music_midi_edit', 'music_midi_range_replace', 'music_mix_update',
        'music_export_artifact', 'music_revise', 'music_mix', 'music_batch',
      ].includes(name);
  }
}

const REARRANGE_ROLES = new Set<string>([...ACCOMPANIMENT_ROLES, 'strings']);
const REARRANGE_ROLE_BANDS = {
  band: { drums: [-2, 0], bass: [-4, -1.5], harmony: [-6, -3.5], strings: [-12, -9] },
  acoustic: { drums: [-14, -9], bass: [-8, -5], harmony: [-5.5, -2.5], strings: [-10, -7] },
  orchestral: { drums: [-10, -6], bass: [-7, -4], harmony: [-7, -4], strings: [-6.5, -3.5] },
  electronic: { drums: [-1.5, 0.5], bass: [-3, -1], harmony: [-6.5, -4], strings: [-11, -8] },
  mandopop: { drums: [-7.5, -4.5], bass: [-6, -3.5], harmony: [-4.5, -2], strings: [-7.5, -4.5] },
  jazz: { drums: [-8, -4.5], bass: [-5.5, -3], harmony: [-7, -4.5], strings: [-12, -9] },
} as const;

export function resolveRearrangeRoleBands(style: Pick<StyleProfile, 'style_id' | 'tags'>, mix: StyleRecipe['mix_layer']['preset']) {
  const { style_id: id, tags } = style;
  // The jazz mixes explicitly select a jazz balance. Wide reverb also serves acoustic
  // styles, so a known style keeps its own balance with wide_cinematic or v32_glued.
  if (mix === 'live_jazz' || mix === 'dry_lofi') return REARRANGE_ROLE_BANDS.jazz;
  if (id === 'mandopop_ballad' || tags.includes('mandopop')) return REARRANGE_ROLE_BANDS.mandopop;
  if (id === 'guofeng' || id === 'acoustic_folk') return REARRANGE_ROLE_BANDS.acoustic;
  if (id === 'cinematic' || id === 'light_orchestral') return REARRANGE_ROLE_BANDS.orchestral;
  if (id === 'electronic') return REARRANGE_ROLE_BANDS.electronic;
  if (id === 'jazz_swing' || id === 'lofi_jazz') return REARRANGE_ROLE_BANDS.jazz;
  if (id === 'band_rock' || id === 'pop_ballad') return REARRANGE_ROLE_BANDS.band;
  if (tags.some((tag) => ['guofeng', 'pentatonic', 'folk'].includes(tag))) return REARRANGE_ROLE_BANDS.acoustic;
  if (tags.some((tag) => ['cinematic', 'orchestral'].includes(tag))) return REARRANGE_ROLE_BANDS.orchestral;
  if (tags.includes('electronic')) return REARRANGE_ROLE_BANDS.electronic;
  if (tags.some((tag) => ['jazz', 'swing'].includes(tag))) return REARRANGE_ROLE_BANDS.jazz;
  return mix === 'wide_cinematic' ? REARRANGE_ROLE_BANDS.orchestral : REARRANGE_ROLE_BANDS.band;
}

type ProjectEffect = { effect_id: string; parameters: Record<string, number> };
interface RearrangementTrack extends Omit<TrackSummary, 'notes' | 'cc' | 'mix' | 'sound_binding'> {
  notes: Note[];
  cc: ControlChange[];
  clips?: Array<{ clip_id: string; start: number; length: number; source_offset: number;
    notes: Note[]; cc: ControlChange[]; pitch_bend?: TrackSummary['pitch_bend'] }>;
  mix: { gain_db: number; pan: number; mute: boolean; solo: boolean };
  sound_binding: SoundBinding | null;
  effects: ProjectEffect[];
  automation: Array<{ parameter: string; controller?: number; channel: number; points: unknown[] }>;
}
interface RearrangementProject {
  tracks: RearrangementTrack[];
  timeline: { bpm: number; numerator: number; denominator: number; meter_map?: unknown[] };
  master: { effects: ProjectEffect[] } & Record<string, unknown>;
}

// The summary projects clip offsets and trims into song time. Keep the dump intact for rollback.
function rearrangementEvents(tracks: TrackSummary[]) {
  const playback = new Map(tracks.map(track => [track.track_id, track]));
  return (track: RearrangementTrack) => {
    if (!track.clips?.length) return track;
    const events = playback.get(track.track_id);
    if (!events?.notes || !events.cc) throw new IntegrationError('precondition', 'rearrange_clip_events_missing');
    return { notes: events.notes, cc: events.cc, pitch_bend: events.pitch_bend };
  };
}

// Clip sources require explicit project-wide note IDs, including notes outside the visible crop.
function firstFreeNoteId(tracks: RearrangementTrack[]) {
  let next = 0;
  for (const track of tracks) {
    for (const source of [track, ...(track.clips ?? [])]) {
      for (const note of source.notes) {
        if (typeof note.note_id === 'number') next = Math.max(next, note.note_id + 1);
      }
    }
  }
  return next;
}

function replaceMixEffects(effects: ProjectEffect[], replacements: Record<string, Record<string, number> | undefined>) {
  return [...effects.filter(({ effect_id }) => !Object.hasOwn(replacements, effect_id)),
    ...Object.entries(replacements).flatMap(([effect_id, parameters]) => parameters ? [{ effect_id, parameters }] : [])];
}

function transitionAllowsRole(kind: TransitionPrimitiveKind, role: ReturnType<typeof inferRoleFromTrack>, explicit: boolean): boolean {
  if (kind === 'drum_fill' || kind === 'cymbal_crash') return role === 'drums';
  if (kind === 'turnaround_bass') return role === 'bass';
  if (kind === 'mute_drop') return explicit || ['drums', 'bass', 'harmony'].includes(role);
  return role !== 'drums';
}

function midiRegionCount(track: any): number | undefined {
  return track.midi_region_count ?? track.region_count ?? (track.midi_regions ?? track.regions)?.length;
}

function hasUnsupportedMidiRegions(track: any, notes: Note[]): boolean {
  const noteIds = notes.flatMap((n) => n.note_id === undefined ? [] : [n.note_id]);
  const regions = track.midi_regions ?? track.regions;
  return (midiRegionCount(track) ?? 0) > 1 || new Set(noteIds).size < noteIds.length ||
    (Array.isArray(regions) && regions.some((region) => (region.start_beat ?? region.position_beat ?? 0) !== 0 ||
      (region.source_start_beat ?? 0) !== 0));
}

function windowNotes(notes: Note[], start: number, end: number): Note[] {
  return notes.filter((n) => n.start >= start - 1e-6 && n.start + n.length <= end + 1e-6);
}

function windowCc(cc: ControlChange[], start: number, end: number): ControlChange[] {
  return cc.filter((c) => c.beat >= start - 1e-6 && c.beat < end - 1e-6);
}

function midiFingerprint(notes: Note[], cc: ControlChange[], channel: number): string {
  return JSON.stringify([
    notes.map((n) => JSON.stringify([n.start, n.pitch, n.length, n.velocity, n.channel ?? channel])).sort(),
    cc.map((c) => JSON.stringify([c.beat, c.controller, c.value, c.channel ?? channel])).sort(),
  ]);
}

function arrangerMetadata({ enhanceBlueprint: _enhance, planAccompaniment: _plan, planGlue: _glue, ...metadata }: ArrangerDescriptor) {
  return metadata;
}

function trackMidiFingerprint(track: any, channel: number): string | undefined {
  if (!Array.isArray(track?.notes) || !Array.isArray(track?.cc)) return undefined;
  return JSON.stringify([midiRegionCount(track), midiFingerprint(track.notes, track.cc, channel)]);
}

function arrangerWriteMatches(track: any, plan: {
  channel: number;
  expectedNotes: Note[];
  expectedCc: ControlChange[];
  regionCount?: number;
}): boolean {
  if (trackMidiFingerprint(track, plan.channel) === undefined || hasUnsupportedMidiRegions(track, track.notes)) return false;
  const count = midiRegionCount(track);
  if (plan.regionCount !== undefined && count !== Math.max(plan.regionCount,
    plan.expectedNotes.length || plan.expectedCc.length ? 1 : 0)) return false;

  // The engine stores musical time in ticks. Allow sub-tick rounding on successful readback.
  const withinTick = (a: number, b: number) => Math.abs(a - b) <= 1 / 1920;
  const noteKey = (note: Note) => 128 * (note.channel ?? plan.channel) + note.pitch;
  const ccKey = (cc: ControlChange) => 128 * (cc.channel ?? plan.channel) + cc.controller;
  const sortNotes = (notes: Note[]) => [...notes].sort((a, b) =>
    noteKey(a) - noteKey(b) || a.velocity - b.velocity || a.start - b.start || a.length - b.length);
  const sortCc = (cc: ControlChange[]) => [...cc].sort((a, b) =>
    ccKey(a) - ccKey(b) || a.value - b.value || a.beat - b.beat);
  if (track.notes.length !== plan.expectedNotes.length || track.cc.length !== plan.expectedCc.length) return false;
  const notes = sortNotes(track.notes);
  const cc = sortCc(track.cc);
  return sortNotes(plan.expectedNotes).every((expected, i) => {
    const actual = notes[i]!;
    return noteKey(actual) === noteKey(expected) && actual.velocity === expected.velocity &&
      withinTick(actual.start, expected.start) && withinTick(actual.length, expected.length);
  }) && sortCc(plan.expectedCc).every((expected, i) => {
    const actual = cc[i]!;
    return ccKey(actual) === ccKey(expected) && actual.value === expected.value && withinTick(actual.beat, expected.beat);
  });
}

export type ServiceOptions = AdapterOptions & { explicitCopyTargets?: boolean };

export interface MusicServiceAudioImportResult extends Omit<AudioImportResult, 'revision'> {
  session_id?: string;
  revision: number;
  engine_revision?: number;
}

export interface MusicServiceDesktopEditResult extends DesktopEditResult {
  session_id?: string;
  engine_revision: number;
}

export interface MusicServiceAudioEnvelopeResult extends AudioEnvelopeResult {
  session_id?: string;
  engine_revision: number;
}

type SummaryTrack = TrackSummary & { audio_region_count?: number; audio_regions?: AudioRegion[] };
type DesktopInvocation = { binding: Record<string, unknown>; event: Record<string, unknown> };
export interface VocalCandidatePreviewRequest extends TxnPreviewWindow {
  txn_id: string;
  candidate_revision: number;
  operation_id?: string;
  track_ids?: string[];
  bypass_vocal_edit?: boolean;
}

function candidatePreviewWindow(binding: Partial<Record<keyof TxnPreviewWindow | 'track_ids' | 'bypass_vocal_edit', unknown>>) {
  const { start_sample, end_sample, start_samples, end_samples, start_beat, end_beat, start_bar, end_bar,
    track_ids, bypass_vocal_edit } = binding;
  return { start_sample, end_sample, start_samples, end_samples, start_beat, end_beat, start_bar, end_bar,
    track_ids, bypass_vocal_edit } as TxnPreviewWindow & Pick<VocalCandidatePreviewRequest, 'track_ids' | 'bypass_vocal_edit'>;
}

const vocalReadBindings = ['vocal_analyze', 'vocal_query', 'vocal_dry_preview'] as const;

// Project dumps contain media locators. Only these numeric coordinates and
// the strict edit spec may cross the model boundary.
const sampleIndex = z.number().int().safe().nonnegative();
const vocalTimeline = z.object({
  bpm: z.number().positive(), numerator: sampleIndex.positive(), denominator: sampleIndex.positive(),
  tempo_map: tempoMap, meter_map: meterMap,
});
const vocalRegion = z.object({
  track_id: vocalObjectId, region_id: vocalObjectId, source_sha256: vocalDigest,
  position_samples: sampleIndex, offset_samples: sampleIndex, length_samples: sampleIndex.positive(),
  source_sample_rate: sampleIndex.positive(), source_frames: sampleIndex.positive(),
  has_split_context: z.boolean(), vocal_edit: vocalEditSpec.nullable(),
});
const vocalPage = z.object({
  source_sha256: vocalDigest, sample_rate: sampleIndex.positive(), total_frames: sampleIndex.positive(),
  start_frame: sampleIndex, end_frame: sampleIndex.positive(),
  notes: z.array(z.object({
    start_frame: sampleIndex, end_frame: sampleIndex.positive(),
    center_midi: z.number().finite(), center_hz: z.number().finite(), drift_cents: z.number().finite(),
    vibrato_depth_cents: z.number().finite(), vibrato_rate_hz: z.number().finite(),
    voiced_ratio: z.number().finite(), rms_db: z.number().finite(),
  })).max(64),
  has_more: z.boolean(), next_start_frame: sampleIndex.nullable(),
});

type VocalRevision = z.infer<typeof vocalPatchRequest>;
function vocalSettings(edit: VocalEditSpec | null) {
  if (!edit) return null;
  const { scale_root = null, scale_mode = null, strength, stability, vibrato_preserve } = edit;
  return { scale_root, scale_mode, strength, stability, vibrato_preserve };
}

// Global changes cover local note changes too. These display ranges never
// grant permission to edit a locked track.
function changedVocalRanges(before: VocalEditSpec | null, after: VocalEditSpec | null, total: number) {
  const global = (edit: VocalEditSpec | null) => [
    edit?.scale_root, edit?.scale_mode, edit?.strength ?? 0.8, edit?.stability ?? 0,
    edit?.vibrato_preserve ?? 1, edit?.warp_anchors ?? [],
  ];
  if (requestSignature(global(before)) !== requestSignature(global(after)))
    return [{ start_frame: 0, end_frame: total }];
  const changes = new Map<string, { start_frame: number; end_frame: number }>();
  for (const edit of [before, after]) {
    if (!edit) continue;
    for (const key of ['note_overrides', 'merge_ranges', 'split_frames'] as const) {
      for (const item of edit[key] ?? []) {
        const signature = requestSignature([key, item]);
        if (changes.delete(signature)) continue;
        const { start_frame, end_frame } = typeof item === 'number'
          ? { start_frame: item, end_frame: item + 1 } : item;
        changes.set(signature, { start_frame, end_frame });
      }
    }
  }
  const ranges: { start_frame: number; end_frame: number }[] = [];
  for (const range of [...changes.values()].sort((a, b) => a.start_frame - b.start_frame)) {
    const last = ranges.at(-1);
    if (last && range.start_frame < last.end_frame) last.end_frame = Math.max(last.end_frame, range.end_frame);
    else ranges.push(range);
  }
  return ranges;
}

type OperationEntry = { signature: string } & ({ result: any } | { error: IntegrationError });
const MAX_OPERATION_RECEIPTS_PER_SESSION = 256;
const MAX_ARRANGER_OPERATIONS = 256;
// A full-range audit render needs the same per-request budget as an ordinary audio export.
const AUDIO_EXPORT_TIMEOUT_MS = 120_000;

// A mixed batch can create/delete tracks or alter a chain through another
// tool. Stop predicting state at that boundary. Any subsequent failure is
// handled by the atomic execution path, even if its code says invalid_input.
function validateCandidateInput(name: string, input: any, snapshot: any, adapter: EngineAdapter, path: FieldPath = []): boolean {
  try {
    // Reject malformed reads before dispatch, including reads inside a write batch.
    // A dispatch failure can already have aborted the candidate.
    if (name === 'music_inspect') {
      const query = parseToolInput(name, input);
      if (query.view === 'audio_regions' && !query.track_id)
        throw new IntegrationError('invalid_input', 'track_id_required', true, 'Supply an audio track_id.',
          [{ path: ['track_id'], code: 'track_id_required' }]);
      return true;
    }
    if (name === 'music_revise' && input.action === 'vocal_patch') {
      parseToolInput(name, input);
      return false;
    }
    if (name !== 'music_mix' && name !== 'music_batch') return !isWriteTool(name, input);
    if (name === 'music_mix') {
      adapter.requireMixV025(input);
      adapter.requireVocalFxV1(input);
    }
    const effectQuery = name === 'music_mix' && input.action === 'effect_query';
    if (effectQuery && snapshot) {
      // Resolve the slot before schema validation so even malformed slots get snapshot diagnostics.
      const { action, node_id, slot, effect_id } = input;
      preflightMix(snapshot, { action, node_id, slot, effect_id });
    }
    const parsed = parseToolInput(name, input);
    if (name === 'music_mix' && snapshot && !effectQuery) preflightMix(snapshot, parsed);
    if (name === 'music_batch') {
      // After a non-mix write the graph cannot be predicted. Still validate
      // all remaining mix schemas and aliases before dispatching the first step.
      for (const [index, step] of parsed.steps.entries()) {
        const { toolName, args } = batchStep(step);
        if (!validateCandidateInput(toolName, args, snapshot, adapter, [...path, 'steps', index])) snapshot = undefined;
      }
      return !!snapshot;
    }
    return true;
  } catch (error) {
    if (error instanceof IntegrationError && error.category === 'invalid_input' && name === 'music_inspect' &&
        error.details === undefined) {
      // Cross-field validation can identify the query but no single field.
      throw new IntegrationError(error.category, error.code, false, error.hint, [{ path, code: error.code }]);
    }
    if (error instanceof IntegrationError && error.category === 'invalid_input' && path.length && name !== 'music_batch' &&
        Array.isArray(error.details)) {
      throw new IntegrationError(error.category, error.code, false, error.hint,
        error.details.map(issue => ({ ...issue, path: [...path, ...issue.path] })));
    }
    throw error;
  }
}

// Validate the entire static batch before dispatch. PTC dispatches each dynamic
// call through this same gate and the host terminates the program on failure.
function requireRollbackable(name: string, input: any, budget = { left: 1024 }, depth = 0): void {
  if (depth > 32 || --budget.left < 0) throw new IntegrationError('invalid_input', 'candidate_budget_exceeded');
  requireManualVocalPatch(name, input);
  const action = input.action;
  if (name === 'music_batch' && Array.isArray(input.steps)) {
    for (const [index, step] of input.steps.entries()) {
      try {
        if (!step || typeof step !== 'object' || Array.isArray(step))
          throw new IntegrationError('invalid_input', 'invalid_tool_arguments');
        const { toolName, args } = batchStep(step);
        requireRollbackable(toolName, args, budget, depth + 1);
      } catch (error) {
        const e = sanitizeError(error);
        throw new IntegrationError(e.category, e.code, e.retryable, e.hint,
          batchFailure(index, { error_code: e.code, details: e.details }));
      }
    }
    return;
  }
  if (name === 'music_inspect' || name === 'music_mix' && action !== 'audio_learn_noise_profile' || name === 'music_revise' ||
      name === 'music_project' && ['set_timeline','rename'].includes(action) ||
      name === 'music_analyze' && ['midi', 'vocal_notes'].includes(input.mode ?? 'midi') ||
      name === 'music_arrange' && (['create_track','edit_midi','adjust_velocity','expand_chords',
        'setup_from_blueprint','copy_section','apply_arranger_stage','apply_transition'].includes(action) ||
        action === 'desktop_edit' && input.edit_action === 'apply') ||
      name === 'music_style' && ['list','get','blueprint','form_list','form_get','arranger_list','arranger_get','seam_list'].includes(action) ||
      name === 'music_sound' && ['bind','catalog','search','capabilities','pack_list','pack_get'].includes(action)) return;
  throw new IntegrationError('precondition','candidate_operation_forbidden');
}

export class MusicService {
  readonly adapter: EngineAdapter;
  readonly sandbox: Sandbox;
  readonly styles: StyleLibrary;
  readonly forms: FormLibrary;
  readonly referenceBundles: ReferenceBundleLibrary;
  readonly checkpoints: CheckpointStore;
  readonly arrangers: ArrangerRegistry;
  private readonly opts: ServiceOptions;
  private invocationQueue: Promise<void> = Promise.resolve();
  private referencedSessionId?: string;
  private closedSession?: string;
  private lastBlueprint?: { sessionId: string; revision: number; blueprint: StyleBlueprint };
  private readonly midiPreviewKey = crypto.randomBytes(32);
  private readonly operationCache = new Map<string | undefined, Map<string, OperationEntry>>();
  private readonly retiredOperations = new Map<string, string>();
  private recoveryReceipt?: OperationEntry;
  private readonly arrangerOperations = new Map<string, OperationEntry>();
  private operationSession?: string;
  private readonly transitionCache = new Map<string, { signature: string; fingerprint?: string; result?: any }>();
  private readonly soundCapabilities: SoundCapabilityIndex;
  private mixOnly = false;
  private readonly roleMaps = new Map<string, Map<string, string>>();
  private bassPreview?: BassPreview;
  private readonly setupBlueprints = new Map<string, {
    blueprint: StyleBlueprint; arrangementSpec: ArrangementSpec; revision: number; useGenericSeams: boolean;
  }>();
  private recoveryRequired = false;
  private readonly audioDecodeProcesses = new AudioDecodeProcessRegistry();
  private readonly audioShutdown = new AbortController();
  private readonly audioJobs = new Set<Promise<unknown>>();
  private readonly maxConcurrentAudioJobs = 2;
  private readonly transcriptions = new TranscriptionRegistry(createAmtProviders(this.audioDecodeProcesses), { includeBuiltinAmt: false });

  private candidate?: {
    service: MusicService; view: CandidateView;
    hasVocalWrite?: boolean;
    validation: Map<string, { signature: string; error: IntegrationError }>;
    writeValidationFailures: number;
    correctionPending: boolean;
  };
  private activeVocalPreview?: AbortController;
  private readonly groups = new Map<string, {before: ReturnType<MusicService['contextSnapshot']>; after: ReturnType<MusicService['contextSnapshot']>}>();
  private contextSnapshot() {
    const id = this.currentSessionId()!;
    return structuredClone({ roles: this.roleMaps.get(id), setup: this.setupBlueprints.get(id), last: this.lastBlueprint });
  }
  private restoreContext(snapshot: ReturnType<MusicService['contextSnapshot']>) {
    const id = this.currentSessionId()!;
    const {roles, setup, last} = structuredClone(snapshot);
    if (last) last.revision = this.adapter.getRevision();
    if (setup) setup.revision = this.adapter.getRevision();
    this.lastBlueprint = last;
    if (roles) this.roleMaps.set(id, roles); else this.roleMaps.delete(id);
    if (setup) this.setupBlueprints.set(id, setup); else this.setupBlueprints.delete(id);
    this.transitionCache.clear();
  }

  constructor(opts: ServiceOptions, adapter?: EngineAdapter) {
    this.adapter = adapter ?? new EngineAdapter(opts);
    this.soundCapabilities = new SoundCapabilityIndex(this.adapter);
    this.opts = { ...opts, engineKind: this.adapter.getConfiguredEngineKind() };
    this.sandbox = this.adapter.getSandbox();
    this.referenceBundles = new ReferenceBundleLibrary(this.sandbox.root);
    this.styles = new StyleLibrary(this.sandbox.root);
    this.forms = new FormLibrary(this.sandbox.root);
    this.arrangers = new ArrangerRegistry(this.sandbox.root);
    this.checkpoints = new CheckpointStore(this.sandbox.root);
  }

  async start() {
    await this.adapter.start();
  }

  supportsAudioStreamV1(): boolean { return this.adapter.supportsAudioStreamV1(); }
  supportsAudioEnvelopeV1(): boolean { return this.adapter.supportsAudioEnvelopeV1(); }
  supportsVocalEditV1(): boolean { return this.adapter.supportsVocalEditV1(); }
  supportsVocalAnalysisV1(): boolean { return this.adapter.supportsVocalAnalysisV1(); }
  supportsVocalPreviewV1(): boolean { return this.adapter.supportsVocalPreviewV1(); }
  supportsWorldVocalV1(): boolean { return this.adapter.supportsWorldVocalV1(); }
  supportsVocalFxV1(): boolean { return this.adapter.supportsVocalFxV1(); }
  supportsVocalExportV1(): boolean { return this.adapter.supportsVocalExportV1(); }

  /** expected_revision and the returned revision refer to the service head. */
  audioLearnNoiseProfile(input: Omit<AudioLearnNoiseProfileRequest, 'request_id' | 'locked_tracks'> & {
    operation_id?: string;
  }, signal?: AbortSignal, desktop?: DesktopInvocation, lockedTracks?: string[]):
      Promise<AudioLearnNoiseProfileResult & { engine_revision: number }> {
    return this.invoke('music_mix', { ...input, action: 'audio_learn_noise_profile' }, signal, desktop, lockedTracks);
  }

  audioNoiseProfileQuery(input: Pick<AudioNoiseProfileQueryRequest, 'profile_id'> & {
    expected_revision?: number; operation_id?: string;
  } = {}, signal?: AbortSignal, desktop?: DesktopInvocation):
      Promise<AudioNoiseProfileQueryResult & { engine_revision: number }> {
    return this.invoke('music_inspect', { ...input, view: 'noise_profiles' }, signal, desktop);
  }

  /** Host read serialized with other invocations in this project session. */
  audioWaveformWindow(input: AudioWaveformWindowRequest, expectedRevision?: number, signal?: AbortSignal): Promise<AudioWaveformWindowResult> {
    return this.queueMediaRead(input, signal, () => this.adapter.audioWaveformWindow(input, expectedRevision));
  }

  async vocalAnalyze(input: VocalAnalyzeRequest, expectedRevision?: number, signal?: AbortSignal): Promise<VocalAnalyzeResult> {
    const parsed = vocalAnalyzeRequest.safeParse(input);
    if (!parsed.success) throw new IntegrationError('invalid_input', 'invalid_vocal_analyze');
    return this.queueMediaRead(parsed.data, signal, () => this.adapter.vocalAnalyze(parsed.data, expectedRevision, signal), 'render_cancelled');
  }

  async vocalQuery(input: VocalQueryRequest, expectedRevision?: number, signal?: AbortSignal): Promise<VocalQueryResult> {
    const parsed = vocalQueryRequest.safeParse(input);
    if (!parsed.success) throw new IntegrationError('invalid_input', 'invalid_vocal_query');
    return this.queueMediaRead(parsed.data, signal, () => this.adapter.vocalQuery(parsed.data, expectedRevision, signal), 'render_cancelled');
  }

  async vocalDryPreview(input: VocalDryPreviewRequest, expectedRevision?: number, signal?: AbortSignal): Promise<VocalDryPreviewResult> {
    const parsed = vocalDryPreviewRequest.safeParse(input);
    if (!parsed.success) throw new IntegrationError('invalid_input', 'invalid_vocal_preview_window');
    const request = parsed.data;
    return this.queueMediaRead(request, signal, async () => {
      if (!this.supportsVocalAnalysisV1()) throw new IntegrationError('unavailable', 'vocal_analysis_v1_unavailable');
      // A one-frame read obtains the native rate from the same isolated view.
      if (request.end_frame - request.start_frame > vocalPreviewFramesAtMinRate) {
        const { track_id, region_id, txn_id, candidate_revision } = request;
        const source = await this.adapter.audioWaveformWindow({
          track_id, region_id, txn_id, candidate_revision, start_sample: 0, end_sample: 1, buckets: 1,
        }, expectedRevision);
        validateVocalPreviewDuration(request, source.sample_rate);
      }
      return this.adapter.vocalDryPreview(request, expectedRevision, signal);
    }, 'render_cancelled');
  }

  /** Host-only audition of the current staged vocal window. */
  previewVocal(input: VocalCandidatePreviewRequest, signal?: AbortSignal): Promise<VocalPreviewResult> {
    return this.queueMediaRead(input, signal, () => this.renderCandidateVocal(input, signal),
      'render_cancelled');
  }

  private async renderCandidateVocal(input: VocalCandidatePreviewRequest, signal?: AbortSignal):
      Promise<VocalPreviewResult> {
    if (this.recoveryRequired) throw new IntegrationError('uncertain', 'RECOVERY_REQUIRED');
    const view = this.candidate?.view;
    if (!view || input.txn_id !== view.txn_id) throw new IntegrationError('conflict', 'invalid_txn_id');
    if (input.candidate_revision !== view.candidate_revision)
      throw new IntegrationError('conflict', 'stale_candidate_revision');
    if (view.mix_only) throw new IntegrationError('precondition', 'candidate_operation_forbidden');
    this.adapter.checkRevision(view.project_revision);
    if (view.engine_revision !== this.adapter.desktopHead().engine_revision)
      throw new IntegrationError('conflict', 'stale_expected_revision');
    const operation_id = input.operation_id ?? crypto.randomUUID();
    const controller = new AbortController();
    this.activeVocalPreview = controller;
    try {
      const result = await this.adapter.txnPreview({
        ...candidatePreviewWindow(input),
        task_id: view.task_id, session_generation: view.session_generation,
        txn_id: view.txn_id, candidate_revision: view.candidate_revision,
        project_revision: view.project_revision, engine_revision: view.engine_revision, operation_id, preview_kind: 'vocal',
      }, signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
      if (result.state !== 'ACTIVE' || result.preview_kind !== 'vocal' || result.txn_id !== view.txn_id ||
          result.candidate_revision !== view.candidate_revision || result.base_revision !== view.project_revision ||
          result.engine_revision !== view.engine_revision || !Number.isSafeInteger(result.preview_generation) ||
          !/^[a-f0-9]{64}$/.test(result.preview_digest) || !/^[a-f0-9]{64}$/.test(result.audio_digest)) {
        throw new IntegrationError('conflict', 'invalid_preview_binding');
      }
      return result;
    } finally {
      this.activeVocalPreview = undefined;
    }
  }

  private queueMediaRead<T>(
    input: { txn_id?: string; candidate_revision?: number }, signal: AbortSignal | undefined, read: () => Promise<T>,
    cancelCode?: string,
  ): Promise<T> {
    const run = this.invocationQueue.then(async () => {
      if (signal?.aborted && cancelCode) throw new IntegrationError('execution_failed', cancelCode);
      signal?.throwIfAborted();
      // Check the live view after preceding queued edits, outside the write/abort path.
      if (input?.txn_id !== undefined || input?.candidate_revision !== undefined) {
        const view = this.candidate?.view;
        if (!view || input.txn_id !== view.txn_id) throw new IntegrationError('conflict', 'invalid_txn_id');
        if (input.candidate_revision !== view.candidate_revision)
          throw new IntegrationError('conflict', 'stale_candidate_revision');
      }
      return read();
    });
    this.invocationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async close() {
    this.activeVocalPreview?.abort();
    this.audioShutdown.abort();
    await Promise.allSettled([this.audioDecodeProcesses.closeAll(), ...this.audioJobs]);
    await this.adapter.close();
    await this.invocationQueue;
    await this.clearBassPreview();
    this.setupBlueprints.clear();
    this.operationCache.clear();
    this.retiredOperations.clear();
    this.recoveryReceipt = undefined;
  }

  private requireDesktopEdits() {
    if (!this.adapter.supportsDesktopEdits())
      throw new IntegrationError('unavailable', 'desktop_edit_unavailable');
  }

  private async clearBassPreview() {
    const files = this.bassPreview?.files ?? [];
    this.bassPreview = undefined;
    await Promise.allSettled(files.map(file => fs.rm(file, { force: true })));
  }

  private async referenceHarmony(scope: ReferenceHarmonyScope, barCount: number): Promise<ReferenceHarmony> {
    const bundle = await this.referenceBundles.get(scope.bundle_id);
    if (!isAudioReference(bundle)) throw new IntegrationError('precondition', 'audio_reference_required');
    const { manifest, skeleton, style } = bundle;
    if (manifest.validity !== 'valid' || manifest.calibration.revision !== scope.calibration_revision) {
      throw new IntegrationError('conflict', 'bass_preview_reference_changed', false, 'select_a_current_reference_bundle');
    }
    const end_bar = scope.start_bar + barCount;
    const bars = skeleton.bars.filter(bar => bar.index >= scope.start_bar && bar.index < end_bar)
      .sort((a, b) => a.index - b.index);
    if (bars.length !== barCount || bars.some((bar, i) => bar.index !== scope.start_bar + i || !bar.chord.trim() || bar.chord === 'N')) {
      throw new IntegrationError('precondition', 'bass_preview_reference_bars_unavailable', false, 'choose_contiguous_reference_bars_with_chords');
    }
    for (const bar of bars) parseChordSymbol(bar.chord);
    return {
      bundle_id: scope.bundle_id, calibration_revision: scope.calibration_revision, start_bar: scope.start_bar,
      end_bar, name: style.name, source_sha256: manifest.source_sha256,
      source_range_seconds: { start: bars[0]!.start_seconds, end: bars.at(-1)!.end_seconds },
      chords: bars.map(bar => bar.chord), min_confidence: Math.min(...bars.map(bar => bar.confidence)),
    };
  }

  private async checkBassReference(reference: ReferenceHarmony | undefined) {
    if (!reference) return;
    const current = await this.referenceHarmony(reference, reference.end_bar - reference.start_bar);
    if (requestSignature(current) !== requestSignature(reference)) {
      throw new IntegrationError('conflict', 'bass_preview_reference_changed', false, 'select_a_current_reference_bundle');
    }
  }

  private async previewBassRange(input: BassPreviewScope & { chords?: string[]; reference_harmony?: ReferenceHarmonyScope }, signal?: AbortSignal) {
    if (!this.adapter.supportsRangePreview()) throw new IntegrationError('unavailable', 'bass_preview_unavailable');
    this.adapter.checkRevision(input.expected_revision);
    const session = this.sid({});
    const state = await this.adapter.call('session_summary', {});
    const track = state.tracks.find((item: TrackSummary) => item.track_id === input.track_id) as TrackSummary | undefined;
    if (!track || track.kind !== 'midi' || !track.sound_binding ||
        (this.roleMaps.get(session)?.get(track.track_id) ?? inferRoleFromTrack(track)) !== 'bass') {
      throw new IntegrationError('precondition', 'bass_preview_requires_bound_bass');
    }
    if (track.mix?.mute || !track.mix?.solo && state.tracks.some((item: TrackSummary) => item.mix?.solo)) {
      throw new IntegrationError('precondition', 'bass_preview_track_inaudible');
    }
    const timeline = validateTimeline({ ...state.timeline, sample_rate: state.sample_rate });
    const range = rangeToSamples(timeline, input);
    if ((timeline.meter_map?.length ?? 0) > 1 || range.end_samples - range.start_samples > timeline.sample_rate * 24) {
      throw new IntegrationError('precondition', 'bass_preview_range_unsupported');
    }
    const { numerator, denominator } = timeline.meter_map?.[0] ?? timeline;
    const meter = { numerator, denominator };
    const start = range.start_beat;
    const end = range.end_beat;
    const setup = this.setupBlueprints.get(session);
    const saved = setup ? undefined : await this.checkpoints.arrangement(session);
    let blueprint = setup?.blueprint ?? saved?.blueprint;
    let spec = setup?.arrangementSpec ?? saved?.arrangement_spec;
    const barCount = input.end_bar - input.start_bar;
    const reference = input.reference_harmony && await this.referenceHarmony(input.reference_harmony, barCount);
    const chords = reference?.chords ?? input.chords;
    const useExplicitChords = !!chords?.length;
    if (useExplicitChords) {
      for (const chord of chords) parseChordSymbol(chord);
      const base = generateStyleBlueprint(await this.styles.get('pop_ballad'), { bpm: timeline.bpm, meter });
      const section = {
        ...base.sections[0]!, id: 'selected_bars', name: 'Selected bars',
        start_bar: 0, end_bar: barCount, active_roles: ['bass'],
        harmony_progression: Array.from({ length: barCount }, (_, index) => chords[index % chords.length]!),
      };
      blueprint = { ...base, anchor_section_id: section.id, total_bars: barCount, sections: [section] };
      spec = compileArrangementSpec(blueprint);
    }
    const blueprintStart = useExplicitChords ? 0 : input.start_bar;
    if (!blueprint || !spec || !supportsMeter([blueprint.meter], meter) || blueprintStart + barCount > blueprint.total_bars ||
        Array.from({ length: barCount }, (_, index) => blueprintStart + index)
          .some(bar => !blueprint!.sections.some(section => section.start_bar <= bar && section.end_bar > bar &&
            section.active_roles.includes('bass') && section.harmony_progression.length))) {
      throw new IntegrationError('precondition', 'bass_preview_requires_chords', false,
        'supply_chord_symbols_for_the_selected_bars');
    }
    const channel = track.sound_binding.midi_channel ?? 0;
    const offset = useExplicitChords ? start : 0;
    const isLead = (t: TrackSummary) => (this.roleMaps.get(session)?.get(t.track_id) ?? inferRoleFromTrack(t)) === 'lead';
    const leadNotes = state.tracks.some(isLead)
      ? (await this.summary({ include_notes: true, start_bar: input.start_bar, end_bar: input.end_bar }))
        .tracks.filter(isLead).flatMap((t: TrackSummary) => (t.notes ?? []).map(n => ({ ...n, start: n.start - offset })))
      : [];
    this.adapter.checkRevision(input.expected_revision);
    const recipe = renderGenericSeamSection(spec, blueprint, [{ track_id: track.track_id, role: 'bass', channel }],
      { start: start - offset, end: end - offset }, { leadNotes });
    const notes = (recipe.tracks[0]?.notes ?? []).flatMap(note => {
      const from = Math.max(start, Math.round((note.start + offset) * 1920) / 1920);
      const to = Math.min(end, Math.round((note.start + note.length + offset) * 1920) / 1920);
      return to > from ? [{ pitch: note.pitch, start: from, length: to - from, velocity: note.velocity, channel }] : [];
    });
    if (!notes.length) throw new IntegrationError('precondition', 'empty_range_candidate');
    await this.validateSoundCandidates(track, notes);
    await this.clearBassPreview();
    const id = crypto.randomUUID();
    const original = this.sandbox.safeOutput(`artifacts/bass-preview-${id}-original.wav`, session);
    const candidate = this.sandbox.safeOutput(`artifacts/bass-preview-${id}-candidate.wav`, session);
    const files = [original, candidate];
    const step = { op: 'replace_range_notes' as const, start, end, notes };
    try {
      if (signal?.aborted) throw new IntegrationError('execution_failed', 'render_cancelled');
      const rendered = await this.adapter.call('preview_range_edit', {
        track_id: track.track_id, step, expected_revision: state.revision,
        original_path: original, candidate_path: candidate,
        start_samples: range.start_samples, end_samples: range.end_samples,
      }, input.expected_revision, undefined, 60_000);
      const loudness = await measureAuditionPair({ original, candidate }, {
        start_sample: range.start_samples, end_sample: range.end_samples, sample_rate: timeline.sample_rate,
      }, this.audioDecodeProcesses, signal);
      await this.checkBassReference(reference);
      if (signal?.aborted || this.audioShutdown.signal.aborted) throw new IntegrationError('execution_failed', 'render_cancelled');
      const scope = {
        track_id: track.track_id, start_bar: input.start_bar, end_bar: input.end_bar,
        expected_revision: input.expected_revision,
      };
      this.bassPreview = { id, scope, step, session, files, reference };
      return {
        candidate_id: id, track_id: track.track_id, start_bar: input.start_bar, end_bar: input.end_bar,
        session_id: session, revision: input.expected_revision, notes_added: rendered.notes.added, notes_removed: rendered.notes.removed,
        original_artifact: this.sandbox.workspaceRelative(original), candidate_artifact: this.sandbox.workspaceRelative(candidate),
        harmony_source: reference ? 'reference' : useExplicitChords ? 'manual' : 'project',
        loudness,
        ...(reference ? { reference_harmony: reference } : {}),
      };
    } catch (error) {
      await Promise.allSettled(files.map(file => fs.rm(file, { force: true })));
      throw error;
    }
  }

  private async applyBassPreview(input: BassPreviewScope & { candidate_id: string }) {
    const preview = this.bassPreview;
    const { track_id, start_bar, end_bar, expected_revision } = input;
    if (!preview || preview.id !== input.candidate_id || preview.session !== this.sid({}) ||
        requestSignature(preview.scope) !== requestSignature({ track_id, start_bar, end_bar, expected_revision })) {
      throw new IntegrationError('conflict', 'bass_preview_expired', false, 'generate_a_new_candidate');
    }
    const state = await this.adapter.call('session_summary', {});
    await this.checkBassReference(preview.reference);
    const edited = await this.adapter.call('desktop_edit', {
      action: 'apply', track_id, expected_revision: state.revision, steps: [preview.step],
    }, expected_revision);
    await this.clearBassPreview();
    return { ...edited.steps[0], track_id, start_bar, end_bar, revision: this.adapter.getRevision(), session_id: preview.session };
  }

  private currentSessionId(): string | undefined {
    return this.referencedSessionId ?? this.adapter.getSessionId();
  }

  private sid(input: any) {
    return (
      input.session_id ??
      this.currentSessionId() ??
      (() => {
        throw new IntegrationError('precondition', 'session_required');
      })()
    );
  }

  private async summary(
    opts: {
      include_notes?: boolean;
      include_automation?: boolean;
      include_effects?: boolean;
      cache_roles?: boolean;
      track_id?: string;
      start_bar?: number;
      end_bar?: number;
      start_beat?: number;
      end_beat?: number;
    } = {},
  ) {
    const include_notes = Boolean(opts.include_notes);
    const r = await this.adapter.call('session_summary', {
      include_notes,
      ...(opts.include_automation && { include_automation: true }),
      ...((opts.include_automation || opts.include_effects) && (this.adapter.supportsDelay() || this.supportsVocalFxV1()) &&
        { include_effects: true }),
    });
    assertProjectSchema(r.schema_version);
    let out: any = { ...r, revision: this.adapter.getRevision(), timeline: { ...(r.timeline ?? {}), sample_rate: r.sample_rate ?? r.timeline?.sample_rate ?? 48000 } };
    if (this.referencedSessionId) out.session_id = this.referencedSessionId;
    if (include_notes && r.tracks?.some((t: any) => t.kind === 'midi' && (!Array.isArray(t.notes) || !Array.isArray(t.cc)))) {
      try {
        const i = await this.adapter.call('inspect', {});
        if (i?.tracks) {
          const summaries = new Map((r.tracks ?? []).map((track: any) => [track.track_id, track]));
          out = { ...out, tracks: i.tracks.map((track: any) => {
            const summary = summaries.get(track.track_id) as TrackSummary | undefined;
            return { ...summary, ...track, role: summary?.role ?? track.role };
          }) };
        }
      } catch {
        // ignore fallback inspect errors on mock engine
      }
    }
    const hasSlice =
      opts.start_bar !== undefined ||
      opts.end_bar !== undefined ||
      opts.start_beat !== undefined ||
      opts.end_beat !== undefined;
    const slice = hasSlice ? rangeToSamples(validateTimeline(out.timeline ?? {}), opts) : undefined;
    let tracks: TrackSummary[] = (out.tracks ?? []).map((t: TrackSummary) => ({
      ...t,
      role_hint: this.roleMaps.get(out.session_id)?.get(t.track_id) ?? inferRoleFromTrack(t),
      mix: t.mix ? { ...t.mix, volume_db: t.mix.volume_db ?? (t.mix as { gain_db?: number }).gain_db } : t.mix,
    }));
    if (out.session_id && opts.cache_roles !== false && !this.mixOnly) {
      const roles = this.roleMaps.get(out.session_id) ?? new Map<string, string>();
      for (const track of tracks) {
        if (track.role) roles.set(track.track_id, track.role);
      }
      if (roles.size) this.roleMaps.set(out.session_id, roles);
    }
    if (opts.track_id) tracks = tracks.filter((t: any) => t.track_id === opts.track_id);
    if (!include_notes) tracks = tracks.map(({ notes, cc, pitch_bend, ...track }) => track);
    if (include_notes && slice) {
      tracks = tracks.map(track => sliceTrackEvents(track, slice.start_beat, slice.end_beat));
    }
    out = { ...out, tracks };
    return out;
  }

  private async inspectClips(trackId: string, metadataOnly: boolean, clipId?: string) {
    this.requireDesktopEdits();
    if (metadataOnly && !this.adapter.supportsScopedInspection())
      throw new IntegrationError('unavailable', 'scoped_inspection_unavailable');
    return this.adapter.call('clip_query', { track_id: trackId, metadata_only: metadataOnly, clip_id: clipId });
  }

  private inspectAudioRegions(track_id: string, waveform = false, region_id?: string): Promise<{ regions: AudioRegion[] }> {
    return this.adapter.call('audio_query', { track_id, waveform, region_id });
  }

  private async includeSummaryAudioRegions(tracks: SummaryTrack[]) {
    for (const track of tracks) {
      if (track.kind === 'audio' && track.audio_regions === undefined) {
        track.audio_regions = track.audio_region_count === 0 ? [] :
          (await this.inspectAudioRegions(track.track_id)).regions;
      }
    }
  }

  private async includeVocalEdits(tracks: Pick<SummaryTrack, 'track_id' | 'audio_regions'>[]) {
    if (!this.supportsVocalEditV1() || !tracks.some(track => track.audio_regions?.length)) return;
    // Lite's public audio_query rows omit the persisted spec. Copy only that field.
    const { project } = await this.adapter.call('project_dump') as { project: { tracks: SummaryTrack[] } };
    const sourceTracks = new Map(project.tracks.map(track => [track.track_id, track]));
    for (const track of tracks) {
      if (!track.audio_regions?.length) continue;
      const edits = new Map(sourceTracks.get(track.track_id)?.audio_regions?.map(region => [region.region_id, region.vocal_edit]));
      for (const region of track.audio_regions) {
        const edit = edits.get(region.region_id);
        if (edit) region.vocal_edit = edit;
      }
    }
  }

  private async inspectVocalEdits(input: { track_id?: string; region_id?: string; expected_revision?: number }) {
    if (!this.supportsVocalEditV1()) throw new IntegrationError('unavailable', 'vocal_edit_v1_unavailable');
    const { project } = await this.adapter.call('project_dump', {}, input.expected_revision);
    const timeline = vocalTimeline.safeParse(project.timeline);
    const rate = sampleIndex.positive().safeParse(project.sample_rate);
    if (!timeline.success || !rate.success) throw new IntegrationError('execution_failed', 'invalid_vocal_timeline');
    const regions: z.infer<typeof vocalRegion>[] = [];
    for (const track of project.tracks) {
      if (input.track_id && track.track_id !== input.track_id) continue;
      for (const region of track.audio_regions ?? []) {
        if (input.region_id && region.region_id !== input.region_id) continue;
        const row = vocalRegion.safeParse({
          ...region, track_id: track.track_id, source_sha256: region.sha256,
          has_split_context: !!region.vocal_split_context, vocal_edit: region.vocal_edit ?? null,
        });
        if (!row.success) throw new IntegrationError('execution_failed', 'invalid_vocal_region');
        regions.push(row.data);
      }
    }
    return { view: 'vocal_edits', revision: this.adapter.getRevision(),
      timeline: { ...timeline.data, sample_rate: rate.data }, regions };
  }

  private async analyzeVocalNotes(input: VocalQueryRequest & { expected_revision?: number }, signal?: AbortSignal) {
    const { track_id, region_id, start_frame = 0, end_frame, max_notes = 64 } = input;
    // Already serialized by invoke. The adapter inherits the active candidate
    // route and verifies the media identity before serving even a cached page.
    const page = await this.adapter.vocalQuery({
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
    return { mode: 'vocal_notes', revision: this.adapter.getRevision(), track_id, region_id, ...result.data };
  }

  private async stageVocalPatch(input: VocalRevision, signal?: AbortSignal) {
    const before = this.adapter.candidateRevision();
    if (before === undefined || this.mixOnly)
      throw new IntegrationError('precondition', 'candidate_operation_forbidden');
    this.requireDesktopEdits();
    const { track_id, region_id, patch, expected_revision } = input;
    const stale = () => new IntegrationError('conflict', 'stale_vocal_analysis', false, 'reanalyze_vocal_notes');
    const source = await this.adapter.vocalAnalyze({ track_id, region_id }, expected_revision, signal).catch(error => {
      if (error instanceof IntegrationError && error.code === 'audio_source_changed') throw stale();
      throw error;
    });
    if (source.source_sha256 !== (input.expected_source_sha256 ?? input.source_sha256)) throw stale();
    // Lite only accepts apply in a transaction. Never forward caller-provided
    // steps or fall back to the live desktop_edit.vocal_patch action.
    const engineRevision = this.adapter.desktopHead().engine_revision;
    if (engineRevision === undefined) throw new IntegrationError('conflict', 'stale_expected_revision');
    const edited = await this.adapter.desktopEdit({
      action: 'apply', track_id, expected_revision: engineRevision,
      steps: [{ op: 'vocal_patch', region_id, patch }],
    }, expected_revision);
    const step = edited.steps?.[0];
    const spec = vocalEditSpec.nullable().safeParse(step?.vocal_edit);
    const candidate_revision = this.adapter.candidateRevision();
    if (!spec.success || step?.track_id !== track_id || step.region_id !== region_id ||
        candidate_revision !== before + 1 || spec.data && spec.data.base_sample_rate !== source.sample_rate)
      throw new IntegrationError('execution_failed', 'invalid_vocal_receipt');
    const vocal_edit = spec.data;
    return { vocal_edit, vocal_receipt: {
      track_id, region_id, source_sha256: source.source_sha256, patch_op: patch.op,
      changed_note_ranges: changedVocalRanges(source.vocal_edit, vocal_edit, source.total_frames),
      warp_anchor_count: vocal_edit?.warp_anchors?.length ?? 0, global_settings: vocalSettings(vocal_edit),
      candidate_revision,
    } };
  }

  private summaryToParsedMidi(sum: any): ParsedMidi {
    const tl = validateTimeline(sum.timeline ?? {});
    let maxBeat = 0;
    const roles = this.roleMaps.get(sum.session_id);
    const tracks = (sum.tracks ?? [])
      .filter((t: any) => t.kind === 'midi')
      .map((t: any, idx: number) => {
        const ch = t.sound_binding?.midi_channel ?? 0;
        const notes: Note[] = Array.isArray(t.notes) ? t.notes : [];
        const cc: ControlChange[] = Array.isArray(t.cc) ? t.cc : [];
        const bends = (t as TrackSummary).pitch_bend ?? [];
        for (const bend of bends) maxBeat = Math.max(maxBeat, bend.beat);
        for (const n of notes) maxBeat = Math.max(maxBeat, n.start + n.length);
        return {
          index: idx,
          name: t.name ?? `Track ${idx + 1}`,
          channel: ch,
          program: GM_PRESET_PROGRAMS.get(t.sound_binding?.preset_id) ?? null,
          role_hint: roles?.get(t.track_id),
          is_drums: ch === 9 || roles?.get(t.track_id) === 'drums' || /drum|perc|kit/i.test(String(t.name ?? '')),
          notes,
          cc,
          ...(bends.length ? { pitch_bend: bends } : {}),
        };
      });
    return {
      format: 1,
      bpm: tl.bpm,
      numerator: tl.numerator,
      denominator: tl.denominator,
      ticks_per_quarter: 480,
      total_beats: maxBeat,
      tracks,
    };
  }

  private async resolveMidiBuffer(input: any, relPath: string): Promise<Buffer> {
    if (relPath.startsWith('transcriptions/')) {
      return this.sandbox.readAuthorizedTranscriptionMidi(relPath, input.expected_midi_sha256);
    }
    if (path.win32.isAbsolute(relPath) || path.posix.isAbsolute(relPath))
      throw new IntegrationError('invalid_input', 'workspace_path_unsafe');
    let data: Buffer | undefined;
    if (input.session_id || this.currentSessionId()) {
      const file = this.sandbox.safeArtifact(this.sid(input), relPath);
      data = await fs.readFile(file).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
    }
    data ??= await fs.readFile(this.sandbox.safeWorkspaceFile(relPath));
    if (input.expected_midi_sha256 && crypto.createHash('sha256').update(data).digest('hex') !== input.expected_midi_sha256.toLowerCase())
      throw new IntegrationError('conflict', 'expected_midi_sha256_mismatch');
    return data;
  }

  private async handleSemanticRevise(input: any): Promise<any> {
    const action = input.action;
    if (action === 'connect_phrase') {
      const {track_id,expected_revision,breath_after} = input;
      if (!this.adapter.supportsUndoableMidiRange())
        throw new IntegrationError('unavailable','undoable_range_required');
      const summary = await this.summary({include_notes:true});
      const timeline = validateTimeline(summary.timeline);
      const {start_beat,end_beat} = rangeToSamples(timeline,input);
      const track = summary.tracks.find((t: TrackSummary) => t.track_id === track_id) as TrackSummary | undefined;
      if (!track || track.kind !== 'midi' || track.is_drums || track.sound_binding?.midi_channel === 9 ||
          track.channel === 9 || !Array.isArray(track.notes))
        throw new IntegrationError('invalid_input','connection_requires_melodic_track');
      const line = track.notes.filter(n=>n.start < end_beat && n.start+n.length > start_beat);
      if (line.some(n=>n.start < start_beat || n.start+n.length > end_beat))
        throw new IntegrationError('precondition','connection_crosses_selection');
      const plan = phraseConnection(line,timeline,breath_after);
      const receipt = {track_id, range:{start_beat,end_beat}, connection:plan.evidence,
        changed_notes:plan.changes.length, changes:plan.changes.slice(0,32)};
      if (!plan.changes.length) return {...receipt, no_op_reason:'no_eligible_connections'};
      const applied = await this.dispatch('music_midi_range_replace', {
        action:'range_replace',track_id,expected_revision,start_beat,end_beat,notes:plan.notes,
      });
      return {...applied,...receipt};
    }
    if (action === 'range_replace' || action === 'pitch_bend_curve') {
      return await this.dispatch('music_midi_range_replace', input);
    }

    if (performanceActions.some(kind => kind === action)) return this.handlePerformanceEdit(input);

    const before = await this.summary({ include_notes: true, include_automation: true });
    const timeline = validateTimeline(before.timeline ?? {});
    const targetTrack = (before.tracks ?? []).find((t: any) => t.track_id === input.track_id);
    if (!targetTrack) throw new IntegrationError('invalid_input', 'track_missing');

    const currentNotes: Note[] = Array.isArray(targetTrack.notes) ? targetTrack.notes : [];
    const currentCc: ControlChange[] = Array.isArray(targetTrack.cc) ? targetTrack.cc : [];
    const range = rangeToSamples(timeline, input);

    const inRangeNotes = currentNotes.filter((n) => n.start >= range.start_beat && n.start + n.length <= range.end_beat);
    const inRangeCc = currentCc.filter((c) => c.beat >= range.start_beat && c.beat < range.end_beat);

    let nextInRangeNotes = inRangeNotes;
    let nextInRangeCc = inRangeCc;
    const extra: Record<string, unknown> = {};

    switch (action) {
      case 'humanize':
        nextInRangeNotes = humanizeNotes(inRangeNotes, {
          shared_pocket: input.shared_pocket,
          timing_jitter_beats: input.timing_jitter_beats,
          velocity_jitter: input.velocity_jitter,
          strum_beats: input.strum_beats,
          seed: input.seed,
          start_beat: range.start_beat,
          end_beat: range.end_beat,
        });
        extra.transformed_notes = nextInRangeNotes.length;
        break;
      case 'swing':
        nextInRangeNotes = applySwing(inRangeNotes, {
          swing_ratio: input.swing_ratio,
          grid_beats: input.grid_beats,
          end_beat: range.end_beat,
        });
        extra.swing_ratio = input.swing_ratio ?? defaultSwingRatio;
        extra.transformed_notes = nextInRangeNotes.length;
        break;
      case 'transpose':
        if (typeof input.semitones !== 'number') throw new IntegrationError('invalid_input', 'semitones_required');
        nextInRangeNotes = transposeNotes(inRangeNotes, {
          semitones: input.semitones,
          min_pitch: input.min_pitch,
          max_pitch: input.max_pitch,
          skip_drums: input.skip_drums,
        });
        extra.semitones = input.semitones;
        extra.transformed_notes = nextInRangeNotes.length;
        break;
      case 'demud': {
        const res = demudNotes(inRangeNotes, input);
        nextInRangeNotes = res.notes;
        extra.lifted_count = res.lifted_count;
        break;
      }
      case 'double_octave':
        nextInRangeNotes = doubleOctave(inRangeNotes, {
          octave_shift: input.octave_shift ?? 12,
          velocity_scale: input.velocity_scale ?? 0.78,
        });
        extra.transformed_notes = nextInRangeNotes.length;
        break;
      case 'reharmonize':
        if (!Array.isArray(input.chords) || input.chords.length === 0) {
          throw new IntegrationError('invalid_input', 'chords_required');
        }
        nextInRangeNotes = expandChords({
          chords: input.chords,
          start_beat: range.start_beat,
          end_beat: range.end_beat,
          beats_per_chord: input.beats_per_chord,
          pattern: input.pattern ?? 'block',
          min_pitch: input.min_pitch ?? 55,
          max_pitch: input.max_pitch ?? 76,
          velocity: input.velocity ?? 78,
          channel: input.channel ?? targetTrack.sound_binding?.midi_channel ?? 0,
        });
        extra.chords = input.chords;
        extra.generated_notes = nextInRangeNotes.length;
        break;
      case 'cc_envelope': {
        const controller = input.controller ?? 11;
        const channel = input.channel ?? targetTrack.sound_binding?.midi_channel ?? 0;
        const keptSameRangeOtherCc = inRangeCc.filter(c => c.controller !== controller || (c.channel ?? 0) !== channel);
        const generated = generateCcEnvelope({
          controller,
          start_beat: range.start_beat,
          end_beat: range.end_beat,
          start_value: input.start_value,
          end_value: input.end_value,
          shape: input.shape,
          step_beats: input.step_beats,
          curve: input.curve,
          steps: input.steps,
          channel,
        });
        nextInRangeCc = [...keptSameRangeOtherCc, ...generated];
        extra.controller = controller;
        extra.generated_cc = generated.length;
        break;
      }
      default:
        throw new IntegrationError('invalid_input', `unknown_revise_action:${action}`);
    }

    const clampedNotes = nextInRangeNotes.map((n) => {
      // Humanize already spaces repeated attacks. Expanding a short gate
      // here would recreate the overlap just before the engine write.
      const s = action === 'humanize' ? n.start : Math.max(range.start_beat, Math.min(range.end_beat - 0.05, n.start));
      const l = action === 'humanize' ? Math.min(n.length, range.end_beat - s)
        : Math.max(0.04, Math.min(n.length, range.end_beat - s));
      return { pitch: n.pitch, start: s, length: l, velocity: n.velocity, ...(n.channel !== undefined ? { channel: n.channel } : {}) };
    });
    const replacePayload: any = {
      track_id: input.track_id,
      start: range.start_beat,
      end: range.end_beat,
      ...(action === 'cc_envelope' ? { cc: nextInRangeCc } : { notes: clampedNotes }),
    };
    if (action !== 'cc_envelope') await this.validateSoundCandidates(targetTrack, clampedNotes);
    const { note_diagnostics, ...engineRes } = await writeNotes([{ track_id: input.track_id, notes: replacePayload.notes,
      bounds: { timeline: before.timeline, start: range.start_beat, end: range.end_beat } }],
      () => this.adapter.call('midi_range_replace', replacePayload));

    const after = await this.summary({ include_notes: true, include_automation: true });
    const diffs = protectionDiff({
      before,
      after,
      targetTrackId: input.track_id,
      startBeat: range.start_beat,
      endBeat: range.end_beat,
      artifactBefore: before.artifacts?.map((x: any) => x.artifact),
    });

    return this.sandbox.sanitize({
      action,
      track_id: input.track_id,
      range: { start_beat: range.start_beat, end_beat: range.end_beat },
      ...extra,
      engine: engineRes, ...(note_diagnostics && { note_diagnostics }),
      protection_diff: diffs,
      protection_passed: diffs.every((d) => d.passed),
    });
  }

  private async handleProjectTool(input: any): Promise<any> {
    switch (input.action) {
      case 'create':
        return await this.dispatch('music_create_project', input);
      case 'open':
      case 'reopen':
        return await this.dispatch('music_open_project', input);
      case 'save':
        return await this.dispatch('music_save_verify', input);
      case 'close':
        return await this.dispatch('music_close_project', input);
      case 'rename':
        if (!this.adapter.inCandidate() || this.mixOnly)
          throw new IntegrationError('precondition', 'candidate_operation_forbidden');
        return this.adapter.call('project_apply', { mode: 'merge', project: { name: input.project.name } });
      case 'set_timeline':
        return await this.dispatch('music_set_timeline', input);
      case 'checkpoint_save': {
        const sid = this.sid(input);
        const sum = await this.summary({ include_notes: true });
        const engineSession = this.adapter.getSessionId() ?? sid;
        let native_snapshot: string | undefined;
        if (input.full_project ?? this.adapter.supportsDesktopEdits()) {
          this.requireDesktopEdits();
          native_snapshot = crypto.randomUUID().replaceAll('-', '');
          await this.adapter.call('project_checkpoint_save', { snapshot_id: native_snapshot });
        }
        const meta = await this.checkpoints.save(engineSession, { ...sum, session_id: engineSession }, {
          checkpoint_id: input.checkpoint_id,
          label: input.label,
          native_snapshot,
        });
        return this.sandbox.sanitize({ ...meta, session_id: sid });
      }
      case 'checkpoint_list': {
        const sid = this.sid(input);
        const checkpoints = (await this.checkpoints.list(this.adapter.getSessionId() ?? sid))
          .map((checkpoint) => ({ ...checkpoint, session_id: sid }));
        return this.sandbox.sanitize({ session_id: sid, checkpoints });
      }
      case 'checkpoint_restore': {
        const sid = this.sid(input);
        if (!input.checkpoint_id) throw new IntegrationError('invalid_input', 'checkpoint_id_required');
        const ckpt = await this.checkpoints.get(this.adapter.getSessionId() ?? sid, input.checkpoint_id);
        if (ckpt.rearrangement) {
          const snapshot = ckpt.rearrangement;
          if (input.rearrangement_only && snapshot.lead_changed) {
            throw new IntegrationError('precondition', 'checkpoint_contains_lead_edits');
          }
          const { project: current } = await this.adapter.call('project_dump') as { project: RearrangementProject };
          if (requestSignature(current.timeline) !== requestSignature(snapshot.timeline) ||
              snapshot.tracks.some(({ track_id }) => !current.tracks.some((track) => track.track_id === track_id && track.kind === 'midi'))) {
            throw new IntegrationError('conflict', 'rearrange_checkpoint_project_changed');
          }
          await this.adapter.call('project_apply', { mode: 'merge', project: { tracks: snapshot.tracks, master: snapshot.master } });
          const session = this.adapter.getSessionId() ?? sid;
          try {
            await this.checkpoints.setArrangement(session, snapshot.previous_arrangement);
          } catch (error) {
            throw new IntegrationError('uncertain', 'rearrange_checkpoint_metadata_restore_failed', false,
              'inspect_project_and_checkpoint', this.errorResponse(error));
          }
          const previous = snapshot.previous_arrangement;
          this.setupBlueprints.delete(sid);
          this.lastBlueprint = undefined;
          if (previous) {
            this.setupBlueprints.set(sid, { blueprint: previous.blueprint, arrangementSpec: previous.arrangement_spec,
              revision: this.adapter.getRevision(), useGenericSeams: Boolean(previous.arrangement_spec.style_recipe) });
            this.adoptBlueprint(previous.blueprint);
          }
          return { restored: true, checkpoint_id: ckpt.checkpoint_id, revision: this.adapter.getRevision(),
            restored_tracks: snapshot.tracks.map(({ track_id }) => track_id) };
        }
        if (input.rearrangement_only) throw new IntegrationError('precondition', 'rearrangement_checkpoint_required');
        if (ckpt.native_snapshot) {
          this.requireDesktopEdits();
          const before = await this.summary({ include_notes: false });
          const saved = ckpt.summary.tracks ?? [];
          const savedIds = new Set(saved.map(track => track.track_id));
          const currentIds = new Set((before.tracks as TrackSummary[]).map(track => track.track_id));
          await this.adapter.call('project_checkpoint_restore', { snapshot_id: ckpt.native_snapshot }, input.expected_revision);
          this.setupBlueprints.delete(sid);
          this.lastBlueprint = undefined;
          return this.sandbox.sanitize({
            restored: true, checkpoint_id: ckpt.checkpoint_id, revision: this.adapter.getRevision(),
            timeline_restored: true, restored_tracks: saved.map(t => t.track_id),
            sound_bindings_restored: saved.filter(t => t.sound_binding).map(t => t.track_id),
            missing_in_current: saved.filter(t => !currentIds.has(t.track_id)).map(t => t.name ?? t.track_id),
            extra_in_current: (before.tracks as TrackSummary[]).filter(t => !savedIds.has(t.track_id)).map(t => t.name ?? t.track_id),
          });
        }
        const current = await this.summary({ include_notes: true });
        // Reserve exact identities before considering name-only legacy matches.
        const destinations: TrackSummary[] = current.tracks ?? [];
        const sources = ckpt.summary.tracks ?? [];
        const byId = new Map(destinations.map(track => [track.track_id, track]));
        const reserved = new Set(sources.filter(src => byId.has(src.track_id)).map(src => src.track_id));
        const matches = sources.map(src => {
          let dst = byId.get(src.track_id);
          if (!dst && src.name) {
            const candidates = destinations.filter(t => t.name === src.name);
            if (candidates.length > 1 || (candidates.length === 1 && reserved.has(candidates[0].track_id)))
              throw new IntegrationError('conflict', 'ambiguous_checkpoint_track');
            dst = candidates[0];
            if (dst) reserved.add(dst.track_id);
          }
          if (dst && (dst.kind !== src.kind || src.clip_count || dst.clip_count))
            throw new IntegrationError('conflict', 'checkpoint_track_incompatible');
          return { src, dst };
        });
        let timelineRestored = false;
        if (ckpt.summary?.timeline) {
          const tl = validateTimeline(ckpt.summary.timeline);
          await this.adapter.call('timeline_set', {
            bpm: tl.bpm,
            numerator: tl.numerator,
            denominator: tl.denominator,
          });
          timelineRestored = true;
        }
        const restoredTracks: string[] = [];
        const soundBindingsRestored: string[] = [];
        const missingInCurrent: string[] = [];
        const matchedDstIds = new Set<string>();
        for (const { src, dst } of matches) {
          if (!dst) {
            missingInCurrent.push(String(src.name ?? src.track_id));
            continue;
          }
          matchedDstIds.add(dst.track_id);
          if (src.sound_binding?.sound_id) {
            await this.adapter.call('sound_bind', {
              track_id: dst.track_id,
              sound_id: src.sound_binding.sound_id,
              ...(src.sound_binding.preset_id ? { preset_id: src.sound_binding.preset_id } : {}),
              resource_digest: src.sound_binding.resource_digest, allow_fallback: false,
            });
            soundBindingsRestored.push(dst.track_id);
          }
          if (src.kind === 'midi') {
            const curNotes: Note[] = Array.isArray(dst.notes) ? dst.notes : [];
            const srcNotes: Note[] = Array.isArray(src.notes) ? src.notes : [];
            const curCc: ControlChange[] = Array.isArray(dst.cc) ? dst.cc : [];
            const srcCc: ControlChange[] = Array.isArray(src.cc) ? src.cc : [];
            const maxEnd = Math.max(
              4,
              ...curNotes.map((n) => n.start + n.length),
              ...srcNotes.map((n) => n.start + n.length),
              ...curCc.map((c) => c.beat + 1),
              ...srcCc.map((c) => c.beat + 1),
            ) + 4;
            await this.adapter.call('midi_range_replace', {
              track_id: dst.track_id,
              start: 0,
              end: maxEnd,
              notes: srcNotes.map((n) => ({
                pitch: n.pitch,
                start: n.start,
                length: n.length,
                velocity: n.velocity,
                ...(n.channel !== undefined ? { channel: n.channel } : {}),
              })),
              ...(Array.isArray(src.cc) ? { cc: srcCc } : {}),
            });
          }
          if (src.mix) {
            await this.adapter.call('mix_set', {
              track_id: dst.track_id,
              gain_db: src.mix.volume_db,
              pan: src.mix.pan,
              mute: src.mix.mute,
              solo: src.mix.solo,
            });
          }
          restoredTracks.push(dst.track_id);
        }
        const extraInCurrent = (current.tracks ?? [])
          .filter((t: any) => !matchedDstIds.has(t.track_id))
          .map((t: any) => String(t.name ?? t.track_id));
        return this.sandbox.sanitize({
          restored: true,
          checkpoint_id: ckpt.checkpoint_id,
          label: ckpt.label,
          timeline_restored: timelineRestored,
          sound_bindings_restored: soundBindingsRestored,
          restored_tracks: restoredTracks,
          missing_in_current: missingInCurrent,
          extra_in_current: extraInCurrent,
        });
      }
      case 'cherry_pick': {
        const sid = this.sid(input);
        if (!input.checkpoint_id) throw new IntegrationError('invalid_input', 'checkpoint_id_required');
        if (!input.track_id) throw new IntegrationError('invalid_input', 'track_id_required');
        const ckpt = await this.checkpoints.get(this.adapter.getSessionId() ?? sid, input.checkpoint_id);
        const before = await this.summary({ include_notes: true, include_automation: true });
        const timeline = validateTimeline(before.timeline ?? {});

        const dstTrack = (before.tracks ?? []).find((t: any) => t.track_id === input.track_id);
        if (!dstTrack) throw new IntegrationError('invalid_input', 'track_missing');
        const srcTrack = (ckpt.summary.tracks ?? []).find(
          (t: any) =>
            t.track_id === (input.source_track_id ?? input.track_id) ||
            (input.source_track_name && t.name === input.source_track_name),
        );
        if (!srcTrack) throw new IntegrationError('invalid_input', 'source_track_missing_in_checkpoint');

        const dstNotes: Note[] = Array.isArray(dstTrack.notes) ? dstTrack.notes : [];
        // Automatic versions keep event counts in the summary and MIDI data in the native project.
        let { notes: srcNotes, cc: srcCc } = srcTrack;
        if (ckpt.native_snapshot && (!Array.isArray(srcNotes) || !Array.isArray(srcCc))) {
          const dir = this.adapter.getProjectPath();
          if (!dir) throw new IntegrationError('precondition', 'checkpoint_project_path_missing');
          const { project } = await this.checkpoints.nativeProject(dir, ckpt).catch(() => {
            throw new IntegrationError('invalid_input', 'checkpoint_native_snapshot_invalid');
          });
          const track = project.tracks.find((t: TrackSummary) => t.track_id === srcTrack.track_id);
          if (!track) throw new IntegrationError('invalid_input', 'source_track_missing_in_checkpoint');
          if (!Array.isArray(srcNotes)) srcNotes = track.notes;
          if (!Array.isArray(srcCc)) srcCc = track.cc;
        }
        // An explicit empty range is valid. Missing notes must never become a destructive empty replacement.
        if (!Array.isArray(srcNotes)) throw new IntegrationError('invalid_input', 'checkpoint_track_notes_missing');
        if (!Array.isArray(srcCc) && (ckpt.native_snapshot || srcCc !== undefined))
          throw new IntegrationError('invalid_input', 'checkpoint_track_cc_missing');

        const maxBeat = Math.max(
          4,
          ...dstNotes.map((n) => n.start + n.length),
          ...srcNotes.map((n) => n.start + n.length),
        );
        const hasRange =
          input.start_bar !== undefined ||
          input.end_bar !== undefined ||
          input.start_beat !== undefined ||
          input.end_beat !== undefined ||
          input.start_seconds !== undefined ||
          input.end_seconds !== undefined;
        const range = hasRange
          ? rangeToSamples(timeline, input)
          : rangeToSamples(timeline, { start_beat: 0, end_beat: Math.ceil(maxBeat) });

        const pickedNotes = srcNotes
          .filter((n) => n.start >= range.start_beat && n.start < range.end_beat)
          .map((n) => ({
            pitch: n.pitch,
            start: n.start,
            length: Math.max(0.05, Math.min(n.length, range.end_beat - n.start)),
            velocity: n.velocity,
            ...(n.channel !== undefined ? { channel: n.channel } : {}),
          }));
        const pickedCc = srcCc
          ?.filter((c) => c.beat >= range.start_beat && c.beat < range.end_beat)
          .map((c) => ({
            controller: c.controller,
            beat: Math.max(range.start_beat, Math.min(range.end_beat - 0.005, c.beat)),
            value: c.value,
            ...(c.channel !== undefined ? { channel: c.channel } : {}),
          }));

        await this.adapter.call(
          'midi_range_replace',
          {
            track_id: input.track_id,
            start: range.start_beat,
            end: range.end_beat,
            notes: pickedNotes,
            ...(pickedCc?.length ? { cc: pickedCc } : {}),
          },
        );

        const after = await this.summary({ include_notes: true, include_automation: true });
        const diffs = protectionDiff({
          before,
          after,
          targetTrackId: input.track_id,
          startBeat: range.start_beat,
          endBeat: range.end_beat,
          artifactBefore: before.artifacts?.map((x: any) => x.artifact),
        });
        return this.sandbox.sanitize({
          checkpoint_id: ckpt.checkpoint_id,
          track_id: input.track_id,
          range: { start_beat: range.start_beat, end_beat: range.end_beat },
          copied_notes: pickedNotes.length,
          copied_cc: pickedCc?.length ?? 0,
          protection_diff: diffs,
          protection_passed: diffs.every((d) => d.passed),
        });
      }
      default:
        throw new IntegrationError('invalid_input', `unknown_project_action:${input.action}`);
    }
  }

  private async packImportPath(rawPath: string, allowExternalPaths: boolean, roots: string[]): Promise<string> {
    const source = path.isAbsolute(rawPath) ? rawPath : path.join(
      await fs.realpath(this.sandbox.root), path.relative(this.sandbox.root, this.sandbox.safeWorkspaceFile(rawPath)),
    );
    const directoryImport = (await this.sandbox.checkPackInput(source, roots)).isDirectory();
    const manifest = directoryImport ? path.join(source, 'sound_pack.json') : source;
    try {
      if (!(await this.sandbox.checkPackInput(manifest, roots)).isFile()) {
        throw new IntegrationError('invalid_input', 'invalid_pack_manifest');
      }
    } catch (error) {
      if (directoryImport && (error as NodeJS.ErrnoException).code === 'ENOENT') return path.resolve(source);
      throw error;
    }

    const file = await fs.open(manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => { throw new IntegrationError('invalid_input', 'invalid_pack_path'); });
    let value: any;
    try {
      const openedPath = await fs.realpath(`/proc/self/fd/${file.fd}`);
      const stat = await file.stat();
      const maxManifestBytes = 16 * 1024 * 1024;
      if (openedPath !== path.resolve(manifest) || !stat.isFile() || stat.size > maxManifestBytes) {
        throw new IntegrationError('invalid_input', 'invalid_pack_manifest');
      }
      const buffer = Buffer.alloc(stat.size + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const read = await file.read(buffer, bytesRead, buffer.length - bytesRead);
        if (!read.bytesRead) break;
        bytesRead += read.bytesRead;
      }
      if (bytesRead !== stat.size) throw new IntegrationError('invalid_input', 'invalid_pack_manifest');
      value = JSON.parse(buffer.toString('utf8', 0, bytesRead));
    } catch {
      throw new IntegrationError('invalid_input', 'invalid_pack_manifest');
    } finally {
      await file.close();
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (Object.hasOwn(value, 'sounds') && !Array.isArray(value.sounds))) {
      throw new IntegrationError('invalid_input', 'invalid_pack_manifest');
    }
    const directory = path.dirname(path.resolve(manifest));
    for (const sound of value.sounds ?? []) {
      if (typeof sound?.path !== 'string' || !sound.path || sound.path.includes('\0')) {
        throw new IntegrationError('invalid_input', 'invalid_pack_manifest');
      }
      const candidate = path.isAbsolute(sound.path) ? sound.path : directory + path.sep + sound.path;
      if (!allowExternalPaths) {
        const relative = path.relative(directory, candidate);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
          throw new IntegrationError('invalid_input', 'invalid_pack_path_escape');
        }
      }
      const sourceStat = await this.sandbox.checkPackInput(candidate, roots);
      const assetStat = sound.format === 'wavkit' && sourceStat.isDirectory()
        ? await this.sandbox.checkPackInput(candidate + path.sep + 'kit.json', roots)
        : sourceStat;
      if (!assetStat.isFile()) {
        throw new IntegrationError('invalid_input', 'invalid_pack_path');
      }
    }
    return path.resolve(manifest);
  }

  private async validateSoundCandidates(track: TrackSummary | undefined, notes: Note[]) {
    const binding = track?.sound_binding;
    if (!binding?.preset_id || !notes.length) return;
    const report = await this.soundCapabilities.inspect({ ...binding, preset_id: binding.preset_id }, notes);
    if (report.anomaly_count) {
      throw new IntegrationError('precondition', 'sound_candidates_unmapped', false,
        'check_sound_capabilities_then_revoice_or_reassign_only_the_reported_candidates',
        { track_id: track?.track_id, ...report });
    }
  }

  private async previewSound(request: { sound_id: string; preset_id?: string; resource_digest?: string;
    midi_channel?: number; path: string; duration_seconds: number; allow_fallback: boolean }) {
    if (!this.adapter.getSessionId()) return this.adapter.call('sound_preview', request);
    if (this.adapter.supportsSoundCatalogV2()) {
      const { resources } = await this.adapter.call('sound_catalog');
      const resource = selectSound(resources as Array<{ sound_id: string; availability: string; fork_copy?: boolean }>, request.sound_id);
      request = { ...request, sound_id: resource.sound_id };
      // Only the project session can see a fork's private, verified copies.
      if (resource.fork_copy) return this.adapter.call('sound_preview', request);
    }
    const preview = new EngineAdapter({
      ...this.opts, backend: 'dummy', soundRegistryPath: this.adapter.getSoundRegistryPath(),
    });
    try {
      await preview.start();
      return await preview.call('sound_preview', request);
    } finally {
      await preview.close().catch(() => {});
    }
  }

  private async handleSoundTool(input: any): Promise<any> {
    switch (input.action) {
      case 'capabilities': {
        const range = input.start_bar === undefined ? {} : { start_bar: input.start_bar, end_bar: input.end_bar };
        const sum = input.track_id ? await this.summary({
          include_notes: input.start_bar !== undefined, track_id: input.track_id, ...range,
        }) : undefined;
        const track = sum?.tracks[0] as TrackSummary | undefined;
        if (input.track_id && !track) throw new IntegrationError('invalid_input', 'track_missing');
        const binding = track?.sound_binding ?? (input.sound_id ?
          { sound_id: input.sound_id, preset_id: input.preset_id } : undefined);
        const report = await this.soundCapabilities.inspect(binding?.preset_id ?
          { ...binding, preset_id: binding.preset_id } : undefined, track?.notes, input.probes, true);
        return { report_kind: 'sound_capabilities', ...report, ...range,
          ...(sum ? { session_id: sum.session_id, revision: sum.revision, track_id: input.track_id } : {}) };
      }
      case 'pack_import': {
        const allowed_roots = this.adapter.getAllowedPackRoots();
        const source = await this.packImportPath(input.path, input.allow_external_paths === true, allowed_roots);
        return this.adapter.call('sound_pack_import', {
          path: source, pack_id: input.pack_id, name: input.name, allow_external_paths: input.allow_external_paths, allowed_roots,
        });
      }
      case 'pack_list': {
        const result = await this.adapter.call('sound_pack_list', { tag: input.tag, query: input.query });
        const tag = (input.tag ?? '').trim().toLowerCase();
        const query = (input.query ?? '').trim().toLowerCase();
        if ((!tag && !query) || !Array.isArray(result.packs)) return result;
        // Wave 2 returns all packs regardless of the optional filters.
        const packs = result.packs.filter((pack: { pack_id: string; name: string; tags: string[] }) =>
          (!tag || pack.tags.some((value) => value.toLowerCase().includes(tag))) &&
          (!query || [pack.pack_id, pack.name, ...pack.tags].some((value) => value.toLowerCase().includes(query))));
        return { ...result, packs };
      }
      case 'pack_get':
        return this.adapter.call('sound_pack_get', { pack_id: input.pack_id });
      case 'pack_apply': {
        const result = await this.adapter.call('sound_pack_apply', {
          pack_id: input.pack_id, track_role_map: input.track_role_map, apply_default_mix: input.apply_default_mix, allow_automation: input.allow_automation,
        }, input.expected_revision);
        try {
          await this.summary();
        } catch (error) {
          throw new IntegrationError('uncertain', 'pack_apply_summary_failed', true,
            'RECOVERY_REQUIRED_reopen_and_inspect_disk_state', this.errorResponse(error));
        }
        return { ...result, revision: this.adapter.getRevision(), idempotent_replay: false };
      }
      case 'pack_export': {
        let result: any;
        const artifact = await this.sandbox.publishPackArtifact(
          input.path ?? 'sound_pack.json', this.adapter.getSoundRegistryPath(), async () => {
            result = await this.adapter.call('sound_pack_export', { pack_id: input.pack_id, name: input.name });
            return JSON.stringify(result.pack, null, 2);
          });
        return { ...result, artifact };
      }
      case 'pack_delete':
        return this.adapter.call('sound_pack_delete', { pack_id: input.pack_id });
      case 'catalog': {
        const catalog = await this.adapter.call('sound_catalog');
        return this.sandbox.sanitize({...catalog, resources:catalog.resources.map((r:any) =>
          ({...r,...presetIndex(r.presets ?? [])}))});
      }
      case 'search': {
        const cat = await this.adapter.call('sound_catalog');
        const resources: any[] = Array.isArray(cat?.resources) ? cat.resources : [];
        const query = String(input.query ?? '').trim();
        const exact = query && resolveSound(resources, query);
        const presetOffset = input.preset_offset ?? 0, presetLimit = input.preset_limit ?? 24;
        const q = query.toLowerCase();
        const tag = String(input.tag ?? '').trim().toLowerCase();
        const fmt = String(input.format ?? '').trim().toLowerCase();
        const availOnly = input.available_only !== false;

        const matches: any[] = [];
        for (const r of exact ? exact.matches : resources) {
          if (availOnly && r.availability !== 'available') continue;
          if (fmt && String(r.format ?? '').toLowerCase() !== fmt) continue;
          const rTags: string[] = Array.isArray(r.tags) ? r.tags.map((t: string) => t.toLowerCase()) : [];
          if (tag && !rTags.some((t) => t.includes(tag))) continue;
          const presets: any[] = Array.isArray(r.presets) ? r.presets : [];
          const matchedPresets = q && !exact
            ? presets.filter(
                (p) =>
                  String(p.preset_id ?? '').toLowerCase().includes(q) ||
                  String(p.label ?? '').toLowerCase().includes(q) ||
                  String(p.category ?? '').toLowerCase().includes(q),
              )
            : presets;
          const resMatches =
            !!exact || !q || r.aliases?.some((a: string) => a.toLowerCase().includes(q)) ||
            String(r.sound_id ?? '').toLowerCase().includes(q) ||
            String(r.name ?? '').toLowerCase().includes(q) ||
            rTags.some((t) => t.includes(q)) ||
            matchedPresets.length > 0;
          if (resMatches) {
            matches.push({
              sound_id: r.sound_id,
              name: r.name,
              format: r.format,
              availability: r.availability,
              tags: r.tags ?? [],
              fallback_sound_id: r.fallback_sound_id ?? '',
              preset_count: presets.length,
              display_name: r.display_name ?? r.name, aliases: r.aliases ?? [],
              content_sha256: r.content_sha256, resource_digest: r.resource_digest,
              matched_preset_count: matchedPresets.length,
              next_preset_offset: presetOffset + presetLimit < matchedPresets.length ? presetOffset + presetLimit : null,
              matched_presets: matchedPresets.slice(presetOffset, presetOffset + presetLimit),
              fallback: false,
              ...(r.opcode_report && { opcode_report: r.opcode_report }),
              ...(r.ignored_opcodes === undefined ? {} : { ignored_opcodes: r.ignored_opcodes }),
            });
          }
        }
        const offset = input.offset ?? 0, limit = input.limit ?? 50;
        return this.sandbox.sanitize({ query: input.query ?? null, match_count: matches.length,
          total: matches.length, offset, limit, next_offset: offset + limit < matches.length ? offset + limit : null,
          catalog_revision: cat.catalog_revision, fallback: false,
          ...(exact ? { resolution: exact.kind, ambiguous: exact.ambiguous, candidates: exact.candidates.slice(offset, offset + limit) } : {}),
          matches: matches.slice(offset, offset + limit) });
      }
      case 'register': {
        const payload: any = {
          sound_id: input.sound_id,
          name: input.display_name ?? input.name,
          format: input.format,
          category: input.category,
          license: input.license,
          plugin_uri: input.plugin_uri,
          fallback_sound_id: input.fallback_sound_id,
          tags: input.tags,
          presets: input.presets,
          overwrite: Boolean(input.overwrite),
        };
        if (input.path) {
          payload.path = this.sandbox.safeSoundPath(input.path);
        }
        return this.sandbox.sanitize(await this.adapter.call('sound_register', payload));
      }
      case 'update': {
        const payload: any = { sound_id: input.sound_id };
        for (const k of ['display_name', 'name', 'category', 'license', 'fallback_sound_id', 'plugin_uri', 'tags', 'presets'] as const) {
          if (input[k] !== undefined) payload[k] = input[k];
        }
        if (input.path) {
          payload.path = this.sandbox.safeSoundPath(input.path);
        }
        return this.sandbox.sanitize(await this.adapter.call('sound_update', payload));
      }
      case 'remove':
        return this.sandbox.sanitize(await this.adapter.call('sound_remove', { sound_id: input.sound_id }));
      case 'scan': {
        const payload: any = {
          scan_lv2: input.scan_lv2 !== false,
          auto_register: Boolean(input.auto_register),
        };
        if (input.dir) {
          payload.dir = this.sandbox.safeSoundPath(input.dir);
        }
        return this.sandbox.sanitize(await this.adapter.call('sound_scan', payload));
      }
      case 'validate':
        return this.sandbox.sanitize(
          await this.adapter.call('sound_validate', input.sound_id ? { sound_id: input.sound_id } : {}),
        );
      case 'bind': {
        const { resources } = await this.adapter.call('sound_catalog');
        const selected = selectSound(resources, input.sound_id);
        if (selected.sound_id !== input.sound_id) {
          const track = (await this.summary()).tracks.find((t: TrackSummary) => t.track_id === input.track_id);
          if (track?.sound_binding) throw new IntegrationError('precondition', 'explicit_sound_id_required');
        }
        const digest = input.resource_digest ?? (selected.availability === 'available' ? selected.resource_digest : undefined);
        const result = await this.adapter.call('sound_bind', {
          track_id: input.track_id, sound_id: selected.sound_id, preset_id: input.preset_id,
          resource_digest: digest, allow_fallback: Boolean(input.allow_fallback),
        });
        return this.sandbox.sanitize({ ...result, fallback: Boolean(result.fallback_used || !input.preset_id) });
      }
      case 'calibrate': {
        const started = Date.now();
        const sessionId = this.sid(input);
        const summary = await this.summary({ include_notes: false });
        const policy = resolveSoundboxBalancePolicy(input.balance_policy ?? input.policy_id);
        const selected = (summary.tracks ?? []).filter((track: any) =>
          track.kind === 'midi' && (!input.track_ids?.length || input.track_ids.includes(track.track_id)));
        const probes = new Map<string, CalibrationProbe>();
        for (const track of selected) {
          if (track.missing_dependency) throw new IntegrationError('unavailable', 'missing_dependency');
          const binding = track.sound_binding ?? {};
          if (!binding.sound_id) continue;
          const role = track.role ?? this.roleMaps.get(sessionId)?.get(track.track_id) ?? inferRoleFromTrack(track);
          const key = JSON.stringify([binding.sound_id, binding.preset_id ?? null, binding.midi_channel ?? 0]);
          const existing = probes.get(key);
          if (existing) {
            const balance = soundboxRoleBalance(policy, role);
            const advisory = existing.measured_rms_dbfs === null || existing.used_fallback ? null : Math.round((
              (input.target_rms_dbfs ?? -20) + balance.target_relative_rms_db - existing.measured_rms_dbfs) * 100) / 100;
            existing.track_ids.push(track.track_id);
            existing.advisory_by_track.push({
              track_id: track.track_id, role,
              advisory_volume_db: advisory,
              advisory_only: true,
            });
            continue;
          }
          const probeStarted = Date.now();
          const relativePath = `.tmp_calibration/${crypto.randomUUID()}.wav`;
          const fullPath = this.sandbox.safeOutput(relativePath);
          await fs.mkdir(path.dirname(fullPath), { recursive: true });
          let probe: Omit<CalibrationProbe, 'wall_elapsed_ms'>;
          try {
            const result = await this.previewSound({
              sound_id: binding.sound_id, preset_id: binding.preset_id, resource_digest: binding.resource_digest,
              midi_channel: binding.midi_channel ?? 0, path: fullPath,
              duration_seconds: input.duration_seconds ?? 1.5, allow_fallback: false,
            });
            const audio = analyzeWavBuffer(await fs.readFile(fullPath));
            const effective = result.binding ?? {
              sound_id: result.sound_id ?? binding.sound_id,
              preset_id: binding.preset_id, midi_channel: binding.midi_channel ?? 0,
            };
            const usedFallback = Boolean(result.fallback_used ||
              effective.sound_id !== binding.sound_id ||
              effective.preset_id !== binding.preset_id ||
              effective.midi_channel !== (binding.midi_channel ?? 0));
            const balance = soundboxRoleBalance(policy, role);
            const targetRms = (input.target_rms_dbfs ?? -20) + balance.target_relative_rms_db;
            const advisory = usedFallback ? null : Math.round((targetRms - audio.rms_dbfs) * 100) / 100;
            probe = {
              sound_id: binding.sound_id, preset_id: binding.preset_id ?? null,
              track_ids: [track.track_id], role,
              midi_channel: binding.midi_channel ?? 0, effective_binding: effective,
              used_fallback: usedFallback, preview_duration_seconds: audio.duration_seconds,
              measured_rms_dbfs: audio.rms_dbfs, measured_peak_dbfs: audio.peak_dbfs,
              advisory_volume_db: advisory,
              advisory_only: true,
              advisory_by_track: [{ track_id: track.track_id, role, advisory_volume_db: advisory, advisory_only: true }],
              binding_fingerprint: crypto.createHash('sha256').update(JSON.stringify(effective)).digest('hex'),
              ...(result.ignored_opcodes === undefined ? {} : { ignored_opcodes: result.ignored_opcodes }),
              probe_flags: [
                ...(audio.rms_dbfs < -60 ? ['probe_silent'] : []),
                ...(usedFallback ? ['probe_fallback_used'] : []),
                ...(audio.peak_dbfs > -1 ? ['probe_headroom_hot'] : []),
              ],
            };
          } catch (error) {
            const safeError = this.sanitizedError(error);
            probe = {
              sound_id: binding.sound_id, preset_id: binding.preset_id ?? null,
              track_ids: [track.track_id], role,
              midi_channel: binding.midi_channel ?? 0, effective_binding: null, used_fallback: false,
              preview_duration_seconds: null, measured_rms_dbfs: null, measured_peak_dbfs: null,
              advisory_volume_db: null, advisory_only: true, advisory_by_track: [{
                track_id: track.track_id, role, advisory_volume_db: null, advisory_only: true,
              }], probe_flags: [], error_code: safeError.code,
            };
          } finally {
            await fs.rm(fullPath, { force: true }).catch(() => {});
          }
          probes.set(key, { ...probe, wall_elapsed_ms: Date.now() - probeStarted });
        }
        const entries: CalibrationProbe[] = [...probes.values()];
        return this.sandbox.sanitize({
          evidence_layer: 'fact', session_id: sessionId, revision: this.adapter.getRevision(),
          policy_id: policy.policy_id, target_rms_dbfs: input.target_rms_dbfs ?? -20,
          preview_duration_seconds: input.duration_seconds ?? 1.5, wall_elapsed_ms: Date.now() - started,
          probes: entries, probe_count: entries.length,
        });
      }
      case 'preview': {
        const session = this.currentSessionId();
        if (session && input.artifact !== undefined) this.sandbox.safeOutput(input.artifact, session);
        const rel = session ? `artifacts/preview-${crypto.randomUUID()}.wav`
          : input.artifact ?? `previews/preview-${safeSlug(input.sound_id ?? 'sound')}.wav`;
        const full = this.sandbox.safeOutput(rel, session);
        await fs.mkdir(path.dirname(full), { recursive: true });
        const previewReq = {
          sound_id: input.sound_id, resource_digest: input.resource_digest,
          preset_id: input.preset_id,
          path: full,
          duration_seconds: input.duration_seconds ?? 1.5,
          allow_fallback: Boolean(input.allow_fallback),
        };
        const r = await this.previewSound(previewReq);
        return this.sandbox.sanitize({ ...r, fallback: Boolean(r.fallback_used || !input.preset_id), artifact: rel });
      }
      default:
        throw new IntegrationError('invalid_input', `unknown_sound_action:${input.action}`);
    }
  }

  private async compileBlueprint(input: any) {
    if (!input.style_id) throw new IntegrationError('invalid_input', 'style_id_required', false, 'provide_style_id_for_blueprint');
    const profile = await this.styles.get(input.style_id);
    const arrangerId = input.arranger_id !== 'generic' ? input.arranger_id : undefined;
    const selectedArrangerId = arrangerId ?? (input.arrangement_preset ? GENERIC_SEAM_ARRANGER_ID : undefined);
    const arranger = selectedArrangerId ? await this.arrangers.get(selectedArrangerId) : undefined;
    const formId = input.form_id ?? arranger?.supported_forms.find((id) => id !== '*');
    const form = formId ? await this.forms.get(formId) : undefined;
    let roles: string[] | undefined = input.roles?.length ? input.roles : undefined;
    if (!roles && input.action === 'setup_from_blueprint') {
      roles = ['drums', 'bass', 'harmony', 'lead'];
      if (arranger && arranger.arranger_id !== 'jazz_combo') roles.push(...arranger.glue_roles);
    } else if (!roles && arranger) {
      roles = arranger.arranger_id === 'jazz_combo' ? Object.keys(profile.role_profiles).filter((role) => role !== 'strings')
        : [...new Set([...Object.keys(profile.role_profiles), ...arranger.glue_roles])];
    }
    let blueprint = generateStyleBlueprint(profile, {
      total_bars: input.total_bars ?? form?.default_total_bars ?? (profile.style_id === 'jazz_swing' ? undefined : 32),
      key: input.key,
      bpm: input.bpm,
      roles,
      form,
      meter: input.meter,
      section_overrides: input.section_overrides,
    });
    const spec = () => compileArrangementSpec(blueprint, input);
    if (!arranger) return { blueprint, arrangement_spec: spec() };
    this.checkArrangerBlueprint(arranger, blueprint);
    for (const role of arranger.glue_roles) {
      if (!roles?.includes(role)) delete blueprint.role_profiles[role];
      else if (!blueprint.role_profiles[role] && blueprint.role_profiles.harmony) {
        blueprint.role_profiles[role] = { ...blueprint.role_profiles.harmony, pitch_range: [...arranger.glue_pitch_range] };
      }
    }
    blueprint = arranger.enhanceBlueprint(blueprint, input.section_overrides);
    return { blueprint, arrangement_spec: spec(), arranger_meta: { ...arrangerMetadata(arranger), mode: 'augment' } };
  }

  private checkArrangerBlueprint(arranger: ArrangerDescriptor, blueprint: StyleBlueprint) {
    if (!matchesArrangerFilter(arranger.supported_styles, blueprint.style_id) ||
        !matchesArrangerFilter(arranger.supported_forms, blueprint.form_id)) {
      throw new IntegrationError('invalid_input', 'arranger_style_or_form_unsupported', false, 'check_arranger_descriptor');
    }
    if (!supportsMeter(arranger.supported_meters, blueprint.meter)) {
      throw new IntegrationError('invalid_input', 'arranger_meter_unsupported', false, 'check_arranger_descriptor');
    }
  }

  private midiBaseline(track: any, channel: number, action: string): string {
    const baseline = trackMidiFingerprint(track, channel);
    const details = { track_id: track.track_id };
    if (baseline === undefined) {
      throw new IntegrationError('precondition', `${action}_midi_readback_unavailable`, true,
        'inspect_track_midi_before_retrying', details);
    }
    if (hasUnsupportedMidiRegions(track, track.notes)) {
      throw new IntegrationError('precondition', `${action}_unsupported_region_layout`, false,
        'use_tracks_with_a_single_uncropped_midi_region_at_project_start', details);
    }
    if (midiRegionCount(track) === undefined && !this.adapter.isMidiTrackCreatedInCurrentOpenSession(track.track_id)) {
      throw new IntegrationError('precondition', `${action}_region_layout_unverified`, false,
        'use_an_engine_with_region_readback_or_a_track_created_in_this_open_session', details);
    }
    return baseline;
  }

  private async readMidiTracks(sessionId: string): Promise<Map<string, any> | undefined> {
    try {
      const current = await this.summary({ include_notes: true });
      if (current.session_id !== sessionId) return undefined;
      return new Map(current.tracks.map((track: any) => [track.track_id, track]));
    } catch {
      return undefined;
    }
  }

  private async applyArrangerStage(input: any) {
    const action = 'apply_arranger_stage';
    const sessionId = this.sid(input);
    const setup = this.setupBlueprints.get(sessionId);
    const generic = input.arranger_id === GENERIC_SEAM_ARRANGER_ID;
    const arranger = generic && setup ? compileGenericSeamArranger(setup.arrangementSpec) : await this.arrangers.get(input.arranger_id);
    const glue = input.stage === 'glue';
    if (!arranger.supported_modes.includes('delegate_stage') || !arranger.delegatable_stages.includes(input.stage)) {
      throw new IntegrationError('invalid_input', 'arranger_stage_unsupported');
    }
    const blueprint = setup?.blueprint;
    const roleMap = this.roleMaps.get(sessionId);
    if (!blueprint || !roleMap) {
      throw new IntegrationError('precondition', 'arranger_blueprint_setup_required', false, 'run_setup_from_blueprint_first');
    }
    this.checkArrangerBlueprint(arranger, blueprint);
    const section = input.section_id === undefined ? undefined : blueprint.sections.find((sec) => sec.id === input.section_id);
    if (input.section_id !== undefined && !section) throw new IntegrationError('invalid_input', 'arranger_section_not_found');
    const startBar = section?.start_bar ?? input.start_bar;
    const endBar = section?.end_bar ?? input.end_bar;
    if (endBar > blueprint.total_bars) throw new IntegrationError('invalid_input', 'arranger_range_outside_blueprint');

    const sum = await this.summary({ include_notes: true });
    if (sum.session_id !== sessionId) throw new IntegrationError('conflict', 'session_mismatch', false, 'refresh_session_summary_and_retry');
    this.adapter.checkRevision(input.expected_revision);
    const timeline = validateTimeline(sum.timeline);
    if (timeline.numerator !== blueprint.meter.numerator || timeline.denominator !== blueprint.meter.denominator) {
      throw new IntegrationError('precondition', 'arranger_blueprint_meter_mismatch');
    }
    const range = { start: barsToBeats(timeline, startBar), end: barsToBeats(timeline, endBar) };
    const midi = new Map<string, any>(sum.tracks.filter((track: any) => track.kind === 'midi')
      .map((track: any) => [track.track_id, track]));
    const leadIds = new Set<string>(input.lead_context_track_ids ??
      [...roleMap].flatMap(([trackId, role]) => role === 'lead' ? [trackId] : []));
    if (input.lead_context_track_ids && [...leadIds].some(id => !midi.has(id))) {
      throw new IntegrationError('invalid_input', 'arranger_lead_context_track_missing');
    }
    const excluded = new Set<string>(input.exclude_roles);
    const glueRoles = new Set(arranger.glue_roles);
    const knownRoles = new Set([...Object.keys(blueprint.role_profiles), ...roleMap.values(), 'lead', ...glueRoles]);
    if ([...excluded].some((role) => !knownRoles.has(role))) throw new IntegrationError('invalid_input', 'arranger_exclude_role_unknown');
    const selectedIds: string[] = input.track_ids ?? [...midi.keys()];
    if (input.track_ids && selectedIds.some((trackId) => !midi.has(trackId))) {
      throw new IntegrationError('invalid_input', 'no_matching_midi_tracks', false, 'check_track_ids_via_music_inspect');
    }
    if (input.track_ids && selectedIds.some((trackId) => !roleMap.has(trackId))) {
      throw new IntegrationError('precondition', 'arranger_track_role_unresolved', false,
        glue ? 'select_confirmed_glue_tracks' : 'select_confirmed_accompaniment_tracks');
    }
    if (glue && input.track_ids && selectedIds.some((trackId) => !glueRoles.has(roleMap.get(trackId)!))) {
      throw new IntegrationError('invalid_input', 'arranger_glue_track_role_mismatch', false, 'select_confirmed_glue_tracks');
    }
    const eligible = selectedIds.flatMap((trackId) => {
      const role = roleMap.get(trackId);
      if (!role || excluded.has(role) || leadIds.has(trackId)) return [];
      if (glue ? !glueRoles.has(role) : !ACCOMPANIMENT_ROLES.some((candidate) => candidate === role)) return [];
      const channel = midi.get(trackId).sound_binding?.midi_channel ?? blueprint.role_profiles[role]?.midi_channel ?? 0;
      return [{ track_id: trackId, role, channel }];
    });
    const readLeadNotes = () => {
      const leadNotes: Note[] = [];
      for (const trackId of leadIds) {
        const track = midi.get(trackId);
        if (!track || !Array.isArray(track.notes) ||
            (typeof track.note_count === 'number' && track.note_count !== track.notes.length) ||
            track.notes.some((event: unknown) => !note.safeParse(event).success ||
              !Number.isFinite((event as Note).start + (event as Note).length))) {
          throw new IntegrationError('precondition', 'arranger_glue_lead_readback_unavailable', true,
            'inspect_lead_midi_before_retrying', { track_id: trackId });
        }
        leadNotes.push(...track.notes);
      }
      return leadNotes;
    };
    let recipe: ArrangementRecipe;
    let noOpReason = 'no_active_accompaniment_tracks';
    if (glue) {
      const sections = blueprint.sections.filter((sec) => barsToBeats(timeline, sec.start_bar) < range.end &&
        barsToBeats(timeline, sec.end_bar) > range.start);
      const roleLabel = arranger.arranger_id === 'jazz_combo' ? 'strings' : 'glue';
      if (![...midi.keys()].some((trackId) => glueRoles.has(roleMap.get(trackId) ?? ''))) noOpReason = `no_${roleLabel}_track`;
      else if (!eligible.length) noOpReason = `no_selected_${roleLabel}_tracks`;
      else if (!sections.some((sec) => sec.active_roles.some((role) => glueRoles.has(role)))) noOpReason = `${roleLabel}_role_inactive_in_target_range`;
      else noOpReason = 'no_glue_events_in_target_range';
      if (noOpReason !== 'no_glue_events_in_target_range') {
        recipe = { section_ids: sections.map((sec) => sec.id ?? sec.name), tracks: [] };
      } else {
        recipe = arranger.planGlue(blueprint, eligible, readLeadNotes(), range);
      }
    } else {
      recipe = arranger.planAccompaniment(blueprint, eligible, range, generic ? readLeadNotes() : undefined);
    }
    const eligibleById = new Map(eligible.map((track) => [track.track_id, track]));
    const recipeIds = recipe.tracks.map((track) => track.track_id);
    if (new Set(recipeIds).size !== recipeIds.length || recipeIds.some((trackId) =>
      !eligibleById.has(trackId))) {
      throw new IntegrationError('execution_failed', 'arranger_recipe_track_mismatch');
    }
    const omittedAccents: Array<{ track_id: string; count: number }> = [];
    if (generic && !glue) {
      for (const events of recipe.tracks) {
        const track = midi.get(events.track_id);
        const binding = track?.sound_binding;
        if (eligibleById.get(events.track_id)?.role !== 'drums' || !binding?.preset_id) continue;
        const notes = await this.soundCapabilities.mappedPercussion(binding, events.notes);
        const count = events.notes.length - notes.length;
        if (count) omittedAccents.push({ track_id: events.track_id, count });
        events.notes = notes;
      }
    }
    const plans = recipe.tracks.sort((a, b) => a.track_id < b.track_id ? -1 : a.track_id === b.track_id ? 0 : 1).map((events) => {
      const track = midi.get(events.track_id);
      const { role, channel } = eligibleById.get(events.track_id)!;
      const [minPitch, maxPitch] = arranger.glue_pitch_range;
      const controllers = glue ? arranger.glue_cc_controllers : generic ? [11] : [64];
      // A hybrid harmony track can own sustain in one section and preserve the user's sustain events in another.
      const sectionControllers = generic && !glue ? setup.arrangementSpec.section_plans.flatMap((plan) => {
        if (plan.start_bar >= endBar || plan.end_bar <= startBar) return [];
        const spec = setup.arrangementSpec;
        const sourceId = spec.section_realizer_overrides?.[plan.section_id]?.[role] ?? spec.realizer_ids[role]!;
        const controlled = spec.pattern_arrangers?.[sourceId] ? [] : resolveSectionRealizer(spec, plan.section_id, role, blueprint.meter).cc_controllers;
        return controlled?.length ? [{
          start: barsToBeats(timeline, plan.start_bar), end: barsToBeats(timeline, plan.end_bar), controlled,
        }] : [];
      }) : [];
      const scopedCc = (cc: ControlChange) => (cc.channel ?? channel) === channel &&
        (controllers.includes(cc.controller) || sectionControllers.some(({ start, end, controlled }) =>
          cc.beat >= start && cc.beat < end && controlled.includes(cc.controller)));
      if (glue && (events.notes.some((note) => note.channel !== channel || note.pitch < minPitch || note.pitch > maxPitch ||
        !(note.start >= range.start && note.start + note.length <= range.end)) ||
        events.cc?.some((cc) => !scopedCc(cc) || cc.channel !== channel || !(cc.beat >= range.start && cc.beat < range.end)))) {
        throw new IntegrationError('execution_failed', 'arranger_glue_recipe_events_out_of_scope');
      }
      const baseline = this.midiBaseline(track, channel, action);
      const backupNotes = windowNotes(track.notes, range.start, range.end);
      const readWindowCc = (cc: ControlChange[]) => glue ? cc.filter((event) => event.beat >= range.start && event.beat < range.end)
        : windowCc(cc, range.start, range.end);
      const windowEvents = readWindowCc(track.cc);
      const backupCc = glue || generic ? windowEvents.filter(scopedCc) : windowEvents;
      const untouchedNotes = (track.notes as Note[]).filter((note) => !backupNotes.includes(note));
      const untouchedCc = (track.cc as ControlChange[]).filter((event) => !windowEvents.includes(event));
      // Engine's range API physically replaces every CC in the window. Carry through unrelated pairs.
      const mergeCc = (current: ControlChange[], replacement: ControlChange[]) =>
        [...readWindowCc(current).filter((event) => !scopedCc(event)), ...replacement]
          .sort((a, b) => a.beat - b.beat || a.controller - b.controller);
      const cc = events.cc === undefined ? undefined : mergeCc(track.cc, events.cc);
      return {
        trackId: events.track_id, channel, baseline, backupNotes, backupCc, mergeCc, events: { ...events, cc },
        expectedNotes: [...untouchedNotes, ...events.notes],
        expectedCc: cc === undefined ? track.cc : [...untouchedCc, ...cc],
        generatedCcCount: events.cc?.length ?? 0,
        regionCount: midiRegionCount(track),
        mayCreateUnobservedRegion: midiRegionCount(track) === undefined && !track.notes.length && !track.cc.length &&
          Boolean(events.notes.length || cc?.length),
      };
    }).filter((plan) => plan.events.notes.length || plan.backupNotes.length ||
      (plan.events.cc !== undefined && (plan.generatedCcCount || plan.backupCc.length)));
    const targets = new Map<string, TrackSummary>(sum.tracks.map((t: TrackSummary) => [t.track_id, t]));
    for (const plan of plans) await this.validateSoundCandidates(targets.get(plan.trackId), plan.events.notes);
    const attempted: typeof plans = [];
    const verifiedWrites = new Set<string>();
    const acknowledged = new Set<string>();
    let observed: Map<string, any> | undefined;
    try {
      for (const plan of plans) {
        attempted.push(plan);
        await this.adapter.call('midi_range_replace', { ...range, ...plan.events });
        acknowledged.add(plan.trackId);
      }
      if (plans.length) {
        observed = await this.readMidiTracks(sessionId);
        for (const plan of plans) {
          const track = observed?.get(plan.trackId);
          if (arrangerWriteMatches(track, plan)) verifiedWrites.add(plan.trackId);
        }
        if (verifiedWrites.size !== plans.length) throw new IntegrationError('uncertain', 'arranger_write_readback_mismatch');
      }
    } catch (error) {
      if (this.adapter.inCandidate()) throw error;
      const current = observed ?? await this.readMidiTracks(sessionId);
      const restoreAttempted = new Set<string>();
      for (const plan of [...attempted].reverse()) {
        const track = current?.get(plan.trackId);
        const fingerprint = trackMidiFingerprint(track, plan.channel);
        if (fingerprint === undefined || fingerprint === plan.baseline || hasUnsupportedMidiRegions(track, track.notes)) continue;
        try {
          restoreAttempted.add(plan.trackId);
          await this.adapter.call('midi_range_replace', {
            ...range, track_id: plan.trackId, notes: plan.backupNotes,
            ...(plan.events.cc === undefined ? {} : { cc: glue || generic ? plan.mergeCc(track.cc, plan.backupCc) : plan.backupCc }),
          });
        } catch {
          // Readback determines whether an unsuccessful response still restored the data.
        }
      }
      const final = restoreAttempted.size ? await this.readMidiTracks(sessionId) : current;
      const tracks = plans.map((plan) => {
        const track = final?.get(plan.trackId);
        const baselineVerified = !(attempted.includes(plan) && plan.mayCreateUnobservedRegion) &&
          trackMidiFingerprint(track, plan.channel) === plan.baseline && !hasUnsupportedMidiRegions(track, track.notes);
        return {
          track_id: plan.trackId,
          write_attempted: attempted.includes(plan),
          write_acknowledged: acknowledged.has(plan.trackId),
          write_verified: verifiedWrites.has(plan.trackId),
          rollback_attempted: restoreAttempted.has(plan.trackId),
          baseline_verified: baselineVerified,
        };
      });
      const restored = tracks.every((track) => track.baseline_verified);
      throw new IntegrationError(restored ? 'partial_failure' : 'uncertain', 'apply_arranger_stage_write_failed', false,
        restored ? 'inspect_session_summary_before_retrying' : 'RECOVERY_REQUIRED_read_session_summary_before_any_write_retry',
        { rollback_status: restored ? 'rolled_back' : 'uncertain', baseline_revision: sum.revision,
          source_revision: sum.revision, tracks, cause: this.errorResponse(error) });
    }

    if (plans.length) {
      setup.useGenericSeams = generic;
      this.adoptBlueprint(blueprint);
    }
    return this.sandbox.sanitize({
      status: 'succeeded', arranger_id: arranger.arranger_id, stage: input.stage, section_ids: recipe.section_ids,
      start_bar: startBar, end_bar: endBar, operation_id: input.operation_id,
      source_revision: sum.revision,
      ...(glue ? { total_notes_written: plans.reduce((total, plan) => total + plan.events.notes.length, 0) } : {}),
      effective_track_ids: plans.map((plan) => plan.trackId),
      excluded_track_ids: selectedIds.filter((trackId) => excluded.has(roleMap.get(trackId) ?? '')),
      ...(omittedAccents.length ? { omitted_unmapped_accents: omittedAccents } : {}),
      tracks_updated: plans.map((plan) => ({ track_id: plan.trackId, notes_written: plan.events.notes.length, cc_written: generic || (glue && arranger.arranger_id !== 'jazz_combo') ? plan.generatedCcCount : plan.events.cc?.length ?? 0 })),
      ...(plans.length ? {} : { no_op_reason: noOpReason }),
      revision: this.adapter.getRevision(),
    });
  }

  private async recipePatterns(recipe: StyleRecipe) {
    const selected = new Set([recipe.arrangement_layers, ...Object.values(recipe.section_overrides ?? {})
      .map((override) => override.arrangement_layers ?? {})].flatMap((layers) =>
        Object.entries(layers).filter(([role]) => role !== 'lead_phrasing').map(([, id]) => id)));
    return Object.fromEntries((await new ArrangerLibrary(this.sandbox.root).list())
      .filter((pattern) => selected.has(pattern.arranger_id)).map((pattern) => [pattern.arranger_id, pattern]));
  }

  private async recipeBlueprint(recipe: StyleRecipe, input: {
    total_bars?: number; key?: string; bpm?: number; meter?: StyleBlueprint['meter'];
  }, locked?: StyleBlueprint, melody: readonly Note[] = [], patterns?: Record<string, ArrangerPatternSpec>) {
    const pattern_arrangers = patterns ?? await this.recipePatterns(recipe);
    const form = await this.forms.get(recipe.form_layer.form_id);
    const profile = await this.styles.get(recipe.harmony_layer.style_id);
    const target = locked ?? generateStyleBlueprint(profile, { ...input, form });
    const leadSources = new Map<string, FormProfile>();
    for (const id of new Set([recipe.arrangement_layers.lead_phrasing, ...Object.values(recipe.section_overrides ?? {})
      .flatMap((override) => override.arrangement_layers?.lead_phrasing ?? [])])) {
      if (id !== 'inherit') leadSources.set(id, await this.forms.get(id));
    }
    const blueprint = { ...target, style_id: profile.style_id, style_name: profile.name,
      role_profiles: { ...target.role_profiles, ...profile.role_profiles },
      sections: target.sections.map((section) => ({ ...section })) };
    const spec = compileArrangementSpec(blueprint, { style_recipe: recipe, pattern_arrangers });
    for (const [index, section] of blueprint.sections.entries()) {
      const resolved = resolveRecipeSection(recipe, section.id ?? section.name);
      const harmony = resolved.style_id === profile.style_id ? profile : await this.styles.get(resolved.style_id);
      const slot = form.sections.find((item) => item.id === section.id)?.harmony_slot ?? section.name;
      const progression = (Object.keys(harmony.harmony_progressions).length
        ? resolveHarmonySlot(harmony.harmony_progressions, slot, section.role) : [])
        .map((entry) => entry.split('|').map((symbol) => symbol.includes(':') ? symbol : blueprint.key + ':' + symbol).join('|'));
      if (locked) {
        section.harmony_progression = rearrangeSectionHarmony(section, spec.section_plans[index]!.groove_grid,
          resolved.reharmonize_mode, harmony, melody, progression, { key: blueprint.key, mode: harmony.mode_hint });
      } else {
        section.harmony_progression = progression;
        const phrasing = leadSources.get(resolved.arrangement_layers.lead_phrasing);
        const phrasingSection = phrasing?.sections.find((item) => item.id === section.id) ??
          phrasing?.sections.find((item) => item.role === section.role);
        if (phrasingSection?.melody_directive) section.melody_directive = structuredClone(phrasingSection.melody_directive);
      }
    }
    blueprint.swing_ratio = spec.groove_grid.swing_ratio;
    return { blueprint, arrangement_spec: compileArrangementSpec(blueprint, { style_recipe: recipe, pattern_arrangers }) };
  }

  private async calibrateRearrangement(
    leads: RearrangementTrack[], plans: Array<{ track_id: string; role: string }>, endBeat: number, bpm: number,
    relativeDb: Partial<Record<string, number>>, bands: ReturnType<typeof resolveRearrangeRoleBands>, permissions: MixPermissions, signal?: AbortSignal,
  ) {
    const check = () => { if (signal?.aborted) throw new IntegrationError('execution_failed', 'rearrange_cancelled'); };
    const { project } = await this.adapter.call('project_dump') as { project: RearrangementProject };
    const eventsFor = rearrangementEvents(project.tracks.some(track => track.clips?.length)
      ? (await this.summary({ include_notes: true })).tracks : []);
    const leadTracks = project.tracks.filter(track => leads.some(({ track_id }) => track_id === track.track_id))
      .map(track => ({ track_id: track.track_id, notes: eventsFor(track).notes }));
    const leadNotes = leadTracks.flatMap(({ notes }) => notes).sort((a, b) => a.start - b.start);
    const duration = bpm / 60 * 16;
    const windowAt = (start_beat: number) => ({ start_beat, end_beat: Math.min(endBeat, start_beat + duration) });
    const initial = windowAt(Math.min(endBeat - 0.01, Math.max(0, leadNotes[0]?.start ?? endBeat)));
    const sounding = (notes: readonly Note[], window: ReturnType<typeof windowAt>) =>
      notes.some((note) => note.start < window.end_beat && note.start + note.length > window.start_beat);
    const overlapStart = (notes: readonly Note[]) => {
      const targetNotes = [...notes].sort((a, b) => a.start - b.start);
      let i = 0;
      let j = 0;
      while (i < leadNotes.length && j < targetNotes.length) {
        const lead = leadNotes[i]!;
        const target = targetNotes[j]!;
        const start = Math.max(lead.start, target.start, initial.end_beat);
        const leadEnd = lead.start + lead.length;
        const targetEnd = target.start + target.length;
        if (start < Math.min(leadEnd, targetEnd, endBeat)) return start;
        if (leadEnd <= targetEnd) i += 1;
        else j += 1;
      }
    };
    const parent = this.sandbox.safeOutput('.tmp_rearrange_balance');
    await fs.mkdir(parent, { recursive: true });
    const directory = await fs.mkdtemp(path.join(parent, 'balance-'));
    const file = path.join(directory, 'stem.wav');
    const leadLevels = new Map<number, number>();
    const updates: Array<{ track_id: string; mix: { gain_db: number }; automation?: RearrangementTrack['automation']; effects?: ProjectEffect[] }> = [];
    const results: Array<Record<string, unknown>> = [];
    const measure = async (track_id: string, window: ReturnType<typeof windowAt>) => {
      check();
      await this.adapter.call('export_stem', { track_id, path: file, ...window, tail_seconds: 0 },
        undefined, async () => { await fs.rm(directory, { recursive: true, force: true }); });
      return analyzeWavBuffer(await fs.readFile(file));
    };
    const measureLead = async (window: ReturnType<typeof windowAt>) => {
      const cached = leadLevels.get(window.start_beat);
      if (cached !== undefined) return cached;
      let rms = -Infinity;
      for (const track of leadTracks) {
        if (sounding(track.notes, window)) rms = Math.max(rms, (await measure(track.track_id, window)).rms_dbfs);
      }
      leadLevels.set(window.start_beat, rms);
      return rms;
    };
    try {
      if (await measureLead(initial) <= -100) return { status: 'skipped_silent_lead', ...initial, tracks: results };
      for (const { track_id, role } of plans) {
        check();
        const track = project.tracks.find((item) => item.track_id === track_id)!;
        const { notes } = eventsFor(track);
        const lateStart = sounding(notes, initial) ? undefined : overlapStart(notes);
        const window = lateStart === undefined ? initial : windowAt(lateStart);
        const leadRms = await measureLead(window);
        const stem = sounding(notes, window) && leadRms > -100 ? await measure(track_id, window) : undefined;
        if (!stem || stem.rms_dbfs <= -100) {
          results.push({ track_id, role, status: 'skipped_silent_or_tacet' });
          continue;
        }
        // Keep the measured reference relationship within an audible band-level budget.
        const [minimum, maximum] = bands[role as keyof typeof bands];
        const target = Math.max(minimum, Math.min(maximum, relativeDb[role] ?? minimum));
        const requested = leadRms + target - stem.rms_dbfs;
        const delta = Math.max(-12, Math.min(12, requested, -3 - stem.peak_dbfs));
        const gainPoints = track.automation.filter((item) => item.parameter === 'gain_db')
          .flatMap((item) => item.points as Array<{ value: number }>).map(({ value }) => value);
        if (gainPoints.length && !permissions.allow_automation) {
          results.push({ track_id, role, status: 'skipped_protected_automation' });
          continue;
        }
        const peakGain = Math.max(track.mix.gain_db, ...gainPoints);
        // Lite faders stop at +6 dB. Put any bounded remainder in its existing EQ trim.
        const faderDelta = Math.max(-120 - Math.min(track.mix.gain_db, ...gainPoints), Math.min(6 - peakGain, delta));
        const eq = track.effects.find(({ effect_id }) => effect_id === 'eq');
        const oldTrim = eq?.parameters.master_gain ?? 0;
        const trimDelta = permissions.allow_effects ? Math.max(-20 - oldTrim, Math.min(20 - oldTrim, delta - faderDelta)) : 0;
        const actual = faderDelta + trimDelta;
        updates.push({ track_id, mix: { gain_db: track.mix.gain_db + faderDelta },
          ...(permissions.allow_automation && { automation: track.automation.map((item) => item.parameter === 'gain_db' ? { ...item,
            points: (item.points as Array<{ value: number }>).map((point) => ({ ...point, value: point.value + faderDelta })) } : item) }),
          ...(trimDelta && { effects: replaceMixEffects(track.effects, { eq: { ...eq?.parameters, enable: 1, master_gain: oldTrim + trimDelta } }) }) });
        results.push({ track_id, role, ...window, measured_rms_dbfs: stem.rms_dbfs, target_relative_db: target,
          gain_adjustment_db: actual, predicted_relative_db: stem.rms_dbfs + actual - leadRms,
          status: Math.abs(requested - actual) > 0.1 ? 'bounded' : 'calibrated' });
      }
      check();
      if (updates.length) await this.adapter.call('project_apply', { mode: 'merge', project: { tracks: updates } });
      return { status: 'calibrated', ...initial, tracks: results };
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  }

  private async rearrangeWithStyle(input: MixPermissions & {
    style_recipe: StyleRecipe; expected_revision?: number; allow_lead_swing?: boolean;
    source_skeleton: ReturnType<typeof recipeSkeletonSchema.parse>;
    skeleton_confirmed: true; balance_from_bundle_id?: string;
  }, signal?: AbortSignal) {
    if (this.adapter.getEngineKind() !== 'lite') {
      throw new IntegrationError('unavailable', 'rearrange_requires_atomic_project_apply');
    }
    const before = await this.summary({ include_notes: true });
    const session = this.adapter.getSessionId() ?? before.session_id;
    const { project } = await this.adapter.call('project_dump') as { project: RearrangementProject };
    const { timeline } = project;
    if ((timeline.meter_map?.length ?? 0) > 1) throw new IntegrationError('precondition', 'rearrange_requires_fixed_meter');
    const meter = { numerator: timeline.numerator, denominator: timeline.denominator };
    const beats = quarterBeatsPerBar(meter);
    const role = (track: RearrangementTrack) => {
      const assigned = this.roleMaps.get(before.session_id)?.get(track.track_id) ?? inferRoleFromTrack(track);
      return assigned === 'melody' ? 'lead' : assigned;
    };
    const eventsFor = rearrangementEvents(before.tracks);
    const leads = project.tracks.filter((track) => track.kind === 'midi' && role(track) === 'lead');
    const targets = project.tracks.filter((track) => track.kind === 'midi' && REARRANGE_ROLES.has(role(track)));
    if (!leads.length) throw new IntegrationError('precondition', 'rearrange_lead_track_required');
    if (!targets.length) throw new IntegrationError('precondition', 'rearrange_accompaniment_tracks_missing');

    const previous = await this.checkpoints.arrangement(session);
    const recipe = input.style_recipe;
    const { key, sections } = input.source_skeleton;
    const roles = [...new Set([...targets, ...leads].map(role))];
    const profile = await this.styles.get(recipe.harmony_layer.style_id);
    const total = sections.at(-1)!.end_bar;
    const mandopop = profile.style_id === 'mandopop_ballad';
    const form = mandopop ? await this.forms.get(recipe.form_layer.form_id) : undefined;
    const base = generateStyleBlueprint(profile, { key, bpm: timeline.bpm, meter, form });
    const source: StyleBlueprint = { ...base, role_profiles: { ...cloneStyleRoles(), ...base.role_profiles }, total_bars: total, anchor_section_id: sections[0]!.section_id,
      sections: sections.map((section) => {
        const sectionId = section.section_id.toLowerCase().replace(/[\s-]+/g, '_');
        const slot = form?.sections.find(({ id }) => id === sectionId) ??
          form?.sections.find(({ role }) => role === sectionId.replace(/_\d+$/, ''));
        const energy = slot?.energy_target ?? 0.65;
        return {
          ...base.sections[0]!, id: section.section_id, name: section.section_id, role: slot?.role ?? 'custom',
          melody_directive: undefined, active_roles: roles, energy, energy_target: energy,
          start_bar: section.start_bar, end_bar: section.end_bar, harmony_progression: section.chords,
        };
      }),
    };
    const endBeat = source.total_bars * beats;
    for (const track of targets) {
      const { notes, cc } = eventsFor(track);
      if (notes.some((note) => note.start >= endBeat) || cc.some((event) => event.beat > endBeat)) {
        throw new IntegrationError('precondition', 'rearrange_skeleton_does_not_cover_accompaniment');
      }
    }
    const original = source;
    const pattern_arrangers = await this.recipePatterns(recipe);
    const leadSpec = compileArrangementSpec(original, { style_recipe: recipe, pattern_arrangers });
    const leadPlans = leads.map((track) => ({ track, notes: track.notes.map((note) => {
      if (!input.allow_lead_swing) return note;
      const section = leadSpec.section_plans.find((plan) => plan.start_bar * beats <= note.start && note.start < plan.end_bar * beats);
      if (!section) return note;
      const start = swingGridBeat(note.start, section.groove_grid);
      return start === note.start || start + note.length > section.end_bar * beats ? note : { ...note, start };
    }) }));
    const melody = leadPlans.flatMap(({ track, notes }) => {
      const events = track.clips?.length ? eventsFor(track) : { notes, cc: track.cc };
      return sustainedMelody(events.notes, events.cc, endBeat);
    });
    const compiled = await this.recipeBlueprint(recipe, {}, original, melody, pattern_arrangers);
    const { blueprint, arrangement_spec: spec } = compiled;
    const { pack_id: packId, role_sound_overrides: overrides } = recipe.instrument_layer;
    const pack = packId ? (await this.adapter.call('sound_pack_get', { pack_id: packId })).pack : undefined;
    if (pack) {
      const missing_roles = [...new Set(targets.map(role))].filter((name) =>
        !pack.roles?.[name] && !overrides?.[name as keyof typeof overrides]);
      if (missing_roles.length) throw new IntegrationError('invalid_input', 'pack_role_missing', false,
        'supply_role_sound_overrides_or_choose_another_pack', { missing_roles });
    }
    const hasOverrides = Object.keys(overrides ?? {}).some((item) => REARRANGE_ROLES.has(item));
    const hasBoundHarmony = targets.some((track) => role(track) === 'harmony' && track.sound_binding);
    const catalog = pack || hasOverrides || hasBoundHarmony ? (await this.adapter.call('sound_catalog')).resources as Array<{
      sound_id: string; availability: string;
      presets?: Array<{ preset_id: string; midi_channel?: number; label?: string; bank?: number; program?: number }>;
    }> : [];
    const plans = targets.map((track) => {
      const trackRole = role(track) as keyof NonNullable<StyleRecipe['instrument_layer']['role_sound_overrides']>;
      const override = overrides?.[trackRole];
      const entry = pack?.roles?.[trackRole];
      let binding: Pick<SoundBinding, 'sound_id' | 'preset_id' | 'midi_channel'> | undefined;
      const channel = track.sound_binding?.midi_channel ?? (trackRole === 'drums' ? 9 : 0);
      if (override) {
        const { sound_id, preset_id } = typeof override === 'string' ? { sound_id: override, preset_id: undefined } : override;
        const resource = selectSound(catalog, sound_id);
        if (resource.availability !== 'available' || (track.sound_binding && resource.sound_id !== sound_id)) {
          throw new IntegrationError('invalid_input', 'rearrange_sound_override_unavailable');
        }
        const preset = resource?.presets?.find((item) => (preset_id === undefined || item.preset_id === preset_id) &&
          (item.midi_channel === undefined || (item.midi_channel === 9) === (trackRole === 'drums')));
        if (!preset) throw new IntegrationError('invalid_input', 'rearrange_sound_override_unavailable');
        binding = { sound_id: resource.sound_id, preset_id: preset.preset_id, midi_channel: preset.midi_channel ?? channel };
      } else if (entry) {
        binding = catalog.some((item) => item.sound_id === entry.sound_id && item.availability === 'available')
          ? entry : entry.fallback ?? entry;
      }
      return { track, track_id: track.track_id, role: trackRole, channel: binding?.midi_channel ?? channel, binding };
    });
    const generated = renderGenericSeamSection(spec, blueprint, plans, { start: 0, end: endBeat }, { leadNotes: melody });
    const planned = new Map(plans.map(plan => [plan.track_id, plan]));
    for (const track of generated.tracks) {
      const plan = planned.get(track.track_id);
      if (!plan) continue;
      const binding = plan.binding ?? plan.track.sound_binding ?? undefined;
      if (plan.role === 'drums' && binding?.preset_id) {
        track.notes = await this.soundCapabilities.mappedPercussion({ ...binding, preset_id: binding.preset_id }, track.notes);
      }
      await this.validateSoundCandidates({ track_id: track.track_id, kind: 'midi', sound_binding: binding }, track.notes);
    }
    const mix = authorizedMixPlan(input, spec, plans, blueprint);
    const calibrate = input.calibrate_band === true;
    const balanceId = input.balance_from_bundle_id ?? recipe.mix_layer.balance_from_bundle_id;
    const bundles = !calibrate || balanceId ? [] : (await this.referenceBundles.list()).filter(isAudioReference).filter(({ manifest }) => manifest.validity === 'valid');
    const sectionStyles = new Set(Object.values(recipe.section_overrides ?? {}).flatMap((override) => override.style_id ?? []));
    const bundle = !calibrate ? undefined : balanceId ? await this.referenceBundles.get(balanceId) :
      bundles.find(({ manifest }) => manifest.style_id === recipe.harmony_layer.style_id) ??
      bundles.find(({ manifest }) => manifest.form_id === recipe.form_layer.form_id) ??
      bundles.find(({ manifest }) => Object.hasOwn(pattern_arrangers, manifest.arranger_id) || sectionStyles.has(manifest.style_id));
    if (bundle && !isAudioReference(bundle)) throw new IntegrationError('precondition', 'audio_reference_required');
    if (bundle?.manifest.validity === 'invalidated') throw new IntegrationError('precondition', 'reference_bundle_invalidated');
    let nextNoteId = targets.some(track => track.clips?.length) ? firstFreeNoteId(project.tracks) : 0;
    const clipPlayback = new Map<string, { expectedNotes: Note[]; expectedCc: ControlChange[]; bends: TrackSummary['pitch_bend'] }>();
    const tracks = plans.map(({ track, track_id, binding, role, channel }) => {
      const events = generated.tracks.find((item) => item.track_id === track_id);
      const trackMix = mix?.tracks.find((item) => item.track_id === track_id);
      const notes = events?.notes ?? [];
      const keepCc = !input.allow_automation && (track.cc.length > 0 || track.clips?.some(clip => clip.cc.length));
      const cc = keepCc ? track.cc : events?.cc ?? [];
      // A new note clip can bridge gaps in channel ownership. Materialize the engine's
      // projected bends (including automatic resets) in song time, independent of CC crops.
      const originalEvents = eventsFor(track);
      const bends = originalEvents.pitch_bend;
      if (track.clips?.length) clipPlayback.set(track_id, { expectedNotes: notes, expectedCc: keepCc ? originalEvents.cc : cc, bends });
      const clips = track.clips?.length ? [
        ...track.clips.filter(clip => keepCc && clip.cc.length)
          .map(({ pitch_bend: _bends, ...clip }) => ({ ...clip, notes: [] })),
        ...(bends?.length ? [{ clip_id: crypto.randomUUID(), start: 0, source_offset: 0,
          length: track.clips.reduce((end, clip) => Math.max(end, clip.start + clip.length), endBeat),
          notes: [], cc: [], pitch_bend: bends }] : []),
        { clip_id: crypto.randomUUID(), start: 0, length: endBeat, source_offset: 0,
          notes: notes.map(note => ({ ...note, channel: note.channel ?? channel, note_id: nextNoteId++ })),
          cc: cc.map(event => ({ ...event, channel: event.channel ?? channel })) },
      ] : undefined;
      const midi = {
        track_id, ...(clips ? { clips } : { notes, cc }),
        ...(binding ? { sound_binding: binding } : {}),
      };
      if (!trackMix) return midi;
      const sectionPan = trackMix.section_pan;
      const effectiveBinding = binding ?? track.sound_binding;
      const preset = role !== 'drums' && effectiveBinding
        ? catalog.find(({ sound_id }) => sound_id === effectiveBinding.sound_id)?.presets?.find(
          ({ preset_id }) => preset_id === effectiveBinding.preset_id) ?? effectiveBinding
        : undefined;
      const automation = track.automation.filter((item) => item.parameter !== 'pan' && item.parameter !== 'gain_db');
      return {
        ...midi,
        mix: { pan: trackMix.pan },
        ...(input.allow_effects && { effects: replaceMixEffects(track.effects, { eq: cabinetEqForPreset(trackMix.eq, preset,
          calibrate && binding && role === 'harmony' ? track.sound_binding?.preset_id : undefined),
          reverb: trackMix.reverb ? { ...trackMix.reverb } : undefined }) }),
        ...(input.allow_automation && { automation: [...automation, { parameter: 'gain_db', points: trackMix.gain_automation.map((section) => ({
          beat: section.start_bar * beats, value: Math.max(-120, Math.min(6, track.mix.gain_db + section.gain_db)), curve: 'step',
        })) }, ...(sectionPan ? [{ parameter: 'pan', points: sectionPan.map((section) => ({
          beat: section.start_bar * beats, value: section.pan, curve: 'step',
        })) }] : [])] }),
      };
    });
    const adapted = leadPlans.filter(({ track, notes }) => notes.some((note, index) => note !== track.notes[index]));
    const master = mix && input.allow_master && input.allow_effects ? { effects: replaceMixEffects(project.master.effects, {
      compressor: mix.master_compressor, limiter: calibrate
        ? { enable: 1, ceiling_db: -1, release_ms: 60, ...mix.master_limiter, drive_db: 0 }
        : mix.master_limiter,
    }) } : undefined;
    const priorArrangement = previous ?? { blueprint: original, arrangement_spec: compileArrangementSpec(original) };
    const snapshot: RearrangementCheckpoint = {
      tracks: [...targets, ...adapted.map(({ track }) => track)].map(({ audio_regions: _audio, ...track }: RearrangementTrack & { audio_regions?: unknown }) => ({ ...track })),
      master: project.master, timeline, lead_changed: adapted.length > 0,
      previous_arrangement: priorArrangement,
    };
    if (signal?.aborted) throw new IntegrationError('execution_failed', 'rearrange_cancelled');
    const checkpoint = await this.checkpoints.save(session, { ...before, session_id: session }, {
      label: 'rearrange_with_style:' + recipe.harmony_layer.style_id, rearrangement: snapshot,
    });
    if (signal?.aborted) throw new IntegrationError('execution_failed', 'rearrange_cancelled');
    const updates = [...tracks, ...adapted.map(({ track, notes }) => ({ track_id: track.track_id, notes }))];
    let mixBalance: Awaited<ReturnType<MusicService['calibrateRearrangement']>> | undefined;
    let applied = false;
    try {
      await this.adapter.call('project_apply', { mode: 'merge', project: { tracks: updates, ...(master && { master }) } }, input.expected_revision, undefined, 60_000);
      applied = true;
      if (calibrate) mixBalance = await this.calibrateRearrangement(leads, plans, endBeat, timeline.bpm,
        bundle?.manifest.mix_balance_hint?.role_relative_db ?? {},
        resolveRearrangeRoleBands(profile, recipe.mix_layer.preset), input, signal);
      const { project: after } = await this.adapter.call('project_dump') as { project: RearrangementProject };
      const expected = project.tracks.filter((track) => !targets.includes(track)).map((track) => ({
        ...track, ...(adapted.find((item) => item.track === track)?.notes ? { notes: adapted.find((item) => item.track === track)!.notes } : {}),
      }));
      const protectedIds = new Set(expected.map(({ track_id }) => track_id));
      if (requestSignature(after.tracks.filter(({ track_id }) => protectedIds.has(track_id))) !== requestSignature(expected) ||
          requestSignature(after.timeline) !== requestSignature(timeline) ||
          requestSignature(after.tracks.map(({ track_id }) => track_id)) !== requestSignature(project.tracks.map(({ track_id }) => track_id))) {
        throw new IntegrationError('uncertain', 'rearrange_protected_readback_mismatch');
      }
      const playback = rearrangementEvents(clipPlayback.size ? (await this.summary({ include_notes: true })).tracks : []);
      for (const plan of plans) {
        const update = tracks.find(({ track_id }) => track_id === plan.track_id)!;
        const actual = after.tracks.find(({ track_id }) => track_id === plan.track_id);
        let matches: boolean;
        if ('clips' in update) {
          const expected = clipPlayback.get(plan.track_id)!;
          const projected = playback(plan.track);
          matches = requestSignature(actual?.clips) === requestSignature(update.clips) &&
            requestSignature(projected.pitch_bend ?? []) === requestSignature(expected.bends ?? []) &&
            arrangerWriteMatches(projected, { channel: plan.channel, ...expected });
        } else {
          matches = arrangerWriteMatches(actual, { channel: plan.channel, expectedNotes: update.notes, expectedCc: update.cc });
        }
        if (!matches) throw new IntegrationError('uncertain', 'rearrange_accompaniment_readback_mismatch');
      }
      await this.checkpoints.setArrangement(session, compiled);
    } catch (error) {
      let restored = false;
      try {
        const { project: current } = await this.adapter.call('project_dump');
        restored = requestSignature(current) === requestSignature(project);
        if (!restored && applied && this.adapter.getSessionId() === session) {
          await this.adapter.call('project_apply', { mode: 'merge', project: { tracks: snapshot.tracks, master: snapshot.master } });
          restored = requestSignature((await this.adapter.call('project_dump')).project) === requestSignature(project);
        }
      } catch {
        // No further writes are safe without a verified baseline.
      }
      const uncertain = error instanceof IntegrationError && error.category === 'uncertain' && !restored;
      if (restored && !applied && !uncertain) throw error;
      throw new IntegrationError(restored && !uncertain ? 'partial_failure' : 'uncertain', 'rearrange_write_failed', false,
        'inspect_project_and_checkpoint', { checkpoint_id: checkpoint.checkpoint_id,
          rollback_status: restored && !uncertain ? 'rolled_back' : 'uncertain', cause: this.errorResponse(error) });
    }
    this.setupBlueprints.set(before.session_id, { blueprint, arrangementSpec: spec, revision: this.adapter.getRevision(), useGenericSeams: true });
    this.adoptBlueprint(blueprint);
    return this.sandbox.sanitize({
      checkpoint_id: checkpoint.checkpoint_id, tracks_updated: tracks.map(({ track_id }) => track_id),
      harmony_mode: recipe.harmony_layer.reharmonize_mode ?? 'keep', ...(mix && { mix_preset: recipe.mix_layer.preset }),
      lead_preserved: adapted.length === 0, lead_swing_adapted: adapted.length > 0,
      ...(mixBalance ? { mix_balance: { ...mixBalance, ...(bundle ? { bundle_id: bundle.manifest.bundle_id } : {}) } } : {}),
      arrangement_spec: spec, harmony_by_section: blueprint.sections.map(({ id, name, harmony_progression }) => ({
        section_id: id ?? name, chords: harmony_progression,
      })), revision: this.adapter.getRevision(),
    });
  }

  private async reconcileImport(receipts: ReferenceImportReceipts, plan: ReferenceImportPlan) {
    const actual = (await this.adapter.call('project_dump', {}).catch(() => undefined))?.project;
    if (!actual) return { status: 'uncertain' as const, track_ids: [], tempo_map_applied: false };
    const match = matchImportReceipt(plan, actual);
    if (match.status === 'succeeded' && plan.committedRevision === undefined) {
      plan.committedRevision = this.adapter.getRevision();
      await receipts.write(plan, true).catch(() => {}); // The pending receipt remains recoverable.
    }
    return match;
  }

  private async midiImport(input: {
    staged_ref: string; source_sha256: string; preview_id?: string; import_id?: string; expected_revision?: number;
    track_indexes?: number[]; timeline_policy?: 'keep' | 'apply'; trim_leading_silence?: boolean;
  }, signal?: AbortSignal, receiptOnly = false) {
    const projectPath = this.adapter.getProjectPath();
    const session_id = this.currentSessionId();
    if (!projectPath || !session_id || this.adapter.getEngineKind() !== 'lite')
      throw new IntegrationError('precondition', 'midi_import_requires_open_lite_project');
    const { staged_ref, source_sha256, preview_id, import_id, expected_revision, track_indexes,
      timeline_policy = 'keep', trim_leading_silence = false } = input;
    const source = { staged_ref, source_sha256 };
    const store = this.sandbox.midiStaging();
    const options = { ...source, timeline_policy, trim_leading_silence };
    const signature = referenceImportDigest(requestSignature(['import_midi', preview_id, expected_revision, track_indexes, options]));
    const receipts = import_id ? new ReferenceImportReceipts(this.sandbox.root, projectPath, import_id) : undefined;
    const finish = async (plan: ReferenceImportPlan, replay: boolean, uncertain = false) => {
      const match = await this.reconcileImport(receipts!, plan);
      const result = { ...match, import_id, source_revision: expected_revision, session_id,
        revision: this.adapter.getRevision(), committed_revision: plan.committedRevision };
      if (match.status !== 'succeeded') {
        if (uncertain || match.status === 'uncertain') {
          this.recoveryRequired = true;
          return { ...result, status: 'uncertain', recovery_condition: 'RECOVERY_REQUIRED' };
        }
        return { ...result, partial_failure: match.status === 'partial', recovery_hint: 'preview_again_with_new_import_id' };
      }
      const state = await this.summary().catch(() => undefined);
      if (!state) {
        this.recoveryRequired = true;
        return { ...result, status: 'uncertain', recovery_condition: 'RECOVERY_REQUIRED' };
      }
      const cleanup_pending = await store.discard(source).then(() => false, () => true);
      return { ...result, idempotent_replay: replay, cleanup_pending,
        tracks: state.tracks, timeline: state.timeline, meter_map_applied: match.tempo_map_applied };
    };
    // A retry must work after cleanup and after reopening, without another merge.
    const previous = await receipts?.read();
    if (previous) {
      if (previous.signature !== signature) throw new IntegrationError('conflict', 'midi_import_id_already_used');
      return finish(previous, true);
    }
    if (receiptOnly) throw new IntegrationError('uncertain', 'midi_import_receipt_missing');
    this.adapter.checkRevision(expected_revision);
    if (!this.adapter.supportsUndoableProjectMerge())
      throw new IntegrationError('unavailable', 'undoable_project_merge_unavailable');
    const midi = parseMidiBuffer(await store.read(source), trim_leading_silence ? { trim_leading_silence: 'first_note' } : {});
    const catalog = await this.adapter.call('sound_catalog');
    // summary() exposes Integration's revision, not the Engine fence needed by project_apply.
    const state = await this.adapter.call('session_summary', { include_notes: false });
    if (!Number.isSafeInteger(state.revision) || state.revision < 0)
      throw new IntegrationError('precondition', 'engine_revision_required');
    const revision = this.adapter.getRevision();
    const plan = planMidiImport(midi, catalog.resources, state.tracks.length, { track_indexes, timeline_policy });
    const indexes = plan.selected.map(t => t.logical_track);
    const token = crypto.createHmac('sha256', this.midiPreviewKey).update(requestSignature([
      projectPath, session_id, revision, state.revision, options, plan.selected,
    ])).digest('hex');
    if (!receipts || !import_id) {
      return this.sandbox.sanitize({
        report_kind: 'midi_preview', ...options, session_id, revision, expected_revision: revision, preview_id: token,
        track_indexes: indexes, logical_tracks: plan.logical_tracks, project_track_count: state.tracks.length,
        format: midi.format, ticks_per_quarter: midi.ticks_per_quarter, physical_track_count: midi.physical_track_count,
        time_maps: plan.maps, tempo_map_count: plan.maps.tempo_map.length, meter_map_count: plan.maps.meter_map.length,
        leading_silence: trim_leading_silence ? midi.trim_offset : midi.first_note, trim_offset: midi.trim_offset,
        grid_alignment: midi.grid_alignment, bars: midi.bars.length, total_beats: midi.total_beats,
        missing_instrument_indexes: plan.selected.filter(t => !t.instrument).map(t => t.logical_track),
      });
    }
    if (preview_id !== token) throw new IntegrationError('conflict', 'midi_preview_mismatch');
    const { receipt, uncertain } = await this.mergeMidi(plan.tracks(import_id), plan.timeline, state.revision,
      expected_revision!, receipts, signature, signal);
    return finish(receipt, false, uncertain);
  }

  private async mergeMidi(tracks: ReturnType<ReturnType<typeof planMidiImport>['tracks']>,
    timeline: ReturnType<typeof planMidiImport>['timeline'], engineRevision: number, expected_revision: number,
    receipts: ReferenceImportReceipts, signature: string, signal?: AbortSignal) {
    const receipt: ReferenceImportPlan = {
      signature, digestVersion: 2,
      tracks: tracks.map(track => ({ id: track.track_id, digest: referenceImportTrackDigest(track, true) })),
      ...(timeline ? { timeline: referenceImportTimelineDigest(timeline) } : {}),
    };
    signal?.throwIfAborted();
    await receipts.write(receipt, false);
    try {
      await this.adapter.call('project_apply', { mode: 'merge', record_undo: true,
        expected_engine_revision: engineRevision, project: { tracks, ...(timeline ? { timeline } : {}) },
      }, expected_revision, undefined, 60_000);
    } catch (error) {
      if (error instanceof IntegrationError && ['uncertain', 'partial_failure'].includes(error.category))
        return { receipt, uncertain: true };
      await receipts.discard();
      throw error;
    }
    return { receipt, uncertain: false };
  }

  private async importReferenceTracks(input: {
    preview_id?: string; bundle_id?: string; reference_import: z.infer<typeof referenceTrackImportSchema>;
    expected_revision: number;
  }, signal?: AbortSignal, receiptOnly = false) {
    const { import_id, reconcile_only, ...selection } = input.reference_import;
    const projectPath = this.adapter.getProjectPath();
    if (this.adapter.getEngineKind() !== 'lite' || !projectPath || !this.currentSessionId())
      throw new IntegrationError('precondition', 'transcription_import_requires_open_lite_project');
    const receipts = new ReferenceImportReceipts(this.sandbox.root, projectPath, import_id);
    const signature = referenceImportDigest(requestSignature([input.preview_id, input.bundle_id, input.expected_revision,
      { ...selection, track_indexes: [...selection.track_indexes].sort((a, b) => a - b) }]));
    const previous = await receipts.read();
    if (previous && previous.signature !== signature) throw new IntegrationError('conflict', 'reference_import_id_already_used');
    const result = (status: 'succeeded' | 'failed' | 'partial' | 'uncertain', track_ids: string[], tempo_map_applied: boolean, revision = this.adapter.getRevision()) =>
      ({ status, ...(status === 'partial' ? { partial_failure: true } : {}),
        import_id, source_revision: input.expected_revision, revision, track_ids, tempo_map_applied });
    const reconcile = async (plan: ReferenceImportPlan) => {
      const match = await this.reconcileImport(receipts, plan);
      return { ...result(match.status, match.track_ids, match.tempo_map_applied,
        match.status === 'succeeded' ? plan.committedRevision : undefined),
        ...(previous && match.status === 'succeeded' && !reconcile_only ? { idempotent_replay: true } : {}) };
    };
    if (previous) return reconcile(previous);
    if (receiptOnly) throw new IntegrationError('uncertain', 'reference_import_receipt_missing');
    if (reconcile_only) return result('uncertain', [], false);
    if (this.recoveryRequired) throw new IntegrationError('precondition', 'RECOVERY_REQUIRED');
    this.adapter.checkRevision(input.expected_revision);
    const bundle = input.preview_id ? await this.referenceBundles.getPreview(input.preview_id) : await this.referenceBundles.get(input.bundle_id!);
    if (!isAudioReference(bundle)) {
      if (bundle.manifest.validity !== 'valid') throw new IntegrationError('precondition', 'reference_bundle_invalidated');
      if (!this.adapter.supportsUndoableProjectMerge()) throw new IntegrationError('unavailable', 'undoable_project_merge_unavailable');
      const midi = calibrateSmf(bundle.skeleton, bundle.manifest.calibration.overrides);
      const catalog = await this.adapter.call('sound_catalog');
      const state = await this.adapter.call('session_summary', { include_notes: false });
      if (!Number.isSafeInteger(state.revision) || state.revision < 0) throw new IntegrationError('precondition', 'engine_revision_required');
      const plan = planMidiImport(midi, catalog.resources, state.tracks.length, {
        track_indexes: selection.track_indexes, timeline_policy: selection.apply_tempo_map ? 'apply' : 'keep',
      });
      const tracks = plan.tracks(referenceImportDigest(import_id).slice(0, 24));
      for (const track of tracks) {
        for (const note of track.notes) note.start += selection.insert_beat;
        for (const event of [...track.cc, ...track.pitch_bend]) event.beat += selection.insert_beat;
      }
      const { receipt, uncertain } = await this.mergeMidi(tracks, plan.timeline, state.revision,
        input.expected_revision, receipts, signature, signal);
      const match = await reconcile(receipt);
      if (match.status !== 'succeeded' && (uncertain || match.status === 'uncertain')) {
        this.recoveryRequired = true;
        return { ...match, status: 'uncertain', recovery_condition: 'RECOVERY_REQUIRED' };
      }
      if (match.status === 'succeeded') {
        const summary = await this.summary();
        return { ...match, session_id: this.currentSessionId(), tracks: summary.tracks, timeline: summary.timeline };
      }
      return match;
    }
    if (bundle.manifest.validity !== 'valid' || !bundle.skeleton.raw_seconds)
      throw new IntegrationError('precondition', 'reference_raw_transcription_required');
    const raw = bundle.skeleton.raw_seconds;
    const sorted = [...selection.track_indexes].sort((a, b) => a - b);
    const selected = sorted.map(index => raw.tracks[index]);
    if (selected.some(track => !track?.notes.length)) throw new IntegrationError('invalid_input', 'invalid_reference_track_selection');
    const actual = (await this.adapter.call('project_dump', {})).project;
    this.adapter.checkRevision(input.expected_revision);
    if (selection.apply_tempo_map && actual.tracks.length)
      throw new IntegrationError('precondition', 'reference_tempo_map_requires_empty_project');
    const { time_mapping: mapping } = bundle.skeleton;
    const { tracks, timeline } = planTranscriptionImport({ ...raw, tracks: selected }, actual.timeline, {
      emptyLite: actual.tracks.length === 0, useTempoMap: selection.apply_tempo_map,
      insertBeat: selection.insert_beat, bpm: mapping.bpm, meter: mapping.meter,
      grid: mapping.beat_grid, originSeconds: mapping.origin_seconds, sections: bundle.skeleton.sections,
    });
    if (selection.apply_tempo_map && !timeline) throw new IntegrationError('precondition', 'reference_tempo_map_requires_beat_grid');
    const prefix = 'ref-' + crypto.createHash('sha256').update(import_id).digest('hex').slice(0, 24) + '-';
    if (actual.tracks.some((track: { track_id: string }) => track.track_id.startsWith(prefix)))
      throw new IntegrationError('conflict', 'reference_import_track_id_conflict');
    const countBends = (items: Array<{ pitch_bend?: unknown[]; clips?: Array<{ pitch_bend?: unknown[] }> }>) =>
      items.reduce((total, track) => total + (track.pitch_bend?.length ?? 0) +
        (track.clips ?? []).reduce((count, clip) => count + (clip.pitch_bend?.length ?? 0), 0), 0);
    if (countBends(actual.tracks) + countBends(tracks) > 1_048_576)
      throw new IntegrationError('precondition', 'reference_import_pitch_bend_limit');
    const assignments = tracks.map(({ channel, notes, cc, pitch_bend, name }, index) => ({
      track_id: prefix + sorted[index], name, kind: 'midi', role: selected[index].role,
      notes: notes.map(note => ({ ...note, channel })),
      cc: cc.map(event => ({ ...event, channel: event.channel ?? channel })),
      pitch_bend: pitch_bend.map(event => ({ ...event, channel: event.channel ?? channel })),
    }));
    const timelineWrite = timeline && {
      bpm: timeline.bpm, numerator: timeline.numerator, denominator: timeline.denominator, tempo_map: timeline.tempo_map,
    };
    const plan: ReferenceImportPlan = {
      signature, digestVersion: 2, tracks: assignments.map(track => ({ id: track.track_id, digest: referenceImportTrackDigest(track, true) })),
      ...(timelineWrite ? { timeline: referenceImportTimelineDigest({ ...timelineWrite, meter_map: actual.timeline.meter_map }) } : {}),
    };
    signal?.throwIfAborted();
    await receipts.write(plan, false);
    try {
      await this.adapter.call('project_apply', { mode: 'merge', project: {
        tracks: assignments, ...(timelineWrite ? { timeline: timelineWrite } : {}),
      } }, input.expected_revision, undefined, 60_000);
    } catch (error) {
      if (error instanceof IntegrationError && ['uncertain', 'partial_failure'].includes(error.category)) {
        const receipt = await reconcile(plan);
        if (receipt.status !== 'succeeded') this.recoveryRequired = true;
        return receipt;
      }
      await receipts.discard();
      throw error;
    }
    plan.committedRevision = this.adapter.getRevision();
    await receipts.write(plan, true).catch(() => {}); // A pending receipt remains recoverable from actual objects.
    return result('succeeded', assignments.map(track => track.track_id), !!timeline, plan.committedRevision);
  }

  private async handleStyleTool(input: any, signal?: AbortSignal): Promise<any> {
    switch (input.action) {
      case 'learn_reference_bundle': {
        signal?.throwIfAborted();
        const previous = input.staged_ref ? undefined : input.preview_id
          ? await this.referenceBundles.getPreview(input.preview_id) : await this.referenceBundles.get(input.bundle_id);
        if (previous && (isAudioReference(previous) || previous.manifest.validity !== 'valid'))
          throw new IntegrationError('precondition', 'valid_midi_reference_required');
        const source = previous?.skeleton ?? parseMidiBuffer(await this.sandbox.midiStaging().read(input));
        const sha = previous?.manifest.source_sha256 ?? input.source_sha256;
        const current = await this.referenceBundles.midiCalibration(sha);
        const overrides = input.midi_overrides ?? current.overrides;
        const revision = current.revision + Number(requestSignature(overrides) !== requestSignature(current.overrides));
        const bundle = extractMidiReference(source, sha, previous?.manifest.name ?? input.name ?? 'MIDI', { revision, overrides });
        signal?.throwIfAborted();
        return this.sandbox.sanitize(this.referenceBundles.preview(bundle));
      }
      case 'list_reference_bundles': {
        const bundles = await this.referenceBundles.list();
        return this.sandbox.sanitize({
          report_kind: 'reference_bundle_list', bundles: bundles.map(({ manifest }) => manifest),
          bundle_names: Object.fromEntries(bundles.map(b => [b.manifest.bundle_id, isAudioReference(b) ? b.style.name : b.manifest.name])),
          ...(input.include_harmony_sources ? {
            harmony_sources: bundles.filter(isAudioReference).flatMap(({ manifest, skeleton, style }) => {
              if (manifest.validity !== 'valid') return [];
              const ranges = referenceHarmonyRanges(skeleton.bars);
              if (!ranges.length) return [];
              return [{
                bundle_id: manifest.bundle_id, name: style.name, source_sha256: manifest.source_sha256,
                calibration_revision: manifest.calibration.revision,
                analyzed_range_seconds: manifest.analyzed_range_seconds,
                last_bar: skeleton.bars.reduce((last, bar) => Math.max(last, bar.index + 1), 0),
                usable_bar_ranges: ranges,
              }];
            }),
          } : {}),
        });
      }
      case 'get_reference_bundle':
        return this.sandbox.sanitize({ report_kind: 'reference_bundle', bundle: input.preview_id
          ? await this.referenceBundles.getPreview(input.preview_id) : await this.referenceBundles.get(input.bundle_id) });
      case 'export_reference_fact_draft': {
        const bundle = input.preview_id ? await this.referenceBundles.getPreview(input.preview_id) : await this.referenceBundles.get(input.bundle_id);
        if (!isAudioReference(bundle)) return midiSkillDraft(bundle);
        if (!input.preview_id && bundle.manifest.validity === 'valid' &&
            (!bundle.fact_profile || !hasReferenceHarmonyEvidence(bundle.skeleton.harmonic_evidence))) {
          throw new IntegrationError('precondition', 'reference_fact_and_harmony_evidence_required');
        }
        return exportReferenceFactSkillDraft(bundle);
      }
      case 'import_reference_tracks':
        return this.importReferenceTracks(input, signal);
      case 'save_reference_bundle':
        return this.sandbox.sanitize(await this.referenceBundles.savePreview(input.preview_id, { ...input, signal }));
      case 'invalidate_reference_bundles':
        return this.sandbox.sanitize(await this.referenceBundles.invalidate(input.source_sha256, input.analyzed_range_seconds, input.overrides));
      case 'suggest_reference_packs': {
        const bundle = input.preview_id ? await this.referenceBundles.getPreview(input.preview_id) : await this.referenceBundles.get(input.bundle_id);
        if (!isAudioReference(bundle)) throw new IntegrationError('precondition', 'audio_reference_required');
        if (bundle.manifest.validity !== 'valid') throw new IntegrationError('conflict', 'reference_bundle_invalidated');
        const listed = await this.adapter.call('sound_pack_list');
        const catalog = await this.adapter.call('sound_catalog');
        const sounds: any[] = catalog.resources ?? [];
        const registered: ReferencePackMetadata[] = (listed.packs ?? []).map((pack: any) => ({
          pack_id: pack.pack_id, name: pack.name, formats: [],
          roles: Object.fromEntries(Object.entries(pack.roles ?? {}).map(([role, raw]) => {
            const binding = raw as any;
            const sound = sounds.find((sound) => sound.sound_id === binding.sound_id);
            const preset = sound?.presets?.find((preset: any) => preset.preset_id === binding.preset_id);
            return [role, { sound_id: binding.sound_id, preset_id: binding.preset_id,
              ...(Number.isInteger(preset?.program) ? { program: preset.program } : {}),
              ...(sound?.format ? { format: sound.format } : {}),
              available: sound?.availability === 'available' && (!binding.preset_id || !!preset) }];
          })),
        }));
        const metadata = new Map((input.pack_candidates ?? []).map((pack: ReferencePackMetadata) => [pack.pack_id, pack]));
        for (const pack of registered) metadata.set(pack.pack_id, pack);
        const registry = await loadOpenSoundIndex().catch(() => undefined);
        const installable = registry && suggestInstallablePacks(bundle.manifest.sound_palette_hint, registry.index,
          new Set(registered.filter((pack) => Object.keys(pack.roles).length > 0 &&
            Object.values(pack.roles).every((binding) => binding.available)).map((pack) => pack.pack_id)),
          [bundle.style.name, ...bundle.style.tags]);
        return this.sandbox.sanitize({ report_kind: 'reference_pack_suggestions', bundle_id: bundle.manifest.bundle_id,
          suggestions: suggestReferencePacks(bundle.manifest.sound_palette_hint, [...metadata.values()] as ReferencePackMetadata[]),
          ...(installable?.length ? { installable_suggestions: installable } : {}) });
      }

      case 'list': {
        const styles = await this.styles.list({ tag: input.tag, source: input.source });
        return this.sandbox.sanitize({
          count: styles.length,
          styles: styles.map((s) => ({
            style_id: s.style_id,
            name: s.name,
            source: s.source,
            builtin: s.builtin,
            tags: s.tags,
            default_bpm: s.default_bpm,
            bpm_range: s.bpm_range,
            key_hint: s.key_hint,
            mode_hint: s.mode_hint,
            swing_ratio: s.swing_ratio,
          })),
        });
      }
      case 'get':
        return this.sandbox.sanitize({ profile: await this.styles.get(input.style_id) });
      case 'learn_midi': {
        let learned;
        if (input.from_current_session) {
          const sum = await this.summary({ include_notes: true });
          const parsed = this.summaryToParsedMidi(sum);
          learned = extractStyleProfileFromParsedMidis([parsed], {
            style_id: input.save_as ?? input.style_id,
            name: input.name,
            tags: input.tags,
          });
        } else {
          const paths: string[] = Array.isArray(input.reference_paths)
            ? input.reference_paths
            : input.reference_path
              ? [input.reference_path]
              : input.artifact
                ? [input.artifact]
                : [];
          if (!paths.length) throw new IntegrationError('invalid_input', 'reference_paths_required');
          const buffers: Buffer[] = [];
          for (const p of paths) buffers.push(await this.resolveMidiBuffer(input, p));
          learned = extractStyleProfileFromMidi(buffers, {
            style_id: input.save_as ?? input.style_id,
            name: input.name,
            tags: input.tags,
          });
        }
        let saved = false;
        if (input.save_as || input.save) {
          learned.profile = await this.styles.save(learned.profile, Boolean(input.overwrite));
          saved = true;
        }
        return this.sandbox.sanitize({ ...learned, saved });
      }
      case 'save': {
        if (!input.profile) throw new IntegrationError('invalid_input', 'profile_required');
        const profile = await this.styles.save(input.profile as StyleProfile, Boolean(input.overwrite));
        return this.sandbox.sanitize({ saved: true, profile });
      }
      case 'update': {
        if (!input.style_id) throw new IntegrationError('invalid_input', 'style_id_required');
        const profile = await this.styles.update(input.style_id, input.patch ?? {});
        return this.sandbox.sanitize({ updated: true, profile });
      }
      case 'delete':
        if (!input.style_id) throw new IntegrationError('invalid_input', 'style_id_required');
        return this.sandbox.sanitize(await this.styles.delete(input.style_id));
      case 'blend': {
        if (!input.style_a || !input.style_b || !input.new_style_id) {
          throw new IntegrationError('invalid_input', 'style_a_style_b_new_style_id_required');
        }
        const profile = await this.styles.blend({
          style_a: input.style_a,
          style_b: input.style_b,
          weight_a: input.weight_a ?? 0.5,
          new_style_id: input.new_style_id,
          name: input.name,
          save: input.save !== false,
        });
        return this.sandbox.sanitize({ blended: true, profile });
      }
      case 'arranger_list': {
        const arrangers = (await this.arrangers.list(input)).map(arrangerMetadata);
        return this.sandbox.sanitize({ count: arrangers.length, arrangers });
      }
      case 'seam_list':
        return this.sandbox.sanitize(listAvailableSeams());
      case 'arranger_get':
        return this.sandbox.sanitize({ arranger: arrangerMetadata(await this.arrangers.get(input.arranger_id)) });
      case 'arranger_delete':
        return this.arrangers.delete(input.arranger_id);
      case 'learn_arranger': {
        const options = {
          arranger_id: input.save_as ?? input.arranger_id, name: input.name, tags: input.tags,
          supported_styles: input.style_id ? [input.style_id] : undefined,
          supported_forms: input.form_id ? [input.form_id] : undefined,
          role_overrides: input.role_overrides,
        };
        let learned;
        if (input.from_current_session) {
          const sum = await this.summary({ include_notes: true });
          if (sum.tracks.some((track: any) => track.kind === 'midi' && (!Array.isArray(track.notes) ||
              !Array.isArray(track.cc) || (typeof track.note_count === 'number' && track.note_count !== track.notes.length)))) {
            throw new IntegrationError('precondition', 'arranger_reference_midi_readback_unavailable');
          }
          learned = extractArrangerPatternFromParsedMidis([this.summaryToParsedMidi(sum)], options);
        } else {
          const paths: string[] = input.reference_paths ?? [input.reference_path ?? input.artifact].filter(Boolean);
          if (!paths.length) throw new IntegrationError('invalid_input', 'reference_paths_required', false,
            'provide_reference_paths_or_from_current_session');
          const buffers = [];
          for (const file of paths) buffers.push(await this.resolveMidiBuffer(input, file));
          learned = extractArrangerPatternFromMidi(buffers, options);
        }
        const saved = Boolean(input.save_as || input.save);
        if (saved) {
          if (learned.confidence_level === 'heuristic_low_confidence' && input.allow_low_confidence_save !== true) {
            throw new IntegrationError('invalid_input', 'low_confidence_arranger_requires_review', false,
              'inspect_learned_arranger_or_set_allow_low_confidence_save',
              { overall_confidence: learned.overall_confidence, degradation_flags: learned.degradation_flags });
          }
          learned.spec = await this.arrangers.save(learned.spec, Boolean(input.overwrite));
        }
        return this.sandbox.sanitize({ ...learned, saved });
      }
      case 'blueprint': {
        if (input.style_recipe) return this.sandbox.sanitize(await this.recipeBlueprint(input.style_recipe, {
          total_bars: input.total_bars, key: input.key, bpm: input.bpm, meter: input.meter,
        }));
        const result = await this.compileBlueprint(input);
        this.adoptBlueprint(result.blueprint);
        return this.sandbox.sanitize(result);
      }
      case 'form_list': {
        const forms = await this.forms.list({ tag: input.tag, source: input.source });
        return this.sandbox.sanitize({
          count: forms.length,
          forms: forms.map((f) => ({
            form_id: f.form_id,
            name: f.name,
            source: f.source,
            builtin: f.builtin,
            tags: f.tags,
            default_total_bars: f.default_total_bars,
            anchor_section_id: f.anchor_section_id,
            section_count: f.sections.length,
            evidence_layer: f.evidence_layer,
          })),
        });
      }
      case 'form_get': {
        if (!input.form_id) {
          throw new IntegrationError('invalid_input', 'form_id_required', false, 'provide_form_id_for_form_get');
        }
        return this.sandbox.sanitize({ form: await this.forms.get(input.form_id) });
      }
      case 'form_save': {
        if (!input.form_profile || typeof input.form_profile !== 'object') {
          throw new IntegrationError('invalid_input', 'form_profile_required', false, 'provide_form_profile_for_form_save');
        }
        const form = await this.forms.save(input.form_profile as FormProfile, Boolean(input.overwrite));
        return this.sandbox.sanitize({ saved: true, form });
      }
      case 'form_update': {
        if (!input.form_id) {
          throw new IntegrationError('invalid_input', 'form_id_required', false, 'provide_form_id_for_form_update');
        }
        if (!input.form_patch || typeof input.form_patch !== 'object') {
          throw new IntegrationError('invalid_input', 'form_patch_required', false, 'provide_form_patch_for_form_update');
        }
        const form = await this.forms.update(input.form_id, input.form_patch as Partial<FormProfile>);
        return this.sandbox.sanitize({ updated: true, form });
      }
      case 'form_delete': {
        if (!input.form_id) {
          throw new IntegrationError('invalid_input', 'form_id_required', false, 'provide_form_id_for_form_delete');
        }
        return this.sandbox.sanitize(await this.forms.delete(input.form_id));
      }
      case 'learn_form': {
        let learned;
        if (input.from_current_session) {
          const sum = await this.summary({ include_notes: true });
          const parsed = this.summaryToParsedMidi(sum);
          learned = learnFormFromParsedMidis([parsed], {
            form_id: input.save_as ?? input.form_id,
            name: input.name,
            tags: input.tags,
            min_confidence: input.min_confidence,
          });
        } else {
          const paths: string[] = Array.isArray(input.reference_paths)
            ? input.reference_paths
            : input.reference_path
              ? [input.reference_path]
              : input.artifact
                ? [input.artifact]
                : [];
          if (!paths.length) {
            throw new IntegrationError('invalid_input', 'reference_paths_required', false, 'provide_reference_paths_or_from_current_session');
          }
          const buffers: Buffer[] = [];
          for (const p of paths) buffers.push(await this.resolveMidiBuffer(input, p));
          learned = learnFormFromMidiBuffers(buffers, {
            form_id: input.save_as ?? input.form_id,
            name: input.name,
            tags: input.tags,
            min_confidence: input.min_confidence,
          });
        }

        let saved = false;
        if (input.save_as || input.save) {
          if (learned.confidence_level === 'heuristic_low_confidence' && input.allow_low_confidence_save !== true) {
            throw new IntegrationError(
              'invalid_input',
              'low_confidence_form_requires_review',
              false,
              'inspect_learned_form_without_save_as_or_set_allow_low_confidence_save',
              {
                overall_confidence: learned.overall_confidence,
                degradation_flags: learned.degradation_flags,
                coverage: learned.measured_bar_summary.coverage,
              },
            );
          }
          learned.profile = await this.forms.save(learned.profile, Boolean(input.overwrite));
          saved = true;
        }
        return this.sandbox.sanitize({ ...learned, saved });
      }
      default:
        throw new IntegrationError('invalid_input', `unknown_style_action:${input.action}`);
    }
  }

  private async handleArrangeTool(input: any, signal?: AbortSignal, binding?: Record<string, unknown>): Promise<any> {
    switch (input.action) {
      case 'create_track':
        return await this.dispatch('music_create_track', input);
      case 'preview_midi':
      case 'import_midi':
        return this.midiImport(input, signal, binding?.midi_receipt_only === true);
      case 'import_audio': {
        this.requireDesktopEdits();
        // Only immutable, application-created media inside this task may be imported.
        if(typeof input.media_ref!=='string'||!/^media\/[a-f0-9-]{36}\.(wav|flac)$/u.test(input.media_ref))throw new IntegrationError('invalid_input','invalid_media_ref');
        const file=this.sandbox.safeWorkspaceFile(input.media_ref);
        if (!input.track_id && !input.name?.trim())
          throw new IntegrationError('invalid_input', 'track_id_or_name_required');
        const target = input.track_id ? { track_id: input.track_id } : { track_name: input.name.trim() };
        const longMedia = binding?.long_media === true;
        if (longMedia && !this.supportsAudioStreamV1()) throw new IntegrationError('unavailable', 'audio_stream_v1_unavailable');
        const { revision: engine_revision, ...clip } = await this.adapter.audioImport({
          ...target, path: file, position_samples: input.position_samples ?? 0,
          ...(longMedia && { long_media: true }),
          ...(typeof binding?.source_offset_samples === 'number' && { source_offset_samples: binding.source_offset_samples }),
        }, input.expected_revision);
        return {
          ...clip, session_id: this.currentSessionId(), revision: this.adapter.getRevision(), engine_revision,
        } satisfies MusicServiceAudioImportResult;
      }
      case 'desktop_edit': {
        this.requireDesktopEdits();
        // Integration and Lite use independent revision counters after a reopen.
        // The Integration fence is checked in execute(), and Lite checks the observed on-disk revision.
        const {revision,tracks,edit_history,timeline}=await this.adapter.call('session_summary',{});
        if (input.edit_action === 'audio_envelope') {
          const { region_id, gain_db, fade_in_samples, fade_out_samples, crossfade } = input;
          const edited = await this.adapter.desktopEdit({
            action: 'audio_envelope', track_id: input.track_id, expected_revision: revision,
            ...(crossfade ? { crossfade } : { region_id, gain_db, fade_in_samples, fade_out_samples }),
          }, input.expected_revision);
          return {
            ...edited, session_id: this.currentSessionId(), revision: this.adapter.getRevision(), engine_revision: edited.revision,
          } satisfies MusicServiceAudioEnvelopeResult;
        }
        if (input.edit_action === 'vocal_patch') {
          const { region_id, patch } = input;
          const edited = await this.adapter.desktopEdit({
            action: 'vocal_patch', track_id: input.track_id, expected_revision: revision, region_id, patch,
          }, input.expected_revision);
          return {
            ...edited, session_id: this.currentSessionId(), revision: this.adapter.getRevision(), engine_revision: edited.revision,
          } satisfies VocalPatchResult & MusicServiceDesktopEditResult;
        }
        const groupId = edit_history?.[input.edit_action + '_group_id'];
        if (groupId && (input.group_id !== groupId || binding && binding.history_group !== groupId))
          throw new IntegrationError('conflict','history_group_mismatch');
        if (input.edit_action === 'apply') {
          const patch: Note[] = [];
          for (const step of input.edit_steps ?? []) if (step.op === 'clip_notes') {
            for (const n of step.notes ?? []) {
              if (n.note_id !== undefined && !n.action)
                throw new IntegrationError('invalid_input','ambiguous_note_action',false,
                  'send_only_changed_notes_with_action_update_note_id_pitch_start_length_velocity_or_action_delete');
              if (n.action === 'update') patch.push(n);
            }
          }
          if (patch.length) await this.validateSoundCandidates(tracks.find((t: TrackSummary) => t.track_id === input.track_id), patch);
        }
        const writes: NoteWrite[] = [];
        if (input.edit_action === 'apply' && input.edit_steps?.some((s: any) => s.op === 'clip_notes')) {
          const clips = new Map<string, { start: number; length: number; source_offset: number }>();
          if (this.adapter.supportsScopedInspection() && input.edit_steps.some((s: any) =>
              s.op === 'clip_notes' && !s.clip_id?.startsWith('@'))) {
            const metadata = await this.inspectClips(input.track_id, true);
            for (const clip of metadata.clips) clips.set(clip.clip_id, clip);
          }
          for (const [edit_step_index, step] of input.edit_steps.entries()) {
            if (step.op === 'clip_create') clips.set('@created', { ...step, source_offset: 0 });
            const clip = clips.get(step.clip_id);
            if (step.op === 'clip_place' && clip) Object.assign(clip, step);
            if (step.op !== 'clip_notes') continue;
            writes.push({ track_id: input.track_id, clip_id: step.clip_id, edit_step_index, notes: step.notes,
              bounds: clip && { timeline: validateTimeline(timeline ?? {}), start: clip.start, end: clip.start + clip.length,
                offset: clip.start - clip.source_offset } });
          }
        }
        const edited: DesktopEditResult = await writeNotes(writes, () => this.adapter.desktopEdit(
          input.edit_action === 'apply'
            ? { action: 'apply', track_id: input.track_id, expected_revision: revision,
                steps: input.edit_steps?.map((step: DesktopEditStep) =>
                  step.op === 'vocal_patch' && step.expected_revision !== undefined
                    ? { ...step, expected_revision: revision } : step) ?? [] }
            : { action: input.edit_action, track_id: input.track_id, expected_revision: revision, group_id: input.group_id,
                ...(input.group_id && { operation_id: input.operation_id, task_id: binding?.task_id,
                  session_generation: binding?.session_generation, project_revision: binding?.project_revision }) },
          input.expected_revision,
        ));
        if (this.adapter.inCandidate()) {
          const roles = this.roleMaps.get(this.currentSessionId()!);
          const role = roles?.get(input.track_id);
          for (const [i, step] of input.edit_steps.entries()) {
            if (step.op === 'track_delete') roles?.delete(input.track_id);
            const copy = edited.steps?.[i]?.new_track_id;
            if (step.op === 'track_copy' && role && copy) roles?.set(copy, role);
          }
        }
        const group = edited.group_id && this.groups.get(edited.group_id);
        if (group) this.restoreContext(input.edit_action === 'undo' ? group.before : group.after);
        return {
          ...edited, session_id: this.currentSessionId(), revision: this.adapter.getRevision(), engine_revision: edited.revision,
        } satisfies MusicServiceDesktopEditResult;
      }
      case 'preview_bass_range':
        return this.previewBassRange(input, signal);
      case 'apply_bass_preview':
        return this.applyBassPreview(input);
      case 'discard_bass_preview': {
        const discarded = this.bassPreview !== undefined && this.bassPreview.id === input.candidate_id &&
          this.bassPreview.session === this.currentSessionId();
        if (discarded) await this.clearBassPreview();
        return { discarded, revision: this.adapter.getRevision(), session_id: this.currentSessionId() };
      }
      case 'adjust_velocity': {
        if (!this.adapter.supportsVelocityPatch())
          throw new IntegrationError('unavailable', 'velocity_edit_unavailable');
        const state = await this.adapter.call('session_summary', {});
        if (!state.tracks?.some((track: TrackSummary) => track.track_id === input.track_id && track.kind === 'midi'))
          throw new IntegrationError('invalid_input', 'invalid_velocity_track');
        const { start_beat, end_beat } = rangeToSamples(validateTimeline(state.timeline ?? {}), {
          start_bar: input.start_bar, end_bar: input.end_bar,
        });
        const { clips } = await this.adapter.call('clip_query', { track_id: input.track_id }) as {
          clips: { clip_id: string; start: number; length: number; source_offset: number;
            notes: (Note & { note_id: number })[] }[];
        };
        let notes_changed = 0;
        let boundary_notes_skipped = 0;
        let notes_clamped = 0;
        const steps = clips.flatMap(clip => {
          const clipEnd = clip.start + clip.length;
          if (clip.start >= end_beat || clipEnd <= start_beat) return [];
          const notes = clip.notes.flatMap(note => {
            const sourceStart = clip.start + (note.start - clip.source_offset);
            const sourceEnd = clip.start + (note.start + note.length - clip.source_offset);
            if (Math.max(clip.start, sourceStart, start_beat) >= Math.min(sourceEnd, clipEnd, end_beat)) return [];
            if (sourceStart < Math.max(clip.start, start_beat) || sourceEnd > Math.min(clipEnd, end_beat)) {
              boundary_notes_skipped++;
              return [];
            }
            const requested = note.velocity + input.velocity_delta;
            const velocity = Math.max(1, Math.min(127, requested));
            if (velocity !== requested) notes_clamped++;
            if (velocity === note.velocity) return [];
            notes_changed++;
            return [{ note_id: note.note_id, velocity }];
          });
          return notes.length ? [{ op: 'clip_velocity', clip_id: clip.clip_id, notes }] : [];
        });
        if (steps.length > 128 || notes_changed > 8192) {
          throw new IntegrationError('invalid_input', 'velocity_range_too_large', false, 'narrow_the_bar_range');
        }
        if (steps.length) {
          await this.adapter.call('desktop_edit', {
            action: 'apply', track_id: input.track_id, expected_revision: state.revision, steps,
          }, input.expected_revision);
        }
        return {
          track_id: input.track_id, start_bar: input.start_bar, end_bar: input.end_bar,
          velocity_delta: input.velocity_delta, notes_changed, boundary_notes_skipped, notes_clamped,
          session_id: this.currentSessionId(), revision: this.adapter.getRevision(),
        };
      }
      case 'edit_midi':
        return await this.dispatch('music_midi_edit', input);
      case 'expand_chords': {
        if (!input.track_id) throw new IntegrationError('invalid_input', 'track_id_required');
        const sum = await this.summary({ include_notes: false });
        const tl = validateTimeline(sum.timeline ?? {});
        const targetTrack = (sum.tracks ?? []).find((t: any) => t.track_id === input.track_id);
        const trackChannel =
          input.channel !== undefined
            ? Number(input.channel)
            : typeof targetTrack?.sound_binding?.midi_channel === 'number'
              ? targetTrack.sound_binding.midi_channel
              : undefined;
        const hasRange =
          input.start_bar !== undefined ||
          input.end_bar !== undefined ||
          input.start_beat !== undefined ||
          input.end_beat !== undefined || input.start_seconds !== undefined || input.end_seconds !== undefined;
        const range = hasRange ? rangeToSamples(tl, input) : undefined;
        const notes = expandChords({
          chords: input.chords ?? [],
          start_beat: range ? range.start_beat : (input.start_beat ?? 0),
          end_beat: range?.end_beat,
          beats_per_chord: input.beats_per_chord,
          pattern: input.pattern ?? 'block',
          min_pitch: input.min_pitch ?? 55,
          max_pitch: input.max_pitch ?? 76,
          velocity: input.velocity ?? 78,
          ...(trackChannel !== undefined ? { channel: trackChannel } : {}),
        });
        await this.validateSoundCandidates(targetTrack, notes);
        const { note_diagnostics, ...engineRes } = await writeNotes([{ track_id: input.track_id, notes }],
          () => this.adapter.call('midi_edit', { track_id: input.track_id, notes }));
        return this.sandbox.sanitize({
          track_id: input.track_id,
          generated_notes: notes.length,
          pattern: input.pattern ?? 'block',
          engine: engineRes, ...(note_diagnostics && { note_diagnostics }),
        });
      }
      case 'setup_from_blueprint': {
        if (!input.style_id) {
          throw new IntegrationError('invalid_input', 'style_id_required', false, 'provide_style_id_for_setup_from_blueprint');
        }
        const sessionId = this.sid(input);
        const { blueprint, arranger_meta, arrangement_spec } = await this.compileBlueprint(input);
        const glueRoles = arranger_meta?.arranger_id === 'jazz_combo' ? [] : arranger_meta?.glue_roles ?? [];
        const roles: string[] = input.roles?.length ? input.roles : ['drums', 'bass', 'harmony', 'lead', ...glueRoles];
        const trackPlans = roles.map((role) => {
          const rp = blueprint.role_profiles[role] ?? blueprint.role_profiles.harmony;
          if (!rp?.sound_id || !rp.preset_id || !Number.isFinite(rp.volume_db) || !Number.isFinite(rp.pan)) {
            throw new IntegrationError('invalid_input', 'invalid_blueprint_role_profile', false,
              'check_style_role_profiles', { role });
          }
          const trackName = role.charAt(0).toUpperCase() + role.slice(1);
          return { role, rp, trackName };
        });
        const engineKind = this.adapter.getEngineKind();
        if (!this.adapter.supportsMixBusesV1()) {
          throw new IntegrationError('unavailable', 'mix_buses_v1_required');
        }
        await this.adapter.call('timeline_set', { bpm: blueprint.bpm, ...blueprint.meter });
        const created: Array<{ role: string; track_id: string; name: string; sound_id: string; preset_id: string }> = [];
        const roleMap = new Map<string, string>();
        this.roleMaps.set(sessionId, roleMap);
        this.setupBlueprints.delete(sessionId);
        for (const { role, rp, trackName } of trackPlans) {
          const tr = await this.adapter.call('track_create', { kind: 'midi', name: trackName });
          roleMap.set(tr.track_id, role.toLowerCase());
          await this.adapter.call('sound_bind', {
            track_id: tr.track_id,
            sound_id: rp.sound_id,
            preset_id: rp.preset_id,
            allow_fallback: true,
          });
          created.push({
            role,
            track_id: tr.track_id,
            name: trackName,
            sound_id: rp.sound_id,
            preset_id: rp.preset_id,
          });
        }
        let soundboxMixApplied: { tracks_updated: number; reverbs_attached: number } | undefined;
        const plan = authorizedMixPlan(input, arrangement_spec,
          created.map(({ role, track_id }) => ({ role, track_id, channel: 0 })), blueprint,
          { engineKind, profile: input.soundbox_mix_profile ?? 'v31_basic' });
        const tracks = created.map(({ track_id }, index) => {
          const { rp } = trackPlans[index]!;
          const mix = plan?.tracks[index];
          return { track_id, mix: { gain_db: rp.volume_db, pan: mix?.pan ?? rp.pan },
            ...(mix && { effects: replaceMixEffects([], { eq: mix.eq, reverb: mix.reverb && { ...mix.reverb } }) }) };
        });
        let master;
        if (plan?.master_limiter || plan?.master_compressor) {
          const { effects } = await this.adapter.call('effect_query', { track_id: 'master' });
          master = { effects: replaceMixEffects(effects, {
            ...(plan.master_compressor && { compressor: plan.master_compressor }),
            ...(plan.master_limiter && { limiter: plan.master_limiter }),
          }) };
        }
        await this.compositeMix({ operation_id: input.operation_id }, { tracks, master }, binding, true);
        if (plan) soundboxMixApplied = { tracks_updated: tracks.length,
          reverbs_attached: plan.tracks.filter(t => t.reverb).length };
        this.setupBlueprints.set(sessionId, {
          blueprint: structuredClone(blueprint),
          arrangementSpec: structuredClone(arrangement_spec),
          revision: this.adapter.getRevision(),
          useGenericSeams: arranger_meta?.arranger_id === GENERIC_SEAM_ARRANGER_ID,
        });
        this.adoptBlueprint(blueprint);
        return this.sandbox.sanitize({
          style_id: blueprint.style_id,
          form_id: blueprint.form_id,
          bpm: blueprint.bpm,
          tracks: created,
          role_map: Object.fromEntries(roleMap),
          ...(arranger_meta ? { arranger_meta } : {}),
          blueprint,
          arrangement_spec,
          ...(soundboxMixApplied ? { soundbox_mix_applied: soundboxMixApplied } : {}),
        });
      }
      case 'copy_section': {
        if (
          typeof input.src_start_bar !== 'number' ||
          typeof input.src_end_bar !== 'number' ||
          typeof input.dst_start_bar !== 'number'
        ) {
          throw new IntegrationError(
            'invalid_input',
            'copy_section_bars_required',
            false,
            'provide_src_start_bar_src_end_bar_and_dst_start_bar',
          );
        }
        const sum = await this.summary({ include_notes: true });
        const tl = validateTimeline(sum.timeline ?? {});
        const srcStartBeat = barsToBeats(tl, input.src_start_bar);
        const srcEndBeat = barsToBeats(tl, input.src_end_bar);
        const dstStartBeat = barsToBeats(tl, input.dst_start_bar);
        const spanBars = input.src_end_bar - input.src_start_bar;
        const dstEndBar = input.dst_start_bar + spanBars;
        const dstEndBeat = barsToBeats(tl, dstEndBar);

        if (spanBars <= 0) {
          throw new IntegrationError('invalid_input', 'invalid_copy_section_range');
        }
        if (input.dst_start_bar < input.src_end_bar - 1e-6 && dstEndBar > input.src_start_bar + 1e-6) {
          throw new IntegrationError('invalid_input', 'overlapping_copy_range', false, 'choose_non_overlapping_dst_start_bar');
        }

        const allMidiTracks: any[] = (sum.tracks ?? []).filter((t: any) => t.kind === 'midi');
        const requestedIds: string[] = input.track_ids ?? [];
        const initialTracks = requestedIds.length
          ? allMidiTracks.filter((t: any) => requestedIds.includes(t.track_id))
          : allMidiTracks;
        if (!initialTracks.length || requestedIds.some((id) => !initialTracks.some((t: any) => t.track_id === id))) {
          throw new IntegrationError('invalid_input', 'no_matching_midi_tracks', false, 'check_track_ids_via_music_inspect');
        }
        const roleMap = this.roleMaps.get(sum.session_id);
        const excludedRoles = new Set<string>((input.exclude_roles ?? []).map((role: string) => role.toLowerCase()));
        const excludedTrackIds: string[] = [];
        const targetTracks = initialTracks.filter((track: any) => {
          const role = track.role ?? roleMap?.get(track.track_id);
          if (!role) {
            if (excludedRoles.size && !requestedIds.length) throw new IntegrationError('precondition', 'copy_section_role_unresolved',
              false, 'specify_track_ids_explicitly_to_copy_unclassified_tracks', { track_id: track.track_id });
            return true;
          }
          if (excludedRoles.has(role.toLowerCase())) {
            excludedTrackIds.push(track.track_id);
            return false;
          }
          return true;
        });
        if (!targetTracks.length) return this.sandbox.sanitize({
          copied_notes: 0, excluded_track_ids: excludedTrackIds, effective_track_ids: [],
          role_resolution_confidence: 'authoritative', no_op_reason: 'all_tracks_excluded',
          revision: this.adapter.getRevision(),
        });

        const doubleOctaveRoles = new Set<string>(input.double_octave_roles?.map((r: string) => r.toLowerCase()));
        const replaceTarget = input.replace_target ?? !this.opts.explicitCopyTargets;
        const includeCc = input.include_cc !== false;
        const warnings: string[] = [];
        const plans = targetTracks.map((track: any) => {
          const trackId: string = track.track_id;
          const role = track.role ?? roleMap?.get(trackId) ?? inferRoleFromTrack(track);
          const isDrums = role === 'drums';
          const channel: number = track.sound_binding?.midi_channel ?? (isDrums ? 9 : 0);
          const baseline = this.midiBaseline(track, channel, 'copy_section');
          const notes: Note[] = track.notes;
          const cc: ControlChange[] = track.cc;
          if (this.opts.explicitCopyTargets && input.replace_target === undefined &&
              (notes.some(n => n.start < dstEndBeat && n.start + n.length > dstStartBeat) ||
               (includeCc && cc.some(c => c.beat >= dstStartBeat && c.beat < dstEndBeat)))) {
            throw new IntegrationError('precondition', 'copy_section_destination_occupied', false,
              'ask_user_to_merge_or_replace_then_set_replace_target_false_or_true',
              { track_id: trackId, dst_start_bar: input.dst_start_bar, dst_end_bar: dstEndBar });
          }
          const targetOverhang = notes.filter((n) => n.start + n.length > dstStartBeat + 1e-6 &&
            n.start < dstEndBeat - 1e-6 && (n.start < dstStartBeat - 1e-6 || n.start + n.length > dstEndBeat + 1e-6));
          if (targetOverhang.length) {
            warnings.push(`track ${trackId} has ${targetOverhang.length} existing overhanging note(s) crossing target [${input.dst_start_bar}, ${dstEndBar})`);
          }
          const transformed = copySectionEvents({
            notes,
            cc,
            src_start_beat: srcStartBeat,
            src_end_beat: srcEndBeat,
            dst_start_beat: dstStartBeat,
            is_drums: isDrums,
            include_cc: includeCc,
            overhang_policy: input.overhang_policy as OverhangPolicy | undefined,
            close_sustain_cc64: input.close_sustain_cc64 !== false,
            transpose_semitones: input.transpose_semitones,
            velocity_scale: input.velocity_scale,
            density_scale: input.density_scale,
            double_octave: doubleOctaveRoles.has(role),
            default_channel: channel,
          });
          if (this.opts.explicitCopyTargets && input.replace_target === false && transformed.cc.length) {
            // midi_edit overwrites CCs sharing a beat, controller and channel. Merge keeps the destination value.
            const key = (c: ControlChange) => `${c.beat}:${c.controller}:${c.channel ?? channel}`;
            const existing = new Set(cc.map(key));
            transformed.cc = transformed.cc.filter(c => !existing.has(key(c)));
          }
          return {
            trackId, role, channel, baseline, transformed,
            mayCreateUnobservedRegion: midiRegionCount(track) === undefined && !notes.length && !cc.length &&
              Boolean(transformed.notes.length || transformed.cc.length),
            backupNotes: structuredClone(windowNotes(notes, dstStartBeat, dstEndBeat)),
            backupCc: structuredClone(windowCc(cc, dstStartBeat, dstEndBeat)),
          };
        });

        const attempted: typeof plans = [];
        const written: string[] = [];
        let totalCopiedNotes = 0;
        let totalClipped = 0;
        const sustainClosedTracks: string[] = [];
        const perTrackSummary: Array<{ track_id: string; role: string; copied_notes: number; copied_cc: number }> = [];
        const range = { start: dstStartBeat, end: dstEndBeat };

        try {
          for (const plan of plans) {
            const { trackId, role, transformed } = plan;
            if (replaceTarget || transformed.notes.length || transformed.cc.length) {
              attempted.push(plan);
              const events = { track_id: trackId, notes: transformed.notes, ...(includeCc ? { cc: transformed.cc } : {}) };
              if (replaceTarget) await this.adapter.call('midi_range_replace', { ...events, ...range });
              else await this.adapter.call('midi_edit', events);
              written.push(trackId);
            }
            totalCopiedNotes += transformed.notes.length;
            totalClipped += transformed.clipped_overhang_count;
            if (transformed.sustain_closed) sustainClosedTracks.push(trackId);
            perTrackSummary.push({ track_id: trackId, role, copied_notes: transformed.notes.length, copied_cc: transformed.cc.length });
          }
        } catch (error) {
          if (this.adapter.inCandidate()) throw error;
          const failedTrack = attempted.at(-1)?.trackId;
          const reread = () => this.readMidiTracks(sum.session_id);
          const current = await reread();
          const restoreAttempted: string[] = [];
          for (const plan of [...attempted].reverse()) {
            const track = current?.get(plan.trackId);
            const observed = trackMidiFingerprint(track, plan.channel);
            if (observed === undefined || observed === plan.baseline) continue;
            try {
              restoreAttempted.push(plan.trackId);
              await this.adapter.call('midi_range_replace', {
                track_id: plan.trackId,
                ...range,
                notes: plan.backupNotes,
                ...(includeCc ? { cc: plan.backupCc } : {}),
              });
            } catch {
              // A failed restore request can also have taken effect. Verify the terminal state below.
            }
          }
          const final = restoreAttempted.length ? await reread() : current;
          const verified = attempted.filter((plan) => !plan.mayCreateUnobservedRegion &&
            trackMidiFingerprint(final?.get(plan.trackId), plan.channel) === plan.baseline).map((plan) => plan.trackId);
          const restored = verified.length === attempted.length;
          throw new IntegrationError(
            restored ? 'partial_failure' : 'uncertain',
            'copy_section_write_failed',
            false,
            restored ? 'inspect_session_summary_before_retrying' : 'RECOVERY_REQUIRED_read_session_summary_before_any_write_retry',
            {
              rollback_status: restored ? 'rolled_back' : 'uncertain',
              baseline_revision: sum.revision,
              attempted_track_ids: attempted.map((plan) => plan.trackId),
              written_track_ids: written,
              failed_track_id: failedTrack,
              baseline_verified_track_ids: verified,
              rollback_attempted_track_ids: restoreAttempted,
              cause: this.errorResponse(error),
            },
          );
        }

        return this.sandbox.sanitize({
          src_start_bar: input.src_start_bar,
          src_end_bar: input.src_end_bar,
          dst_start_bar: input.dst_start_bar,
          dst_end_bar: dstEndBar,
          copied_notes: totalCopiedNotes,
          clipped_overhang_count: totalClipped,
          sustain_closed_tracks: sustainClosedTracks,
          tracks_updated: perTrackSummary,
          warnings,
          excluded_track_ids: excludedTrackIds,
          effective_track_ids: targetTracks.map((track: any) => track.track_id),
          role_resolution_confidence: initialTracks.every((track: any) => roleMap?.has(track.track_id))
            ? 'authoritative' : requestedIds.length ? 'explicit_track_ids' : 'heuristic',
          revision: this.adapter.getRevision(),
        });
      }
      case 'apply_arranger_stage':
        return this.applyArrangerStage(input);
      case 'rearrange_with_style':
        return this.rearrangeWithStyle(input, signal);
      case 'apply_transition': {
        if (typeof input.boundary_bar !== 'number' || !Number.isFinite(input.boundary_bar) || input.boundary_bar < 0) {
          throw new IntegrationError('invalid_input', 'boundary_bar_required', false, 'provide_non_negative_boundary_bar');
        }
        const kind = input.kind as TransitionPrimitiveKind | undefined;
        if (!kind) {
          throw new IntegrationError('invalid_input', 'transition_kind_required', false, 'choose_drum_fill_mute_drop_cc11_swell_cc11_fade_turnaround_bass_or_cymbal_crash');
        }
        const transitionBars = typeof input.transition_bars === 'number' ? input.transition_bars : 1;
        if (!Number.isFinite(transitionBars) || transitionBars < 0.5 || transitionBars > 2) {
          throw new IntegrationError('invalid_input', 'invalid_transition_bars', false, 'use_transition_bars_between_0.5_and_2');
        }

        const sid = this.sid(input);
        const sum = await this.summary({ include_notes: true });
        const tl = validateTimeline(sum.timeline ?? {});
        const boundaryBeat = barsToBeats(tl, input.boundary_bar);
        const windowBeats = barsToBeats(tl, transitionBars);
        const allMidiTracks: any[] = (sum.tracks ?? []).filter((t: any) => t.kind === 'midi');

        const explicitIds: string[] = [...new Set<string>(input.track_ids ?? [])].sort();
        const explicit = explicitIds.length > 0;
        const seed: number = input.seed ?? 42;
        const rootPitch: number | undefined = input.target_root_pitch ?? (kind === 'turnaround_bass' ? 36 : undefined);
        const sampleEv = generateTransitionEvents({
          kind, boundary_beat: boundaryBeat, window_beats: windowBeats, target_root_pitch: rootPitch, seed,
        });
        const winStart = sampleEv.window_start_beat;
        const winEnd = sampleEv.window_end_beat;
        const givenTransitionId: string | undefined = input.transition_id?.trim() || undefined;
        const request = [kind, input.boundary_bar, transitionBars, explicitIds, seed, rootPitch];
        const targetTracks = allMidiTracks
          .filter((t) => !explicit || explicitIds.includes(t.track_id))
          .map((track) => {
            const role = track.role ?? this.roleMaps.get(sum.session_id)?.get(track.track_id) ?? inferRoleFromTrack(track);
            return {
              trackId: String(track.track_id), role, track,
              channel: Number(track.sound_binding?.midi_channel ?? (role === 'drums' ? 9 : 0)),
            };
          })
          .sort((a, b) => a.trackId < b.trackId ? -1 : a.trackId > b.trackId ? 1 : 0);
        const applicableTracks = targetTracks.filter((t) => transitionAllowsRole(kind, t.role, explicit));
        const signature = requestSignature([request, winStart, winEnd,
          applicableTracks.map(({ trackId, channel, role }) => [trackId, channel, role])]);
        const transitionId = givenTransitionId ?? `tr_${crypto.createHash('sha256').update(signature).digest('hex').slice(0, 12)}`;
        const cacheKey = JSON.stringify([sid, transitionId]);
        const cached = this.transitionCache.get(cacheKey);
        if (cached && cached.signature !== signature) {
          throw new IntegrationError('conflict', 'transition_id_conflict', false, 'use_a_new_transition_id_for_different_arguments');
        }
        if (explicit) {
          for (const trackId of explicitIds) {
            if (!targetTracks.some((t) => t.trackId === trackId)) {
              throw new IntegrationError('invalid_input', 'transition_track_not_found', false,
                'check_track_ids_via_music_inspect', { track_id: trackId });
            }
            if (!applicableTracks.some((t) => t.trackId === trackId)) {
              throw new IntegrationError('invalid_input', 'transition_track_role_mismatch', false,
                'choose_tracks_suitable_for_the_transition', { track_id: trackId, kind });
            }
          }
        }
        if (!applicableTracks.length) {
          throw new IntegrationError('invalid_input', `no_target_tracks_for_transition:${kind}`, false,
            'pass_explicit_track_ids_or_create_matching_role_tracks');
        }

        const fingerprint = (track: any, channel: number) => {
          if (!Array.isArray(track?.notes) || !Array.isArray(track?.cc)) return undefined;
          const notes = track.notes.filter((n: Note) => n.start < winEnd - 1e-6 && n.start + n.length > winStart + 1e-6);
          return midiFingerprint(notes, windowCc(track.cc, winStart, winEnd), channel);
        };

        const preFingerprints = applicableTracks.map(({ track, channel }) => fingerprint(track, channel));
        if (preFingerprints.includes(undefined)) {
          throw new IntegrationError('precondition', 'transition_midi_readback_unavailable', true, 'inspect_track_midi_before_retrying');
        }
        if (cached?.result && cached.fingerprint === JSON.stringify(preFingerprints)) {
          return this.sandbox.sanitize({
            ...cached.result,
            idempotent_hit: true,
            revision: this.adapter.getRevision(),
          });
        }

        const plans = applicableTracks.map(({ trackId, role, channel, track }, index) => {
          const generated = generateTransitionEvents({
            kind, boundary_beat: boundaryBeat, window_beats: windowBeats, channel,
            target_root_pitch: rootPitch, seed: seed + index,
          });
          const existingNotes = windowNotes(track.notes, winStart, winEnd);
          const existingCc = windowCc(track.cc, winStart, winEnd);
          const notes = mergeTransitionNotes(existingNotes, generated, kind, channel, track.notes);
          const cc = generated.cc.length
            ? [...existingCc.filter((c) => c.controller !== 11 || (c.channel ?? channel) !== channel), ...generated.cc]
              .sort((a, b) => a.beat - b.beat || a.controller - b.controller)
            : undefined;
          return {
            trackId, role, channel, notes, cc, baseline: preFingerprints[index],
            addedNotes: generated.clear_existing_notes ? notes.length : notes.length - existingNotes.length,
            addedCc: generated.cc.length,
            removedNotes: generated.clear_existing_notes ? existingNotes.length : 0,
          };
        });
        this.transitionCache.set(cacheKey, { signature });
        const affectedTracks: Array<{ track_id: string; role: string; added_notes: number; added_cc: number; removed_notes: number }> = [];
        const attempted: string[] = [];
        let failedTrackId: string | undefined;
        const readback = async () => {
          const current = await this.summary({ include_notes: true });
          if (current.session_id !== sum.session_id) throw new IntegrationError('uncertain', 'transition_session_changed');
          return new Map<string, any>(current.tracks.map((track: any) => [track.track_id, track]));
        };

        let postFingerprints: Array<string | undefined>;
        try {
          for (const plan of plans) {
            const { trackId, role, notes, cc, addedNotes, addedCc, removedNotes } = plan;
            if (addedNotes || addedCc || removedNotes) {
              attempted.push(trackId);
              failedTrackId = trackId;
              await this.adapter.call('midi_range_replace', {
                track_id: trackId, start: winStart, end: winEnd, notes, ...(cc ? { cc } : {}),
              });
              failedTrackId = undefined;
            }
            affectedTracks.push({ track_id: trackId, role, added_notes: addedNotes, added_cc: addedCc, removed_notes: removedNotes });
          }

          const postTracks = await readback();
          postFingerprints = plans.map(({ trackId, channel }) => fingerprint(postTracks.get(trackId), channel));
          if (postFingerprints.includes(undefined)) throw new IntegrationError('uncertain', 'transition_readback_unavailable');
        } catch (error) {
          if (this.adapter.inCandidate()) throw error;
          const observed = await readback().catch(() => undefined);
          const affectedTrackIds = new Set(affectedTracks.map((t) => t.track_id));
          const trackStatuses = plans.map((plan) => {
            const after = fingerprint(observed?.get(plan.trackId), plan.channel);
            const status = !attempted.includes(plan.trackId) ? 'not_written'
              : after !== undefined ? (after === plan.baseline ? 'unchanged' : 'changed')
              : affectedTrackIds.has(plan.trackId) ? 'write_acknowledged' : 'uncertain';
            return { track_id: plan.trackId, status };
          });
          const uncertain = trackStatuses.some((t) => t.status === 'uncertain' || t.status === 'write_acknowledged');
          throw new IntegrationError(
            uncertain ? 'uncertain' : 'partial_failure', 'apply_transition_write_failed', false,
            'RECOVERY_REQUIRED_read_session_summary_before_any_write_retry', {
              transition_id: transitionId,
              failed_track_id: failedTrackId,
              attempted_track_ids: attempted,
              changed_track_ids: trackStatuses.filter((t) => t.status === 'changed').map((t) => t.track_id),
              affected_tracks: affectedTracks,
              track_statuses: trackStatuses,
              cause: this.errorResponse(error),
            },
          );
        }
        const resultPayload = {
          transition_id: transitionId,
          idempotent_hit: false,
          kind,
          boundary_bar: input.boundary_bar,
          transition_bars: transitionBars,
          window_beats: [winStart, winEnd],
          transition_events: affectedTracks.reduce((total, t) => total + t.added_notes + t.added_cc, 0),
          removed_notes_count: affectedTracks.reduce((total, t) => total + t.removed_notes, 0),
          affected_tracks: affectedTracks,
          revision: this.adapter.getRevision(),
        };
        this.transitionCache.set(cacheKey, { signature, fingerprint: JSON.stringify(postFingerprints), result: resultPayload });
        return this.sandbox.sanitize(resultPayload);
      }
      default:
        throw new IntegrationError('invalid_input', `unknown_arrange_action:${input.action}`);
    }
  }

  private async handlePerformanceEdit(input: any) {
    if (!this.adapter.supportsDesktopEdits()) {
      throw new IntegrationError('unavailable', 'performance_edit_requires_lite');
    }
    const state = await this.adapter.call('session_summary', { include_notes: false });
    if (!state.tracks.some((track: TrackSummary) => track.track_id === input.track_id && track.kind === 'midi')) {
      throw new IntegrationError('invalid_input', 'midi_track_required');
    }
    type SourceNote = Note & { note_id: number };
    type Clip = { clip_id: string; start: number; length: number; source_offset: number; notes: SourceNote[] };
    const { clips } = await this.adapter.call('clip_query', { track_id: input.track_id }) as { clips: Clip[] };
    const timeline = validateTimeline({ ...state.timeline, sample_rate: state.sample_rate });
    const range = rangeToSamples(timeline, input);
    const selected = clips.flatMap(clip => clip.notes.flatMap(note => {
      const start = clip.start + (note.start - clip.source_offset);
      const lo = Math.max(clip.start, range.start_beat);
      const hi = clip.clip_id === '@legacy' ? range.end_beat : Math.min(clip.start + clip.length, range.end_beat);
      return start >= lo && start < hi && start + note.length <= hi + 1e-9
        ? [{ ...note, start, clip, sourceStart: note.start, lo, hi }] : [];
    }));
    if (selected.length > 8192) throw new IntegrationError('invalid_input', 'performance_range_too_large');
    const transformed = performanceNotes(selected, input, range, (beat, ms) =>
      secondsBeat(timeline, Math.max(0, beatSeconds(timeline, beat) + ms / 1000)));
    const groups = new Map<string, Array<{ note_id: number; velocity: number; start?: number }>>();
    let changed_notes = 0;
    transformed.forEach((note, index) => {
      const original = selected[index]!;
      const bounded = Math.max(note.lo, Math.min(note.hi - note.length, note.start));
      const start = original.sourceStart + (bounded - original.start);
      const moved = Math.abs(start - original.sourceStart) > 1e-9;
      if (!moved && note.velocity === original.velocity) return;
      const patches = groups.get(note.clip.clip_id) ?? [];
      patches.push({ note_id: note.note_id, velocity: note.velocity, ...(moved ? { start } : {}) });
      groups.set(note.clip.clip_id, patches);
      changed_notes++;
    });
    if (groups.size > 128) throw new IntegrationError('invalid_input', 'performance_range_too_large');
    if (changed_notes) {
      await this.adapter.call('desktop_edit', {
        action: 'apply', track_id: input.track_id, expected_revision: state.revision,
        steps: Array.from(groups, ([clip_id, notes]) => ({ op: 'clip_note_patch', clip_id, notes })),
      }, input.expected_revision);
    }
    return { track_id: input.track_id, action: input.action, changed_notes,
      range: { start_beat: range.start_beat, end_beat: range.end_beat },
      ...(changed_notes ? {} : { no_op_reason: 'no_changed_notes' }) };
  }

  private async compositeMix(input: any, payload: Record<string, unknown>, binding?: Record<string, unknown>, setup = false) {
    if (!this.adapter.supportsMixBusesV1()) throw new IntegrationError('unavailable', 'mix_buses_v1_required');
    const tracks = Array.isArray(payload.tracks) ? payload.tracks : [];
    const returns = Array.isArray(payload.returns) ? payload.returns : [];
    const groups = Array.isArray(payload.groups) ? payload.groups : [];
    const buses = [...tracks, ...returns, ...groups, payload.master];
    for (const [index, bus] of buses.entries()) {
      const scope = bus === payload.master ? ['master'] :
        index < tracks.length ? ['tracks', index] : index < tracks.length + returns.length ?
          ['returns', index - tracks.length] : ['groups', index - tracks.length - returns.length];
      const invalid = (code: string, path: (string | number)[]) =>
        new IntegrationError('invalid_input', code, false, 'correct_the_request_fields_and_retry', [{ path, code }]);
      const trim = bus?.mix?.input_trim_db !== undefined ? bus.mix.input_trim_db : bus?.input_trim_db;
      if (trim !== undefined) {
        if (bus === payload.master || bus.bus_id !== undefined || !Number.isFinite(trim) || trim < -24 || trim > 24)
          throw invalid('invalid_input_trim_db', input.input_trim_db !== undefined ? ['input_trim_db'] :
            [...scope, ...(bus.mix?.input_trim_db !== undefined ? ['mix'] : []), 'input_trim_db']);
        if (!this.adapter.supportsMixV022Fx()) throw new IntegrationError('unsupported', 'mix_v022_fx_v1_required');
      }
      for (const [i, fx] of [bus?.effect, ...(Array.isArray(bus?.effects) ? bus.effects : [])].entries()) {
        if (!['comp', 'compressor'].includes(fx?.effect_id) || fx.parameters?.blend === undefined) continue;
        const blend = fx.parameters.blend;
        if (!Number.isFinite(blend) || blend < 0 || blend > 1)
          throw invalid('effect_parameter_range', i === 0 && input.effect ? ['effect', 'params', 'blend'] :
            [...scope, ...(i === 0 ? ['effect'] : ['effects', i - 1]), 'parameters', 'blend']);
        if (!this.adapter.supportsMixV022Fx()) throw new IntegrationError('unsupported', 'mix_v022_fx_v1_required');
      }
    }
    if (buses.some(bus => bus?.effect?.effect_id === 'saturation' ||
        Array.isArray(bus?.effects) && bus.effects.some((fx: any) => fx?.effect_id === 'saturation')) &&
        !this.adapter.supportsSaturation())
      throw new IntegrationError('unsupported', 'saturation_requires_lite_0_2_1');
    const project_revision = this.adapter.getRevision();
    const { revision, schema_version } = await this.adapter.call('session_summary', { include_notes: false });
    this.adapter.requireVocalFxV1(payload, schema_version);
    // A direct desktop edit must still match the trusted head after style lookup.
    // Setup and nested batch steps may already have advanced their own head.
    if (binding && binding.operation_id === input.operation_id && !setup &&
        (binding.engine_revision !== revision || binding.project_revision !== project_revision)) {
      throw new IntegrationError('conflict', 'stale_expected_revision');
    }
    return this.adapter.call('desktop_edit', {
      action: 'mix_composite', payload, expected_revision: revision, engine_revision: revision, project_revision,
      task_id: binding?.task_id, session_generation: binding?.session_generation, operation_id: input.operation_id,
      candidate_revision: binding?.candidate_revision ?? null, txn_id: binding?.txn_id ?? null,
    }, input.expected_revision ?? project_revision);
  }

  private async handleMixTool(input: any, binding?: Record<string, unknown>): Promise<any> {
    if (input.action === 'audio_learn_noise_profile') {
      if (!this.supportsVocalFxV1()) throw new IntegrationError('unsupported', 'vocal_fx_v1_required');
      const { revision, schema_version } = await this.adapter.call('session_summary', { include_notes: false });
      if (schema_version !== '2.0') throw new IntegrationError('invalid_input', 'noise_profiles_require_schema_2');
      if (binding && (binding.engine_revision !== revision || binding.project_revision !== this.adapter.getRevision()))
        throw new IntegrationError('conflict', 'stale_expected_revision');
      const { track_id, region_id, start_sample, end_sample, profile_id, expected_revision } = input;
      const result = await this.adapter.audioLearnNoiseProfile({
        track_id, region_id, start_sample, end_sample, profile_id, expected_revision: revision,
      }, expected_revision);
      return { ...result, engine_revision: result.revision, revision: this.adapter.getRevision() };
    }
    if (input.action === 'mix_composite') {
      const { tracks, groups, sends, send_automation, returns, sidechains, master, dsp } = input;
      return this.compositeMix(input, { tracks, groups, sends, send_automation, returns, sidechains, master, dsp }, binding);
    }
    if (input.action.startsWith('effect_')) {
      const { node_id, slot, effect_id, parameters, bypassed, spatial_mode, profile_id } = input;
      if (usesVocalFxV1(input)) {
        const { schema_version } = await this.adapter.call('session_summary', { include_notes: false });
        this.adapter.requireVocalFxV1(input, schema_version);
      }
      return this.adapter.call(input.action, { node_id, slot, effect_id, parameters, bypassed, spatial_mode, profile_id }, input.expected_revision);
    }
    if (input.action === 'apply_style_mix') {
      if (input.automation !== undefined) throw new IntegrationError('invalid_input', 'automation_requires_mix_update');
      const profile = await this.styles.get(input.style_id);
      const sum = await this.summary({ include_notes: false });
      const applied: Array<{ track_id: string; role: string; volume_db: number; pan: number }> = [];
      for (const tr of sum.tracks ?? []) {
        const role = tr.role ?? this.roleMaps.get(sum.session_id)?.get(tr.track_id) ?? inferRoleFromTrack(tr);
        const rp = profile.role_profiles[role === 'unknown' ? 'harmony' : role];
        if (!rp) continue;
        applied.push({ track_id: tr.track_id, role, volume_db: rp.volume_db, pan: rp.pan });
      }
      if (applied.length) await this.compositeMix(input, {
        tracks: applied.map(({ track_id, volume_db, pan }) => ({ track_id, mix: { gain_db: volume_db, pan } })),
      }, binding);
      return this.sandbox.sanitize({ style_id: profile.style_id, applied });
    }
    return await this.dispatch('music_mix_update', input, undefined, binding);
  }

  private async renderWindow(input: any) {
    if (input.start_samples !== undefined || input.end_samples !== undefined) {
      if (rangeUnit(input)) throw new IntegrationError('invalid_input', 'mixed_time_units');
      return { start_samples: input.start_samples, end_samples: input.end_samples };
    }
    if (!rangeUnit(input)) return {};
    const state = await this.summary({ include_notes: false });
    const { start_samples, end_samples } = rangeToSamples(validateTimeline(state.timeline), input);
    return { start_samples, end_samples };
  }

  private async handleAuditionRenderTool(input: any): Promise<any> {
    switch (input.action) {
      case 'audition':
        return await this.dispatch('music_audition', { ...input, action: input.transport_action ?? input.transport ?? 'status' });
      case 'render_bundle': {
        const sid = this.sid(input);
        const directory = input.directory ?? input.out_dir ?? 'artifacts/bundle-' + crypto.randomUUID();
        if (input.deliverables !== undefined) {
          // Check the directory as an ancestor. The artifact leaf check treats link counts above one as unsafe.
          const out_dir = path.dirname(this.sandbox.safeOutput(directory + '/.vocal-export-' + crypto.randomUUID(), sid));
          const { deliverables, vocal_track_ids, master_trim_db, tail_seconds } = input;
          const manifest = await this.adapter.renderVocalBundle({
            out_dir, deliverables, vocal_track_ids, master_trim_db, tail_seconds,
          }, input.expected_revision);
          return { ...manifest, directory, revision: this.adapter.getRevision() };
        }
        const out_dir = this.sandbox.safeOutput(directory, sid);
        const { track_ids, source_track_ids, output_targets, master_trim_db, tail_seconds } = input;
        const range = await this.renderWindow(input);
        const result = await this.adapter.call('render_bundle', {
          out_dir, track_ids, source_track_ids, output_targets, master_trim_db, tail_seconds, ...range, ...this.exportJob(input),
        }, input.expected_revision, undefined, AUDIO_EXPORT_TIMEOUT_MS);
        return { ...result, ...masterHeadroom(result.master?.metrics?.ebu_r128?.true_peak_dbtp, result.suggested_master_trim_db),
          directory, revision: this.adapter.getRevision() };
      }
      case 'render_wav':
      case 'export_wav':
        return await this.dispatch('music_export_artifact', { ...input, format: 'wav' });
      case 'export_stem':
        return await this.dispatch('music_export_artifact', { ...input, format: 'stem' });
      case 'export_midi':
        return await this.dispatch('music_export_artifact', { ...input, format: 'midi' });
      case 'export_all_stems': {
        const sid = this.sid(input);
        const sum = await this.summary({ include_notes: false });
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
          const relArt = `${prefix}/${number}_${tr ? safeSlug(tr.name ?? tr.track_id) : 'Return'}.wav`;
          const full = this.sandbox.safeOutput(relArt, sid);
          await fs.mkdir(path.dirname(full), { recursive: true });
          const render = () => this.adapter.call('export_stem', {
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
          const stem = this.sandbox.sanitize({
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
          (tr ? stems : returns).push({ ...stem, workspace_artifact: this.sandbox.workspaceRelative(full) });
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
    if (!this.adapter.supportsExportTrackSelection())
      throw new IntegrationError('unavailable', 'export_track_selection_unavailable');
    const ids = new Set<string>(input.track_ids);
    const selected = tracks.filter(track => ids.has(track.track_id));
    if (selected.length !== ids.size) throw new IntegrationError('invalid_input', 'track_missing');
    return selected;
  }

  private exportTailMode(result: RenderMeters) {
    if (!this.adapter.supportsMixBusesV1()) return 'engine_default';
    return result?.tail_truncated ? 'truncated_tail' : 'natural_tail';
  }

  private exportJob(input: any) {
    if (input.export_job_id === undefined) return {};
    if (!this.adapter.supportsExportCancellation())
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
  private async mixRender<T>(signal: AbortSignal | undefined, render: (id: string) => Promise<T>) {
    const directory = process.env.HME_EXPORT_CANCEL_DIR;
    if (!directory || !this.adapter.supportsExportCancellation())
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
    const sessionId = this.sid(input);
    const transport = await this.adapter.call('transport_get', {});
    if (transport?.state === 'playing' || transport?.state === 'rolling') {
      throw new IntegrationError('precondition', 'stem_audit_while_playing');
    }
    const summary = await this.summary({ include_notes: true, cache_roles: false });
    const timeline = validateTimeline(summary.timeline ?? {});
    const blueprintEntry = this.setupBlueprints.get(sessionId);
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
      const role = [declared === 'rhythm' ? 'drums' : declared, track.role, this.roleMaps.get(sessionId)?.get(track.track_id)]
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

    const parent = this.sandbox.safeOutput('.tmp_stem_audit');
    await fs.mkdir(parent, { recursive: true });
    const directory = path.join(parent, 'audit-' + crypto.randomUUID());
    await fs.mkdir(directory, { mode: 0o700 });
    const audio = new Map<string, Awaited<ReturnType<MusicService['scanAuditStem']>> & { meters: RenderMeters }>();
    const onLateSettlement = async () => {
      await fs.rm(directory, { recursive: true, force: true });
    };
    const blockingFlags = new Set<string>();
    const warnings = new Set<string>();
    const stems: any[] = [];
    // Keep all measurements on the same interval, independent of automatic export tails.
    const render_tail_mode = this.adapter.supportsMixBusesV1() ? 'zero_tail' : 'engine_default';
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
      const master = await this.adapter.call('export_wav', {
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
        const meters = await this.adapter.call('export_stem', {
          ...crop, path: file, track_id: item.track.track_id,
          start_samples: range.start_samples, end_samples: range.end_samples,
        }, undefined, onLateSettlement, AUDIO_EXPORT_TIMEOUT_MS);
        if (this.adapter.getEngineKind() === 'ardour') {
          // Ardour restores its temporary solo/mute controls asynchronously after a stem export.
          // Confirm restoration before another render or a caller can close the session.
          const expected = ((summary.tracks ?? []) as TrackSummary[]).filter((track) => track.mix);
          const deadline = Date.now() + 1000;
          while (expected.length) {
            let restored: any;
            try {
              restored = await this.adapter.call('session_summary');
            } catch (error) {
              throw new IntegrationError('uncertain', 'stem_mix_restore_uncertain', true,
                'RECOVERY_REQUIRED_reopen_and_inspect_disk_state', this.errorResponse(error));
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
        const mapping = await this.soundCapabilities.inspect(binding?.preset_id ?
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
            (this.adapter.getEngineKind() === 'lite' && !item.track.sound_binding?.sound_id))) {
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
        }, this.audioDecodeProcesses, signal);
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
        const meters = await this.adapter.call('export_stem', { ...crop, path: file, track_id: target.track_id,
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
    return this.sandbox.sanitize({
      evidence_layer: 'fact', session_id: sessionId, revision: this.adapter.getRevision(),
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

  private async discard() {
    this.activeVocalPreview?.abort();
    const candidate = this.candidate;
    this.candidate = undefined;
    if (candidate) await this.adapter.call('txn_abort', { txn_id: candidate.view.txn_id }).catch((error) => {
      if (!(error instanceof IntegrationError && error.code === 'invalid_txn_id')) throw error;
    });
  }

  private hasOperation(session: string | undefined, operationId: string) {
    const key = JSON.stringify([session, operationId]);
    return this.operationCache.get(session)?.has(operationId) || this.retiredOperations.has(key) || this.arrangerOperations.has(key);
  }

  private rememberOperation(session: string | undefined, operationId: string, entry: OperationEntry) {
    let receipts = this.operationCache.get(session);
    if (!receipts) {
      receipts = new Map();
      this.operationCache.set(session, receipts);
    }
    // Keep the failure that triggered recovery replayable even if later calls fill the window.
    if ('error' in entry && entry.error.category === 'uncertain' &&
        (!this.recoveryReceipt || this.recoveryReceipt === receipts.get(operationId))) {
      this.recoveryReceipt = entry;
    }
    receipts.delete(operationId);
    receipts.set(operationId, entry);
    this.retiredOperations.delete(JSON.stringify([session, operationId]));
    if (receipts.size > MAX_OPERATION_RECEIPTS_PER_SESSION) {
      for (const [id, receipt] of receipts) {
        if (receipt === this.recoveryReceipt) continue;
        // Evict the payload, but never let its ID authorize another write in this session.
        this.retiredOperations.set(JSON.stringify([session, id]), receipt.signature);
        receipts.delete(id);
        break;
      }
    }
  }

  // Consume once at the end of each serialized invocation, including ordinary
  // edits nested in other tools. Cached operation receipts never drive eviction.
  private syncHistory(event?: Record<string, unknown>) {
    const groups = this.adapter.takeHistoryGroups();
    if (!groups) return;
    const retained = new Set([...groups.undo_group_ids, ...groups.redo_group_ids]);
    for (const id of this.groups.keys()) if (!retained.has(id)) this.groups.delete(id);
    if (event) event.history_groups = groups;
  }

  // Transaction controls are carried only by the trusted desktop envelope.
  // The model's ten public tools have no transaction authority.
  private async transaction(name: string, input: any, binding: Record<string, unknown>,
      event: Record<string, unknown>, signal?: AbortSignal) {
    if (!this.adapter.supportsTransactionGroups()) throw new IntegrationError('unavailable','candidate_unavailable');
    if (this.recoveryRequired) throw new IntegrationError('uncertain','RECOVERY_REQUIRED');
    const { transaction, operation_id, txn_id, task_id, session_generation, engine_revision, project_revision,
      candidate_revision, locked_tracks } = binding;
    const mixOnly = binding.mix_only === true || binding.mixOnly === true;
    const envelope = { task_id, session_generation, operation_id, project_revision, engine_revision,
      expected_revision: engine_revision, txn_id, candidate_revision, locked_tracks,
      ...(transaction === 'txn_begin' && mixOnly && { mix_only: true }),
      ...(transaction === 'txn_commit' && { verify_true_peak_before_commit: binding.verify_true_peak_before_commit }) };
    const current = this.candidate;
    const vocal = transaction == null && vocalToolSchema(name, input);
    const vocalRead = vocal && name !== 'music_revise';
    const commit = () => this.adapter.call('txn_commit', envelope, undefined, undefined,
      binding.verify_true_peak_before_commit || current?.view.mix_only ? AUDIO_EXPORT_TIMEOUT_MS : undefined);
    const session = this.currentSessionId();
    const key = JSON.stringify([session, operation_id]);
    const active = !!current && current.view.txn_id === txn_id;
    event.project_revision_before = this.adapter.getRevision();
    event.engine_revision_before = this.adapter.desktopHead().engine_revision;
    let committing = false;
    let recoverable: IntegrationError | undefined;
    try {
      if (input?.txn_id != null || input?.candidate_revision != null || input?.transaction != null)
        throw new IntegrationError('invalid_input', 'untrusted_transaction_fields');
      if (transaction != null && name !== 'music_inspect') throw new IntegrationError('invalid_input','invalid_transaction');
      if (transaction === 'txn_abort') {
        if (active) this.candidate = undefined;
        return await this.adapter.call('txn_abort', envelope);
      }
      if (transaction !== 'txn_begin' && !active) {
        if (transaction === 'txn_commit') {
          const state = await this.adapter.call('session_summary', {include_notes:false});
          if (state.commit_identity?.txn_id === txn_id && txn_id) {
            const result = await commit();
            return { ...result, engine_revision: result.revision, revision: this.adapter.getRevision() };
          }
        }
        throw new IntegrationError('conflict',
          this.hasOperation(session, operation_id as string) ? 'operation_id_conflict' : 'invalid_txn_id');
      }
      if (transaction !== 'txn_preview_render' || binding.preview_kind !== 'vocal') signal?.throwIfAborted();
      this.adapter.checkRevision(Number(project_revision));
      const main = transaction === 'txn_begin' || transaction === 'txn_commit'
        ? await this.adapter.call('session_summary', { include_notes: false }) : undefined;
      const revision = main?.revision ?? current?.view.engine_revision;
      if (engine_revision !== revision) throw new IntegrationError('conflict','stale_expected_revision');
      if (transaction === 'txn_begin') {
        const result = await this.adapter.call('txn_begin', envelope);
        if (current?.view.txn_id !== result.txn_id) {
          const service = new MusicService(this.opts, this.adapter);
          service.referencedSessionId = this.referencedSessionId;
          service.mixOnly = mixOnly;
          service.restoreContext(this.contextSnapshot());
          this.candidate = {service, validation: new Map(), writeValidationFailures: 0, correctionPending: false, view: { task_id: String(task_id), session_generation: String(session_generation),
            engine_revision: revision, project_revision: this.adapter.getRevision(), txn_id: result.txn_id,
            candidate_revision: result.candidate_revision, ...(mixOnly && { mix_only: true }), tracks: new Set() }};
        }
        if (signal?.aborted) { await this.discard(); signal.throwIfAborted(); }
        return result;
      }
      const { service, view } = current!;
      if (vocal && (name === 'music_revise' || name === 'music_audition_render') && (mixOnly || view.mix_only))
        throw new IntegrationError('precondition', 'candidate_operation_forbidden');
      const replay = transaction == null && !vocalRead && service.hasOperation(session, operation_id as string);
      if (candidate_revision !== view.candidate_revision && !replay)
        throw new IntegrationError('conflict','stale_candidate_revision');
      if (vocal && name === 'music_audition_render') {
        // Use the same serialized renderer as previewVocal. Calling the public
        // queueing wrapper here would wait for this invocation to finish.
        const args = parseToolInput(name, hostArguments(input, session));
        this.adapter.checkRevision(args.expected_revision);
        const preview = await this.renderCandidateVocal({
          ...candidatePreviewWindow(args), txn_id: view.txn_id, candidate_revision: view.candidate_revision,
          operation_id: args.operation_id,
        }, signal);
        if (preview.start_samples !== args.start_samples || preview.end_samples !== args.end_samples ||
            preview.content_samples !== args.end_samples - args.start_samples || preview.tail_samples !== 0 ||
            preview.bypass_vocal_edit !== (args.bypass_vocal_edit ?? false))
          throw new IntegrationError('conflict', 'invalid_preview_binding');
        // The host owns playback and the temporary WAV, including the dry A/B side.
        const { state, preview_kind, preview_generation, preview_digest, audio_digest, sample_rate,
          start_samples, end_samples, content_samples, tail_samples, bypass_vocal_edit, track_ids } = preview;
        return { state, preview_kind, preview_generation, preview_digest, audio_digest, sample_rate,
          start_samples, end_samples, content_samples, tail_samples, bypass_vocal_edit, track_ids,
          revision: view.project_revision, project_revision: view.project_revision,
          engine_revision: view.engine_revision, candidate_revision: view.candidate_revision, ...renderMeters(preview) };
      }
      if (transaction === 'txn_preview_render') {
        // Host-only read. Never forward tool arguments, paths or mutable candidate routing.
        const window = candidatePreviewWindow(binding);
        const preview_kind = binding.preview_kind;
        if (preview_kind === 'vocal') {
          if (mixOnly) throw new IntegrationError('precondition', 'candidate_operation_forbidden');
          return await this.renderCandidateVocal({ ...window, txn_id: view.txn_id,
            candidate_revision: view.candidate_revision, operation_id: operation_id as string }, signal);
        }
        if (preview_kind !== undefined && preview_kind !== 'mix')
          throw new IntegrationError('invalid_input', 'invalid_preview_kind');
        // previewMix always binds mix_only. Unlabelled legacy host auditions still use the private JSONL operation.
        if ((preview_kind === 'mix' || mixOnly) && !view.mix_only)
          throw new IntegrationError('precondition', 'candidate_operation_forbidden');
        const windowed = Object.entries(window).some(([key, value]) =>
          (key.startsWith('start_') || key.startsWith('end_')) && value !== undefined);
        return await this.mixRender(signal, export_job_id => this.adapter.txnPreview({
          ...window, task_id: view.task_id, session_generation: view.session_generation, operation_id: operation_id as string,
          project_revision: view.project_revision, engine_revision: view.engine_revision,
          txn_id: view.txn_id, candidate_revision: view.candidate_revision, export_job_id,
          ...(view.mix_only && { preview_kind: 'mix' as const }), ...(windowed && { tail_seconds: 0 }),
        }));
      }
      if (transaction === 'txn_commit') {
        if (current!.correctionPending) throw new IntegrationError('precondition', 'candidate_correction_pending');
        if (current!.hasVocalWrite && binding.verify_true_peak_before_commit !== true)
          throw new IntegrationError('precondition', 'vocal_peak_verification_required');
        signal?.throwIfAborted();
        committing = true;
        const result = await commit();
        this.candidate = undefined;
        if (signal?.aborted) throw new IntegrationError('uncertain', 'RECOVERY_REQUIRED');
        if (!result.no_op) {
          const after = service.mixOnly ? this.contextSnapshot() : service.contextSnapshot();
          this.groups.set(result.group_id, { before: this.contextSnapshot(), after });
          if (!service.mixOnly) this.restoreContext(after);
        }
        return { ...result, engine_revision: result.revision, revision:this.adapter.getRevision() };
      }
      if (transaction != null) throw new IntegrationError('invalid_input','invalid_transaction');
      input = hostArguments(input, this.currentSessionId());
      requireRollbackable(name, input);
      if (input.expected_revision !== undefined && input.expected_revision !== view.project_revision && !replay)
        throw new IntegrationError('conflict', 'stale_expected_revision');
      if (name === 'music_batch' && Array.isArray(input.steps)) checkBatchSteps(input.steps, this.opts.explicitCopyTargets);
      const writes = name === 'music_batch' ? batchMutates(input.steps) : isWriteTool(name, input);
      return await this.adapter.withCandidate(view, String(operation_id), signal, async () => {
        // Check liveness even for reads satisfied entirely by caches.
        const snapshot = await this.adapter.call('session_summary', {
          include_notes: false, ...(['music_mix', 'music_batch'].includes(name) && { include_effects: true }),
        });
        signal?.throwIfAborted();
        const candidate = current!;
        const signature = crypto.createHash('sha256').update(requestSignature([name, envelope, input])).digest('hex');
        const prior = candidate.validation.get(key);
        if (prior) {
          if (signature !== prior.signature)
            throw new IntegrationError('conflict', 'operation_id_conflict', false, 'Use a fresh operation_id for corrections.');
          recoverable = prior.error;
          throw recoverable;
        }
        // This catch encloses synchronous validation only. Even an invalid_input
        // from dispatch may follow writes or an engine-side transaction abort.
        if (!replay) try {
          validateCandidateInput(name, input, structuredClone(snapshot), this.adapter);
        } catch (error) {
          if (!(error instanceof IntegrationError) || error.category !== 'invalid_input' ||
              !Array.isArray(error.details) || !error.details[0]?.path || signal?.aborted) throw error;
          const field_path = error.details[0].path;
          if (writes && candidate.writeValidationFailures >= 2)
            throw new IntegrationError('invalid_input', 'candidate_retry_exhausted', false,
              'Candidate aborted after two unsuccessful retries.', { field_path, original_error_code: error.code });
          recoverable = new IntegrationError(error.category, error.code, true,
            field_path.join('.') + ': ' + error.hint + ' Retry with a fresh operation_id.', {
              state: 'ACTIVE', pre_write_validation: true, field_path, validation_details: error.details,
              candidate_revision: view.candidate_revision, retries_remaining: 2 - candidate.writeValidationFailures,
            });
          candidate.validation.set(key, { signature, error: recoverable });
          if (writes) {
            candidate.writeValidationFailures++;
            candidate.correctionPending = true;
          }
          throw recoverable;
        }
        const before = view.candidate_revision;
        const result = await service.execute(name,input,signal,binding);
        signal?.throwIfAborted();
        if (vocal && name === 'music_revise') candidate.hasVocalWrite = true;
        if (writes && !replay && view.candidate_revision > before) candidate.correctionPending = false;
        return { ...result, revision:view.project_revision, project_revision:view.project_revision,
          engine_revision:view.engine_revision, candidate_revision:result.candidate_revision ?? view.candidate_revision,
          ...(isWriteTool(name,input) && {staged:true}) };
      });
    } catch (error) {
      // A digest mismatch during vocal_analyze precedes any staging. A media
      // change detected by apply instead follows normal failed-write cleanup.
      const patch = vocal && name === 'music_revise';
      if (patch && error instanceof IntegrationError && error.code === 'stale_vocal_analysis') throw error;
      if (committing) {
        this.candidate = undefined;
        if (!(error instanceof IntegrationError) || error.category === 'uncertain') this.recoveryRequired = true;
      } else if (!vocalRead && transaction !== 'txn_preview_render' && active &&
          (!recoverable || error !== recoverable || signal?.aborted)) await this.discard().catch(() => undefined);
      if (patch && error instanceof IntegrationError && error.code === 'audio_source_changed')
        throw new IntegrationError('conflict', 'stale_vocal_analysis', false, 'reanalyze_vocal_notes');
      throw error;
    } finally {
      event.project_revision_after = this.adapter.getRevision();
      event.engine_revision_after = this.adapter.desktopHead().engine_revision;
      if (active) event.candidate_revision = current!.view.candidate_revision;
    }
  }

  invoke(name: string, input: any = {}, signal?: AbortSignal, desktop?: DesktopInvocation, lockedTracks?: unknown): Promise<any> {
    const binding = desktop?.binding;
    const waveform = binding && Object.hasOwn(binding, 'audio_waveform_window');
    const vocalReads = binding ? vocalReadBindings.filter(key => Object.hasOwn(binding, key)) : [];
    const scoped = binding && ['txn_id', 'candidate_revision', 'transaction'].some(key => binding[key] != null);
    const vocal = vocalToolSchema(name, input ?? {});
    if (vocal && binding?.transaction != null)
      return Promise.reject(new IntegrationError('invalid_input', 'invalid_transaction'));
    if (vocal && (name === 'music_revise' || name === 'music_audition_render') && !binding?.txn_id)
      return Promise.reject(new IntegrationError('precondition', 'candidate_operation_forbidden'));
    try {
      requireManualVocalPatch(name, input, binding?.turn_id === 'manual' && !scoped);
    } catch (error) { return Promise.reject(error); }
    if (desktop || process.env.MUSIC_SESSION_GENERATION) {
      if (!binding || !process.env.MUSIC_SESSION_GENERATION || binding.session_generation !== process.env.MUSIC_SESSION_GENERATION ||
          binding.task_id !== process.env.MUSIC_TASK_ID || !binding.operation_id || binding.operation_id !== input.operation_id ||
          !Number.isSafeInteger(binding.project_revision) || !Number.isSafeInteger(binding.engine_revision)) {
        const mismatch = new IntegrationError('conflict', 'session_generation_mismatch');
        if (!binding?.txn_id || binding.transaction === 'txn_preview_render' || waveform || vocalReads.length ||
            (vocal && name !== 'music_revise' && binding.transaction == null))
          return Promise.reject(mismatch);
        const run = this.invocationQueue.then(async () => {
          signal?.throwIfAborted();
          if (this.candidate?.view.txn_id === binding.txn_id) await this.discard();
          throw mismatch;
        });
        this.invocationQueue = run.catch(() => undefined);
        return run;
      }
    }
    // Desktop Main supplies the request in the validated binding, outside model tool arguments.
    if (binding && vocalReads.length) {
      if (binding.turn_id !== 'manual')
        return Promise.reject(new IntegrationError('precondition', 'vocal_read_manual_only'));
      if (waveform || vocalReads.length !== 1 || name !== 'music_inspect' || input.view !== 'audio_regions' ||
          binding.transaction != null || input.txn_id != null || input.candidate_revision != null || input.transaction != null)
        return Promise.reject(new IntegrationError('invalid_input', 'invalid_vocal_read_binding'));
      const key = vocalReads[0];
      const request = binding[key] as VocalAnalyzeRequest | VocalQueryRequest | VocalDryPreviewRequest;
      if (binding.txn_id != null && binding.txn_id !== request?.txn_id)
        return Promise.reject(new IntegrationError('conflict', 'invalid_txn_id'));
      if (binding.candidate_revision != null && binding.candidate_revision !== request?.candidate_revision)
        return Promise.reject(new IntegrationError('conflict', 'stale_candidate_revision'));
      if (input.track_id !== undefined && input.track_id !== request?.track_id ||
          input.region_id !== undefined && input.region_id !== request?.region_id)
        return Promise.reject(new IntegrationError('invalid_input', 'invalid_vocal_read_binding'));
      const revision = binding.project_revision as number;
      switch (key) {
        case 'vocal_analyze': return this.vocalAnalyze(binding[key] as VocalAnalyzeRequest, revision, signal);
        case 'vocal_query': return this.vocalQuery(binding[key] as VocalQueryRequest, revision, signal);
        case 'vocal_dry_preview': return this.vocalDryPreview(request as VocalDryPreviewRequest, revision, signal);
      }
    }
    if (waveform) {
      if (name !== 'music_inspect' || input.view !== 'audio_regions')
        return Promise.reject(new IntegrationError('invalid_input', 'invalid_waveform_window'));
      const { txn_id, candidate_revision, audio_waveform_window } = desktop.binding;
      const request = audio_waveform_window as AudioWaveformWindowRequest;
      if (txn_id != null && txn_id !== request?.txn_id)
        return Promise.reject(new IntegrationError('conflict', 'invalid_txn_id'));
      if (candidate_revision != null && candidate_revision !== request?.candidate_revision)
        return Promise.reject(new IntegrationError('conflict', 'stale_candidate_revision'));
      return this.audioWaveformWindow(request, desktop.binding.project_revision as number, signal);
    }
    const activeView = this.candidate?.view;
    if (binding && activeView && this.activeVocalPreview && !signal?.aborted &&
        binding.project_revision === activeView.project_revision && binding.engine_revision === activeView.engine_revision &&
        (!scoped || binding.txn_id === activeView.txn_id && binding.candidate_revision === activeView.candidate_revision)) {
      // Signal native synthesis as soon as a verified write is queued behind this audition.
      const control = binding.transaction;
      const writes = control === 'txn_abort' || control === 'txn_commit' ||
        control == null && (name === 'music_batch' ? batchMutates(input?.steps) : isWriteTool(name, input ?? {}));
      if (writes) this.activeVocalPreview.abort();
    }
    if (desktop && scoped) {
      const run = this.invocationQueue.then(() => {
        if (binding?.transaction !== 'txn_preview_render' || binding.preview_kind !== 'vocal') signal?.throwIfAborted();
        return this.adapter.withLocks(desktop.binding.locked_tracks,
          () => this.transaction(name, input, desktop.binding, desktop.event, signal));
      }).finally(() => this.syncHistory(desktop.event));
      this.invocationQueue = run.then(() => undefined, () => undefined);
      return run;
    }
    if (input?.txn_id != null || input?.candidate_revision != null || input?.transaction != null)
      return Promise.reject(new IntegrationError('invalid_input', 'untrusted_transaction_fields'));
    if (name === 'music_analyze' && input?.mode === 'audio_transcribe' && input?.list_providers_only === true) {
      for (const key of ['artifact', 'reference_path', 'session_id', 'output_artifact', 'project_import']) {
        if (Object.hasOwn(input, key)) return Promise.reject(new IntegrationError('invalid_input', 'provider_list_forbids_audio_source_fields'));
      }
      try {
        parseToolInput(name, input);
        const querySignal = signal ?? new AbortController().signal;
        return this.transcriptions.listProviders(querySignal).then((providers) => this.sandbox.sanitize({
          report_kind: 'audio_transcription_providers', schema_version: 1, providers,
        }));
      } catch (error) { return Promise.reject(this.sanitizedError(error)); }
    }
    const operation = audioOperation(name, input);
    if (operation) {
      const shutdown = this.audioShutdown.signal;
      const jobSignal = signal ? AbortSignal.any([signal, shutdown]) : shutdown;
      if (jobSignal.aborted) return Promise.reject(new IntegrationError('execution_failed', 'audio_read_cancelled'));
      if (this.audioJobs.size >= this.maxConcurrentAudioJobs) {
        return Promise.reject(new IntegrationError('precondition', 'audio_jobs_busy', true));
      }
      const job = this.executeAudioJob(name, operation, input, jobSignal);
      this.audioJobs.add(job);
      return job.finally(() => this.audioJobs.delete(job));
    }
    const run = this.invocationQueue.then(async () => {
      signal?.throwIfAborted();
      if (!desktop) return this.adapter.withLocks(lockedTracks, () => this.execute(name, input, signal));
      const { binding, event } = desktop;
      const before = this.adapter.getRevision();
      event.engine_version = this.adapter.desktopHead().engine_version;
      event.engine_revision_before = this.adapter.desktopHead().engine_revision;
      event.project_revision_before = before;
      const lifecycle = lifecycleAction(name, input.action);
      const write = !lifecycle && isWriteTool(name, input);
      if ((write || lifecycle) && this.candidate && (name !== 'music_batch' || batchMutates(input.steps)))
        await this.discard();
      const receipt = input.action === 'import_midi' || input.action === 'import_reference_tracks';
      const session = this.currentSessionId();
      // execute validates the signature before returning a cached operation.
      // Import replays reconcile durable receipts before their own revision
      // check. An unmatched stale import cannot dispatch a new mutation.
      const replay = receipt ? input.expected_revision !== before : this.hasOperation(session, binding.operation_id as string);
      if (write && this.currentSessionId() && !replay) {
        const state = await this.adapter.call('session_summary', { include_notes: false });
        event.engine_revision_before = state.revision;
        if (binding.project_revision !== before || binding.engine_revision !== state.revision)
          throw new IntegrationError('conflict', 'stale_expected_revision');
      }
      signal?.throwIfAborted();
      try {
        const result = await this.adapter.withLocks(binding.locked_tracks, () => this.execute(name, input, signal, binding));
        const artifact = result?.artifact_sha256 ?? result?.artifact?.sha256 ?? result?.sha256;
        if (typeof artifact === 'string' && /^[a-f0-9]{64}$/.test(artifact)) event.artifact_sha256 = artifact;
        if (typeof result?.checkpoint_id === 'string')
          event.checkpoint_ref = crypto.createHash('sha256').update(result.checkpoint_id).digest('hex');
        if (name === 'music_inspect' && (input.view ?? 'summary') === 'summary')
          return { ...result, project_revision: result.revision, engine_revision: this.adapter.desktopHead().engine_revision,
            undoable_transaction_group: this.adapter.supportsTransactionGroups() };
        return result;
      } finally {
        event.project_revision_after = this.adapter.getRevision();
        event.engine_revision_after = this.adapter.desktopHead().engine_revision;
        if (event.engine_revision_after === undefined && (lifecycle || write) && this.currentSessionId() && !this.recoveryRequired) {
          const state = await this.adapter.call('session_summary', { include_notes: false }).catch(() => undefined);
          event.engine_revision_after = state?.revision;
        }
      }
    }).finally(() => this.syncHistory(desktop?.event));
    this.invocationQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async executeAudioJob(name: string, operation: AudioOperation, input: object, signal: AbortSignal) {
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
        const sessionId = this.sid(parsed);
        if (parsed.session_id !== undefined && parsed.session_id !== this.currentSessionId()) {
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
      const importSession = importOptions ? this.currentSessionId() : undefined;
      const importProject = importOptions ? this.adapter.getProjectPath() : undefined;
      if (importOptions && (this.adapter.getEngineKind() !== 'lite' || !importProject || !importSession)) {
        throw new IntegrationError('precondition', 'transcription_import_requires_open_lite_project');
      }
      if (importOptions) this.adapter.checkRevision(importOptions.expected_revision);
      const output = parsed.output_artifact;
      if (output !== undefined) validateTranscriptionFileName(output);
      const scope = output !== undefined ? this.sandbox.captureTranscriptionScope(source) : undefined;
      const snapshot = await this.sandbox.readAuthorizedAudioSnapshot(source, undefined, signal);
      if (parsed.expected_sha256 !== undefined && parsed.expected_sha256.toLowerCase() !== snapshot.sha256) {
        throw new IntegrationError('conflict', 'audio_read_sha256_mismatch');
      }
      const audio = await ingestAudio(snapshot, this.audioDecodeProcesses, {
        startSeconds: parsed.start_seconds, endSeconds: parsed.end_seconds, signal,
      });
      const bundleCalibration = operation === 'learn_reference_bundle'
        ? parsed.calibration ?? await this.referenceBundles.calibration(snapshot.sha256, audio.range) : undefined;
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
      if (operation === 'audio_read') return this.sandbox.sanitize(reading);
      if (operation === 'audio_transcribe') {
        const { midi, report, sourceBeatGrid } = await this.transcriptions.transcribe(audio, reading, {
          provider: parsed.provider, source_mode: parsed.source_mode, bpm_hint: bpmHint, signal, beatGrid, snapshot, decoder: this.audioDecodeProcesses,
        });
        const published = scope && await this.sandbox.publishTranscriptionMidi({
          scope, fileName: output, bytes: midi, overwrite: parsed.overwrite === true, signal,
          soundRegistry: this.adapter.getSoundRegistryPath(),
        });
        let projectImport;
        if (importOptions && report.raw_seconds) {
          const raw = report.raw_seconds;
          const commit = this.invocationQueue.then(async () => {
            checkAbort();
            if (this.recoveryRequired) {
              throw new IntegrationError('precondition', 'RECOVERY_REQUIRED', false, 'reopen_and_inspect_session_before_writing');
            }
            if (this.adapter.getProjectPath() !== importProject || this.currentSessionId() !== importSession) {
              throw new IntegrationError('conflict', 'transcription_import_project_changed');
            }
            const summary = await this.summary();
            this.adapter.checkRevision(importOptions.expected_revision);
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
              await this.adapter.call('project_apply', { mode: 'merge', project: {
                tracks: assignments, ...(timeline ? { timeline: {
                  bpm: timeline.bpm, numerator: timeline.numerator, denominator: timeline.denominator,
                  tempo_map: timeline.tempo_map,
                } } : {}),
              } }, importOptions.expected_revision);
            } catch (error) {
              if (!(error instanceof IntegrationError) || error.category !== 'uncertain') throw error;
              const actual = (await this.adapter.call('project_dump', {}).catch(() => undefined))?.project;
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
                this.recoveryRequired = true;
                throw error;
              }
            }
            return { import_id: importId, track_ids: trackIds, revision: this.adapter.getRevision(),
              tempo_map_applied: Boolean(timeline), ...metadata };
          });
          this.invocationQueue = commit.then(() => undefined, () => undefined);
          projectImport = await commit;
        }
        return this.sandbox.sanitize({
          ...report,
          ...(projectImport ? { project_import: projectImport, session_id: importSession, revision: projectImport.revision } : {}),
          ...(published ? { artifact: published.artifact, workspace_artifact: published.workspace_artifact } : {}),
        });
      }
      if (operation === 'learn_reference_bundle') {
        const completed = ['reading'];
        let stage = 'transcription';
        try {
          const current = await this.referenceBundles.calibration(reading.sha256, reading.analyzed_range_seconds);
          const calibration = bundleCalibration!;
          if (parsed.overrides && requestSignature(parsed.overrides) !== requestSignature(calibration.overrides)) {
            throw new IntegrationError('conflict', 'reference_calibration_overrides_mismatch');
          }
          if (requestSignature(calibration) !== requestSignature(current)) {
            throw new IntegrationError('conflict', 'reference_calibration_changed');
          }
          const transcription = await this.transcriptions.transcribe(audio, reading, {
            provider: parsed.provider, source_mode: parsed.source_mode, bpm_hint: bpmHint,
            signal, beatGrid, snapshot, decoder: this.audioDecodeProcesses, includeWeightVersions: true, measureStems: true,
          });
          completed.push('transcription'); stage = 'bundle_validation';
          const bundle = extractReferenceBundle(reading, transcription, { originalBars, beatGrid: transcription.sourceBeatGrid, calibration,
            name: parsed.name, track_confidence_threshold: parsed.track_confidence_threshold });
          checkAbort();
          const latest = await this.referenceBundles.calibration(reading.sha256, reading.analyzed_range_seconds);
          if (requestSignature(calibration) !== requestSignature(latest)) throw new IntegrationError('conflict', 'reference_calibration_changed');
          return this.sandbox.sanitize({ ...this.referenceBundles.preview(bundle),
            amt_device: transcription.report.amt_device, loaded_trusted_weights: transcription.report.loaded_weights });
        } catch (error) {
          checkAbort();
          const failure = error instanceof IntegrationError ? error.code : 'reference_extraction_failed';
          return this.sandbox.sanitize({ report_kind: 'reference_bundle_preview', schema_version: 1,
            status: 'partial_failure', partial_failure: true, saved: false, completed_stages: completed,
            failed_stage: stage, error_code: failure, human_audition_required: true });
        }
      }
      const learnStyle = operation === 'learn_audio';
      let transcription: Awaited<ReturnType<TranscriptionRegistry['transcribe']>> | undefined;
      if (learnStyle && parsed.transcription_assist && parsed.transcription_assist !== 'none') {
        transcription = await this.transcriptions.transcribe(audio, reading, {
          provider: parsed.transcription_assist, source_mode: parsed.source_mode, bpm_hint: bpmHint, signal, beatGrid, snapshot, decoder: this.audioDecodeProcesses,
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
          ? await this.styles.save(learned.profile, parsed.overwrite === true, signal)
          : await this.forms.save(learned.profile, parsed.overwrite === true, signal)
        : learned.profile;
      return this.sandbox.sanitize({
        ...learned, profile, saved, schema_version: 1,
        report_kind: learnStyle ? 'audio_style_learning' : 'audio_form_learning',
        human_audition_required: true,
        sha256: reading.sha256, audio_id: reading.audio_id, reading_key: reading.reading_key,
        source_ref: reading.source_ref, analyzed_range_seconds: reading.analyzed_range_seconds,
        ...(transcription ? { transcription: transcription.report } : {}),
      });
    } catch (error) {
      if (!(error instanceof IntegrationError)) throw new IntegrationError('execution_failed', operation + '_failed');
      throw this.sanitizedError(error);
    }
  }

  // Only meter completed chat writes. A candidate must never enter the export
  // path, and a failed observation must never turn a successful edit into a retry.
  private async mixHeadroom(signal?: AbortSignal) {
    const file = this.sandbox.safeOutput('artifacts/mix-meter-' + crypto.randomUUID() + '.wav', this.sid({}));
    const cleanup = () => fs.rm(file, { force: true, maxRetries: 3 });
    const render = async (export_job_id?: string) => {
      signal?.throwIfAborted();
      await fs.mkdir(path.dirname(file), { recursive: true });
      const result = await this.adapter.call('export_wav', { path: file, export_job_id },
        this.adapter.getRevision(), cleanup, AUDIO_EXPORT_TIMEOUT_MS);
      if (!Number.isFinite(result.ebu_r128?.true_peak_dbtp)) throw Error('missing_master_peak');
      return { ...masterHeadroom(result.ebu_r128.true_peak_dbtp, result.suggested_master_trim_db),
        render_tail_mode: this.exportTailMode(result) };
    };
    try {
      return await (process.env.HME_EXPORT_CANCEL_DIR && this.adapter.supportsExportCancellation()
        ? this.mixRender(signal, render) : render());
    } finally { await cleanup(); }
  }

  private async execute(name: string, input: any, signal?: AbortSignal, binding?: Record<string, unknown>, nested = false): Promise<any> {
    try {
      if (this.adapter.inCandidate() || ['music_mix', 'music_mix_update'].includes(name) || binding?.mix_only === true ||
          name === 'music_batch' && Array.isArray(input.steps) && checkBatchSteps(input.steps))
        input = hostArguments(input, this.currentSessionId());
      if (['music_mix', 'music_mix_update', 'music_audition_render', 'music_export_artifact'].includes(name))
        this.adapter.requireMixV025(input);
      const desktopEdit = name === 'music_arrange' && input?.action === 'desktop_edit' &&
        binding?.turn_id === 'manual' && !nested && !this.adapter.inCandidate();
      const parsed = desktopEdit ? parseToolArguments(input.edit_action === 'vocal_patch' ? desktopVocalPatchToolSchemas :
        input.edit_action === 'audio_envelope' ? desktopEnvelopeToolSchemas : desktopEditToolSchemas, name, input) :
        parseToolInput(name, input);
      if (['music_mix', 'music_mix_update'].includes(name)) this.adapter.requireVocalFxV1(parsed);
      if ((parsed.pitch_bend !== undefined || parsed.action === 'pitch_bend_curve' ||
          name === 'music_inspect' && parsed.event_kind === 'pitch_bend' ||
          parsed.edit_steps?.some((step: any) => step.pitch_bend !== undefined)) &&
          !this.adapter.supportsPitchBend()) {
        throw new IntegrationError('unavailable', 'pitch_bend_unavailable');
      }
      if (this.opts.explicitCopyTargets) checkCopyScope(name, parsed);
      const mixWrite = name === 'music_batch' ? checkBatchSteps(parsed.steps, this.opts.explicitCopyTargets, this.adapter) : writesMix(name, parsed.action);
      if (name === 'music_style' && referenceActions.includes(parsed.action)) return await this.handleStyleTool(parsed, signal);
      const currentSession = this.currentSessionId();
      const lifecycle = lifecycleAction(name, parsed.action);
      if (!['create', 'open', 'reopen'].includes(lifecycle ?? '') && parsed.session_id !== undefined &&
          parsed.session_id !== currentSession) {
        // A completed close can still be replayed with its original session ID.
        if (!(lifecycle === 'close' && !currentSession && parsed.operation_id && parsed.session_id === this.closedSession)) {
          throw new IntegrationError('conflict', 'session_mismatch', false, 'refresh_session_summary_and_retry');
        }
      }

      if (currentSession !== this.operationSession) {
        this.arrangerOperations.clear();
        this.retiredOperations.clear();
        this.operationSession = currentSession;
      }
      const { operation_id, expected_revision, session_id, ...payload } = parsed;
      const tracksWrites = isWriteTool(name, parsed);
      const recovering = this.recoveryRequired && ['open', 'reopen', 'close'].includes(lifecycle ?? '');
      const scope = lifecycle === 'close' && !currentSession ? this.closedSession : currentSession;
      const key = (tracksWrites || this.adapter.inCandidate()) && operation_id ? JSON.stringify([scope, operation_id]) : undefined;
      const arrangerStage = name === 'music_arrange' && parsed.action === 'apply_arranger_stage';
      const receiptImport = name === 'music_arrange' && parsed.action === 'import_midi' ||
        name === 'music_style' && parsed.action === 'import_reference_tracks';
      const revisionBound = receiptImport || arrangerStage ||
        name === 'music_revise' ||
        ['music_mix', 'music_mix_update'].includes(name) ||
        name === 'music_arrange' && ['desktop_edit', 'adjust_velocity', 'apply_bass_preview'].includes(parsed.action);
      const identity = mixWrite || this.adapter.inCandidate() ? {
        name, scope, operation_id, expected_revision, payload,
        task_id: binding?.task_id, session_generation: binding?.session_generation,
        project_revision: binding?.project_revision ?? expected_revision ?? null,
        engine_revision: binding?.engine_revision ?? null, txn_id: binding?.txn_id ?? null,
        candidate_revision: binding?.candidate_revision ?? null,
      } : revisionBound
        ? [name, scope, expected_revision, payload]
        : [name, ['open', 'reopen'].includes(lifecycle ?? '') ? session_id : undefined, payload];
      const signature = key ? crypto.createHash('sha256').update(requestSignature(identity)).digest('hex') : '';
      const cached = key && !recovering ? this.arrangerOperations.get(key) ?? this.operationCache.get(scope)?.get(operation_id) : undefined;
      const retired = key && this.retiredOperations.get(key);
      if ((cached && cached.signature !== signature) || (retired && retired !== signature)) {
        throw new IntegrationError('conflict', arrangerStage ? 'operation_id_payload_mismatch' : 'operation_id_conflict',
          false, 'use_a_new_operation_id_for_different_arguments');
      }
      if (tracksWrites && this.recoveryRequired && !recovering && name !== 'music_batch' &&
          !(name === 'music_style' && parsed.action === 'import_reference_tracks') &&
          !(cached && 'error' in cached)) {
        throw new IntegrationError('precondition', 'RECOVERY_REQUIRED', false,
          'reopen_and_inspect_session_before_writing');
      }
      // The cache reserves the operation ID. Only live receipt reconciliation can prove an import still exists.
      if (cached && !receiptImport) {
        if ('error' in cached) throw cached.error;
        const result = structuredClone(cached.result);
        if (name === 'music_batch') this.markBatchPackReplays(parsed.steps, result.steps);
        return arrangerStage || name === 'music_sound' && parsed.action === 'pack_apply'
          ? { ...result, idempotent_replay: true }
          : result;
      }

      const remember = (entry: OperationEntry) => {
        if (!key) return;
        if (arrangerStage) {
          this.arrangerOperations.set(key, entry);
          if (this.arrangerOperations.size > MAX_ARRANGER_OPERATIONS) {
            this.arrangerOperations.delete(this.arrangerOperations.keys().next().value!);
          }
        } else {
          this.rememberOperation(scope, operation_id, entry);
        }
      };
      const initialRevision = this.adapter.getRevision();
      try {
        if (!recovering && !receiptImport && (tracksWrites || name === 'music_analyze' || name === 'music_sound' && parsed.action === 'capabilities'))
          this.adapter.checkRevision(expected_revision);
        if (retired && !receiptImport) {
          throw new IntegrationError('precondition', 'operation_receipt_evicted', false,
            'inspect_session_state_before_starting_a_new_operation');
        }
        let dispatched;
        if (recovering) {
          dispatched = await this.recoverProject(lifecycle!, session_id, parsed.project_ref);
        } else if (receiptImport && (cached || retired)) {
          dispatched = name === 'music_arrange'
            ? await this.midiImport(parsed, signal, true)
            : await this.importReferenceTracks(parsed, signal, true);
        } else {
          dispatched = await this.dispatch(name, parsed, signal, binding);
        }
        // Use the adapter revision exposed by summary, including after reopening persisted projects.
        const currentRevision = this.adapter.getRevision();
        const midiWrite = ['music_midi_edit', 'music_midi_range_replace', 'music_revise'].includes(name) ||
          name === 'music_arrange' || name === 'music_batch' && currentRevision > initialRevision;
        const desktopWrite = this.adapter.supportsDesktopEdits() && (name === 'music_mix' ||
          name === 'music_sound' && parsed.action === 'bind' || name === 'music_project' && ['save', 'set_timeline'].includes(parsed.action));
        const result = tracksWrites && (midiWrite || desktopWrite) && dispatched && typeof dispatched === 'object'
          ? { ...dispatched, revision: currentRevision } : dispatched;
        if (this.adapter.inCandidate() && result && typeof result === 'object') {
          if (result.partial_failure || result.error_code || result.protection_passed === false ||
              result.recovery_condition === 'RECOVERY_REQUIRED' ||
              ['failed', 'rejected', 'uncertain', 'partial_failure'].includes(result.status))
            throw new IntegrationError('execution_failed', 'candidate_step_failed');
          if (tracksWrites) result.staged = true;
          // Cache the revision at completion. Later edits must not change a replayed receipt.
          result.candidate_revision = this.adapter.candidateRevision();
        }
        if (mixWrite && parsed.action !== 'audio_learn_noise_profile' && !nested && name !== 'music_arrange' && binding?.turn_id !== 'manual' &&
            this.adapter.getEngineKind() === 'lite' && !this.adapter.inCandidate() && !this.candidate &&
            result && !result.partial_failure && !result.error_code) {
          Object.assign(result, await this.mixHeadroom(signal).catch(() => ({ true_peak_warning: 'measurement_unavailable' })));
        }
        const updatedSession = this.currentSessionId();
        if (lifecycle) {
          await this.clearBassPreview();
          this.lastBlueprint = undefined;
          this.groups.clear();
          this.recoveryRequired = false;
          this.closedSession = lifecycle === 'close' ? currentSession : undefined;
          if (currentSession) {
            this.setupBlueprints.delete(currentSession);
            this.roleMaps.delete(currentSession);
          }
          this.arrangerOperations.clear();
          this.operationSession = updatedSession;
        }
        if (key) {
          const settled = { signature, result: receiptImport ? undefined : structuredClone(result) };
          remember(settled);
          if (updatedSession !== currentSession && updatedSession && (lifecycle || name === 'music_batch')) {
            this.rememberOperation(updatedSession, operation_id, settled);
          }
        }
        if (lifecycle) {
          if (!recovering || updatedSession !== currentSession) this.retiredOperations.clear();
          this.recoveryReceipt = undefined;
        }
        return result;
      } catch (error) {
        const safe = this.sanitizedError(error);
        if (safe.category === 'uncertain') this.recoveryRequired = true;
        if (key && !receiptImport && (arrangerStage || this.adapter.getRevision() !== initialRevision ||
            !['invalid_input', 'precondition', 'conflict'].includes(safe.category))) {
          remember({ signature, error: safe });
        }
        throw safe;
      }
    } catch (error) {
      throw this.sanitizedError(error);
    }
  }

  private markBatchPackReplays(requests: any[], responses: any[]) {
    for (const { index, response } of responses) {
      const { toolName, args: { action, steps } } = batchStep(requests[index]);
      if (toolName === 'music_sound' && action === 'pack_apply' && response.idempotent_replay === false) {
        response.idempotent_replay = true;
      }
      if (toolName === 'music_batch' && Array.isArray(response.steps)) this.markBatchPackReplays(steps, response.steps);
    }
  }

  private projectResult(result: any, projectPath: string, sessionId?: string) {
    assertProjectSchema(result.schema_version);
    const project_ref = this.sandbox.projectRef(projectPath);
    this.referencedSessionId = sessionId;
    if (sessionId) this.sandbox.register(sessionId, projectPath);
    return {
      ...result,
      ...(sessionId ? { session_id: sessionId } : {}),
      project_ref,
      revision: this.adapter.getRevision(),
    };
  }

  private async recoverProject(action: string, sessionId?: string, projectRef?: string) {
    const currentSession = this.currentSessionId();
    const currentPath = this.adapter.getProjectPath();
    const ref = action !== 'close' && !sessionId ? projectRef : undefined;
    const projectPath = sessionId
      ? this.sandbox.sessionPath(sessionId)
      : ref
        ? this.sandbox.safeProjectRef(ref)
        : currentPath;
    if (action !== 'close' && !projectPath) {
      throw new IntegrationError('precondition', 'session_required_or_known');
    }
    const restarted = await this.adapter.restartForRecovery();
    let result: any;
    if (action === 'close') {
      if (restarted && currentSession && projectPath) await this.adapter.call('open', { path: projectPath });
      try {
        result = await this.adapter.call('close');
      } catch (error) {
        if (currentSession || !(error instanceof IntegrationError) || error.code !== 'NO_SESSION') throw error;
        result = { closed: true };
      }
      this.referencedSessionId = undefined;
    } else if (projectPath) {
      const op = restarted || !currentSession ? 'open' : 'reopen';
      result = this.projectResult(await this.adapter.call(op, { path: projectPath }), projectPath,
        ref ? `sess-${crypto.randomUUID()}` : projectPath === currentPath ? this.referencedSessionId : undefined);
      await this.adapter.call('session_summary');
    }
    await this.adapter.call('sound_catalog');
    if (this.adapter.getEngineKind() === 'lite') await this.adapter.call('sound_pack_list');
    return { ...result, recovered: true, revision: this.adapter.getRevision() };
  }

  private sanitizedError(error: unknown): IntegrationError {
    const x = sanitizeError(error);
    return new IntegrationError(x.category, redactErrorPaths(x.code), x.retryable, redactErrorPaths(x.hint),
      this.sandbox.sanitize(redactErrorData(x.details)));
  }

  errorResponse(error: unknown) {
    const x = this.sanitizedError(error);
    return {
      status: 'failed',
      error_code: x.code,
      error_category: x.category,
      retryable: x.retryable,
      recovery_hint: x.hint,
      details: x.details,
      ...(Array.isArray(x.details) && x.details[0]?.path && { field_path: x.details[0].path }),
      ...(!!x.details && typeof x.details === 'object' && 'field_path' in x.details && { field_path: x.details.field_path }),
      ...(x.details && typeof x.details === 'object' && 'note_diagnostics' in x.details
        ? { note_diagnostics: x.details.note_diagnostics } : {}),
    };
  }

  private adoptBlueprint(blueprint: StyleBlueprint): void {
    const sessionId = this.currentSessionId();
    if (sessionId) {
      this.lastBlueprint = { sessionId, revision: this.adapter.getRevision(), blueprint: structuredClone(blueprint) };
    }
  }

  private async dispatch(name: string, input: any, signal?: AbortSignal, binding?: Record<string, unknown>): Promise<any> {
    switch (name) {
      // --- V2.1 High-Cohesion Composite Tools ---
      case 'music_project':
        return await this.handleProjectTool(input);
      case 'music_inspect': {
        const view = input.view ?? 'summary';
        if (view === 'vocal_edits') return this.inspectVocalEdits(input);
        if (view === 'noise_profiles') {
          const result = await this.adapter.audioNoiseProfileQuery({ profile_id: input.profile_id }, input.expected_revision);
          return { ...result, engine_revision: result.revision, revision: this.adapter.getRevision() };
        }
        if (view === 'routing') {
          this.adapter.checkRevision(input.expected_revision);
          const { routing } = await this.adapter.call('inspect');
          return { routing, session_id: this.sid(input), revision: this.adapter.getRevision() };
        }
        if (view === 'discover') return this.sandbox.sanitize(await this.adapter.call('discover'));
        if (view === 'audio_regions') {
          this.requireDesktopEdits();
          if (!input.track_id) {
            const { tracks } = await this.adapter.call('session_summary', { include_notes: false });
            const available_track_ids = (tracks ?? []).filter((track: TrackSummary) => track.kind === 'audio')
              .map((track: TrackSummary) => track.track_id);
            throw new IntegrationError('invalid_input', 'track_id_required', true,
              'Supply track_id for audio_regions. Available audio track IDs: ' + (available_track_ids.join(', ') || 'none') + '.',
              { field_path: ['track_id'], available_track_ids });
          }
          const result = await this.inspectAudioRegions(input.track_id, input.waveform === true, input.region_id);
          const regions = input.region_id ? result.regions.filter(r => r.region_id === input.region_id) : result.regions;
          await this.includeVocalEdits([{ track_id: input.track_id, audio_regions: regions }]);
          return { ...result, regions, revision: this.adapter.getRevision() };
        }
        if (view === 'clips' && input.track_ids === undefined) {
          const clips = await this.inspectClips(input.track_id,
            input.include_notes === false || input.clip_id !== undefined, input.clip_id);
          return { ...clips, revision: this.adapter.getRevision() };
        }
        if (view === 'score_summary') {
          this.adapter.checkRevision(input.expected_revision);
          const session_id = this.sid(input);
          const { project } = await this.adapter.call('project_dump');
          const revision = this.adapter.getRevision();
          return { session_id, revision, score_summary: scoreSummary(project, revision, input) };
        }
        if (view === 'midi_events') {
          if (!this.adapter.supportsScopedInspection()) throw new IntegrationError('unavailable', 'scoped_inspection_unavailable');
          this.adapter.checkRevision(input.expected_revision);
          const track = await this.adapter.call('session_summary', { track_id: input.track_id, track_identity_only: true });
          if (track.kind !== 'midi') throw new IntegrationError('invalid_input', 'midi_track_required');
          const timeline = validateTimeline({ ...track.timeline, sample_rate: track.sample_rate });
          const hasRange = input.start_bar !== undefined || input.start_beat !== undefined;
          const range = hasRange ? rangeToSamples(timeline, input) : undefined;
          const result = await this.adapter.call('midi_query', {
            track_id: input.track_id, clip_id: input.clip_id, event_kind: input.event_kind ?? 'notes',
            offset: input.offset, limit: input.limit,
            start_beat: range?.start_beat, end_beat: range?.end_beat,
          });
          const selected = result.beat_range;
          return this.sandbox.sanitize({
            report_kind: 'midi_event_page', revision: this.adapter.getRevision(), session_id: this.sid(input),
            track_id: track.track_id, name: track.name, track_number: track.track_number, ...result,
            ...(selected ? { bar_range: {
              start_bar: barAt(timeline, selected.start), end_bar: barAt(timeline, Math.max(selected.start, selected.end - 1e-7)) + 1,
            } } : {}),
          });
        }
        if (input.track_ids !== undefined || input.include_clips) this.adapter.checkRevision(input.expected_revision);
        const state = await this.summary({
          cache_roles: binding?.mix_only !== true,
          include_automation: binding?.mix_snapshot === true,
          // The desktop mixer must preserve the entire insert chain when replacing one slot.
          include_effects: view === 'summary' && (!!binding?.task_id || this.adapter.supportsMixV022Fx() || this.supportsVocalFxV1()),
          include_notes: view === 'track_detail' || (view === 'summary' && Boolean(input.include_notes)),
          track_id: input.track_id,
          start_bar: input.start_bar,
          end_bar: input.end_bar,
          start_beat: input.start_beat,
          end_beat: input.end_beat,
        });
        if (view === 'summary') state.mix_v025_bus_auto_v1 = this.adapter.supportsMixV025();
        if (view === 'summary') state.mix_v022_fx_v1 = this.adapter.supportsMixV022Fx();
        if (view === 'summary') {
          state.audio_stream_v1 = this.supportsAudioStreamV1();
          state.audio_envelope_v1 = this.supportsAudioEnvelopeV1();
          state.vocal_edit_v1 = state.schema_version === '2.0' && this.supportsVocalEditV1();
          state.vocal_analysis_v1 = this.supportsVocalAnalysisV1();
          state.vocal_preview_v1 = this.supportsVocalPreviewV1();
          state.world_vocal_v1 = this.supportsWorldVocalV1();
          state.vocal_fx_v1 = state.schema_version === '2.0' && this.supportsVocalFxV1();
          state.vocal_export_v1 = state.schema_version === '2.0' && this.supportsVocalExportV1();
          if (state.vocal_fx_v1) {
            const result = await this.adapter.audioNoiseProfileQuery();
            if ('noise_profiles' in result) {
              const metadata: Record<string, NoiseProfileMetadata> = Object.fromEntries(
                Object.entries(result.noise_profiles).map(([id, { bins, ...profile }]) => [id, profile]),
              );
              state.noise_profiles = metadata;
            }
          }
        }
        const ids = input.track_ids === undefined ? undefined : new Set<string>(input.track_ids);
        const filtered = ids !== undefined || input.track_name !== undefined;
        const selected: SummaryTrack[] = filtered
          ? state.tracks.flatMap((track: SummaryTrack, index: number) =>
            (ids ? ids.has(track.track_id) : track.name === input.track_name)
              ? [{ ...track, track_number: index + 1 }] : [])
          : state.tracks;
        if (view === 'summary' && (state.audio_envelope_v1 || state.vocal_edit_v1)) {
          await this.includeSummaryAudioRegions(selected);
        }
        if (view === 'summary' && state.vocal_edit_v1) await this.includeVocalEdits(selected);
        if (view === 'clips' || input.include_clips) {
          const tracks = [];
          const metadataOnly = view === 'summary' || input.include_notes !== true || input.clip_id !== undefined;
          for (const track of selected) {
            const { clips } = await this.inspectClips(track.track_id, metadataOnly, view === 'clips' ? input.clip_id : undefined);
            tracks.push(view === 'clips'
              ? { track_id: track.track_id, track_name: track.name ?? track.track_id, clips }
              : { ...track, clips });
          }
          if (view === 'clips') return this.sandbox.sanitize({ session_id: state.session_id, revision: state.revision, tracks });
          state.tracks = tracks;
        } else {
          state.tracks = selected;
        }
        const result = filtered ? { ...state, match_count: selected.length } : state;
        return state.vocal_fx_v1 ? this.adapter.sanitizeVocalFxResult(result) : this.sandbox.sanitize(result);
      }
      case 'music_sound':
        return await this.handleSoundTool(input);
      case 'music_style':
        return await this.handleStyleTool(input, signal);
      case 'music_arrange':
        return await this.handleArrangeTool(input, signal, binding);
      case 'music_revise':
        if (input.action === 'vocal_patch') return this.stageVocalPatch(input, signal);
        return await this.handleSemanticRevise(input);
      case 'music_mix':
        return await this.handleMixTool(input, binding);
      case 'music_audition_render':
        if (binding?.mix_only === true && input.action === 'export_wav') {
          return this.mixRender(signal, async export_job_id => {
            const artifact = 'artifacts/mix-meter-' + export_job_id + '.wav';
            const file = this.sandbox.safeOutput(artifact, this.sid(input));
            try {
              const result = await this.dispatch('music_export_artifact', { ...input, format: 'wav', artifact, export_job_id }, signal, binding);
              // Only the desktop pre-creates this private directory. Never recreate it on
              // a late reply: cancellation may already have removed the destination.
              if (typeof input.artifact === 'string' && /^\.tmp\/mix-preview-[a-f0-9-]{36}\/mix\.wav$/.test(input.artifact)) {
                signal?.throwIfAborted();
                const target = this.sandbox.safeOutput(input.artifact, this.sid(input));
                await fs.rename(file, target);
              }
              return result;
            } finally {
              await fs.rm(file, { force: true, maxRetries: 3 });
            }
          });
        }
        return await this.handleAuditionRenderTool(input);
      case 'music_analyze': {
        const mode = input.mode ?? 'midi';
        if (mode === 'vocal_notes') return this.analyzeVocalNotes(input, signal);
        if (input.motif_pair && (mode !== 'midi' || input.track_id ||
            [input.start_beat,input.end_beat,input.start_bar,input.end_bar].some(v => v !== undefined)))
          throw new IntegrationError('invalid_input','motif_pair_requires_full_midi');
        if (mode === 'stem_audit') {
          if (binding?.mix_only === true)
            return this.mixRender(signal, export_job_id => this.runStemAudit({ ...input, export_job_id }, signal));
          const audit = await this.runStemAudit(input, signal);
          return {...audit, balance_option:balanceOption(audit)};
        }
        if (mode === 'audio') return await this.dispatch('music_analyze_audio', input);
        if (mode === 'style_profile') {
          return await this.handleStyleTool({
            ...input,
            action: 'learn_midi',
            from_current_session: input.from_current_session ?? (!input.reference_paths && !input.reference_path && !input.artifact),
          });
        }
        if (mode === 'form_audit') {
          // Strictly read MIDI facts from live session (never from export_midi)
          const sum = await this.summary({ include_notes: true });
          if (Object.keys(input.phrase_roles ?? {}).some(id => !sum.tracks.some((t: TrackSummary) => t.track_id === id))) {
            throw new IntegrationError('invalid_input', 'phrase_role_track_missing');
          }
          const adopted = this.lastBlueprint;
          const useBlueprint = !input.sections?.length && adopted && adopted.sessionId === sum.session_id &&
            adopted.sessionId === this.currentSessionId() && adopted.revision === sum.revision;
          const sections: FormAuditSectionInput[] | undefined = input.sections?.length
            ? input.sections
            : useBlueprint
              ? adopted.blueprint.sections
              : undefined;
          if (!sections || sections.length === 0) {
            throw new IntegrationError(
              'invalid_input',
              'form_audit_sections_required',
              false,
              'pass_sections_array_or_generate_a_blueprint_for_the_current_revision',
            );
          }
          let wavBuffer: Buffer | undefined;
          if (typeof input.artifact === 'string' && input.artifact.trim()) {
            const sid = this.sid(input);
            const wavPath = this.sandbox.safeArtifact(sid, input.artifact);
            wavBuffer = await fs.readFile(wavPath);
          }
          const audited = analyzeFormAudit(sum, {
            sections,
            role_map: this.roleMaps.get(sum.session_id),
            phrase_roles: input.phrase_roles,
            wavBuffer,
            export_meta: input.export_meta as FormAuditExportMeta | undefined,
            thresholds: input.thresholds as Partial<FormAuditThresholds> | undefined,
          });
          const detail_level = input.detail_level === 'standard' ? 'standard' : 'compact';
          return this.sandbox.sanitize({
            mode,
            detail_level,
            ...(detail_level === 'standard' ? audited : compactFormAudit(audited)),
            ...(useBlueprint ? { blueprint_revision: adopted.revision } : {}),
          });
        }
        const sum = await this.summary({
          include_notes: true, track_id: input.track_id,
          start_bar: input.start_bar, end_bar: input.end_bar,
          start_beat: input.start_beat, end_beat: input.end_beat,
        });
        if (Object.keys(input.phrase_roles ?? {}).some(id => !sum.tracks.some((t: TrackSummary) => t.track_id === id))) {
          throw new IntegrationError('invalid_input', 'phrase_role_track_missing');
        }
        const t = validateTimeline(sum.timeline ?? {});
        const hasSlice = input.start_bar !== undefined || input.end_bar !== undefined ||
          input.start_beat !== undefined || input.end_beat !== undefined;
        const slice = hasSlice ? rangeToSamples(t, input) : undefined;
        const setup = this.setupBlueprints.get(sum.session_id);
        const currentBlueprint = setup && setup.revision === sum.revision ? setup.blueprint : undefined;
        const explicitSections = input.sections?.length ? input.sections : undefined;
        const analyzed = analyzeMidiSummary(sum, {
          ...(slice ? { start_beat: slice.start_beat, end_beat: slice.end_beat } : {}),
          ...(explicitSections ? { sections: explicitSections } : currentBlueprint ? { sections: currentBlueprint.sections } : {}),
          role_map: this.roleMaps.get(sum.session_id),
          phrase_roles: input.phrase_roles,
        });
        if (input.motif_pair) Object.assign(analyzed, {motif_comparison:compareMotifs(sum,input.motif_pair)});
        return this.sandbox.sanitize(analyzed);
      }

      // --- Legacy v1.0 Tools (100% backward compatible with AIP-001 v1.0 & J1-J5) ---
      case 'music_discover':
        return await this.adapter.call('discover');
      case 'music_sound_catalog':
        return await this.adapter.call('sound_catalog');
      case 'music_session_summary': {
        const state = await this.summary({
          include_notes: Boolean(input.include_notes),
          track_id: input.track_id,
          start_bar: input.start_bar,
          end_bar: input.end_bar,
          start_beat: input.start_beat,
          end_beat: input.end_beat,
        });
        if (this.supportsVocalAnalysisV1()) state.vocal_analysis_v1 = true;
        if (this.supportsVocalPreviewV1()) state.vocal_preview_v1 = true;
        if (this.supportsWorldVocalV1()) state.world_vocal_v1 = true;
        if (state.schema_version === '2.0' && this.supportsVocalEditV1()) {
          state.vocal_edit_v1 = true;
          await this.includeSummaryAudioRegions(state.tracks);
          await this.includeVocalEdits(state.tracks);
        }
        return state;
      }
      case 'music_create_project': {
        const slug = (input.name ?? 'project').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 64) || 'project';
        const p = path.join(this.sandbox.root, 'projects', `${slug}-${crypto.randomUUID().slice(0, 8)}`);
        await fs.mkdir(path.dirname(p), { recursive: true });
        const r = await this.adapter.call('create', { path: p, ...(input.schema_version && { schema_version: input.schema_version }) });
        return this.projectResult(r, p);
      }
      case 'music_open_project': {
        const currentSession = this.currentSessionId();
        const currentPath = this.adapter.getProjectPath();
        const reopen = input.action === 'reopen';
        const sessionId = input.session_id ?? (reopen && !input.project_ref ? currentSession : undefined);
        const p = sessionId
          ? this.sandbox.sessionPath(sessionId)
          : input.project_ref
            ? this.sandbox.safeProjectRef(input.project_ref)
            : undefined;
        if (!p) throw new IntegrationError('precondition', 'session_required_or_known');
        const op = reopen && currentSession ? 'reopen' : 'open';
        const r = await this.adapter.call(op, { path: p });
        // Lite persists its engine session ID with the project. Ref-based opens get a fresh MCP session ID.
        const referencedSessionId = !sessionId ? `sess-${crypto.randomUUID()}`
          : p === currentPath ? this.referencedSessionId : undefined;
        return this.projectResult(r, p, referencedSessionId);
      }
      case 'music_save_verify':
        return await this.adapter.call('save', {});
      case 'music_close_project': {
        const r = await this.adapter.call('close', {});
        this.referencedSessionId = undefined;
        return r;
      }
      case 'music_set_timeline': {
        const t = validateTimeline(input);
        for (const key of ['tempo_map', 'meter_map'] as const) {
          const map = input[key] as NonNullable<typeof t[typeof key]> | undefined;
          if (map === undefined) continue;
          if (this.adapter.getEngineKind() !== 'lite' || (await this.summary()).tracks.length) {
            throw new IntegrationError('precondition', `${key}_requires_empty_lite_project`);
          }
          const first = map[0];
          if (first && (first.beat !== 0 ||
              ('bpm' in first ? first.bpm !== t.bpm : first.numerator !== t.numerator || first.denominator !== t.denominator) ||
              map.some((point, i) => i > 0 && point.beat <= map[i - 1]!.beat))) {
            throw new IntegrationError('invalid_input', `invalid_${key}`);
          }
        }
        return await this.adapter.call('timeline_set', {
          bpm: t.bpm, numerator: t.numerator, denominator: t.denominator,
          tempo_map: input.tempo_map, meter_map: input.meter_map,
        }, input.expected_revision);
      }
      case 'music_create_track': {
        const created = await this.adapter.call('track_create', { kind: input.kind ?? 'midi', name: input.name });
        return { ...created, role_hint: inferRoleFromTrack({ name: input.name, ...created }) };
      }
      case 'music_bind_sound':
        return await this.adapter.call(
          'sound_bind',
          {
            track_id: input.track_id,
            sound_id: input.sound_id,
            preset_id: input.preset_id,
            ...(input.allow_fallback !== undefined ? { allow_fallback: Boolean(input.allow_fallback) } : {}),
          },
        );
      case 'music_midi_edit': {
        const payload: any = { track_id: input.track_id };
        if (input.notes !== undefined) payload.notes = input.notes;
        if (input.cc !== undefined) payload.cc = input.cc;
        if (input.pitch_bend !== undefined) payload.pitch_bend = input.pitch_bend;
        if (input.clip_id !== undefined) payload.clip_id = input.clip_id;
        if (input.control_changes !== undefined && payload.cc === undefined) payload.cc = input.control_changes;
        const notes: Note[] = input.notes ?? [];
        const patches = notes.some(note => note.action === 'update' || note.action === 'delete');
        const target = notes.length || input.pitch_bend?.length ? await this.summary({ track_id: input.track_id, include_notes: patches }) : undefined;
        if (target) await this.validateSoundCandidates(target.tracks[0], notes);
        const previous = new Map<unknown, Note>(((target?.tracks[0]?.notes ?? []) as Note[]).map(note => [note.note_id, note]));
        let start = Infinity, end = 0, lastCc = -Infinity;
        for (const note of notes) {
          const old = note.action === 'update' || note.action === 'delete' ? previous.get(note.note_id) : undefined;
          for (const event of [old, note.action === 'delete' ? undefined : note]) {
            if (!event) continue;
            start = Math.min(start, event.start);
            end = Math.max(end, event.start + event.length);
          }
        }
        for (const event of [...(payload.cc ?? []), ...(payload.pitch_bend ?? [])]) {
          start = Math.min(start, event.beat);
          lastCc = Math.max(lastCc, event.beat);
        }
        if (!target || !Number.isFinite(start)) return await this.adapter.call('midi_edit', payload);
        const timeline = validateTimeline(target.timeline);
        const bounds = { timeline, start: 0, end: Infinity };
        if (input.clip_id && payload.pitch_bend && target.tracks[0]?.clip_count && this.adapter.supportsScopedInspection()) {
          const { clips } = await this.inspectClips(input.track_id, true, input.clip_id);
          const clip = clips.find((c: { clip_id: string }) => c.clip_id === input.clip_id);
          if (clip) Object.assign(bounds, { start: clip.start, end: clip.start + clip.length });
        }
        const start_bar = barAt(timeline, start);
        const lastBar = barAt(timeline, Math.max(start, end));
        const end_bar = Math.max(start_bar + 1, barAt(timeline, lastCc >= 0 ? lastCc : start) + 1,
          lastBar + Number(barsToBeats(timeline, lastBar) < end));
        const edited = await writeNotes([{ track_id: input.track_id, notes, clip_id: input.clip_id, bounds }],
          () => this.adapter.call('midi_edit', payload));
        return { ...edited, written_range: { start_bar, end_bar } };
      }
      case 'music_midi_range_replace': {
        const before = await this.summary({ include_notes: true, include_automation: true });
        const timeline = before.timeline ?? validateTimeline({});
        const range = rangeToSamples(timeline, input);
        const cc = input.cc ?? input.control_changes;
        const curve = input.action === 'pitch_bend_curve';
        if (curve && (input.notes !== undefined || cc !== undefined || input.pitch_bend !== undefined)) {
          throw new IntegrationError('invalid_input', 'pitch_bend_curve_requires_points_only');
        }
        const target = before.tracks.find((t: TrackSummary) => t.track_id === input.track_id) as TrackSummary | undefined;
        const curveChannel = input.channel ?? target?.sound_binding?.midi_channel ?? 0;
        const pitchBend = curve
          ? samplePitchBendCurve(range.start_beat, range.end_beat, input.pitch_bend_points, curveChannel)
          : input.pitch_bend;
        const start = pitchBend === undefined ? range.start_beat : Math.round(range.start_beat * 1920) / 1920;
        const end = pitchBend === undefined ? range.end_beat : Math.round(range.end_beat * 1920) / 1920;
        const reqBody: any = { track_id: input.track_id, start, end };
        if (input.notes !== undefined || pitchBend === undefined) reqBody.notes = input.notes ?? [];
        if (cc !== undefined) reqBody.cc = cc;
        if (pitchBend !== undefined) reqBody.pitch_bend = pitchBend;
        if (curve) reqBody.pitch_bend_channel = curveChannel;
        if (input.clip_id !== undefined) reqBody.clip_id = input.clip_id;
        await this.validateSoundCandidates(target, reqBody.notes ?? []);
        const canUndo = this.adapter.supportsUndoableMidiRange();
        if (curve && !canUndo) throw new IntegrationError('unavailable', 'undoable_range_required');
        const useUndo = (curve || input.action === 'range_replace') && canUndo;
        const clipTrack = (target?.clip_count ?? 0) > 0;
        const r = await writeNotes([{ track_id: input.track_id, notes: reqBody.notes, clip_id: input.clip_id,
          bounds: { timeline, start, end } }], async () => {
          if (!useUndo || !(pitchBend !== undefined || !clipTrack || reqBody.notes.length && cc === undefined))
            return this.adapter.call('midi_range_replace', reqBody);
          const state = await this.adapter.call('session_summary', {});
          const step = clipTrack && pitchBend === undefined ? { op: 'replace_range_notes', ...reqBody,
            notes: (reqBody.notes as Note[]).map(n => ({ ...n, channel: n.channel ?? target?.sound_binding?.midi_channel ?? 0 })),
          } : { op: 'midi_range_edit', ...reqBody };
          const edited = await this.adapter.call('desktop_edit', {
            action: 'apply', track_id: input.track_id, expected_revision: state.revision, steps: [step],
          }, input.expected_revision);
          return { ...edited.steps[0], track_id: input.track_id, undoable: true };
        });
        const after = await this.summary({ include_notes: true, include_automation: true });
        const diffs = protectionDiff({
          before,
          after,
          targetTrackId: input.track_id,
          startBeat: start,
          endBeat: end,
          artifactBefore: before.artifacts?.map((x: any) => x.artifact),
          preserveTargetCc: cc === undefined,
          preserveTargetPitchBend: pitchBend === undefined,
        });
        return {
          ...r,
          protection_diff: diffs,
          protection_passed: diffs.every((x) => x.passed),
          range: { start_beat: range.start_beat, end_beat: range.end_beat },
        };
      }
      case 'music_mix_update': {
        const lite = this.adapter.getEngineKind() === 'lite';
        if (input.effect?.effect_id === 'saturation' && !this.adapter.supportsMixBusesV1())
          throw new IntegrationError('unsupported', 'saturation_requires_lite_0_2_1');
        if (input.effect?.effect_id === 'delay' && (!lite || !this.adapter.supportsDelay())) {
          throw new IntegrationError('unsupported', 'delay_requires_lite', false, 'Use a Lite engine with delay support.');
        }
        if (input.effect?.effect_id === 'chorus' && (!lite || !this.adapter.supportsChorus())) {
          throw new IntegrationError('unsupported', 'chorus_requires_lite', false, 'Use a Lite engine with chorus support.');
        }
        const hasMix = [input.volume_db, input.input_trim_db, input.output_bus, input.pan, input.mute, input.solo].some(value => value !== undefined);
        if (input.automation && input.effect) throw new IntegrationError('invalid_input', 'automation_and_effect_require_separate_updates');
        if (lite && this.adapter.supportsMixBusesV1() && (hasMix || input.effect || input.automation)) {
          const { track_id, effect, automation } = input;
          const master = track_id === 'master' || track_id === 'master_bus';
          if (master && automation) throw new IntegrationError('invalid_input', 'invalid_automation_track', false,
            'Use music_mix update to write automation per MIDI/audio track instead.');
          const patch = {
            mix: { gain_db: input.volume_db, input_trim_db: input.input_trim_db, pan: input.pan, mute: input.mute, solo: input.solo },
            ...(effect && { effect: { action: effect.action, effect_id: effect.effect_id,
              parameters: effect.params ?? effect.parameters, bypassed: effect.bypassed,
              spatial_mode: effect.spatial_mode, slot: effect.slot, profile_id: effect.profile_id } }),
          };
          const receipt = await this.compositeMix(input, master ? { master: patch } :
            { tracks: [{ track_id, ...patch, automation, output_bus: input.output_bus }] }, binding);
          return master ? receipt.master : receipt.tracks[0];
        }
        if (input.input_trim_db !== undefined || ['comp', 'compressor'].includes(input.effect?.effect_id) &&
            input.effect.params?.blend !== undefined)
          throw new IntegrationError('unsupported', 'mix_v022_fx_v1_required');
        if (input.automation !== undefined) {
          if (!lite) throw new IntegrationError('unsupported', 'automation_requires_lite');
          if (input.effect) throw new IntegrationError('invalid_input', 'automation_and_effect_require_separate_updates');
          const state = await this.adapter.call('session_summary', { include_notes: false });
          return await this.adapter.call('mix_set', {
            track_id: input.track_id, gain_db: input.volume_db, pan: input.pan, mute: input.mute, solo: input.solo,
            automation: input.automation, expected_revision: state.revision,
          }, input.expected_revision);
        }
        if (input.output_bus !== undefined || input.effect?.slot !== undefined)
          throw new IntegrationError('unavailable', 'mix_buses_v1_required');
        const params = Object.keys(input.effect?.params ?? input.effect?.parameters ?? {});
        if (!lite && (params.length > 1 || params.some(key => ['hp_freq', 'lp_freq', 'damping', 'pre_delay_ms'].includes(key)))) {
          throw new IntegrationError('unsupported', 'effect_params_require_lite', false, 'Use Lite for multiple effect parameters or for hp_freq, lp_freq, damping, and pre_delay_ms.');
        }
        if (hasMix && input.effect) throw new IntegrationError('unavailable', 'mix_buses_v1_required');
        let r: any;
        if (input.volume_db !== undefined || input.pan !== undefined || input.mute !== undefined || input.solo !== undefined) {
          r = await this.adapter.call(
            'mix_set',
            { track_id: input.track_id, gain_db: input.volume_db, pan: input.pan, mute: input.mute, solo: input.solo },
            input.expected_revision,
          );
        }
        if (input.effect) {
          const e = input.effect;
          const op = e.action === 'remove' ? 'effect_remove' : e.action === 'set' ? 'effect_set' : 'effect_attach';
          r = await this.adapter.call(
            op,
            {
              track_id: input.track_id,
              effect_id: lite && e.effect_id === 'comp' ? 'compressor' : e.effect_id,
              ...(e.action === 'remove' ? {} : lite
                ? { parameters: e.params ?? e.parameters, spatial_mode: e.spatial_mode, bypassed: e.bypassed, profile_id: e.profile_id }
                : {
                  parameter: e.params ? Object.keys(e.params)[0] : undefined,
                  value: e.params ? Object.values(e.params)[0] : undefined,
                }),
            },
          );
        }
        return r ?? {};
      }
      case 'music_export_artifact': {
        const sid = this.sid(input);
        const art = input.artifact ?? 'artifacts/export.wav';
        const full = this.sandbox.safeOutput(art, sid);
        await fs.mkdir(path.dirname(full), { recursive: true });
        const sum = await this.summary({ include_notes: false, cache_roles: binding?.mix_only !== true });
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
        const nativeWindow = input.format === 'wav' && !hasRange && this.adapter.getEngineKind() === 'lite';
        if (input.action === 'render_wav' || nativeWindow ||
            input.format === 'wav' && (input.start_samples !== undefined || input.end_samples !== undefined)) {
          Object.assign(body, await this.renderWindow(input));
        } else if (input.format === 'midi' && hasRange) {
          if (!this.adapter.supportsMidiRange()) throw new IntegrationError('unavailable', 'midi_range_export_unavailable');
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
        const r = await this.adapter.call(op, body, input.expected_revision ?? sum.revision,
          temporary ? () => fs.rm(full, { force: true }) : undefined,
          temporary ? AUDIO_EXPORT_TIMEOUT_MS : input.export_job_id ? 960_000 : op === 'export_midi' ? undefined : AUDIO_EXPORT_TIMEOUT_MS);
        const headroom = input.format === 'wav' ? masterHeadroom(r.ebu_r128?.true_peak_dbtp, r.suggested_master_trim_db) : {};
        if (temporary) return { ...headroom, revision: sum.revision, engine: renderMeters(r), render_tail_mode: this.exportTailMode(r) };
        if (op === 'export_midi') {
          const raw = await fs.readFile(full);
          const result = this.sandbox.sanitize({
            artifact: art,
            bytes: raw.length,
            sha256: crypto.createHash('sha256').update(raw).digest('hex'),
            engine: r,
          });
          return { ...result, revision: sum.revision, workspace_artifact: this.sandbox.workspaceRelative(full) };
        }
        if (input.project_snapshot) {
          if (op !== 'export_wav' || !input.export_job_id || art !== `.tmp/export-${input.export_job_id}/mix.wav` ||
              input.track_ids || !process.env.HME_EXPORT_CANCEL_DIR)
            throw new IntegrationError('invalid_input', 'invalid_snapshot_export');
          // The engine creates a sibling without switching sessions. Keep the
          // original project (including private media references) inside this job.
          const { snapshot_id } = await this.adapter.call('snapshot', {}, sum.revision);
          // state::unique emits PID and nanoseconds, plus a counter in newer engines.
          if (typeof snapshot_id !== 'string' || !/^snapshot-[0-9]+-[0-9]+(?:-[0-9]+)?$/.test(snapshot_id))
            throw new IntegrationError('invalid_input', 'invalid_snapshot_id');
          const source = this.sandbox.sessionPath(sid) + '.' + snapshot_id;
          try {
            await fs.rename(source, path.join(path.dirname(full), 'snapshot'));
          } finally {
            await fs.rm(source, { recursive: true, force: true });
            await fs.rm(path.join(path.dirname(source), '.' + path.basename(source) + '.headless_engine.lock'), { force: true });
          }
        }
        const meta = await this.sandbox.metadata(sid, art);
        return {
          artifact: art,
          workspace_artifact: this.sandbox.workspaceRelative(full),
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
      case 'music_audition': {
        const op = input.action ?? input.transport ?? 'play';
        try {
          if (op === 'status') {
            const r = await this.adapter.call('transport_get', {});
            const isJack = typeof r?.backend === 'string' && /jack/i.test(r.backend);
            return { availability: isJack ? 'available' : 'unavailable', ...r };
          }
          if (op === 'seek') {
            let position_samples = input.position_samples;
            if (position_samples === undefined) {
              if (input.start_seconds !== undefined || input.start_beat !== undefined || input.start_bar !== undefined) {
                const sum = await this.summary({ include_notes: false });
                const t = validateTimeline(sum.timeline ?? {});
                position_samples =
                  input.start_seconds !== undefined ? secondsToSamples(input.start_seconds, t.sample_rate) :
                  input.start_beat !== undefined ? beatsToSamples(t, input.start_beat) : barsToSamples(t, input.start_bar);
              } else position_samples = input.position ?? 0;
            }
            const r = await this.adapter.call('seek', { position_samples });
            return { availability: 'available', ...r };
          }
          if (op === 'loop') {
            const enabled = input.enabled ?? input.loop ?? true;
            if (!enabled) {
              const r = await this.adapter.call('loop', { enabled: false });
              return { availability: 'available', ...r, loop: { enabled: false } };
            }
            let start_samples = input.start_samples;
            let end_samples = input.end_samples;
            if (start_samples === undefined || end_samples === undefined) {
              const sum = await this.summary({ include_notes: false });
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
            const r = await this.adapter.call('loop', { enabled: true, start_samples, end_samples });
            return { availability: 'available', ...r, loop: { enabled: true, start_samples, end_samples } };
          }
          const r = await this.adapter.call(op === 'play' ? 'play' : op, {});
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
      case 'music_analyze_audio': {
        const sid = this.sid(input);
        const full = this.sandbox.safeArtifact(sid, input.artifact);
        const buf = await fs.readFile(full);
        const analyzed = analyzeWavBuffer(buf, {
          silenceThresholdDb: input.silence_threshold_db,
          minSilenceSeconds: input.min_silence_seconds,
          clipThreshold: input.clip_threshold,
        });
        return this.sandbox.sanitize({ artifact: input.artifact, ...analyzed });
      }
      case 'music_analyze_midi': {
        const sum = await this.summary({
          include_notes: true,
          track_id: input.track_id,
          start_bar: input.start_bar,
          end_bar: input.end_bar,
          start_beat: input.start_beat,
          end_beat: input.end_beat,
        });
        const t = validateTimeline(sum.timeline ?? {});
        const hasSlice =
          input.start_bar !== undefined ||
          input.end_bar !== undefined ||
          input.start_beat !== undefined ||
          input.end_beat !== undefined;
        const slice = hasSlice ? rangeToSamples(t, input) : undefined;
        const analyzed = analyzeMidiSummary(sum, slice ? { start_beat: slice.start_beat, end_beat: slice.end_beat } : {});
        return this.sandbox.sanitize(analyzed);
      }
      case 'music_batch': {
        const steps = [];
        let latest: ReturnType<typeof scoreSummary> | undefined;
        const failedStepIndexes: number[] = [];
        const completedStepIndexes: number[] = [];
        let appliedPack = false;
        let cancelled = false;
        for (const [index, st] of input.steps.entries()) {
          if (signal?.aborted) {
            cancelled = true;
            failedStepIndexes.push(index);
            steps.push({ index, response: { status: 'rejected', error_code: 'turn_cancelled', retryable: false } });
            break;
          }
          const { toolName, args } = batchStep(st);
          try {
            const response = await this.execute(toolName, args, signal, binding, true);
            if (response?.score_summary) {
              const { score_summary, ...rest } = response;
              if (!latest || score_summary.revision >= latest.revision) latest = score_summary;
              const { revision, window, offset, next_page, carry_unknown, omitted_count } = score_summary;
              steps.push({ index, response: { ...rest, score_ref: { revision, window, offset, next_page, carry_unknown, omitted_count } } });
            } else steps.push({ index, response });
            if (response?.partial_failure) failedStepIndexes.push(index);
            else completedStepIndexes.push(index);
            if ((toolName === 'music_sound' && args.action === 'pack_apply') ||
                (toolName === 'music_batch' && typeof response.revision === 'number')) appliedPack = true;
          } catch (error) {
            const response = this.errorResponse(error);
            const details = response.details as { rollback_status?: string } | undefined;
            steps.push({ index, response: { ...response, ...(details?.rollback_status ? { rollback_status: details.rollback_status } : {}) } });
            failedStepIndexes.push(index);
          }
          if (failedStepIndexes.length && this.adapter.inCandidate()) {
            const failed = steps.at(-1)!.response;
            throw new IntegrationError('execution_failed', 'candidate_step_failed', false, undefined,
              { ...batchFailure(index, failed), ...(failed.note_diagnostics && { note_diagnostics: failed.note_diagnostics }) });
          }
          if (failedStepIndexes.length && input.stop_on_error) break;
        }
        const partialFailure = failedStepIndexes.length > 0;
        return {
          ...(latest && { score_summary: latest }),
          stop_on_error: cancelled || input.stop_on_error,
          partial_failure: partialFailure,
          steps,
          ...(appliedPack ? { revision: this.adapter.getRevision() } : {}),
          ...(partialFailure ? {
            ...(cancelled || input.stop_on_error ? { status: 'failed' } : {}),
            error_category: 'partial_failure',
            ...batchFailure(failedStepIndexes[0]!, steps[failedStepIndexes[0]!]!.response),
            failed_step_indexes: failedStepIndexes,
            completed_step_indexes: completedStepIndexes,
            recovery_hint: 'review_completed_steps_and_resume_from_the_failed_step',
          } : {}),
        };
      }
      default:
        throw new IntegrationError('invalid_input', 'unknown_tool');
    }
  }
}

const legacyToolSchemas: Record<string, z.ZodTypeAny> = {
  music_discover: z.object({}),
  music_sound_catalog: z.object({}),
  music_session_summary: z.object({
    include_notes: z.boolean().optional(),
    track_id: id.optional(),
    start_bar: z.number().min(0).optional(),
    end_bar: z.number().positive().optional(),
    start_beat: z.number().min(0).optional(),
    end_beat: z.number().positive().optional(),
  }),
  music_create_project: z.object({ ...base, name: z.string().optional() }),
  music_open_project: z.object({ ...base, project_ref: z.string().min(1).optional() }),
  music_save_verify: z.object({ ...base }),
  music_close_project: z.object({ ...base }),
  music_set_timeline: z.object({ ...base, bpm: z.number(), numerator: z.number().int(), denominator: z.number().int(), tempo_map: tempoMap, meter_map: meterMap }),
  music_create_track: z.object({ ...base, kind: z.enum(['midi', 'audio']).default('midi'), name: z.string().optional() }),
  music_bind_sound: z.object({
    ...base,
    track_id: id,
    sound_id: id,
    preset_id: id.optional(),
    allow_fallback: z.boolean().optional(),
  }),
  music_midi_edit: z.object({
    ...base,
    track_id: id,
    notes: z.array(note).optional(),
    cc: z.array(ccEvent).optional(),
    control_changes: z.array(ccEvent).optional(),
    pitch_bend: pitchBendEvents,
    clip_id: id.optional(),
  }),
  music_midi_range_replace: z.object({
    ...base,
    track_id: id,
    notes: z.array(note).default([]),
    cc: z.array(ccEvent).optional(),
    control_changes: z.array(ccEvent).optional(),
    pitch_bend: pitchBendEvents,
    clip_id: id.optional(),
    ...rangeFields,
  }),
  music_mix_update: z.object({ ...base, ...updateFields, action: z.literal('update').optional() }).strict(),
  music_export_artifact: z.object({
    ...base,
    artifact: z.string(),
    format: z.enum(['wav', 'stem', 'midi']).default('wav'),
    master_trim_db: masterTrim,
    track_id: id.optional(),
    ...rangeFields,
  }),
  music_audition: z.object({
    ...base,
    action: z.enum(['play', 'pause', 'stop', 'seek', 'loop', 'status']).default('play'),
    position: z.number().nonnegative().optional(),
    position_samples: z.number().nonnegative().optional(),
    enabled: z.boolean().optional(),
    loop: z.boolean().optional(),
    start_samples: z.number().nonnegative().optional(),
    end_samples: z.number().positive().optional(),
    ...rangeFields,
  }),
  music_analyze_audio: z.object({
    ...base,
    artifact: z.string().min(1),
    silence_threshold_db: z.number().optional(),
    min_silence_seconds: z.number().positive().optional(),
    clip_threshold: z.number().positive().max(1).optional(),
  }),
  music_analyze_midi: z.object({
    ...base,
    track_id: id.optional(),
    start_bar: z.number().min(0).optional(),
    end_bar: z.number().positive().optional(),
    start_beat: z.number().min(0).optional(),
    end_beat: z.number().positive().optional(),
  }),
  music_batch: z.object({
    ...base,
    steps: z.array(z.object({ name: z.string().optional(), op: z.string().optional(), tool: z.string().optional() }).passthrough()),
    stop_on_error: z.boolean().default(true),
  }),
};

const publicDesktopEditStep = z.object({
  op: z.enum(publicDesktopEditOps),
  destination_track_id:id.optional(),index:z.number().int().nonnegative().optional(),clip_id:id.optional(), name:z.string().max(512).optional(), region_id:id.optional(),
  start:z.number().finite().nonnegative().optional(),length:z.number().finite().positive().optional(),
  source_offset:z.number().finite().nonnegative().optional(),
  position_samples:z.number().int().nonnegative().optional(),offset_samples:z.number().int().nonnegative().optional(),
  length_samples:z.number().int().positive().optional(),
  notes:z.array(z.record(z.unknown())).max(8192).optional(),cc:z.array(ccEvent).max(8192).optional(),pitch_bend:pitchBendEvents,
}).strict();

const v2CompositeToolSchemas = {
  music_project: z.object({
    ...base,
    action: z.enum([
      'create',
      'open',
      'reopen',
      'save',
      'close',
      'set_timeline',
      'rename',
      'checkpoint_save',
      'checkpoint_list',
      'checkpoint_restore',
      'cherry_pick',
    ]),
    name: z.string().optional(),
    project: z.object({ name: z.string().min(1).max(256).refine(s => !!s.trim() && !/[\p{Cc}]/u.test(s)) }).strict().optional(),
    schema_version: z.enum(['1.0', '2.0']).optional(),
    project_ref: z.string().min(1).optional(),
    bpm: z.number().optional(),
    numerator: z.number().int().optional(),
    denominator: z.number().int().optional(),
    tempo_map: tempoMap.describe('Empty Lite only. Omit to preserve, use [] to clear, or pass a replacement map.'),
    meter_map: meterMap.describe('Empty Lite only. Omit to preserve, use [] to clear, or pass a replacement map.'),
    checkpoint_id: z.string().optional(),
    rearrangement_only: z.boolean().optional(),
    full_project: z.boolean().optional(),
    label: z.string().optional(),
    track_id: id.optional(),
    source_track_id: id.optional(),
    source_track_name: z.string().optional(),
    ...rangeFields,
  }),
  music_inspect: z.object({
    ...base,
    waveform:z.boolean().optional(),
    view: z.enum(['discover', 'summary', 'routing', 'track_detail','clips','audio_regions','midi_events','score_summary',
      'noise_profiles', 'vocal_edits']).default('summary'),
    profile_id: z.string().regex(noiseProfileIdPattern).describe(
      'With the noise_profiles view, return one profile. Omit to query all profiles.',
    ).optional(),
    include_notes: z.boolean().optional(),
    include_clips: z.boolean().describe('Summary only. Include clip IDs and geometry in each track row. Defaults to false.').optional(),
    track_id: id.describe('Required for the audio_regions view. Use the ID of an audio track.').optional(),
    track_ids: z.array(id).min(1).describe('Summary, score_summary or clips. Select tracks in project order. Mutually exclusive with track_id and track_name.').optional(),
    track_name: z.string().min(1).max(256).optional(),
    clip_id: id.max(128).optional(),
    region_id: id.max(128).optional(),
    event_kind: z.enum(['notes', 'cc', 'pitch_bend']).optional(),
    offset: z.number().int().nonnegative().max(0xffffffff).optional(),
    limit: z.number().int().min(1).max(128).optional(),
    start_bar: z.number().min(0).optional(),
    end_bar: z.number().positive().optional(),
    start_beat: z.number().min(0).optional(),
    end_beat: z.number().positive().optional(),
  }),
  music_sound: z.object({
    ...base,
    action: z.enum([
      'catalog', 'search', 'register', 'update', 'remove', 'scan', 'validate', 'bind', 'preview', 'calibrate', 'capabilities',
      'pack_import', 'pack_list', 'pack_get', 'pack_apply', 'pack_export', 'pack_delete',
    ]),
    start_bar: z.number().int().nonnegative().optional(),
    end_bar: z.number().int().positive().optional(),
    probes: z.array(z.object({
      pitch: z.number().int().min(0).max(127),
      velocity: z.number().int().min(1).max(127),
    })).max(16).optional(),
    pack_id: id.optional(),
    track_role_map: z.record(id, id).optional(),
    apply_default_mix: z.boolean().optional(),
    allow_automation: z.boolean().optional(),
    allow_external_paths: z.boolean().optional(),
    ...soundboxPolicyFields,
    target_rms_dbfs: z.number().finite().min(-120).max(0).optional(),
    track_ids: z.array(id).optional(),
    sound_id: z.string().optional(),
    name: z.string().optional(),
    format: z.string().describe('Sound format such as sf2, wavkit, or sfz.').optional(),
    path: z.string().optional(),
    dir: z.string().optional(),
    plugin_uri: z.string().optional(),
    category: z.string().optional(),
    license: z.string().optional(),
    fallback_sound_id: z.string().optional(),
    tags: z.array(z.string()).optional(),
    presets: z.array(z.record(z.unknown())).optional(),
    overwrite: z.boolean().optional(),
    scan_lv2: z.boolean().optional(),
    auto_register: z.boolean().optional(),
    track_id: id.optional(),
    preset_id: z.string().optional(),
    allow_fallback: z.boolean().optional(),
    artifact: z.string().optional(),
    duration_seconds: z.number().min(0.25).max(10).optional(),
    query: z.string().optional(),
    tag: z.string().optional(),
    available_only: z.boolean().optional(),
    display_name: z.string().trim().min(1).max(160).optional(),
    resource_digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    offset: z.number().int().nonnegative().max(0xffffffff).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    preset_offset: z.number().int().nonnegative().max(0xffffffff).optional(),
    preset_limit: z.number().int().min(1).max(200).optional(),
  }),
  music_style: z.object({
    ...base,
    action: z.enum([
      'list',
      'get',
      'learn_midi',
      'save',
      'update',
      'delete',
      'blend',
      'blueprint',
      'seam_list',
      'arranger_list',
      'arranger_get',
      'arranger_delete',
      'learn_arranger',
      'form_list',
      'form_get',
      'form_save',
      'form_update',
      'form_delete',
      'learn_form',
      ...audioLearningActions,
      'save_reference_bundle', 'list_reference_bundles', 'get_reference_bundle', 'invalidate_reference_bundles', 'suggest_reference_packs', 'export_reference_fact_draft', 'import_reference_tracks',
    ]),
    style_recipe: styleRecipeSchema.optional(),
    bundle_id: z.string().optional(),
    include_harmony_sources: z.boolean().optional(),
    reference_import: referenceTrackImportSchema.optional(),
    staged_ref: z.string().regex(stagedMidiRef).optional(),
    midi_overrides: midiOverridesSchema.optional(),
    preview_id: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    calibration: referenceCalibrationSchema.optional(),
    source_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    analyzed_range_seconds: z.object({ start: z.number().nonnegative(), end: z.number().positive() }).strict().optional(),
    track_confidence_threshold: z.number().min(0).max(1).optional(),
    source_mode: sourceModeSchema.optional(),
    provider: z.enum(['auto', 'deterministic_draft', 'basic_pitch_onnx', 'demucs_basic_pitch']).optional(),
    pack_candidates: z.array(referencePackMetadataSchema).max(128).optional(),
    style_id: z.string().optional(),
    form_id: z.string().optional(),
    name: z.string().optional(),
    tag: z.string().optional(),
    tags: z.array(z.string()).optional(),
    source: z.enum(STYLE_SOURCES).optional(),
    reference_path: z.string().optional(),
    reference_paths: z.array(z.string()).optional(),
    expected_midi_sha256: z.string().length(64).regex(/^[0-9a-f]+$/i).optional(),
    ...audioAnalysisFields,
    start_seconds: rangeFields.start_seconds,
    end_seconds: rangeFields.end_seconds,
    overrides: audioLearningOverridesSchema.optional(),
    artifact: z.string().optional(),
    from_current_session: z.boolean().optional(),
    save: z.boolean().optional(),
    save_as: z.string().optional(),
    overwrite: z.boolean().optional(),
    profile: z.record(z.unknown()).optional(),
    patch: z.record(z.unknown()).optional(),
    form_profile: z.record(z.unknown()).optional(),
    form_patch: z.record(z.unknown()).optional(),
    arranger_id: id.optional(),
    meter: arrangerMeterSchema.optional(),
    section_overrides: z.record(z.record(z.unknown())).optional(),
    min_confidence: z.number().min(0).max(1).optional(),
    allow_low_confidence_save: z.boolean().optional(),
    transcription_assist: z.enum(['none', 'auto', 'basic_pitch_onnx', 'demucs_basic_pitch']).optional(),
    role_overrides: z.record(z.enum(ARRANGER_TRACK_ROLES)).optional(),
    style_a: z.string().optional(),
    style_b: z.string().optional(),
    weight_a: z.number().min(0.05).max(0.95).optional(),
    new_style_id: z.string().optional(),
    total_bars: z.number().int().min(8).max(256).optional(),
    key: z.string().optional(),
    bpm: z.number().optional(),
    roles: z.array(z.string()).optional(),
    ...arrangementPreferenceFields,
  }),
  music_arrange: z.object({
    ...base,
    action: z.enum([
      'create_track',
      'edit_midi', 'desktop_edit','adjust_velocity','import_audio','preview_midi','import_midi','preview_bass_range','apply_bass_preview','discard_bass_preview',
      'expand_chords',
      'setup_from_blueprint',
      'copy_section',
      'apply_arranger_stage',
      'rearrange_with_style',
      'apply_transition',
    ]),
    staged_ref: z.string().regex(stagedMidiRef).optional(),
    source_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    preview_id: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    import_id: z.string().regex(stagedMidiRef).optional(),
    track_indexes: z.array(z.number().int().nonnegative()).min(1).max(64)
      .refine(indexes => new Set(indexes).size === indexes.length).optional(),
    timeline_policy: z.enum(['keep', 'apply']).optional(),
    trim_leading_silence: z.boolean().optional(),
    media_ref:z.string().optional(),position_samples:z.number().int().nonnegative().optional(),
    velocity_delta: z.number().int().min(-126).max(126).optional(),
    candidate_id: z.string().uuid().optional(),
    reference_harmony: referenceHarmonySchema.optional(),
    group_id: id.optional(),
    edit_action:z.enum(['apply','undo','redo']).optional(),
    edit_steps:z.array(publicDesktopEditStep).max(128).optional(),
    kind: z
      .enum([
        'midi',
        'audio',
        'drum_fill',
        'mute_drop',
        'cc11_swell',
        'cc11_fade',
        'turnaround_bass',
        'cymbal_crash',
      ])
      .optional(),
    name: z.string().optional(),
    track_id: id.optional(),
    lead_context_track_ids: z.array(id).max(64).optional(),
    track_ids: z.array(id).optional(),
    exclude_roles: z.array(z.string().trim().min(1)).optional(),
    stage: z.enum(['accompaniment', 'glue']).optional(),
    section_id: id.optional(),
    notes: z.array(note).optional(),
    cc: z.array(ccEvent).optional(),
    control_changes: z.array(ccEvent).optional(),
    pitch_bend: pitchBendEvents,
    clip_id: id.optional(),
    chords: z.array(z.string()).optional(),
    channel: z.number().int().min(0).max(15).optional(),
    beats_per_chord: z.number().positive().optional(),
    pattern: z.enum(['block', 'arpeggio', 'syncopated']).optional(),
    min_pitch: z.number().int().min(0).max(127).optional(),
    max_pitch: z.number().int().min(0).max(127).optional(),
    velocity: z.number().int().min(1).max(127).optional(),
    style_id: z.string().optional(),
    form_id: z.string().optional(),
    arranger_id: id.optional(),
    ...arrangementPreferenceFields,
    meter: arrangerMeterSchema.optional(),
    section_overrides: z.record(z.record(z.unknown())).optional(),
    total_bars: z.number().int().min(8).max(256).optional(),
    key: z.string().optional(),
    bpm: z.number().optional(),
    roles: z.array(z.string()).optional(),
    apply_soundbox_mix: z.boolean().optional(),
    calibrate_band: z.boolean().optional(),
    allow_master: z.boolean().optional(),
    allow_effects: z.boolean().optional(),
    allow_automation: z.boolean().optional(),
    soundbox_mix_profile: z.enum(['v31_basic', 'v32_glued']).optional(),
    style_recipe: styleRecipeSchema.optional(),
    source_skeleton: recipeSkeletonSchema.optional(),
    skeleton_confirmed: z.literal(true).optional(),
    allow_lead_swing: z.boolean().optional(),
    balance_from_bundle_id: id.optional(),
    src_start_bar: z.number().min(0).optional(),
    src_end_bar: z.number().positive().optional(),
    dst_start_bar: z.number().min(0).optional(),
    include_cc: z.boolean().optional(),
    replace_target: z.boolean().optional(),
    overhang_policy: z.enum(['clip', 'drop', 'reject']).optional(),
    close_sustain_cc64: z.boolean().optional(),
    transpose_semitones: z.number().int().min(-36).max(36).optional(),
    velocity_scale: z.number().min(0.2).max(2.0).optional(),
    density_scale: z.number().min(0.25).max(1.0).optional(),
    double_octave_roles: z.array(z.string()).optional(),
    boundary_bar: z.number().min(0).optional(),
    transition_bars: z.number().min(0.5).max(2).optional(),
    target_root_pitch: z.number().int().min(24).max(72).optional(),
    seed: z.number().int().optional(),
    transition_id: z.string().optional(),
    ...rangeFields,
  }),
  music_revise: z.object({
    ...base,
    start_sec: rangeFields.start_seconds,
    end_sec: rangeFields.end_seconds,
    session_id: reviseId.optional(),
    operation_id: reviseId.optional(),
    action: z.enum([
      'vocal_patch',
      'range_replace',
      'pitch_bend_curve',
      'connect_phrase',
      'humanize',
      ...performanceActions,
      'swing',
      'transpose',
      'reharmonize',
      'demud',
      'double_octave',
      'cc_envelope',
    ]),
    track_id: reviseId,
    ...vocalReviseFields,
    region_id: vocalReviseFields.region_id.optional(),
    patch: vocalReviseFields.patch.optional(),
    notes: z.array(note.extend({
      pitch: z.number().int().min(0).max(127), velocity: z.number().int().min(1).max(127),
      start: z.number().finite().nonnegative(), length: z.number().finite().positive(),
    }).strict()).optional(),
    cc: z.array(ccEvent.strict()).optional(),
    control_changes: z.array(ccEvent.strict()).optional(),
    pitch_bend: pitchBendEvents,
    clip_id: reviseId.optional(),
    pitch_bend_points: pitchBendPoints.optional(),
    channel: z.number().int().min(0).max(15).optional(),
    breath_after: z.array(z.number().finite().nonnegative()).max(128).optional(),
    direction: z.enum(['down', 'up', 'alternate']).optional(),
    spread_beats: z.number().min(0).max(1).optional(),
    spread_ms: z.number().min(0).max(500).optional(),
    velocity_taper: z.number().min(0).max(1).optional(),
    shape: z.enum(envelopeShapes).optional(),
    start_velocity: z.number().int().min(1).max(127).optional(),
    end_velocity: z.number().int().min(1).max(127).optional(),
    shift_beats: z.number().min(-1).max(1).optional(),
    shift_ms: z.number().min(-500).max(500).optional(),
    pitches: z.array(z.number().int().min(0).max(127)).max(128).optional(),
    shared_pocket: z.boolean().optional(),
    timing_jitter_beats: z.number().min(0).max(maxTimingJitter).optional(),
    velocity_jitter: z.number().min(0).max(maxVelocityJitter).optional(),
    strum_beats: z.number().min(0).max(0.08).optional(),
    seed: z.number().int().optional(),
    swing_ratio: z.number().min(0).max(maxSwingRatio).optional().describe(`Default ${defaultSwingRatio}`),
    grid_beats: z.number().finite().positive().optional(),
    semitones: z.number().int().min(-36).max(36).optional(),
    min_pitch: z.number().int().min(0).max(127).optional(),
    max_pitch: z.number().int().min(0).max(127).optional(),
    skip_drums: z.boolean().optional(),
    min_mud_pitch: z.number().int().min(0).max(127).optional(),
    lift_semitones: z.number().int().min(1).max(24).optional(),
    octave_shift: z.number().int().min(-24).max(24).optional(),
    velocity_scale: z.number().min(0.2).max(1.2).optional(),
    chords: z.array(z.string().min(1)).min(1).optional(),
    beats_per_chord: z.number().finite().positive().optional(),
    pattern: z.enum(['block', 'arpeggio', 'syncopated']).optional(),
    velocity: z.number().int().min(1).max(127).optional(),
    controller: z.number().int().min(0).max(127).optional(),
    start_value: z.number().int().min(0).max(127).optional(),
    end_value: z.number().int().min(0).max(127).optional(),
    curve: z.enum(['linear', 'crescendo', 'decrescendo', 'swell']).optional(),
    step_beats: z.number().finite().positive().optional().describe(
      'CC grid spacing in beats, 2..128 points in [start,end). Last point receives the final linear value. Use steps for a count instead.'),
    steps: z.number().int().min(2).max(128).optional(),
    ...rangeFields,
  }).strict(),
  music_mix: z.object({ ...base, ...mixFields }).strict(),
  music_audition_render: z.object({
    ...base,
    action: z.enum(['audition', 'preview_vocal', 'export_wav', 'render_wav', 'render_bundle', 'export_stem', 'export_all_stems', 'export_midi']),
    bypass_vocal_edit: z.boolean().optional(),
    master_trim_db: masterTrim,
    tail_seconds: z.number().finite().min(0).max(60).optional(),
    deliverables: vocalBundleFields.deliverables.optional().describe(
      'For Schema 2.0 with vocal_export_v1, render a full-song bundle into a new directory.'),
    vocal_track_ids: vocalBundleFields.vocal_track_ids.optional().describe(
      'Explicit project tracks for the vocal forms. Required when requesting anything beyond master.'),
    source_track_ids: targetIds.refine(ids => ids.length > 0).optional(),
    output_targets: z.object({ track_ids: targetIds.optional(), group_ids: targetIds.optional() }).strict().optional(),
    transport_action: z.enum(['play', 'pause', 'stop', 'seek', 'loop', 'status']).optional(),
    position: z.number().nonnegative().optional(),
    position_samples: z.number().nonnegative().optional(),
    enabled: z.boolean().optional(),
    loop: z.boolean().optional(),
    start_samples: z.number().nonnegative().optional(),
    end_samples: z.number().positive().optional(),
    artifact: z.string().optional(),
    directory: z.string().optional(),
    out_dir: z.string().optional(),
    track_id: id.optional(),
    track_ids: z.union([targetIds, z.literal('all')]).optional(),
    export_job_id: z.string().uuid().optional(),
    project_snapshot: z.literal(true).optional(),
    ...rangeFields,
  }),
  music_analyze: z.object({
    ...base,
    mode: z.enum(['audio', ...audioModes, 'midi', 'style_profile', 'form_audit', 'stem_audit', 'vocal_notes']).default('midi'),
    ...vocalNotesFields,
    region_id: vocalNotesFields.region_id.optional(),
    ...soundboxPolicyFields,
    track_ids: z.array(id).optional(),
    section_id: id.optional(),
    artifact: z.string().optional(),
    motif_pair: z.array(z.object({ track_id:id, start_bar:z.number().int().nonnegative(),
      end_bar:z.number().int().positive() }).strict()).length(2).optional(),
    phrase_roles: z.record(id, z.enum(['lead', 'response', 'harmony', 'bass', 'rhythm', 'unassigned'])).optional(),
    track_id: id.optional(),
    silence_threshold_db: z.number().optional(),
    min_silence_seconds: z.number().positive().optional(),
    clip_threshold: z.number().positive().max(1).optional(),
    reference_path: z.string().optional(),
    reference_paths: z.array(z.string()).optional(),
    ...audioAnalysisFields,
    source_mode: sourceModeSchema.optional(),
    provider: z.enum(['auto', 'deterministic_draft', 'basic_pitch_onnx', 'demucs_basic_pitch']).optional(),
    list_providers_only: z.boolean().optional(),
    project_import: z.object({
      expected_revision: z.number().int().nonnegative(),
      import_id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
      insert_beat: z.number().finite().nonnegative().default(0),
      use_tempo_map: z.boolean().optional().describe('Apply a compressed source tempo map only when the Lite project is empty.'),
    }).strict().optional(),
    output_artifact: id.optional(),
    overwrite: z.boolean().optional(),
    detail_level: z.enum(['compact', 'standard']).describe('Form audit defaults to compact. Use standard for full evidence.').optional(),
    from_current_session: z.boolean().optional(),
    save_as: z.string().optional(),
    sections: z
      .array(
        z.object({
          id: z.string().optional(),
          section_id: z.string().min(1).optional(),
          name: z.string().min(1).optional(),
          role: z.string().optional(),
          start_bar: z.number().min(0),
          end_bar: z.number().positive(),
          energy_target: z.number().min(0).max(1).optional(),
          active_roles: z.array(z.string()).optional(),
          harmony_progression: z.array(z.string().min(1)).optional(),
          melody_directive: z.record(z.unknown()).optional(),
          relation_to: z
            .object({
              source_section_id: z.string(),
              variation_hint: z.string().optional(),
            })
            .optional(),
        }).refine(s => !!(s.name || s.id || s.section_id), 'section_name_or_id_required')
          .transform(({section_id, ...s}) => ({
            ...s, id: s.id ?? section_id, name: s.name ?? (s.id || section_id!),
          })),
      )
      .optional(),
    export_meta: z
      .object({
        bpm: z.number().positive().optional(),
        numerator: z.number().int().min(1).max(32).optional(),
        denominator: z.number().int().min(1).max(32).optional(),
        start_sample_offset: z.number().int().min(0).optional(),
        tail_exclude_seconds: z.number().min(0).max(5).optional(),
      })
      .optional(),
    thresholds: z.record(z.number()).optional(),
    ...rangeFields,
  }),
};

export const toolSchemas: Record<string, z.ZodTypeAny> = {
  ...legacyToolSchemas,
  ...v2CompositeToolSchemas,
};

// These schemas are selected only for validated manual desktop calls.
const desktopEnvelopeToolSchemas = { music_arrange: desktopAudioEnvelopeAction };
const desktopVocalPatchToolSchemas = { music_arrange: desktopVocalPatchAction };
const desktopEditToolSchemas = {
  music_arrange: v2CompositeToolSchemas.music_arrange.extend({
    edit_steps: z.array(z.union([publicDesktopEditStep, desktopAudioEnvelopeStep, desktopAudioCropStep, desktopVocalPatchStep]))
      .max(128).optional(),
  }),
};

const vocalBundleToolSchemas = {
  music_audition_render: z.object({
    ...base,
    action: z.literal('render_bundle'),
    directory: id.optional(),
    out_dir: id.optional(),
    ...vocalBundleFields,
    vocal_track_ids: vocalBundleFields.vocal_track_ids.optional(),
  }).strict().refine(hasRequiredVocalTracks, { path: ['vocal_track_ids'] }),
};

export function parseToolInput(name: string, input: unknown): any {
  requireManualVocalPatch(name, input);
  const vocalBundle = name === 'music_audition_render' && input && typeof input === 'object' &&
    (Object.hasOwn(input, 'deliverables') || Object.hasOwn(input, 'vocal_track_ids'));
  const parsed = parseToolArguments(vocalBundle ? vocalBundleToolSchemas : toolSchemas, name, input);
  if (name === 'music_inspect' && parsed.profile_id !== undefined && parsed.view !== 'noise_profiles')
    throw new IntegrationError('invalid_input', 'profile_id_requires_noise_profiles_view');
  if (name === 'music_inspect' && parsed.view === 'clips' && !parsed.track_id && parsed.track_ids === undefined)
    throw new IntegrationError('invalid_input', 'track_id_required', true, 'Supply track_id or track_ids for clips.',
      [{ path: ['track_id'], code: 'track_id_required' }]);
  return parsed;
}

export const LEGACY_TOOL_NAMES = Object.keys(legacyToolSchemas);
export const V2_COMPOSITE_TOOL_NAMES = Object.keys(v2CompositeToolSchemas);
export const V2_TOOL_NAMES = [...V2_COMPOSITE_TOOL_NAMES, 'music_batch'];
export const ALL_TOOL_NAMES = Object.keys(toolSchemas);
/** Preserved v1.0 18-tool contract surface for backward compatibility with AIP-001 v1.0 tests. */
export const TOOL_NAMES = LEGACY_TOOL_NAMES;
