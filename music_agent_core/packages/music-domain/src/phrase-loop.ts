import type { MusicInvariantsMemory } from "./music-memory.ts";

type Comparison = Record<string, unknown> & {
  lead_track_id: string; backing_track_ids: string[];
  split_bar: number; end_bar: number; start_bar: number; revision: number;
  options?: { development?: unknown; ending?: unknown };
  response_overlap?: { track_id: string; interaction?: Record<string, unknown> };
};

function compared(value: Record<string, unknown>): value is Comparison {
  return value.status === "compared" && typeof value.lead_track_id === "string" &&
    Array.isArray(value.backing_track_ids) && value.backing_track_ids.every(id => typeof id === "string") &&
    [value.start_bar, value.split_bar, value.end_bar, value.end_beat, value.rests, value.answered_rests,
      value.shared_attacks, value.backing_attacks].every(Number.isFinite) &&
    Number(value.start_bar) >= 0 && Number(value.start_bar) < Number(value.split_bar) && Number(value.split_bar) < Number(value.end_bar);
}

export function createPhraseLoop(memory: MusicInvariantsMemory) {
  const previous = new Map<string, { review: Comparison; stop: boolean }>();
  return (value: unknown, written: boolean, intent?: unknown) => {
    const r = value as Record<string, unknown>;
    const snap = memory.snapshot();
    if (!r || !snap.session_id || r.session_id !== snap.session_id || r.revision !== snap.revision ||
        !Number.isSafeInteger(r.revision)) return { action: "refresh_context", advisory_only: true };
    const section = snap.sections.find(s => s.start_bar <= Number(r.start_bar) && s.end_bar >= Number(r.end_bar));
    const key = JSON.stringify([r.session_id, section?.start_bar ?? r.start_bar, section?.end_bar ?? r.end_bar]);
    const prior = previous.get(key);
    if (intent === "verify" && compared(r)) previous.set(key, {review:prior?.review ?? r, stop:true});
    if (previous.size > 256) previous.delete(previous.keys().next().value!);
    if (intent === "preserve" || intent === "verify") return {
      action: intent === "preserve" ? "preserve" : "compare_and_audition", advisory_only: true,
      reason: intent === "preserve" ? "intentional_phrase_design" : "reviewed_after_revision",
      evidence_status: r.status,
    };
    if (!compared(r)) return { action: "need_context", reason: r.status, advisory_only: true };

    const locked = (id: string) => memory.isRangeLocked(id, r.split_bar, r.end_bar);
    const keepLead = locked(r.lead_track_id) || locked("lead");
    const backing = r.backing_track_ids.filter(id => !locked(id));
    const repeat = r.lead_relation === "repeat" || r.lead_relation === "near_repeat" || !!r.repeated_pattern || Number.isFinite(r.transposed_by);
    const options = !keepLead && repeat ? r.options : undefined;
    const register = r.close_register === true;
    const response = r.response_overlap && backing.includes(r.response_overlap.track_id) ? r.response_overlap : undefined;
    const crowded = r.shared_attack_pressure === true;
    const stop = prior && (prior.stop || written && r.revision > prior.review.revision &&
      prior.review.backing_track_ids.length > 0);
    const action = !r.backing_track_ids.length ? "need_backing" : stop ? "compare_and_audition" :
      repeat && !keepLead ? (options?.development || r.repeated_pattern || Number.isFinite(r.transposed_by) || r.lead_relation === "near_repeat" ? "develop_phrase" : "develop_ending") : (repeat || response || crowded || register) && backing.length ? "vary_backing" : "audition";
    if (prior && written && !stop) previous.delete(key);
    if (action === "develop_phrase" || action === "develop_ending" || action === "vary_backing" || stop) {
      if (!stop) previous.set(key, { review: r, stop: false });
      else previous.set(key, { review: prior.review, stop: true });
      if (previous.size > 256) previous.delete(previous.keys().next().value!);
    }
    return {
      action, automatic_rounds_remaining: stop ? 0 : 1, advisory_only: true, lead_locked: keepLead, backing_candidates: backing,
      start_bar: r.split_bar, end_bar: r.end_bar, revision: r.revision,
      lead: keepLead ? "preserve" : repeat ? "check_hook_intent" : "retain_contour",
      ...(response ? { response_review: { track_id:response.track_id, ...response.interaction } } : {}),
      backing: response ? "check_overlap_intent_or_move_response_to_release" : register ? "check_close_voicing_against_lead" : crowded ? "thin_shared_attacks_and_answer_one_rest" : "check_cadence_and_leave_space",
      ...(action === "develop_phrase" ? { development_idea: options?.development } : {}),
      ...(action === "develop_ending" ? { ending_idea: options?.ending } : {}),
      ...(stop ? { before: { revision: prior.review.revision, lead_relation: prior.review.lead_relation,
        shared_attacks: prior.review.shared_attacks, answered_rests: prior.review.answered_rests } } : {}),
    };
  };
}


// Reject the entire group if any fader is locked. Never recalculate gains here.
export function backingBalance(memory: MusicInvariantsMemory, audit: Record<string, unknown>) {
  const snap = memory.snapshot();
  const option = audit.balance_option as { revision:number; candidates?: Fader[]; candidate?: Fader } | undefined;
  type Fader = { track_id:string; role:string; audition_volume_db:number };
  if (!option || !snap.session_id || audit.session_id !== snap.session_id ||
      audit.revision !== snap.revision || option.revision !== snap.revision) return;
  const parts = option.candidates ?? [option.candidate];
  if (!Array.isArray(parts) || !parts.length || parts.some(p => !p ||
      typeof p.track_id !== 'string' || typeof p.role !== 'string' || !Number.isFinite(p.audition_volume_db) ||
      memory.isRangeLocked(p.track_id, 0, Infinity) || memory.isRangeLocked(p.role, 0, Infinity))) return;
  return option;
}
