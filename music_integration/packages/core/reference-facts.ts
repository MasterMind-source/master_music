import { createHash } from 'node:crypto';
import { z } from 'zod';
import { IntegrationError } from './contracts.js';
import { hasReliableBeatGrid, type BeatGrid } from './audio-reader.js';
import type { RawSeconds } from './amt-protocol.js';
import type { ReferenceFactProfile } from './reference-fact-types.d.ts';
export type { ReferenceFactProfile } from './reference-fact-types.d.ts';

const finite = z.number().finite();
const share = finite.min(0).max(1);
const distribution = z.object({ mean: finite, std: finite.nonnegative(), p10: finite, p90: finite }).strict();
const roleSchema = z.enum(["melody", "lead", "harmony", "bass", "drums", "strings"]);
const statistics = z.object({
  note_count: z.number().int().nonnegative(), notes_per_second: finite.nonnegative(),
  pitch_range: z.tuple([finite, finite]).nullable(),
  velocity: z.object({ p10: finite, p50: finite, p90: finite }).strict().nullable(),
  onset_offset_ms: distribution.nullable(),
}).strict();
export const stemNameSchema = z.enum(['vocals', 'drums', 'bass', 'guitar', 'piano', 'other']);
export const stemSignalSchema = z.object({
  integrated_lufs: finite.nullable(), active_lufs: finite.nullable(), spectral_centroid_hz: finite.nonnegative().nullable(),
  stereo_width: share, spectrum_bands: z.object({ sub: share, low: share, low_mid: share, mid: share, presence: share, air: share }).strict(),
}).strict();
export const referenceFactProfileSchema = z.object({
  schema_version: z.literal(1), evidence_layer: z.literal('fact'),
  event_source: z.enum(['transcription', 'heuristic_transcription', 'unavailable']),
  timing_basis: z.enum(['nearest_grid_pulse', 'unavailable']),
  tracks: z.array(statistics.extend({ track_index: z.number().int().nonnegative(), role: roleSchema }).strict()).max(16),
  roles: z.record(roleSchema, statistics),
  stems: z.record(stemNameSchema.or(z.literal('mix')), stemSignalSchema),
}).strict();

export type StemSignals = ReferenceFactProfile['stems'];

export function buildReferenceFacts(raw: RawSeconds | undefined, duration: number,
  grid?: BeatGrid, stems: StemSignals = {}, heuristic = false): ReferenceFactProfile {
  const anchors = hasReliableBeatGrid(grid) ? grid.beats.map(point => point.seconds - grid.originSeconds) : [];
  const hasGrid = anchors.length > 0;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const quantile = (sorted: number[], fraction: number) => {
    const index = (sorted.length - 1) * fraction;
    const left = sorted[Math.floor(index)];
    return round(left + (sorted[Math.ceil(index)] - left) * (index % 1));
  };
  type Note = RawSeconds['tracks'][number]['notes'][number];
  const stats = (notes: Note[], role: z.infer<typeof roleSchema>) => {
    const pitches = notes.map(note => note.pitch).sort((a, b) => a - b);
    const velocities = notes.map(note => note.velocity).sort((a, b) => a - b);
    const offsets = hasGrid && (!heuristic || role === 'lead' || role === 'melody') ? notes.map(({ start_sec }) => {
      let low = 0, high = anchors.length - 1;
      while (high - low > 1) {
        const mid = (low + high) >> 1;
        if (anchors[mid] <= start_sec) low = mid;
        else high = mid;
      }
      const before = start_sec - anchors[low], after = start_sec - anchors[high];
      return 1000 * (Math.abs(before) <= Math.abs(after) ? before : after);
    }).sort((a, b) => a - b) : [];
    const mean = offsets.reduce((sum, value) => sum + value, 0) / offsets.length;
    return {
      note_count: notes.length, notes_per_second: round(notes.length / duration),
      pitch_range: pitches.length ? [pitches[0], pitches.at(-1)!] as [number, number] : null,
      velocity: velocities.length ? { p10: quantile(velocities, 0.1), p50: quantile(velocities, 0.5), p90: quantile(velocities, 0.9) } : null,
      onset_offset_ms: offsets.length ? { mean: round(mean),
        std: round(Math.sqrt(offsets.reduce((sum, value) => sum + (value - mean) ** 2, 0) / offsets.length)),
        p10: quantile(offsets, 0.1), p90: quantile(offsets, 0.9) } : null,
    };
  };
  const roles = new Map<z.infer<typeof roleSchema>, Note[]>();
  const tracks = (raw?.tracks ?? []).map(({ role, notes }, track_index) => {
    const grouped = roles.get(role) ?? [];
    for (const note of notes) grouped.push(note);
    roles.set(role, grouped);
    return { track_index, role, ...stats(notes, role) };
  });
  return { schema_version: 1, evidence_layer: 'fact',
    event_source: !raw ? 'unavailable' : heuristic ? 'heuristic_transcription' : 'transcription', timing_basis: hasGrid ? 'nearest_grid_pulse' : 'unavailable',
    tracks, roles: Object.fromEntries([...roles].sort(([a], [b]) => a.localeCompare(b)).map(([role, notes]) => [role, stats(notes, role)])), stems };
}

export function hasReferenceHarmonyEvidence(evidence?: {
  chords: readonly { chord: string }[]; mode_candidates: readonly unknown[];
}) {
  return !!evidence && (evidence.mode_candidates.length > 0 ||
    evidence.chords.some(({ chord }) => /^[A-G][b#]?(?:[a-zA-Z0-9#()+-]{0,16})$/u.test(chord)));
}

export function exportReferenceFactSkillDraft(bundle: {
  manifest: { bundle_id: string; validity: string; analyzed_range_seconds: { start: number; end: number } };
  fact_profile?: ReferenceFactProfile;
  skeleton?: { time_mapping: { bpm: number; meter: { numerator: number; denominator: number } };
    harmonic_evidence?: { chords: readonly { chord: string; start_sec: number; end_sec: number }[] } };
}) {
  if (bundle.manifest.validity !== 'valid') throw new IntegrationError('precondition', 'reference_bundle_invalidated');
  const facts = referenceFactProfileSchema.parse(bundle.fact_profile);
  const id = bundle.manifest.bundle_id.replace(/[^a-z0-9-]/g, '-').slice(0, 64);
  const name = 'Reference audio facts';
  const description = 'Measured reference audio evidence and editable authoring notes.';
  const { start, end } = bundle.manifest.analyzed_range_seconds;
  const timing = bundle.skeleton?.time_mapping;
  const chordSeconds = new Map<string, number>();
  for (const chord of bundle.skeleton?.harmonic_evidence?.chords ?? []) {
    if (!/^[A-G][b#]?(?:[a-zA-Z0-9#()+-]{0,16})$/u.test(chord.chord)) continue;
    chordSeconds.set(chord.chord, (chordSeconds.get(chord.chord) ?? 0) + chord.end_sec - chord.start_sec);
  }
  const longestChords = [...chordSeconds].sort(([a, s], [b, t]) => t - s || a.localeCompare(b)).slice(0, 12);
  const row = (label: string, metrics: z.infer<typeof statistics>) => {
    const { note_count, notes_per_second, pitch_range, velocity, onset_offset_ms } = metrics;
    return `| ${label} | ${note_count} | ${notes_per_second} | ${pitch_range?.join('–') ?? '—'} | ` +
      `${velocity ? [velocity.p10, velocity.p50, velocity.p90].join(' / ') : '—'} | ` +
      `${onset_offset_ms ? [onset_offset_ms.mean, onset_offset_ms.std, onset_offset_ms.p10, onset_offset_ms.p90].join(' / ') : '—'} |`;
  };
  const table = [
    '| Group | Notes | Notes/s | MIDI pitch | Velocity p10 / p50 / p90 | Onset offset mean / SD / p10 / p90 (ms) |',
    '| --- | ---: | ---: | --- | --- | --- |',
  ];
  const body = [
    '# Reference audio facts', '',
    `Analyzed range in seconds: ${start}–${end}. Fact profile v${facts.schema_version}.`,
    ...(timing ? [`Source tempo: ${timing.bpm} BPM. Meter: ${timing.meter.numerator}/${timing.meter.denominator}.`] : []),
    `Event source: ${facts.event_source}. Timing basis: ${facts.timing_basis}.`, '',
    '## Transcribed note measurements', ...table,
    ...Object.entries(facts.roles).map(([role, metrics]) => row(role, metrics!)),
    ...facts.tracks.map(metrics => row(`Track ${metrics.track_index + 1} (${metrics.role})`, metrics)),
    '', '## Harmonic observations',
    ...(longestChords.length ? longestChords.map(([chord, seconds]) => `- ${chord}: ${seconds.toFixed(2)} s`) : ['- No chord measurements in the harmonic evidence.']),
    '', '## Stem measurements',
    ...Object.entries(facts.stems).sort(([a], [b]) => a.localeCompare(b)).map(([stem, metrics]) => {
      const { integrated_lufs, active_lufs, spectral_centroid_hz, stereo_width, spectrum_bands } = metrics!;
      const bands = Object.entries(spectrum_bands).map(([band, share]) => `${band} ${(share * 100).toFixed(2)}%`).join(', ');
      return `- ${stem}: ${integrated_lufs ?? '—'} integrated / ${active_lufs ?? '—'} active K-weighted LUFS; ` +
        `centroid ${spectral_centroid_hz ?? '—'} Hz; width ${stereo_width}; spectral energy shares ${bands}.`;
    }),
    '', '## Authoring notes', '- Listening observations: [add after audition]', '- Intended use: [add after review]', '',
  ].join('\n');
  const markdown = ['---', `id: ${id}`, `name: ${name}`, `description: ${description}`,
    'category: custom', 'allow_implicit_invocation: false', '---', body].join('\n');
  if (Buffer.byteLength(markdown) > 8192) throw new IntegrationError('precondition', 'reference_fact_draft_size_limit');
  return { id, name, description, category: 'custom' as const, allow_implicit_invocation: false, body, markdown,
    bodySha256: createHash('sha256').update(body).digest('hex') };
}
