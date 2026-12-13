// Faders affect the whole track. When measured as a group, move the backing
// together and preserve its internal balance. Individual RMS is a fallback only.
export function balanceOption(audit: Record<string, unknown>) {
  const master = audit.master_audio as { peak_dbfs?: number } | undefined;
  if (!audit.session_id ||
      !Number.isSafeInteger(audit.revision) || !Array.isArray(audit.stems) ||
      typeof master?.peak_dbfs !== "number" || !Number.isFinite(master.peak_dbfs)) return;
  const stems = audit.stems;
  const group = audit.ensemble_balance as { status?: string; lead_track_id?: string; backing_track_ids?: string[];
    backing_minus_lead_lu?: number; backing_true_peak_dbtp?: number } | undefined;
  if (group?.status === "measured") {
    const ids = group.backing_track_ids;
    const lead = stems.find(s => s?.track_id === group.lead_track_id && s.role === "lead");
    if (!Array.isArray(ids) || !ids.length || ids.length > 16 || new Set(ids).size !== ids.length ||
        !lead || lead.muted || lead.solo_active || lead.status !== "audible" ||
        !Number.isFinite(group.backing_minus_lead_lu) || !Number.isFinite(group.backing_true_peak_dbtp)) return;
    const parts = ids.map(id => stems.find(s => s?.track_id === id));
    if (parts.some(s => !s || !["bass", "drums", "harmony", "strings"].includes(s.role) ||
        !["audible", "under_target"].includes(s.status) || s.muted || s.solo_active ||
        !Number.isFinite(s.peak_dbfs) || !Number.isFinite(s.volume_db))) return;
    // A foreground accompaniment is an audition option, never a mandatory mix target.
    const delta = Math.min(6, 1 - group.backing_minus_lead_lu!, -2 - master.peak_dbfs,
      -2 - group.backing_true_peak_dbtp!, ...parts.map(s => Math.min(6 - s.volume_db, -3 - s.peak_dbfs)));
    if (delta < 1) return;
    return { advisory_only: true, revision: audit.revision, scope: "whole_tracks", reference_track_id: lead.track_id,
      backing_minus_lead_lu: group.backing_minus_lead_lu, next_action: "confirm_then_audition_and_remeasure",
      candidates: parts.map(s => ({ track_id: s.track_id, role: s.role, current_volume_db: s.volume_db,
        audition_volume_db: Math.floor((s.volume_db + delta) * 100) / 100 })) };
  }
  const candidates = stems.flatMap(stem => {
    if (!stem || !["bass", "harmony", "strings", "drums"].includes(stem.role) ||
        typeof stem.track_id !== "string" || stem.muted || stem.solo_active ||
        stem.comparison_status !== "compared" || !["audible", "under_target"].includes(stem.status) ||
        ![stem.relative_rms_db, stem.target_relative_rms_db, stem.volume_db, stem.peak_dbfs].every(Number.isFinite)) return [];
    const lead = stems.find(s => s?.track_id === stem.reference_track_id);
    if (!lead || lead.role !== "lead" || lead.muted || lead.status !== "audible") return [];
    const gap = stem.target_relative_rms_db - stem.relative_rms_db;
    if (gap < 3) return [];
    const delta = Math.min(gap, 6, 6 - stem.volume_db, -3 - stem.peak_dbfs, -2 - master.peak_dbfs!);
    if (delta < 1) return [];
    return [{ track_id: stem.track_id, role: stem.role, reference_track_id: lead.track_id,
      relative_rms_db: stem.relative_rms_db, target_relative_rms_db: stem.target_relative_rms_db,
      current_volume_db: stem.volume_db, audition_volume_db: Math.floor((stem.volume_db + delta) * 100) / 100,
      gap_db: Math.round(gap * 100) / 100 }];
  });
  if (!candidates.length) return;
  return { advisory_only: true, revision: audit.revision, scope: "whole_track",
    candidate: candidates.sort((a, b) => b.gap_db - a.gap_db)[0], next_action: "confirm_then_audition_and_remeasure" };
}
