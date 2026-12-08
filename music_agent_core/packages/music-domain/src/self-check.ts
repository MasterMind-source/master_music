export type SelfCheckDecision =
  | "AUTO_REMEDIATE_ONCE"
  | "PASS_TECHNICAL_AWAIT_HUMAN_AUDITION"
  | "PARTIAL_ESCALATE_HUMAN";

export interface RemediationAction {
  readonly kind: "mix_update" | "midi_range_replace" | "midi_edit" | "export_artifact";
  readonly flag: string;
  readonly target_tracks?: readonly string[];
  readonly suggestion: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
}

export interface SelfCheckResult {
  readonly decision: SelfCheckDecision;
  readonly attempt: number;
  readonly max_auto_fixes: number;
  readonly evidence_layers: {
    readonly facts: readonly string[];
    readonly heuristics: readonly string[];
    readonly human_required: {
      readonly human_audition_required: true;
      readonly note: string;
    };
  };
  /** Convenience aliases matching three-track verification assertions. */
  readonly facts: readonly string[];
  readonly heuristics: readonly string[];
  readonly human_audition_required: true;
  readonly remediation_actions: readonly RemediationAction[];
}

/**
 * Three-track technical self-check engine consuming real `music_analyze_audio` and
 * `music_analyze_midi` outputs (strictly keeping facts, remediation heuristics, and
 * human aesthetic audition separate, with a hard single-pass auto-remediation cap).
 */
export function evaluateTechnicalSelfCheck(input: {
  audio?: any;
  midi?: any;
  attempt?: number;
  maxAutoFixes?: number;
}): SelfCheckResult {
  const a = input.audio ?? {};
  const m = input.midi ?? {};
  const attempt = Math.max(0, input.attempt ?? 0);
  const maxAutoFixes = Math.max(0, input.maxAutoFixes ?? 1);

  const rawFlags = new Set<string>([
    ...(Array.isArray(a.technical_flags) ? a.technical_flags.map(String) : []),
    ...(Array.isArray(m.technical_flags) ? m.technical_flags.map(String) : []),
  ]);

  const facts: string[] = [];
  const pushFact = (code: string) => { if (!facts.includes(code)) facts.push(code); };

  if (a.has_clipping === true || Number(a.clipped_samples ?? 0) > 0 || rawFlags.has("clipping_detected")) {
    pushFact("clipping_detected");
  }
  if (a.non_silent === false || rawFlags.has("all_silent")) {
    pushFact("all_silent");
  }
  if (
    (Array.isArray(a.silent_segments) && a.silent_segments.some((s: any) => Number(s?.duration_seconds ?? s?.duration ?? 0) >= 1.0)) ||
    rawFlags.has("long_silence_gap")
  ) {
    pushFact("long_silence_gap");
  }
  if (
    (Array.isArray(m.low_end_crowding) && m.low_end_crowding.length > 0) ||
    m.low_end_crowding === true ||
    rawFlags.has("low_end_crowding")
  ) {
    pushFact("low_end_crowding");
  }
  if (
    (Array.isArray(m.register_overlaps) && m.register_overlaps.length > 0) ||
    rawFlags.has("register_overlap_detected")
  ) {
    pushFact("register_overlap_detected");
  }
  if (rawFlags.has("empty_track") || (Array.isArray(m.tracks) && m.tracks.some((t: any) => Number(t?.note_count ?? 0) === 0))) {
    pushFact("empty_track");
  }
  if (rawFlags.has("static_velocity")) pushFact("static_velocity");
  if (rawFlags.has("zero_cc_expression")) pushFact("zero_cc_expression");

  const actions: RemediationAction[] = [];
  if (facts.includes("clipping_detected")) {
    actions.push({
      kind: "mix_update",
      flag: "clipping_detected",
      suggestion: "Lower track gains by 3–4 dB via music_mix_update and re-export WAV to eliminate digital clipping.",
      parameters: { volume_db_delta: -4 },
    });
  }
  if (facts.includes("low_end_crowding")) {
    const crowdingTargets: string[] | undefined = Array.isArray(m.low_end_crowding)
      ? [...new Set<string>(m.low_end_crowding.flatMap((c: any) => [c?.track_b, c?.track_a]).filter(Boolean).map(String))]
      : undefined;
    actions.push({
      kind: "midi_range_replace",
      flag: "low_end_crowding",
      target_tracks: crowdingTargets,
      suggestion: "Move conflicting non-bass notes below MIDI 55 (G3) up one octave (+12 semitones) so bass owns the low register.",
      parameters: { transpose_semitones: 12, min_non_bass_pitch: 55 },
    });
  }
  if (facts.includes("register_overlap_detected")) {
    const overlapTargets: string[] | undefined = Array.isArray(m.register_overlaps)
      ? [...new Set<string>(m.register_overlaps.flatMap((c: any) => [c?.track_b]).filter(Boolean).map(String))]
      : undefined;
    actions.push({
      kind: "midi_range_replace",
      flag: "register_overlap_detected",
      target_tracks: overlapTargets,
      suggestion: "Separate overlapping harmonic/melodic track registers by transposing the upper voice or thinning colliding notes.",
    });
  }
  if (facts.includes("all_silent") || facts.includes("empty_track") || facts.includes("long_silence_gap")) {
    actions.push({
      kind: "midi_edit",
      flag: facts.includes("all_silent") ? "all_silent" : facts.includes("empty_track") ? "empty_track" : "long_silence_gap",
      suggestion: "Populate missing/silent bars with notes and sound bindings, then save and re-export WAV.",
    });
  }
  if (facts.includes("static_velocity") || facts.includes("zero_cc_expression")) {
    actions.push({
      kind: "midi_range_replace",
      flag: facts.includes("zero_cc_expression") ? "zero_cc_expression" : "static_velocity",
      suggestion: "Add dynamic velocity phrasing and CC64/CC11 expression events for musical phrasing.",
    });
  }

  const decision: SelfCheckDecision =
    facts.length === 0
      ? "PASS_TECHNICAL_AWAIT_HUMAN_AUDITION"
      : attempt < maxAutoFixes
        ? "AUTO_REMEDIATE_ONCE"
        : "PARTIAL_ESCALATE_HUMAN";

  const heuristics = actions.map((act) => `${act.kind}:${act.flag}`);
  const finalActions = decision === "PASS_TECHNICAL_AWAIT_HUMAN_AUDITION" ? [] : actions;

  return Object.freeze({
    decision,
    attempt,
    max_auto_fixes: maxAutoFixes,
    evidence_layers: Object.freeze({
      facts: Object.freeze([...facts]),
      heuristics: Object.freeze(heuristics),
      human_required: Object.freeze({
        human_audition_required: true as const,
        note: "Technical analysis verifies signal and MIDI facts only; final musical aesthetics require human audition.",
      }),
    }),
    facts: Object.freeze([...facts]),
    heuristics: Object.freeze(heuristics),
    human_audition_required: true,
    remediation_actions: Object.freeze(finalActions),
  });
}
