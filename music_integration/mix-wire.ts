// Pure wire helpers shared by the model port and the service. No SDK or engine dependencies.
type Fields = Record<string, any>;
export type FieldPath = (string | number)[];

export function supportsMixV025(discovery: Fields | undefined): boolean {
  const desktop = discovery?.desktop_edit;
  const entries = Array.isArray(discovery?.capabilities)
    ? discovery.capabilities.filter((c: Fields) => c?.capability_id === 'engine.mix.control') : [];
  const mix = entries[0];
  return desktop?.version === 1 && desktop.mix_v025_bus_auto_v1 === true && entries.length === 1 &&
    mix.availability === 'available' && mix.mix_v025_bus_auto_v1 === true &&
    mix.mix_v025?.schema_version === '2.0' && mix.mix_v025.minimum_app_version === '0.2.5';
}

export function usesMixV025(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(usesMixV025);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, child]) => child !== undefined && (
    ['groups', 'output_bus', 'spatial_mode', 'slot', 'node_id', 'target_slot', 'send_automation',
      'gain_automation', 'source_track_ids', 'output_targets', 'master_trim_db'].includes(key) ||
    key === 'effects' && Array.isArray(child) && child.filter(fx => fx?.effect_id === 'eq').length > 1 ||
    usesMixV025(child)));
}

export function hostArguments(input: Fields, sessionId?: string): Fields {
  const strip = (value: any): any => Array.isArray(value) ? value.map(strip) :
    value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== 'session_id').map(([key, child]) => [key, strip(child)])) : value;
  const clean = strip(input);
  if (sessionId && clean && typeof clean === 'object' && !Array.isArray(clean)) clean.session_id = sessionId;
  return clean;
}

// Keep the public update spelling. Nested faders and engine patches use gain_db.
// Never rewrite effect parameter maps, automation values or unrelated tool data.
export function normalizeMix(input: Fields, conflict: (path: FieldPath) => never): Fields {
  const fader = (row: any, path: FieldPath) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const copy = { ...row };
    const from = path.length ? 'volume_db' : 'gain_db';
    const to = path.length ? 'gain_db' : 'volume_db';
    if (copy[from] !== undefined) {
      if (copy[to] !== undefined && copy[from] !== copy[to]) conflict([...path, from]);
      copy[to] = copy[from];
      delete copy[from];
    }
    return copy;
  };
  const result = fader(input, []);
  const channel = (row: any, path: FieldPath, track = false) => {
    const copy = fader(row, path);
    if (!copy || typeof copy !== 'object' || Array.isArray(copy)) return copy;
    if (copy.mix !== undefined) copy.mix = fader(copy.mix, [...path, 'mix']);
    if (track && copy.gain_db !== undefined && (copy.mix === undefined ||
        copy.mix && typeof copy.mix === 'object' && !Array.isArray(copy.mix))) {
      if (copy.mix?.gain_db !== undefined && copy.mix.gain_db !== copy.gain_db)
        conflict([...path, 'mix', 'gain_db']);
      copy.mix = { ...copy.mix, gain_db: copy.gain_db };
      delete copy.gain_db;
    }
    return copy;
  };
  for (const key of ['tracks', 'returns', 'groups', 'sends']) {
    if (Array.isArray(result[key])) result[key] = result[key].map((row: any, i: number) =>
      channel(row, [key, i], key === 'tracks'));
  }
  if (result.master !== undefined) result.master = channel(result.master, ['master']);
  return result;
}

// PI prepares raw arguments before JSON schema validation. Leave conflicts
// intact so the service can report the original path and account for retries.
export function prepareMixArguments(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const raw = hostArguments(input);
  try {
    return normalizeMix(raw, path => { throw path; });
  } catch (error) {
    if (!Array.isArray(error)) throw error;
    return raw;
  }
}

const unit = [0, 1] as const;
const filters = { hp_freq: [0, 2000], lp_freq: [0, 20000] } as const;
export const effectRanges: Record<string, Record<string, readonly [number, number]>> = {
  eq: { ...filters, master_gain: [-20, 20] },
  compressor: { attack: [0.1, 100], release: [1, 2000], ratio: [1, 20], threshold: [-60, 0],
    makeup: [0, 30], detector_hpf_hz: [0, 2000], blend: unit },
  reverb: { damping: unit, pre_delay_ms: [0, 100], blend: unit, room_size: [0.5, 1] },
  delay: { ...filters, time_ms: [1, 2000], feedback: [0, 0.92], ping_pong: unit, blend: unit },
  chorus: { rate_hz: [0.05, 5], depth_ms: [0.1, 10], feedback: [0, 0.6], width: unit, blend: unit },
  saturation: { drive_db: [0, 12], tone_db: [-6, 6], output_db: [-24, 12], blend: unit },
  ms_width: { width: [0, 2], mono_below_hz: [0, 500] },
  limiter: { drive_db: [0, 18], ceiling_db: [-12, 0], release_ms: [5, 500] },
};
for (const band of ["low", "band1", "band2", "band3", "band4", "high"]) {
  effectRanges.eq[band + "_gain"] = [-20, 20];
  effectRanges.eq[band + "_type"] = [0, 6];
  effectRanges.eq[band + "_freq"] = [20, 20000];
  effectRanges.eq[band + "_q"] = [0.1, 20];
}
