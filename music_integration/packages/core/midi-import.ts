import { IntegrationError } from './contracts.js';
import type { ParsedSmf, ParsedSmfTrack } from './midi-io.js';

interface Sound {
  sound_id: string; format: string; availability: string;
  presets?: Array<{ preset_id: string; label: string; bank: number; program: number }>;
}

export function gmInstrument(resources: Sound[], channel: number, program: number | null) {
  const bank = channel === 9 ? 128 : 0;
  const requested = program ?? 0;
  // Prefer native SF2 preset IDs over built-in aliases for the same GM patch.
  for (const target of bank === 128 && requested !== 0 ? [requested, 0] : [requested]) {
    let match;
    for (const sound of resources) {
      if (sound.format !== 'sf2' || sound.availability !== 'available') continue;
      for (const preset of sound.presets ?? []) {
        if (preset.bank !== bank || preset.program !== target || !preset.preset_id) continue;
        const candidate = {
          sound_id: sound.sound_id, preset_id: preset.preset_id, midi_channel: channel,
          bank, program: target, label: preset.label, standard_kit_fallback: target !== requested,
        };
        if (preset.preset_id === `sf2.b${bank}.p${target}`) return candidate;
        match ??= candidate;
      }
    }
    if (match) return match;
  }
  return null;
}

export function midiTimeline(midi: ParsedSmf) {
  for (const key of ['tempo_map', 'meter_map'] as const) {
    const points = midi[key];
    if (points.length > 128) throw new IntegrationError('invalid_input', `midi_${key}_exceeds_128`);
    if (points[0]?.beat !== 0 || points.some((p, i) => !Number.isFinite(p.beat) ||
        i > 0 && p.beat <= points[i - 1].beat ||
        ('bpm' in p ? !(p.bpm >= 1 && p.bpm <= 1000) :
          !(p.numerator >= 1 && p.numerator <= 64 && [1, 2, 4, 8, 16, 32, 64].includes(p.denominator)))))
      throw new IntegrationError('invalid_input', `invalid_midi_${key}`);
  }
  return {
    bpm: midi.bpm, numerator: midi.numerator, denominator: midi.denominator,
    tempo_map: midi.tempo_map.map(({ beat, bpm }) => ({ beat, bpm, curve: 'step' })),
    meter_map: midi.meter_map.map(({ beat, numerator, denominator }) => ({ beat, numerator, denominator })),
  };
}

export function planMidiImport(midi: ParsedSmf, resources: Sound[], projectTracks: number, options: {
  track_indexes?: number[]; timeline_policy: 'keep' | 'apply';
}) {
  if (projectTracks && options.timeline_policy !== 'keep')
    throw new IntegrationError('precondition', 'midi_nonempty_project_requires_keep');
  const maps = midiTimeline(midi);
  const logical_tracks = midi.tracks.map(track => ({
    logical_track: track.logical_track, physical_track: track.physical_track, name: track.name,
    channel: track.channel, program: track.program, initial_bank: track.initial_bank,
    program_change_count: track.program_changes.length, note_count: track.note_count,
    cc_count: track.cc_count, pitch_bend_count: track.pitch_bend_count, pitch_range: track.pitch_range,
    instrument: gmInstrument(resources, track.channel, track.program),
  }));
  const hasEvents = (track: typeof logical_tracks[number]) =>
    track && (track.note_count > 0 || track.cc_count > 0 || track.pitch_bend_count > 0);
  const indexes = options.track_indexes ?? logical_tracks.filter(hasEvents).map(t => t.logical_track);
  if (!indexes.length || new Set(indexes).size !== indexes.length || indexes.some(i => !hasEvents(logical_tracks[i])))
    throw new IntegrationError('invalid_input', 'invalid_midi_track_selection');
  if (projectTracks + indexes.length > 64) throw new IntegrationError('precondition', 'midi_project_track_limit');
  const selected = indexes.map(i => logical_tracks[i]);
  return {
    logical_tracks, selected, maps,
    timeline: options.timeline_policy === 'apply' ? maps : undefined,
    tracks(importId: string) {
      return selected.map(({ logical_track, instrument }) => {
        if (!instrument) throw new IntegrationError('precondition', 'midi_gm_preset_unavailable');
        const { sound_id, preset_id, midi_channel } = instrument;
        const track: ParsedSmfTrack = midi.tracks[logical_track];
        return {
          track_id: `midi-${importId}-${logical_track}`, kind: 'midi', role: '',
          name: track.name.trim() || `MIDI ${logical_track + 1}`,
          sound_binding: { sound_id, preset_id, midi_channel },
          notes: track.notes.map(({ pitch, start, length, velocity, channel }) => ({ pitch, start, length, velocity, channel })),
          cc: track.cc.map(({ beat, controller, value, channel }) => ({ beat, controller, value, channel })),
          pitch_bend: (track.pitch_bend ?? []).map(({ beat, value, channel }) => ({ beat, value, channel })),
        };
      });
    },
  };
}
