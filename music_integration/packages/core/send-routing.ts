type Send = { track_id?: string; source_id?: string; bus_id: string; gain_db: number };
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
  // Only replace sends. All other routing fields remain owned by the engine,
  // which also prunes automation for an explicitly removed edge.
  const edges = state.mix_buses?.sends ?? [];
  const matches = (s: Send) => (s.track_id ?? s.source_id) === track_id && s.bus_id === bus_id;
  const sends = edges.filter(s => !matches(s));
  if (gain_db !== null) sends.push({ ...(edges.find(matches) ?? { track_id, bus_id }), gain_db });
  return { action: 'mix_composite' as const, sends };
}
