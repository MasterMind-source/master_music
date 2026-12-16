type Send = { track_id: string; bus_id: string; gain_db: number };
type RoutingSnapshot = {
  revision: number;
  schema_version?: string;
  mix_buses?: { sends?: readonly Send[] } | null;
};

/** Translate one edge change to the replacement list required by mix_composite.
 * The caller must pass the same expected revision to the guarded write. */
export function sendLevelPatch(state: RoutingSnapshot, revision: number,
  change: { track_id: string; bus_id: string; gain_db: number | null }) {
  if (state.revision !== revision) throw Error('stale_expected_revision');
  if (state.schema_version !== '2.0') throw Error('mix_buses_v1_required');
  const { track_id, bus_id, gain_db } = change;
  const sends = (state.mix_buses?.sends ?? []).filter(s => s.track_id !== track_id || s.bus_id !== bus_id);
  if (gain_db !== null) sends.push({ track_id, bus_id, gain_db });
  return { action: 'mix_composite' as const, sends };
}
