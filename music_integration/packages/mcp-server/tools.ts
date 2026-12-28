import { hostArguments, usesVocalFxV1, type FieldPath } from '../../mix-wire.js';
import { normalizeMixInput, preflightMix } from './mix.js';
import {
  audioOperation, checkCopyScope, requireManualVocalPatch, type AudioOperation,
  vocalEditSpec, vocalToolSchema,
  validateVocalPreviewDuration, vocalAnalyzeRequest, vocalDryPreviewRequest, vocalPreviewFramesAtMinRate, vocalQueryRequest,
} from './tool-validation.js';
import { scoreSummary } from '../core/score-summary.js';
import { phraseConnection } from '../core/phrase-connection.js';
import { presetIndex } from '../core/sound-capabilities.js';
import { compareMotifs } from '../core/motif-comparison.js';
import { isAudioReference, ReferenceBundleLibrary } from '../core/reference-bundle.js';
import { SoundCapabilityIndex } from '../core/sound-capabilities.js';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  EngineAdapter, renderMeters, type AdapterOptions,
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
import { Sandbox } from '../core/sandbox.js';
import { AudioDecodeProcessRegistry } from '../core/audio-ingest.js';
import { measureAuditionPair } from '../core/audition-loudness.js';
import { createAmtProviders } from '../core/amt-providers.js';
import { TranscriptionRegistry } from '../core/audio-transcriber.js';
import { validateTimeline, rangeUnit, rangeToSamples, barsToBeats } from '../core/time.js';
import { barAt, beatSeconds, secondsBeat } from '../core/transport.js';
import { protectionDiff } from '../core/protection.js';
import {
  analyzeWavBuffer, analyzeMidiSummary, inferRoleFromTrack, analyzeFormAudit, compactFormAudit, sliceTrackEvents,
  type FormAuditExportMeta, type FormAuditSectionInput, type FormAuditThresholds,
} from '../core/analysis.js';
import { resolveSoundboxBalancePolicy, soundboxRoleBalance } from '../core/arrangement-seams.js';
import { compileArrangementSpec, renderGenericSeamSection } from '../core/arrangement-spec.js';
import { registerBuiltinIdiomSeams } from '../core/idiom-realizers.js';
import { StyleBlueprint, StyleLibrary, generateStyleBlueprint } from '../core/style-engine.js';
import { FormLibrary } from '../core/form-engine.js';
import {
  applySwing, defaultSwingRatio, demudNotes, doubleOctave, expandChords, generateCcEnvelope, humanizeNotes,
  performanceNotes, parseChordSymbol, transposeNotes,
} from '../core/music-transforms.js';
import { CheckpointStore } from '../core/checkpoints.js';
import { ArrangerRegistry } from '../core/arranger-engine.js';
import { supportsMeter } from '../core/arranger-pattern-spec.js';
import {
  parseManualDesktopEditInput, parseToolInput, performanceActions, sampleIndex, vocalRegion, vocalTimeline,
  type PitchBendPoints, type ReferenceHarmonyScope, type VocalRegion, type VocalRevision,
} from './tool-schemas.ts';
import {
  StyleArrangeHandlers, type BlueprintSetup, type RearrangementProject, type TransitionReceipt,
} from './style-arrange-handlers.ts';
import { AUDIO_EXPORT_TIMEOUT_MS, AudioDeliveryHandlers, type TranscriptionImportSubmit } from './audio-delivery-handlers.ts';

export { resolveRearrangeRoleBands } from './style-arrange-handlers.ts';
export {
  ALL_TOOL_NAMES, LEGACY_TOOL_NAMES, TOOL_NAMES, V2_COMPOSITE_TOOL_NAMES, V2_TOOL_NAMES, parseToolInput, toolSchemas,
} from './tool-schemas.ts';

const MAX_CURVE_EVENTS = 512;

function samplePitchBendCurve(start: number, end: number, points: PitchBendPoints, channel?: number) {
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

registerBuiltinIdiomSeams();

type SoundBinding = NonNullable<TrackSummary['sound_binding']>;
type BassPreviewScope = { track_id: string; start_bar: number; end_bar: number; expected_revision: number };
type ReferenceHarmony = ReferenceHarmonyScope & {
  name: string; source_sha256: string; end_bar: number; chords: string[]; min_confidence: number;
  source_range_seconds: { start: number; end: number };
};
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
  private readonly transitionCache = new Map<string, TransitionReceipt>();
  private readonly soundCapabilities: SoundCapabilityIndex;
  private mixOnly = false;
  private readonly roleMaps = new Map<string, Map<string, string>>();
  private bassPreview?: BassPreview;
  private readonly setupBlueprints = new Map<string, BlueprintSetup>();
  private recoveryRequired = false;
  private readonly audioDecodeProcesses = new AudioDecodeProcessRegistry();
  private readonly audioShutdown = new AbortController();
  private readonly audioJobs = new Set<Promise<unknown>>();
  private readonly maxConcurrentAudioJobs = 2;
  private readonly transcriptions = new TranscriptionRegistry(createAmtProviders(this.audioDecodeProcesses), { includeBuiltinAmt: false });

  private readonly styleArrange: StyleArrangeHandlers;
  private readonly audioDelivery: AudioDeliveryHandlers;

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
    const handlerContext = {
      adapter: this.adapter,
      sandbox: this.sandbox,
      styles: this.styles,
      forms: this.forms,
      referenceBundles: this.referenceBundles,
      soundCapabilities: this.soundCapabilities,
      currentSessionId: () => this.currentSessionId(),
      sid: (input: any) => this.sid(input),
      summary: this.summary.bind(this),
      rolesFor: (sessionId: string) => this.roleMaps.get(sessionId),
      blueprintSetup: (sessionId: string) => this.setupBlueprints.get(sessionId),
      requestSignature,
      requireRecovery: () => { this.recoveryRequired = true; },
      errorResponse: (error: unknown) => this.errorResponse(error),
    };
    this.styleArrange = new StyleArrangeHandlers({
      ...handlerContext,
      arrangers: this.arrangers,
      checkpoints: this.checkpoints,
      explicitCopyTargets: this.opts.explicitCopyTargets,
      adoptBlueprint: (blueprint) => this.adoptBlueprint(blueprint),
      beginBlueprintSetup: (sessionId) => {
        const roles = new Map<string, string>();
        this.roleMaps.set(sessionId, roles);
        this.setupBlueprints.delete(sessionId);
        return { roles, recordRole: (trackId, role) => { roles.set(trackId, role); } };
      },
      setBlueprintSetup: (sessionId, setup) => { this.setupBlueprints.set(sessionId, setup); },
      transitionReceipt: (key) => this.transitionCache.get(key),
      rememberTransition: (key, receipt) => { this.transitionCache.set(key, receipt); },
      signMidiPreview: (value) => crypto.createHmac('sha256', this.midiPreviewKey).update(requestSignature(value)).digest('hex'),
      recoveryRequired: () => this.recoveryRequired,
      validateSoundCandidates: this.validateSoundCandidates.bind(this),
      compositeMix: this.compositeMix.bind(this),
    });
    this.audioDelivery = new AudioDeliveryHandlers({
      ...handlerContext,
      transcriptions: this.transcriptions,
      audioDecodeProcesses: this.audioDecodeProcesses,
      safeSlug,
      sanitizedError: (error) => this.sanitizedError(error),
    });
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
    const regions: VocalRegion[] = [];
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

  private async handleArrangeTool(input: any, signal?: AbortSignal, binding?: Record<string, unknown>): Promise<any> {
    switch (input.action) {
      case 'create_track':
        return await this.dispatch('music_create_track', input);
      case 'preview_midi':
      case 'import_midi':
        return this.styleArrange.midiImport(input, signal, binding?.midi_receipt_only === true);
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
      case 'setup_from_blueprint':
      case 'copy_section':
      case 'apply_arranger_stage':
      case 'rearrange_with_style':
      case 'apply_transition':
        return this.styleArrange.handleArrangement(input, signal, binding);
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
        return await this.audioDelivery.mixRender(signal, export_job_id => this.adapter.txnPreview({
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
      return this.audioDelivery.listTranscriptionProviders(name, input, signal);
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

  private executeAudioJob(name: string, operation: AudioOperation, input: object, signal: AbortSignal) {
    return this.audioDelivery.executeAudioJob(name, operation, input, signal, this.submitTranscriptionImport);
  }

  // The external transcription job submits its write after decoding and publishing.
  // Append directly to the service queue, where the original project and revision are checked again.
  private readonly submitTranscriptionImport: TranscriptionImportSubmit = (scope, checkAbort, apply) => {
    const commit = this.invocationQueue.then(async () => {
      checkAbort();
      if (this.recoveryRequired) {
        throw new IntegrationError('precondition', 'RECOVERY_REQUIRED', false, 'reopen_and_inspect_session_before_writing');
      }
      if (this.adapter.getProjectPath() !== scope.projectPath || this.currentSessionId() !== scope.sessionId) {
        throw new IntegrationError('conflict', 'transcription_import_project_changed');
      }
      const summary = await this.summary();
      this.adapter.checkRevision(scope.expectedRevision);
      return apply(summary);
    });
    this.invocationQueue = commit.then(() => undefined, () => undefined);
    return commit;
  };

  private async execute(name: string, input: any, signal?: AbortSignal, binding?: Record<string, unknown>, nested = false): Promise<any> {
    try {
      if (this.adapter.inCandidate() || ['music_mix', 'music_mix_update'].includes(name) || binding?.mix_only === true ||
          name === 'music_batch' && Array.isArray(input.steps) && checkBatchSteps(input.steps))
        input = hostArguments(input, this.currentSessionId());
      if (['music_mix', 'music_mix_update', 'music_audition_render', 'music_export_artifact'].includes(name))
        this.adapter.requireMixV025(input);
      const desktopEdit = name === 'music_arrange' && input?.action === 'desktop_edit' &&
        binding?.turn_id === 'manual' && !nested && !this.adapter.inCandidate();
      const parsed = desktopEdit ? parseManualDesktopEditInput(name, input) : parseToolInput(name, input);
      if (['music_mix', 'music_mix_update'].includes(name)) this.adapter.requireVocalFxV1(parsed);
      if ((parsed.pitch_bend !== undefined || parsed.action === 'pitch_bend_curve' ||
          name === 'music_inspect' && parsed.event_kind === 'pitch_bend' ||
          parsed.edit_steps?.some((step: any) => step.pitch_bend !== undefined)) &&
          !this.adapter.supportsPitchBend()) {
        throw new IntegrationError('unavailable', 'pitch_bend_unavailable');
      }
      if (this.opts.explicitCopyTargets) checkCopyScope(name, parsed);
      const mixWrite = name === 'music_batch' ? checkBatchSteps(parsed.steps, this.opts.explicitCopyTargets, this.adapter) : writesMix(name, parsed.action);
      if (name === 'music_style' && referenceActions.includes(parsed.action)) return await this.styleArrange.handleStyleTool(parsed, signal);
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
            ? await this.styleArrange.midiImport(parsed, signal, true)
            : await this.styleArrange.importReferenceTracks(parsed, signal, true);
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
          Object.assign(result, await this.audioDelivery.mixHeadroom(signal).catch(() => ({ true_peak_warning: 'measurement_unavailable' })));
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
        return await this.styleArrange.handleStyleTool(input, signal);
      case 'music_arrange':
        return await this.handleArrangeTool(input, signal, binding);
      case 'music_revise':
        if (input.action === 'vocal_patch') return this.stageVocalPatch(input, signal);
        return await this.handleSemanticRevise(input);
      case 'music_mix':
        return await this.handleMixTool(input, binding);
      case 'music_audition_render':
        return this.audioDelivery.handleAuditionRenderTool(input, signal, binding);
      case 'music_analyze': {
        const mode = input.mode ?? 'midi';
        if (mode === 'vocal_notes') return this.audioDelivery.analyzeVocalNotes(input, signal);
        if (input.motif_pair && (mode !== 'midi' || input.track_id ||
            [input.start_beat,input.end_beat,input.start_bar,input.end_bar].some(v => v !== undefined)))
          throw new IntegrationError('invalid_input','motif_pair_requires_full_midi');
        if (mode === 'stem_audit') return this.audioDelivery.handleStemAudit(input, signal, binding);
        if (mode === 'audio') return this.audioDelivery.analyzeAudio(input);
        if (mode === 'style_profile') {
          return await this.styleArrange.handleStyleTool({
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
      case 'music_export_artifact':
        return this.audioDelivery.exportArtifact(input, signal, binding);
      case 'music_audition':
        return this.audioDelivery.audition(input);
      case 'music_analyze_audio':
        return this.audioDelivery.analyzeAudio(input);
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
