import type { V2MusicToolName } from "./v2-tool-schemas.ts";

type Schema = Record<string, unknown>;

export interface V2ToolSchemaEgressOptions {
  /** Minimal for normal Desktop chat. Detailed for mixOnly, refining, independent Pi and discover replies. */
  readonly mix?: "minimal" | "detailed";
}

const VOCAL_PATCH_HINT = "For vocal_patch, first call music_inspect(view=vocal_edits) or music_analyze(mode=vocal_notes) for the patch schema.";

const MODEL_DESCRIPTIONS: Partial<Record<V2MusicToolName, string>> = {
  music_mix: "Edit only on request. gain_db and volume_db are absolute aliases. For a relative change, use the current gain plus the delta. " +
    "Use update for one track_id with top-level faders, effect or automation. Send effect and automation in separate updates. Never pass tracks to update. Track automation patches gain_db, pan or CC (by controller and channel). Empty points clears that lane. Automation overrides static gain or pan from its first point. " +
    "Use mix_composite for tracks, groups, sends, send_automation, returns, sidechains, master or dsp. Use effect_query, effect_attach, effect_set or effect_remove with node_id and a zero-based slot. Omitted fields preserve state. Supplied lists replace the scope. " +
    "Track-only input_trim_db and compressor blend require Schema 2.0 and mix_v022_fx_v1. See parameters for effect-specific ranges. Use a fresh operation_id after a validation error.",
  music_revise: "Revise an explicit track and one paired bar, beat, seconds or sec range. range_replace takes notes, cc (alias control_changes), and pitch_bend. " +
    "pitch_bend_curve needs increasing pitch_bend_points (0..1, values -8192..8191). Use project beats within one clip on clipped tracks. " +
    "connect_phrase needs expected_revision and a bar or beat range. Preserve breaths with breath_after onset beats. shared_pocket shares humanize onset jitter across tracks. " +
    "transpose needs semitones. reharmonize needs chords. demud lifts notes below min_mud_pitch by lift_semitones, capped by max_pitch. " +
    "Use either shape or legacy curve, and step_beats or legacy steps, for cc_envelope (2..128 points, last before range end). " +
    "For strum and groove_shift choose beats or ms. In velocity_curve, arch/swell use start as baseline and end as peak, and fade_out aliases diminuendo. " +
    "Use vocal_patch outside music_batch on the active non-mix candidate with region_id, operation_id, expected_revision and the source hash from vocal_notes.",
  music_style: "Style, form and arranger library. Use seam_list to discover arrangement presets, taste profiles, groove providers, realizers and balance policies. " +
    "For learn_reference_bundle, use a staged_ref and source_sha256. To recalibrate MIDI use bundle_id or preview_id with midi_overrides. " +
    "save_reference_bundle needs preview_id. Use bundle_id or preview_id for retrieval, pack suggestions and offline fact-draft export. " +
    "invalidate_reference_bundles needs source_sha256, analyzed_range_seconds and overrides. import_reference_tracks also needs expected_revision and reference_import with a stable import_id and selected raw track indexes. " +
    "Use authorized reference_path or artifact for learn_audio/learn_form_audio, with expected_sha256 and optional overrides. Run reference and audio learning actions outside music_batch. " +
    "Use learn_form or learn_arranger with reference_paths or from_current_session. learn_arranger also accepts reference_path or artifact. form_update takes form_id and form_patch. blueprint takes style_id and optional form, arranger and arrangement preferences.",
  music_arrange: "Build and rearrange tracks in place. Outside music_batch, preview_midi uses staged_ref and source_sha256. Re-preview after changing track_indexes, timeline_policy (apply only on an empty project) or trim_leading_silence. " +
    "import_midi echoes those fields, preview_id and expected_revision with a fresh UUID v4 import_id. Retry a lost response with identical arguments. After undo, use a new import_id. " +
    "For desktop_edit set track_id, edit_action=apply and edit_steps=[{op:clip_notes,clip_id,notes}]. Send only changed notes. Update notes with action=update, note_id, pitch, clip-source start, length and velocity. Delete with action=delete and note_id. Undo/redo use edit_steps=[] and current expected_revision. " +
    "For adjust_velocity confirm the track and half-open bar range first. edit_midi pitch_bend uses project beats within one clip. " +
    "rearrange_with_style needs style_recipe, the confirmed source_skeleton and skeleton_confirmed=true. Preserve locked Lead exactly unless authorized. " +
    "Only explicit top-level flags allow mix writes. apply_soundbox_mix permits recipe pan, calibrate_band permits stem calibration, and allow_effects and allow_automation permit those edits independently. Master FX also need allow_master and recipe opt-in. " +
    "copy_section requires exact track_ids. Set replace_target=false for merge or true for replace when requested. Ask if the occupied destination has no merge/replace decision.",
};

export function modelToolDescription(name: V2MusicToolName, description: string, options: V2ToolSchemaEgressOptions) {
  if (name === "music_mix" && options.mix === "minimal") {
    return "Only edit on request. volume_db (alias gain_db) is absolute. Use track_id or master. For composite routing, groups, send/master automation and effect slots call music_inspect(view=discover) for the full schema.";
  }
  return MODEL_DESCRIPTIONS[name] ?? description;
}

function minimalMixSchema(properties: Record<string, Schema>): Schema {
  const { action, track_id, volume_db, gain_db, pan, mute, solo, input_trim_db, automation,
    expected_revision, operation_id } = properties;
  return { type: "object", properties: { action, track_id, volume_db, gain_db, pan, mute, solo, input_trim_db,
    automation, expected_revision, operation_id,
    effect: { type: "object", description: "Call music_inspect(view=discover) for effect fields and ranges." },
  } };
}

function inlineMixSchema(schema: Schema): Schema {
  // The local validators repeat effect-specific branches at every insert site.
  // Declare the common fields there and keep their parameter catalog in one place.
  const { allOf: _localValidators, properties, items, ...wire } = schema;
  if (properties) {
    wire.properties = Object.fromEntries(Object.entries(properties as Record<string, Schema>).map(([key, field]) => {
      if (key !== "params" && key !== "parameters") return [key, inlineMixSchema(field)];
      return [key, {
        type: "object",
        properties: { blend: { type: "number", minimum: 0, maximum: 1 } },
        additionalProperties: { type: "number" },
      }];
    }));
  }
  if (items) wire.items = inlineMixSchema(items as Schema);
  return wire;
}

export function modelToolSchema(name: V2MusicToolName, schema: Schema, options: V2ToolSchemaEgressOptions): Schema {
  const properties = schema.properties as Record<string, Schema>;
  if (name === "music_mix") {
    if (options.mix === "minimal") return minimalMixSchema(properties);
    const wire = inlineMixSchema(schema);
    const fields = wire.properties as Record<string, Schema>;
    fields.tracks = { ...fields.tracks, description: "Requires action=mix_composite. Each row needs track_id. Put faders in mix, automation alongside mix, and use either effects[].parameters or a single effect." };
    const updateEffect = properties.effect.properties as Record<string, Schema>;
    fields.parameters = { ...fields.parameters, description: updateEffect.params.description };
    fields.action = { ...fields.action, description: "audio_learn_noise_profile requires track_id, region_id, start_sample, end_sample and expected_revision. Use music_inspect(view=noise_profiles) for existing profiles. In update.effect, send either params or parameters." };
    return wire;
  }
  if (name === "music_revise") {
    const { allOf: _localValidators, properties: _localProperties, ...wire } = schema;
    return {
      ...wire,
      properties: { ...properties, patch: { type: "object", description: VOCAL_PATCH_HINT } },
    };
  }
  if (name === "music_style" || name === "music_arrange") {
    const { allOf: _localValidators, ...wire } = schema;
    if (name === "music_style") {
      return { ...wire, properties: { ...properties,
        expected_revision: { type: "integer", minimum: 0, description: "Required for import_reference_tracks." },
      } };
    }
    return wire;
  }
  return schema;
}

export function modelVocalPatchSchema(properties: Record<string, Schema>): Schema {
  return {
    type: "object",
    description: "music_revise(action=vocal_patch). Supply expected_source_sha256 or its alias source_sha256 from vocal_notes. Call outside music_batch.",
    required: ["action", "track_id", "region_id", "operation_id", "expected_revision", "patch"],
    anyOf: [{ required: ["expected_source_sha256"] }, { required: ["source_sha256"] }],
    additionalProperties: false,
    properties: { action: { type: "string", const: "vocal_patch" }, ...properties },
  };
}
