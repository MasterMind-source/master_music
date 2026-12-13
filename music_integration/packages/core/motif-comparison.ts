import { IntegrationError, type Note, type SessionSummary } from './contracts.js';
import { barsToBeats, validateTimeline } from './time.js';

type MotifRange = { track_id: string; start_bar: number; end_bar: number };
const rounded = (x: number) => Math.round(x * 1000) / 1000;

// Sequence comparison also used in offline, isolated cohort analysis. No project history.
export function compareLines(left: Note[], right: Note[]) {
  const [a, b] = [left, right].map(notes => [...notes].sort((x, y) => x.start - y.start)) as [Note[], Note[]];
  if (Math.min(a.length, b.length) < 2) return { status: 'insufficient_attacks' };
  if ([a,b].some(line => line.some((n, i) => i && n.start < line[i-1]!.start + line[i-1]!.length - 1e-6)))
    return { status: 'overlapping_notes' };
  const shape = (line: Note[]) => {
    const span = line.at(-1)!.start - line[0]!.start;
    const intervals = line.slice(1).map((n, i) => n.pitch - line[i]!.pitch);
    return { intervals, contour: intervals.map(Math.sign),
      rhythm: line.slice(1).map((n, i) => rounded((n.start - line[i]!.start) / span)),
      durations: line.map(n => rounded(n.length / span)) };
  };
  const x = shape(a), y = shape(b);
  // Positional agreement, with unmatched tails in the denominator. Not a perceptual score.
  const agreement = (u: number[], v: number[]) =>
    rounded(u.filter((n, i) => n === v[i]).length / Math.max(u.length, v.length));
  return { status: 'compared', attacks: [a.length, b.length], first_beat: [a[0]!.start, b[0]!.start],
    first_pitch_shift: b[0]!.pitch - a[0]!.pitch, landing_shift: b.at(-1)!.pitch - a.at(-1)!.pitch,
    intervals: agreement(x.intervals,y.intervals), contour: agreement(x.contour,y.contour),
    rhythm: agreement(x.rhythm,y.rhythm), durations: agreement(x.durations,y.durations) };
}

export function compareMotifs(summary: SessionSummary, pair: [MotifRange, MotifRange]) {
  const timeline = validateTimeline(summary.timeline);
  const lines = pair.map(r => {
    const track = summary.tracks.find(t => t.track_id === r.track_id && t.kind === 'midi');
    if (!track || r.end_bar <= r.start_bar) throw new IntegrationError('invalid_input','invalid_motif_range');
    const start = barsToBeats(timeline, r.start_bar), end = barsToBeats(timeline, r.end_bar);
    return (track.notes ?? []).filter(n => n.start >= start && n.start < end);
  });
  return { ranges: pair, ...compareLines(lines[0]!, lines[1]!) };
}

// Uncommitted monophonic ideas. Pitch origins and tempo are deliberately irrelevant.
type SketchLine = { pitches:number[]; starts:number[]; lengths:number[] };
type Direction = 'increase' | 'decrease';
export type Turn = { layers?:Direction; attacks?:Direction; rest?:Direction; handoff?:boolean };
export type Sketch = SketchLine & { origin_ref?:string; arrival?:SketchLine; arc?:import('./voice-path.js').VoicePath; turn?:Turn; name?:string; palette?:string[]; continuation?:SketchLine; companion?:SketchLine };
export function sketchNotes({pitches,starts,lengths}: SketchLine) {
  if (pitches.length < 2 || pitches.length !== starts.length || starts.length !== lengths.length ||
      starts.some((s,i)=>i>0 && (s <= starts[i-1]! || s < starts[i-1]!+lengths[i-1]!-1e-6)))
    throw new IntegrationError('invalid_input','sketch_requires_aligned_monophonic_arrays');
  return pitches.map((pitch,i)=>({pitch,start:starts[i]!,length:lengths[i]!,velocity:1}));
}

// The same onset convention applies to both the proposal and the score.
// Chords count once. An entry beyond the last release is not an internal rest.
export function interactionCounts(notes: Note[], companion: Note[]) {
  const span = notes.at(-1)!.start + notes.at(-1)!.length;
  const counts = { simultaneous: 0, under_sustain: 0, in_gaps: 0, after_release: 0 };
  for (const start of new Set(companion.map(n => n.start))) {
    if (notes.some(n => Math.abs(n.start - start) < 1e-6)) counts.simultaneous++;
    else if (start >= span) counts.after_release++;
    else if (notes.some(n => n.start < start && start < n.start + n.length)) counts.under_sustain++;
    else counts.in_gaps++;
  }
  return counts;
}

export function compareSketches(sketches: Sketch[]) {
  const lines = sketches.map(sketchNotes);
  const profiles = lines.map((notes,index)=>{
    const next = sketches[index]!.continuation;
    const pitches=notes.map(n=>n.pitch);
    const peak=Math.max(...pitches);
    const span=notes.at(-1)!.start+notes.at(-1)!.length;
    const companion = sketches[index]!.companion;
    const interaction = companion && interactionCounts(notes, sketchNotes(companion));
    return { ...(interaction ? {interaction} : {}), ...(next ? {development:compareLines(notes,sketchNotes(next))} : {}), attacks:notes.length, onset:notes[0]!.start, span,
      range:peak-Math.min(...pitches), first_peak_fraction:rounded(notes[pitches.indexOf(peak)]!.start/span),
      intervals:pitches.slice(1).map((p,i)=>p-pitches[i]!),
      rest_fraction:rounded(1-notes.reduce((a,n)=>a+n.length,0)/span) };
  });
  const pairs=lines.flatMap((a,i)=>lines.slice(i+1).map((b,j)=>{
    const right=i+j+1;
    const leftIds=sketches[i]!.palette, rightIds=sketches[right]!.palette;
    const union=new Set([...(leftIds ?? []),...(rightIds ?? [])]);
    // Labels are opaque declarations, not proof of availability or acoustic similarity.
    const shared=[...union].filter(id=>leftIds?.includes(id) && rightIds?.includes(id));
    return {left:i,right,...compareLines(a,b),
      ...(leftIds?.length && rightIds?.length ? {shared_labels:shared, palette_overlap:rounded(shared.length/union.size)} : {})};
  }));
  return { source:'uncommitted_sketch', profiles, pairs };
}
