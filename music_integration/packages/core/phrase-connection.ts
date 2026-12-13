import { IntegrationError, type Note, type Timeline } from './contracts.js';
import { beatSeconds, barAt, secondsBeat } from './transport.js';

function median(values: number[]) {
  const sorted = [...values].sort((a,b) => a-b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted[mid]! + sorted[sorted.length - 1 - mid]!) / 2 : 0;
}

// One legato intent, shared by the read-only diagnosis and the explicit revision.
// Never infer a melody from simultaneous voices. The rests are part of the score.
export function phraseConnection(source: readonly Note[], timeline: Timeline, breathAfter: readonly number[] = []) {
  const notes = [...source].sort((a,b) => a.start - b.start);
  const isOnset = (beat: number, start: number) => Math.abs(beat - start) <= 1 / 1920;
  if (breathAfter.some(beat => notes.filter(n => isOnset(beat, n.start)).length !== 1))
    throw new IntegrationError('invalid_input', 'breath_requires_one_selected_onset');
  const changes: {start:number; pitch:number; before:number; after:number; gap_ms:number; across_bar:boolean}[] = [];
  const ambiguous = notes.some((n,i) => i && (n.start < notes[i-1]!.start + notes[i-1]!.length - 1e-6 ||
    (n.channel ?? 0) !== (notes[i-1]!.channel ?? 0)));
  if (ambiguous || notes.some(n => n.channel === 9) || notes.length < 2)
    return {notes, changes, evidence:{status: ambiguous ? 'overlap_or_channels' : 'unsupported_or_sparse', eligible:0}};
  const starts = notes.map(n => beatSeconds(timeline,n.start));
  const steps = starts.slice(1).map((t,i) => t - starts[i]!);
  const gaps: number[] = [];
  let across = 0;
  for (const [i, step] of steps.entries()) {
    const n = notes[i]!, next = notes[i+1]!;
    const gap = starts[i+1]! - beatSeconds(timeline,n.start+n.length);
    const localStep = median(steps.slice(Math.max(0,i-3),i+4));
    // Keep detached attacks, conspicuous rests and the space before a repeated pitch.
    if (step > 1.8 * localStep || gap > 0.5 * localStep || gap > 0.75) continue;
    const ms = Math.round(1000 * Math.max(0,gap));
    gaps.push(ms);
    const across_bar = barAt(timeline,n.start) !== barAt(timeline,next.start);
    if (across_bar) across++;
    if (gap > 0.45 * step || n.pitch === next.pitch ||
        breathAfter.some(beat => isOnset(beat, n.start))) continue;
    // Retain a short separation relative to pulse and melodic distance. Absolute target
    // prevents a second application gradually erasing the remaining articulation.
    const release = Math.min(0.045, step * 0.08, localStep * (0.03 + Math.abs(next.pitch-n.pitch) * 0.004));
    const length = secondsBeat(timeline, starts[i+1]! - release) - n.start;
    if (length <= n.length + 0.002 || length > next.start-n.start) continue;
    changes.push({start:n.start,pitch:n.pitch,before:n.length,after:length,gap_ms:ms,across_bar});
    notes[i] = {...n, length};
  }
  const evidence = { status:'measured', adjacent:gaps.length, across_bar:across, eligible:changes.length,
    median_gap_ms:gaps.length ? median(gaps) : null,
    examples:changes.slice(0,3).map(({start,gap_ms,across_bar})=>({start,gap_ms,across_bar})) };
  return {notes, changes, evidence};
}
