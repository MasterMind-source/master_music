import { DELEGATABLE_ARRANGER_STAGES } from "../../music-domain/src/music-memory.ts";
import {
  effectIds, noiseProfileIdPattern, vocalEffectIds, vocalFxParameterDescription, vocalFxParameterSpecs,
} from "../../../../music_integration/mix-wire.ts";
import { modelToolDescription, modelToolSchema, modelVocalPatchSchema, type V2ToolSchemaEgressOptions } from "./v2-tool-schema-egress.ts";

export type { V2ToolSchemaEgressOptions } from "./v2-tool-schema-egress.ts";

export const V2_MUSIC_TOOL_NAMES = [
  "music_project",
  "music_inspect",
  "music_sound",
  "music_style",
  "music_arrange",
  "music_revise",
  "music_mix",
  "music_audition_render",
  "music_analyze",
  "music_batch",
] as const;

export type V2MusicToolName = (typeof V2_MUSIC_TOOL_NAMES)[number];

/** Provider declaration only. Keep using v2ToolSchemas for local validation. */
export function v2ToolDeclarationForModel(name: V2MusicToolName, options: V2ToolSchemaEgressOptions = {}) {
  return {
    name,
    description: modelToolDescription(name, v2ToolDescriptions[name], options),
    parameters: structuredClone(modelToolSchema(name, v2ToolSchemas[name], options)),
  };
}

/** Disclose on a successful vocal_edits or vocal_notes read. */
export function v2VocalPatchSchemaForModel() {
  return structuredClone(modelVocalPatchSchema({
    ...VOCAL_BASE, ...VOCAL_REVISE_FIELDS, track_id: VOCAL_ID, session_id: REVISE_ID, operation_id: REVISE_ID,
  }));
}

const MIDI_UUID = { type: "string", pattern: "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$" };
const MIDI_HASH = { type: "string", pattern: "^[a-f0-9]{64}$" };

const REVISE_ID = { type: "string", minLength: 1, pattern: "\\S" };

const SAMPLE_INDEX = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const POSITIVE_SAMPLE_INDEX = { ...SAMPLE_INDEX, minimum: 1 };
const VOCAL_ID = { type: "string", minLength: 1, pattern: String.raw`^(?=.*\S)[^/\\\x00-\x1f]+$` };
const UNIT_AMOUNT = { type: "number", minimum: 0, maximum: 1 };
const nullable = (schema: object) => ({ anyOf: [schema, { type: "null" }] });
const vocalArray = (items: object) => ({ type: "array", maxItems: 2048, items });
const vocalObject = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: "object", additionalProperties: false, properties, required });
const FRAME_FIELDS = { start_frame: SAMPLE_INDEX, end_frame: POSITIVE_SAMPLE_INDEX };
const FRAME_KEYS = Object.keys(FRAME_FIELDS);
const FRAME_RANGE = vocalObject(FRAME_FIELDS, FRAME_KEYS);
const VOCAL_PATCH = {
  description: "All ranges are half-open absolute native source frames. Sort non-overlapping ranges by start_frame.",
  oneOf: [
    vocalObject({
      op: { const: "set" },
      scale_root: nullable({ ...SAMPLE_INDEX, maximum: 11 }),
      scale_mode: nullable({ enum: ["chromatic", "major", "minor", "pentatonic_major", "pentatonic_minor"] }),
      strength: nullable(UNIT_AMOUNT),
      stability: nullable(UNIT_AMOUNT),
      vibrato_preserve: nullable(UNIT_AMOUNT),
      note_overrides: vocalArray(vocalObject({
        ...FRAME_FIELDS,
        pitch_shift_cents: { type: "number", minimum: -1200, maximum: 1200 },
        target_midi: nullable({ type: "number", minimum: 24, maximum: 108 }),
        drift_scale: UNIT_AMOUNT,
        vibrato_scale: { type: "number", minimum: 0, maximum: 2 },
        gain_db: { type: "number", minimum: -24, maximum: 12 },
        strength: nullable(UNIT_AMOUNT),
        bypass: { type: "boolean" },
      }, FRAME_KEYS)),
      remove_note_overrides: vocalArray(FRAME_RANGE),
    }, ["op"]),
    vocalObject({ op: { const: "warp" }, warp_anchors: {
      ...vocalArray(vocalObject({ src_frame: SAMPLE_INDEX, dst_frame: SAMPLE_INDEX }, ["src_frame", "dst_frame"])),
      description: "Empty clears warp. Otherwise both axes must increase from (0,0) to (source_frames,source_frames) with slopes 1/4 to 4.",
    } }, ["op", "warp_anchors"]),
    vocalObject({ op: { const: "split" }, split_frames: vocalArray(POSITIVE_SAMPLE_INDEX) }, ["op", "split_frames"]),
    vocalObject({ op: { const: "merge" }, merge_ranges: vocalArray(FRAME_RANGE) }, ["op", "merge_ranges"]),
    vocalObject({ op: { const: "reset" }, scope: nullable({ const: "all" }) }, ["op"]),
    vocalObject({ op: { const: "reset" }, scope: { const: "note_range" }, note_range: FRAME_RANGE }, ["op", "scope", "note_range"]),
    vocalObject({ op: { const: "reset" }, scope: { const: "note_range" },
      note_ranges: { ...vocalArray(FRAME_RANGE), minItems: 1 } }, ["op", "scope", "note_ranges"]),
  ],
};

const VOCAL_BASE = { session_id: { type: "string", minLength: 1 }, expected_revision: SAMPLE_INDEX,
  operation_id: { type: "string", minLength: 1 } };
const vocalBranch = (key: "action" | "mode" | "view", value: string, fields: Record<string, unknown>, required: string[] = []) => ({
  if: { required: [key], properties: { [key]: { const: value } } },
  then: { propertyNames: { enum: [key, ...Object.keys(VOCAL_BASE), ...Object.keys(fields)] },
    properties: { ...VOCAL_BASE, ...fields }, required },
});

const VOCAL_REVISE_FIELDS = {
  region_id: VOCAL_ID, expected_source_sha256: MIDI_HASH, source_sha256: MIDI_HASH, patch: VOCAL_PATCH,
};

// Keep the flat tool surface while limiting options to the actions that consume them.
const reviseOptionGroups = [
  [["range_replace"], ["notes", "cc", "control_changes", "pitch_bend"]],
  [["range_replace", "pitch_bend_curve"], ["clip_id"]],
  [["pitch_bend_curve"], ["pitch_bend_points"]],
  [["pitch_bend_curve", "cc_envelope", "reharmonize"], ["channel"]],
  [["connect_phrase"], ["breath_after"]],
  [["humanize"], ["timing_jitter_beats", "velocity_jitter", "seed", "strum_beats", "shared_pocket"]],
  [["swing"], ["swing_ratio", "grid_beats"]],
  [["transpose"], ["semitones", "skip_drums"]],
  [["transpose", "reharmonize", "demud"], ["min_pitch", "max_pitch"]],
  [["demud"], ["min_mud_pitch", "lift_semitones"]],
  [["double_octave"], ["octave_shift", "velocity_scale"]],
  [["reharmonize"], ["chords", "pattern", "beats_per_chord", "velocity"]],
  [["cc_envelope"], ["controller", "start_value", "end_value", "curve", "step_beats", "steps"]],
  [["cc_envelope", "velocity_curve"], ["shape"]],
  [["velocity_curve"], ["start_velocity", "end_velocity"]],
  [["strum"], ["direction", "spread_beats", "spread_ms", "velocity_taper"]],
  [["groove_shift"], ["shift_beats", "shift_ms", "pitches"]],
] as const;

const NOTE_ITEM_SCHEMA = {
  type: "object",
  required: ["pitch", "start", "length", "velocity"],
  properties: {
    pitch: { type: "number", minimum: 0, maximum: 127 },
    start: { type: "number", minimum: 0 },
    length: { type: "number", exclusiveMinimum: 0 },
    velocity: { type: "number", minimum: 1, maximum: 127 },
    channel: { type: "integer", minimum: 0, maximum: 15 },
  },
  additionalProperties: true,
};

const CC_ITEM_SCHEMA = {
  type: "object",
  required: ["controller", "beat", "value"],
  properties: {
    controller: { type: "integer", minimum: 0, maximum: 127 },
    beat: { type: "number", minimum: 0 },
    value: { type: "integer", minimum: 0, maximum: 127 },
    channel: { type: "integer", minimum: 0, maximum: 15 },
  },
  additionalProperties: false,
};

const PITCH_BEND_ARRAY_SCHEMA = {
  type: "array",
  maxItems: 8192,
  items: {
    type: "object",
    required: ["beat", "value"],
    properties: {
      beat: { type: "number", minimum: 0, maximum: 1e12 },
      value: { type: "integer", minimum: -8192, maximum: 8191 },
      channel: { type: "integer", minimum: 0, maximum: 15 },
    },
    additionalProperties: false,
  },
};

export const RECIPE_MIX_PRESETS = ["v32_glued", "dry_lofi", "wide_cinematic", "live_jazz"] as const;

const STYLE_RECIPE_SCHEMA = {
  type: "object",
  required: ["form_layer", "harmony_layer", "arrangement_layers", "instrument_layer", "mix_layer"],
  properties: {
    form_layer: { type: "object", required: ["form_id"], properties: { form_id: { type: "string", minLength: 1 } }, additionalProperties: false },
    harmony_layer: { type: "object", required: ["style_id"], properties: {
      style_id: { type: "string", minLength: 1 }, reharmonize_mode: { type: "string", enum: ["keep", "colorize", "reharmonize"] },
    }, additionalProperties: false },
    arrangement_layers: { type: "object", required: ["drums_groove", "bass", "harmony_comping", "strings_pad", "lead_phrasing"],
      properties: Object.fromEntries(["drums_groove", "bass", "harmony_comping", "strings_pad", "lead_phrasing"]
        .map((key) => [key, { type: "string", minLength: 1 }])), additionalProperties: false },
    instrument_layer: { type: "object", properties: { pack_id: { type: "string", minLength: 1 }, role_sound_overrides: { type: "object" } }, additionalProperties: false },
    mix_layer: { type: "object", required: ["preset"], properties: {
      preset: { type: "string", enum: RECIPE_MIX_PRESETS },
      balance_from_bundle_id: { type: "string", minLength: 1 }, calibrate_band: { type: "boolean" },
      reverb_scale: { type: "number", minimum: 0, maximum: 4 }, width_scale: { type: "number", minimum: 0, maximum: 2 },
    }, additionalProperties: false },
    section_overrides: { type: "object" },
  }, additionalProperties: false,
};

const SOURCE_SKELETON_SCHEMA = {
  type: "object", required: ["key", "sections"], additionalProperties: false,
  properties: { key: { type: "string", minLength: 1 }, sections: { type: "array", minItems: 1, maxItems: 256, items: {
    type: "object", required: ["section_id", "start_bar", "end_bar", "chords"], additionalProperties: false,
    properties: { section_id: { type: "string", minLength: 1 }, start_bar: { type: "integer", minimum: 0, maximum: 255 },
      end_bar: { type: "integer", minimum: 1, maximum: 256 }, chords: { type: "array", minItems: 1, maxItems: 256, items: { type: "string", minLength: 1 } } },
  } } },
};

export const v2ToolDescriptions: Record<V2MusicToolName, string> = {
  music_project:
    "Manage project lifecycle, timeline, checkpoints, and A/B cherry-picking. Actions: create, open, save, close, set_timeline (bpm/numerator/denominator, optional tempo_map and meter_map on empty Lite before creating tracks, first point at beat 0 matching scalars. Omit a map to preserve it, use [] to clear it), checkpoint_save (label), checkpoint_list, checkpoint_restore (checkpoint_id), cherry_pick (checkpoint_id + track_id + optional start_bar/end_bar).",
  music_inspect:
    "Read-only inspection. Use score_summary for cross-track MIDI occupancy, CC64 tails and timing (optional track_ids and paired bar or beat range, default first 64 beats). Continue using offset=score_summary.next_page, same scope, session_id and expected_revision. Facts only. Use summary (track_name for exact-name matches or track_id), clips (track_id, include_notes=false for geometry), audio_regions (requires track_id), or midi_events for a bounded page of notes, CC, or pitch bend. For midi_events pass track_id, optional clip_id, and an optional half-open bar or beat range. Continue with the same scope, offset=page.next_offset, session_id, and expected_revision=revision. track_detail is the legacy detailed view. For a Schema 2.0 project with vocal_fx_v1, summary includes profile metadata and noise_profiles returns full profiles. Pass profile_id to read a single profile. Use vocal_edits with optional track_id and region_id to inspect vocal edits and source-to-project timing.",
  music_sound:
    "Manage sound catalog, binding, and preview. Actions: catalog, search (query/tag/format, offset/limit, preset_offset/preset_limit, inspect candidates and fallback, use exact sound_id for replacement), register (sound_id/name/format/path/tags/fallback_sound_id), update, remove, scan (dir/scan_lv2/auto_register), validate, bind (track_id + sound_id + preset_id), preview (sound_id + preset_id + artifact), capabilities (read-only track_id plus optional start_bar/end_bar, or sound_id + preset_id; optional pitch/velocity probes), calibrate (optional track_ids/policy_id/balance_policy/target_rms_dbfs/duration_seconds, advisory only). Lite Sound Packs: pack_import (workspace path to manifest or directory, optional pack_id/name/allow_external_paths), pack_list (optional query/tag), pack_get (pack_id), pack_apply (pack_id, optional track_role_map mapping track IDs to roles, apply_default_mix, expected_revision and operation_id), pack_export (pack_id, optional name/path), pack_delete (pack_id). pack_apply preserves mix and CC by default. apply_default_mix opts into gain/pan, allow_automation into CC channel remapping.",
  music_style:
    "Unified reference workflow: learn_reference_bundle previews audio or MIDI (staged_ref + source_sha256, no paths). Recompute MIDI with bundle_id or preview_id and midi_overrides replacing calibration; save_reference_bundle requires preview_id (optional allow_low_confidence_save); list_reference_bundles/get_reference_bundle(bundle_id); invalidate_reference_bundles(source_sha256, analyzed_range_seconds, overrides); suggest_reference_packs(bundle_id or preview_id, optional public pack_candidates). export_reference_fact_draft returns an offline Markdown fact draft. import_reference_tracks requires expected_revision and reference_import with stable import_id and selected raw track indexes, and writes only to an open Lite project. Reference actions run outside music_batch. Dynamic style, form and arranger library. Learn directly from authorized audio with learn_audio / learn_form_audio (reference_path or artifact, expected_sha256, overrides, optional save_as). Run outside music_batch. Actions: list, get (style_id), learn_midi, save, update, delete, blend, blueprint (style_id + optional form_id/arranger_id/arranger_mode/total_bars/key/bpm/roles/section_overrides/taste_profile/policy_id/arrangement_preset/realizer_ids/section_realizer_overrides), seam_list (discover arrangement_presets, taste_profiles, groove_providers, instrument_realizers and balance_policies), form_list, form_get (form_id), form_save (form_profile), form_update (form_id + form_patch), form_delete (form_id), learn_form (reference_paths or from_current_session + optional save_as/min_confidence/allow_low_confidence_save), arranger_list, arranger_get (arranger_id), arranger_delete (arranger_id), learn_arranger (reference_paths, reference_path, artifact, or from_current_session + optional role_overrides/style_id/form_id/name/tags/save_as/save/overwrite/allow_low_confidence_save).",
  music_arrange:
    "Build and rearrange tracks in place. Outside music_batch, preview_midi reads a task staged_ref and source_sha256. Re-preview after changing track_indexes, timeline_policy (keep, or apply on an empty project) or trim_leading_silence. For import_midi echo these fields, preview_id and expected_revision with a fresh UUID v4 import_id. Retry a lost response with identical arguments. After undo start a new import. For desktop_edit set track_id at the top, edit_action=apply, edit_steps=[{op:clip_notes,clip_id,notes}]. Only send changed notes. Updating requires action=update, note_id, pitch, start (clip source beats), length, velocity inside EACH note. Use action=delete with note_id to remove. For undo/redo send edit_steps=[] and current expected_revision. For relative note velocity on one MIDI track, use adjust_velocity with track_id, zero-based half-open start_bar/end_bar and signed integer velocity_delta. Confirm the track and section before editing. Actions include rearrange_with_style (style_recipe, confirmed source_skeleton, skeleton_confirmed=true, optional allow_lead_swing). Arrangement layers accept learned arranger IDs. Only explicit top-level flags authorize mix writes. apply_soundbox_mix opts into recipe pan, calibrate_band into stem calibration (optional balance_from_bundle_id). allow_effects and allow_automation permit FX and automation changes independently. Master FX require allow_master plus allow_effects and recipe opt-in. References grant no permissions. Always preserve locked Lead exactly unless that explicit flag is authorized. Other actions create tracks, edit MIDI (pitch_bend accepts beat, signed value, optional channel and clip_id, project beats within one clip on clipped tracks), setup blueprints, apply transitions and arranger stages. For copy_section, list the exact track_ids, even for a whole-section copy. Omit replace_target unless the user specified merge (false) or replace (true). If the destination is occupied and no choice was given, ask before editing.",
  music_revise:
    "Protected local MIDI revision with 7-scope diff verification. Actions: connect_phrase (lengthen only suitable releases in an explicitly connected monophonic phrase, preserve breaths via breath_after onset beats, requires expected_revision and bar or beat range), range_replace (notes/cc/pitch_bend), pitch_bend_curve (undoable, pitch_bend_points with increasing positions from 0 to 1 and signed values -8192 to 8191, optional channel and clip_id, project beats within one clip on clipped tracks), humanize (timing_jitter_beats/velocity_jitter/strum_beats/seed, shared_pocket=true for common onset jitter across tracks), swing (swing_ratio/grid_beats), transpose (semitones/min_pitch/max_pitch/skip_drums), reharmonize (chords/pattern/beats_per_chord/min_pitch/max_pitch/velocity), demud (lift by lift_semitones repeatedly below min_mud_pitch, capped by max_pitch), double_octave (octave_shift/velocity_scale), cc_envelope (controller/start_value/end_value/step_beats/shape, default linear, 2..128 points, last value at last grid point before range end, legacy curve and steps are alternatives to shape and step_beats). Lite undoable flat MIDI and Clip actions: strum (direction, spread_beats or spread_ms, optional velocity_taper), velocity_curve (shape, start_velocity/end_velocity; arch/swell use start as baseline and end as peak, fade_out aliases diminuendo), groove_shift (shift_beats or shift_ms, optional pitches). Always pass track_id and a paired bar, beat, or seconds range for MIDI. For vocal_patch, use only the active non-mix candidate, track_id, region_id, operation_id, expected_revision, expected_source_sha256 from vocal_notes, and patch in native source frames. Call outside music_batch.",
  music_mix:
    "Change the mix only when the user requests an edit. For advice or hypothetical changes, use the supplied snapshot or inspect. volume_db is an absolute gain; for a relative change, apply the delta to the current gain. gain_db and volume_db are aliases. Track automation in update applies only to MIDI/audio tracks, never to master or master_bus. With mix_v025_bus_auto_v1 use mix_composite for groups, tracks[].output_bus (null unbinds), send_automation and master.gain_automation. Address effect_query, effect_attach, effect_set or effect_remove by node_id (track ID, group:<id>, return:<id>, master) and zero-based slot. Use a fresh operation_id after correcting validation errors. Lite update automation patches only the named gain_db, pan or cc lane (CC keyed by controller and channel). Empty points clears that lane. From the first gain or pan point onward, automation overrides the static setting. Actions: update (track_id + volume_db/pan/mute/solo/effect/automation), apply_style_mix (style_id), mix_composite (tracks, sends, returns, sidechains, master, dsp). Omitted fields stay unchanged. Supplied lists replace the whole scope. track_id accepts a track ID or \"master\". Schema 2.0 with mix_v022_fx_v1 allows track-only input_trim_db (-24..24 dB) and compressor blend (0..1). Use effect.params for update and effects[].parameters for mix_composite. Lite supports multi-parameter effects: eq (hp_freq, lp_freq, and six bands), reverb (blend, room_size, damping, pre_delay_ms), compressor, limiter, delay (time_ms, feedback, hp_freq, lp_freq, ping_pong, blend), saturation (Schema 2.0, Master Music 0.2.1+, drive_db, tone_db, output_db, blend), and stereo chorus (rate_hz, depth_ms, feedback, width, blend)." +
    " " + vocalFxParameterDescription +
    " Put profile_id beside effect_id for noise_reduction. Send null to clear the binding in a set or composite patch. Use audio_learn_noise_profile on the live project with track_id, region_id, start_sample, end_sample and expected_revision. Sample offsets are half-open within the region at project rate. An optional profile_id names the learned profile. Query profiles with music_inspect and view=noise_profiles.",
  music_audition_render:
    "Control realtime transport audition and export WAV/stems/MIDI. Actions: audition (transport_action: play/pause/stop/seek/loop/status), export_wav/render_wav (artifact + optional range and master_trim_db), render_bundle (directory, source_track_ids and output_targets with track_ids/group_ids, optional master_trim_db), export_stem (track_id + artifact), export_all_stems (directory), export_midi (artifact). " +
    "For full-song vocal delivery with Schema 2.0 and vocal_export_v1, use render_bundle with a new directory and 1–4 unique deliverables from master, instrumental, vocal_dry, vocal_wet. A non-empty list of unique vocal_track_ids is required unless deliverables is [\"master\"]. Optional master_trim_db is -120..0 dB and tail_seconds is 0..60. Omit source_track_ids, output_targets, track_ids and range fields for vocal delivery. " +
    "For preview_vocal use a non-mix candidate, operation_id, half-open project start_samples/end_samples and optional track_ids and bypass_vocal_edit for A/B. Call outside music_batch.",
  music_analyze:
    "audio: artifact. audio_transcribe: optional output_artifact MIDI draft or revision-bound project_import into Lite. audio_read: artifact or authorized ref:// reference_path without session_id, outside batch. midi: range, phrase_roles. form_audit: sections(name,start_bar,end_bar), optional WAV artifact, export_meta, thresholds. stem_audit: stopped transport, optional range, section_id, track_ids, balance_policy. Zero-tail audit peaks exclude natural tails and cannot verify a full commit. vocal_notes: track_id and region_id, optional native start_frame/end_frame and max_notes (1–64). Continue at next_start_frame. Call outside music_batch.",
  music_batch:
    "Execute multiple music_* tool calls in one round-trip. Pass steps as an array of flat objects {op: \"music_<tool>\", ...toolArgs}.",
};

const realizerIdsSchema = {
  type: "object",
  propertyNames: { minLength: 1 },
  additionalProperties: { type: "string", minLength: 1 },
};

const arrangementPreferenceFields = {
  taste_profile: { anyOf: [{ type: "string", minLength: 1 }, { type: "object" }] },
  policy_id: { type: "string", minLength: 1 },
  arrangement_preset: { type: "string", minLength: 1 },
  realizer_ids: realizerIdsSchema,
  section_realizer_overrides: {
    type: "object",
    propertyNames: { minLength: 1 },
    additionalProperties: realizerIdsSchema,
  },
};

const audioMeterNumerators = { 4: [2, 3, 4, 5], 8: [6, 7, 12] } as const;
export const audioMeterNames = Object.entries(audioMeterNumerators)
  .flatMap(([denominator, numerators]) => numerators.map(numerator => `${numerator}/${denominator}`));

const audioMeterSchema = {
  type: "object", required: ["numerator", "denominator"], additionalProperties: false,
  properties: { numerator: { type: "integer" }, denominator: { type: "integer" } },
  oneOf: Object.entries(audioMeterNumerators).map(([denominator, numerator]) => ({
    properties: { numerator: { enum: numerator }, denominator: { const: Number(denominator) } },
  })),
};
const audioAnalysisFields = {
  expected_sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
  bpm_hint: { type: "number", minimum: 40, maximum: 240 },
  meter_hint: audioMeterSchema,
  start_seconds: { type: "number", minimum: 0 },
  end_seconds: { type: "number", exclusiveMinimum: 0 },
};

const INPUT_TRIM = {
  type: "number", minimum: -24, maximum: 24,
  description: "仅限普通轨道，插入效果前的输入增益（dB）。要求 Schema 2.0 和 mix_v022_fx_v1。",
};
const FX_PARAMETERS = {
  type: "object",
  description: vocalFxParameterDescription,
  properties: {
    blend: { type: "number", minimum: 0, maximum: 1,
      description: "湿声比例。compressor 要求 Schema 2.0 和 mix_v022_fx_v1，0 全干，1 全湿（默认，含 makeup）。" },
  },
  additionalProperties: { type: "number" },
};
const SLOT = { type: "integer", minimum: 0 };
const SPATIAL = { type: "string", enum: ["plate", "room", "hall"], description: "reverb only" };
const OUTPUT_BUS = { type: ["string", "null"], description: "Group bus_id, null restores direct master output." };
const GAIN = { type: "number", minimum: -120, maximum: 6 };
const FADER = { gain_db: GAIN, volume_db: GAIN, pan: { type: "number", minimum: -1, maximum: 1 }, mute: { type: "boolean" } };
const GAIN_POINTS = { type: "array", maxItems: 8192, items: { type: "object", required: ["beat", "value"],
  properties: { beat: { type: "number", minimum: 0 }, value: GAIN, curve: { type: "string", enum: ["linear", "step"] } } } };
const NOISE_PROFILE_ID = { type: "string", pattern: noiseProfileIdPattern.source };
const EFFECT_PROFILE_ID = {
  anyOf: [NOISE_PROFILE_ID, { type: "null" }],
  description: "Noise reduction only. Bind a learned profile ID, or send null to clear it. Omit on set to keep the binding.",
};
const EFFECT_FIELDS = { effect_id: { type: "string", enum: effectIds }, parameters: FX_PARAMETERS,
  bypassed: { type: "boolean" }, spatial_mode: SPATIAL, profile_id: EFFECT_PROFILE_ID };
const VOCAL_PARAMETERS = vocalEffectIds.map(effect_id => {
  const parameters = {
    type: "object", additionalProperties: false,
    properties: Object.fromEntries(Object.entries(vocalFxParameterSpecs[effect_id]).map(([key, [minimum, maximum, value]]) =>
      [key, { type: "number", minimum, maximum, default: value }])),
  };
  return {
    if: { required: ["effect_id"], properties: { effect_id: { const: effect_id } } },
    then: { properties: { parameters, params: parameters },
      not: { anyOf: [{ required: ["spatial_mode"] }, { required: ["params", "parameters"] }] } },
  };
});
const EFFECT_PROFILE_RULE = {
  if: { required: ["profile_id"] },
  then: {
    required: ["effect_id"], properties: { effect_id: { const: "noise_reduction" } },
    not: { required: ["action"], properties: { action: { enum: ["remove", "effect_remove", "effect_query"] } } },
  },
};
const EFFECT_CHANGE = { type: "object", required: ["action", "effect_id"], additionalProperties: false,
  allOf: [...VOCAL_PARAMETERS, EFFECT_PROFILE_RULE], properties: {
  ...EFFECT_FIELDS, slot: SLOT, action: { type: "string", enum: ["attach", "set", "remove"] },
} };
const INSERT_CHAIN = {
  type: "array", description: "完整效果链，按槽位顺序替换。",
  items: { type: "object", required: ["effect_id"], additionalProperties: false,
    allOf: [...VOCAL_PARAMETERS, EFFECT_PROFILE_RULE], properties: {
    ...EFFECT_FIELDS, uri: { type: "string" },
  } },
};

const MIX_BUSES = { type: "array", maxItems: 16, items: { type: "object", required: ["bus_id", "effects"],
  properties: { bus_id: { type: "string" }, ...FADER, effects: INSERT_CHAIN } } };
const TRACK_LANES = { type: "array", minItems: 1, maxItems: 128, items: {
        type: "object", required: ["parameter", "points"], properties: {
          parameter: { type: "string", enum: ["gain_db", "pan", "cc"] },
          controller: { type: "integer", minimum: 0, maximum: 127 },
          channel: { type: "integer", minimum: 0, maximum: 15 },
          points: { type: "array", maxItems: 8192, items: {
            type: "object", required: ["beat", "value"], properties: {
              beat: { type: "number", minimum: 0 }, value: { type: "number" },
              curve: { type: "string", enum: ["step", "linear"] },
            },
          } },
        },
      } };
const TARGET_IDS = { type: "array", uniqueItems: true, items: { type: "string" } };
const VOCAL_DELIVERY_FIELDS = {
  deliverables: {
    type: "array", minItems: 1, maxItems: 4, uniqueItems: true,
    items: { type: "string", enum: ["master", "instrumental", "vocal_dry", "vocal_wet"] },
    description: "Full-song render_bundle deliverables for Schema 2.0 with vocal_export_v1.",
  },
  vocal_track_ids: {
    ...TARGET_IDS, items: { type: "string", pattern: "^(?=[\\s\\S]*\\S)[^\\u0000-\\u001f\\u007f-\\u009f]+$" },
    description: "Explicit vocal track IDs. Required and non-empty for any deliverable beyond master.",
  },
};

export const v2ToolSchemas: Record<V2MusicToolName, Record<string, unknown>> = {
  music_project: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["create", "open", "save", "close", "set_timeline", "checkpoint_save", "checkpoint_list", "checkpoint_restore", "cherry_pick"],
      },
      session_id: { type: "string" },
      schema_version: { type: "string", enum: ["1.0", "2.0"] },
      project_ref: { type: "string", minLength: 1 },
      name: { type: "string" },
      bpm: { type: "number", exclusiveMinimum: 0 },
      numerator: { type: "integer", minimum: 1 },
      denominator: { type: "integer", enum: [1, 2, 4, 8, 16, 32] },
      tempo_map: { type: "array", maxItems: 128, items: { type: "object", required: ["beat", "bpm"],
        properties: { beat: { type: "number", minimum: 0 }, bpm: { type: "number", minimum: 1, maximum: 1000 },
          curve: { type: "string", enum: ["step", "linear"] } } } },
      meter_map: { type: "array", maxItems: 128, items: { type: "object", required: ["beat","numerator","denominator"],
        properties: { beat: { type: "number", minimum: 0 }, numerator: { type: "integer", minimum: 1, maximum: 64 },
          denominator: { type: "integer", enum: [1,2,4,8,16,32,64] } } } },
      checkpoint_id: { type: "string" },
      rearrangement_only: { type: "boolean" },
      label: { type: "string" },
      track_id: { type: "string" },
      source_track_id: { type: "string" },
      source_track_name: { type: "string" },
      start_bar: { type: "number", minimum: 0 },
      end_bar: { type: "number", exclusiveMinimum: 0 },
      start_beat: { type: "number", minimum: 0 },
      end_beat: { type: "number", exclusiveMinimum: 0 },
      expected_revision: { type: "integer", minimum: 0 },
      operation_id: { type: "string" },
    },
    additionalProperties: true,
  },
  music_inspect: {
    type: "object",
    properties: {
      view: { type: "string", enum: ["discover", "summary", "routing", "track_detail", "clips","audio_regions","midi_events","score_summary","noise_profiles","vocal_edits"] },
      profile_id: { ...NOISE_PROFILE_ID, description: "With the noise_profiles view, return one profile. Omit to query all profiles." },
      session_id: { type: "string" },
      include_notes: { type: "boolean" },
      include_clips: { type: "boolean", description: "Summary only. Include geometry-only clips in each track row. Defaults to false." },
      track_id: { type: "string" },
      track_ids: { type: "array", items: { type: "string" }, minItems: 1,
        description: "Select tracks in project order for summary, score_summary or clips. Mutually exclusive with track_id and track_name." },
      track_name: { type: "string", description: "Exact track name for summary, including all matching track IDs." },
      clip_id: { type: "string" },
      region_id: { type: "string" },
      event_kind: { type: "string", enum: ["notes", "cc", "pitch_bend"] },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 128 },
      expected_revision: { type: "integer", minimum: 0 },
      start_bar: { type: "number", minimum: 0 },
      end_bar: { type: "number", exclusiveMinimum: 0 },
      start_beat: { type: "number", minimum: 0 },
      end_beat: { type: "number", exclusiveMinimum: 0 },
      operation_id: { type: "string" },
    },
    allOf: [{
      if: { required: ["profile_id"] },
      then: { required: ["view"], properties: { view: { const: "noise_profiles" } } },
    }, {
      if: { required: ["view"], properties: { view: { const: "audio_regions" } } },
      then: { required: ["track_id"] },
    }, vocalBranch("view", "vocal_edits", { track_id: VOCAL_ID, region_id: VOCAL_ID })],
    additionalProperties: true,
  },
  music_sound: {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["catalog", "search", "register", "update", "remove", "scan", "validate", "bind", "preview", "calibrate", "capabilities",
        "pack_import", "pack_list", "pack_get", "pack_apply", "pack_export", "pack_delete"] },
      start_bar: { type: "integer", minimum: 0 },
      end_bar: { type: "integer", minimum: 1 },
      probes: { type: "array", maxItems: 16, items: { type: "object", required: ["pitch", "velocity"], properties: {
        pitch: { type: "integer", minimum: 0, maximum: 127 }, velocity: { type: "integer", minimum: 1, maximum: 127 },
      } } },
      pack_id: { type: "string", minLength: 1 },
      track_role_map: { type: "object", propertyNames: { minLength: 1 }, additionalProperties: { type: "string", minLength: 1 } },
      apply_default_mix: { type: "boolean" },
      allow_automation: { type: "boolean" },
      allow_external_paths: { type: "boolean" },
      session_id: { type: "string" },
      sound_id: { type: "string" },
      preset_id: { type: "string" },
      track_id: { type: "string" },
      name: { type: "string" },
      query: { type: "string" },
      tag: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      format: { type: "string", enum: ["sf2", "sfz", "wavkit", "lv2", "audio"] },
      category: { type: "string" },
      license: { type: "string" },
      plugin_uri: { type: "string" },
      fallback_sound_id: { type: "string" },
      display_name: { type: "string", minLength: 1, maxLength: 160 },
      resource_digest: { type: "string", pattern: "^[0-9a-f]{64}$" },
      available_only: { type: "boolean" },
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 200 },
      preset_offset: { type: "integer", minimum: 0 },
      preset_limit: { type: "integer", minimum: 1, maximum: 200 },
      presets: { type: "array", items: { type: "object" } },
      overwrite: { type: "boolean" },
      path: { type: "string" },
      dir: { type: "string" },
      scan_lv2: { type: "boolean" },
      auto_register: { type: "boolean" },
      allow_fallback: { type: "boolean" },
      artifact: { type: "string" },
      duration_seconds: { type: "number", exclusiveMinimum: 0 },
      track_ids: { type: "array", items: { type: "string" } },
      policy_id: { type: "string" },
      balance_policy: { type: "object" },
      target_rms_dbfs: { type: "number", minimum: -120, maximum: 0 },
      expected_revision: { type: "integer", minimum: 0 },
      operation_id: { type: "string" },
    },
    allOf: [
      { if: { properties: { action: { const: "pack_import" } } },
        then: { required: ["path"], properties: { path: { minLength: 1 } } } },
      { if: { properties: { action: { enum: ["pack_get", "pack_apply", "pack_export", "pack_delete"] } } },
        then: { required: ["pack_id"] } },
    ],
    additionalProperties: true,
  },
  music_style: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: [
          "list",
          "get",
          "learn_midi",
          "learn_audio",
          "learn_form_audio",
          "learn_reference_bundle", "save_reference_bundle", "list_reference_bundles", "get_reference_bundle",
          "invalidate_reference_bundles", "suggest_reference_packs", "export_reference_fact_draft", "import_reference_tracks",
          "save",
          "update",
          "delete",
          "blend",
          "blueprint",
          "seam_list",
          "form_list",
          "form_get",
          "form_save",
          "form_update",
          "form_delete",
          "learn_form",
          "arranger_list",
          "arranger_get",
          "arranger_delete",
          "learn_arranger",
        ],
      },
      ...arrangementPreferenceFields,
      style_recipe: STYLE_RECIPE_SCHEMA,
      ...audioAnalysisFields,
      overrides: { type: "object", additionalProperties: false, properties: {
        bpm: { type: "number", minimum: 40, maximum: 240 }, key_string: { type: "string", minLength: 1 }, meter: audioMeterSchema,
      } },
      style_id: { type: "string" },
      arranger_id: { type: "string" },
      arranger_mode: { type: "string", enum: ["augment", "delegate_stage"] },
      form_id: { type: "string" },
      tag: { type: "string" },
      source: { type: "string", enum: ["builtin", "learned_midi", "learned_audio", "blended", "user_saved"] },
      name: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      reference_paths: { type: "array", items: { type: "string" } },
      reference_path: { type: "string" },
      transcription_assist: { type: "string", enum: ["none", "auto", "basic_pitch_onnx", "demucs_basic_pitch"] },
      bundle_id: { type: "string" },
      staged_ref: MIDI_UUID,
      midi_overrides: { type: "object", additionalProperties: false, properties: {
        bpm: { type: "number", minimum: 1, maximum: 1000 },
        meter: { type: "string", enum: ["2/4","3/4","4/4","5/4","6/8","7/8","12/8"] },
        trim_leading_silence: { type: "string", enum: ["none", "first_note", "bar"] },
        chords: { type: "object", additionalProperties: { type: "string" } },
      } },
      reference_import: { type: "object", additionalProperties: false, required: ["import_id", "track_indexes"], properties: {
        import_id: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$" },
        track_indexes: { type: "array", minItems: 1, maxItems: 64, uniqueItems: true, items: { type: "integer", minimum: 0 } },
        insert_beat: { type: "number", minimum: 0, maximum: 1000000 },
        apply_tempo_map: { type: "boolean" }, reconcile_only: { type: "boolean" },
      } },
      preview_id: { type: "string", pattern: "^[a-f0-9]{64}$" },
      source_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
      analyzed_range_seconds: { type: "object", required: ["start", "end"], additionalProperties: false,
        properties: { start: { type: "number", minimum: 0 }, end: { type: "number", exclusiveMinimum: 0 } } },
      calibration: { type: "object", required: ["revision", "overrides"], additionalProperties: false,
        properties: { revision: { type: "integer", minimum: 0 }, overrides: { type: "object", additionalProperties: false,
          properties: { bpm: { type: "number", minimum: 40, maximum: 240 }, key_string: { type: "string" }, meter: audioMeterSchema } } } },
      provider: { type: "string", enum: ["auto", "deterministic_draft", "basic_pitch_onnx", "demucs_basic_pitch"] },
      source_mode: { type: "string", enum: ["full_mix", "solo_piano", "solo_monophonic"] },
      track_confidence_threshold: { type: "number", minimum: 0, maximum: 1 },
      pack_candidates: { type: "array", maxItems: 128, items: { type: "object", required: ["pack_id", "formats", "roles"], additionalProperties: false,
        properties: { pack_id: { type: "string", minLength: 1, maxLength: 128 }, name: { type: "string" }, formats: { type: "array", items: { type: "string" } }, available: { type: "boolean" },
          roles: { type: "object", additionalProperties: { type: "object", required: ["sound_id"], additionalProperties: false,
            properties: { sound_id: { type: "string" }, preset_id: { type: "string" }, program: { type: "integer", minimum: 0, maximum: 127 },
              format: { type: "string" }, available: { type: "boolean" } } } } } } },
      expected_midi_sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
      artifact: { type: "string" },
      from_current_session: { type: "boolean" },
      role_overrides: { type: "object", additionalProperties: { type: "string", enum: ["drums", "bass", "harmony", "strings", "lead"] } },
      save_as: { type: "string" },
      save: { type: "boolean" },
      overwrite: { type: "boolean" },
      profile: { type: "object" },
      patch: { type: "object" },
      form_profile: { type: "object" },
      form_patch: { type: "object" },
      section_overrides: { type: "object" },
      min_confidence: { type: "number", minimum: 0, maximum: 1 },
      allow_low_confidence_save: { type: "boolean" },
      style_a: { type: "string" },
      style_b: { type: "string" },
      weight_a: { type: "number", minimum: 0, maximum: 1 },
      new_style_id: { type: "string" },
      total_bars: { type: "integer", minimum: 8, maximum: 256 },
      key: { type: "string" },
      bpm: { type: "number", exclusiveMinimum: 0 },
      roles: { type: "array", items: { type: "string" } },
      operation_id: { type: "string" },
    },
    allOf: [
      { if: { properties: { action: { enum: ["get_reference_bundle", "export_reference_fact_draft", "import_reference_tracks"] } } },
        then: { oneOf: [{ required: ["bundle_id"] }, { required: ["preview_id"] }] } },
      { if: { required: ["staged_ref"] }, then: { properties: { action: { const: "learn_reference_bundle" } },
        required: ["source_sha256"], not: { anyOf: [{ required: ["reference_path"] }, { required: ["artifact"] }] } } },
      { if: { required: ["midi_overrides"] }, then: { properties: { action: { const: "learn_reference_bundle" } },
        oneOf: [{ required: ["staged_ref"] }, { required: ["bundle_id"] }, { required: ["preview_id"] }] } },
      { if: { properties: { action: { const: "import_reference_tracks" } } }, then: { required: ["reference_import", "expected_revision"] } },
      { if: { properties: { action: { const: "save_reference_bundle" } } }, then: { required: ["preview_id"] } },
      { if: { properties: { action: { const: "invalidate_reference_bundles" } } }, then: { required: ["source_sha256", "analyzed_range_seconds", "overrides"] } },
      { if: { properties: { action: { const: "suggest_reference_packs" } } }, then: { oneOf: [{ required: ["bundle_id"] }, { required: ["preview_id"] }] } },
    ],
    additionalProperties: true,
  },
  music_arrange: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["create_track", "edit_midi", "desktop_edit", "adjust_velocity", "import_audio", "preview_midi", "import_midi", "expand_chords", "setup_from_blueprint", "copy_section", "apply_transition", "apply_arranger_stage", "rearrange_with_style"],
      },
      staged_ref: MIDI_UUID, source_sha256: MIDI_HASH, preview_id: MIDI_HASH, import_id: MIDI_UUID,
      track_indexes: { type: "array", minItems: 1, maxItems: 64, uniqueItems: true, items: { type: "integer", minimum: 0 } },
      timeline_policy: { type: "string", enum: ["keep", "apply"] },
      trim_leading_silence: { type: "boolean" },
      media_ref:{type:"string"},position_samples:{type:"integer",minimum:0},
      edit_action: {type:"string",enum:["apply","undo","redo"]},
      edit_steps: {type:"array", maxItems:128, items:{type:"object",required:["op"],properties:{op:{type:"string",enum:["clip_create","clip_place","clip_copy","clip_split","clip_delete","clip_notes","clip_transfer","track_copy","track_delete","track_reorder","track_rename","audio_place","audio_delete","audio_copy","audio_split"]}}}},
      style_recipe: STYLE_RECIPE_SCHEMA,
      source_skeleton: SOURCE_SKELETON_SCHEMA,
      skeleton_confirmed: { type: "boolean", const: true },
      allow_lead_swing: { type: "boolean" },
      balance_from_bundle_id: { type: "string", minLength: 1 },
      ...arrangementPreferenceFields,
      apply_soundbox_mix: { type: "boolean" },
      calibrate_band: { type: "boolean" },
      allow_master: { type: "boolean" },
      allow_effects: { type: "boolean" },
      allow_automation: { type: "boolean" },
      soundbox_mix_profile: { type: "string", enum: ["v31_basic", "v32_glued"] },
      session_id: { type: "string" },
      track_id: { type: "string" },
      lead_context_track_ids: { type: "array", maxItems: 64, items: { type: "string" },
        description: "IDs supplying the current section lead for generic accompaniment. A context track is never a write target. Empty means intentional no lead." },
      track_ids: { type: "array", items: { type: "string" } },
      arranger_id: { type: "string" },
      arranger_mode: { type: "string", enum: ["augment", "delegate_stage"] },
      stage: { type: "string", enum: DELEGATABLE_ARRANGER_STAGES },
      section_id: { type: "string" },
      exclude_roles: { type: "array", items: { type: "string" } },
      kind: {
        type: "string",
        enum: ["midi", "audio", "drum_fill", "mute_drop", "cc11_swell", "cc11_fade", "turnaround_bass", "cymbal_crash"],
      },
      name: { type: "string" },
      style_id: { type: "string" },
      form_id: { type: "string" },
      section_overrides: { type: "object" },
      chords: { type: "array", items: { type: "string" } },
      pattern: { type: "string", enum: ["block", "arpeggio", "syncopated"] },
      start_bar: { type: "number", minimum: 0 },
      end_bar: { type: "number", exclusiveMinimum: 0 },
      start_beat: { type: "number", minimum: 0 },
      end_beat: { type: "number", exclusiveMinimum: 0 },
      beats_per_chord: { type: "number", exclusiveMinimum: 0 },
      min_pitch: { type: "integer", minimum: 0, maximum: 127 },
      max_pitch: { type: "integer", minimum: 0, maximum: 127 },
      velocity: { type: "integer", minimum: 1, maximum: 127 },
      velocity_delta: { type: "integer", minimum: -126, maximum: 126 },
      channel: { type: "integer", minimum: 0, maximum: 15 },
      bpm: { type: "number", exclusiveMinimum: 0 },
      key: { type: "string" },
      total_bars: { type: "integer", minimum: 8, maximum: 256 },
      roles: { type: "array", items: { type: "string" } },
      src_start_bar: { type: "number", minimum: 0 },
      src_end_bar: { type: "number", exclusiveMinimum: 0 },
      dst_start_bar: { type: "number", minimum: 0 },
      include_cc: { type: "boolean" },
      replace_target: { type: "boolean" },
      overhang_policy: { type: "string", enum: ["clip", "drop", "reject"] },
      close_sustain_cc64: { type: "boolean" },
      transpose_semitones: { type: "integer", minimum: -36, maximum: 36 },
      velocity_scale: { type: "number", minimum: 0.2, maximum: 2.0 },
      density_scale: { type: "number", minimum: 0.25, maximum: 1.0 },
      double_octave_roles: { type: "array", items: { type: "string" } },
      boundary_bar: { type: "number", minimum: 0 },
      transition_bars: { type: "number", minimum: 0.5, maximum: 2 },
      target_root_pitch: { type: "integer", minimum: 24, maximum: 72 },
      seed: { type: "integer" },
      transition_id: { type: "string" },
      notes: { type: "array", items: NOTE_ITEM_SCHEMA },
      cc: { type: "array", items: CC_ITEM_SCHEMA },
      pitch_bend: PITCH_BEND_ARRAY_SCHEMA,
      clip_id: { type: "string" },
      expected_revision: { type: "integer", minimum: 0 },
      operation_id: { type: "string" },
    },
    allOf: [
      { if: { properties: { action: { const: "preview_midi" } } },
        then: { required: ["staged_ref", "source_sha256"] } },
      { if: { properties: { action: { const: "import_midi" } } },
        then: { required: ["staged_ref", "source_sha256", "preview_id", "import_id", "expected_revision", "track_indexes"] } },
      { if: { properties: { action: { const: "rearrange_with_style" } } },
        then: { required: ["style_recipe", "source_skeleton", "skeleton_confirmed"] } },
      { if: { properties: { action: { const: "adjust_velocity" } } },
        then: { required: ["track_id", "start_bar", "end_bar", "velocity_delta"] } },
    ],
    additionalProperties: true,
  },
  music_revise: {
    type: "object",
    required: ["action", "track_id"],
    properties: {
      action: {
        type: "string",
        enum: ["range_replace", "pitch_bend_curve", "connect_phrase", "humanize", "strum", "velocity_curve", "groove_shift", "swing", "transpose", "reharmonize", "demud", "double_octave", "cc_envelope", "vocal_patch"],
      },
      session_id: REVISE_ID,
      ...VOCAL_REVISE_FIELDS,
      pitch_bend_points: { type: "array", minItems: 2, maxItems: 128, items: {
        type: "object", required: ["position", "value"], additionalProperties: false,
        properties: { position: { type: "number", minimum: 0, maximum: 1 },
          value: { type: "integer", minimum: -8192, maximum: 8191 } },
      } },
      breath_after: { type:"array", maxItems:128, items:{type:"number",minimum:0} },
      track_id: REVISE_ID,
      start_bar: { type: "number", minimum: 0 },
      end_bar: { type: "number", exclusiveMinimum: 0 },
      start_beat: { type: "number", minimum: 0 },
      end_beat: { type: "number", exclusiveMinimum: 0 },
      notes: { type: "array", items: { ...NOTE_ITEM_SCHEMA, additionalProperties: false,
        properties: { ...NOTE_ITEM_SCHEMA.properties, pitch: { type: "integer", minimum: 0, maximum: 127 },
          velocity: { type: "integer", minimum: 1, maximum: 127 } } } },
      cc: { type: "array", items: CC_ITEM_SCHEMA },
      control_changes: { type: "array", items: CC_ITEM_SCHEMA },
      pitch_bend: PITCH_BEND_ARRAY_SCHEMA,
      clip_id: REVISE_ID,
      direction: { type: "string", enum: ["down", "up", "alternate"] },
      spread_beats: { type: "number", minimum: 0, maximum: 1 },
      spread_ms: { type: "number", minimum: 0, maximum: 500 },
      velocity_taper: { type: "number", minimum: 0, maximum: 1 },
      start_velocity: { type: "integer", minimum: 1, maximum: 127 },
      end_velocity: { type: "integer", minimum: 1, maximum: 127 },
      shift_beats: { type: "number", minimum: -1, maximum: 1 },
      shift_ms: { type: "number", minimum: -500, maximum: 500 },
      pitches: { type: "array", maxItems: 128, items: { type: "integer", minimum: 0, maximum: 127 } },
      start_seconds: { type: "number", minimum: 0 },
      end_seconds: { type: "number", exclusiveMinimum: 0 },
      start_sec: { type: "number", minimum: 0 },
      end_sec: { type: "number", exclusiveMinimum: 0 },
      shared_pocket: { type: "boolean" },
      timing_jitter_beats: { type: "number", minimum: 0, maximum: 0.15, default: 0.025 },
      velocity_jitter: { type: "number", minimum: 0, maximum: 30, default: 8 },
      strum_beats: { type: "number", minimum: 0, maximum: 0.08 },
      seed: { type: "integer", default: 20261201 },
      grid_beats: { type: "number", exclusiveMinimum: 0, default: 0.5 },
      skip_drums: { type: "boolean" },
      swing_ratio: { type: "number", minimum: 0, maximum: 0.35, default: 0.16 },
      semitones: { type: "integer", minimum: -36, maximum: 36 },
      chords: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
      pattern: { type: "string", enum: ["block", "arpeggio", "syncopated"] },
      beats_per_chord: { type: "number", exclusiveMinimum: 0 },
      min_pitch: { type: "integer", minimum: 0, maximum: 127 },
      max_pitch: { type: "integer", minimum: 0, maximum: 127 },
      velocity: { type: "integer", minimum: 1, maximum: 127 },
      min_mud_pitch: { type: "integer", minimum: 0, maximum: 127 },
      lift_semitones: { type: "integer", minimum: 1, maximum: 24 },
      octave_shift: { type: "integer", minimum: -24, maximum: 24 },
      velocity_scale: { type: "number", minimum: 0.2, maximum: 1.2 },
      controller: { type: "integer", minimum: 0, maximum: 127 },
      start_value: { type: "integer", minimum: 0, maximum: 127 },
      end_value: { type: "integer", minimum: 0, maximum: 127 },
      curve: { type: "string", enum: ["linear", "crescendo", "decrescendo", "swell"] },
      steps: { type: "integer", minimum: 2, maximum: 128 },
      step_beats: { type: "number", exclusiveMinimum: 0 },
      shape: { type: "string", enum: ["linear", "swell", "fade_out", "arch", "crescendo", "diminuendo"] },
      channel: { type: "integer", minimum: 0, maximum: 15 },
      expected_revision: { type: "integer", minimum: 0 },
      operation_id: REVISE_ID,
    },
    allOf: [{
      if: { required: ["action"], properties: { action: { const: "vocal_patch" } } },
      then: {
        propertyNames: { enum: ["action", "track_id", ...Object.keys(VOCAL_BASE), ...Object.keys(VOCAL_REVISE_FIELDS)] },
        required: ["track_id", "region_id", "operation_id", "expected_revision", "patch"],
        // Only tighten shared fields here. The full patch is already validated above.
        properties: { track_id: VOCAL_ID, expected_revision: SAMPLE_INDEX },
        anyOf: [{ required: ["expected_source_sha256"] }, { required: ["source_sha256"] }],
      },
      else: { not: { anyOf: Object.keys(VOCAL_REVISE_FIELDS).map(key => ({ required: [key] })) },
        allOf: [
          ...reviseOptionGroups.map(([actions, fields]) => ({
            if: { anyOf: fields.map(field => ({ required: [field] })) },
            then: { properties: { action: { enum: actions } } },
          })),
          { oneOf: ["bar", "beat", "seconds", "sec"].map(unit => ({ required: [`start_${unit}`, `end_${unit}`] })) },
          ...["bar", "beat", "seconds", "sec"].map(unit => ({
            if: { anyOf: [{ required: [`start_${unit}`] }, { required: [`end_${unit}`] }] },
            then: { required: [`start_${unit}`, `end_${unit}`] },
          })),
          ...[["shape", "curve"], ["step_beats", "steps"], ["cc", "control_changes"], ["min_pitch", "min_mud_pitch"]]
            .map(required => ({ not: { required } })),
          ...[["transpose", "semitones"], ["reharmonize", "chords"], ["pitch_bend_curve", "pitch_bend_points"]]
            .map(([action, field]) => ({ if: { properties: { action: { const: action } } }, then: { required: [field] } })),
          { if: { properties: { action: { const: "connect_phrase" } } },
            then: { required: ["expected_revision"], anyOf: [{ required: ["start_bar"] }, { required: ["start_beat"] }] } },
          ...[["strum", "spread"], ["groove_shift", "shift"]].map(([action, key]) => ({
            if: { properties: { action: { const: action } } },
            then: { oneOf: [{ required: [key + "_ms"] }, { required: [key + "_beats"] }] },
          })),
        ],
      },
    }],
    additionalProperties: false,
  },
  music_mix: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["update", "apply_style_mix", "mix_composite", "effect_query", "effect_set", "effect_attach", "effect_remove", "audio_learn_noise_profile"] },
      node_id: { type: "string" }, slot: SLOT, ...EFFECT_FIELDS, output_bus: OUTPUT_BUS,
      groups: MIX_BUSES, returns: MIX_BUSES,
      send_automation: { type: "array", maxItems: 512, items: { type: "object", required: ["source_id", "bus_id", "points"],
        properties: { source_id: { type: "string" }, bus_id: { type: "string" }, points: { ...GAIN_POINTS, minItems: 1 } } } },
      tracks: { type: "array", maxItems: 64, items: { type: "object", required: ["track_id"], properties: {
        track_id: { type: "string" }, mix: { type: "object", properties: { ...FADER, solo: { type: "boolean" }, input_trim_db: INPUT_TRIM }, description: "gain_db -120..6, pan -1..1, mute, solo" },
        effects: INSERT_CHAIN, effect: EFFECT_CHANGE, automation: TRACK_LANES, output_bus: OUTPUT_BUS,
      } } },
      sends: { type: "array", maxItems: 512, items: { type: "object", required: ["bus_id"], properties: {
        track_id: { type: "string" }, bus_id: { type: "string", description: "默认共享 reverb、delay" },
        source_id: { type: "string" }, gain_db: GAIN, volume_db: GAIN,
      } } },
      sidechains: { type: "array", maxItems: 81, items: { type: "object", required: ["source_id", "target_id"], properties: {
        target_slot: SLOT, source_id: { type: "string" }, target_id: { type: "string", description: "已挂 compressor 的轨道或总线" },
      } } },
      master: { type: "object", properties: { ...FADER, mix: { type: "object", properties: FADER }, effects: INSERT_CHAIN, effect: EFFECT_CHANGE, gain_automation: GAIN_POINTS }, description: "gain_db, pan, mute, effects" },
      dsp: { type: "object", properties: { version: { const: 1 } } },
      session_id: { type: "string" },
      track_id: { type: "string" },
      region_id: { type: "string", pattern: "\\S" },
      start_sample: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
        description: "Project-rate sample offset within the region, inclusive." },
      end_sample: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
        description: "Project-rate sample offset within the region, exclusive." },
      style_id: { type: "string" },
      automation: TRACK_LANES,
      input_trim_db: INPUT_TRIM,
      volume_db: GAIN, gain_db: GAIN,
      pan: { type: "number", minimum: -1, maximum: 1 },
      mute: { type: "boolean" },
      solo: { type: "boolean" },
      effect: {
        ...EFFECT_CHANGE,
        properties: {
          ...EFFECT_CHANGE.properties,
          params: {
            ...FX_PARAMETERS,
            description: "用于 attach 或 set。旧效果器支持 enable 0..1。reverb: blend 0..1, room_size 0.5..1, damping 0..1, pre_delay_ms 0..100。eq 支持 hp_freq 0..2000 Hz、lp_freq 0..20000 Hz。low、band1 到 band4、high 可设 _freq 20..20000 Hz、_q 0.1..20、_type 0..6（低架、峰值、高架、高通、低通、陷波、带通）。low_gain, band1_gain 到 band4_gain, high_gain, master_gain 均为 -20..20 dB。compressor: attack 0.1..100 ms, release 1..2000 ms, ratio 1..20, threshold -60..0 dB, makeup 0..30 dB, detector_hpf_hz 0..2000，blend 0..1（0.2.2+）。saturation 仅限 Schema 2.0，要求 Master Music 0.2.1 或更高版本。drive_db 0..12，tone_db -6..6，output_db -24..12，blend 0..1。ms_width 使用 width 0..2 和 mono_below_hz 0..500。limiter: drive_db 0..18, ceiling_db -12..0, release_ms 5..500。delay（仅 Lite）使用 time_ms 1..2000、feedback 0..0.92、hp_freq 0..2000 Hz、lp_freq 0..20000 Hz、ping_pong 0..1、blend 0..1。滤波频率为 0 时旁通。chorus（仅 Lite）使用 rate_hz 0.05..5 Hz、depth_ms 0.1..10 ms、feedback 0..0.6、width 0..1、blend 0..1。" + vocalFxParameterDescription,
          },
        },
      },
      expected_revision: { type: "integer", minimum: 0 },
      operation_id: { type: "string" },
    },
    allOf: [...VOCAL_PARAMETERS, {
      if: { required: ["action"], properties: { action: { const: "audio_learn_noise_profile" } } },
      then: {
        required: ["track_id", "region_id", "start_sample", "end_sample", "expected_revision"],
        propertyNames: { enum: ["action", "track_id", "region_id", "start_sample", "end_sample",
          "expected_revision", "profile_id", "session_id", "operation_id"] },
        properties: { profile_id: NOISE_PROFILE_ID, track_id: { pattern: "\\S" },
          expected_revision: { maximum: Number.MAX_SAFE_INTEGER } },
      },
      else: {
        if: { required: ["profile_id"] },
        then: {
          required: ["action", "effect_id"],
          properties: { action: { enum: ["effect_attach", "effect_set"] }, effect_id: { const: "noise_reduction" } },
        },
        not: { anyOf: [{ required: ["region_id"] }, { required: ["start_sample"] }, { required: ["end_sample"] }] },
      },
    }],
    additionalProperties: true,
  },
  music_audition_render: {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["audition", "preview_vocal", "export_wav", "render_wav", "render_bundle", "export_stem", "export_all_stems", "export_midi"] },
      bypass_vocal_edit: { type: "boolean" },
      expected_revision: SAMPLE_INDEX,
      ...VOCAL_DELIVERY_FIELDS,
      source_track_ids: { ...TARGET_IDS, minItems: 1 },
      track_ids: { anyOf: [TARGET_IDS, { const: "all" }] },
      output_targets: { type: "object", properties: { track_ids: TARGET_IDS, group_ids: TARGET_IDS } },
      master_trim_db: { type: "number", minimum: -120, maximum: 0 },
      tail_seconds: { type: "number", minimum: 0, maximum: 60 },
      start_samples: SLOT, end_samples: { type: "integer", minimum: 1 },
      session_id: { type: "string" },
      transport_action: { type: "string", enum: ["play", "pause", "stop", "seek", "loop", "status"] },
      artifact: { type: "string" },
      directory: { type: "string" }, out_dir: { type: "string" },
      track_id: { type: "string" },
      start_bar: { type: "number", minimum: 0 },
      end_bar: { type: "number", exclusiveMinimum: 0 },
      start_beat: { type: "number", minimum: 0 },
      end_beat: { type: "number", exclusiveMinimum: 0 },
      start_seconds: { type: "number", minimum: 0 },
      end_seconds: { type: "number", exclusiveMinimum: 0 },
      enabled: { type: "boolean" },
      loop: { type: "boolean" },
      position_samples: { type: "number", minimum: 0 },
      operation_id: { type: "string" },
    },
    allOf: [vocalBranch("action", "preview_vocal", {
      operation_id: REVISE_ID, start_samples: SAMPLE_INDEX, end_samples: POSITIVE_SAMPLE_INDEX,
      track_ids: { type: "array", items: VOCAL_ID, minItems: 1, uniqueItems: true },
      bypass_vocal_edit: { type: "boolean" },
    }, ["operation_id", "start_samples", "end_samples"]), {
      if: { anyOf: [{ required: ["deliverables"] }, { required: ["vocal_track_ids"] }] },
      then: {
        required: ["deliverables"],
        propertyNames: { enum: ["action", ...Object.keys(VOCAL_BASE), "directory", "out_dir",
          "master_trim_db", "tail_seconds", ...Object.keys(VOCAL_DELIVERY_FIELDS)] },
        properties: {
          action: { const: "render_bundle" },
          ...VOCAL_BASE,
          directory: { minLength: 1 }, out_dir: { minLength: 1 },
        },
        if: { properties: { deliverables: { contains: { not: { const: "master" } } } } },
        then: { required: ["vocal_track_ids"], properties: { vocal_track_ids: { minItems: 1 } } },
      },
    }],
    additionalProperties: true,
  },
  music_analyze: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["audio", "audio_read", "audio_transcribe", "midi", "style_profile", "form_audit", "stem_audit", "vocal_notes"] },
      session_id: { type: "string" },
      expected_revision: SAMPLE_INDEX,
      region_id: VOCAL_ID,
      ...FRAME_FIELDS,
      max_notes: { ...POSITIVE_SAMPLE_INDEX, maximum: 64 },
      artifact: { type: "string" },
      reference_path: { type: "string" },
      ...audioAnalysisFields,
      provider: { type: "string", enum: ["auto", "deterministic_draft", "basic_pitch_onnx", "demucs_basic_pitch"] },
      source_mode: { type: "string", enum: ["full_mix", "solo_piano", "solo_monophonic"] },
      list_providers_only: { type: "boolean" },
      project_import: { type: "object", required: ["expected_revision", "import_id"], additionalProperties: false,
        properties: {
          expected_revision: { type: "integer", minimum: 0 },
          import_id: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,64}$" },
          insert_beat: { type: "number", minimum: 0, default: 0 },
          use_tempo_map: { type: "boolean", description: "Apply the compressed source tempo map only in an empty Lite project." },
        } },
      output_artifact: { type: "string", pattern: "^[a-zA-Z0-9._-]{1,64}\\.mid$" },
      overwrite: { type: "boolean" },
      detail_level: { type: "string", enum: ["compact", "standard"] },
      phrase_roles: { type: "object", additionalProperties: { type: "string", enum: ["lead", "response", "harmony", "bass", "rhythm", "unassigned"] } },
      motif_pair: { type: "array", minItems: 2, maxItems: 2, items: { type: "object", required: ["track_id","start_bar","end_bar"],
        properties: { track_id: { type: "string" }, start_bar: { type: "integer", minimum: 0 }, end_bar: { type: "integer", minimum: 1 } } } },
      track_id: { type: "string" },
      start_bar: { type: "number", minimum: 0 },
      end_bar: { type: "number", exclusiveMinimum: 0 },
      start_beat: { type: "number", minimum: 0 },
      end_beat: { type: "number", exclusiveMinimum: 0 },
      from_current_session: { type: "boolean" },
      reference_paths: { type: "array", items: { type: "string" } },
      silence_threshold_db: { type: "number" },
      min_silence_seconds: { type: "number", exclusiveMinimum: 0 },
      clip_threshold: { type: "number", exclusiveMinimum: 0, maximum: 1 },
      sections: { type: "array", items: { type: "object", properties: {
        name: {type:"string"}, start_bar:{type:"number",minimum:0}, end_bar:{type:"number",exclusiveMinimum:0},
      } } },
      export_meta: { type: "object" },
      thresholds: { type: "object" },
      section_id: { type: "string" },
      track_ids: { type: "array", items: { type: "string" } },
      policy_id: { type: "string" },
      balance_policy: { type: "object" },
      operation_id: { type: "string" },
    },
    allOf: [{
      if: { required: ["list_providers_only"], properties: { list_providers_only: { const: true } } },
      then: { required: ["mode"], properties: { mode: { const: "audio_transcribe" } }, not: { anyOf: [
        { required: ["artifact"] }, { required: ["reference_path"] }, { required: ["session_id"] },
        { required: ["output_artifact"] }, { required: ["expected_revision"] }, { required: ["project_import"] },
      ] } },
    }, {
      if: { required: ["project_import"] },
      then: { required: ["mode"], properties: { mode: { const: "audio_transcribe" } } },
    }, vocalBranch("mode", "vocal_notes", {
      track_id: VOCAL_ID, region_id: VOCAL_ID, ...FRAME_FIELDS, max_notes: { ...POSITIVE_SAMPLE_INDEX, maximum: 64 },
    }, ["track_id", "region_id"])],
    additionalProperties: true,
  },
  music_batch: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        items: {
          type: "object",
          properties: { op: { type: "string" } },
          additionalProperties: true,
        },
      },
      stop_on_error: { type: "boolean" },
    },
    additionalProperties: false,
  },
};

