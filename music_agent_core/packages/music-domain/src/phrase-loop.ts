import type { MusicInvariantsMemory } from "./music-memory.ts";

// Reject the entire group if any fader is locked. Never recalculate gains here.
export function backingBalance(memory: MusicInvariantsMemory, audit: Record<string, unknown>) {
  const snap = memory.snapshot();
  const option = audit.balance_option as { revision:number; candidates?: Fader[]; candidate?: Fader } | undefined;
  type Fader = { track_id:string; role:string; audition_volume_db?:number };
  if (!option || !snap.session_id || audit.session_id !== snap.session_id ||
      audit.revision !== snap.revision || option.revision !== snap.revision) return;
  const parts = option.candidates ?? [option.candidate];
  if (!Array.isArray(parts) || !parts.length || parts.some(p => !p ||
      typeof p.track_id !== 'string' || typeof p.role !== 'string' || (p.audition_volume_db !== undefined && !Number.isFinite(p.audition_volume_db)) ||
      memory.isRangeLocked(p.track_id, 0, Infinity) || memory.isRangeLocked(p.role, 0, Infinity))) return;
  return option;
}
