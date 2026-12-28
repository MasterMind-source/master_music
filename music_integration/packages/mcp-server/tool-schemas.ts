import { z } from 'zod';
import { noiseProfileIdPattern } from '../../mix-wire.js';
import { sourceModeSchema } from '../core/amt-protocol.js';
import { soundboxBalancePolicySchema, tasteProfileSchema } from '../core/arrangement-seams.js';
import { ARRANGER_TRACK_ROLES, arrangerMeterSchema } from '../core/arranger-pattern-spec.js';
import { audioBpmSchema, audioLearningOverridesSchema, audioMeterSchema } from '../core/audio-learner.js';
import { IntegrationError } from '../core/contracts.js';
import { hasRequiredVocalTracks, publicDesktopEditOps, vocalBundleFields } from '../core/engine-adapter.js';
import { midiOverridesSchema } from '../core/midi-reference.js';
import { stagedMidiRef } from '../core/midi-staging.js';
import { defaultSwingRatio, envelopeShapes, maxSwingRatio, maxTimingJitter, maxVelocityJitter } from '../core/music-transforms.js';
import { referenceCalibrationSchema, referenceIdSchema } from '../core/reference-bundle.js';
import { referencePackMetadataSchema } from '../core/reference-palette.js';
import { STYLE_SOURCES } from '../core/style-engine.js';
import { recipeSkeletonSchema, styleRecipeSchema } from '../core/style-recipe.js';
import { masterTrim, mixFields, targetIds, updateFields } from './mix.js';
import {
  audioLearningActions, audioModes, base, id, parseToolArguments, rangeFields,
  desktopAudioCropStep, desktopAudioEnvelopeAction, desktopAudioEnvelopeStep,
  desktopVocalPatchAction, desktopVocalPatchStep, requireManualVocalPatch,
  vocalDigest, vocalEditSpec, vocalNotesFields, vocalObjectId, vocalPatchRequest, vocalReviseFields,
} from './tool-validation.js';

export const performanceActions = ['strum', 'velocity_curve', 'groove_shift'] as const;
const tempoMap = z.array(z.object({ beat: z.number().finite().nonnegative(), bpm: z.number().min(1).max(1000),
  curve: z.enum(['step', 'linear']).optional() }).strict()).max(128).optional();
const meterMap = z.array(z.object({ beat: z.number().finite().nonnegative(), numerator: z.number().int().min(1).max(64),
  denominator: z.number().int().min(1).max(64).refine(n => (n & (n - 1)) === 0) }).strict()).max(128).optional();
const reviseId = id.regex(/\S/);
export const note = z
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
export type PitchBendPoints = z.infer<typeof pitchBendPoints>;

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
export type ReferenceTrackImport = z.infer<typeof referenceTrackImportSchema>;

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

const referenceHarmonySchema = z.object({
  bundle_id: referenceIdSchema,
  calibration_revision: z.number().int().nonnegative().safe(),
  start_bar: z.number().int().nonnegative().safe(),
}).strict();
export type ReferenceHarmonyScope = z.infer<typeof referenceHarmonySchema>;

// Project dumps contain media locators. Only these numeric coordinates and
// the strict edit spec may cross the model boundary.
export const sampleIndex = z.number().int().safe().nonnegative();
export const vocalTimeline = z.object({
  bpm: z.number().positive(), numerator: sampleIndex.positive(), denominator: sampleIndex.positive(),
  tempo_map: tempoMap, meter_map: meterMap,
});
export const vocalRegion = z.object({
  track_id: vocalObjectId, region_id: vocalObjectId, source_sha256: vocalDigest,
  position_samples: sampleIndex, offset_samples: sampleIndex, length_samples: sampleIndex.positive(),
  source_sample_rate: sampleIndex.positive(), source_frames: sampleIndex.positive(),
  has_split_context: z.boolean(), vocal_edit: vocalEditSpec.nullable(),
});
export const vocalPage = z.object({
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

export type VocalRegion = z.infer<typeof vocalRegion>;
export type VocalRevision = z.infer<typeof vocalPatchRequest>;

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

export function parseManualDesktopEditInput(name: string, input: { edit_action?: unknown }): any {
  return parseToolArguments(input.edit_action === 'vocal_patch' ? desktopVocalPatchToolSchemas :
    input.edit_action === 'audio_envelope' ? desktopEnvelopeToolSchemas : desktopEditToolSchemas, name, input);
}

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
