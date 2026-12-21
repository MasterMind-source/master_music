import { z, type ZodTypeAny } from 'zod';
import { IntegrationError } from '../core/contracts.js';
import { parseChordSymbol } from '../core/music-transforms.js';
import { rangeUnit } from '../core/time.js';
import { normalizeMixInput, validateMix } from './mix.js';

export const id = z.string().min(1);
export const base = {
  session_id: id.optional(),
  expected_revision: z.number().int().nonnegative().optional(),
  operation_id: id.optional(),
};

const projectSamples = z.number().int().safe().nonnegative();
const positiveProjectSamples = projectSamples.min(1);
const audioEnvelopeFields = {
  region_id: id.optional(),
  gain_db: z.number().finite().min(-60).max(24).optional(),
  fade_in_samples: projectSamples.optional(),
  fade_out_samples: projectSamples.optional(),
  crossfade: z.object({
    left_region_id: id,
    right_region_id: id,
    length_samples: positiveProjectSamples.optional(),
  }).strict().refine(value => value.left_region_id !== value.right_region_id).optional(),
};

function hasValidAudioEnvelope(edit: z.infer<z.ZodObject<typeof audioEnvelopeFields>>) {
  const hasEnvelope = edit.gain_db !== undefined || edit.fade_in_samples !== undefined || edit.fade_out_samples !== undefined;
  return edit.crossfade ? edit.region_id === undefined && !hasEnvelope : edit.region_id !== undefined && hasEnvelope;
}

export const desktopAudioEnvelopeAction = z.object({
  ...base, action: z.literal('desktop_edit'), edit_action: z.literal('audio_envelope'), track_id: id,
  ...audioEnvelopeFields,
}).strict().refine(hasValidAudioEnvelope);

export const desktopAudioEnvelopeStep = z.object({
  op: z.literal('audio_envelope'), ...audioEnvelopeFields,
}).strict().refine(hasValidAudioEnvelope);

export const desktopAudioCropStep = z.object({
  op: z.literal('audio_crop'),
  region_id: id,
  start_sample: projectSamples.optional(),
  length_samples: positiveProjectSamples.optional(),
  source_offset_samples: projectSamples.optional(),
}).strict();

const vocalId = id.regex(/\S/);
const frameRangeFields = { start_frame: projectSamples, end_frame: positiveProjectSamples };
const frameRange = z.object(frameRangeFields).strict().refine(range => range.start_frame < range.end_frame);
const unitAmount = z.number().finite().min(0).max(1);
const vocalScaleFields = {
  scale_root: projectSamples.max(11),
  scale_mode: z.enum(['chromatic', 'major', 'minor', 'pentatonic_major', 'pentatonic_minor']),
  strength: unitAmount,
  stability: unitAmount,
  vibrato_preserve: unitAmount,
};
const vocalNoteOverride = z.object({
  ...frameRangeFields,
  pitch_shift_cents: z.number().finite().min(-1200).max(1200).optional(),
  target_midi: z.number().finite().min(24).max(108).nullish(),
  drift_scale: unitAmount.optional(),
  vibrato_scale: z.number().finite().min(0).max(2).optional(),
  gain_db: z.number().finite().min(-24).max(12).optional(),
  strength: unitAmount.nullish(),
  bypass: z.boolean().optional(),
}).strict().refine(range => range.start_frame < range.end_frame);
function orderedVocalRanges(ranges: Array<z.infer<typeof frameRange>>) {
  return ranges.every((entry, index) => index === 0 || ranges[index - 1].end_frame <= entry.start_frame);
}
const warpAnchors = z.array(z.object({ src_frame: projectSamples, dst_frame: projectSamples }).strict())
  .max(2048).refine(anchors => {
    if (!anchors.length) return true;
    const last = anchors.at(-1)!;
    return anchors.length >= 2 && anchors[0].src_frame === 0 && anchors[0].dst_frame === 0 &&
      last.src_frame === last.dst_frame && anchors.slice(1).every((anchor, index) => {
        const src = anchor.src_frame - anchors[index].src_frame;
        const dst = anchor.dst_frame - anchors[index].dst_frame;
        return src > 0 && dst > 0 && dst <= 4 * src && src <= 4 * dst;
      });
  });
const noteOverrides = z.array(vocalNoteOverride).max(2048).refine(orderedVocalRanges);
const mergeRanges = z.array(frameRange).max(2048).refine(orderedVocalRanges);
const splitFrames = z.array(positiveProjectSamples).max(2048);
const minVocalSampleRate = 8_000;
const maxVocalSampleRate = 192_000;
export const vocalEditSpec = z.object({
  ...vocalScaleFields,
  scale_root: vocalScaleFields.scale_root.optional(),
  scale_mode: vocalScaleFields.scale_mode.optional(),
  base_sample_rate: projectSamples.min(minVocalSampleRate).max(maxVocalSampleRate),
  algorithm_version: z.literal(1),
  note_overrides: noteOverrides.optional(),
  warp_anchors: warpAnchors.optional(),
  split_frames: splitFrames.refine(frames => frames.every((frame, i) => i === 0 || frames[i - 1] < frame)).optional(),
  merge_ranges: mergeRanges.optional(),
}).strict();

const vocalRegionRead = z.object({
  track_id: vocalId,
  region_id: vocalId,
  request_id: vocalId.refine(value => Buffer.byteLength(value) <= 1024).optional(),
  txn_id: vocalId.optional(),
  candidate_revision: projectSamples.optional(),
}).strict();
const pairedCandidate = ({ txn_id, candidate_revision }: z.infer<typeof vocalRegionRead>) =>
  (txn_id === undefined) === (candidate_revision === undefined);

export const vocalAnalyzeRequest = vocalRegionRead.extend({
  fmin_hz: z.number().min(65).max(1100).optional(),
  fmax_hz: z.number().min(65).max(1100).optional(),
}).refine(pairedCandidate).refine(({ fmin_hz = 65, fmax_hz = 1100 }) =>
  Math.fround(fmin_hz) < Math.fround(fmax_hz));

export const vocalQueryRequest = vocalRegionRead.extend({
  start_frame: projectSamples.optional(),
  end_frame: positiveProjectSamples.optional(),
  max_notes: projectSamples.max(64).optional(),
  max_pitch_frames: projectSamples.max(4096).optional(),
  include_pitch_frames: z.boolean().optional(),
}).refine(pairedCandidate).refine(({ start_frame = 0, end_frame }) =>
  end_frame === undefined || start_frame < end_frame);

const maxVocalPreviewSeconds = 8;
export const vocalDryPreviewRequest = vocalRegionRead.extend({
  ...frameRangeFields,
  vocal_edit: vocalEditSpec.optional(),
  bypass_edit: z.boolean().optional(),
}).refine(pairedCandidate).refine(({ start_frame, end_frame }) =>
  start_frame < end_frame && end_frame - start_frame <= maxVocalPreviewSeconds * maxVocalSampleRate);

/** Durations above this bound need the addressed source's native rate. */
export const vocalPreviewFramesAtMinRate = maxVocalPreviewSeconds * minVocalSampleRate;
export function validateVocalPreviewDuration({ start_frame, end_frame }: z.infer<typeof frameRange>, sampleRate: number) {
  if (end_frame - start_frame > maxVocalPreviewSeconds * sampleRate)
    throw new IntegrationError('invalid_input', 'invalid_vocal_preview_window');
}

const vocalPatch = z.union([
  z.object({
    op: z.literal('set'),
    scale_root: vocalScaleFields.scale_root.nullish(),
    scale_mode: vocalScaleFields.scale_mode.nullish(),
    strength: unitAmount.nullish(),
    stability: unitAmount.nullish(),
    vibrato_preserve: unitAmount.nullish(),
    note_overrides: noteOverrides.optional(),
    remove_note_overrides: mergeRanges.optional(),
  }).strict(),
  z.object({ op: z.literal('warp'), warp_anchors: warpAnchors }).strict(),
  z.object({ op: z.literal('split'), split_frames: splitFrames }).strict(),
  z.object({ op: z.literal('merge'), merge_ranges: mergeRanges }).strict(),
  z.object({ op: z.literal('reset'), scope: z.literal('all').nullish() }).strict(),
  z.object({ op: z.literal('reset'), scope: z.literal('note_range'), note_range: frameRange }).strict(),
  z.object({
    op: z.literal('reset'), scope: z.literal('note_range'), note_ranges: mergeRanges.refine(ranges => ranges.length > 0),
  }).strict(),
]);
const vocalPatchFields = { region_id: vocalId, patch: vocalPatch };

// Public vocal calls never take engine routing, paths, or audio data. Keep
// source frames inside the patch so a second range cannot narrow a lock.
export const vocalObjectId = vocalId.regex(/^[^/\\\x00-\x1f]+$/);
export const vocalDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const vocalReviseFields = {
  region_id: vocalObjectId,
  patch: vocalPatch,
  expected_source_sha256: vocalDigest.optional(),
  source_sha256: vocalDigest.optional(),
};
export const vocalPatchRequest = z.object({
  ...base, action: z.literal('vocal_patch'), track_id: vocalObjectId,
  operation_id: vocalId, expected_revision: projectSamples, ...vocalReviseFields,
}).strict().refine(({ expected_source_sha256: expected, source_sha256: source }) =>
  !!(expected ?? source) && (!expected || !source || expected === source), { path: ['expected_source_sha256'] });

export const vocalNotesFields = {
  region_id: vocalObjectId, start_frame: projectSamples.optional(), end_frame: positiveProjectSamples.optional(),
  max_notes: positiveProjectSamples.max(64).optional(),
};
const vocalNotesRequest = z.object({
  ...base, mode: z.literal('vocal_notes'), track_id: vocalObjectId, ...vocalNotesFields,
}).strict().refine(({ start_frame = 0, end_frame }) => end_frame === undefined || start_frame < end_frame);
const vocalEditsRequest = z.object({
  ...base, view: z.literal('vocal_edits'), track_id: vocalObjectId.optional(), region_id: vocalObjectId.optional(),
}).strict();
const vocalAuditionRequest = z.object({
  ...base, action: z.literal('preview_vocal'), operation_id: vocalId,
  start_samples: projectSamples, end_samples: positiveProjectSamples,
  track_ids: z.array(vocalObjectId).min(1).refine(ids => new Set(ids).size === ids.length).optional(),
  bypass_vocal_edit: z.boolean().optional(),
}).strict().refine(q => q.start_samples < q.end_samples);

export function vocalToolSchema(name: string, input: Record<string, unknown>) {
  if (name === 'music_revise' && input.action === 'vocal_patch') return vocalPatchRequest;
  if (name === 'music_analyze' && input.mode === 'vocal_notes') return vocalNotesRequest;
  if (name === 'music_inspect' && input.view === 'vocal_edits') return vocalEditsRequest;
  if (name === 'music_audition_render' && input.action === 'preview_vocal') return vocalAuditionRequest;
}

export const desktopVocalPatchAction = z.object({
  ...base, expected_revision: projectSamples, action: z.literal('desktop_edit'),
  edit_action: z.literal('vocal_patch'), track_id: vocalId, ...vocalPatchFields,
}).strict();
export const desktopVocalPatchStep = z.object({
  op: z.literal('vocal_patch'), track_id: vocalId.optional(), expected_revision: projectSamples.optional(), ...vocalPatchFields,
}).strict();

export function requireManualVocalPatch(name: string, input: unknown, manual = false) {
  if (manual || name !== 'music_arrange' || !input || typeof input !== 'object') return;
  const args = input as Record<string, unknown>;
  if (args.action === 'desktop_edit' && (args.edit_action === 'vocal_patch' ||
      [args.edit_steps, args.steps].some(steps => Array.isArray(steps) && steps.some(step => step?.op === 'vocal_patch')))) {
    throw new IntegrationError('precondition', 'vocal_patch_manual_only', false, 'use_a_verified_manual_desktop_edit');
  }
}

export const rangeFields = {
  start_bar: z.number().min(0).optional(),
  end_bar: z.number().positive().optional(),
  start_beat: z.number().min(0).optional(),
  end_beat: z.number().positive().optional(),
  start_seconds: z.number().min(0).optional(),
  end_seconds: z.number().positive().optional(),
};

export const audioLearningActions = ['learn_audio', 'learn_form_audio', 'learn_reference_bundle'] as const;
export const audioModes = ['audio_read', 'audio_transcribe'] as const;
export type AudioOperation = typeof audioLearningActions[number] | typeof audioModes[number];

export function audioOperation(tool: string, input?: { action?: string; mode?: string; staged_ref?: string; midi_overrides?: unknown }): AudioOperation | undefined {
  if (input?.action === 'learn_reference_bundle' && (input.staged_ref !== undefined || input.midi_overrides !== undefined)) return undefined;
  if (tool === 'music_style' && audioLearningActions.includes(input?.action as any)) {
    return input!.action as AudioOperation;
  }
  if (tool === 'music_analyze' && (input?.mode === 'audio_read' || input?.mode === 'audio_transcribe')) {
    return input.mode;
  }
  return undefined;
}

export function checkCopyScope(tool: string, args: Record<string, any>): void {
  if (tool === 'music_arrange' && args.action === 'copy_section' &&
      !(Array.isArray(args.track_ids) && args.track_ids.length && args.track_ids.every((id: unknown) => typeof id === 'string' && id.trim()))) {
    throw new IntegrationError('invalid_input', 'copy_section_track_ids_required', false,
      'use_explicit_track_ids_from_current_project_for_copy_section');
  }
}

const requiredActionFields: Record<string, Record<string, string[]>> = {
  music_project: {
    rename: ['project'],
    set_timeline: ['bpm', 'numerator', 'denominator'],
    checkpoint_restore: ['checkpoint_id'],
    cherry_pick: ['checkpoint_id', 'track_id'],
  },
  music_arrange: {
    preview_midi: ['staged_ref', 'source_sha256'],
    import_midi: ['staged_ref', 'source_sha256', 'preview_id', 'import_id', 'expected_revision', 'track_indexes'],
    import_audio:['media_ref','expected_revision','operation_id'],
    desktop_edit: ['edit_action', 'session_id', 'expected_revision', 'operation_id'],
    adjust_velocity: ['track_id', 'start_bar', 'end_bar', 'velocity_delta', 'expected_revision', 'operation_id'],
    preview_bass_range: ['track_id', 'start_bar', 'end_bar', 'expected_revision'],
    apply_bass_preview: ['track_id', 'start_bar', 'end_bar', 'candidate_id', 'expected_revision', 'operation_id'],
    discard_bass_preview: ['candidate_id'],
    edit_midi: ['track_id'],
    expand_chords: ['track_id', 'chords'],
    setup_from_blueprint: ['style_id'],
    copy_section: ['src_start_bar', 'src_end_bar', 'dst_start_bar'],
    apply_transition: ['kind', 'boundary_bar'],
    apply_arranger_stage: ['arranger_id', 'stage', 'expected_revision', 'operation_id'],
    rearrange_with_style: ['style_recipe', 'source_skeleton', 'skeleton_confirmed'],
  },
  music_style: { arranger_get: ['arranger_id'], arranger_delete: ['arranger_id'], import_reference_tracks: ['reference_import', 'expected_revision'],
    save_reference_bundle: ['preview_id'], invalidate_reference_bundles: ['source_sha256', 'analyzed_range_seconds', 'overrides'] },
  music_mix: { update: ['track_id'], apply_style_mix: ['style_id'] },
  music_revise: { transpose: ['semitones'], reharmonize: ['chords'], pitch_bend_curve: ['pitch_bend_points'] },
  music_sound: {
    register: ['sound_id', 'format'],
    update: ['sound_id'],
    remove: ['sound_id'],
    bind: ['track_id', 'sound_id'],
    preview: ['sound_id'],
    pack_import: ['path'],
    pack_get: ['pack_id'],
    pack_apply: ['pack_id'],
    pack_export: ['pack_id'],
    pack_delete: ['pack_id'],
  },
  music_analyze: { audio: ['artifact'] },
};

const reviseFields: Record<string, string[]> = {
  range_replace: ['notes', 'cc', 'control_changes', 'pitch_bend', 'clip_id'],
  pitch_bend_curve: ['pitch_bend_points', 'channel', 'clip_id'],
  connect_phrase: ['breath_after'],
  humanize: ['shared_pocket', 'timing_jitter_beats', 'velocity_jitter', 'strum_beats', 'seed'],
  swing: ['swing_ratio', 'grid_beats'],
  transpose: ['semitones', 'min_pitch', 'max_pitch', 'skip_drums'],
  demud: ['min_mud_pitch', 'lift_semitones', 'min_pitch', 'max_pitch'],
  double_octave: ['octave_shift', 'velocity_scale'],
  reharmonize: ['chords', 'beats_per_chord', 'pattern', 'min_pitch', 'max_pitch', 'velocity', 'channel'],
  cc_envelope: ['controller', 'start_value', 'end_value', 'shape', 'step_beats', 'curve', 'steps', 'channel'],
  strum: ['direction', 'spread_beats', 'spread_ms', 'velocity_taper'],
  velocity_curve: ['shape', 'start_velocity', 'end_velocity'],
  groove_shift: ['shift_beats', 'shift_ms', 'pitches'],
};

function validateRevise(args: Record<string, any>) {
  const { action } = args;
  const allowed = ['action', 'track_id', ...Object.keys(base), ...Object.keys(rangeFields), ...reviseFields[action]!];
  const field = Object.keys(args).find(key => args[key] !== undefined && !allowed.includes(key));
  if (field) throw new IntegrationError('invalid_input', 'invalid_revise_field', false,
    'supply_only_fields_for_this_action', { field_path: [field] });
  if (action === 'connect_phrase') {
    const unit = rangeUnit(args);
    if (!Number.isSafeInteger(args.expected_revision) || (unit !== 'bar' && unit !== 'beat') ||
        args[`start_${unit}`] === undefined || args[`end_${unit}`] === undefined)
      throw new IntegrationError('invalid_input', 'connection_requires_range_and_revision');
  }
  rangeUnit(args, true);
  if ((action === 'strum' && (args.spread_ms === undefined) === (args.spread_beats === undefined)) ||
      (action === 'groove_shift' && (args.shift_ms === undefined) === (args.shift_beats === undefined)))
    throw new IntegrationError('invalid_input', 'provide_exactly_one_timing_unit');
  if (args.cc !== undefined && args.control_changes !== undefined ||
      args.shape !== undefined && args.curve !== undefined || args.step_beats !== undefined && args.steps !== undefined ||
      args.min_mud_pitch !== undefined && args.min_pitch !== undefined)
    throw new IntegrationError('invalid_input', 'ambiguous_revise_parameters');
  if ((args.min_mud_pitch ?? args.min_pitch) > args.max_pitch)
    throw new IntegrationError('invalid_input', 'invalid_pitch_range');
}

export function parseToolArguments(toolSchemas: Record<string, ZodTypeAny>, name: string, input: unknown): any {
  if (!Object.hasOwn(toolSchemas, name)) throw new IntegrationError('invalid_input', 'unknown_tool');
  const mix = name === 'music_mix' || name === 'music_mix_update';
  const vocal = input && typeof input === 'object' ? vocalToolSchema(name, input as Record<string, unknown>) : undefined;
  if (input && typeof input === 'object') {
    if (mix && !Array.isArray(input)) input = normalizeMixInput(input);
    const raw = input as Record<string, unknown>;
    const frames = !!vocal || name === 'music_arrange' && raw.edit_action === 'vocal_patch';
    const mixed = frames && Object.keys(raw).find(key => /^(start|end)_(beat|bar|seconds|sec)$/.test(key));
    if (mixed) throw new IntegrationError('invalid_input', 'mixed_time_units', false,
      'use_only_sample_coordinates', [{ path: [mixed], code: 'mixed_time_units' }]);
    const unit = frames ? undefined : rangeUnit(raw);
    if (unit === 'sec') {
      const { start_sec, end_sec, ...rest } = raw;
      input = { ...rest, start_seconds: start_sec, end_seconds: end_sec };
    }
  }
  const parsed = (vocal ?? toolSchemas[name]!).safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const code = mix && issue.path.some(k => k === 'params' || k === 'parameters') ? 'effect_parameter_range' : 'invalid_tool_arguments';
    throw new IntegrationError('invalid_input', code, false, mix ? issue.message : 'correct_the_request_fields_and_retry',
      parsed.error.issues.map(issue => ({ path: issue.code === 'unrecognized_keys'
        ? [...issue.path, issue.keys[0]] : issue.path, code: issue.code })));
  }
  if (vocal) return parsed.data;
  if (name === 'music_revise') validateRevise(parsed.data);
  if (name === 'music_sound' && parsed.data.action === 'capabilities') {
    const { track_id, sound_id, preset_id, start_bar, end_bar } = parsed.data;
    const hasRange = start_bar !== undefined || end_bar !== undefined;
    if ((track_id ? sound_id !== undefined || preset_id !== undefined : !sound_id || !preset_id) ||
        (hasRange && (!track_id || !(end_bar > start_bar)))) {
      throw new IntegrationError('invalid_input', 'invalid_sound_capability_scope');
    }
  }
  if (name === 'music_inspect' && parsed.data.view === 'midi_events') {
    const query = parsed.data;
    const bars = query.start_bar !== undefined || query.end_bar !== undefined;
    const beats = query.start_beat !== undefined || query.end_beat !== undefined;
    if (!query.track_id || query.track_name !== undefined || (bars && beats) ||
        (bars && !(query.end_bar > query.start_bar)) || (beats && !(query.end_beat > query.start_beat)) ||
        (query.offset > 0 && (query.expected_revision === undefined || !query.session_id))) {
      throw new IntegrationError('invalid_input', 'invalid_midi_page', false, 'supply_track_id_complete_range_and_page_session_revision');
    }
  }
  if (name === 'music_inspect' && parsed.data.track_name !== undefined &&
      (parsed.data.track_id || parsed.data.view !== 'summary' || parsed.data.include_notes ||
       ['start_bar','end_bar','start_beat','end_beat'].some(field => parsed.data[field] !== undefined))) {
    throw new IntegrationError('invalid_input', 'invalid_track_name_lookup');
  }
  if (name === 'music_inspect') {
    const { view, track_ids, track_id, track_name, include_clips } = parsed.data;
    if (view === 'score_summary') {
      const q = parsed.data;
      const bars = q.start_bar !== undefined || q.end_bar !== undefined;
      const beats = q.start_beat !== undefined || q.end_beat !== undefined;
      if (track_id || bars && beats || bars && !(q.end_bar > q.start_bar) || beats && !(q.end_beat > q.start_beat)
        || q.offset > 0 && (!q.session_id || q.expected_revision === undefined)) {
        throw new IntegrationError('invalid_input', 'invalid_score_page');
      }
    }
    if (track_ids !== undefined &&
        (track_id !== undefined || track_name !== undefined || !['summary', 'score_summary', 'clips'].includes(view))) {
      throw new IntegrationError('invalid_input', 'invalid_track_ids');
    }
    if (include_clips !== undefined && view !== 'summary') {
      throw new IntegrationError('invalid_input', 'include_clips_requires_summary');
    }
  }
  const args = parsed.data;
  const action = args.action ?? args.mode;
  if (name === 'music_project' && args.project !== undefined && action !== 'rename')
    throw new IntegrationError('invalid_input', 'invalid_tool_arguments');
  if (name === 'music_arrange' && action === 'desktop_edit' &&
      (!args.track_id && !args.group_id || args.group_id && args.edit_action === 'apply')) {
    throw new IntegrationError('invalid_input', 'track_id_required');
  }
  if (name === 'music_arrange' && (action !== 'desktop_edit' || args.edit_action !== 'apply') &&
      args.edit_steps?.some((step: { op: string }) => ['audio_envelope', 'audio_crop', 'vocal_patch'].includes(step.op))) {
    throw new IntegrationError('invalid_input', 'audio_edit_steps_require_apply');
  }
  if (name === 'music_arrange' && action === 'desktop_edit' && args.edit_action === 'apply') {
    for (const step of args.edit_steps ?? []) {
      if (step.op !== 'vocal_patch') continue;
      if (step.track_id !== undefined && step.track_id !== args.track_id)
        throw new IntegrationError('invalid_input', 'invalid_track_id');
      if (step.expected_revision !== undefined && step.expected_revision !== args.expected_revision)
        throw new IntegrationError('conflict', 'stale_expected_revision');
    }
  }
  if (mix) validateMix(args);
  if (name === 'music_audition_render' || name === 'music_export_artifact') {
    const bundle = action === 'render_bundle';
    if (args.out_dir !== undefined && (!bundle || args.directory !== undefined && args.directory !== args.out_dir))
      throw new IntegrationError('invalid_input', 'invalid_output_directory');
    const wav = ['export_wav', 'render_wav'].includes(action) || args.format === 'wav';
    if (args.track_ids !== undefined && (args.track_id !== undefined || args.source_track_ids || args.output_targets ||
        !bundle && (!['export_wav', 'render_wav', 'export_all_stems', 'export_midi'].includes(action) ||
          args.track_ids === 'all' || !args.track_ids.length || args.track_ids.some((v: string) => /[\u0000-\u001f\u007f-\u009f]/u.test(v)))))
      throw new IntegrationError('invalid_input', 'invalid_track_ids');
    if (!bundle && (args.source_track_ids || args.output_targets) || bundle && args.track_id !== undefined)
      throw new IntegrationError('invalid_input', 'invalid_output_targets');
    if (!bundle && !wav && (args.master_trim_db !== undefined || args.tail_seconds !== undefined))
      throw new IntegrationError('invalid_input', 'invalid_master_trim_db');
  }
  for (const field of requiredActionFields[name]?.[action] ?? []) {
    const value = args[field];
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) {
      const code = action === 'copy_section' ? 'copy_section_bars_required'
        : action === 'apply_transition' && field === 'kind' ? 'transition_kind_required' : `${field}_required`;
      throw new IntegrationError('invalid_input', code, false, 'correct_the_request_fields_and_retry');
    }
  }
  if (name === 'music_style' && (args.staged_ref !== undefined || args.midi_overrides !== undefined)) {
    const allowed = ['action', 'session_id', 'operation_id', 'expected_revision', 'midi_overrides',
      ...(args.staged_ref ? ['staged_ref', 'source_sha256', 'name'] : ['bundle_id', 'preview_id'])];
    if (action !== 'learn_reference_bundle' || Object.keys(input as object).some(key => !allowed.includes(key)) ||
        (args.staged_ref ? !args.source_sha256 : Boolean(args.preview_id) === Boolean(args.bundle_id)))
      throw new IntegrationError('invalid_input', 'invalid_midi_reference_arguments');
  }
  if (name === 'music_style' && action === 'learn_reference_bundle' &&
      [args.reference_path, args.artifact].some(value => typeof value === 'string' && /\.midi?$/i.test(value)))
    throw new IntegrationError('invalid_input', 'midi_reference_staging_required');
  if (name === 'music_style' && ['get_reference_bundle', 'suggest_reference_packs', 'export_reference_fact_draft', 'import_reference_tracks'].includes(args.action) &&
    (Boolean(args.bundle_id) === Boolean(args.preview_id))) throw new IntegrationError('invalid_input', 'reference_bundle_or_preview_required');
  if (name === 'music_style' && args.reference_import && action !== 'import_reference_tracks')
    throw new IntegrationError('invalid_input', 'reference_import_action_required');
  if (name === 'music_arrange' && ['preview_midi', 'import_midi'].includes(action)) {
    const allowed = ['action', 'session_id', 'operation_id', 'expected_revision', 'staged_ref', 'source_sha256',
      'track_indexes', 'timeline_policy', 'trim_leading_silence'];
    if (action === 'import_midi') allowed.push('preview_id', 'import_id');
    if (Object.keys(input as object).some(key => !allowed.includes(key)))
      throw new IntegrationError('invalid_input', 'invalid_midi_import_arguments');
  }
  if (name === 'music_arrange' && action === 'adjust_velocity') {
    const allowed = ['action', 'track_id', 'start_bar', 'end_bar', 'velocity_delta', 'session_id', 'expected_revision', 'operation_id'];
    if (Object.keys(args).some(field => !allowed.includes(field)) ||
      !Number.isSafeInteger(args.start_bar) || !Number.isSafeInteger(args.end_bar) ||
      args.end_bar <= args.start_bar || args.velocity_delta === 0) {
      throw new IntegrationError('invalid_input', 'invalid_velocity_range');
    }
  }
  if (name === 'music_arrange' && ['preview_bass_range', 'apply_bass_preview'].includes(action)) {
    const allowed = ['action', 'track_id', 'start_bar', 'end_bar', 'session_id', 'expected_revision', 'operation_id',
      ...(action === 'preview_bass_range' ? ['chords', 'reference_harmony'] : ['candidate_id'])];
    if (Object.keys(args).some(field => !allowed.includes(field)) ||
        !Number.isSafeInteger(args.start_bar) || !Number.isSafeInteger(args.end_bar) ||
        args.end_bar <= args.start_bar || args.end_bar - args.start_bar > 8 ||
        args.chords?.length > args.end_bar - args.start_bar || args.reference_harmony && args.chords?.length) {
      throw new IntegrationError('invalid_input', 'invalid_bass_preview_range');
    }
  }
  const audio = audioOperation(name, args);
  if (args.project_import !== undefined && audio !== 'audio_transcribe') {
    throw new IntegrationError('invalid_input', 'invalid_audio_operation_field', false, undefined, { field: 'project_import' });
  }
  if (audio) {
    const common = ['session_id', 'expected_revision', 'operation_id', 'artifact', 'reference_path', 'expected_sha256',
      'bpm_hint', 'meter_hint', 'start_seconds', 'end_seconds'];
    const specific = audio === 'audio_read' ? ['mode', 'detail_level']
      : audio === 'audio_transcribe' ? ['mode', 'provider', 'source_mode', 'output_artifact', 'overwrite', 'list_providers_only', 'project_import']
        : audio === 'learn_reference_bundle' ? ['action', 'provider', 'source_mode', 'name', 'calibration', 'overrides', 'track_confidence_threshold']
        : ['action', audio === 'learn_audio' ? 'style_id' : 'form_id', 'name', 'tags', 'overrides', 'save',
          'save_as', 'overwrite', 'min_confidence', 'allow_low_confidence_save', ...(audio === 'learn_audio' ? ['transcription_assist', 'source_mode'] : [])];
    const unsupported = Object.keys(args).find((field) => args[field] !== undefined &&
      !common.includes(field) && !specific.includes(field));
    if (unsupported) throw new IntegrationError('invalid_input', 'invalid_audio_operation_field', false, undefined, { field: unsupported });
    if (args.save_as !== undefined && !args.save_as.trim()) {
      throw new IntegrationError('invalid_input', 'invalid_audio_learning_save_as');
    }
  }
  if (name === 'music_arrange' && action === 'rearrange_with_style') {
    const allowed = ['action', 'style_recipe', 'source_skeleton', 'skeleton_confirmed', 'allow_lead_swing', 'balance_from_bundle_id', 'apply_soundbox_mix', 'calibrate_band', 'allow_master', 'allow_effects', 'allow_automation', 'session_id', 'expected_revision', 'operation_id'];
    if (!args.source_skeleton || args.skeleton_confirmed !== true) {
      throw new IntegrationError('invalid_input', 'confirmed_source_skeleton_required');
    }
    if (Object.entries(args).some(([field, value]) => value !== undefined && !allowed.includes(field))) {
      throw new IntegrationError('invalid_input', 'invalid_rearrange_action_field');
    }
    for (const section of args.source_skeleton?.sections ?? []) {
      for (const entry of section.chords) for (const symbol of entry.split('|')) parseChordSymbol(symbol);
    }
  }
  if (name === 'music_arrange' && args.kind !== undefined) {
    const isTrackKind = ['midi', 'audio'].includes(args.kind);
    if ((action === 'create_track' && !isTrackKind) || (action === 'apply_transition' && isTrackKind)) {
      throw new IntegrationError('invalid_input', 'invalid_kind_for_action');
    }
  }
  if (name === 'music_arrange' && action === 'apply_arranger_stage') {
    const section = args.section_id !== undefined;
    const barRange = args.start_bar !== undefined || args.end_bar !== undefined;
    if (section === barRange || (barRange && (!Number.isFinite(args.start_bar) ||
        !Number.isFinite(args.end_bar) || args.start_bar >= args.end_bar)) ||
        ['start_beat', 'end_beat', 'start_seconds', 'end_seconds'].some((field) => args[field] !== undefined)) {
      throw new IntegrationError('invalid_input', 'arranger_section_or_bar_range_required');
    }
    if (args.track_ids?.length === 0) throw new IntegrationError('invalid_input', 'no_matching_midi_tracks');
    if (args.track_ids) args.track_ids = [...new Set<string>(args.track_ids)].sort();
    args.exclude_roles = [...new Set<string>(['lead', ...(args.exclude_roles ?? []).map((role: string) => role.toLowerCase())])].sort();
  }
  return args;
}
