import { projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import { activeGlueRoles, defaultMelodyDirective, isDelegatableArrangerStage, readVocalReceipt, sectionNeedsLead, MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { canAuditSections, sectionProgressStage, technicalAuditFlags } from "../../music-domain/src/section-planner.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";
import { arrangerRange, chordWriteRange, copiedAccompaniment, copyDestinationRange, excludedRoles, glueTargetTracks, midiEventRanges, resolveMutationBarRange, validBarRange } from "./lock-guard.ts";
import { isReadOnlyMusicTool, isVocalInspection, isVocalPreview } from "./tool-read-policy.ts";
import { vocalReadback } from "./phrase-readback.ts";

function knownRole(value: unknown): string | undefined {
  const role = typeof value === "string" ? value.trim().toLowerCase() : "";
  return role && role !== "unknown" ? role : undefined;
}

export function resolveTrackRole(snap: ReturnType<MusicInvariantsMemory["snapshot"]>, id: string,
  explicit?: unknown, hint?: unknown): string {
  const project = knownRole(snap.role_map?.[id]) ?? knownRole(snap.track_roles[id]);
  return knownRole(explicit) ?? project ?? knownRole(hint) ?? "unknown";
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

/** A group owns arrangement state. Locks and feedback belong to the user at restore time. */
export function groupMemory(current: MusicInvariantsMemory, target: ReturnType<MusicInvariantsMemory["snapshot"]>,
    group: string, session: string, revision: number, operationId?: string) {
  const live = current.snapshot();
  const next = MusicInvariantsMemory.fromSnapshot({ ...target, project_group_id: group, project_operation_id: operationId,
    locked_scopes: live.locked_scopes, recent_feedback: live.recent_feedback });
  next.reconcileDiskSession(session, revision);
  next.invalidateCalibrationEvidence();
  next.invalidateAnchorGate();
  return next;
}

/** Rebind a historical arrangement to the current session. User constraints survive rollback.
 * A legacy checkpoint has no key provenance or section plan. */
export function restoredMusicMemory(current: MusicInvariantsMemory, saved: object | undefined,
    project: Record<string, any>, checkpointId: string) {
  const live = current.snapshot();
  const next = MusicInvariantsMemory.fromSnapshot({
    ...(!saved ? { key_unspecified: true } : saved),
    project_group_id: undefined, project_operation_id: undefined,
    locked_scopes: live.locked_scopes, recent_feedback: live.recent_feedback,
    checkpoints: live.checkpoints, active_checkpoint_id: checkpointId,
  });
  next.reconcileDiskSession(project.session_id, project.revision);
  next.invalidateEvidence();
  next.invalidateCalibrationEvidence();
  next.invalidateAnchorGate();
  const ids = new Set(project.tracks.map((track: { track_id: string }) => track.track_id));
  for (const id of Object.keys(next.snapshot().track_roles)) if (!ids.has(id)) next.removeTrackRole(id);
  syncMusicMemoryFromResult(next, project, "music_inspect", { view: "summary" });
  return next;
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
  if (tool === "music_arrange" && action === "preview_midi") return false;
  if (tool === "music_style" && (action === "seam_list" || action === "blueprint" && params.style_recipe !== undefined)) return false;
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
  const vocalRead = isVocalInspection(tool, params);
  const vocalWrite = tool === "music_revise" && action === "vocal_patch";
  if (isVocalPreview(tool, params)) return false;
  if (vocalRead || vocalWrite) {
    if (!succeeded || body.revision_confirmed === false || !Number.isSafeInteger(currentRevision) ||
        typeof params.session_id === "string" && before.session_id !== undefined && params.session_id !== before.session_id ||
        body.project_revision !== undefined && body.project_revision !== currentRevision) return false;
    const receipt = vocalWrite ? readVocalReceipt(body.vocal_receipt) : undefined;
    if (vocalWrite && (!receipt || body.staged !== true || receipt.candidate_revision !== body.candidate_revision ||
        receipt.track_id !== params.track_id || receipt.region_id !== params.region_id ||
        receipt.source_sha256 !== (params.expected_source_sha256 ?? params.source_sha256) ||
        receipt.patch_op !== (params.patch as { op?: unknown } | undefined)?.op)) return false;
    if (!musicMemory.bindSession(sessionId, currentRevision)) return false;
    if (vocalRead) {
      const readback = vocalReadback(body);
      if (readback && tool === "music_inspect" && body.view === "vocal_edits")
        musicMemory.recordVocalRead("vocal_edits", readback);
      if (readback && tool === "music_analyze" && body.mode === "vocal_notes" &&
          body.track_id === params.track_id && body.region_id === params.region_id)
        musicMemory.recordVocalRead("vocal_notes", readback);
    } else {
      musicMemory.recordVocalReceipt(receipt);
      musicMemory.invalidateEvidence();
      musicMemory.invalidateAnchorAudioGate();
    }
    return before.hash !== musicMemory.snapshot().hash;
  }
  if (!musicMemory.bindSession(sessionId, tool === "music_batch" ? undefined : currentRevision, lifecycleSwitch && succeeded)) return false;
  if (succeeded && (lifecycleSwitch || (tool === "music_project" && action === "close") || tool === "music_close_project")) {
    musicMemory.clearArrangementSpec();
    musicMemory.clearVocalState();
  }
  if (tool === "music_arrange" && action === "rearrange_with_style") {
    if (succeeded) {
      musicMemory.invalidateVocalReads();
      musicMemory.invalidateCalibrationEvidence();
      musicMemory.invalidateAnchorGate();
      if (typeof body.checkpoint_id === "string") musicMemory.recordCheckpoint(body.checkpoint_id);
    }
    return before.hash !== musicMemory.snapshot().hash;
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
    if (!isReadOnlyMusicTool(tool, params))
      musicMemory.invalidateVocalReads(typeof body.candidate_revision === "number" ? body.candidate_revision : undefined);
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
  const referenceImport = tool === "music_style" && action === "import_reference_tracks";
  const wroteProject = !isReadOnlyMusicTool(tool, params) && !packCatalogWrite &&
    (referenceImport || !["music_style", "music_audition_render", "music_export_artifact", "music_audition"].includes(tool)) &&
    !stemAudit && action !== "checkpoint_save" && body.idempotent_hit !== true && body.idempotent_replay !== true;
  if (tool && wroteProject) musicMemory.invalidateEvidence();
  const mutated = succeeded && body.idempotent_hit !== true && body.idempotent_replay !== true && !body.no_op_reason;
  if (mutated && wroteProject)
    musicMemory.invalidateVocalReads(typeof body.candidate_revision === "number" ? body.candidate_revision : undefined);
  if (mutated && ((tool === "music_sound" && ["bind", "pack_apply"].includes(action)) || tool === "music_bind_sound" || setup || referenceImport || tool === "music_arrange" && action === "import_midi")) {
    musicMemory.invalidateCalibrationEvidence();
    musicMemory.invalidateAnchorGate();
  }
  if (mutated && (tool === "music_mix" || tool === "music_mix_update")) musicMemory.invalidateAnchorAudioGate();
  let changed = false;
  const timelineWrite = tool === "music_set_timeline" || tool === "music_project" && action === "set_timeline";
  if (typeof body.bpm === "number") {
    musicMemory.updateTimeline({ bpm: body.bpm,
      ...(timelineWrite ? { numerator: Number(body.numerator ?? params.numerator),
        denominator: Number(body.denominator ?? params.denominator),
        variable_meter: Array.isArray(body.meter_map) ? body.meter_map.length > 1 : Array.isArray(params.meter_map) ? params.meter_map.length > 1 : undefined,
        variable_tempo: Array.isArray(body.tempo_map) ? body.tempo_map.length > 0 : Array.isArray(params.tempo_map) ? params.tempo_map.length > 0 : undefined } : {}) });
    changed = true;
  }
  if (body.timeline && typeof body.timeline === "object") {
    const tl = body.timeline as Record<string, any>;
    musicMemory.updateTimeline({ bpm: tl.bpm, numerator: tl.numerator, denominator: tl.denominator,
      ...(Array.isArray(tl.tempo_map) || lifecycleSwitch || tool === "music_session_summary" || tool === "music_inspect"
        ? { variable_tempo: Array.isArray(tl.tempo_map) && tl.tempo_map.length > 0 } : {}),
      ...(Array.isArray(tl.meter_map) || action === "set_timeline" || lifecycleSwitch || params.view === "summary"
        ? { variable_meter: Array.isArray(tl.meter_map) && tl.meter_map.length > 1 } : {}) });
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
    const role = target ? resolveTrackRole(snap, target, params.role ?? body.role, body.role_hint) : undefined;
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
      // Symbolic warnings only update evidence.
      musicMemory.setAnchorGate({ ...gate, midi_revision: currentRevision });
    }
    if (stemAudit && sessionId && typeof body.passed === "boolean" &&
      Array.isArray(body.blocking_flags) && body.blocking_flags.every((flag: unknown) => typeof flag === "string")) {
      const range = body.range && typeof body.range === "object" ? body.range as Record<string, unknown> : body;
      const audited = validBarRange(range.start_bar, range.end_bar);
      const failures = technicalAuditFlags(body.blocking_flags);
      if (audited && failures.length && snap.sections.length) musicMemory.setSongStage("repair_pending");
      if (anchorId && anchor && audited && audited[0] <= anchor.start_bar && audited[1] >= anchor.end_bar) {
        const policyId = typeof body.policy_id === "string" && body.policy_id ? body.policy_id : undefined;
        if (snap.calibration_evidence && policyId && policyId !== snap.calibration_evidence.policy_id) {
          musicMemory.invalidateCalibrationEvidence();
        }
        const sameAnchor = gate?.session_id === sessionId && gate.section_id === anchorId &&
          gate.start_bar === anchor.start_bar && gate.end_bar === anchor.end_bar;
        musicMemory.setAnchorGate({ session_id: sessionId, section_id: anchorId,
          start_bar: anchor.start_bar, end_bar: anchor.end_bar, midi_revision: sameAnchor ? gate.midi_revision : undefined,
          audio_revision: currentRevision, policy_id: policyId,
          passed: body.passed && body.blocking_flags.length === 0, blocking_flags: failures });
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
  if (succeeded && !snap.recovery_required && tool === "music_analyze" && params.mode === "form_audit" && Array.isArray(body.flag_codes) && Array.isArray(body.per_section) &&
    canAuditSections(snap.sections) && snap.sections.every((section) => (body.per_section as any[]).some((entry) =>
      entry?.start_bar === section.start_bar && entry?.end_bar === section.end_bar)) && musicMemory.recordEvidence("audit", currentRevision)) {
    const failures = technicalAuditFlags(body.flag_codes);
    if (gate && gate.session_id === snap.session_id && gate.audio_revision === currentRevision) {
      failures.push(...technicalAuditFlags(gate.blocking_flags));
    }
    musicMemory.setSongStage(failures.length ? "repair_pending" : "locked_export");
    if (!failures.length) for (const section of snap.sections) musicMemory.updateSectionStatus(section.id ?? section.name, "verified");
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
  if (body.staged && succeeded && action === "desktop_edit" && params.edit_action === "apply" &&
      typeof params.track_id === "string" && Array.isArray(params.edit_steps) && Array.isArray(body.steps)) {
    const source = params.track_id;
    for (const [i, step] of params.edit_steps.entries()) {
      const copy = body.steps[i]?.new_track_id;
      if (step.op === "track_copy" && typeof copy === "string") {
        const role = resolveTrackRole(snap, source);
        musicMemory.registerTrackRole(copy, role);
        if (snap.role_map?.[source]) musicMemory.setRoleMap({ ...musicMemory.snapshot().role_map, [copy]: role });
      }
      if (step.op === "track_delete") musicMemory.removeTrackRole(source);
    }
  }
  // Keep the assignment used by section tracking and the role used by locks in sync.
  const updates: Record<string, string> = {};
  const register = (id: string, explicit: unknown, hint: unknown) => {
    const role = resolveTrackRole(snap, id, explicit, hint);
    if (snap.role_map && Object.hasOwn(snap.role_map, id) && role !== snap.role_map[id]) updates[id] = role;
    musicMemory.registerTrackRole(id, role);
  };
  if (Array.isArray(body.tracks)) {
    for (const tr of body.tracks) {
      if (typeof tr?.track_id === "string") register(tr.track_id, tr.role, tr.role_hint);
    }
  }
  if (typeof body.track_id === "string" && (action === "create_track" || tool === "music_create_track")) {
    register(body.track_id, knownRole(params.role) ?? body.role, body.role_hint);
  }
  if (Object.keys(updates).length) musicMemory.setRoleMap({ ...musicMemory.snapshot().role_map, ...updates });
  return changed || before.hash !== musicMemory.snapshot().hash;
}

export function needsRecovery(body: Record<string, unknown>): boolean {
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
  const arranger = snap.active_arranger;
  const gate = snap.anchor_gate;
  const failures = gate && gate.session_id === snap.session_id && gate.audio_revision === snap.revision
    ? technicalAuditFlags(gate.blocking_flags) : [];
  return [
    `director_stage=${snap.song_stage}`,
    `arranger=${arranger?.arranger_id ?? "generic"}/${arranger?.mode ?? "generic"}`,
    ...(failures.length ? [`technical_flags=[${failures.join(",")}]`] : []),
    "可按需跳步、留白、做减法或原样保留，目标已达到可直接结束。",
  ].join(" | ");
}
