// Offline audit of the reference corpus. Never serialize notes or per-bar harmony.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parseMidiBuffer } from '../packages/core/midi-io.js';
import { extractMidiReference, validateMidiReference } from '../packages/core/midi-reference.js';

function summarize(file: string) {
  const bytes = readFileSync(file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const midi = parseMidiBuffer(bytes);
  const { fact_profile: facts } = validateMidiReference(extractMidiReference(
    midi, sha256, basename(file), { revision: 0, overrides: {} },
  ));
  const notes = midi.tracks.flatMap(t => t.notes);
  const range = (values: number[]) => [Math.min(...values), Math.max(...values)];
  const percent = (count: number, total = notes.length) => +(100 * count / total).toFixed(1);
  const ppq = midi.ticks_per_quarter;
  if (!midi.last_note_end?.tick) throw Error("Missing positive note span");
  const end = midi.last_note_end.tick;
  const arc = [0, 0, 0];
  const events = new Map<number, number>();
  let off = 0, cross = 0;
  for (const n of notes) {
    arc[Math.min(2, Math.floor(3 * n.tick / end))]++;
    events.set(n.tick, (events.get(n.tick) ?? 0) + 1);
    events.set(n.end_tick, (events.get(n.end_tick) ?? 0) - 1);
    if (n.tick % ppq) {
      off++;
      if (n.end_tick > Math.ceil(n.tick / ppq) * ppq) cross++;
    }
  }
  let active = 0, peak = 0;
  for (const tick of [...events.keys()].sort((a, b) => a - b)) {
    active += events.get(tick)!;
    peak = Math.max(peak, active);
  }
  return {
    file: basename(file), sha256, bpm: +facts.bpm.toFixed(2),
    meters: [...new Set(midi.meter_map.map(m => m.numerator + '/' + m.denominator))],
    bars: facts.harmony.length, notes: notes.length,
    pitch: range(notes.map(n => n.pitch)), velocity: range(notes.map(n => n.velocity)),
    peak, attacksPerQuarter: +(notes.length * ppq / end).toFixed(2),
    off: percent(off), cross: percent(cross),
    triad: percent(facts.harmony.filter(b => b.candidate !== 'N').length, facts.harmony.length),
    arc, lilypond: bytes.toString('latin1').match(/GNU LilyPond [\d.]+/)?.[0],
    copyright: midi.meta_text.filter(m => m.type === 2).map(m => m.text),
  };
}

for (const file of process.argv.slice(2)) console.log(JSON.stringify(summarize(file)));
