import { projectIndependentOperation, batchAudioOperation } from "../../integration-port/src/audio-operation.ts";
import { activeGlueRoles, DELEGATABLE_ARRANGER_STAGES, defaultMelodyDirective, isDelegatableArrangerStage, sectionNeedsLead, type ActiveArranger, type LockedMusicScope, MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { activeArrangerOf, FullSongOrchestrator, GENERIC_ARRANGER, GENERIC_SEAM_ARRANGER_ID, resolveArrangementStrategy } from "../../music-domain/src/full-song-orchestrator.ts";
import { canAuditSections, sectionProgressStage } from "../../music-domain/src/section-planner.ts";
import type { CapabilityRequest, CapabilityResponse } from "../../integration-port/src/index.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";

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

export const v2ToolDescriptions: Record<V2MusicToolName, string> = {
  music_project:
    "Manage project lifecycle, timeline, checkpoints, and A/B cherry-picking. Actions: create, open, save, close, set_timeline (bpm/numerator/denominator), checkpoint_save (label), checkpoint_list, checkpoint_restore (checkpoint_id), cherry_pick (checkpoint_id + track_id + optional start_bar/end_bar).",
  music_inspect:
    "Read-only engine discovery and project inspection. Views: discover, summary (include_notes optional), track_detail (track_id + optional start_bar/end_bar or start_beat/end_beat slice).",
  music_sound:
    "Manage sound catalog, binding, and preview. Actions: catalog, search (query/tag/format), register (sound_id/name/format/path/tags/fallback_sound_id), update, remove, scan (dir/scan_lv2/auto_register), validate, bind (track_id + sound_id + preset_id), preview (sound_id + preset_id + artifact), calibrate (optional track_ids/policy_id/balance_policy/target_rms_dbfs/duration_seconds, advisory only). Lite Sound Packs: pack_import (workspace path to manifest or directory, optional pack_id/name/allow_external_paths), pack_list (optional query/tag), pack_get (pack_id), pack_apply (pack_id, optional track_role_map mapping track IDs to roles, apply_default_mix, expected_revision and operation_id), pack_export (pack_id, optional name/path), pack_delete (pack_id). pack_apply changes bindings and optionally mix.",
  music_style:
    "Dynamic style, form and arranger library. Learn directly from authorized audio with learn_audio / learn_form_audio (reference_path or artifact, expected_sha256, overrides, optional save_as). Run outside music_batch. Actions: list, get (style_id), learn_midi, save, update, delete, blend, blueprint (style_id + optional form_id/arranger_id/arranger_mode/total_bars/key/bpm/roles/section_overrides/taste_profile/policy_id/arrangement_preset/realizer_ids/section_realizer_overrides), seam_list (discover arrangement_presets, taste_profiles, groove_providers, instrument_realizers and balance_policies), form_list, form_get (form_id), form_save (form_profile), form_update (form_id + form_patch), form_delete (form_id), learn_form (reference_paths or from_current_session + optional save_as/min_confidence/allow_low_confidence_save), arranger_list, arranger_get (arranger_id), arranger_delete (arranger_id), learn_arranger (reference_paths, reference_path, artifact, or from_current_session + optional role_overrides/style_id/form_id/name/tags/save_as/save/overwrite/allow_low_confidence_save).",
  music_arrange:
    "Build tracks, MIDI content, section copies, and boundary transitions. Actions: create_track (kind/name), edit_midi (track_id + notes/cc), expand_chords, setup_from_blueprint (style_id + optional form_id/arranger_id/arranger_mode/total_bars/taste_profile/policy_id/arrangement_preset/realizer_ids/section_realizer_overrides/apply_soundbox_mix/soundbox_mix_profile=v31_basic|v32_glued), copy_section (src_start_bar/src_end_bar/dst_start_bar + optional track_ids/exclude_roles/transpose_semitones/velocity_scale/density_scale/double_octave_roles/overhang_policy/close_sustain_cc64), apply_transition (boundary_bar + kind: drum_fill|mute_drop|cc11_swell|cc11_fade|turnaround_bass|cymbal_crash + optional transition_bars/track_ids/target_root_pitch/seed/transition_id), apply_arranger_stage (arranger_id, stage=accompaniment|glue, expected_revision, operation_id, section_id or start_bar/end_bar, optional track_ids/exclude_roles/seed). Write Lead separately with edit_midi before delegating the arranger's glue roles.",
  music_revise:
    "Protected local MIDI revision with 7-scope diff verification. Actions: range_replace (notes/cc), humanize (timing_jitter_beats/velocity_jitter/seed), swing (swing_ratio), transpose (semitones), reharmonize (chords/pattern/beats_per_chord/min_pitch/max_pitch/velocity), demud (min_mud_pitch/lift_semitones), double_octave (octave_shift/velocity_scale), cc_envelope (controller/start_value/end_value/step_beats/shape). Always pass track_id and bar/beat range.",
  music_mix:
    "Update per-track mix parameters/effects or apply a style mix template. Actions: update (track_id + volume_db/pan/mute/solo/effect), apply_style_mix (style_id).",
  music_audition_render:
    "Control realtime transport audition and export WAV/stems/MIDI. Actions: audition (transport_action: play/pause/stop/seek/loop/status), export_wav (artifact + optional range), export_stem (track_id + artifact), export_all_stems (directory), export_midi (artifact).",
  music_analyze:
    "Run objective technical self-checks on audio, MIDI, style profiles, or section-level full-song structure. Modes: audio (artifact), audio_transcribe (draft MIDI summary, optional output_artifact basename writes MIDI, honestly report tier and limitations), audio_read (one of artifact or authorized ref:// reference_path, no session_id with reference_path, outside music_batch), midi (track_id/range), style_profile, form_audit (sections + optional artifact WAV + export_meta/thresholds -> per_section energy/LUFS/active_tracks, macro_metrics, diagnostic_flags), stem_audit (renders audio with stopped transport and is recovery-gated, optional range/section_id/track_ids/policy_id/balance_policy).",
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

const audioMeterSchema = {
  type: "object", required: ["numerator", "denominator"], additionalProperties: false,
  properties: { numerator: { type: "integer", enum: [3, 4, 6] }, denominator: { type: "integer", enum: [4, 8] } },
  oneOf: [
    { properties: { numerator: { enum: [3, 4] }, denominator: { const: 4 } } },
    { properties: { numerator: { const: 6 }, denominator: { const: 8 } } },
  ],
};
const audioAnalysisFields = {
  expected_sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
  bpm_hint: { type: "number", minimum: 40, maximum: 240 },
  meter_hint: audioMeterSchema,
  start_seconds: { type: "number", minimum: 0 },
  end_seconds: { type: "number", exclusiveMinimum: 0 },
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
      project_ref: { type: "string", minLength: 1 },
      name: { type: "string" },
      bpm: { type: "number", exclusiveMinimum: 0 },
      numerator: { type: "integer", minimum: 1 },
      denominator: { type: "integer", enum: [1, 2, 4, 8, 16, 32] },
      checkpoint_id: { type: "string" },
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
      view: { type: "string", enum: ["discover", "summary", "track_detail"] },
      session_id: { type: "string" },
      include_notes: { type: "boolean" },
      track_id: { type: "string" },
      start_bar: { type: "number", minimum: 0 },
      end_bar: { type: "number", exclusiveMinimum: 0 },
      start_beat: { type: "number", minimum: 0 },
      end_beat: { type: "number", exclusiveMinimum: 0 },
      operation_id: { type: "string" },
    },
    additionalProperties: true,
  },
  music_sound: {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["catalog", "search", "register", "update", "remove", "scan", "validate", "bind", "preview", "calibrate",
        "pack_import", "pack_list", "pack_get", "pack_apply", "pack_export", "pack_delete"] },
      pack_id: { type: "string", minLength: 1 },
      track_role_map: { type: "object", propertyNames: { minLength: 1 }, additionalProperties: { type: "string", minLength: 1 } },
      apply_default_mix: { type: "boolean" },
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
    additionalProperties: true,
  },
  music_arrange: {
    type: "object",
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: ["create_track", "edit_midi", "expand_chords", "setup_from_blueprint", "copy_section", "apply_transition", "apply_arranger_stage"],
      },
      ...arrangementPreferenceFields,
      apply_soundbox_mix: { type: "boolean" },
      soundbox_mix_profile: { type: "string", enum: ["v31_basic", "v32_glued"] },
      session_id: { type: "string" },
      track_id: { type: "string" },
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
      expected_revision: { type: "integer", minimum: 0 },
      operation_id: { type: "string" },
    },
    additionalProperties: true,
  },
  music_revise: {
    type: "object",
    required: ["action", "track_id"],
    properties: {
      action: {
        type: "string",
        enum: ["range_replace", "humanize", "swing", "transpose", "reharmonize", "demud", "double_octave", "cc_envelope"],
      },
      session_id: { type: "string" },
      track_id: { type: "string", minLength: 1 },
      start_bar: { type: "number", minimum: 0 },
      end_bar: { type: "number", exclusiveMinimum: 0 },
      start_beat: { type: "number", minimum: 0 },
      end_beat: { type: "number", exclusiveMinimum: 0 },
      notes: { type: "array", items: NOTE_ITEM_SCHEMA },
      cc: { type: "array", items: CC_ITEM_SCHEMA },
      timing_jitter_beats: { type: "number", minimum: 0 },
      velocity_jitter: { type: "number", minimum: 0 },
      seed: { type: "integer" },
      swing_ratio: { type: "number", minimum: 0, maximum: 0.45 },
      semitones: { type: "integer", minimum: -36, maximum: 36 },
      chords: { type: "array", items: { type: "string" } },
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
      step_beats: { type: "number", exclusiveMinimum: 0 },
      shape: { type: "string", enum: ["linear", "swell", "fade_out", "arch"] },
      channel: { type: "integer", minimum: 0, maximum: 15 },
      expected_revision: { type: "integer", minimum: 0 },
      operation_id: { type: "string" },
    },
    additionalProperties: true,
  },
  music_mix: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["update", "apply_style_mix"] },
      session_id: { type: "string" },
      track_id: { type: "string" },
      style_id: { type: "string" },
      volume_db: { type: "number" },
      pan: { type: "number", minimum: -1, maximum: 1 },
      mute: { type: "boolean" },
      solo: { type: "boolean" },
      effect: { type: "object" },
      expected_revision: { type: "integer", minimum: 0 },
      operation_id: { type: "string" },
    },
    additionalProperties: true,
  },
  music_audition_render: {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["audition", "export_wav", "export_stem", "export_all_stems", "export_midi"] },
      session_id: { type: "string" },
      transport_action: { type: "string", enum: ["play", "pause", "stop", "seek", "loop", "status"] },
      artifact: { type: "string" },
      directory: { type: "string" },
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
    additionalProperties: true,
  },
  music_analyze: {
    type: "object",
    properties: {
      mode: { type: "string", enum: ["audio", "audio_read", "audio_transcribe", "midi", "style_profile", "form_audit", "stem_audit"] },
      session_id: { type: "string" },
      artifact: { type: "string" },
      reference_path: { type: "string" },
      ...audioAnalysisFields,
      provider: { type: "string", enum: ["auto", "deterministic_draft", "basic_pitch_onnx", "demucs_basic_pitch"] },
      list_providers_only: { type: "boolean" },
      output_artifact: { type: "string", pattern: "^[a-zA-Z0-9._-]{1,64}\\.mid$" },
      overwrite: { type: "boolean" },
      detail_level: { type: "string", enum: ["compact", "standard"] },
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
      sections: { type: "array", items: { type: "object" } },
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
        { required: ["output_artifact"] }, { required: ["expected_revision"] },
      ] } },
    }],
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

export interface LockViolationResult {
  readonly blocked: boolean;
  readonly tool: string;
  readonly target: string;
  readonly start_bar: number;
  readonly end_bar: number;
  readonly locks: readonly LockedMusicScope[];
}

function midiEventRanges(params: Record<string, unknown>, beatsPerBar: number): Array<[number, number, boolean?]> {
  const ranges: Array<[number, number, boolean?]> = [];
  for (const note of Array.isArray(params.notes) ? params.notes : []) {
    if (Number.isFinite(note?.start) && Number.isFinite(note?.length) && note.length > 0) {
      ranges.push([note.start / beatsPerBar, (note.start + note.length) / beatsPerBar]);
    }
  }
  const cc = params.cc ?? params.control_changes;
  for (const event of Array.isArray(cc) ? cc : []) {
    if (Number.isFinite(event?.beat)) ranges.push([event.beat / beatsPerBar, event.beat / beatsPerBar, true]);
  }
  return ranges;
}

function trackRole(track: Record<string, any>): string {
  if (typeof track.role === "string") return track.role.toLowerCase();
  const name = String(track.name ?? "").toLowerCase();
  const preset = String(track.sound_binding?.preset_id ?? "").toLowerCase();
  if (track.sound_binding?.midi_channel === 9 || /drum|perc|kit/.test(name) || /drum/.test(preset)) return "drums";
  if (/lead|melody|flute|sax|trumpet|vocal|solo/.test(name)) return "lead";
  if (/bass/.test(name)) return "bass";
  if (/string|pad/.test(name)) return "strings";
  if (/harmony|chord|comping|accomp/.test(name)) return "harmony";
  if (/flute|sax|trumpet|lead|vocal/.test(preset)) return "lead";
  if (/bass/.test(preset)) return "bass";
  if (/string|pad/.test(preset)) return "strings";
  return "unknown";
}

function transitionAllowsRole(kind: string, role: string): boolean {
  if (kind === "drum_fill" || kind === "cymbal_crash") return role === "drums";
  if (kind === "turnaround_bass") return role === "bass";
  if (kind === "mute_drop") return ["drums", "bass", "harmony"].includes(role);
  return role !== "drums";
}

function resolveMutationBarRange(params: Record<string, unknown>, beatsPerBar: number, bpm: number) {
  const barAt = (boundary: "start" | "end", fallback: number): number => {
    const seconds = params[`${boundary}_seconds`];
    const beats = params[`${boundary}_beat`];
    const bars = params[`${boundary}_bar`];
    if (typeof seconds === "number") return seconds * bpm / 60 / beatsPerBar;
    if (typeof beats === "number") return beats / beatsPerBar;
    if (typeof bars === "number") return bars;
    return fallback;
  };
  return { startBar: barAt("start", 0), endBar: barAt("end", Infinity) };
}

function chordWriteRange(params: Record<string, unknown>, beatsPerBar: number, bpm: number): [number, number] {
  const { startBar, endBar } = resolveMutationBarRange(params, beatsPerBar, bpm);
  const count = Array.isArray(params.chords) ? params.chords.length : 0;
  const beatsPerChord = typeof params.beats_per_chord === "number" ? params.beats_per_chord :
    Number.isFinite(endBar) && count ? Math.max(0.5, (endBar - startBar) * beatsPerBar) / count : 4;
  return [startBar, Math.min(endBar, startBar + count * beatsPerChord / beatsPerBar)];
}

function arrangerRange(snap: ReturnType<MusicInvariantsMemory["snapshot"]>, params: Record<string, unknown>): [number, number] | undefined {
  if (["start_beat", "end_beat", "start_seconds", "end_seconds"].some((key) => params[key] !== undefined)) return undefined;
  if (params.section_id !== undefined) {
    if (typeof params.section_id !== "string" || !params.section_id || params.start_bar !== undefined || params.end_bar !== undefined) return undefined;
    const matches = snap.sections.filter((section) => section.id === params.section_id);
    if (matches.length !== 1) return undefined;
    return validBarRange(matches[0]!.start_bar, matches[0]!.end_bar);
  }
  return validBarRange(params.start_bar, params.end_bar);
}

function validBarRange(start: unknown, end: unknown): [number, number] | undefined {
  return typeof start === "number" && typeof end === "number" &&
    Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start ? [start, end] : undefined;
}

function copyDestinationRange(params: Record<string, unknown>): [number, number] | undefined {
  const source = validBarRange(params.src_start_bar, params.src_end_bar);
  const dst = params.dst_start_bar;
  return source && typeof dst === "number" ? validBarRange(dst, dst + source[1] - source[0]) : undefined;
}

function requestedTracks(params: Record<string, unknown>): string[] {
  return Array.isArray(params.track_ids) ? params.track_ids.filter((id): id is string => typeof id === "string" && !!id) : [];
}

function copiedAccompaniment(body: Record<string, unknown>, params: Record<string, unknown>,
  roleMap: Record<string, string>): boolean {
  if (body.no_op_reason || body.copied_notes === 0) return false;
  const tracks = Array.isArray(body.tracks_updated) ? body.tracks_updated :
    Array.isArray(body.effective_track_ids) ? body.effective_track_ids.map((track_id) => ({ track_id })) :
    requestedTracks(params).map((track_id) => ({ track_id }));
  const roles = tracks.map((entry: any) => roleMap[String(entry?.track_id)] ?? entry?.role)
    .filter((role): role is string => typeof role === "string");
  return roles.length > 0 && roles.every((role) => ["bass", "harmony", "drums"].includes(role.toLowerCase()));
}

function excludedRoles(params: Record<string, unknown>): string[] {
  return Array.isArray(params.exclude_roles) ? params.exclude_roles.map((role) => String(role).toLowerCase()) : [];
}

function glueTargetTracks(snap: ReturnType<MusicInvariantsMemory["snapshot"]>,
  params: Record<string, unknown>): [string, string][] {
  const roles = activeGlueRoles(snap.active_arranger);
  const tracks = Object.entries(snap.role_map ?? {}).filter(([, role]) => roles.includes(role));
  if (params.track_ids === undefined) return tracks;
  if (!Array.isArray(params.track_ids) ||
    !params.track_ids.every((id: unknown) => tracks.some(([track]) => track === id))) return [];
  const requested = new Set(params.track_ids);
  return tracks.filter(([track]) => requested.has(track));
}

function checkGlueLocks(snap: ReturnType<MusicInvariantsMemory["snapshot"]>, tool: string,
  params: Record<string, unknown>): LockViolationResult | undefined {
  const requestedRange = arrangerRange(snap, params);
  const range = requestedRange && (params.section_id !== undefined
    ? snap.sections.filter((section) => section.id === params.section_id).length === 1
    : snap.sections.filter((section) => section.start_bar === requestedRange[0] &&
      section.end_bar === requestedRange[1]).length === 1)
    ? requestedRange : undefined;
  const targets = glueTargetTracks(snap, params);
  const [start, end] = range ?? [0, Math.max(snap.total_bars, ...snap.locked_scopes.map((lock) => lock.end_bar))];
  const locks = snap.locked_scopes.filter((lock) => start < lock.end_bar && end > lock.start_bar &&
    (!range || lock.target === "all" || targets.some(([track, role]) =>
      lock.target === track || role === lock.target.toLowerCase())));
  if (range && targets.length && !locks.length) return undefined;
  return { blocked: true, tool, target: locks[0]?.target ?? activeGlueRoles(snap.active_arranger).join(","), start_bar: start, end_bar: end, locks };
}

function checkArrangementTracks(memory: MusicInvariantsMemory, tool: string, range: [number, number] | undefined,
  params: Record<string, unknown>, delegated: boolean): LockViolationResult | undefined {
  const snap = memory.snapshot();
  const [start, end] = range ?? [0, Math.max(...snap.locked_scopes.map((lock) => lock.end_bar))];
  const overlapping = memory.findOverlappingLocks("all", start, end);
  const explicit = requestedTracks(params);
  const excluded = new Set([...excludedRoles(params), ...(delegated ? ["lead"] : [])]);
  const map = snap.role_map ?? {};
  const mappedTracks = Object.keys(map);
  const candidates = explicit.length ? explicit : (delegated || excluded.size > 0) && mappedTracks.length ? mappedTracks : undefined;
  const locks = overlapping.filter((lock) => {
    if (!range || lock.target === "all" || (!delegated && !excluded.size && !explicit.length)) return true;
    if (!candidates) {
      return true;
    }
    if (!explicit.length && !delegated && !Object.hasOwn(map, lock.target) &&
      !Object.values(map).includes(lock.target.toLowerCase())) return true;
    return candidates.some((track) => {
      const role = Object.hasOwn(map, track) ? map[track] : undefined;
      if (role && excluded.has(role)) return false;
      if (lock.target === track) return true;
      if (!delegated && !excluded.size) return snap.track_roles[track] === lock.target.toLowerCase();
      // An unmapped candidate may belong to any locked role.
      return role === lock.target.toLowerCase() || (!role && !Object.hasOwn(snap.track_roles, lock.target));
    });
  });
  return locks.length ? { blocked: true, tool, target: locks[0]!.target, start_bar: start, end_bar: end, locks } : undefined;
}

function checkSingleMutationLock(
  memory: MusicInvariantsMemory,
  toolName: string,
  params: Record<string, unknown>,
): LockViolationResult | undefined {
  const snap = memory.snapshot();
  if (toolName === "music_arrange" && params.action === "apply_arranger_stage" && params.stage === "glue") {
    return checkGlueLocks(snap, toolName, params);
  }
  if (snap.locked_scopes.length === 0) return undefined;
  const beatsPerBar = (snap.meter.numerator || 4) * (4 / (snap.meter.denominator || 4));
  const action = typeof params.action === "string" ? params.action : "";

  if (toolName === "music_arrange" && action === "apply_arranger_stage") {
    return checkArrangementTracks(memory, toolName, arrangerRange(snap, params), params, true);
  }

  if (toolName === "music_arrange" && action === "copy_section") {
    return checkArrangementTracks(memory, toolName, copyDestinationRange(params), params, false);
  }

  if (toolName === "music_arrange" && action === "apply_transition") {
    const boundary = typeof params.boundary_bar === "number" ? params.boundary_bar : 0;
    const trBars = typeof params.transition_bars === "number" ? params.transition_bars : 1;
    const kind = typeof params.kind === "string" ? params.kind : "";
    const roundBeat = (beat: number) => Math.round(beat * 10_000) / 10_000;
    const beat = boundary * beatsPerBar;
    const startBar = roundBeat(kind === "cymbal_crash" ? beat : Math.max(0, beat - Math.max(0.5, trBars * beatsPerBar))) / beatsPerBar;
    const endBar = roundBeat(kind === "cymbal_crash" ? beat + 1 : beat) / beatsPerBar;
    if (endBar <= startBar) return undefined;
    const targets = Array.isArray(params.track_ids) ? params.track_ids.map(String) : [];
    if (targets.length) {
      for (const target of targets) {
        const locks = memory.findOverlappingLocks(target, startBar, endBar);
        if (locks.length) return { blocked: true, tool: toolName, target, start_bar: startBar, end_bar: endBar, locks };
      }
      return undefined;
    }
    const locks = memory.findOverlappingLocks("all", startBar, endBar).filter((lock) => {
      const role = snap.track_roles[lock.target] ?? lock.target.toLowerCase();
      return !["drums", "bass", "harmony", "strings", "lead"].includes(role) || transitionAllowsRole(kind, role);
    });
    return locks.length ? { blocked: true, tool: toolName, target: locks[0]!.target, start_bar: startBar, end_bar: endBar, locks } : undefined;
  }

  let target: string | undefined;
  if (toolName === "music_revise" || toolName === "music_midi_range_replace" || toolName === "music_midi_edit") {
    target = typeof params.track_id === "string" ? params.track_id : "all";
  } else if (toolName === "music_arrange" && (action === "edit_midi" || action === "expand_chords")) {
    target = typeof params.track_id === "string" ? params.track_id : "all";
  } else if (toolName === "music_project" && action === "cherry_pick") {
    target = typeof params.track_id === "string" ? params.track_id : "all";
  } else if (toolName === "music_project" && action === "checkpoint_restore") {
    target = "all";
  } else {
    return undefined;
  }

  const { startBar, endBar } = resolveMutationBarRange(params, beatsPerBar, snap.bpm);
  const ranges: Array<[number, number, boolean?]> =
    toolName === "music_midi_edit" || action === "edit_midi" ? midiEventRanges(params, beatsPerBar) :
    action === "checkpoint_restore" ? [[0, Infinity]] :
    action === "expand_chords" ? [chordWriteRange(params, beatsPerBar, snap.bpm)] : [[startBar, endBar]];
  for (const [start, end, point] of ranges) {
    if (!point && end <= start) continue;
    const locks = memory.findOverlappingLocks(target, start, end, point);
    if (locks.length) return { blocked: true, tool: toolName, target, start_bar: start, end_bar: end === Infinity ? Math.max(...locks.map((lock) => lock.end_bar)) : end, locks };
  }
  return undefined;
}

/**
 * Hard-enforces MusicInvariantsMemory locked scopes before any mutating MCP call is executed,
 * including recursively expanding every step inside `music_batch`.
 */
export function checkLockedScopeViolation(
  memory: MusicInvariantsMemory | undefined,
  toolName: string,
  params: Record<string, unknown>,
): LockViolationResult | undefined {
  if (!memory) return undefined;
  if (toolName === "music_batch") {
    const projected = MusicInvariantsMemory.fromSnapshot(memory.snapshot());
    const walk = (steps: Record<string, unknown>[]): LockViolationResult | undefined => {
      for (const step of steps) {
        const stepTool = String(step.op ?? "");
        const hit = stepTool === "music_batch" ? walk(normalizeBatchSteps(step.steps)) :
          checkSingleMutationLock(memory, stepTool, step) ?? checkSingleMutationLock(projected, stepTool, step);
        if (hit) return hit;
        if (stepTool === "music_set_timeline" || (stepTool === "music_project" && step.action === "set_timeline")) {
          projected.updateTimeline({
            bpm: Number(step.bpm), numerator: Number(step.numerator), denominator: Number(step.denominator),
          });
        }
        if (stepTool === "music_arrange" && step.action === "setup_from_blueprint") {
          projected.setSections([]).setRoleMap({});
        }
      }
      return undefined;
    };
    return walk(normalizeBatchSteps(params.steps));
  }
  return checkSingleMutationLock(memory, toolName, params);
}

function syncArrangementSpec(memory: MusicInvariantsMemory, raw: unknown): void {
  const spec = raw as Record<string, any> | undefined;
  if (!spec || !Array.isArray(spec.section_plans) || !spec.groove_grid) {
    memory.clearArrangementSpec();
    return;
  }
  const grid = spec.groove_grid;
  const breathBars = grid.phrase_breath_bars;
  const positions = Array.isArray(breathBars) ? breathBars : undefined;
  const cadence = positions ? (positions.length > 1 ? positions[1] - positions[0] : positions[0] ?? 0) : breathBars;
  try {
    memory.setArrangementSpec({
      policy_id: spec.policy_id,
      taste_profile_id: spec.taste_profile_id,
      groove_provider_id: spec.groove_provider_id,
      arrangement_preset: spec.arrangement_preset,
      section_realizer_overrides: spec.section_realizer_overrides,
      groove_grid: {
        beats_per_bar: grid.beats_per_bar,
        steps_per_bar: grid.steps_per_bar,
        primary_accents: grid.primary_accents,
        secondary_accents: grid.secondary_accents,
        phrase_breath_bars: cadence,
        ...(positions ? { phrase_breath_bar_positions: positions } : {}),
      },
      section_budgets: spec.section_plans.map((section) => ({
        section_id: section?.section_id,
        max_active_layers: section?.max_active_layers,
        foreground: section?.functional_layers?.foreground,
        effective_active_roles: section?.effective_active_roles,
      })),
    });
  } catch {
    // Treat malformed optional metadata as absent while keeping the successful blueprint.
    memory.clearArrangementSpec();
  }
}

function recordLeadMotif(memory: MusicInvariantsMemory, sectionId: string, start: number, end: number,
  notes: Array<{ pitch: number; start: number; length: number }>): boolean {
  const phrase = notes.filter((note) => Number.isInteger(note.pitch) && note.start >= start && note.start < end)
    .sort((a, b) => a.start - b.start).slice(0, 8);
  if (phrase.length < 2) return false;
  const beats = (value: number) => Number(value.toFixed(2));
  const summary = phrase.map((note) => `${note.pitch}@${beats(note.start - start)}/${beats(note.length)}`).join(" ");
  memory.upsertMotif({ motif_id: "lead_theme", section_id: sectionId, role: "lead", summary: `Pitch@beat/length: ${summary}` });
  return true;
}

export function syncMusicMemoryFromResult(
  musicMemory: MusicInvariantsMemory,
  body: Record<string, unknown>,
  tool = "",
  params: Record<string, unknown> = {},
  revision?: number,
): boolean {
  if (projectIndependentOperation(tool, params) || ["audio_reading", "audio_transcription_providers", "audio_transcription", "audio_style_learning", "audio_form_learning"].includes(String(body.report_kind))) return false;
  const before = musicMemory.snapshot();
  const action = String(params.action ?? "");
  if (tool === "music_style" && action === "seam_list") return false;
  const arrangerStage = tool === "music_arrange" && action === "apply_arranger_stage" && isDelegatableArrangerStage(params.stage)
    ? params.stage : undefined;
  if (arrangerStage === "glue" && needsRecovery(body)) {
    musicMemory.setRecoveryRequired(true);
    return before.hash !== musicMemory.snapshot().hash;
  }
  const lifecycleSwitch = ["create", "open"].includes(action) && tool === "music_project" ||
    ["music_create_project", "music_open_project"].includes(tool);
  const sessionId = typeof body.session_id === "string" ? body.session_id : undefined;
  const currentRevision = typeof body.revision === "number" ? body.revision : revision;
  const stemAudit = tool === "music_analyze" && params.mode === "stem_audit";
  // Batch steps can omit status on successful responses.
  const succeeded = (body.status === undefined || body.status === "succeeded") && !body.error_code && !needsRecovery(body);
  if (!musicMemory.bindSession(sessionId, tool === "music_batch" ? undefined : currentRevision, lifecycleSwitch && succeeded)) return false;
  if (succeeded && (lifecycleSwitch || (tool === "music_project" && action === "close") || tool === "music_close_project")) {
    musicMemory.clearArrangementSpec();
  }
  if (tool === "music_batch") {
    const requested = normalizeBatchSteps(params.steps);
    const steps = Array.isArray(body.steps) ? body.steps : [];
    for (const [index, step] of steps.entries()) {
      const request = requested[step?.index ?? index];
      const response = step?.response;
      if (request && response && typeof response === "object" && (response.partial_failure && request.op === "music_batch" ||
        !response.error_code && !needsRecovery(response) && !["failed", "rejected"].includes(response.status))) {
        const exportStep = request.action === "export_wav" || request.op === "music_export_artifact";
        const stepRevision = index === steps.length - 1 && !exportStep ? currentRevision : undefined;
        syncMusicMemoryFromResult(musicMemory, response, String(request.op), request, stepRevision);
      }
    }
    musicMemory.bindSession(undefined, currentRevision);
    return before.hash !== musicMemory.snapshot().hash;
  }

  const setup = tool === "music_arrange" && action === "setup_from_blueprint";
  if (setup) {
    musicMemory.setRoleMap({});
    musicMemory.clearTransitions();
    musicMemory.setSongStage("blueprint_loaded");
  }
  if (body.role_map && typeof body.role_map === "object" && !Array.isArray(body.role_map)) {
    musicMemory.setRoleMap(body.role_map as Record<string, unknown>);
  }
  const packCatalogWrite = tool === "music_sound" && ["pack_import", "pack_export", "pack_delete"].includes(action);
  const wroteProject = !isReadOnlyMusicTool(tool, params) && !packCatalogWrite &&
    !["music_style", "music_audition_render", "music_export_artifact", "music_audition"].includes(tool) &&
    !stemAudit && action !== "checkpoint_save" && body.idempotent_hit !== true && body.idempotent_replay !== true;
  if (tool && wroteProject) musicMemory.invalidateEvidence();
  const mutated = succeeded && body.idempotent_hit !== true && body.idempotent_replay !== true && !body.no_op_reason;
  if (mutated && ((tool === "music_sound" && ["bind", "pack_apply"].includes(action)) || tool === "music_bind_sound" || setup)) {
    musicMemory.invalidateCalibrationEvidence();
    musicMemory.invalidateAnchorGate();
  }
  if (mutated && (tool === "music_mix" || tool === "music_mix_update")) musicMemory.invalidateAnchorAudioGate();
  let changed = false;
  if (typeof body.bpm === "number") {
    musicMemory.updateTimeline({ bpm: body.bpm });
    changed = true;
  }
  if (body.timeline && typeof body.timeline === "object") {
    const tl = body.timeline as Record<string, any>;
    musicMemory.updateTimeline({ bpm: tl.bpm, numerator: tl.numerator, denominator: tl.denominator });
    changed = true;
  }
  const blueprint = tool === "music_style" && action === "blueprint";
  const previewOfConfiguredArrangement = blueprint && Object.keys(before.role_map ?? {}).length > 0;
  if (succeeded && (setup || (blueprint && !previewOfConfiguredArrangement && (body.blueprint || body.arrangement_spec !== undefined)))) {
    syncArrangementSpec(musicMemory, body.arrangement_spec);
  }
  if (!previewOfConfiguredArrangement && typeof body.style_id === "string") {
    musicMemory.setActiveStyle(body.style_id);
    changed = true;
  }
  if (!previewOfConfiguredArrangement && typeof body.form_id === "string") {
    musicMemory.setActiveForm(body.form_id, typeof body.anchor_section_id === "string" ? body.anchor_section_id : undefined);
    changed = true;
  }
  if (!previewOfConfiguredArrangement && body.blueprint && typeof body.blueprint === "object") {
    const bp = body.blueprint as Record<string, any>;
    if (typeof bp.style_id === "string") musicMemory.setActiveStyle(bp.style_id);
    if (typeof bp.form_id === "string" || typeof bp.anchor_section_id === "string") {
      musicMemory.setActiveForm(
        typeof bp.form_id === "string" ? bp.form_id : undefined,
        typeof bp.anchor_section_id === "string" ? bp.anchor_section_id : undefined,
      );
    }
    musicMemory.updateTimeline({
      key: bp.key,
      mode: bp.mode,
      bpm: bp.bpm,
      numerator: bp.meter?.numerator,
      denominator: bp.meter?.denominator,
      total_bars: bp.total_bars,
    });
    if (Array.isArray(bp.sections)) {
      musicMemory.setSections(
        bp.sections.map((s: any) => {
          const name = String(s.name ?? "Section");
          const previous = setup ? undefined : before.sections.find((section) =>
            (section.id ?? section.name) === (s.id ?? name) && section.start_bar === s.start_bar && section.end_bar === s.end_bar);
          return {
            ...(typeof s.id === "string" ? { id: s.id } : {}),
            name,
            ...(typeof s.role === "string" ? { role: s.role } : {}),
            start_bar: Number(s.start_bar ?? 0),
            end_bar: Number(s.end_bar ?? 0),
            ...(typeof (s.energy ?? s.energy_target) === "number" ? { energy_target: Number(s.energy ?? s.energy_target) } : {}),
            ...(s.relation_to && typeof s.relation_to === "object" ? { relation_to: s.relation_to } : {}),
            ...(Array.isArray(s.active_roles) ? { active_roles: s.active_roles } : {}),
            ...(typeof s.transition_out === "string" ? { transition_out: s.transition_out } : {}),
            melody_directive: s.melody_directive ?? defaultMelodyDirective({ name, role: s.role, relation_to: s.relation_to }),
            accompaniment_done: previous?.accompaniment_done,
            lead_done: previous?.lead_done,
            glue_done: previous?.glue_done,
            status: previous?.progress ?? previous?.status ?? "pending",
          };
        }),
      );
      if (musicMemory.snapshot().song_stage === "idle") {
        musicMemory.setSongStage("blueprint_loaded");
      }
    }
    changed = true;
  }
  const snap = musicMemory.snapshot();
  const noOpGlue = arrangerStage === "glue" && body.no_op_reason === "no_glue_events_in_target_range";
  if (arrangerStage &&
    !snap.recovery_required && !needsRecovery(body) && (!body.no_op_reason || noOpGlue) &&
    !body.error_code && !["failed", "rejected"].includes(String(body.status)) &&
    (noOpGlue || !Array.isArray(body.effective_track_ids) || body.effective_track_ids.length > 0)) {
    const range = arrangerRange(snap, params);
    const coveredGlueRoles = new Set<string>();
    if (arrangerStage === "glue" && body.status === "succeeded" && Array.isArray(body.section_ids)) {
      const exclusions = new Set(excludedRoles(params));
      const excludedTracks = new Set(Array.isArray(body.excluded_track_ids) ? body.excluded_track_ids : []);
      const targets = new Map(glueTargetTracks(snap, params).filter(([track, role]) =>
        !exclusions.has(role) && !excludedTracks.has(track)));
      const effectiveTracks = Array.isArray(body.effective_track_ids) ? body.effective_track_ids : [];
      // A valid empty recipe covers the selected targets. Wave 1 reports actual writes otherwise.
      if (noOpGlue && !effectiveTracks.length) {
        for (const role of targets.values()) coveredGlueRoles.add(role);
      } else if (!noOpGlue && effectiveTracks.every((track) => targets.has(track))) {
        for (const track of effectiveTracks) coveredGlueRoles.add(targets.get(track)!);
      }
    }
    if (range) {
      const roles = activeGlueRoles(snap.active_arranger);
      for (const section of snap.sections) {
        if (section.start_bar < range[0] || section.end_bar > range[1] ||
          (Array.isArray(body.section_ids) && !body.section_ids.includes(section.id ?? section.name))) continue;
        if (arrangerStage === "glue") {
          const required = (section.active_roles ?? []).filter((role) => roles.includes(role));
          if (section.status === "locked" || !section.accompaniment_done || (sectionNeedsLead(section) && !section.lead_done) ||
            !required.length || !required.every((role) => coveredGlueRoles.has(role))) continue;
        }
        musicMemory.markSectionPart(section.id ?? section.name, arrangerStage);
      }
      if (arrangerStage === "accompaniment") {
        musicMemory.setSongStage(sectionProgressStage(musicMemory.snapshot().sections, snap.anchor_section_id, snap.transition_ids?.length ?? 0));
      }
    }
  }
  if (action === "checkpoint_restore") {
    musicMemory.clearTransitions();
    for (const section of snap.sections) musicMemory.updateSectionStatus(section.id ?? section.name, "pending");
    if (snap.sections.length) musicMemory.setSongStage("blueprint_loaded");
  }
  const beatsPerBar = snap.meter.numerator * 4 / snap.meter.denominator;
  let edited: Array<[number, number, boolean?]> = [];
  if (arrangerStage !== "glue" && typeof body.dst_start_bar === "number" && typeof body.dst_end_bar === "number") {
    edited = [[body.dst_start_bar, body.dst_end_bar]];
  } else if (tool === "music_midi_edit" || action === "edit_midi") {
    edited = midiEventRanges(params, beatsPerBar);
  } else if (action === "expand_chords" && typeof body.generated_notes === "number" && body.generated_notes > 0) {
    edited = [chordWriteRange(params, beatsPerBar, snap.bpm)];
  } else if (tool === "music_revise" || tool === "music_midi_range_replace" || action === "cherry_pick") {
    const { startBar, endBar } = resolveMutationBarRange(params, beatsPerBar, snap.bpm);
    edited = [[startBar, endBar]];
  }
  if (edited.length && snap.sections.length) {
    const roleMap = snap.role_map ?? {};
    const target = typeof params.track_id === "string" ? params.track_id : undefined;
    const role = target ? roleMap[target] ?? snap.track_roles[target] : undefined;
    const copiesAccompaniment = action === "copy_section" && copiedAccompaniment(body, params, roleMap);
    const notes = Array.isArray(params.notes) ? params.notes.filter((note) => Number.isFinite(note?.start) && note.length > 0) : [];
    let needsMotif = mutated && !snap.motifs.length && role === "lead" &&
      (tool === "music_midi_edit" || action === "edit_midi");
    for (const section of snap.sections) {
      const overlaps = edited.some(([start, end, point]) => start < section.end_bar && (point ? start >= section.start_bar : end > section.start_bar));
      if (!overlaps) continue;
      const sectionId = section.id ?? section.name;
      if (copiesAccompaniment && edited.some(([start, end]) => start <= section.start_bar && end >= section.end_bar)) {
        musicMemory.markSectionPart(sectionId, "accompaniment");
      } else if (role && role !== "unknown" &&
        notes.some((note) => note.start / beatsPerBar >= section.start_bar && note.start / beatsPerBar < section.end_bar)) {
        if (needsMotif && sectionNeedsLead(section)) {
          needsMotif = !recordLeadMotif(musicMemory, sectionId, section.start_bar * beatsPerBar,
            Math.min(section.end_bar, section.start_bar + 4) * beatsPerBar, notes);
        }
        musicMemory.markSectionPart(sectionId, role === "lead" ? "lead" : "accompaniment");
      } else if (action === "expand_chords" && role && role !== "unknown" && role !== "lead") {
        musicMemory.markSectionPart(sectionId, "accompaniment");
      } else if (!section.active_roles && section.accompaniment_done === undefined && section.lead_done === undefined &&
        action !== "copy_section" && !snap.role_map) {
        musicMemory.updateSectionStatus(section.id ?? section.name, "drafted");
      }
    }
    musicMemory.setSongStage(sectionProgressStage(musicMemory.snapshot().sections, snap.anchor_section_id, snap.transition_ids?.length ?? 0));
  }
  const gate = snap.anchor_gate;
  const anchorId = snap.anchor_section_id ?? gate?.section_id;
  const anchorSection = snap.sections.find((section) => (section.id ?? section.name) === anchorId);
  const anchor = anchorSection ?? (gate?.section_id === anchorId ? gate : undefined);
  if (mutated && gate && anchor) {
    const targetRange = arrangerStage ? arrangerRange(snap, params) :
      action === "copy_section" && !edited.length ? copyDestinationRange(params) : undefined;
    const affected = targetRange ? [targetRange] : edited;
    if (affected.some(([start, end, point]) => start < anchor.end_bar &&
      (point ? start >= anchor.start_bar : end > anchor.start_bar))) musicMemory.invalidateAnchorGate();
  }
  if (succeeded && !snap.recovery_required && currentRevision !== undefined) {
    if (tool === "music_analyze" && (params.mode === "midi" || params.mode === undefined) && gate) {
      // Symbolic warnings are evidence only. The form audit owns the repair_pending stage.
      musicMemory.setAnchorGate({ ...gate, midi_revision: currentRevision });
    }
    if (stemAudit && anchorId && anchor && sessionId && typeof body.passed === "boolean" &&
      Array.isArray(body.blocking_flags) && body.blocking_flags.every((flag: unknown) => typeof flag === "string")) {
      const range = body.range && typeof body.range === "object" ? body.range as Record<string, unknown> : body;
      const audited = validBarRange(range.start_bar, range.end_bar);
      if (audited && audited[0] <= anchor.start_bar && audited[1] >= anchor.end_bar) {
        const policyId = typeof body.policy_id === "string" && body.policy_id ? body.policy_id : undefined;
        if (snap.calibration_evidence && policyId && policyId !== snap.calibration_evidence.policy_id) {
          musicMemory.invalidateCalibrationEvidence();
        }
        const sameAnchor = gate?.session_id === sessionId && gate.section_id === anchorId &&
          gate.start_bar === anchor.start_bar && gate.end_bar === anchor.end_bar;
        musicMemory.setAnchorGate({ session_id: sessionId, section_id: anchorId,
          start_bar: anchor.start_bar, end_bar: anchor.end_bar, midi_revision: sameAnchor ? gate.midi_revision : undefined,
          audio_revision: currentRevision, policy_id: policyId,
          passed: body.passed && body.blocking_flags.length === 0, blocking_flags: body.blocking_flags });
      }
    }
    if (tool === "music_sound" && action === "calibrate" && sessionId && typeof body.policy_id === "string" && body.policy_id) {
      // Wave 1 returns effective-binding fingerprints per deduplicated probe.
      const fingerprints = (Array.isArray(body.probes) ? body.probes : [])
        .map((probe) => probe?.binding_fingerprint).filter((value): value is string => typeof value === "string" && !!value).sort();
      const fingerprint = typeof body.binding_fingerprint === "string" && body.binding_fingerprint
        ? body.binding_fingerprint : fingerprints.join(":");
      if (snap.calibration_evidence && snap.calibration_evidence.policy_id !== body.policy_id) {
        musicMemory.invalidateCalibrationEvidence();
      }
      if (gate?.policy_id && gate.policy_id !== body.policy_id) {
        musicMemory.setAnchorGate({ ...gate, policy_id: body.policy_id });
        musicMemory.invalidateAnchorGate();
      }
      if (fingerprint) musicMemory.setCalibrationEvidence({ session_id: sessionId, revision: currentRevision,
        policy_id: body.policy_id, binding_fingerprint: fingerprint });
    }
  }
  const boundary = typeof body.boundary_bar === "number" ? body.boundary_bar :
    typeof params.boundary_bar === "number" ? params.boundary_bar : undefined;
  if (typeof body.transition_id === "string" && musicMemory.recordTransition(body.transition_id, boundary) && snap.sections.length) {
    musicMemory.setSongStage(canAuditSections(snap.sections) ? "form_audit_required" : "transitions_applied");
  }
  if (tool === "music_analyze" && params.mode === "form_audit" && Array.isArray(body.flag_codes) && Array.isArray(body.per_section) &&
    canAuditSections(snap.sections) && snap.sections.every((section) => (body.per_section as any[]).some((entry) =>
      entry?.start_bar === section.start_bar && entry?.end_bar === section.end_bar)) && musicMemory.recordEvidence("audit", currentRevision)) {
    const flags = new Set(body.flag_codes);
    musicMemory.setSongStage(flags.size ? "repair_pending" : "locked_export");
    if (!flags.size) for (const section of snap.sections) musicMemory.updateSectionStatus(section.id ?? section.name, "verified");
  }
  if ((action === "export_wav" || tool === "music_export_artifact") && typeof body.artifact === "string" &&
    typeof body.sha256 === "string" && body.non_silent === true &&
    !["start_bar", "end_bar", "start_beat", "end_beat", "start_seconds", "end_seconds", "track_id"].some((key) => params[key] !== undefined)) {
    musicMemory.recordEvidence("export", currentRevision);
  }
  const checkpoint = body.checkpoint_id ?? (action === "checkpoint_restore" ? params.checkpoint_id : undefined);
  if (typeof checkpoint === "string") {
    musicMemory.recordCheckpoint(checkpoint);
    changed = true;
  }
  if (Array.isArray(body.tracks)) {
    for (const tr of body.tracks as Array<Record<string, any>>) {
      if (typeof tr?.track_id === "string") {
        musicMemory.registerTrackRole(tr.track_id, snap.role_map?.[tr.track_id] ?? trackRole(tr));
        changed = true;
      }
    }
  }
  if (typeof body.track_id === "string" && (action === "create_track" || tool === "music_create_track")) {
    musicMemory.registerTrackRole(body.track_id, trackRole({ name: params.name, ...body }));
  }
  return changed || before.hash !== musicMemory.snapshot().hash;
}

export function isReadOnlyMusicTool(tool: string, params: Record<string, unknown>): boolean {
  if (projectIndependentOperation(tool, params) === "audio_transcription_providers") return true;
  if (params.save_as !== undefined || params.save === true || params.output_artifact !== undefined) return false;
  if (projectIndependentOperation(tool, params)) return true;
  if (["music_inspect", "music_session_summary", "music_discover", "music_sound_catalog", "music_analyze_audio", "music_analyze_midi"].includes(tool)) return true;
  if (tool === "music_analyze") return params.mode === "audio_read" || (params.mode !== "stem_audit" && (params.mode !== "style_profile" || !params.save_as));
  const action = String(params.action ?? "");
  if (tool === "music_project") return action === "checkpoint_list";
  if (tool === "music_sound") return ["catalog", "search", "validate", "calibrate", "pack_list", "pack_get"].includes(action);
  if (tool === "music_style") return ["list", "get", "blueprint", "seam_list", "form_list", "form_get", "arranger_list", "arranger_get"].includes(action) ||
    (action === "learn_arranger" && !params.save && !params.save_as);
  if (tool === "music_audition") return (params.action ?? params.transport) === "status";
  if (tool === "music_audition_render") return action === "audition" && (params.transport_action ?? params.transport ?? "status") === "status";
  return false;
}

export function capabilityResultBody(result: CapabilityResponse): Record<string, unknown> {
  const body = result.result && typeof result.result === "object" ? result.result : { result: result.result };
  return { ...body, status: result.status, ...(result.revision !== undefined ? { revision: result.revision } : {}),
    ...(result.error_code ? { error_code: result.error_code } : {}),
    ...(result.error_category ? { error_category: result.error_category } : {}),
    ...(result.retryable !== undefined ? { retryable: result.retryable } : {}),
    ...(result.recovery_hint ? { recovery_hint: result.recovery_hint } : {}),
    ...(result.rollback_status ? { rollback_status: result.rollback_status } : {}) };
}

/** Serialize preflight and execution across model and slash command entry points. */
export function createMusicToolExecutor(
  memory: MusicInvariantsMemory,
  onMemoryChanged?: () => Promise<void> | void,
  onRecoveryChanged?: (required: boolean, result: CapabilityResponse) => void,
) {
  let tail = Promise.resolve();
  let pendingWrites = 0;
  const seen = new Map<string, number | undefined>();
  const execute = (
    tool: string,
    params: Record<string, unknown>,
    request: CapabilityRequest,
    invoke: (request: CapabilityRequest) => Promise<CapabilityResponse>,
  ): Promise<CapabilityResponse> => {
    const readOnly = isReadOnlyMusicTool(tool, params);
    const audioRequest = !!projectIndependentOperation(tool, params);
    if (!readOnly) pendingWrites++;
    const dispatch = async (): Promise<CapabilityResponse> => {
      const arrangerStage = tool === "music_arrange" && params.action === "apply_arranger_stage";
      const isPackApply = (name: string, input: Record<string, unknown>) => name === "music_sound" && input.action === "pack_apply";
      const packApply = isPackApply(tool, params);
      const explicitOperation = arrangerStage || packApply;
      const expectedRevision = request.expected_revision ?? (explicitOperation && typeof params.expected_revision === "number" ? params.expected_revision : undefined);
      const operationId = explicitOperation && typeof params.operation_id === "string" ? params.operation_id : request.operation_id ?? request.operationId ?? "";
      const reply = (status: CapabilityResponse["status"], code: string, category: string, fields: Record<string, unknown> = {}): CapabilityResponse =>
        ({ operation_id: operationId, operationId, status, summary: code, error_code: code, error_category: category, result: fields });
      const before = memory.snapshot();
      const summary = tool === "music_session_summary" || (tool === "music_inspect" && [undefined, "summary"].includes(params.view as string | undefined));
      const scopedSummary = ["track_id", "start_bar", "end_bar", "start_beat", "end_beat", "start_seconds", "end_seconds"].some((key) => params[key] !== undefined);
      const rejectRecovery = () => reply("rejected", "recovery_required", "precondition", {
        recovery_condition: "RECOVERY_REQUIRED", recovery_hint: "read_current_session_summary_before_any_write",
      });
      const styleActions = (v2ToolSchemas.music_style.properties as { action: { enum: readonly unknown[] } }).action.enum;
      const invalidStyle = (name: string, input: Record<string, unknown>): boolean => name === "music_style" && !styleActions.includes(input.action);
      const batchSteps = tool === "music_batch" ? normalizeBatchSteps(params.steps) : [];
      const contains = (steps: Record<string, unknown>[], predicate: (name: string, input: Record<string, unknown>) => boolean): boolean =>
        steps.some((step) => predicate(String(step.op), step) ||
          (step.op === "music_batch" && contains(normalizeBatchSteps(step.steps), predicate)));
      const batchAudio = tool === "music_batch" && batchAudioOperation(params.steps);
      if (batchAudio) return reply("rejected", batchAudio + "_not_supported_in_batch", "invalid_input");
      if (invalidStyle(tool, params) || contains(batchSteps, invalidStyle)) return reply("rejected", "unknown_style_action", "invalid_input");
      if (before.recovery_required && !readOnly && !audioRequest) return rejectRecovery();
      const lock = audioRequest ? undefined : checkLockedScopeViolation(memory, tool, params);
      if (lock) return reply("rejected", "locked_scope_violation", "precondition", {
        ...lock, recovery_hint: "respect_locked_scopes_or_ask_user_to_unlock",
      });
      const explicitSession = typeof params.session_id === "string" ? params.session_id : undefined;
      const switchSession = tool === "music_project" && ["create", "open"].includes(String(params.action)) ||
        ["music_create_project", "music_open_project"].includes(tool);
      if (!audioRequest && !readOnly && !switchSession && before.session_id && explicitSession && before.session_id !== explicitSession) {
        return reply("rejected", "session_mismatch", "precondition");
      }
      // Integration checks a pack replay's operation ID before rejecting a stale revision.
      if (!audioRequest && !readOnly && !switchSession && !packApply && !contains(batchSteps, isPackApply) && before.revision !== undefined &&
        expectedRevision !== undefined && expectedRevision < before.revision) {
        return reply("rejected", "stale_expected_revision", "conflict", { revision: before.revision });
      }
      const disallowedDelegation = (name: string, input: Record<string, unknown>): boolean => {
        const active = before.active_arranger;
        return name === "music_arrange" && input.action === "apply_arranger_stage" && active !== undefined &&
          (active.mode !== "delegate_stage" || active.arranger_id !== input.arranger_id ||
            typeof input.stage !== "string" || !active.delegated_stages.includes(input.stage));
      };
      if (disallowedDelegation(tool, params) || contains(batchSteps, disallowedDelegation)) {
        return reply("rejected", "arranger_delegation_disabled", "precondition");
      }
      if (arrangerStage && (!arrangerRange(before, params) || !isDelegatableArrangerStage(params.stage) ||
        typeof params.arranger_id !== "string" || !params.arranger_id || !operationId.trim() ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision! < 0)) {
        return reply("rejected", "invalid_arranger_stage_request", "invalid_input");
      }
      const setup = tool === "music_arrange" && params.action === "setup_from_blueprint";
      const blueprintCall = tool === "music_style" && params.action === "blueprint" || setup;
      const discovery = { invoke };
      const arrangerId = typeof params.arranger_id === "string" ? params.arranger_id :
        before.arranger_explicit ? before.active_arranger?.arranger_id :
          typeof params.arrangement_preset === "string" && params.arrangement_preset ? GENERIC_SEAM_ARRANGER_ID : undefined;
      const arrangerMode = params.arranger_mode === "augment" || params.arranger_mode === "delegate_stage" ? params.arranger_mode :
        before.arranger_explicit && before.active_arranger?.arranger_id === arrangerId && before.active_arranger?.mode !== "generic"
          ? before.active_arranger?.mode : undefined;
      const selection = {
        arranger_id: arrangerId, mode: arrangerMode,
        style_id: typeof params.style_id === "string" ? params.style_id : before.active_style_id,
        form_id: typeof params.form_id === "string" ? params.form_id :
          setup && before.active_style_id === params.style_id && !before.role_map ? before.active_form_id : undefined,
      };
      const explicit = typeof params.arranger_id === "string" || before.arranger_explicit === true;
      let active: ActiveArranger | undefined;
      let forwarded = explicitOperation ? { ...request, operation_id: operationId, operationId, expected_revision: expectedRevision } : request;
      if (blueprintCall && !before.recovery_required) {
        if (arrangerId || selection.form_id) active = activeArrangerOf(await resolveArrangementStrategy(discovery, selection));
        if (typeof params.arranger_id === "string" && params.arranger_id !== "generic" && active?.mode === "generic") {
          return reply("rejected", "arranger_selection_unavailable", "precondition");
        }
        const input = { ...request.input as Record<string, unknown> };
        delete input.arranger_mode;
        delete input.arranger_id;
        if (active && active.mode !== "generic") {
          input.arranger_id = active.arranger_id;
          if (selection.form_id) input.form_id = selection.form_id;
        }
        forwarded = { ...request, input };
      }
      let result: CapabilityResponse;
      try {
        result = await invoke(forwarded);
      } catch (error) {
        if (tool === "music_style" && params.action === "learn_arranger") {
          result = reply("uncertain", "learn_arranger_result_pending_check", "uncertain", {
            retryable: false, recovery_hint: "check_arranger_library_before_retry",
          });
        } else {
          if (audioRequest || readOnly) throw error;
          const timeout = /timeout|timed out|deadline exceeded/iu.test(String(error));
          result = reply("uncertain", timeout ? "timeout" : "write_outcome_uncertain", "uncertain", {
            error: String(error), retryable: false, recovery_hint: "read_current_session_summary_before_any_write",
          });
        }
      }
      if (audioRequest) return result;
      let body = capabilityResultBody(result);
      if (setup && result.status === "succeeded" && !needsRecovery(body) && body.role_map &&
          typeof body.session_id !== "string") {
        const readback = await invoke({
          operation: "inspect_view", operation_id: `${operationId}:setup-readback`,
          input: { view: "summary", include_notes: false },
        }).catch(() => undefined);
        const confirmed = readback?.status === "succeeded" ? capabilityResultBody(readback) : undefined;
        if (typeof confirmed?.session_id === "string" && confirmed.session_id &&
            (!before.session_id || confirmed.session_id === before.session_id) &&
            Number.isSafeInteger(confirmed.revision) && Number(confirmed.revision) >= (before.revision ?? 0) &&
            Array.isArray(confirmed.tracks)) {
          body = { ...body, session_id: confirmed.session_id, revision: confirmed.revision };
          result = { ...result, revision: Number(confirmed.revision), result: body };
        } else {
          body = { ...body, revision: before.revision, recovery_condition: "RECOVERY_REQUIRED",
            recovery_hint: "read_current_session_summary_before_any_write" };
          result = { ...result, status: "uncertain", revision: before.revision, result: body };
          syncMusicMemoryFromResult(memory, body, tool, params, before.revision);
        }
      }
      const recovery = needsRecovery(body);
      const revision = typeof body.revision === "number" ? body.revision : undefined;
      const validRevision = Number.isSafeInteger(revision) && revision! >= (before.revision ?? 0);
      const validSummary = summary && !scopedSummary && typeof body.session_id === "string" && !!body.session_id &&
        (!before.session_id || body.session_id === before.session_id) && validRevision && Array.isArray(body.tracks);
      if (recovery) {
        memory.setRecoveryRequired(true);
        if (tool === "music_batch") syncMusicMemoryFromResult(memory, body, tool, params, result.revision);
        result = { ...result, status: result.status === "succeeded" ? "partial_failure" : result.status, result: {
          ...body, recovery_condition: "RECOVERY_REQUIRED",
          recovery_hint: body.recovery_hint ?? "read_current_session_summary_before_any_write",
        } };
        onRecoveryChanged?.(true, result);
      } else if (result.status === "succeeded") {
        if (before.recovery_required && validSummary) {
          memory.setRecoveryRequired(false);
          onRecoveryChanged?.(false, result);
        } else if (summary && !before.recovery_required && before.session_id && typeof body.session_id === "string" &&
          body.session_id !== before.session_id) {
          memory.setRecoveryRequired(true);
          result = rejectRecovery();
          onRecoveryChanged?.(true, result);
        }
        if (result.status === "succeeded" && (!before.recovery_required || validSummary) &&
          (readOnly || !operationId || !seen.has(operationId) || seen.get(operationId) !== revision)) {
          syncMusicMemoryFromResult(memory, body, tool, params, result.revision);
          if (blueprintCall && !before.recovery_required && body.blueprint &&
              (setup || !before.role_map || typeof params.arranger_id === "string")) {
            const after = memory.snapshot();
            if (!active && !setup) active = activeArrangerOf(await resolveArrangementStrategy(discovery, {
              ...selection, style_id: after.active_style_id, form_id: after.active_form_id,
            }));
            const current = memory.snapshot();
            if (current.active_arranger === before.active_arranger) memory.setActiveArranger(active ?? GENERIC_ARRANGER, explicit);
          }
          if (!readOnly && operationId) {
            seen.set(operationId, revision);
            if (seen.size > 256) seen.delete(seen.keys().next().value!);
          }
        }
      }
      if (before.hash !== memory.snapshot().hash) await onMemoryChanged?.();
      return result;
    };
    const result = tail.then(dispatch).finally(() => { if (!readOnly) pendingWrites--; });
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  return Object.assign(execute, {
    canSwitchArranger: () => pendingWrites === 0 && !memory.snapshot().recovery_required,
    switchArranger: async (active: ActiveArranger): Promise<boolean> => {
      if (pendingWrites || memory.snapshot().recovery_required) return false;
      memory.setActiveArranger(active, true);
      await onMemoryChanged?.();
      return true;
    },
  });
}

function needsRecovery(body: Record<string, unknown>): boolean {
  if (body.report_kind === "audio_reading" || [body.error_code, body.code].some((value) =>
    /^audio_(?:decode|read)_/iu.test(String(value)))) return false;
  if (body.partial_failure === true || body.recovery_condition === "RECOVERY_REQUIRED" ||
    [body.status, body.error_category, body.error_code, body.rollback_status].some((value) =>
      /^(uncertain|partial_failure|recovery_required)$|timeout|timed_out|deadline_exceeded/iu.test(String(value)))) return true;
  return Array.isArray(body.steps) && body.steps.some((step) => step?.response && needsRecovery(step.response));
}

/**
 * Keeps short clips without a configured arrangement free of director overhead.
 */
export function buildFullSongContextGuidance(memory: MusicInvariantsMemory | undefined): string | undefined {
  if (!memory) return undefined;
  const snap = memory.snapshot();
  if (!snap.sections.length || (!snap.anchor_gate && !snap.active_arranger && (snap.total_bars < 32 || snap.sections.length < 4))) return undefined;
  if (snap.recovery_required) return undefined;
  try {
    const next = new FullSongOrchestrator().planNextStep(memory);
    const arranger = snap.active_arranger;
    const status = `director_stage=${snap.song_stage} | arranger=${arranger?.arranger_id ?? "generic"}/${arranger?.mode ?? "generic"}`;
    if (!next) return canAuditSections(snap.sections) ? `${status} | Run form_audit over the complete form.` : status;
    const section = next.section;
    return [
      status,
      `next=${section.name}[${section.start_bar}-${section.end_bar}]:${next.action}`,
      JSON.stringify({
        stage: next.stage, section_id: section.id, accompaniment_done: section.accompaniment_done === true,
        lead_done: section.lead_done === true, glue_done: section.glue_done,
        melody_directive: next.melody_directive, motifs: next.motifs, params: next.params,
      }),
      next.guidance,
    ].join(" | ");
  } catch {
    return undefined;
  }
}
