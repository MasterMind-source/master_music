// Whole-track moves preserve the backing group's internal balance.
export function balanceOption(audit: Record<string, unknown>) {
  const group = audit.ensemble_balance as {
    status?: string; lead_track_id?: string; backing_track_ids?: string[];
    backing_minus_lead_lu?: number; max_safe_backing_boost_db?: number;
  } | undefined;
  if (!audit.session_id || !Number.isSafeInteger(audit.revision) || !Array.isArray(audit.stems) ||
      group?.status !== "measured") return;
  const difference = group.backing_minus_lead_lu;
  if (typeof difference !== "number" || !Number.isFinite(difference) ||
      (difference >= -4 && difference <= 3)) return;
  const stems = audit.stems;
  const ids = group.backing_track_ids;
  const isAudible = (stem: any) => stem && !stem.muted && !stem.solo_active &&
    ["audible", "under_target"].includes(stem.status) && Number.isFinite(stem.volume_db);
  const lead = stems.find(s => s?.track_id === group.lead_track_id && s.role === "lead");
  if (!isAudible(lead) || !Array.isArray(ids) || !ids.length || ids.length > 16 ||
      new Set(ids).size !== ids.length) return;
  const parts = ids.map(id => stems.find(s => s?.track_id === id &&
    ["bass", "drums", "harmony", "strings", "response"].includes(s.role)));
  if (!parts.every(isAudible)) return;

  const lift = difference < -4;
  const delta = lift ? Math.min(2, group.max_safe_backing_boost_db ?? 0) : -2;
  return {
    advisory_only: true, revision: audit.revision, scope: "whole_tracks", reference_track_id: lead.track_id,
    backing_minus_lead_lu: difference,
    suggestion: lift
      ? "If the arrangement calls for more backing, audition a gentle lift within the measured headroom."
      : "If the lead needs more presence, audition gentle backing attenuation or a lead lift within headroom.",
    next_action: "confirm_then_audition_and_remeasure",
    candidates: parts.map(s => ({ track_id: s.track_id, role: s.role, current_volume_db: s.volume_db,
      ...(delta ? { audition_volume_db: Math.max(-120, Math.floor((s.volume_db + delta) * 100) / 100) } : {}) })),
  };
}
