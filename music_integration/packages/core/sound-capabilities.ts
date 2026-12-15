import type { EngineAdapter } from './engine-adapter.js';
import { IntegrationError, type Note } from './contracts.js';

type Binding = { sound_id: string; preset_id: string; midi_channel?: number };
type Probe = Pick<Note, 'pitch' | 'velocity' | 'channel'>;
type Candidate = Probe & Partial<Pick<Note, 'start' | 'length'>> & { note_id?: string | number };
type Zone = [number, number, number, number];
type Range = [number, number];
const BAND_KEYS = ['sub', 'low', 'low_mid', 'mid', 'presence', 'air'] as const;
type Measurement = Probe & {
  peak: number;
  status: 'measured_silent' | 'measured_audible';
  rms_dbfs?: number | null;
  k_weighted_lufs?: number | null;
  spectral_centroid_hz?: number | null;
  spectrum_bands?: Record<typeof BAND_KEYS[number], number> | null;
};
type Mapping = {
  resource_version: string;
  mapping_type: 'pitched' | 'discrete';
  evidence: string;
  ranges?: Zone[] | null;
  measurements?: unknown[];
  key_labels?: Record<string, unknown>;
  probe_schema_version?: number;
};
type Layer = { velocity: Range; pitches: Range[] };
type Indexed = Omit<Mapping, 'measurements' | 'ranges' | 'key_labels'> & {
  layers?: Layer[];
  key_labels?: Array<[string, string[]]>;
  measurements: Map<string, Measurement>;
};

const MAX_PROBES = 16;
const MAX_ENTRIES = 64;
const MAX_MEASUREMENTS = 256;
const probeKey = (note: Probe) => JSON.stringify([note.pitch, note.velocity, note.channel ?? null]);
const playable = (note: Probe) => Number.isInteger(note.pitch) && note.pitch >= 0 && note.pitch < 128 &&
  Number.isInteger(note.velocity) && note.velocity > 0 && note.velocity < 128;

function projectMeasurement(value: unknown): Measurement | undefined {
  if (!value || typeof value !== 'object') return;
  const raw = value as Measurement;
  const { pitch, velocity, peak, status } = raw;
  const channel = raw.channel ?? undefined;
  if (!playable(raw) || !Number.isFinite(peak) || peak < 0 ||
      (channel !== undefined && (!Number.isInteger(channel) || channel < 0 || channel > 15)) ||
      (status !== 'measured_audible' && status !== 'measured_silent')) return;
  const result: Measurement = { pitch, velocity, channel, peak, status };
  for (const key of ['rms_dbfs', 'k_weighted_lufs', 'spectral_centroid_hz'] as const) {
    const metric = raw[key];
    if (metric === null || (typeof metric === 'number' && Number.isFinite(metric) &&
        (key !== 'spectral_centroid_hz' || metric >= 0))) result[key] = metric;
  }
  const bands = raw.spectrum_bands;
  if (bands === null) result.spectrum_bands = null;
  else if (bands && typeof bands === 'object' &&
      BAND_KEYS.every(key => Number.isFinite(bands[key]) && bands[key] >= 0 && bands[key] <= 1)) {
    result.spectrum_bands = Object.fromEntries(BAND_KEYS.map(key => [key, bands[key]])) as NonNullable<Measurement['spectrum_bands']>;
  }
  return result;
}

function projectLabels(value: Mapping['key_labels']): Indexed['key_labels'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const labels: NonNullable<Indexed['key_labels']> = [];
  for (const [key, names] of Object.entries(value)) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(key) || Number(key) > 127 || !Array.isArray(names)) continue;
    const valid = names.filter((name): name is string => typeof name === 'string' && name.length > 0)
      .slice(0, 3).map(name => name.slice(0, 80));
    if (valid.length) labels.push([key, valid]);
  }
  return labels.sort(([a], [b]) => Number(a) - Number(b));
}

function layers(zones: Zone[]): Layer[] {
  const edges = [...new Set([1, 128, ...zones.flatMap(([, , low, high]) => [low, high + 1])])]
    .sort((a, b) => a - b);
  const result: Layer[] = [];
  for (let index = 0; index < edges.length - 1; index++) {
    const low = edges[index]!, high = edges[index + 1]! - 1;
    const keys = zones.filter(z => low >= z[2] && low <= z[3]).map(([from, to]): Range => [from, to])
      .sort((a, b) => a[0] - b[0]);
    const pitches: Range[] = [];
    for (const region of keys) {
      const tail = pitches.at(-1);
      if (tail && region[0] <= tail[1] + 1) tail[1] = Math.max(tail[1], region[1]);
      else pitches.push(region);
    }
    const prior = result.at(-1);
    if (prior && JSON.stringify(prior.pitches) === JSON.stringify(pitches)) prior.velocity[1] = high;
    else result.push({ velocity: [low, high], pitches });
  }
  return result;
}

function mappedStatus(index: Indexed | undefined, note: Probe, binding: Binding | undefined) {
  if (!index?.layers || index.evidence === 'sf2_sample_zones' &&
      binding?.midi_channel !== 9 && note.channel === 9) return 'unknown';
  const layer = index.layers.find(({ velocity: [lo, hi] }) => lo <= note.velocity && note.velocity <= hi);
  return layer?.pitches.some(([lo, hi]) => lo <= note.pitch && note.pitch <= hi) ? 'mapped' : 'unmapped';
}

function noteStatus(index: Indexed | undefined, note: Probe, binding: Binding | undefined) {
  return index?.measurements.get(probeKey(note))?.status ?? mappedStatus(index, note, binding);
}

export class SoundCapabilityIndex {
  private readonly cache = new Map<string, Indexed>();
  constructor(private readonly engine: EngineAdapter) {}

  private async load(binding: Binding, probes: Probe[]) {
    if (!this.engine.supportsSoundMapping()) return undefined;
    const key = JSON.stringify([binding.sound_id, binding.preset_id, binding.midi_channel]);
    const prior = this.cache.get(key);
    // known_version revalidates the source without decoding mapping data or rendering cached probes.
    try {
      const result: Mapping = await this.engine.call('sound_mapping', {
        sound_id: binding.sound_id, preset_id: binding.preset_id,
        known_version: prior?.resource_version,
        ...(probes.length ? { probes } : {}),
      });
      if (!result.resource_version) return undefined;
      const entry = prior && result.resource_version === prior.resource_version ? prior : {
        resource_version: result.resource_version,
        mapping_type: result.mapping_type,
        evidence: result.evidence,
        layers: Array.isArray(result.ranges) ? layers(result.ranges) : undefined,
        measurements: new Map<string, Measurement>(),
      };
      const schema = result.probe_schema_version;
      if (typeof schema === 'number' && Number.isSafeInteger(schema) && schema > 0) entry.probe_schema_version ??= schema;
      entry.key_labels ??= projectLabels(result.key_labels);
      for (const raw of Array.isArray(result.measurements) ? result.measurements : []) {
        const measured = projectMeasurement(raw);
        if (!measured) continue;
        entry.measurements.set(probeKey(measured), measured);
        if (entry.measurements.size > MAX_MEASUREMENTS) entry.measurements.delete(entry.measurements.keys().next().value!);
      }
      this.cache.delete(key);
      this.cache.set(key, entry);
      if (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
      return entry;
    } catch (error) {
      if (!(error instanceof IntegrationError) || !['unknown_operation', 'sound_missing', 'sf2_missing',
        'sound_unsupported', 'sound_id_missing', 'preset_id_invalid', 'preset_load_failed',
        'sound_source_changed', 'resource_budget_exceeded', 'sfz_dependency_missing',
      ].includes(error.code)) throw error;
      this.cache.delete(key);
      return undefined;
    }
  }

  async mappedPercussion(binding: Binding, notes: Note[]) {
    const index = await this.load(binding, []);
    if (index?.mapping_type !== 'discrete' || !index.layers) return notes;
    const supported = notes.filter(note => {
      const status = noteStatus(index, note, binding);
      return status !== 'unmapped' && status !== 'measured_silent';
    });
    // Leave an entirely incompatible recipe to normal validation so it cannot clear a track.
    return supported.length ? supported : notes;
  }

  async inspect(binding: Binding | undefined, candidates: Candidate[] = [], probes: Probe[] = [], verify = false) {
    let index = binding ? await this.load(binding, []) : undefined;
    const notes = candidates.filter(playable);
    const selectProbes = (current: Indexed | undefined) => {
      const requested = new Map<string, Probe>();
      const verifyNotes = verify && current?.layers
        ? notes.filter(note => mappedStatus(current, note, binding) === 'unmapped') : [];
      for (const { pitch, velocity, channel } of [...probes, ...verifyNotes]) {
        const probe = { pitch, velocity, channel };
        requested.set(probeKey(probe), probe);
        if (requested.size === MAX_PROBES) break;
      }
      return requested;
    };
    let requested = selectProbes(index);
    // If the version changes between validation and probing, select against the new mapping.
    for (let attempt = 0; attempt < 2 && index && binding; attempt++) {
      const missing = [...requested].filter(([key]) => !index!.measurements.has(key)).map(([, probe]) => probe);
      if (!missing.length) break;
      const version = index.resource_version;
      index = await this.load(binding, missing);
      if (index?.resource_version === version) break;
      requested = selectProbes(index);
    }
    const counts = { unmapped: 0, measured_silent: 0, measured_audible: 0, mapped: 0, unknown: 0 };
    const examples = [];
    for (const note of notes) {
      const status = noteStatus(index, note, binding);
      counts[status]++;
      if ((status === 'unmapped' || status === 'measured_silent') && examples.length < 12) {
        examples.push({ start_beat: note.start, length: note.length, note_id: note.note_id,
          pitch: note.pitch, velocity: note.velocity, channel: note.channel, status });
      }
    }
    const visibleLayers = index?.layers?.slice(0, 12).map(({ velocity, pitches }) => ({
      velocity,
      ...(index.mapping_type === 'discrete'
        ? { keys: pitches.flatMap(([lo, hi]) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)) }
        : { pitch_ranges: pitches }),
    }));
    return {
      sound_id: binding?.sound_id, preset_id: binding?.preset_id,
      mapping_type: index?.mapping_type ?? 'unknown',
      mapping_status: index?.layers ? 'indexed' : 'unknown',
      evidence: index?.evidence,
      probe_schema_version: index?.probe_schema_version,
      key_labels: index?.key_labels ? Object.fromEntries(index.key_labels.slice(0, 64)) : undefined,
      ...(index?.key_labels && index.key_labels.length > 64 ? { omitted_key_labels: index.key_labels.length - 64 } : {}),
      velocity_layers: visibleLayers,
      omitted_layers: index?.layers ? Math.max(0, index.layers.length - 12) : undefined,
      measurements: [...requested.keys()].flatMap(key => index?.measurements.get(key) ?? []),
      note_counts: counts,
      anomaly_count: counts.unmapped + counts.measured_silent,
      examples,
    };
  }
}

// Preserve the raw catalog for existing clients. The model only needs a bounded lookup table.
export function presetIndex(presets: {label?: string; name?: string; preset_id?: string; id?: string; midi_channel?: number}[]) {
  if (presets.length <= 32) return undefined;
  const rows = presets.slice(0,256).map(p => [String(p.label ?? p.name ?? '').slice(0,80),p.preset_id ?? p.id,p.midi_channel]);
  return {index_columns:['label','preset_id','midi_channel'],
    preset_index: rows.sort(([a],[b]) => String(a).localeCompare(String(b),'en')),
    ...(presets.length > rows.length ? {omitted:presets.length-rows.length, more_presets:'Use music_sound(search) for remaining presets.'} : {})};
}
