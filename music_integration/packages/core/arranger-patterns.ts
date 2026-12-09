import type { AccompanimentTrack, ArrangementRecipe, ArrangerDescriptor } from './arranger-engine.js';
import { ACCOMPANIMENT_ROLES, ArrangerPatternSpec, Meter, PatternTier, STEPS_PER_BEAT, quarterBeatsPerBar,
  stepsInBar, supportsMeter, validateArrangerPatternSpec } from './arranger-pattern-spec.js';
import { leadRests, trimBedCollisions } from './arranger-phrasing.js';
import { IntegrationError, Note } from './contracts.js';
import { parseChordSymbol } from './music-transforms.js';
import type { StyleBlueprint, StyleSectionBlueprint } from './style-engine.js';

type Chord = ReturnType<typeof parseChordSymbol>;
type BeatRange = { start: number; end: number };
type PitchRange = [number, number];
const LEAD_CLEARANCE = 0.25;

function grid(meter: Meter) {
  const beatsPerBar = quarterBeatsPerBar(meter);
  const stepsPerBar = stepsInBar(meter);
  const compound = meter.numerator > 3 && meter.numerator % 3 === 0 && meter.denominator >= 8;
  const pulse = beatsPerBar / meter.numerator * STEPS_PER_BEAT;
  const group = compound ? 3 * pulse : meter.numerator === 4 ? 2 * pulse : beatsPerBar * STEPS_PER_BEAT;
  const steps = Array.from({ length: stepsPerBar }, (_, step) => step).filter((step) => step / STEPS_PER_BEAT < beatsPerBar);
  const accents = steps.filter((step) => step % group === 0);
  const beats = steps.filter((step) => step % pulse === 0);
  const subdivisions = steps.filter((step) => step % (compound ? pulse : Math.max(1, pulse / 2)) === 0);
  return { beatsPerBar, steps, accents, beats, subdivisions, compound };
}

function barsFor(blueprint: StyleBlueprint, beatsPerBar: number) {
  return blueprint.sections.flatMap((section) => {
    if (!section.harmony_progression.length) throw new IntegrationError('precondition', 'arranger_section_harmony_missing');
    return Array.from({ length: section.end_bar - section.start_bar }, (_, index) => {
      const bar = section.start_bar + index;
      const chords = section.harmony_progression[index % section.harmony_progression.length]!.split('|');
      return chords.map((symbol, part) => ({ bar, index, section,
        gridStart: bar * beatsPerBar,
        start: (bar + part / chords.length) * beatsPerBar,
        end: (bar + (part + 1) / chords.length) * beatsPerBar,
        chord: parseChordSymbol(symbol),
      }));
    }).flat();
  });
}

type Bar = ReturnType<typeof barsFor>[number];
type Grid = ReturnType<typeof grid>;
const pc = (pitch: number) => ((pitch % 12) + 12) % 12;

function closestPitch(pitchClass: number, range: PitchRange, anchor: number): number | undefined {
  let nearest: number | undefined;
  for (let pitch = range[0] + pc(pitchClass - range[0]); pitch <= range[1]; pitch += 12) {
    if (nearest === undefined || Math.abs(pitch - anchor) < Math.abs(nearest - anchor)) nearest = pitch;
  }
  return nearest;
}

function chordPitch(chord: Chord, degree: number, range: PitchRange, anchor: number) {
  const index = chord.intervals.length === 2 && degree === 2 ? 1 : degree % chord.intervals.length;
  return closestPitch(chord.rootPc + chord.intervals[index]!, range, anchor);
}

function voicing(chord: Chord, degrees: number[], range: PitchRange) {
  const pitches = degrees.map((degree, index) => chordPitch(chord, degree, range, range[0] + 3 + index * 4));
  return [...new Set(pitches.flatMap((pitch) => pitch === undefined ? [] : [pitch]))].sort((a, b) => a - b);
}

function writableNote(notes: Note[], pitch: number | undefined, start: number, end: number, velocity: number) {
  // Keep the submitted duration inside the half-open window after floating-point addition.
  let length = end - start;
  if (start + length > end) length -= Number.EPSILON * Math.max(1, end);
  if (pitch !== undefined && length >= 0.025) {
    notes.push({ pitch, start, length, velocity: Math.max(1, Math.min(127, velocity)) });
  }
}

function energyVelocity(energy: number) {
  return Math.round(16 + energy * 88);
}

function fingerpickVoicing(chord: Chord, range: PitchRange) {
  const root = range[0] + pc(chord.rootPc - range[0]);
  const open = [root, root + (chord.intervals[2] ?? 7), root + 12, root + 12 + (chord.intervals[1] ?? 7)];
  if (open[3]! <= range[1]) return open;

  // Use an inversion when the upper voices of the root-position shape exceed the register.
  const pitches = voicing(chord, [0, 2, 1], range);
  for (let pitch = range[1]; pitch >= range[0] && pitches.length < 4; pitch -= 1) {
    if (!pitches.includes(pitch) && chord.intervals.some((interval) => pc(chord.rootPc + interval) === pc(pitch))) {
      pitches.push(pitch);
    }
  }
  return pitches.sort((a, b) => a - b);
}

function sortAndTrim(notes: Note[], channel: number): Note[] {
  const nextByPitch = new Map<number, number>();
  const sorted = notes.sort((a, b) => b.start - a.start || b.pitch - a.pitch);
  return sorted.flatMap((note) => {
    const length = Math.min(note.length, (nextByPitch.get(note.pitch) ?? Infinity) - note.start);
    if (length < 0.025) return [];
    nextByPitch.set(note.pitch, note.start);
    return [{ ...note, length, channel }];
  }).reverse();
}

/** Move chord tones by octaves, retaining their pitches within each pitch class. */
export function separateHarmonyRegister(
  tracks: readonly AccompanimentTrack[], rendered: ArrangementRecipe['tracks'], leadNotes: readonly Note[], range: BeatRange,
  options: { preserveVoicing?: boolean; bright?: boolean; pitchCorridor?: PitchRange } = {},
): void {
  if (!tracks.some(({ role }) => role === 'harmony')) return;
  const leadPitches = leadNotes.filter(({ start, length }) => start < range.end && start + length > range.start)
    .map(({ pitch }) => pitch).sort((a, b) => a - b);
  if (!leadPitches.length) return;
  const middle = Math.floor(leadPitches.length / 2);
  const leadMedian = leadPitches.length % 2 ? leadPitches[middle]!
    : (leadPitches[middle - 1]! + leadPitches[middle]!) / 2;
  const roles = new Map(tracks.map((track) => [track.track_id, track]));
  let bassHigh = -1;
  for (const { track_id, notes } of rendered) {
    if (roles.get(track_id)?.role !== 'bass') continue;
    for (const { pitch } of notes) bassHigh = Math.max(bassHigh, pitch);
  }
  const high = Math.max(11, Math.min(64, Math.ceil(leadMedian) - 1));
  const low = Math.min(45, high - 11);
  const preferredLow = Math.max(low, bassHigh + 1);
  const preferredHigh = Math.min(high, Math.floor(leadMedian - 12));
  for (const events of rendered) {
    const track = roles.get(events.track_id);
    if (track?.role !== 'harmony') continue;
    if (options.preserveVoicing || leadMedian < 62 || options.bright) {
      const [floor, ceiling] = options.pitchCorridor ?? [0, 127];
      const above = leadMedian < 62 || options.bright;
      const groups = new Map<number, Note[]>();
      for (const note of events.notes) {
        // A strum's voices may be staggered by a few MIDI ticks.
        const onset = Math.round(note.start * 16) / 16;
        const group = groups.get(onset) ?? [];
        group.push(note);
        groups.set(onset, group);
      }
      events.notes = [...groups.values()].flatMap((group) => {
        const bottom = Math.min(...group.map(({ pitch }) => pitch));
        const top = Math.max(...group.map(({ pitch }) => pitch));
        const first = Math.ceil((Math.max(floor, bassHigh + 1) - bottom) / 12);
        const last = Math.floor((ceiling - top) / 12);
        const candidates = Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => (i + first) * 12);
        const preferred = candidates.filter((shift) => above ? bottom + shift >= leadMedian + 5 : top + shift <= high);
        const clear = candidates.filter((shift) => above ? bottom + shift > leadMedian : top + shift < leadMedian);
        const shift = (preferred.length ? preferred : clear).sort((a, b) => Math.abs(a) - Math.abs(b))[0] ?? 0;
        return group.map((note) => shift ? { ...note, pitch: note.pitch + shift } : note);
      }).sort((a, b) => a.start - b.start || a.pitch - b.pitch);
      continue;
    }
    const shifted = events.notes.map((note) => {
      const pitchClass = pc(note.pitch);
      // Relax the octave clearance before allowing a chord tone into the bass register.
      const pitch = closestPitch(pitchClass, [preferredLow, preferredHigh], note.pitch)
        ?? closestPitch(pitchClass, [preferredLow, high], note.pitch)
        ?? closestPitch(pitchClass, [low, high], note.pitch)!;
      return pitch === note.pitch ? note : { ...note, pitch };
    });
    if (shifted.some((note, index) => note !== events.notes[index])) events.notes = sortAndTrim(shifted, track.channel);
  }
}

function renderHarmony(pattern: PatternTier['harmony'], bar: Bar, rhythm: Grid, range: PitchRange, energy: number, window: BeatRange) {
  const mode = pattern.mode;
  if (mode === 'tacet') return [];
  const pitchRange = pattern.pitch_range ?? range;
  const fingerpick = mode === 'fingerpick_arp';
  const pitches = fingerpick && !pattern.chord_degrees
    ? fingerpickVoicing(bar.chord, pitchRange)
    : voicing(bar.chord, pattern.chord_degrees ?? [0, 1, 2], pitchRange);
  if (!pitches.length) return [];
  const arpeggiated = fingerpick || mode === 'ostinato_pulse';
  const steps = (pattern.onset_steps ?? (
    mode === 'sustained_pad' ? [0] : arpeggiated ? rhythm.subdivisions : mode === 'strum_groove' ? rhythm.beats : rhythm.accents
  )).filter((step) => rhythm.steps.includes(step) &&
    bar.gridStart + step / STEPS_PER_BEAT >= bar.start && bar.gridStart + step / STEPS_PER_BEAT < bar.end);
  const notes: Note[] = [];
  const pickOrder = rhythm.subdivisions.length === 6 ? [0, 1, 2, 1, 2, 1] : [0, 1, 2, 1, 3, 2, 1, 2];
  const pulse = rhythm.compound ? rhythm.accents : rhythm.beats;
  const gate = pattern.gate ?? (mode === 'sustained_pad' ? 0.96 : mode === 'orchestral_spread' ? 0.7 : 0.53);
  const velocity = pattern.velocity ?? energyVelocity(energy);
  steps.forEach((step, index) => {
    const start = bar.gridStart + step / STEPS_PER_BEAT;
    const accent = rhythm.accents.includes(step);
    if (fingerpick) {
      const end = Math.min(bar.end, window.end);
      const pluck = Math.min(end, start + (pulse.includes(step) ? 0 : index % 4 === 1 ? 0.008 : 0.012));
      if (pluck < window.start) return;
      const string = pickOrder[index % pickOrder.length]! % pitches.length;
      writableNote(notes, pitches[string], pluck, end, velocity + (string >= 2 ? -7 : accent ? 3 : 0));
      return;
    }
    const slot = (steps[index + 1] ?? rhythm.beatsPerBar * STEPS_PER_BEAT) / STEPS_PER_BEAT + bar.gridStart - start;
    const selected = arpeggiated ? [pitches[(bar.index + index) % pitches.length]!] : pitches;
    selected.forEach((pitch, voice) => {
      const offset = mode === 'strum_groove' ? 0.018 * (index % 2 ? selected.length - voice - 1 : voice)
        : mode === 'orchestral_spread' ? 0.035 * voice : 0;
      writableNote(notes, pitch, start + offset, Math.min(bar.end, start + slot * gate),
        pattern.velocity ?? velocity + (accent ? 4 : 0));
    });
  });
  return notes;
}

function renderBass(pattern: PatternTier['bass'], bar: Bar, nextChord: Chord | undefined, rhythm: Grid, range: PitchRange, energy: number) {
  if (pattern.mode === 'tacet') return [];
  const notes: Note[] = [];
  const pitches = pattern.pitch_range ?? range;
  const root = closestPitch(bar.chord.bassPc ?? bar.chord.rootPc, pitches, pitches[0] + 5);
  const anchor = root ?? pitches[0];
  const steps = (pattern.onset_steps ?? (pattern.mode === 'root_pedal' ? [0] : pattern.mode === 'root_fifth' ||
    pattern.mode === 'cello_legato' ? rhythm.accents : rhythm.beats)).filter((step) => rhythm.steps.includes(step) &&
    bar.gridStart + step / STEPS_PER_BEAT >= bar.start && bar.gridStart + step / STEPS_PER_BEAT < bar.end);
  steps.forEach((step, index) => {
    const start = bar.gridStart + step / STEPS_PER_BEAT;
    const end = Math.min(bar.end, bar.gridStart + (steps[index + 1] ?? rhythm.beatsPerBar * STEPS_PER_BEAT) / STEPS_PER_BEAT);
    const degrees = pattern.chord_degrees ?? (pattern.mode === 'root_pedal' ? [0] : [0, 2]);
    const degree = degrees[index % degrees.length]!;
    let pitch = degree === 0 ? root : chordPitch(bar.chord, degree, pitches, anchor + 5);
    if (pattern.mode === 'walking_stepwise' && root !== undefined && index > 0) {
      const target = nextChord ? closestPitch(nextChord.bassPc ?? nextChord.rootPc, pitches, anchor) ?? anchor : anchor;
      const proposed = index === steps.length - 1 ? target - (Math.sign(target - root) || 1)
        : root + (Math.sign(target - root) || 1) * Math.min(2 * index, 5);
      if (proposed >= pitches[0] && proposed <= pitches[1]) pitch = proposed;
    }
    const gate = pattern.gate ?? (pattern.mode === 'cello_legato' || pattern.mode === 'root_pedal' ? 0.96 : 0.73);
    writableNote(notes, pitch, start, start + (end - start) * gate, pattern.velocity ?? energyVelocity(energy));
  });
  return notes;
}

function renderDrums(pattern: PatternTier['drums'], bar: Bar, rhythm: Grid, energy: number) {
  if (pattern.mode === 'tacet') return [];
  const velocity = pattern.velocity ?? energyVelocity(energy);
  const accents = rhythm.accents;
  const second = accents[1] ?? rhythm.beats[1];
  const hits = pattern.hits ?? (pattern.mode === 'orchestral_perc'
    ? accents.map((step, index) => ({ step, pitch: index ? 49 : 36, velocity: velocity - index * 4 }))
    : [{ step: 0, pitch: 36, velocity },
      ...(second === undefined ? [] : [{ step: second, pitch: 37, velocity: velocity - 8 }])]);
  const fill = pattern.fill_every_bars && (bar.index + 1) % pattern.fill_every_bars === 0
    ? rhythm.subdivisions.slice(-2).map((step, index) => ({ step, pitch: index ? 45 : 48, velocity: velocity - 7 }))
    : [];
  const notes: Note[] = [];
  for (const hit of [...hits, ...fill]) {
    if (!rhythm.steps.includes(hit.step)) continue;
    const start = bar.gridStart + hit.step / STEPS_PER_BEAT;
    if (start < bar.start || start >= bar.end) continue;
    writableNote(notes, hit.pitch, start, Math.min(bar.end, start + 0.1), Math.max(1, hit.velocity));
  }
  return notes;
}

function sectionsInRange(blueprint: StyleBlueprint, range: BeatRange, beatsPerBar: number) {
  return blueprint.sections.filter((section) => section.start_bar * beatsPerBar < range.end &&
    section.end_bar * beatsPerBar > range.start);
}

function sectionRole(section: StyleSectionBlueprint) {
  return section.role ?? section.id ?? section.name.toLowerCase().replace(/[ -]/g, '_');
}

function sectionExpression(section: StyleSectionBlueprint) {
  const role = sectionRole(section);
  const energy = section.energy_target;
  const [values, reference] = role === 'pre_chorus' ? [[46, 86, 84], 0.65] as const
    : role === 'chorus' ? [[76, 108, 84], 0.9] as const
      : role === 'outro' ? [[66, 46, 28], 0.3] as const : [[38, 52, 36], 0.36] as const;
  const lift = Math.round((energy - reference) * (role === 'pre_chorus' || role === 'chorus' || role === 'outro' ? 32 : 70));
  return values.map((value) => Math.max(0, Math.min(127, value + lift)));
}

function planAccompaniment(spec: ArrangerPatternSpec, blueprint: StyleBlueprint, tracks: readonly AccompanimentTrack[], range: BeatRange,
  leadNotes: readonly Note[] = []): ArrangementRecipe {
  const rhythm = grid(blueprint.meter);
  const sections = sectionsInRange(blueprint, range, rhythm.beatsPerBar);
  const bars = barsFor(blueprint, rhythm.beatsPerBar);
  const recipe: ArrangementRecipe = {
    section_ids: sections.map((section) => section.id ?? section.name),
    tracks: tracks.flatMap(({ track_id, role, channel }) => {
      if (!ACCOMPANIMENT_ROLES.some((candidate) => candidate === role) ||
          !sections.some((section) => section.active_roles.includes(role))) return [];
      const [min, max] = blueprint.role_profiles[role]?.pitch_range ?? (role === 'bass' ? [36, 55] : [55, 76]);
      const pitchRange: PitchRange = role === 'harmony' ? [Math.max(55, min), Math.max(55, max)] : [min, max];
      const notes = bars.flatMap((bar, index) => {
        if (bar.start >= range.end || bar.end <= range.start || !bar.section.active_roles.includes(role)) return [];
        const energy = bar.section.energy_target;
        const tier = spec.accompaniment[energy <= spec.energy_tiers.low_max ? 'low' : energy <= spec.energy_tiers.mid_max ? 'mid' : 'high'];
        if (role === 'harmony') return renderHarmony(tier.harmony, bar, rhythm, pitchRange, energy, range);
        if (role === 'bass') return renderBass(tier.bass, bar, bars[index + 1]?.chord, rhythm, pitchRange, energy);
        return renderDrums(tier.drums, bar, rhythm, energy);
      });
      return [{ track_id, notes: sortAndTrim(notes.filter((note) => note.start >= range.start && note.start + note.length <= range.end), channel) }];
    }),
  };
  separateHarmonyRegister(tracks, recipe.tracks, leadNotes, range);
  return recipe;
}

function renderBed(spec: ArrangerPatternSpec, bars: Bar[], rhythm: Grid, range: BeatRange) {
  const { bed_mode: mode, chord_degrees, onset_steps } = spec.glue;
  const notes: Note[] = [];
  if (mode === 'none') return notes;
  const steps = onset_steps ?? (mode === 'arp_shimmer' ? rhythm.subdivisions : [0]);
  for (const bar of bars) {
    const degrees = chord_degrees ?? (mode === 'guide_tones' ? [1, bar.chord.intervals.length > 3 ? 3 : 2] : [0, 1, 2]);
    const pitches = voicing(bar.chord, degrees, spec.glue_pitch_range);
    const bedSteps = [...new Set([...(mode === 'arp_shimmer' ? [] : [(bar.start - bar.gridStart) * STEPS_PER_BEAT]), ...steps])].sort((a, b) => a - b);
    bedSteps.forEach((step, index) => {
      if (step / STEPS_PER_BEAT >= rhythm.beatsPerBar) return;
      const onset = bar.gridStart + step / STEPS_PER_BEAT;
      if (onset < bar.start || onset >= bar.end) return;
      const start = Math.max(range.start, onset);
      const end = Math.min(range.end, bar.end, bar.gridStart + (bedSteps[index + 1] ?? rhythm.beatsPerBar * STEPS_PER_BEAT) / STEPS_PER_BEAT - 0.04);
      const selected = mode === 'arp_shimmer' ? pitches.slice(index % pitches.length, index % pitches.length + 1) : pitches;
      for (const pitch of selected) writableNote(notes, pitch, start, end, energyVelocity(bar.section.energy_target));
    });
  }
  return notes;
}

function pickupPitches(target: number, mode: ArrangerPatternSpec['glue']['pickup_mode'], blueprint: StyleBlueprint, range: PitchRange) {
  const tonic = mode === 'diatonic_swell' ? parseChordSymbol(blueprint.key).rootPc : 0;
  const scale = blueprint.mode === 'minor' ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  const approach = (direction: number) => {
    const pitches: number[] = [];
    for (let pitch = target + direction; pitch >= range[0] && pitch <= range[1] && pitches.length < 2; pitch += direction) {
      if (mode === 'chromatic_approach' || scale.includes(pc(pitch - tonic))) pitches.push(pitch);
    }
    return pitches;
  };
  const lower = approach(-1);
  const upper = lower.length === 2 ? [] : approach(1);
  return [...(upper.length > lower.length ? upper : lower)].reverse().concat(target);
}

function planGlue(spec: ArrangerPatternSpec, blueprint: StyleBlueprint, tracks: readonly AccompanimentTrack[], lead: readonly Note[], range: BeatRange): ArrangementRecipe {
  const rhythm = grid(blueprint.meter);
  const bpb = rhythm.beatsPerBar;
  const bars = barsFor(blueprint, bpb);
  const selected = sectionsInRange(blueprint, range, bpb).filter((section) =>
    section.active_roles.some((role) => spec.glue_roles.includes(role)));
  const { gaps, sounding } = leadRests(lead, range);
  const pitchRange = spec.glue_pitch_range;
  const middle = Math.round((pitchRange[0] + pitchRange[1]) / 2);
  const glue = spec.glue;
  const notesForSection = (section: StyleSectionBlueprint) => {
    const sectionEnd = section.end_bar * bpb;
    const start = Math.max(range.start, section.start_bar * bpb);
    const end = Math.min(range.end, sectionEnd);
    const sectionBars = bars.filter((bar) => bar.section === section && bar.start < end && bar.end > start);
    const bed = renderBed(spec, sectionBars, rhythm, { start, end });
    const pickupStart = sectionEnd - Math.min(2, bpb / 2);
    const next = bars.find((bar) => bar.bar === section.end_bar);
    const pickup: Note[] = [];
    if (glue.pickup_mode !== 'none' && next && section.role !== 'outro' && end === sectionEnd && start <= pickupStart &&
        !sounding.some((span) => span.start < sectionEnd && span.end > pickupStart)) {
      const target = chordPitch(next.chord, 1, pitchRange, middle);
      if (target !== undefined) {
        const pitches = pickupPitches(target, glue.pickup_mode, blueprint, pitchRange);
        const duration = (sectionEnd - pickupStart) / pitches.length;
        pitches.forEach((pitch, index) => {
          const at = pickupStart + duration * index;
          writableNote(pickup, pitch, at, at + duration * 0.85, energyVelocity(section.energy_target) - 5 + index * 3);
        });
      }
    }
    const responses: Note[] = [];
    if (lead.length && glue.response_mode !== 'none') {
      const swing = Math.max(0, Math.min(0.25, blueprint.swing_ratio || 0.1667));
      const spacing = glue.response_mode === 'swung_call_response' ? 0.5 + swing : glue.response_mode === 'lyrical_counter_fill' ? 0.5 : 0.25;
      const degrees = glue.response_mode === 'lyrical_counter_fill' ? [2, 1, 0] : glue.response_mode === 'rhythmic_echo' ? [1, 1, 2] : [1, 2, 1];
      for (const gap of gaps) {
        const responseStart = Math.ceil((Math.max(start, gap.start) + LEAD_CLEARANCE) * STEPS_PER_BEAT) / STEPS_PER_BEAT;
        const responseEnd = Math.min(pickup.length ? pickupStart : end, gap.end) - LEAD_CLEARANCE;
        if (responseEnd - responseStart < 0.5) continue;
        for (let index = 0; index < degrees.length; index += 1) {
          const at = responseStart + spacing * index;
          const bar = sectionBars.find((bar) => at >= bar.start && at < bar.end);
          if (!bar || at + 0.18 > responseEnd) break;
          const pitch = chordPitch(bar.chord, degrees[index]!, pitchRange, middle);
          if (pitch === undefined || (gap.lastPitch !== undefined && Math.abs(gap.lastPitch - pitch) <= 2)) continue;
          writableNote(responses, pitch, at, Math.min(responseEnd, bar.end, at + spacing * 0.85), energyVelocity(section.energy_target) - 5);
        }
      }
    }
    const phrases = [...responses, ...pickup];
    return { section, start, end, notes: [...trimBedCollisions(bed, phrases), ...phrases] };
  };
  const phrases = selected.map(notesForSection);
  return {
    section_ids: selected.map((section) => section.id ?? section.name),
    tracks: tracks.flatMap(({ track_id, role, channel }) => {
      const active = phrases.filter(({ section }) => section.active_roles.includes(role));
      if (!spec.glue_roles.includes(role) || !active.length) return [];
      const notes = sortAndTrim(active.flatMap((phrase) => phrase.notes), channel);
      if (!notes.length) return [];
      const cc = spec.glue_cc_controllers.includes(11) ? active.filter(({ notes }) => notes.length).flatMap(({ section, start, end }) => {
        const values = glue.expression ?? sectionExpression(section);
        const beats = [start, (start + end) / 2, end - Math.min(0.02, (end - start) / 4)];
        return beats.map((beat, index) => ({ controller: 11, beat, value: values[index]!, channel }));
      }) : [];
      return [{ track_id, notes, ...(cc.length ? { cc } : {}) }];
    }),
  };
}

export function compilePatternArranger(input: ArrangerPatternSpec): ArrangerDescriptor {
  const spec = validateArrangerPatternSpec(input);
  const checkMeter = (blueprint: StyleBlueprint) => {
    if (!supportsMeter(spec.supported_meters, blueprint.meter)) throw new IntegrationError('precondition', 'arranger_meter_unsupported');
  };
  const { arranger_id, name, description, tags, source, builtin, supported_styles, supported_forms,
    supported_meters, glue_roles, glue_pitch_range, glue_cc_controllers } = spec;
  return {
    arranger_id, name, description, tags, source, builtin, supported_styles, supported_forms,
    supported_meters, glue_roles, glue_pitch_range, glue_cc_controllers,
    supported_modes: ['augment', 'delegate_stage'], delegatable_stages: ['accompaniment', 'glue'],
    enhanceBlueprint(blueprint, overrides) {
      return { ...blueprint, sections: blueprint.sections.map((section) => {
        const override = overrides?.[section.id ?? ''] ?? overrides?.[section.name];
        if (override?.active_roles !== undefined) return section;
        const role = sectionRole(section);
        const folk = builtin && arranger_id === 'acoustic_folk';
        const orchestral = builtin && arranger_id === 'light_orchestral';
        const glueTacet = (folk || orchestral) && role === 'intro' ||
          folk && (role === 'verse' || section.id === 'verse_1');
        const drumsTacet = (folk || orchestral) && role === 'pre_chorus';
        const activeRoles = section.active_roles.filter((activeRole) =>
          !(glueTacet && glue_roles.includes(activeRole)) && !(drumsTacet && activeRole === 'drums'));
        if (orchestral && blueprint.style_id === 'light_orchestral' && role === 'intro' &&
            blueprint.role_profiles.bass && !activeRoles.includes('bass')) {
          activeRoles.push('bass');
        }
        const extra = glueTacet ? [] : glue_roles.filter((glueRole) => blueprint.role_profiles[glueRole] && !activeRoles.includes(glueRole));
        return { ...section, active_roles: [...activeRoles, ...extra] };
      }) };
    },
    planAccompaniment(blueprint, tracks, range, leadNotes) {
      checkMeter(blueprint);
      return planAccompaniment(spec, blueprint, tracks, range, leadNotes);
    },
    planGlue(blueprint, tracks, lead, range) {
      checkMeter(blueprint);
      return planGlue(spec, blueprint, tracks, lead, range);
    },
  };
}
