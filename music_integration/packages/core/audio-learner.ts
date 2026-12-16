import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AUDIO_PITCH_CLASSES, audioChordRomanNumeral, findAudioChord, type AudioReadingReport,
} from './audio-reader.js';
import { IntegrationError } from './contracts.js';
import { validateFormProfile, type FormProfile, type FormSectionSpec } from './form-engine.js';
import { cloneStyleRoles, validateStyleProfile, type StyleProfile } from './style-engine.js';
import type { ParsedMidi } from './midi-io.js';
import type { TranscribedTrackData, TranscriptionTier } from './audio-transcriber.js';

export const audioBpmSchema = z.number().finite().min(40).max(240);
export const audioMeterSchema = z.union([
  z.object({ numerator: z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5)]), denominator: z.literal(4) }).strict(),
  z.object({ numerator: z.union([z.literal(6), z.literal(7), z.literal(12)]), denominator: z.literal(8) }).strict(),
]);
const keyPattern = /^([a-g])([#b♯♭]?)\s*(major|minor|maj|min|m)?$/i;
const MIN_FUSION_TRACK_CONFIDENCE = 0.5;
export const audioLearningOverridesSchema = z.object({
  bpm: audioBpmSchema.optional(),
  key_string: z.string().trim().regex(keyPattern).optional(),
  meter: audioMeterSchema.optional(),
  downbeat_seconds: z.number().finite().nonnegative().optional(),
}).strict();

interface AudioLearningOptions {
  name?: string;
  tags?: string[];
  overrides?: z.infer<typeof audioLearningOverridesSchema>;
}

const SLOTS = {
  intro: 'Intro', verse: 'Verse', pre_chorus: 'Pre-Chorus', chorus: 'Chorus', bridge: 'Bridge', outro: 'Outro',
  custom: 'Verse',
} as const;
type LearnedRole = keyof typeof SLOTS;
type Slot = typeof SLOTS[LearnedRole];
type Section = AudioReadingReport['musical']['sections'][number];

const clamp = (value: number, min = 0, max = 1) => Math.max(min, Math.min(max, value));
const round = (value: number) => Number(value.toFixed(4));

function effectiveSettings(report: AudioReadingReport, options: AudioLearningOptions) {
  const result = audioLearningOverridesSchema.safeParse(options.overrides ?? {});
  if (!result.success) throw new IntegrationError('invalid_input', 'invalid_audio_learning_overrides');
  const { bpm, key_string, meter } = result.data;
  if (!key_string) return { bpm, meter };
  const [, letter, accidental, suffix] = keyPattern.exec(key_string)!;
  const naturals: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
  const shift = accidental === '#' || accidental === '♯' ? 1 : accidental ? -1 : 0;
  const tonic = AUDIO_PITCH_CLASSES[(naturals[letter.toUpperCase()] + shift + 12) % 12];
  const mode = /^(m|min|minor)$/i.test(suffix ?? '') ? 'minor' as const : 'major' as const;
  return { bpm, meter, key: { tonic, mode } };
}

function learningId(kind: 'style' | 'form', report: AudioReadingReport, settings: ReturnType<typeof effectiveSettings>) {
  const hash = createHash('sha256').update(report.reading_key).update(JSON.stringify(settings)).digest('hex');
  return `audio.${kind}_${hash.slice(0, 16)}`;
}

function sectionWeight(section: Section): number {
  return section.end_bar - section.start_bar;
}

function summarizeSections(report: AudioReadingReport) {
  const sections = report.musical.sections.map((section) => ({ ...section }));
  const originalCount = sections.length;
  while (sections.length > 10) {
    let index = 1;
    for (let i = 2; i < sections.length; i++) {
      if (sections[i].boundary_confidence < sections[index].boundary_confidence) index = i;
    }
    const [left, right] = sections.slice(index - 1, index + 1);
    const weight = sectionWeight(left) + sectionWeight(right);
    const energy = (left.energy * sectionWeight(left) + right.energy * sectionWeight(right)) / weight;
    const sameGroup = left.similarity_group === right.similarity_group;
    sections.splice(index - 1, 2, {
      ...left, end_bar: right.end_bar, end_seconds: right.end_seconds, energy,
      similarity_group: sameGroup ? left.similarity_group : -1,
      role_hint: sameGroup && left.role_hint === right.role_hint ? left.role_hint : 'undetermined',
      role_confidence: sameGroup ? Math.min(left.role_confidence, right.role_confidence) : 0,
    });
  }
  const groups = new Map<number, number>();
  for (const { similarity_group: group } of sections) {
    if (group >= 0) groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  const repeats = (section: Section) => (groups.get(section.similarity_group) ?? 0) > 1;
  const roles: LearnedRole[] = sections.map((section, index) => {
    if (sections.length === 1) return 'custom';
    if (section.role_hint === 'lower_energy' && !repeats(section)) {
      if (index === 0) return 'intro';
      if (index === sections.length - 1) return 'outro';
    }
    return section.role_hint === 'higher_energy' && repeats(section) ? 'chorus'
      : section.role_hint !== 'undetermined' || repeats(section) ? 'verse' : 'custom';
  });
  for (let i = 1; i < roles.length - 1; i++) {
    if (roles[i] === 'chorus') continue;
    if (roles[i + 1] === 'chorus' && sections[i].energy > sections[i - 1].energy + 0.1 && !repeats(sections[i])) {
      roles[i] = 'pre_chorus';
    } else if (roles[i - 1] === 'chorus' && sections[i].role_hint === 'lower_energy' && !repeats(sections[i])) {
      roles[i] = 'bridge';
    }
  }
  return { sections, roles, repeats, originalCount };
}

const MAJOR_PROGRESSIONS: Record<Slot, string[]> = {
  Intro: ['I', 'IV'], Verse: ['I', 'IV', 'V', 'I'], 'Pre-Chorus': ['ii', 'IV', 'V'],
  Chorus: ['I', 'V', 'vi', 'IV'], Bridge: ['vi', 'ii', 'IV', 'V'], Outro: ['IV', 'V', 'I'],
};
const MINOR_PROGRESSIONS: Record<Slot, string[]> = {
  Intro: ['i', 'iv'], Verse: ['i', 'iv', 'v', 'i'], 'Pre-Chorus': ['iv', 'bVI', 'V'],
  Chorus: ['i', 'bVI', 'bIII', 'bVII'], Bridge: ['bVI', 'iv', 'V'], Outro: ['iv', 'V', 'i'],
};

export function extractStyleProfileFromAudioReading(
  report: AudioReadingReport, options: AudioLearningOptions & {
    style_id?: string;
    evidenceOnlyHarmony?: boolean;
    transcribedMidi?: ParsedMidi;
    transcriptionTracks?: readonly Pick<TranscribedTrackData, 'channel' | 'role' | 'confidence'>[];
    transcriptionTier?: TranscriptionTier;
  } = {},
) {
  const settings = effectiveSettings(report, options);
  const { tempo, meter, key, groove, bars = [], bars_omitted_count = 0 } = report.musical;
  const bpm = settings.bpm ?? (tempo.status === 'estimated' ? tempo.bpm : 120);
  const signature = settings.meter ?? (meter.status === 'estimated'
    ? { numerator: meter.numerator, denominator: meter.denominator } : { numerator: 4, denominator: 4 });
  const { tonic, mode } = settings.key ?? (key.status === 'estimated' ? key : { tonic: 'C', mode: 'major' as const });
  const swing = groove.status === 'estimated' ? clamp(Math.max(0, groove.swing_offset * 2), 0, 0.35) : 0;
  const { sections, roles } = summarizeSections(report);
  const orderedBars = [...bars].sort((a, b) => a.index - b.index);
  const bySlot = new Map<Slot, { degrees: string[]; seconds: number; measuredSeconds: number }>();
  for (const bar of orderedBars) {
    const index = sections.findIndex((section) => bar.index >= section.start_bar && bar.index < section.end_bar);
    const slot = index < 0 ? 'Verse' : SLOTS[roles[index]];
    const evidence = bySlot.get(slot) ?? { degrees: [], seconds: 0, measuredSeconds: 0 };
    bySlot.set(slot, evidence);
    const duration = bar.end_seconds - bar.start_seconds;
    if (duration <= 0) continue;
    evidence.seconds += duration;
    const chord = findAudioChord(bar.chord);
    if (!chord || bar.confidence < 0.5) continue;
    const degree = settings.key || options.evidenceOnlyHarmony ? audioChordRomanNumeral(chord, tonic) : bar.roman_numeral;
    if (!degree || degree === 'N') continue;
    evidence.degrees.push(degree);
    evidence.measuredSeconds += duration;
  }

  const defaults = structuredClone(mode === 'minor' ? MINOR_PROGRESSIONS : MAJOR_PROGRESSIONS);
  const progressions: Record<string, string[]> = options.evidenceOnlyHarmony ? {} : defaults;
  const harmonySlots = Object.keys(defaults) as Slot[];
  const harmonySources = {} as Record<Slot, 'measured' | 'heuristic' | 'unavailable'>;
  for (const slot of harmonySlots) {
    const evidence = bySlot.get(slot);
    if (evidence && evidence.degrees.length >= (options.evidenceOnlyHarmony ? 1 : 2) && evidence.measuredSeconds >= evidence.seconds / 2) {
      progressions[slot] = evidence.degrees.slice(0, 8);
      harmonySources[slot] = 'measured';
    } else {
      harmonySources[slot] = options.evidenceOnlyHarmony ? 'unavailable' : 'heuristic';
    }
  }
  const measured = Object.values(harmonySources).includes('measured');
  const measuredCount = [...bySlot.values()].reduce((sum, value) => sum + value.measuredSeconds, 0);
  const coverage = clamp(measuredCount / Math.max(0.001, report.analyzed_range_seconds.end - report.analyzed_range_seconds.start));
  const percussive = groove.status === 'estimated' ? groove.percussive_strength : report.facts.percussive_energy_ratio;
  const onsets = groove.status === 'estimated' ? clamp(groove.onset_density_per_beat / 2) : 0;
  const lowBand = (report.facts.band_energy_ratios[0] ?? 0) + (report.facts.band_energy_ratios[1] ?? 0);
  const brightness = clamp(report.facts.spectral_centroid_hz / 4000);
  const steps = signature.numerator * 16 / signature.denominator;
  const drumDensity = clamp(percussive * 0.65 + onsets * 0.35);
  const cymbalStride = drumDensity >= 0.5 ? 2 : 4;
  const bassRange: [number, number] = lowBand >= 0.55 ? [28, 48] : [33, 52];
  const meanVelocity = Math.round(62 + 28 * clamp(0.6 * onsets + 0.4 * brightness));
  const velocitySpread = Math.round(6 + 14 * clamp(report.facts.dynamic_range_db / 36));
  const profile = validateStyleProfile({
    style_id: options.style_id ?? learningId('style', report, settings),
    name: options.name?.trim() || `Audio Style · ${tonic} ${mode}`,
    source: 'learned_audio', builtin: false, tags: options.tags ?? ['learned', 'audio', mode],
    bpm_range: [bpm - 8, bpm + 8], default_bpm: bpm, meter: signature, key_hint: tonic, mode_hint: mode,
    swing_ratio: swing,
    drum_pattern: {
      kick_steps: drumDensity >= 0.45 ? [0, steps / 2] : [0],
      snare_steps: steps === 16 ? [4, 12] : [steps / 2],
      hihat_steps: Array.from({ length: Math.ceil(steps / cymbalStride) }, (_, i) => i * cymbalStride),
      density: round(drumDensity),
    },
    bass_pattern: {
      syncopation: groove.status === 'estimated' ? groove.syncopation : 0,
      kick_lock_ratio: round(clamp(0.55 + 0.35 * percussive)), pitch_range: bassRange,
    },
    role_profiles: cloneStyleRoles({
      drums: { volume_db: -15 + Math.round(percussive * 7) },
      bass: { pitch_range: bassRange },
      harmony: { preset_id: brightness < 0.3 ? 'gm.electric_piano' : 'gm.piano' },
    }),
    velocity_profile: {
      mean: meanVelocity, std: velocitySpread,
      min: Math.max(1, meanVelocity - 2 * velocitySpread), max: Math.min(127, meanVelocity + 2 * velocitySpread),
    },
    cc_profile: { uses_sustain: false, uses_expression: onsets >= 0.35, cc_per_bar: onsets >= 0.35 ? 2 : 0 },
    harmony_progressions: progressions,
    evidence_layer: 'heuristic',
  });
  const warnings = [...report.musical.low_confidence_warnings];
  if (Object.values(harmonySources).includes('heuristic')) warnings.push('harmony_slots_use_heuristic_progressions');
  if (bars_omitted_count) warnings.push('harmony_evidence_truncated');
  const confidence = report.facts.non_silent ? round(clamp(
    0.27 * (tempo.status === 'estimated' ? tempo.confidence : 0) +
    0.13 * (meter.status === 'estimated' && meter.source === 'inferred' ? meter.confidence : 0) +
    0.25 * (key.status === 'estimated' ? key.confidence : 0) +
    0.12 * (groove.status === 'estimated' ? groove.confidence : 0) +
    0.23 * (measured ? coverage : 0),
  )) : 0;
  const fieldProvenance: Record<string, any> = {
      bpm: settings.bpm !== undefined ? 'override' : tempo.status === 'estimated' ? 'estimated' : 'heuristic',
      meter: settings.meter ? 'override' : meter.status === 'estimated' ? meter.source : 'heuristic',
      key: settings.key ? 'override' : key.status === 'estimated' ? 'estimated' : 'heuristic',
      swing_ratio: groove.status === 'estimated' ? 'estimated' : 'heuristic',
      harmony_source: measured ? 'measured' : options.evidenceOnlyHarmony ? 'unavailable' : 'heuristic',
      harmony_slots: harmonySources, harmony_coverage: round(coverage),
      drum_pattern: 'heuristic', bass_pattern: 'heuristic', cc_profile: 'heuristic',
      velocity_profile: 'heuristic', role_profiles: 'heuristic',
  };
  const valid = (note: { pitch: number; start: number; length: number; velocity: number }) => Number.isInteger(note.pitch) && note.pitch >= 0 && note.pitch <= 127 &&
    Number.isFinite(note.start) && note.start >= 0 && Number.isFinite(note.length) && note.length > 0 &&
    Number.isInteger(note.velocity) && note.velocity >= 1 && note.velocity <= 127;
  // TranscriptionRegistry requires each report/MIDI channel to identify a single track.
  const tracksByChannel = new Map(options.transcriptionTracks?.map((track) => [track.channel, track]));
  const midiTracks = options.transcribedMidi?.tracks.flatMap((track) => {
    const evidence = tracksByChannel.get(track.channel);
    if (!evidence || !Number.isFinite(evidence.confidence) || evidence.confidence < MIN_FUSION_TRACK_CONFIDENCE) return [];
    const notes = track.notes.filter(valid);
    return notes.length ? [{ role: evidence.role, notes }] : [];
  }) ?? [];
  const midiNotes = midiTracks.flatMap(({ notes }) => notes);
  if (midiNotes.length) {
    const drums = midiTracks.filter(({ role }) => role === 'drums').flatMap(({ notes }) => notes);
    const bass = midiTracks.filter(({ role }) => role === 'bass').flatMap(({ notes }) => notes);
    const stepsPerBar = Math.max(4, Math.round(signature.numerator * 4 / signature.denominator * 4));
    if (drums.length) {
      const counts = { kick: new Array<number>(stepsPerBar).fill(0), snare: new Array<number>(stepsPerBar).fill(0), hat: new Array<number>(stepsPerBar).fill(0) };
      for (const note of drums) {
        const step = ((Math.round(note.start * 4) % stepsPerBar) + stepsPerBar) % stepsPerBar;
        if (note.pitch === 35 || note.pitch === 36) counts.kick[step]!++;
        else if ([37, 38, 40].includes(note.pitch)) counts.snare[step]!++;
        else if ([42, 44, 46, 51, 53].includes(note.pitch)) counts.hat[step]!++;
      }
      const active = (values: number[]) => { const max = Math.max(...values); return max ? values.flatMap((value, index) => value >= Math.max(1, max * 0.35) ? [index] : []) : []; };
      profile.drum_pattern = { kick_steps: active(counts.kick), snare_steps: active(counts.snare), hihat_steps: active(counts.hat), density: round(Math.min(1, drums.length / stepsPerBar)) };
      fieldProvenance.drum_pattern = 'transcribed_midi';
    }
    if (bass.length) {
      const pitches = bass.map((note) => note.pitch);
      profile.bass_pattern = { ...profile.bass_pattern, pitch_range: [Math.min(...pitches), Math.max(...pitches)] };
      fieldProvenance.bass_pattern = 'transcribed_midi';
    }
    const velocities = midiNotes.map((note) => note.velocity);
    const mean = velocities.reduce((sum, value) => sum + value, 0) / velocities.length;
    profile.velocity_profile = { mean: round(mean), std: round(Math.sqrt(velocities.reduce((sum, value) => sum + (value - mean) ** 2, 0) / velocities.length)), min: Math.min(...velocities), max: Math.max(...velocities) };
    fieldProvenance.velocity_profile = 'transcribed_midi';
    for (const { role: transcriptionRole, notes: trackNotes } of midiTracks) {
      const role = transcriptionRole === 'strings' ? 'harmony' : transcriptionRole === 'melody' ? 'lead' : transcriptionRole;
      const pitches = trackNotes.map((note) => note.pitch);
      profile.role_profiles[role].pitch_range = [Math.min(...pitches), Math.max(...pitches)];
      fieldProvenance.role_profiles = 'transcribed_midi';
    }
  }
  if (options.transcriptionTier) fieldProvenance.transcription_tier = options.transcriptionTier;
  return {
    profile, confidence, warnings,
    field_provenance: fieldProvenance,
  };
}

export function extractFormProfileFromAudioReading(
  report: AudioReadingReport, options: AudioLearningOptions & { form_id?: string; transcriptionTracks?: readonly TranscribedTrackData[]; bpm?: number } = {},
) {
  const settings = effectiveSettings(report, options);
  const { sections, roles, repeats, originalCount } = summarizeSections(report);
  const { groove, bars = [], bars_omitted_count = 0 } = report.musical;
  const totalSourceBars = sections.at(-1)?.end_bar ?? (bars.length + bars_omitted_count);
  const percussive = groove.status === 'estimated' ? groove.percussive_strength : report.facts.percussive_energy_ratio;
  const onsets = groove.status === 'estimated' ? clamp(groove.onset_density_per_beat / 2) : 0;
  const warnings = [...report.musical.low_confidence_warnings];
  const spec = (role: LearnedRole, index: number, weight: number, energy: number): FormSectionSpec => ({
    id: `sec_${index + 1}_${role}`,
    name: role === 'custom' ? `Section ${index + 1}` : SLOTS[role],
    role, bars_ratio: weight, energy_target: round(clamp(energy, 0.15, 0.95)),
    density_target: round(clamp(0.2 + 0.55 * energy + 0.2 * onsets, 0.2, 0.95)),
    active_roles: ['harmony', 'bass', ...(energy >= 0.33 ? ['lead'] : []),
      ...(percussive >= 0.3 && energy >= 0.28 ? ['drums'] : [])],
    harmony_slot: SLOTS[role],
  });
  const measuredWeight = sections.reduce((sum, section) => sum + sectionWeight(section), 0);
  const formSections = sections.length ? sections.map((section, index) =>
    spec(roles[index], index, sectionWeight(section) / measuredWeight, section.energy),
  ) : [spec('custom', 0, 1, report.facts.non_silent ? 0.45 : 0.15)];
  const ranked = sections.map((section, index) => ({ section, index }))
    .sort((a, b) => b.section.energy - a.section.energy);
  const anchor = ranked.find(({ section }) => repeats(section)) ?? ranked[0];
  if (originalCount === 0) warnings.push('no_section_evidence_single_section_fallback');
  if (originalCount === 1) warnings.push('single_section_no_form_boundary_evidence');
  if (originalCount > 10) warnings.push('sections_merged_by_boundary_confidence');
  const boundaryConfidences = sections.slice(1).map((section) => section.boundary_confidence);
  const boundaryConfidence = boundaryConfidences.reduce((sum, value) => sum + value, 0) / Math.max(1, boundaryConfidences.length);
  const confidence = report.facts.non_silent && originalCount > 1
    ? round(clamp(0.25 + 0.6 * boundaryConfidence + (ranked.some(({ section }) => repeats(section)) ? 0.15 : 0)))
    : report.facts.non_silent && originalCount === 1 ? 0.15 : 0;
  const profile = validateFormProfile({
    form_id: options.form_id ?? learningId('form', report, settings),
    name: options.name?.trim() || 'Learned Audio Form',
    source: 'learned_audio', builtin: false, tags: options.tags ?? ['learned', 'audio'],
    default_total_bars: clamp(totalSourceBars, Math.max(8, formSections.length * 2), 256),
    anchor_section_id: formSections[anchor?.index ?? 0].id,
    sections: formSections, evidence_layer: 'heuristic',
    boundary_confidences: sections.map((section) => section.boundary_confidence),
    degradation_flags: warnings,
  });
  // Section activity refines the summary only; the ReferenceSkeleton retains every original boundary.
  if (options.transcriptionTracks && options.bpm) {
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i];
      const start = (section.start_seconds - report.analyzed_range_seconds.start) * options.bpm / 60;
      const end = (section.end_seconds - report.analyzed_range_seconds.start) * options.bpm / 60;
      const active = options.transcriptionTracks.filter((track) => track.confidence >= MIN_FUSION_TRACK_CONFIDENCE &&
        track.notes.some((note) => note.start < end && note.start + note.length > start))
        .map((track) => track.role === 'melody' ? 'lead' : track.role);
      if (active.length) profile.sections[i].active_roles = [...new Set(active)];
    }
  }
  return { profile, confidence, warnings };
}
