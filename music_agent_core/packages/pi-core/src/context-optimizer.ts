import { technicalAuditFlags } from "../../music-domain/src/section-planner.ts";
import { readVocalReceipt } from "../../music-domain/src/music-memory.ts";
import { redactAudioReading } from "../../runtime-core/src/audio-reference.ts";
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import { hasScoreResult } from "./score-budget.ts";

// Structural Pi/host transcript subset. The host supplies domain policy because
// both tool-read-policy and memory-sync depend on normalizeBatchSteps here.
export interface CoreContextMessage {
  readonly role: string;
  readonly content: unknown;
  readonly api?: string;
  readonly usage?: Partial<ReturnType<typeof emptyUsage>>;
  readonly turnId?: string;
  readonly stopReason?: unknown;
  readonly errorMessage?: unknown;
  readonly toolCallId?: string;
  readonly tool_call_id?: string;
  readonly toolName?: string;
  readonly name?: string;
  readonly isError?: boolean;
  readonly details?: unknown;
  readonly structuredContent?: unknown;
}

export interface HistoryPolicy {
  readonly defaultApi?: string;
  readonly isReadOnly?: (tool: string, args: Record<string, unknown>) => boolean;
  readonly needsRecovery?: (body: Record<string, unknown>) => boolean;
  readonly isProtectedTurn?: (turn: readonly CoreContextMessage[], latest: boolean) => boolean;
  readonly recoveryPending?: boolean;
  readonly protectedSkills?: ReadonlyMap<string, string>;
  /** Only set false for a history known to exclude the live user turn. */
  readonly activeTurn?: boolean;
  readonly minKeep?: number;
}

export interface FoldOptions extends HistoryPolicy {
  readonly keepRecentToolTurns?: number;
  readonly contextWindowChars?: number;
  readonly maxSummaryChars?: number;
  readonly readbackScope?: {
    readonly sessionId?: string;
    readonly revision?: number;
    readonly isReadOnly: (tool: string, args: Record<string, unknown>) => boolean;
  };
}

export interface FoldResult {
  readonly messages: any[];
  readonly foldedCount: number;
  readonly savedChars: number;
}

export interface CacheStableContextResult extends FoldResult {
  readonly cacheStableSystemPrefix: boolean;
}

const COMPACT_DROP_KEYS = new Set(["notes", "cc", "pitch_bend", "pitch_bend_points", "control_changes", "raw", "debug", "automation"]);
const AUDIO_METRIC_KEYS = ["k_weighted_lufs", "spectrum_bands", "spectral_centroid_hz", "stereo_width"];
const MIDI_METRIC_KEYS = ["concurrent_harmonic_tracks_avg", "concurrent_harmonic_tracks_max"];
const MASTER_PEAK_KEYS = ["true_peak_dbtp", "true_peak_warning", "suggested_master_trim_db", "render_tail_mode"];
const ANALYSIS_EVIDENCE_KEYS = [
  ...MASTER_PEAK_KEYS, "true_peak_location",
  "policy_id", "range", "passed", "blocking_flags", "warnings", "lil_warnings",
  "ctnctr", "pcs", "harmony_metrics_status", "master_audio", "suggested_mix_deltas", "backing_balance", "ensemble_balance",
];

function boundedInspect(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.slice(0, 160);
  if (!value || typeof value !== "object") return value;
  if (depth >= 4) return Array.isArray(value) ? { count: value.length } : undefined;
  if (Array.isArray(value)) {
    const limit = depth >= 2 ? 8 : 24;
    return [...value.slice(0, limit).map((child) => boundedInspect(child, depth + 1)),
      ...(value.length > limit ? [{ omitted_count: value.length - limit }] : [])];
  }
  const entries = Object.entries(value);
  const priority = entries.filter(([key]) => ["session_id", "revision", "track_id", "track_name", "name", "role", "timeline", "tracks", "clips", "effects", "output_bus", "mix_buses", "mix_v025_bus_auto_v1", "note_count", "cc_count", "error_code", "recovery_hint"].includes(key));
  const other = entries.filter((entry) => !priority.includes(entry));
  return Object.fromEntries([...priority, ...other].slice(0, 24).flatMap<[string, unknown]>(([key, child]) => {
    if (depth === 2 && key === "clips" && Array.isArray(child)) {
      return [[key, child.map(clip => summarizeFields(clip, ["clip_id", "start", "length", "source_offset"]))]];
    }
    if (key === "tempo_map" && Array.isArray(child)) {
      return [["tempo_map_count", child.length], [key, child.slice(0, 4).map(point => summarizeFields(point, ["beat", "bpm", "curve"]))]];
    }
    if (key === "automation_summary" && child && typeof child === "object") {
      const summary = child as Record<string, unknown>;
      return [[key, { has_automation: summary.has_automation, overrides_static_after_first_point: true,
        active_parameters: Array.isArray(summary.active_parameters) ? summary.active_parameters.slice(0, 3) : [] }]];
    }
    if (key === "effects" && Array.isArray(child)) {
      return [[key, child.slice(0, 8).map(effect => ({
        ...summarizeFields(effect, ["effect_id", "bypassed", "spatial_mode"]),
        parameters: summarizeFields(effect?.parameters, Object.keys(effect?.parameters ?? {}).slice(0, 16)),
      }))]];
    }
    if ((key === "points" || key === "gain_automation") && Array.isArray(child)) {
      return [[key, child.slice(0, 8).map(point => summarizeFields(point, ["beat", "value", "curve"]))],
        ...(child.length > 8 ? [["point_count", child.length] as [string, number]] : [])];
    }
    if (key === "automation") return [];
    if (COMPACT_DROP_KEYS.has(key) && Array.isArray(child)) {
      return [[`${key}_count`, child.length], [key, child.slice(0, 16).map((event) => summarizeFields(event, EVENT_KEYS))]];
    }
    return COMPACT_DROP_KEYS.has(key) ? [] : [[key, boundedInspect(child, depth + 1)]];
  }));
}

const EVENT_KEYS = ["pitch", "start", "length", "velocity", "channel", "controller", "beat", "value"];
const SUMMARY_KEYS = ["op", "action", "mode", "view", "status", "operation_id", "session_id", "revision", "track_id",
  "style_id", "form_id", "arranger_id", "arranger_mode", "stage", "section_id", "expected_revision", "seed", "checkpoint_id",
  "transition_id", "effect_id", "artifact", "start_bar", "end_bar", "start_beat", "end_beat", "no_op_reason",
  "src_start_bar", "src_end_bar", "dst_start_bar", "dst_end_bar", "boundary_bar", "note_count", "cc_count", "pitch_bend_count", "generated_notes",
  "copied_notes", "added", "removed", "protection_passed", "partial_failure", "error_code", "recovery_condition"];

function summarizeFields(payload: unknown, keys = SUMMARY_KEYS): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};
  const record = payload as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") summary[key] = value.slice(0, 80);
    if (typeof value === "number" || typeof value === "boolean") summary[key] = value;
  }
  return summary;
}

function summarizeHistoricalPayload(payload: unknown, stepsLimit: number): Record<string, unknown> {
  const summary = summarizeFields(payload);
  if (!payload || typeof payload !== "object") return summary;
  const body = payload as Record<string, unknown>;
  const receipt = readVocalReceipt(body.vocal_receipt);
  if (receipt) summary.vocal_receipt = compactVocalReceipt(receipt, 4, body.vocal_receipt);
  if (body.mode === "vocal_notes" || body.view === "vocal_edits" || body.preview_kind === "vocal") {
    Object.assign(summary, pickDefined(body, ["project_revision", "candidate_revision", "preview_kind", "preview_generation",
      "region_id", "source_sha256", "start_frame", "end_frame", "has_more", "next_start_frame",
      "start_samples", "end_samples", "bypass_vocal_edit", "region_count"]));
    if (Array.isArray(body.regions)) summary.region_count ??= body.regions.length;
  }
  for (const key of ["notes", "cc", "pitch_bend", "pitch_bend_points", "control_changes", "tracks", "steps", "chords", "sections"]) {
    const value = body[key];
    if (Array.isArray(value)) summary[`${key}_count`] = value.length;
  }
  for (const key of ["track_ids", "effective_track_ids", "exclude_roles", "section_ids"]) {
    const value = body[key];
    if (Array.isArray(value)) summary[key] = value.slice(0, 6).map((id) => String(id).slice(0, 60));
  }
  if (stepsLimit && Array.isArray(body.steps)) {
    const resultSteps = body.steps.some((step) => step?.response && typeof step.response === "object");
    const steps = resultSteps ? body.steps : normalizeBatchSteps(body.steps);
    summary.steps = steps.slice(0, stepsLimit).map((step) => resultSteps ?
      { index: step?.index, ...summarizeHistoricalPayload(step?.response, 0) } : summarizeHistoricalPayload(step, 0));
  }
  return summary;
}

function compactSoundCatalog(payload: Record<string, unknown>): Record<string, unknown> {
  const rawCatalog = Array.isArray(payload.sound_catalog)
    ? payload.sound_catalog
    : Array.isArray(payload.sounds)
      ? payload.sounds
      : undefined;
  if (!rawCatalog) return payload;
  const compact = rawCatalog.slice(0, 4).map((sound: any) => {
    const presets = Array.isArray(sound?.presets) ? sound.presets : [];
    const index = Array.isArray(sound?.preset_index) ? sound.preset_index : undefined;
    return {
      sound_id: sound?.sound_id ?? sound?.id,
      availability: sound?.availability ?? "available",
      preset_count: sound?.preset_count ?? presets.length,
      ...pickDefined(sound, ["display_name", "name", "aliases", "tags", "format", "resource_digest"]),
      ...(index ? { index_columns: sound.index_columns, preset_index: index.slice(0, 4) } :
        { presets: presets.slice(0, 4).map((preset: any) => ({
          preset_id: preset?.preset_id ?? preset?.id,
          label: preset?.label ?? preset?.name,
          midi_channel: preset?.midi_channel,
          category: preset?.category,
        })) }),
    };
  });
  return {
    ...(payload.status !== undefined ? { status: payload.status } : {}),
    ...(payload.revision !== undefined ? { revision: payload.revision } : {}),
    ...pickDefined(payload, ["catalog_revision", "fallback"]),
    total: payload.total ?? rawCatalog.length,
    sound_catalog: compact,
    search_hint: 'Continue with music_sound(action="search"). Use query to find sounds or presets, then use next_offset or next_preset_offset from the search results.',
  };
}

export function isMidiWrite(tool: string, action: unknown): boolean {
  if (tool === "music_revise" && action === "vocal_patch") return false;
  return ["music_revise", "music_midi_edit", "music_midi_range_replace", "midi_edit", "midi_range_replace"].includes(tool) ||
    tool === "music_arrange" && ["edit_midi", "copy_section", "apply_arranger_stage", "adjust_velocity",
      "apply_bass_preview", "expand_chords"].includes(String(action));
}

// A write may include a legacy inline analysis. Only project the mutation receipt.
export function midiWriteReceipt(payload: Record<string, unknown>): Record<string, unknown> {
  const result = pickDefined(payload, [
    ...MASTER_PEAK_KEYS, "op", "action", "status", "session_id", "operation_id", "revision", "source_revision", "engine_revision",
    "project_revision", "candidate_revision", "staged", "undoable", "idempotent_hit", "idempotent_replay", "no_op_reason",
    "track_id", "track_ids", "effective_track_ids", "excluded_track_ids", "clip_id", "section_ids", "stage", "arranger_id",
    "start_bar", "end_bar", "start_beat", "end_beat", "dst_start_bar", "dst_end_bar", "src_start_bar", "src_end_bar",
    "locked_tracks", "locked_track_ids", "protection_passed", "protection_diff", "partial_failure", "technical_errors",
    "technical_anomalies", "boundary_notes_skipped", "notes_clamped", "clipped_overhang_count", "sustain_closed_tracks",
    "omitted_unmapped_accents", "notes_written", "cc_written", "changed_notes",
    "notes_changed", "generated_notes", "copied_notes", "transformed_notes", "generated_cc", "lifted_count", ...ERROR_KEYS,
  ]);
  for (const key of ["range", "written_range", "effective_range"]) {
    if (payload[key]) result[key] = summarizeFields(payload[key], ["start_bar", "end_bar", "start_beat", "end_beat", "start_seconds", "end_seconds"]);
  }
  const deltas = ["added", "removed", "updated"];
  Object.assign(result, summarizeFields(payload, deltas));
  if (payload.engine) result.engine = summarizeFields(payload.engine, deltas);
  if (Array.isArray(payload.tracks_updated)) result.tracks_updated = payload.tracks_updated.map(row =>
    summarizeFields(row, ["track_id", "notes_written", "cc_written", "copied_notes"]));
  for (const key of ["technical_flags", "flag_codes", "blocking_flags"]) {
    const flags = payload[key];
    if (!Array.isArray(flags)) continue;
    const failures = technicalAuditFlags(flags);
    if (failures.length) result[key] = failures;
  }
  if (Array.isArray(payload.diagnostic_flags)) {
    const errors = payload.diagnostic_flags.filter(flag => flag?.severity === "error");
    if (errors.length) result.diagnostic_flags = errors;
  }
  if (Array.isArray(payload.warnings)) {
    const warnings = payload.warnings.filter(w => w?.severity === "error" || typeof w === "string" && w.includes("overhanging note"));
    if (warnings.length) result.warnings = warnings;
  }
  return result;
}

function compactBatchPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  const compactSteps = steps.map((step: any, idx: number) => {
    const resp = (step?.response && typeof step.response === "object" ? step.response : step) as Record<string, unknown>;
    const out: Record<string, unknown> = {
      ...writeEvidence(step),
      ...writeEvidence(resp),
      index: step?.index ?? idx,
      status: resp.status ?? (resp.error_code ? "failed" : "succeeded"),
    };
    if (resp.report_kind === "midi_event_page") return compactMidiEventPage({ ...out, ...resp });
    if (Array.isArray(resp.steps) && resp.steps.some(s => s?.response)) return { ...out, ...compactBatchPayload(resp) };
    if (resp.mode === "form_audit") return { ...out, ...resp };
    if (isMidiWrite(String(resp.op ?? step?.op), resp.action ?? step?.action) || resp.written_range || resp.effective_range ||
        resp.protection_passed !== undefined && resp.track_id !== undefined) {
      return { ...out, ...midiWriteReceipt(resp) };
    }
    for (const k of [
      "op",
      "action",
      "session_id",
      "track_id",
      "revision",
      "added",
      "removed",
      "note_diagnostics",
      "note_count",
      "cc_count",
      "artifact",
      "sha256",
      "protection_passed",
      "style_id",
      "form_id",
      "anchor_section_id",
      "arranger_id",
      "stage",
      "section_ids",
      "start_bar",
      "end_bar",
      "effective_track_ids",
      "no_op_reason",
      "checkpoint_id",
      "copied_notes",
      "transition_id",
      "transition_events",
      "idempotent_hit",
      "idempotent_replay",
      "lifted_count",
      "generated_notes",
      "bpm",
      "section_flow", "texture_contrast", "midi_after_sections", "motif_comparison",
      "stem_count", "score_ref",
      "restored",
      "flag_codes",
      "lead_checks",
      "thresholds_used",
      "error_code",
      "error_category",
      "retryable",
      "rollback_status",
      "recovery_hint",
      "next_action",
      "steering_hint",
      "loop_guard_triggered",
      "current_revision",
      ...AUDIO_METRIC_KEYS, ...MIDI_METRIC_KEYS, ...ANALYSIS_EVIDENCE_KEYS,
    ]) {
      if (resp[k] !== undefined) out[k] = resp[k];
    }
    if (resp.op === "music_analyze" || step?.op === "music_analyze" || resp.analyzed_bars !== undefined || resp.section_count !== undefined) {
      Object.assign(out, pickDefined(resp, ["phrase_review", "technical_flags", "macro_metrics"]));
    }
    if (resp.report_kind === "sound_capabilities") Object.assign(out, compactSound(resp));
    else if (Array.isArray(resp.resources) || Array.isArray(resp.sound_catalog) || Array.isArray(resp.sounds)) {
      const { sound_catalog, ...page } = compactSound(resp);
      Object.assign(out, page, { resources: sound_catalog });
    } else if (Array.isArray(resp.matches) || (Array.isArray(resp.candidates) && resp.ambiguous !== undefined)) {
      Object.assign(out, pickDefined(resp, ["query", "match_count", "total", "offset", "limit", "next_offset",
        "catalog_revision", "resolution", "ambiguous", "fallback", "matched_presets", "next_preset_offset"]));
      if (Array.isArray(resp.candidates)) out.candidates = resp.candidates.map(candidate =>
        pickDefined(candidate, ["sound_id", "display_name", "name", "availability", "resource_digest"]));
      if (Array.isArray(resp.matches)) out.matches = resp.matches.map(match => pickDefined(match, [
        "sound_id", "name", "display_name", "format", "availability", "resource_digest", "fallback", "fallback_sound_id",
        "preset_count", "matched_preset_count", "matched_presets", "next_preset_offset",
      ]));
    }
    if (Array.isArray(resp.diagnostic_flags)) {
      out.diagnostic_flags = resp.diagnostic_flags.map((f: any) => ({
        code: f?.code,
        severity: f?.severity,
        message: typeof f?.message === "string" ? f.message.slice(0, 120) : undefined,
      }));
    }
    if (Array.isArray(resp.per_section)) {
      out.per_section = resp.per_section.map((s: any) => ({
        name: s?.name,
        start_bar: s?.start_bar,
        end_bar: s?.end_bar,
        notes_per_bar: s?.notes_per_bar, mean_velocity: s?.mean_velocity, texture: s?.texture,
        active_tracks: Array.isArray(s?.active_tracks) ? s.active_tracks.length : undefined,
        ...(s?.wav_metrics ? { rms_dbfs: s.wav_metrics.rms_dbfs } : {}),
      }));
    }
    if (Array.isArray(resp.tracks)) {
      out.tracks = resp.tracks.map((tr: any) => ({
        ...(tr?.track_id !== undefined ? { track_id: tr.track_id } : {}),
        ...(tr?.role !== undefined ? { role: tr.role } : {}),
        ...(tr?.name !== undefined ? { name: tr.name } : {}),
        ...(tr?.preset_id !== undefined ? { preset_id: tr.preset_id } : {}),
        ...(tr && pickDefined(tr, ["avg_polyphony", "sustain_pedal_coverage"])),
      }));
    }
    if (Array.isArray(resp.stems)) {
      out.stems = typeof resp.passed === "boolean" && Array.isArray(resp.blocking_flags) ? compactAnalysis(resp).stems : resp.stems.map((st: any) => ({
        ...(st?.track_id !== undefined ? { track_id: st.track_id } : {}),
        ...(st?.artifact !== undefined ? { artifact: st.artifact } : {}),
        ...(st?.non_silent !== undefined ? { non_silent: st.non_silent } : {}),
      }));
    }
    if (typeof out.sha256 === "string" && out.sha256.length > 16) {
      out.sha256 = out.sha256.slice(0, 12);
    }
    return out;
  });
  return {
    ...pickDefined(payload, [...MASTER_PEAK_KEYS, "status", "revision", "session_id", "locked_tracks", "staged", "candidate_revision", "protection_passed"]),
    ...writeEvidence(payload),
    ...(payload.recovery_hint !== undefined ? { recovery_hint: payload.recovery_hint } : {}),
    ...(payload.score_summary ? { score_summary: payload.score_summary } : {}),
    step_count: compactSteps.length,
    steps: compactSteps,
  };
}

const AUDIO_READING_BYTES = 10 * 1024;

function compactAudioReadingReport(payload: Record<string, unknown>): Record<string, unknown> {
  const musical = (payload.musical ?? {}) as Record<string, unknown>;
  const select = (source: Record<string, unknown>, keys: string[]) =>
    Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));
  const result = redactAudioReading({
    ...select(payload, ["report_kind", "schema_version", "analyzer_version", "audio_id", "reading_key", "source_ref",
      "source_format", "source_duration_seconds", "human_audition_required", "analyzed_range_seconds", "truncated",
      "truncation_reason", "facts", "transcription", "user_overrides"]),
    musical: select(musical, ["evidence_layer", "tempo", "meter", "key", "groove", "sections", "sections_status",
      "sections_abstain_reason", "low_confidence_warnings", "bars", "bars_omitted_count"]),
  }) as Record<string, unknown> & { musical: Record<string, unknown> };
  const bytes = () => Buffer.byteLength(JSON.stringify(result));
  if (bytes() <= AUDIO_READING_BYTES) return result;

  const bars = result.musical.bars;
  const priorOmissions = Number(result.musical.bars_omitted_count ?? 0);
  if (Array.isArray(bars) && bars.length) {
    delete result.musical.bars;
    result.musical.bars_omitted_count = priorOmissions + bars.length;
  }

  // Long recordings may have enough sections to exceed the budget even without bars.
  // Share field names across rows while retaining every section and its chords.
  const sections = result.musical.sections;
  if (bytes() > AUDIO_READING_BYTES && Array.isArray(sections)) {
    const columns = ["start_bar", "end_bar", "start_seconds", "end_seconds", "energy", "similarity_group",
      "role_hint", "boundary_confidence", "role_confidence", "representative_chords"];
    result.musical.sections = { columns, rows: sections.map((section) => columns.map((key) => section?.[key] ?? null)) };
    if (bytes() > AUDIO_READING_BYTES) {
      const timeline = ["start_seconds", "end_seconds", "energy", "representative_chords"];
      const rows = sections.map((section) => timeline.map((key) => section?.[key] ?? null));
      result.musical.sections = { columns: timeline, rows };
      if (bytes() > AUDIO_READING_BYTES) {
        const chords = [...new Set<string>(sections.flatMap((section) => Array.isArray(section?.representative_chords)
          ? section.representative_chords.filter((chord: unknown) => typeof chord === "string") : []))];
        const symbols = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
        if (chords.length <= symbols.length) result.musical.sections = {
          columns: timeline,
          chord_symbols: Object.fromEntries(chords.map((chord, index) => [symbols[index], chord])),
          rows: rows.map(([start, end, energy, representative]) => [
            start, end, energy, Array.isArray(representative) ? representative.map((chord) => symbols[chords.indexOf(chord)]).join("") : "",
          ]),
        };
      }
    }
  }

  if (bytes() > AUDIO_READING_BYTES) {
    return { report_kind: "audio_reading", status: "failed", error_code: "audio_read_report_size_exceeded" };
  }
  if (Array.isArray(bars) && bars.length) {
    // Fit the largest contiguous prefix using the actual serialized UTF-8 size.
    let keep = 0;
    let upper = bars.length;
    while (keep < upper) {
      const count = Math.ceil((keep + upper) / 2);
      result.musical.bars = bars.slice(0, count);
      result.musical.bars_omitted_count = priorOmissions + bars.length - count;
      if (bytes() <= AUDIO_READING_BYTES) keep = count;
      else upper = count - 1;
    }
    if (keep) result.musical.bars = bars.slice(0, keep);
    else delete result.musical.bars;
    result.musical.bars_omitted_count = priorOmissions + bars.length - keep;
  }
  return result;
}

const AUDIO_RESULT_KEYS = [
  "report_kind", "schema_version", "status", "error_code", "error_category", "recovery_hint", "retryable",
  "transcription_tier", "provider", "provider_version", "available_providers", "audio_id", "reading_key", "sha256", "source_ref",
  "provider_details", "upgraded_from_draft", "fallback_reason",
  "bpm", "meter", "artifact", "workspace_artifact", "limitations", "warnings", "human_audition_required",
  "confidence", "saved", "style_id", "form_id", "analyzed_range_seconds", "truncated", "time_unit", "time_origin",
  "midi_sha256", "midi_bytes", "field_provenance",
];
const AUDIO_PROFILE_KEYS = [
  "style_id", "form_id", "name", "source", "builtin", "tags", "bpm_range", "default_bpm", "meter", "key_hint", "mode_hint",
  "swing_ratio", "drum_pattern", "bass_pattern", "role_profiles", "velocity_profile", "cc_profile", "harmony_progressions",
  "evidence_layer", "default_total_bars", "anchor_section_id", "sections", "boundary_confidences", "degradation_flags",
];
const AUDIO_TRACK_KEYS = ["name", "transcription_source", "role", "channel", "confidence", "note_count", "pitch_range"];
const pickAudioFields = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));

const PROVIDER_KEYS = ["id", "tier", "priority", "available", "device", "reason", "install_hint"];
function selectProviders(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === "object")
    .map((item) => pickAudioFields(item, PROVIDER_KEYS)) : [];
}

function boundProviderAdvice(providers: Record<string, unknown>[], limit: number) {
  return providers.map((provider) => ({ ...provider, ...Object.fromEntries(["reason", "install_hint"]
    .filter((key) => typeof provider[key] === "string")
    .map((key) => [key, [...String(provider[key])].slice(0, limit).join("")])) }));
}

function compactTranscriptionProviders(payload: Record<string, unknown>): Record<string, unknown> {
  const result = redactAudioReading({
    ...pickAudioFields(payload, ["report_kind", "schema_version", "status", "error_code"]),
    providers: selectProviders(payload.providers),
  }) as Record<string, unknown>;
  const providers = result.providers as Record<string, unknown>[];
  if (Buffer.byteLength(JSON.stringify(result), "utf8") <= AUDIO_READING_BYTES) return result;
  for (const limit of [512, 256, 128, 64, 32, 16, 8, 4, 1]) {
    result.providers = boundProviderAdvice(providers, limit);
    result.context_truncated = true;
    if (Buffer.byteLength(JSON.stringify(result), "utf8") <= AUDIO_READING_BYTES) return result;
  }
  return { report_kind: "audio_transcription_providers", status: "failed", error_code: "audio_report_size_exceeded" };
}

/** Keep audio context bounded and include the receipt for an explicit project import. */
function compactAudioResult(payload: Record<string, unknown>, learning: boolean): Record<string, unknown> {
  const selected = pickAudioFields(payload, AUDIO_RESULT_KEYS);
  if (payload.provider_details !== undefined) selected.provider_details = selectProviders(payload.provider_details);
  if (learning && payload.profile && typeof payload.profile === "object") {
    selected.profile = pickAudioFields(payload.profile as Record<string, unknown>, AUDIO_PROFILE_KEYS);
  }
  if (payload.project_import && typeof payload.project_import === "object") {
    selected.project_import = pickAudioFields(payload.project_import as Record<string, unknown>,
      ["import_id", "track_ids", "revision", "tempo_map_applied", "midi_export"]);
  }
  if (!learning && Array.isArray(payload.tracks)) selected.tracks = payload.tracks.map((track) => pickAudioFields(track, AUDIO_TRACK_KEYS));
  const clean = redactAudioReading(selected) as Record<string, unknown>;
  if (Buffer.byteLength(JSON.stringify(clean)) <= AUDIO_READING_BYTES) return clean;

  // Keep metadata keys and count summaries; progressively bound large advisory/profile data.
  // Measure serialized UTF-8, including JSON punctuation and escaped characters, on every pass.
  for (const limit of [128, 64, 32, 16, 8, 4, 1]) {
    const bound = (value: unknown, depth = 0): unknown => {
      if (typeof value === "string") return [...value].slice(0, limit).join("");
      if (!value || typeof value !== "object") return value;
      if (Array.isArray(value)) return value.slice(0, Math.min(limit, 16)).map((item) => bound(item, depth + 1));
      if (depth >= 5) return {};
      return Object.fromEntries(Object.entries(value).slice(0, Math.min(limit, 24)).map(([key, item]) => [key.slice(0, 64), bound(item, depth + 1)]));
    };
    const result: Record<string, unknown> = { ...clean, context_truncated: true };
    for (const key of ["profile", "tracks", "field_provenance", "warnings", "limitations", "available_providers"]) {
      if (clean[key] !== undefined) result[key] = bound(clean[key]);
    }
    if (Array.isArray(clean.provider_details)) result.provider_details = boundProviderAdvice(clean.provider_details, limit);
    if (typeof clean.fallback_reason === "string") result.fallback_reason = [...clean.fallback_reason].slice(0, limit).join("");
    if (Array.isArray(clean.tracks) && Array.isArray(result.tracks)) result.tracks_omitted_count = clean.tracks.length - result.tracks.length;
    if (Buffer.byteLength(JSON.stringify(result)) <= AUDIO_READING_BYTES) return result;
  }
  // Malformed, oversized scalar metadata cannot be faithfully represented as a successful report.
  return { report_kind: String(payload.report_kind ?? "audio_learning").slice(0, 64), status: "failed", error_code: "audio_report_size_exceeded" };
}

const ANALYZE_KEYS = [
    "status", "artifact", "evidence_layer", "human_audition_required", "sample_rate", "channels",
    "duration_seconds", "peak_dbfs", "rms_dbfs", "approx_lufs", "headroom_db", "export_readiness",
    "crest_factor_db", "dynamic_range_db", "clipped_samples", "has_clipping", "non_silent",
    "silent_ratio", "silent_segments", "stereo_balance_db", "coarse_spectrum_energy",
    "timeline", "analyzed_bars", "track_count", "total_notes", "total_cc", "tracks",
    "phrase_review", "register_overlaps", "low_end_crowding", "measured_facts", "profile", "technical_flags",
    "section_flow", "texture_contrast", "midi_after_sections", "motif_comparison", "session_id", "revision", "section_count", "wav_analyzed", "macro_metrics", "diagnostic_flags", "flag_codes", "thresholds_used", "lead_checks",
    "error_code", "error_category", "recovery_condition", "recovery_hint", "stems", "low_frequency_pairs", "mid_masking_hotspots", "section_loudness",
    ...AUDIO_METRIC_KEYS, ...MIDI_METRIC_KEYS, ...ANALYSIS_EVIDENCE_KEYS,
];
const EXPORT_KEYS = [
    ...MASTER_PEAK_KEYS, "gr_stats", "ebu_r128",
    "status",
    "revision",
    "artifact",
    "sha256",
    "sample_rate",
    "channels",
    "frames",
    "duration_seconds",
    "non_silent",
    "peak",
    "rms",
    "error_code",
    "error_category",
];
const AUDIO_ANALYSIS_KEYS = [
    "status", "artifact", "evidence_layer", "human_audition_required", "sample_rate", "channels",
    "duration_seconds", "peak_dbfs", "rms_dbfs", "crest_factor_db", "dynamic_range_db",
    "clipped_samples", "has_clipping", "non_silent", "silent_ratio", "silent_segments",
    "stereo_balance_db", "coarse_spectrum_energy", "technical_flags", "error_code", ...AUDIO_METRIC_KEYS,
];
const MIDI_ANALYSIS_KEYS = [
    "status", "evidence_layer", "human_audition_required", "timeline", "analyzed_bars",
    "track_count", "total_notes", "total_cc", "tracks", "register_overlaps",
    "low_end_crowding", "technical_flags", "error_code", ...MIDI_METRIC_KEYS,
];
const TOOL_PAYLOAD_KEYS: Readonly<Record<string, readonly string[]>> = {
  music_export_artifact: EXPORT_KEYS,
  export_artifact: EXPORT_KEYS,
  music_analyze_audio: AUDIO_ANALYSIS_KEYS,
  analyze_audio: AUDIO_ANALYSIS_KEYS,
  music_analyze_midi: MIDI_ANALYSIS_KEYS,
  analyze_midi: MIDI_ANALYSIS_KEYS,
};

// Preserve recovery markers through the initial wire projection too. A later
// history pass may only have this receipt, with no original details attached.
const WRITE_EVIDENCE_KEYS = ["partial_write", "partial_failure", "recovery_required", "uncertain", "uncertain_write",
  "uncertainWrite", "unknown_write", "writeState", "write_state", "revision_confirmed",
  "failed_step_index", "failed_step_indexes", "skipped_step_indexes", "unknown_step_indexes"];
function writeEvidence(body: Record<string, unknown>) {
  const evidence = pickDefined(body, WRITE_EVIDENCE_KEYS);
  if (body.readback === false) evidence.readback = false;
  if (record(body.project_state) && body.project_state.uncertain) evidence.project_state = { uncertain: true };
  return evidence;
}
const ERROR_KEYS = ["field_path", "note_diagnostics", "error_code", "error_category", "error", "retryable", "rollback_status", "recovery_hint", "recovery_condition", "locks", "next_action", "steering_hint", "loop_guard_triggered", "current_revision"];
const DROP_HEAVY_PAYLOAD = new Set([
  "music_sound", "music_sound_catalog", "sound_catalog", "music_arrange", "music_revise",
  "music_midi_edit", "midi_edit", "music_midi_range_replace", "midi_range_replace",
]);

function pickDefined(payload: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => payload[key] !== undefined).map((key) => [key, payload[key]]));
}

function compactAnalysis(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.mode === "form_audit") return { ...payload };
  const result = pickDefined(payload, ANALYZE_KEYS);
  if (Array.isArray(payload.section_profile)) {
    result.section_profile = payload.section_profile.slice(0, 32).map(section =>
      summarizeFields(section, ["evidence_layer", "name", "start_bar", "end_bar", "k_weighted_lufs", "spectral_centroid_hz"]));
    result.section_profile_count = payload.section_profile.length;
  }
  if (Array.isArray(payload.band_overlap)) {
    result.band_overlap = payload.band_overlap.slice(0, 2).map(band => ({
      ...summarizeFields(band, ["evidence_layer", "band", "start_hz", "end_hz"]),
      pairs: Array.isArray(band.pairs) ? band.pairs.slice(0, 5).map((pair: Record<string, unknown>) => ({
        ...summarizeFields(pair, ["overlap_fraction"]),
        ...pickDefined(pair, ["track_ids", "energy_fractions", "rms_dbfs"]),
      })) : [],
    }));
  }
  if (Array.isArray(payload.stems)) {
    result.stems = payload.stems.map(stem => {
      const { activity_windows_seconds: windows, note_evidence: evidence, spectrum_bands: bands,
        shared_band_evidence: sharedBands, ...fields } = stem;
      return {
        ...fields,
        ...(sharedBands && { shared_band_evidence: pickDefined(sharedBands, ["start_seconds", "end_seconds", "overlap"]) }),
        ...(bands && { spectrum_bands: Object.fromEntries(Object.entries(bands).map(([band, value]) =>
          [band, typeof value === "number" ? Math.round(value * 1000) / 1000 : value])) }),
        ...(Array.isArray(windows) && { activity_windows: {
          count: windows.length,
          total_seconds: Math.round(windows.reduce((sum, [start, end]) => sum + end - start, 0) * 1000) / 1000,
        } }),
        ...(evidence && { note_evidence: { ...evidence,
          ...(evidence.note_counts && { note_counts: Object.fromEntries(
            Object.entries(evidence.note_counts).filter(([, count]) => count !== 0),
          ) }),
          ...(Array.isArray(evidence.examples) && { examples: evidence.examples.slice(0, 1)
            .map((example: Record<string, unknown>) => pickDefined(example,
              ["start_beat", "peak_dbfs", "signal_offset_ms", "mapping_suspect_pitch"])) }),
        } }),
      };
    });
  }
  if (Array.isArray(payload.per_section)) {
    result.per_section = payload.per_section.map((s: any) => ({
      id: s?.id,
      name: s?.name,
      role: s?.role,
      start_bar: s?.start_bar,
      end_bar: s?.end_bar,
      energy_target: s?.energy_target,
      texture: s?.texture,
      active_tracks: s?.active_tracks,
      note_count: s?.note_count,
      notes_per_bar: s?.notes_per_bar,
      mean_velocity: s?.mean_velocity,
      ...(s?.wav_metrics ? { wav_metrics: s.wav_metrics } : {}),
    }));
  }
  return result;
}

function compactDiscovery(payload: Record<string, unknown>): Record<string, unknown> {
  return {
    ...pickDefined(payload, ["engine_version", "backend", "desktop_edit"]),
    ...(Array.isArray(payload.capabilities) ? { capabilities: payload.capabilities.map((capability) =>
      capability?.capability_id === "engine.mix.control" ? pickDefined(capability,
        ["capability_id", "availability", "mix_v025_bus_auto_v1", "mix_v025"]) :
        `${capability?.capability_id}:${capability?.availability}`) } : {}),
    ...pickDefined(payload, ["status", "revision"]),
  };
}

function compactSound(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.report_kind === "sound_capabilities") return payload;
  if (Array.isArray(payload.resources)) return compactSoundCatalog({ ...payload, sound_catalog: payload.resources });
  if (Array.isArray(payload.sound_catalog) || Array.isArray(payload.sounds)) return compactSoundCatalog(payload);
  return compactGeneric("music_sound", payload);
}

function compactGeneric(toolName: string, payload: Record<string, unknown>): Record<string, unknown> {
  const dropHeavy = DROP_HEAVY_PAYLOAD.has(toolName);
  const trimEngine = toolName === "music_arrange" || toolName === "music_revise";
  return Object.fromEntries(Object.entries(payload)
    .filter(([key, value]) => value !== undefined && (!dropHeavy || !COMPACT_DROP_KEYS.has(key)))
    .map(([key, value]) => [key, trimEngine && key === "engine" && value && typeof value === "object"
      ? pickDefined(value as Record<string, unknown>, ["added", "removed", "updated"]) : value]));
}

const compactInspect = (payload: Record<string, unknown>) => payload.score_summary
  ? pickDefined(payload, ["status", "session_id", "revision", "score_summary"])
  : Array.isArray(payload.capabilities) && payload.desktop_edit ? compactDiscovery(payload)
  : boundedInspect(payload) as Record<string, unknown>;
const TOOL_PAYLOAD_COMPACTORS: Readonly<Record<string, (payload: Record<string, unknown>) => Record<string, unknown>>> = {
  music_sound: compactSound,
  music_sound_catalog: compactSound,
  sound_catalog: compactSound,
  music_inspect: compactInspect,
  music_session_summary: compactInspect,
  music_analyze: compactAnalysis,
  music_batch: compactBatchPayload,
  batch: compactBatchPayload,
  music_discover: compactDiscovery,
  discover: compactDiscovery,
};

function compactVocalReceipt(receipt: NonNullable<ReturnType<typeof readVocalReceipt>>, limit: number, previous: unknown) {
  const { changed_note_ranges, ...fields } = receipt;
  const previousCount = (previous as { changed_range_count?: unknown } | undefined)?.changed_range_count;
  return { ...fields, changed_note_ranges: changed_note_ranges.slice(0, limit),
    changed_range_count: typeof previousCount === "number" && previousCount >= changed_note_ranges.length
      ? previousCount : changed_note_ranges.length };
}

const VOCAL_RANGE_FIELDS = ["start_frame", "end_frame"];
const VOCAL_REGION_FIELDS = ["track_id", "region_id", "source_sha256", "source_frames", "source_sample_rate",
  "position_samples", "offset_samples", "length_samples", "has_split_context"];
const VOCAL_NOTE_FIELDS = [...VOCAL_RANGE_FIELDS, "center_midi", "center_hz", "drift_cents", "vibrato_depth_cents",
  "vibrato_rate_hz", "voiced_ratio", "rms_db"];

function compactVocalSpec(value: unknown, limit: number): unknown {
  if (value === null) return null;
  if (!value || typeof value !== "object") return undefined;
  const spec = value as Record<string, unknown>;
  const compact = pickDefined(spec, ["base_sample_rate", "algorithm_version", "scale_root", "scale_mode",
    "strength", "stability", "vibrato_preserve"]);
  for (const [key, fields] of Object.entries({
    note_overrides: [...VOCAL_RANGE_FIELDS, "pitch_shift_cents", "target_midi", "drift_scale", "vibrato_scale", "gain_db", "strength", "bypass"],
    warp_anchors: ["src_frame", "dst_frame"],
    merge_ranges: VOCAL_RANGE_FIELDS,
    split_frames: [],
  })) {
    const rows = spec[key];
    if (!Array.isArray(rows)) continue;
    compact[key] = rows.slice(0, limit).map(row => fields.length ? pickDefined(row ?? {}, fields) : row);
    const count = spec[key + "_count"];
    if (typeof count === "number" && count > rows.length) compact[key + "_count"] = count;
    else if (rows.length > limit) compact[key + "_count"] = rows.length;
  }
  return compact;
}

function compactVocalPayload(tool: string, body: Record<string, unknown>): Record<string, unknown> | undefined {
  const head = pickDefined(body, ["status", "session_id", "operation_id", "revision", "project_revision",
    "engine_revision", "candidate_revision", ...ERROR_KEYS]);
  if (tool === "music_revise" && body.vocal_receipt) {
    const receipt = readVocalReceipt(body.vocal_receipt);
    return { ...head, action: "vocal_patch", ...pickDefined(body, ["staged", "idempotent_replay", "idempotent_hit"]),
      vocal_receipt: receipt && compactVocalReceipt(receipt, 32, body.vocal_receipt), vocal_edit: compactVocalSpec(body.vocal_edit, 32),
      ...(body.staged === true && { acceptance_required: true }) };
  }
  if (tool === "music_analyze" && body.mode === "vocal_notes") {
    return { ...head, ...pickDefined(body, ["mode", "track_id", "region_id", "source_sha256", "sample_rate", "total_frames",
      ...VOCAL_RANGE_FIELDS, "has_more", "next_start_frame"]),
      notes: Array.isArray(body.notes) ? body.notes.slice(0, 64).map(row => pickDefined(row ?? {}, VOCAL_NOTE_FIELDS)) : undefined };
  }
  if (tool === "music_inspect" && body.view === "vocal_edits") {
    const timeline = body.timeline as Record<string, unknown> | undefined;
    const regions = Array.isArray(body.regions) ? body.regions : [];
    const size = Math.min(16, regions.length);
    const limit = size <= 1 ? 64 : 8;
    const regionCount = typeof body.region_count === "number" ? Math.max(body.region_count, regions.length) : regions.length;
    return { ...head, view: body.view, region_count: regionCount, regions: regions.slice(0, size).map(row => ({
      ...pickDefined(row ?? {}, VOCAL_REGION_FIELDS), vocal_edit: compactVocalSpec(row?.vocal_edit, limit),
    })), ...(timeline && { timeline: { ...pickDefined(timeline, ["sample_rate", "bpm", "numerator", "denominator"]),
      ...Object.fromEntries(["tempo_map", "meter_map"].flatMap(key => {
        const map = timeline[key];
        const count = timeline[key + "_count"];
        return Array.isArray(map) ? [[key, map.slice(0, 24)], [key + "_count", typeof count === "number" ? Math.max(count, map.length) : map.length]] : [];
      })) } }) };
  }
  if (tool === "music_audition_render" && body.preview_kind === "vocal") {
    return { ...head, ...pickDefined(body, ["state", "preview_kind", "preview_generation", "preview_digest", "audio_digest",
      "sample_rate", "start_samples", "end_samples", "content_samples", "tail_samples", "bypass_vocal_edit", "track_ids",
      "ebu_r128", "gr_stats", "suggested_master_trim_db"]), acceptance_required: true };
  }
}

const MIDI_EVENT_PAGE_BYTES = 24 * 1024;

type MidiEventCursor = Record<string, unknown> & { offset: number };
export type MidiEventPageProjection =
  | { ok: true; payload: Record<string, unknown> & {
      page: MidiEventCursor & { next_offset: number | null; has_more: boolean };
      events: Record<string, unknown>[];
    } }
  | { ok: false; error_code: "invalid_midi_event_page" | "midi_event_page_unaccommodatable" };

/** Fit a contiguous page prefix in the final JSON. The raw MCP receipt is left intact. */
export function projectMidiEventPage(
  payload: Record<string, unknown>,
  byteLimit = MIDI_EVENT_PAGE_BYTES,
): MidiEventPageProjection {
  const page = payload.page as MidiEventCursor | undefined;
  if (!Array.isArray(payload.events) || !page || !Number.isSafeInteger(page.offset) || page.offset < 0 ||
      payload.events.some(event => !event || typeof event !== "object" || Array.isArray(event))) {
    return { ok: false, error_code: "invalid_midi_event_page" };
  }
  const events = (payload.events as Record<string, unknown>[])
    .filter(event => !Object.hasOwn(event, "omitted_count"))
    .map(event => {
      if (event.channel !== 0) return event;
      const { channel: _defaultChannel, ...rest } = event;
      return rest;
    });
  const end = page.offset + events.length;
  // Older compacted pages may have a cursor for events the model never saw.
  const hasRemaining = typeof page.total === "number" ? end < page.total
    : typeof page.next_offset === "number" && page.next_offset > page.offset;
  const unaccommodatable = { ok: false, error_code: "midi_event_page_unaccommodatable" } as const;
  if (!events.length && hasRemaining) return unaccommodatable;

  const candidate = (count: number) => {
    const hasMore = count < events.length || hasRemaining;
    return { ...payload, page: { ...page, has_more: hasMore,
      next_offset: hasMore ? page.offset + count : null,
    }, events: events.slice(0, count) };
  };
  const fits = (projected: object) => Buffer.byteLength(JSON.stringify(projected), "utf8") <= byteLimit;
  const full = candidate(events.length);
  if (fits(full)) return { ok: true, payload: full };

  // Evaluate the full page separately because the terminal cursor can be null.
  // Among proper prefixes the serialized length grows monotonically.
  let best: MidiEventPageProjection = unaccommodatable;
  let low = 1;
  let high = events.length - 1;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const projected = candidate(count);
    if (fits(projected)) {
      best = { ok: true, payload: projected };
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  return best;
}

function compactMidiEventPage(payload: Record<string, unknown>): Record<string, unknown> {
  const projected = projectMidiEventPage(redactSecretsAndHostPaths(payload) as Record<string, unknown>);
  return projected.ok ? projected.payload : {
    ...pickDefined(payload, ["index"]),
    report_kind: "midi_event_page", status: "failed", error_code: projected.error_code,
  };
}

/** Slim tool responses while retaining musical evidence, IDs, and error details. */
export function compactToolPayload(toolName: string, payload: Record<string, unknown>): Record<string, unknown> {
  if (!payload || typeof payload !== "object") return {};
  if (payload.report_kind === "midi_event_page") return compactMidiEventPage(payload);
  if (payload.vocal_receipt || payload.mode === "vocal_notes" || payload.view === "vocal_edits" || payload.preview_kind === "vocal") {
    const vocal = compactVocalPayload(toolName, payload);
    if (vocal) return redactSecretsAndHostPaths(vocal) as Record<string, unknown>;
  }
  if (String(payload.report_kind).startsWith("reference_bundle") || payload.report_kind === "reference_pack_suggestions") {
    const bundle = payload.bundle as Record<string, any> | undefined;
    return redactSecretsAndHostPaths({ ...pickDefined(payload, ["report_kind", "schema_version", "preview_id", "saved", "status", "partial_failure",
      "completed_stages", "failed_stage", "error_code", "bundles", "calibration", "invalidated", "suggestions", "installable_suggestions", "human_audition_required"]),
      ...(bundle ? { manifest: bundle.manifest, confidence: bundle.confidence, warnings: bundle.warnings,
        skeleton_summary: { sections: bundle.skeleton?.sections?.length, bars: bundle.skeleton?.bars?.length,
          tracks: bundle.skeleton?.tracks?.map((track: any) => ({ name: track.name, role: track.role, confidence: track.confidence, notes: track.notes?.length })) } } : {}),
    }) as Record<string, unknown>;
  }
  if (payload.report_kind === "audio_transcription_providers") return compactTranscriptionProviders(payload);
  if (payload.report_kind === "audio_transcription") return compactAudioResult(payload, false);
  if (["audio_style_learning", "audio_form_learning"].includes(String(payload.report_kind)) ||
    (toolName === "music_style" && ["learn_audio", "learn_form_audio"].includes(String(payload.action)))) return compactAudioResult(payload, true);
  if (toolName === "music_analyze" && payload.report_kind === "audio_reading") return compactAudioReadingReport(payload);
  const compact = Object.hasOwn(TOOL_PAYLOAD_COMPACTORS, toolName) ? TOOL_PAYLOAD_COMPACTORS[toolName] : undefined;
  const keys = Object.hasOwn(TOOL_PAYLOAD_KEYS, toolName) ? TOOL_PAYLOAD_KEYS[toolName] : undefined;
  const write = isMidiWrite(toolName, payload.action) || toolName === "music_arrange" &&
    (payload.written_range !== undefined || payload.effective_range !== undefined || payload.phrase_review !== undefined);
  const result = write && !payload.error_code ? midiWriteReceipt(payload) :
    compact ? compact(payload) : keys ? pickDefined(payload, keys) : compactGeneric(toolName, payload);
  if (DROP_HEAVY_PAYLOAD.has(toolName) && result.phrase_review !== undefined) delete result.phrase_review;
  Object.assign(result, pickDefined(payload, ERROR_KEYS), writeEvidence(payload));
  const clean = redactSecretsAndHostPaths(result) as Record<string, unknown>;
  const budget = 24 * 1024;
  const size = () => Buffer.byteLength(JSON.stringify(clean), "utf8");
  const formAudit = toolName === "music_analyze" && payload.mode === "form_audit";
  if (formAudit && payload.detail_level === "standard") return clean;
  if (!(["music_inspect", "music_session_summary", "music_analyze"].includes(toolName)) || size() < budget) return clean;
  clean.payload_truncated = true;
  // Retain one compact row per track and keep the new facts ahead of legacy detail.
  for (const key of ["stems", "tracks", "per_section"]) {
    if (!Array.isArray(clean[key])) continue;
    clean[key] = clean[key].slice(0, 24).map(row => ({
      ...summarizeFields(row, ["track_id", "track_name", "name", "kind", "role", "note_count", "cc_count", "status",
        "peak_dbfs", "rms_dbfs", "crest_factor_db", "phase_correlation", "dynamic_range_db", "k_weighted_lufs", "spectral_centroid_hz", "start_bar", "end_bar"]),
      ...(formAudit && key === "per_section" ? {
        ...summarizeFields(row, ["id", "notes_per_bar", "mean_velocity", "pitch_centroid", "wav_evidence_status"]),
        ...pickDefined(row, ["wav_metrics"]),
      } : {}),
      ...pickDefined(row, ["automation_summary", "mix", "output_bus"]),
      ...(row?.note_evidence && { note_evidence: pickDefined(row.note_evidence,
        ["applicable", "reason", "anomaly_count", "below_threshold"]) }),
      ...(Array.isArray(row?.clips) ? { clips: row.clips.slice(0, 4),
        ...(row.clips.length > 4 ? { omitted_clips: row.clips.length - 4 } : {}) } : {}),
    }));
  }
  const priority = new Set([...MASTER_PEAK_KEYS, ...WRITE_EVIDENCE_KEYS, "project_state", "readback", "true_peak_location", "status", "timeline", "session_id", "revision", "tracks", "stems", "section_profile",
    "master_audio", "band_overlap", "low_frequency_pairs", "mid_masking_hotspots", "section_loudness", "blocking_flags", "suggested_mix_deltas", "evidence_layer", "payload_truncated",
    ...(formAudit ? ["mode", "detail_level", "detail_hint", "section_count", "per_section", "flag_codes", "diagnostic_flags", "anomaly_counts", "lil_warnings"] : [])]);
  while (size() >= budget) {
    const keys = Object.keys(clean).filter(key => key !== "payload_truncated");
    keys.sort((a, b) => Number(priority.has(a)) - Number(priority.has(b)) ||
      Buffer.byteLength(JSON.stringify(clean[b])) - Buffer.byteLength(JSON.stringify(clean[a])));
    const key = keys[0]!;
    // Only shrink an explicit analysis when its review would otherwise be dropped.
    const review = clean.phrase_review as Record<string, unknown> | undefined;
    if (key === "phrase_review" && review?.structural_repetition && (!priority.has(key) || Object.keys(review).length > 1)) {
      // Even the lock list may exceed the budget. Fall back to the fact alone in that case.
      clean[key] = priority.has(key) ? { structural_repetition: review.structural_repetition }
        : pickDefined(review, ["session_id", "revision", "locked_tracks", "structural_repetition"]);
      priority.add(key);
      continue;
    }
    delete clean[key];
  }
  return clean;
}

/**
 * Normalize model-supplied music_batch steps into flat `{ op, ...params }` form so minor
 * schema nesting variants (`{ tool, arguments }`, `{ op, args }`, `{ name, params }`)
 * succeed on the first batch call instead of falling back to slow per-item calls.
 */
export function normalizeBatchSteps(rawSteps: unknown): Record<string, unknown>[] {
  return batchSteps(rawSteps, true);
}

function batchSteps(rawSteps: unknown, recursive: boolean): Record<string, unknown>[] {
  if (!Array.isArray(rawSteps)) return [];
  const normalized: Record<string, unknown>[] = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const op =
      typeof raw.op === "string"
        ? raw.op
        : typeof raw.tool === "string"
          ? raw.tool
          : typeof raw.tool_name === "string"
            ? raw.tool_name
            : typeof raw.name === "string" && raw.name.startsWith("music_")
              ? raw.name
              : undefined;
    const nested =
      raw.arguments && typeof raw.arguments === "object"
        ? (raw.arguments as Record<string, unknown>)
        : raw.args && typeof raw.args === "object"
          ? (raw.args as Record<string, unknown>)
          : raw.params && typeof raw.params === "object"
            ? (raw.params as Record<string, unknown>)
            : raw.input && typeof raw.input === "object"
              ? (raw.input as Record<string, unknown>)
              : undefined;
    const step: Record<string, unknown> = {};
    if (op) step.op = op;
    for (const [k, v] of Object.entries(raw)) {
      if (k === "op" || k === "tool" || k === "tool_name" || k === "arguments" || k === "args" || k === "params" || k === "input") continue;
      if (k === "name" && v === op) continue;
      if (v !== undefined) step[k] = v;
    }
    if (nested) {
      for (const [k, v] of Object.entries(nested)) {
        if (v !== undefined && step[k] === undefined) step[k] = v;
      }
    }
    if (recursive && step.op === "music_batch" && Array.isArray(step.steps)) step.steps = normalizeBatchSteps(step.steps);
    normalized.push(step);
  }
  return normalized;
}

// The caller owns turn closure, write classification and receipt pairing. A
// projected call is historical evidence, never a runnable replacement batch.
export function historicalBatchArguments(args: Record<string, unknown>, byteLimit: number) {
  if (!Array.isArray(args.steps) || !args.steps.length || args.historical_summary === true) return args;
  const size = Buffer.byteLength(JSON.stringify(args));
  if (size <= byteLimit) return args;
  const summary = redactSecretsAndHostPaths({
    historical_summary: true,
    ...summarizeHistoricalPayload(args, 6),
  }) as Record<string, unknown>;
  return Buffer.byteLength(JSON.stringify(summary)) < size ? summary : args;
}

function isToolResultMessage(msg: any): boolean {
  return Boolean(msg && (msg.role === "toolResult" || msg.role === "tool"));
}

export function extractMessageText(msg: any): string {
  if (typeof msg?.content === "string") return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content
      .filter((part: any) => part && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n");
  }
  return "";
}

const SYNTHETIC_CONTEXT_BLOCK = /<(working_memory|music_invariants|session_state|audio_reading_overrides|vocal_patch_schema)(?:\s[^>]*)?(?:\/\s*>|>[\s\S]*?<\/\1>)/gu;

export function isSyntheticContextMessage(message: any): boolean {
  if (message?.customType === "music-working-memory") return true;
  if (!["user", "developer", "custom"].includes(message?.role)) return false;
  if (Array.isArray(message.content) && message.content.some((part: any) => part?.type !== "text")) return false;
  const text = extractMessageText(message).trim();
  return text.length > 0 && text.replace(SYNTHETIC_CONTEXT_BLOCK, "").trim().length === 0;
}

export function toolReadbackBody(message: any): Record<string, unknown> {
  const body = message.details ?? message.structuredContent;
  if (body && typeof body === "object" && !Array.isArray(body)) return body;
  try {
    const parsed = JSON.parse(extractMessageText(message));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* Tool errors and folded receipts can be plain text. */ }
  return {};
}

// Pi estimates a rebuilt prefix from assistant.usage, including its cost fields.
export const emptyUsage = () => ({
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

// The SDK uses the last nonzero assistant usage as a measurement of the
// entire prefix. Even an unchanged final reply can describe the old history.
export function invalidateRebuiltUsage<T extends CoreContextMessage>(
  original: readonly CoreContextMessage[], projected: T[], activeLength = 0,
): T[] {
  const end = projected.length - activeLength;
  if (original.length === projected.length && projected.every((message, i) => message === original[i])) return projected;
  return projected.map((message, index) => index < end && message.role === "assistant" && message.usage
    ? { ...message, usage: emptyUsage() } : message);
}

function readableThinking(part: Record<string, unknown>): boolean {
  // Completions uses the field name itself as a replay marker. Any other
  // provider metadata may be required for signed replay.
  return part?.type === "thinking" && typeof part.thinking === "string" && !part.redacted &&
    (!part.thinkingSignature || part.thinkingSignature === "reasoning_content" ||
      part.thinkingSignature === "reasoning" || part.thinkingSignature === "reasoning_details") &&
    Object.keys(part).every(key => ["type", "thinking", "thinkingSignature", "redacted"].includes(key));
}

function record(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function opaqueReplay(message: CoreContextMessage, defaultApi?: string): boolean {
  const api = message.api ?? defaultApi;
  const completions = api === "openai-completions" || api === "openai-chat";
  const signed = (part: object) => Object.entries(part).some(([key, value]) =>
    /signature/iu.test(key) && value != null && value !== "" &&
    !(completions && key === "thinkingSignature" && readableThinking(part as Record<string, unknown>)));
  return signed(message) || Array.isArray(message.content) && message.content.some(part =>
    !record(part) || part.redacted || part.type === "redacted_thinking" || signed(part));
}

// Test every representation before any projection can hide a failure. Domain
// recovery detection can add protections, never override the structural ones.
export function unsafeReceipt(body: unknown, needsRecovery?: HistoryPolicy["needsRecovery"]): boolean {
  if (!record(body) || needsRecovery?.(body) || body.isError || body.error || body.error_code || body.error_category ||
      body.recovery_hint || body.recovery_required || body.recovery_condition || body.rollback_status ||
      body.partial_write || body.partial_failure || body.project_state?.uncertain || body.uncertain ||
      body.uncertain_write || body.uncertainWrite || body.unknown_write || body.readback === false ||
      body.revision_confirmed === false || body.protection_passed === false ||
      (body.status !== undefined && body.status !== "succeeded") ||
      [body.writeState, body.write_state].some(state => state !== undefined && state !== "none" && state !== "confirmed") ||
      body.failed_step_index != null || body.failed_step_indexes?.length || body.skipped_step_indexes?.length ||
      body.unknown_step_indexes?.length) return true;
  return (body.response !== undefined && unsafeReceipt(body.response, needsRecovery)) ||
    (body.batch !== undefined && unsafeReceipt(body.batch, needsRecovery)) ||
    (body.steps !== undefined && (!Array.isArray(body.steps) || body.steps.some(step => unsafeReceipt(step, needsRecovery))));
}

// Validate one level at a time: recursive normalization would silently discard
// malformed nested steps before their cardinality could be checked.
function completeBatch(body: Record<string, any>, rawSteps: unknown): boolean {
  const calls = batchSteps(rawSteps, false);
  const count = calls.length;
  if (!Array.isArray(rawSteps) || !count || count !== rawSteps.length || body.status !== "succeeded" ||
      (body.step_count !== undefined && body.step_count !== count)) return false;
  const byIndex = new Map<number, Record<string, any>>();
  for (const step of body.steps ?? []) {
    if (!Number.isSafeInteger(step.index) || step.index < 0 || step.index >= count || byIndex.has(step.index)) return false;
    byIndex.set(step.index, step);
  }
  // Truncated receipts can omit details only with a complete, unique index list.
  const completed = body.completed_step_indexes ?? [...byIndex.keys()];
  if (!Array.isArray(completed) || completed.length !== count || new Set(completed).size !== count ||
      !completed.every(index => Number.isSafeInteger(index) && index >= 0 && index < count)) return false;
  return calls.every((call, index) => {
    const step = byIndex.get(index);
    const response = step?.response ?? step;
    if (typeof call.op !== "string" || !call.op || (step?.op && step.op !== call.op) ||
        (response?.op && response.op !== call.op)) return false;
    return call.op !== "music_batch" || !!response && completeBatch(response.batch ?? response, call.steps);
  });
}

export interface HistoricalCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly readOnly: boolean;
  readonly body: Record<string, unknown>;
  readonly resultIndex: number;
}

export interface ToolCallGroup {
  readonly assistantIndex: number;
  readonly calls: readonly HistoricalCall[];
}

function validatedReceipt(message: CoreContextMessage, call: Pick<HistoricalCall, "name" | "args" | "readOnly">,
  policy: HistoryPolicy): Record<string, unknown> | undefined {
  if (unsafeReceipt(message) || (message.toolName ?? message.name) !== call.name) return;
  if (Array.isArray(message.content) && (message.content.length !== 1 || message.content[0]?.type !== "text")) return;
  const text = extractMessageText(message);
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch {
    // Older reads and local skill bodies may be plain text.
    if (!text || !call.readOnly) return;
  }
  const bodies = [parsed, message.details, message.structuredContent].filter(value => value !== undefined);
  // A paired read can report a cached revision. It is safe to shrink, but
  // never establishes the confirmed revision required by duplicateReadKey.
  const cachedRead = call.readOnly && record(parsed) && parsed.status === "succeeded" &&
    parsed.revision_confirmed === false && Number.isSafeInteger(parsed.revision) && parsed.revision >= 0;
  for (const receipt of bodies) {
    if (cachedRead && record(receipt) && receipt.revision_confirmed === false) {
      const { revision_confirmed, ...rest } = receipt;
      if (unsafeReceipt(rest, policy.needsRecovery)) return;
    } else if (unsafeReceipt(receipt, policy.needsRecovery)) return;
  }
  const body = bodies.find(record);
  if (!body) return call.readOnly ? {} : undefined;
  if (!call.readOnly && body.status !== "succeeded") return;
  if (call.name === "music_program" && bodies.some(receipt => record(receipt) &&
      (receipt === body || receipt.steps !== undefined || receipt.step_count !== undefined) &&
      (!Array.isArray(receipt.steps) || (receipt.step_count !== undefined && receipt.step_count !== receipt.steps.length) ||
        !receipt.steps.every((step, index) => step.step === index + 1 && typeof step.tool === "string" &&
          step.tool && step.status === "succeeded")))) return;
  if (call.name === "music_batch" && bodies.some(receipt => record(receipt) &&
      (receipt === body || receipt.steps !== undefined || receipt.completed_step_indexes !== undefined ||
        receipt.step_count !== undefined) &&
      !completeBatch({ status: body.status, ...receipt }, call.args.steps))) return;
  return body;
}

// Indices are relative to the turn. No group escapes until every sibling and
// every subsequent retry has paired exactly once with a safe receipt.
export function closedToolTurn(turn: readonly CoreContextMessage[], policy: HistoryPolicy = {}, latest = true): ToolCallGroup[] | undefined {
  const last = turn.at(-1);
  if (policy.recoveryPending || policy.isProtectedTurn?.(turn, latest) ||
      last?.role !== "assistant" || last.stopReason !== "stop") return;
  const seen = new Set<string>();
  const groups: ToolCallGroup[] = [];
  for (let i = 0; i < turn.length; i++) {
    const entry = turn[i]!;
    if (opaqueReplay(entry, policy.defaultApi) || entry.errorMessage || entry.isError || isToolResultMessage(entry)) return;
    if (entry.role !== "assistant") continue;
    if (entry.stopReason && entry.stopReason !== "stop" && entry.stopReason !== "toolUse") return;
    const parts = Array.isArray(entry.content) ? entry.content.filter(part => part.type === "toolCall") : [];
    if (!parts.length) {
      if (entry.stopReason === "toolUse") return;
      continue;
    }
    const assistantIndex = i;
    const pending = new Map<string, Pick<HistoricalCall, "name" | "args" | "readOnly">>();
    for (const { id, name, arguments: args = {} } of parts) {
      if (typeof id !== "string" || !id || seen.has(id) || typeof name !== "string" || !name || !record(args) ||
          name === "music_skill" && policy.protectedSkills?.has(id)) return;
      seen.add(id);
      pending.set(id, { name, args, readOnly: name === "music_skill" || !!policy.isReadOnly?.(name, args) });
    }
    const calls: HistoricalCall[] = [];
    while (pending.size) {
      const result = turn[++i];
      if (!result || !isToolResultMessage(result) || result.errorMessage || opaqueReplay(result, policy.defaultApi)) return;
      const id = result.toolCallId ?? result.tool_call_id;
      const call = id && pending.get(id);
      if (!id || !call) return;
      const body = validatedReceipt(result, call, policy);
      if (!body) return;
      pending.delete(id);
      calls.push({ id, ...call, body, resultIndex: i });
    }
    groups.push({ assistantIndex, calls });
  }
  return groups;
}

export interface HistoryTurn {
  readonly start: number;
  readonly end: number;
  /** Undefined protects the entire turn, including short programs and plain replies. */
  readonly groups?: readonly ToolCallGroup[];
}

// archiveEnd is exclusive (message index); minKeep counts whole trailing
// turns. An unsafe turn stops prefix archival even if later turns are safe.
export interface HistoryProjectionPlan {
  readonly turns: readonly HistoryTurn[];
  readonly minKeep: number;
  readonly archiveEnd: number;
}

export function planHistoryProjection(messages: readonly CoreContextMessage[], policy: HistoryPolicy = {}): HistoryProjectionPlan {
  const starts = messages.flatMap((message, index) =>
    message.role === "user" && !isSyntheticContextMessage(message) ? [index] : []);
  const keep = Math.max(policy.activeTurn === false ? 0 : 1, Math.ceil(policy.minKeep ?? 0));
  let archiveEnd = messages.length;
  let minKeep = 0;
  // Never discard a dangling transcript prefix left behind by an older compactor.
  const prefix = messages.slice(0, starts[0] ?? messages.length);
  if (prefix.some(message => message.role !== "system")) {
    archiveEnd = 0;
    minKeep = starts.length;
  }
  const turns: HistoryTurn[] = starts.map((start, index) => {
    const end = starts[index + 1] ?? messages.length;
    const turn = messages.slice(start, end);
    const remaining = starts.length - index;
    const groups = remaining > keep ? closedToolTurn(turn, policy, remaining === 1) : undefined;
    if (!groups) {
      minKeep = Math.max(minKeep, remaining);
      archiveEnd = Math.min(archiveEnd, start);
    }
    return { start, end, groups };
  });
  return { turns, minKeep, archiveEnd };
}

const SINGLE_WRITE_ARGUMENT_BYTES = 1500;
const CUMULATIVE_WRITE_ARGUMENT_BYTES = 2048;
const MIDI_EVENT_LISTS = ["notes", "cc", "control_changes", "pitch_bend", "pitch_bend_points"];
const WRITE_SUMMARY_FIELDS = [...SUMMARY_KEYS, "edit_action", "track_name", "clip_id", "region_id",
  "track_ids", "effective_track_ids", "start_seconds", "end_seconds", "bar_range", "beat_range", "range",
  "written_range", "effective_range", "updated", "notes_added", "notes_removed", "notes_written",
  "notes_changed", "cc_written", "note_diagnostics", "diagnostic_flags", "technical_flags",
  "score_ref", ...MASTER_PEAK_KEYS];

function submittedMidiRange(args: Record<string, any>) {
  let start = Infinity;
  let end = -Infinity;
  for (const key of MIDI_EVENT_LISTS) {
    if (!Array.isArray(args[key])) continue;
    for (const event of args[key]) {
      if (event?.action === "delete") continue;
      const beat = key === "notes" ? event?.start : event?.beat;
      if (!Number.isFinite(beat)) continue;
      start = Math.min(start, beat);
      end = Math.max(end, beat + (key === "notes" && Number.isFinite(event.length) ? event.length : 0));
    }
  }
  if (start !== Infinity) return { start, end };
}

function completedWriteSummary(args: Record<string, unknown>, body: Record<string, unknown>): Record<string, unknown> {
  const result = {
    ...pickDefined(args, WRITE_SUMMARY_FIELDS),
    ...Object.fromEntries([...MIDI_EVENT_LISTS, "chords", "edits"].flatMap(key => {
      const list = args[key];
      return Array.isArray(list) ? [[key + "_count", list.length]] : [];
    })),
    ...pickDefined(body, WRITE_SUMMARY_FIELDS),
  };
  if (args.action === "edit_midi" && !result.written_range && !result.beat_range) {
    const range = submittedMidiRange(args);
    if (range) result.submitted_beat_range = range;
  }
  if (!Array.isArray(args.steps)) return result;
  const receipts = new Map<number, Record<string, any>>(
    Array.isArray(body.steps) ? body.steps.map(step => [step.index, step.response ?? step]) : []);
  const steps = normalizeBatchSteps(args.steps).map((step, index) => {
    const receipt = receipts.get(index);
    return { index, ...completedWriteSummary(step, receipt?.batch ?? receipt ?? {}) };
  });
  return { ...result, step_count: steps.length, steps };
}

function writeArgumentStub(call: HistoricalCall, sourceBytes: number) {
  const { name, args, body } = call;
  const summary = completedWriteSummary(args, body);
  if (name === "music_program" && Array.isArray(body.steps)) {
    summary.source_bytes = sourceBytes;
    summary.step_count = body.steps.length;
    summary.steps = body.steps.map(step => ({ ...pickDefined(step, ["step", "tool"]), ...completedWriteSummary({}, step) }));
  }
  return redactSecretsAndHostPaths({ historical_summary: true, op: name, ...summary }) as Record<string, unknown>;
}

function withReceipt<T extends CoreContextMessage>(message: T, body: Record<string, unknown>): T {
  const text = JSON.stringify(body);
  const replacement = { ...message, content: typeof message.content === "string" ? text : [{ type: "text", text }],
    ...(message.details === undefined ? {} : { details: body }),
    ...(message.structuredContent === undefined ? {} : { structuredContent: body }) };
  return Buffer.byteLength(JSON.stringify(replacement)) < Buffer.byteLength(JSON.stringify(message)) ? replacement : message;
}

function canonicalEvidence(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalEvidence);
  if (!record(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalEvidence(value[key])]));
}

const READ_CONTEXT_FIELDS = ["snapshot", "projectSnapshot", "project_state", "manualEdits", "manual_edits",
  "locks", "dawLocks", "daw_locks", "lockedScopes", "locked_scopes", "locked_tracks", "locked_track_ids",
  "mode", "mixOnly", "mix_only", "readOnly", "read_only", "session_id", "revision", "revision_confirmed"];

function readEvidenceKey(value: Record<string, unknown>): string {
  const { operation_id: _operationId, operationId: _legacyId, ...evidence } = value;
  return JSON.stringify(canonicalEvidence(evidence));
}

function confirmedRead(call: HistoricalCall): boolean {
  const { body, readOnly, name } = call;
  return readOnly && name !== "music_skill" && name !== "music_program" && body.status === "succeeded" &&
    body.revision_confirmed === true && typeof body.revision === "number" &&
    Number.isSafeInteger(body.revision) && body.revision >= 0 &&
    typeof body.session_id === "string" && !!body.session_id.trim();
}

function duplicateReadKey(call: HistoricalCall, message: CoreContextMessage): string | undefined {
  const { body, args } = call;
  if (!confirmedRead(call) || body.historical_summary ||
      (args.session_id !== undefined && args.session_id !== body.session_id)) return;
  const evidence = readEvidenceKey(body);
  // Require the visible receipt and any Pi payload copies to agree.
  let visible: unknown;
  try { visible = JSON.parse(extractMessageText(message)); } catch { return; }
  if ([visible, message.details, message.structuredContent].some(value =>
    value !== undefined && (!record(value) || readEvidenceKey(value) !== evidence))) return;
  return JSON.stringify([call.name, readEvidenceKey(args), evidence, canonicalEvidence(pickDefined({ ...message }, READ_CONTEXT_FIELDS))]);
}

export interface CompletedTurnProjection extends FoldResult {
  readonly archiveEnd: number;
  readonly minKeep: number;
}

/** Project replay-only history. Supply isReadOnly to classify batches and exploration reads. */
export function projectCompletedToolTurns(
  messages: readonly CoreContextMessage[], policy: HistoryPolicy = {},
): CompletedTurnProjection {
  const plan = planHistoryProjection(messages, policy);
  const result = projectCompletedTurns(messages, plan, policy.isReadOnly);
  const active = policy.activeTurn === false ? undefined : plan.turns.at(-1);
  return { ...result, messages: invalidateRebuiltUsage(messages, result.messages, active ? active.end - active.start : 0) };
}

function projectCompletedTurns(
  messages: readonly CoreContextMessage[], plan: HistoryProjectionPlan, isReadOnly: HistoryPolicy["isReadOnly"],
): CompletedTurnProjection {
  const out = [...messages];
  let foldedCount = 0;
  let savedChars = 0;
  const replaceReceipt = (index: number, body: Record<string, unknown>) => {
    const original = messages[index]!;
    const replacement = withReceipt(original, body);
    if (replacement === original) return;
    out[index] = replacement;
    foldedCount++;
    savedChars += Math.max(0, JSON.stringify(original).length - JSON.stringify(replacement).length);
  };
  const seenReads = new Set<string>();
  let laterContext: string | undefined;
  for (let index = plan.turns.length - 1; index >= 0; index--) {
    const turn = plan.turns[index]!;
    if (!turn.groups || turn.end > plan.archiveEnd) continue;
    const context = JSON.stringify(canonicalEvidence(messages.slice(turn.start, turn.end).flatMap(message => {
      if (isSyntheticContextMessage(message)) return [message.content];
      if (isToolResultMessage(message)) return [];
      const fields = pickDefined({ ...message }, READ_CONTEXT_FIELDS);
      return Object.keys(fields).length ? [fields] : [];
    })));
    if (context !== laterContext) seenReads.clear();
    laterContext = context;
    let cumulativeBytes = 0;
    const writes: { call: HistoricalCall; assistantIndex: number; bytes: number; sourceBytes: number; cumulative: boolean }[] = [];
    // Scan newest-first so the first matching read stays intact. Writes and
    // other unverified groups fence the comparison with earlier reads.
    for (let g = turn.groups.length - 1; g >= 0; g--) {
      const group: ToolCallGroup = turn.groups[g]!;
      const canCompareReads = group.calls.every(confirmedRead);
      if (!canCompareReads) seenReads.clear();
      for (let c = group.calls.length - 1; c >= 0; c--) {
        const call: HistoricalCall = group.calls[c]!;
        const { name, args, body, readOnly } = call;
        const resultIndex = turn.start + call.resultIndex;
        if (canCompareReads) {
          const key = duplicateReadKey(call, messages[resultIndex]!);
          if (!key) {
            if (body.duplicate_read !== true) seenReads.clear();
            continue;
          }
          if (seenReads.has(key)) replaceReceipt(resultIndex, { historical_summary: true, duplicate_read: true,
            ...pickDefined(body, ["status", "session_id", "revision", "revision_confirmed", "view", "mode", "action", "report_kind"]) });
          else seenReads.add(key);
          continue;
        }
        const sourceBytes = name === "music_program" && typeof args.code === "string" ? Buffer.byteLength(args.code) : undefined;
        const cumulative = sourceBytes !== undefined || name === "music_batch" && !!isReadOnly && !readOnly;
        if (args.historical_summary || !(cumulative || name === "music_arrange" && args.action === "edit_midi")) continue;
        const bytes = Buffer.byteLength(JSON.stringify(args));
        if (cumulative) cumulativeBytes += bytes;
        writes.push({ call, assistantIndex: turn.start + group.assistantIndex, bytes, sourceBytes: sourceBytes ?? bytes, cumulative });
      }
    }
    const stubs = new Map<number, Map<string, Record<string, unknown>>>();
    const eligible = writes.filter(write => write.sourceBytes >= SINGLE_WRITE_ARGUMENT_BYTES ||
      write.cumulative && cumulativeBytes >= CUMULATIVE_WRITE_ARGUMENT_BYTES);
    if (eligible.some(({ call }) => !Number.isSafeInteger(call.body.revision))) continue;
    for (const { call, assistantIndex, bytes, sourceBytes } of eligible) {
      const stub = writeArgumentStub(call, sourceBytes);
      const text = JSON.stringify(stub);
      if (Buffer.byteLength(text) >= bytes) continue;
      savedChars += Math.max(0, JSON.stringify(call.args).length - text.length);
      const args = stubs.get(assistantIndex) ?? new Map<string, Record<string, unknown>>();
      args.set(call.id, stub);
      stubs.set(assistantIndex, args);
      replaceReceipt(turn.start + call.resultIndex, { ...stub, ...pickDefined(call.body, [
        "session_id", "revision_confirmed", "completed_step_indexes", "project_state", "score_summary",
      ]) });
    }
    for (const [assistantIndex, args] of stubs) {
      const assistant = messages[assistantIndex]!;
      const content = (assistant.content as Record<string, unknown>[]).map(part =>
        part.type === "toolCall" && args.has(String(part.id)) ? { ...part, arguments: args.get(String(part.id)) } : part);
      out[assistantIndex] = { ...assistant, content, usage: emptyUsage() };
    }
  }
  return { messages: out, archiveEnd: plan.archiveEnd, minKeep: plan.minKeep, foldedCount, savedChars };
}

function stripThinking<T extends CoreContextMessage>(message: T, defaultApi?: string): T[] {
  const api = message.api ?? defaultApi;
  if (message.role !== "assistant" || !Array.isArray(message.content) ||
      (api !== "openai-completions" && api !== "openai-chat")) return [message];
  const content = message.content.filter(part => !readableThinking(part));
  if (content.length === message.content.length) return [message];
  return content.length ? [{ ...message, content, usage: emptyUsage() }] : [];
}

// The host supplies prior messages only. Receipt protection governs folding
// and archival, independently of readable reasoning on the request copy.
export function projectTurnReasoning<T extends CoreContextMessage>(turn: readonly T[], defaultApi?: string, policy: HistoryPolicy = {}): T[] {
  if (policy.activeTurn) return [...turn];
  return invalidateRebuiltUsage(turn, turn.flatMap(message => stripThinking(message, defaultApi ?? policy.defaultApi)));
}

function summarizeToolText(toolName: string, rawText: string, maxChars: number): string {
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const parts: string[] = [`[folded ${toolName || String(parsed.operation ?? "tool")}`];
    if (parsed.status !== undefined) parts.push(`status=${parsed.status}`);
    if (["accompaniment", "glue"].includes(String(parsed.stage)) && typeof parsed.arranger_id === "string") {
      parts.push(`arranger=${parsed.arranger_id}`, `stage=${parsed.stage}`);
      if (Array.isArray(parsed.section_ids)) parts.push(`sections=${parsed.section_ids.slice(0, 4).join(",")}`);
      if (parsed.start_bar !== undefined && parsed.end_bar !== undefined) parts.push(`bars=${parsed.start_bar}-${parsed.end_bar}`);
    }
    if (parsed.revision !== undefined) parts.push(`rev=${parsed.revision}`);
    const vocal = readVocalReceipt(parsed.vocal_receipt);
    if (vocal) parts.push(`vocal=${vocal.patch_op}`, `region=${vocal.region_id}`, `candidate=${vocal.candidate_revision}`,
      `ranges=${vocal.changed_note_ranges.length}`);
    if (parsed.mode === "vocal_notes") parts.push(`region=${parsed.region_id}`, `next_frame=${parsed.next_start_frame ?? "end"}`);
    if (parsed.preview_kind === "vocal") parts.push(parsed.bypass_vocal_edit ? "vocal=dry" : "vocal=candidate",
      `samples=${parsed.start_samples}-${parsed.end_samples}`);
    if (parsed.session_id !== undefined) parts.push(`sid=${parsed.session_id}`);
    if (parsed.track_id !== undefined) parts.push(`trk=${parsed.track_id}`);
    if (parsed.artifact !== undefined) parts.push(`art=${parsed.artifact}`);
    if (parsed.step_count !== undefined) parts.push(`steps=${parsed.step_count}`);
    if (parsed.protection_passed !== undefined) parts.push(`prot=${parsed.protection_passed}`);
    if (Array.isArray(parsed.tracks)) parts.push(`tracks=${parsed.tracks.length}`);
    if (parsed.error_code !== undefined) parts.push(`err=${parsed.error_code}`);
    return `${parts.join(" ")}]`.slice(0, maxChars);
  } catch {
    const compact = rawText.replace(/\s+/gu, " ").trim();
    return `[folded ${toolName || "tool"}: ${compact.slice(0, Math.max(24, maxChars - 16))}]`;
  }
}

/**
 * Fold historical toolResult messages older than `keepRecentToolTurns` into compact single-line
 * invariant summaries so input token growth stays nearly flat across multi-round sessions.
 */
export function foldHistoricalToolMessages(messages: readonly CoreContextMessage[], options: FoldOptions = {}): FoldResult {
  return projectHistory(messages, options, "history");
}

// Emergency degradation is results-only. It may lower the size target, never
// the pairing, recovery or archive protections used by ordinary history.
export function emergencyFoldToolMessages(messages: readonly CoreContextMessage[], options: FoldOptions = {}): FoldResult {
  return projectHistory(messages, { keepRecentToolTurns: 0, maxSummaryChars: 128, ...options }, "emergency");
}

function projectHistory(messages: readonly CoreContextMessage[], options: FoldOptions, mode: "history" | "emergency" | "pi"): FoldResult {
  let keepRecent = Math.max(0, Math.floor(options.keepRecentToolTurns ?? 2));
  if (options.keepRecentToolTurns === undefined && (options.contextWindowChars ?? 0) > 0) {
    const usage = JSON.stringify(messages).length / options.contextWindowChars!;
    keepRecent = usage < 0.35 ? 4 : usage > 0.65 ? 1 : 2;
  }
  const maxSummaryChars = Math.max(64, options.maxSummaryChars ?? 220);
  const scope = options.readbackScope;
  const isReadOnly = options.isReadOnly ?? scope?.isReadOnly;
  const plan = planHistoryProjection(messages, { ...options, isReadOnly });
  const { turns } = plan;
  const completed = mode === "emergency" ? undefined : projectCompletedTurns(messages, plan, isReadOnly);
  const recentStart = turns.length - (options.activeTurn === false ? 0 : 1) - keepRecent;
  const toolIndices = messages.flatMap((message, index) => isToolResultMessage(message) ? [index] : []);
  const cutoff = toolIndices[Math.max(0, toolIndices.length - keepRecent)] ?? messages.length;
  const indicesToFold = new Map<number, HistoricalCall | undefined>();
  for (const [index, turn] of turns.entries()) {
    if (!turn.groups) continue;
    for (const group of turn.groups) {
      // Programs and nested batches require a dedicated projection preserving
      // execution indexes. A recent or protected sibling pins the entire group.
      if (group.calls.some(call => {
        const { name, resultIndex, readOnly, body } = call;
        // Leave score groups intact for the dedicated page budget, including
        // reads with an inferred revision that cannot be deduplicated.
        return confirmedRead(call) || turn.start + resultIndex >= cutoff ||
          hasScoreResult(messages[turn.start + resultIndex]!) ||
          name === "music_program" || name === "music_batch" || name === "music_skill" ||
          (readOnly && scope?.revision !== undefined && index >= recentStart &&
            body.revision === scope.revision && (scope.sessionId === undefined || body.session_id === scope.sessionId));
      })) continue;
      if (mode !== "emergency") indicesToFold.set(turn.start + group.assistantIndex, undefined);
      for (const call of group.calls) indicesToFold.set(turn.start + call.resultIndex, call);
    }
  }

  let foldedCount = completed?.foldedCount ?? 0;
  let savedChars = completed?.savedChars ?? 0;
  const out = (completed?.messages ?? messages).map((msg, idx) => {
    if (!indicesToFold.has(idx)) return msg;
    if (msg?.role === "assistant" && Array.isArray(msg.content)) {
      let changed = false;
      const content = msg.content.map((part: any) => {
        if (part?.type !== "toolCall" || !record(part.arguments) ||
            (part.name === "music_arrange" && (part.arguments.action === "edit_midi" || part.arguments.historical_summary))) return part;
        const args = redactSecretsAndHostPaths(summarizeHistoricalPayload(part.arguments, 6));
        const saved = JSON.stringify(part.arguments).length - JSON.stringify(args).length;
        if (saved <= 0) return part;
        savedChars += saved;
        changed = true;
        return { ...part, arguments: args };
      });
      return changed ? { ...msg, content, usage: emptyUsage() } : msg;
    }
    if (msg !== messages[idx]) return msg;
    const body = indicesToFold.get(idx)?.body;
    if (body?.revision_confirmed === false) {
      // Plain-text rev=... would make an inferred revision look confirmed.
      const shorter = withReceipt(msg, { ...pickDefined(body, [
        "status", "revision", "revision_confirmed", "session_id", "track_id", "view", "mode", "action", "report_kind",
      ]), payload_truncated: true });
      if (shorter !== msg) {
        foldedCount++;
        savedChars += JSON.stringify(msg).length - JSON.stringify(shorter).length;
      }
      return shorter;
    }
    const rawText = extractMessageText(msg);
    const toolName = String(msg.toolName ?? msg.name ?? "music_tool");
    const summary = rawText.length > maxSummaryChars ? summarizeToolText(toolName, rawText, maxSummaryChars) : rawText;
    const originalDetails = JSON.stringify(msg.details) ?? "";
    const originalStructured = JSON.stringify(msg.structuredContent) ?? "";
    const details = redactSecretsAndHostPaths(summarizeHistoricalPayload(msg.details ?? msg.structuredContent, 4));
    const compactSize = JSON.stringify(details).length;
    const foldDetails = originalDetails.length > compactSize;
    const foldStructured = originalStructured.length > compactSize;
    if (summary.length >= rawText.length && !foldDetails && !foldStructured) return msg;
    foldedCount += 1;
    savedChars += Math.max(0, rawText.length - summary.length) +
      (foldDetails ? originalDetails.length - compactSize : 0) + (foldStructured ? originalStructured.length - compactSize : 0);
    const content = summary.length >= rawText.length ? msg.content :
      typeof msg.content === "string" ? summary : [{ type: "text", text: summary }];
    return { ...msg, content, ...(foldDetails ? { details } : {}), ...(foldStructured ? { structuredContent: details } : {}) };
  });

  const active = options.activeTurn === false ? undefined : turns.at(-1);
  // Finish all index-based folding before dropping thinking-only assistants.
  const priorEnd = active?.start ?? out.length;
  const projected = mode === "pi" && turns.length
    ? out.flatMap((message, index) => index >= turns[0]!.start && index < priorEnd
      ? stripThinking(message, options.defaultApi) : [message]) : out;
  return { messages: invalidateRebuiltUsage(messages, projected, active ? active.end - active.start : 0),
    foldedCount, savedChars };
}

/**
 * Construct a Prompt-Cache-friendly message list:
 * - Keep `messages[0]` (system) strictly static so prefix KV/prompt caching stays hot.
 * - Fold historical toolResult payloads outside the recent window.
 * - Append the dynamic context after the complete conversation prefix and tool results.
 */
export function buildCacheStableContext(
  messages: readonly any[],
  staticSystemInstruction: string,
  dynamicWorkingMemory?: string,
  options: FoldOptions & { readonly musicInvariantsAnchor?: string; readonly audioReadingOverrides?: string;
    readonly vocalGuidance?: string; readonly vocalPatchSchema?: string; readonly skillContext?: string;
    readonly sessionState?: Record<string, unknown> } = {},
): CacheStableContextResult {
  const history = messages.filter(message => !isSyntheticContextMessage(message));
  const folded = projectHistory(history, options, "pi");
  const next = [...folded.messages];
  const first = next[0];
  if (first?.role === "system") {
    const existing = String(first.content ?? "");
    const stableContent = existing.includes(staticSystemInstruction)
      ? existing
      : `${existing}\n\n${staticSystemInstruction}`;
    next[0] = { ...first, content: stableContent };
  } else {
    next.unshift({ role: "system", content: staticSystemInstruction });
  }

  const dynamicBlocks: string[] = [];
  if (dynamicWorkingMemory && dynamicWorkingMemory.trim().length > 0) {
    dynamicBlocks.push(`<working_memory>${dynamicWorkingMemory}</working_memory>`);
  }
  if (options.musicInvariantsAnchor && options.musicInvariantsAnchor.trim().length > 0) {
    dynamicBlocks.push(`<music_invariants>${options.musicInvariantsAnchor}</music_invariants>`);
  }

  if (options.sessionState && Object.keys(options.sessionState).length > 0) {
    dynamicBlocks.push(`<session_state>${JSON.stringify(options.sessionState).replaceAll("<", "\\u003c")}</session_state>`);
  }

  if (options.audioReadingOverrides?.trim()) {
    dynamicBlocks.push("<audio_reading_overrides>" + options.audioReadingOverrides + "</audio_reading_overrides>");
  }

  if (options.vocalGuidance?.trim()) dynamicBlocks.push(options.vocalGuidance);
  if (options.vocalPatchSchema) dynamicBlocks.push(`<vocal_patch_schema>${options.vocalPatchSchema}</vocal_patch_schema>`);
  if (options.skillContext?.trim()) dynamicBlocks.push(options.skillContext);

  if (dynamicBlocks.length > 0) {
    next.push({
      role: "user",
      customType: "music-working-memory",
      content: [{ type: "text", text: dynamicBlocks.join("\n") }],
      timestamp: 0,
    });
  }

  return {
    messages: next,
    foldedCount: folded.foldedCount,
    savedChars: folded.savedChars,
    cacheStableSystemPrefix: true,
  };
}
