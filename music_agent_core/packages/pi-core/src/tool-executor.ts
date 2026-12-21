import { randomUUID } from "node:crypto";
import { hostArguments, normalizeMix } from "../../../../music_integration/mix-wire.ts";
import { audioOperation, batchAudioOperation, projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import { isDelegatableArrangerStage, type ActiveArranger, MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { activeArrangerOf, GENERIC_ARRANGER, GENERIC_SEAM_ARRANGER_ID, resolveArrangementStrategy } from "../../music-domain/src/full-song-orchestrator.ts";
import type { CapabilityRequest, CapabilityResponse } from "../../integration-port/src/index.ts";
import { backingBalance } from "../../music-domain/src/phrase-loop.ts";
import { currentPhraseReview, phraseWindow, vocalReadback, writeReceipt } from "./phrase-readback.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";
import { type CandidateVocalLocks, type CheckedVocalLocks, InvalidTimeRange, arrangerRange, checkLockedScopeViolation,
  groupLocks, isLocalVocalPatch, needsRouting, mixDependencies } from "./lock-guard.ts";
import { needsRecovery, resolveTrackRole, syncMusicMemoryFromResult } from "./memory-sync.ts";
import { isReadOnlyMusicTool, isVocalInspection, isVocalPreview } from "./tool-read-policy.ts";
export { isReadOnlyMusicTool } from "./tool-read-policy.ts";
import { v2ToolSchemas } from "./v2-tool-schemas.ts";

export function hasUnknownOutcome(body: Record<string, unknown>): boolean {
  if ([body.status, body.error_category, body.error_code, body.rollback_status].some(value =>
    /uncertain|timeout|timed_out|deadline_exceeded/i.test(String(value)))) return true;
  return Array.isArray(body.steps) && body.steps.some(step => step?.response && hasUnknownOutcome(step.response));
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
  options: {
    mixOnly?: boolean; candidate?: boolean; authoritativeIds?: boolean;
    vocalLocks?: CandidateVocalLocks;
    onCacheHit?: (key: string, tool: string) => void; onCacheMiss?: (tool: string) => void;
  } = {},
) {
  let tail = Promise.resolve();
  let pendingWrites = 0;
  const seen = new Map<string, number | undefined>();
  const readCache = new Map<string, CapabilityResponse>();
  let cacheHits = 0;
  let failedRequest: string | undefined;
  let consecutiveFingerprint: string | undefined;
  let consecutiveCount = 0;
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) :
    value && typeof value === "object" ? Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !["operation_id", "operationId"].includes(key)).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => [key, canonical(child)])) : value;
  const cacheKey = (tool: string, params: Record<string, unknown>): string | undefined => {
    const query = tool === "music_inspect" && params.view === "discover" ||
      tool === "music_sound" && params.action === "catalog" ||
      tool === "music_style" && ["seam_list", "list"].includes(String(params.action));
    return query ? JSON.stringify([tool, canonical(params)]) : undefined;
  };
  const execute = (
    tool: string,
    params: Record<string, unknown>,
    request: CapabilityRequest,
    invoke: (request: CapabilityRequest) => Promise<CapabilityResponse>,
  ): Promise<CapabilityResponse> => {
    const mixing = tool === "music_mix" || tool === "music_mix_update";
    const audioRequest = !!projectIndependentOperation(tool, params);
    if (options.authoritativeIds || options.mixOnly || mixing || tool === "music_batch") {
      // The port binds project artifacts. External references must stay sessionless.
      const session = audioRequest || audioOperation(tool, params) ? undefined : memory.snapshot().session_id;
      params = hostArguments(params, session);
      if (mixing) {
        try {
          params = normalizeMix(params, field_path => { throw field_path; });
        } catch (field_path) {
          if (!Array.isArray(field_path)) throw field_path;
          // The candidate service owns retry accounting, including alias conflicts.
          if (!options.authoritativeIds) {
            const operation_id = request.operation_id ?? request.operationId ?? "";
            return Promise.resolve({ operation_id, operationId: operation_id, status: "rejected",
              error_code: "conflicting_gain_aliases", error_category: "invalid_input", summary: "Conflicting fader values",
              recovery_hint: "Use one gain value.", result: { field_path } });
          }
        }
      }
      request = { ...request, input: params };
    }
    const readOnly = isReadOnlyMusicTool(tool, params);
    const requestKey = JSON.stringify([tool, canonical(params), request.expected_revision, memory.snapshot().hash]);
    const cacheCandidate = cacheKey(tool, params);
    if (!readOnly && !options.authoritativeIds) readCache.clear();
    if (!readOnly) pendingWrites++;
    const dispatch = async (): Promise<CapabilityResponse> => {
      const arrangerStage = tool === "music_arrange" && params.action === "apply_arranger_stage";
      const isPackApply = (name: string, input: Record<string, unknown>) => name === "music_sound" && input.action === "pack_apply";
      const packApply = isPackApply(tool, params);
      const revisionEdit = tool === "music_revise";
      const vocalPatch = revisionEdit && params.action === "vocal_patch";
      const vocalPreview = isVocalPreview(tool, params);
      const vocalInspection = isVocalInspection(tool, params);
      const mixEdit = tool === "music_mix" || tool === "music_mix_update";
      const receiptImport = tool === "music_arrange" && params.action === "import_midi" ||
        tool === "music_style" && params.action === "import_reference_tracks";
      const explicitOperation = receiptImport || arrangerStage || packApply || revisionEdit || mixEdit || vocalPreview;
      const suppliedRevision = explicitOperation && typeof params.expected_revision === "number" ? params.expected_revision : undefined;
      const expectedRevision = receiptImport ? suppliedRevision ?? request.expected_revision : request.expected_revision ?? suppliedRevision;
      const operationId = !options.authoritativeIds && explicitOperation && typeof params.operation_id === "string" ? params.operation_id : request.operation_id ?? request.operationId ?? "";
      const reply = (status: CapabilityResponse["status"], code: string, category: string, fields: Record<string, unknown> = {}): CapabilityResponse =>
        ({ operation_id: operationId, operationId, status, summary: code, error_code: code, error_category: category, result: fields });
      const before = memory.snapshot();
      if (!options.authoritativeIds && !audioRequest && consecutiveCount >= 2 && requestKey === failedRequest && !before.recovery_required)
        return reply("rejected", "failure_loop_blocked", "precondition", { loop_guard_triggered: true, retryable: false });
      if (cacheCandidate && !before.recovery_required) {
        const cached = readCache.get(cacheCandidate);
        if (cached) {
          cacheHits++;
          options.onCacheHit?.(cacheCandidate, tool);
          const clone = structuredClone(cached);
          const op = request.operation_id ?? request.operationId;
          return op !== undefined ? { ...clone, operation_id: op, operationId: op } : clone;
        }
      }
      options.onCacheMiss?.(tool);
      const summary = tool === "music_session_summary" || (tool === "music_inspect" && [undefined, "summary"].includes(params.view as string | undefined));
      const scopedSummary = ["track_id", "track_ids", "track_name", "start_bar", "end_bar", "start_beat", "end_beat", "start_seconds", "end_seconds"].some((key) => params[key] !== undefined);
      const rejectRecovery = () => reply("rejected", "recovery_required", "precondition", {
        recovery_condition: "RECOVERY_REQUIRED", recovery_hint: before.disk_reopen_required ? "desktop_reopen" : "read_current_session_summary_before_any_write",
        next_action: before.disk_reopen_required ? "desktop_reopen" : "call music_inspect(view='summary', include_notes=false) to clear recovery gate",
      });
      const styleActions = (v2ToolSchemas.music_style.properties as { action: { enum: readonly unknown[] } }).action.enum;
      const invalidStyle = (name: string, input: Record<string, unknown>): boolean => name === "music_style" && !styleActions.includes(input.action);
      const batchSteps = tool === "music_batch" ? normalizeBatchSteps(params.steps) : [];
      const contains = (steps: Record<string, unknown>[], predicate: (name: string, input: Record<string, unknown>) => boolean): boolean =>
        steps.some((step) => predicate(String(step.op), step) ||
          (step.op === "music_batch" && contains(normalizeBatchSteps(step.steps), predicate)));
      if (contains(batchSteps, name => name === "music_skill"))
        return reply("rejected", "skill_not_supported_in_batch", "invalid_input");
      if (contains(batchSteps, (name, input) => isVocalInspection(name, input) || isVocalPreview(name, input) ||
          name === "music_revise" && input.action === "vocal_patch"))
        return reply("rejected", "vocal_tool_not_supported_in_batch", "invalid_input");
      const batchAudio = tool === "music_batch" && batchAudioOperation(params.steps);
      if (batchAudio) return reply("rejected", batchAudio + "_not_supported_in_batch", "invalid_input");
      if (invalidStyle(tool, params) || contains(batchSteps, invalidStyle)) return reply("rejected", "unknown_style_action", "invalid_input");
      if (options.mixOnly && (vocalPatch || vocalPreview))
        return reply("rejected", "candidate_operation_forbidden", "precondition");
      if (before.recovery_required && !readOnly && !audioRequest) return rejectRecovery();
      const invalidReviseId = (name: string, input: Record<string, unknown>) => name === "music_revise" &&
        ["track_id", "session_id", "clip_id", "operation_id"].some(key =>
          (key === "track_id" || input[key] !== undefined) && (typeof input[key] !== "string" || !input[key].trim()));
      if (invalidReviseId(tool, params) || contains(batchSteps, invalidReviseId))
        return reply("rejected", "invalid_tool_arguments", "invalid_input");
      let lock;
      let checked: CheckedVocalLocks | undefined;
      try {
        lock = audioRequest ? undefined : checkLockedScopeViolation(memory, tool, params);
        if (lock && vocalPatch && options.candidate && before.session_id && typeof params.region_id === "string" &&
            typeof params.track_id === "string" && Number.isSafeInteger(expectedRevision) &&
            expectedRevision === params.expected_revision && expectedRevision === before.revision && isLocalVocalPatch(params)) {
          // Read through the same host-scoped port while this candidate call
          // owns the queue. Neither transcript nor persisted memory is a lock input.
          const read = await Promise.resolve().then(() => invoke({
            operation: "inspect_view", operation_id: "vocal-lock:" + randomUUID(), expected_revision: expectedRevision,
            input: { view: "vocal_edits", session_id: before.session_id, track_id: params.track_id, region_id: params.region_id },
          })).catch(() => undefined);
          const raw = read?.result as Record<string, unknown> | undefined;
          const trusted = read?.status === "succeeded" && read.revision_confirmed !== false &&
            raw?.revision === expectedRevision ? capabilityResultBody(read) : undefined;
          if (trusted && !trusted.error_code && !needsRecovery(trusted) && memory.snapshot().hash === before.hash) {
            const scopes = lock.locks;
            lock = checkLockedScopeViolation(memory, tool, params, undefined, trusted);
            if (!lock) checked = new Map([[params.track_id, scopes]]);
          }
        }
      } catch (error) {
        if (error instanceof InvalidTimeRange) return reply("rejected", error.message, "invalid_input");
        throw error;
      }
      let routingRevision: number | undefined;
      const historyAction = tool === "music_arrange" && params.action === "desktop_edit" &&
        (params.edit_action === "undo" || params.edit_action === "redo") ? params.edit_action : undefined;
      const routingPatch = tool === "music_mix" && ["sends","returns","sidechains","groups","send_automation","output_bus","node_id"].some(k => params[k] !== undefined);
      if (before.locked_scopes.length && !readOnly && !audioRequest &&
          (!lock || before.session_id && (historyAction || routingPatch)) &&
          (needsRouting(tool, params) || contains(batchSteps, needsRouting))) {
        const revision = expectedRevision ?? before.revision;
        if (revision !== undefined && before.revision !== undefined && revision < before.revision)
          return reply("rejected", "stale_expected_revision", "conflict", { revision: before.revision });
        if (!before.session_id) return reply("rejected", "mix_scope_unverified", "precondition");
        const read = await invoke({ operation: "inspect_view", operation_id: `${operationId}:mix-scope`,
          input: { view: "summary", include_notes: false } }).catch(() => undefined);
        const summary = read?.status === "succeeded" ? capabilityResultBody(read) : undefined;
        if (!summary || summary.session_id !== before.session_id || typeof summary.revision !== "number" ||
            summary.revision !== (revision ?? summary.revision)) {
          return reply("rejected", "mix_scope_unverified", "precondition");
        }
        routingRevision = summary.revision;
        const graph = mixDependencies(summary.mix_buses, summary.tracks);
        if (historyAction) {
          const history = summary.edit_history as Record<string, unknown> | undefined;
          const scope = history?.[historyAction + "_scope"] as Record<string, unknown> | undefined;
          const affected = scope?.track_ids;
          if (typeof params.track_id === "string" && history?.[historyAction] === params.track_id &&
              !history[historyAction + "_group_id"] &&
              (history[historyAction + "_track_only"] === true || scope?.global === false &&
                Array.isArray(affected) && affected.length && !scope.order)) {
            const tracks = Array.isArray(affected) ? affected : [params.track_id];
            lock = checkLockedScopeViolation(memory, "music_mix", { tracks: tracks.map(track_id => ({ track_id })) }, graph);
          }
        } else {
          lock = checkLockedScopeViolation(memory, tool, params, graph);
        }
      }
      if (lock) return reply("rejected", "locked_scope_violation", "precondition", {
        ...lock, recovery_hint: "respect_locked_scopes_or_ask_user_to_unlock",
        next_action: "modify_outside_locked_bars_or_ask_user_to_unlock",
      });
      const explicitSession = typeof params.session_id === "string" ? params.session_id : undefined;
      const switchSession = tool === "music_project" && ["create", "open"].includes(String(params.action)) ||
        ["music_create_project", "music_open_project"].includes(tool);
      if (!audioRequest && !readOnly && !switchSession && before.session_id && explicitSession && before.session_id !== explicitSession) {
        return reply("rejected", "session_mismatch", "precondition");
      }
      // Integration reconciles receipts and pack replays before fencing a new write.
      if (!audioRequest && !readOnly && !switchSession && !receiptImport && !packApply && !contains(batchSteps, isPackApply) && before.revision !== undefined &&
        expectedRevision !== undefined && expectedRevision < before.revision) {
        return reply("rejected", "stale_expected_revision", "conflict", { revision: before.revision, current_revision: before.revision, next_action: "retry_with_current_revision_or_inspect_summary" });
      }
      const disallowedDelegation = (name: string, input: Record<string, unknown>): boolean => {
        const active = before.active_arranger;
        return name === "music_arrange" && input.action === "apply_arranger_stage" && active !== undefined &&
          (active.mode !== "delegate_stage" || active.arranger_id !== input.arranger_id ||
            typeof input.stage !== "string" || !active.delegated_stages.includes(input.stage));
      };
      if (disallowedDelegation(tool, params) || contains(batchSteps, disallowedDelegation)) {
        return reply("rejected", "arranger_delegation_disabled", "precondition", { active_arranger: before.active_arranger, next_action: "compose_with_edit_midi_or_switch_arranger" });
      }
      if (arrangerStage && (!arrangerRange(before, params) || !isDelegatableArrangerStage(params.stage) ||
        typeof params.arranger_id !== "string" || !params.arranger_id || !operationId.trim() ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision! < 0)) {
        return reply("rejected", "invalid_arranger_stage_request", "invalid_input");
      }
      const setup = tool === "music_arrange" && params.action === "setup_from_blueprint";
      const blueprintCall = tool === "music_style" && params.action === "blueprint" && params.style_recipe === undefined || setup;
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
      if (routingRevision !== undefined) forwarded = { ...forwarded, expected_revision: routingRevision };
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
      if (!readOnly && !audioRequest && before.locked_scopes.length)
        forwarded = { ...forwarded, locked_tracks: groupLocks(before, before, checked) };
      let result: CapabilityResponse;
      // A staging call can only use its own mapping. Commit needs the union
      // of successful mappings from this isolated vocal candidate.
      const { vocalLocks } = options;
      try {
        if (checked && vocalLocks) vocalLocks.current = checked;
        result = await invoke(forwarded);
        if (checked && vocalLocks && result.status === "succeeded" && !result.error_code)
          for (const [id, scopes] of checked) vocalLocks.staged.set(id, scopes);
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
      } finally {
        if (vocalLocks) delete vocalLocks.current;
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
      const readRecovery = body.recovery_condition === "RECOVERY_REQUIRED" || body.error_code === "recovery_required";
      const recovery = needsRecovery(body) && (!(vocalInspection || vocalPreview) || readRecovery);
      const revision = typeof body.revision === "number" ? body.revision : undefined;
      const validRevision = Number.isSafeInteger(revision) && revision! >= (before.revision ?? 0);
      const validSummary = summary && !scopedSummary && typeof body.session_id === "string" && !!body.session_id &&
        (!before.session_id || body.session_id === before.session_id) && validRevision && Array.isArray(body.tracks);
      if (recovery) {
        const unknownWrite = !readOnly && result.status !== "rejected" && hasUnknownOutcome(body);
        memory.setRecoveryRequired(true, unknownWrite);
        if (!options.mixOnly && tool === "music_batch") syncMusicMemoryFromResult(memory, body, tool, params, result.revision);
        result = { ...result, status: result.status === "succeeded" ? "partial_failure" : result.status, result: {
          ...body, recovery_condition: "RECOVERY_REQUIRED",
          recovery_hint: unknownWrite ? "desktop_reopen" : body.recovery_hint ?? "read_current_session_summary_before_any_write",
        } };
        onRecoveryChanged?.(true, result);
      } else if (result.status === "succeeded") {
        if (before.recovery_required && !before.disk_reopen_required && validSummary) {
          memory.setRecoveryRequired(false);
          onRecoveryChanged?.(false, result);
        } else if (summary && !before.recovery_required && before.session_id && typeof body.session_id === "string" &&
          body.session_id !== before.session_id) {
          memory.setRecoveryRequired(true);
          result = rejectRecovery();
          onRecoveryChanged?.(true, result);
        }
        if ((!options.mixOnly || vocalInspection) && result.status === "succeeded" && (!before.recovery_required || validSummary && !before.disk_reopen_required) &&
          (readOnly || !operationId || !seen.has(operationId) || seen.get(operationId) !== revision)) {
          if (result.revision_confirmed !== false || !(vocalInspection || vocalPatch))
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
          const snapshot = memory.snapshot();
          const staged = body.staged === true && !readOnly && result.revision_confirmed !== false &&
            before.session_id && snapshot.session_id === before.session_id &&
            (body.session_id === undefined || body.session_id === snapshot.session_id) &&
            validRevision && revision === snapshot.revision && before.revision !== undefined;
          const window = staged ? phraseWindow(snapshot, tool, params, body) : undefined;
          if (window) {
            // Candidate validation is transaction-scoped. Its analysis stays internal.
            const read = await Promise.resolve().then(() => invoke({
              operation: "analyze", operation_id: operationId + ":phrase-review",
              input: { mode: "midi", session_id: snapshot.session_id, expected_revision: snapshot.revision, ...window },
            })).catch(() => undefined);
            const checked = read?.status === "succeeded" ? capabilityResultBody(read) : undefined;
            if (!checked || checked.error_code || needsRecovery(checked) ||
                (checked.session_id !== undefined && checked.session_id !== snapshot.session_id) ||
                (checked.revision !== undefined && checked.revision !== snapshot.revision) ||
                (body.candidate_revision !== undefined && checked.candidate_revision !== body.candidate_revision) ||
                !currentPhraseReview(memory, checked.phrase_review)) {
              return reply("failed", "candidate_readback_failed", "execution_failed");
            }
          }
          if (tool === "music_analyze" && (body.phrase_review || body.balance_option)) {
            const balance = params.mode === "stem_audit" ? backingBalance(memory, body) : undefined;
            const review = currentPhraseReview(memory, body.phrase_review);
            const roles = params.phrase_roles as Record<string, unknown> | undefined;
            if (review && Array.isArray(review.voices)) {
              review.voices = review.voices.map(voice => {
                if (typeof voice?.track_id !== "string") return voice;
                const id = voice.track_id;
                const explicit = roles && Object.hasOwn(roles, id) ? roles[id] : undefined;
                const role = resolveTrackRole(snapshot, id, explicit ?? voice.role, voice.role_hint);
                return role === "unknown" ? voice : { ...voice, role };
              });
            }
            result = { ...result, result: { ...body, balance_option: undefined,
              ...(balance ? { backing_balance: balance } : {}), phrase_review: review } };
          }
          if (!readOnly && operationId) {
            seen.set(operationId, revision);
            if (seen.size > 256) seen.delete(seen.keys().next().value!);
          }
        }
      }
      if (!readOnly && result.result && typeof result.result === "object") {
        const raw = result.result as Record<string, unknown>;
        const receipt = writeReceipt(memory.snapshot(), tool, params, raw);
        if (receipt !== raw) result = { ...result, result: {
          ...(forwarded.locked_tracks?.length ? { locked_tracks: forwarded.locked_tracks } : {}), ...receipt,
        } };
      }
      if (result.status === "succeeded" && result.revision_confirmed !== false && (vocalInspection || vocalPatch || vocalPreview)) {
        const readback = vocalReadback(body);
        if (readback) result = { ...result, result: { ...body, vocal_readback: readback } };
      }
      if (before.hash !== memory.snapshot().hash) await onMemoryChanged?.();
      return result;
    };
    const result = tail.then(dispatch).then((response) => {
      const code = response.error_code ?? (response.result && typeof response.result === "object" ? (response.result as Record<string, unknown>).error_code : undefined);
      const responseResult = response.result && typeof response.result === "object" ? { ...(response.result as Record<string, unknown>) } : {};
      const steering: Record<string, unknown> = {};
      if (code === "stale_expected_revision") { steering.current_revision = memory.snapshot().revision; steering.next_action = "retry_with_current_revision_or_inspect_summary"; }
      if (code === "stale_vocal_analysis") steering.next_action = "reinspect_vocal_edits_and_reanalyze_vocal_notes";
      if (code === "locked_scope_violation") steering.next_action = "modify_outside_locked_bars_or_ask_user_to_unlock";
      if (code === "edit_while_playing") steering.next_action = "call music_audition_render(action='audition', transport_action='stop') then retry";
      if (code === "arranger_delegation_disabled") { steering.active_arranger = memory.snapshot().active_arranger; steering.next_action = "compose_with_edit_midi_or_switch_arranger"; }
      if (code === "recovery_required" || memory.snapshot().disk_reopen_required) steering.next_action = memory.snapshot().disk_reopen_required ? "desktop_reopen" : "call music_inspect(view='summary', include_notes=false) to clear recovery gate";
      const failed = response.status !== "succeeded" || code !== undefined;
      if (code === "failure_loop_blocked" || options.authoritativeIds &&
          (responseResult.details as Record<string, unknown> | undefined)?.pre_write_validation === true) return response;
      if (!readOnly && options.authoritativeIds) readCache.clear();
      if (failed) {
        const target = params.track_id ?? params.section_id ?? params.arranger_id ?? params.pack_id ?? "";
        const fingerprint = JSON.stringify([tool, params.action ?? params.view ?? "", code ?? "", target]);
        if (fingerprint === consecutiveFingerprint && requestKey === failedRequest) consecutiveCount++;
        else { consecutiveFingerprint = fingerprint; consecutiveCount = 1; }
        failedRequest = requestKey;
        if (consecutiveCount >= 2) {
          steering.loop_guard_triggered = true;
          steering.steering_hint = "Same tool error repeated; do not retry with identical parameters. Inspect current state or change strategy.";
        }
      } else { consecutiveFingerprint = undefined; consecutiveCount = 0; }
      if (Object.keys(steering).length) response = { ...response, result: { ...responseResult, ...steering } };
      if (response.status === "uncertain" || response.status === "partial_failure" || code === "recovery_required" || needsRecovery(responseResult)) readCache.clear();
      if (cacheCandidate && response.status === "succeeded" && !memory.snapshot().recovery_required) readCache.set(cacheCandidate, structuredClone(response));
      return response;
    }).finally(() => { if (!readOnly) pendingWrites--; });
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  return Object.assign(execute, {
    beginTurn: () => { consecutiveCount = 0; failedRequest = consecutiveFingerprint = undefined; },
    clearReadCache: () => readCache.clear(),
    getReadCacheStats: () => ({ size: readCache.size, hits: cacheHits }),
    canSwitchArranger: () => pendingWrites === 0 && !memory.snapshot().recovery_required,
    switchArranger: async (active: ActiveArranger): Promise<boolean> => {
      if (pendingWrites || memory.snapshot().recovery_required) return false;
      memory.setActiveArranger(active, true);
      await onMemoryChanged?.();
      return true;
    },
  });
}

