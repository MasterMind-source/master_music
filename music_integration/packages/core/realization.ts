import { checkPath } from './voice-path.js';
import { IntegrationError, type Note, type SessionSummary } from './contracts.js';
import { analyzeFormAudit, type FormAuditResult } from './analysis.js';
import { compareLines, interactionCounts, sketchNotes, type Sketch, type Turn } from './motif-comparison.js';

type Passage = {
  name: string; start_bar: number; end_bar: number;
  lead_track_id: string; companion_track_id?: string; entry_beat?: number; check_turn?: boolean;
};

const difference = (a: number, b: number) => Number((a-b).toFixed(3));

type Movement = { handoff:boolean; active_layers_delta:number; attacks_per_beat_delta:number; collective_rest_delta:number };

function checkTurn(plan: Turn | undefined, change: Movement | undefined) {
  if (!plan) return {status:'undeclared'};
  if (!change) return {status:'insufficient_evidence'};
  const direction = (n:number) => n > 0 ? 'increase' : n < 0 ? 'decrease' : 'unchanged';
  const observed = {layers:direction(change.active_layers_delta),attacks:direction(change.attacks_per_beat_delta),
    rest:direction(change.collective_rest_delta),handoff:change.handoff};
  const differences = (Object.keys(plan) as (keyof Turn)[]).filter(key=>plan[key]!==observed[key]);
  return {status:'compared',planned:plan,observed,differences};
}

// Prefixes are anchored by the caller, never by searching the score for a best match.
function match(reference: Note[], passage: Note[]) {
  const target = passage.slice(0, reference.length);
  if (target.length < reference.length)
    return { status:'insufficient_attacks', expected:reference.length, observed:target.length };
  const result = compareLines(reference, target);
  if (result.status !== 'compared') return { status:result.status };
  return { status:result.status, onset:target[0]!.start, shift:result.first_pitch_shift,
    intervals:result.intervals, contour:result.contour, rhythm:result.rhythm, durations:result.durations };
}

// Both callers use the section flow from the same live MIDI snapshot.
export function reviewCoverage(summary:SessionSummary, sketch:Sketch, audit:FormAuditResult) {
  const path_check=sketch.arc && checkPath(sketch.arc,audit.section_flow);
  const empty_planned_bars=(path_check?.comparisons ?? []).flatMap(({planned,observed},i)=>
    planned.active && !observed.active ? [audit.section_flow[i]!.start_bar] : []);
  let last_release:number|null=null;
  for (const track of summary.tracks) if (track.kind==='midi') for (const note of track.notes ?? [])
    last_release=Math.max(last_release ?? 0,note.start+note.length);
  const coverage={
    status:!path_check ? 'undeclared' : empty_planned_bars.length ? 'missing_activity'
      : path_check.status==='complete' ? 'covered' : path_check.status,
    remaining_sections:path_check?.remaining?.length,
    sustained_only_bars:audit.section_flow.filter(s=>s.voices.length && !s.attacks_per_beat).map(s=>s.start_bar),
    empty_planned_bars,last_release,after_sections:audit.midi_after_sections,
  };
  return {origin_ref:sketch.origin_ref,path_check,coverage};
}

export function reviewRealization(summary: SessionSummary, sketch: Sketch, passages: Passage[], existingAudit?:FormAuditResult) {
  if (!passages?.length || passages.length > 32)
    throw new IntegrationError('invalid_input','realization_sections_required');
  const tracks = new Map(summary.tracks.filter(t=>t.kind === 'midi').map(t=>[t.track_id,t.notes ?? []]));
  for (const [i,s] of passages.entries()) {
    if (!tracks.has(s.lead_track_id) || s.companion_track_id !== undefined &&
        (!tracks.has(s.companion_track_id) || s.companion_track_id === s.lead_track_id))
      throw new IntegrationError('invalid_input','realization_track_missing_or_ambiguous');
    if (s.end_bar <= s.start_bar || i && s.start_bar < passages[i-1]!.end_bar)
      throw new IntegrationError('invalid_input','realization_sections_out_of_order');
  }
  const audit = existingAudit ?? analyzeFormAudit(summary,{sections:passages});
  const original = sketchNotes(sketch);
  const next = sketch.continuation && sketchNotes(sketch.continuation);
  const backing = sketch.companion && sketchNotes(sketch.companion);
  const entries = passages.map((s,i)=>{
    const {start_beat,end_beat} = audit.per_section[i]!.texture;
    const from = s.entry_beat ?? start_beat;
    if (from < start_beat || from >= end_beat)
      throw new IntegrationError('invalid_input','entry_outside_section');
    const events = (id:string) => tracks.get(id)!.filter(n=>n.start>=from && n.start<end_beat)
      .sort((a,b)=>a.start-b.start);
    return {from, line:events(s.lead_track_id), partner:s.companion_track_id && events(s.companion_track_id)};
  });
  const sections = passages.map((s,i)=>{
    const {line,partner,from} = entries[i]!;
    const focus = line.slice(0,original.length);
    const following = line.slice(original.length);
    const theme = match(original,line);
    const flow = audit.section_flow[i]!;
    const prior = audit.section_flow[i-1];
    const previous = entries[i-1]?.line;
    const change = prior && previous?.length && line.length ? {
      from_bar:prior.start_bar, adjacent:prior.end_bar === s.start_bar,
      handoff:s.lead_track_id !== passages[i-1]!.lead_track_id,
      opening_vs_previous:previous.length >= original.length
        ? match(previous.slice(0,original.length),line) : {status:'insufficient_attacks'},
      occupancy_change:flow.occupancy_change,
      active_layers_delta:difference(flow.mean_active_tracks,prior.mean_active_tracks),
      attacks_per_beat_delta:difference(flow.attacks_per_beat,prior.attacks_per_beat),
      collective_rest_delta:difference(flow.collective_rest,prior.collective_rest),
    } : undefined;
    // Compare the same relative window, stopping before the following phrase.
    // Count actual simultaneous notes as a single accompanying attack.
    let companion;
    if (partner && backing && theme.status==='compared') {
      const plannedEnd = Math.max(original.at(-1)!.start+original.at(-1)!.length,
        backing.at(-1)!.start+backing.at(-1)!.length);
      const until = Math.min(from+plannedEnd,following[0]?.start ?? Infinity,audit.per_section[i]!.texture.end_beat);
      const onsetWindow = partner.filter(n=>n.start<until);
      companion = {track_id:s.companion_track_id, from, until,
        window_shortened:until < from+plannedEnd-1e-6,
        planned:interactionCounts(original,backing.filter(n=>n.start+from<until)), actual:interactionCounts(focus,onsetWindow)};
    }
    return { name:s.name, start_bar:s.start_bar, end_bar:s.end_bar, lead_track_id:s.lead_track_id,
      entry_shift:line.length ? difference(line[0]!.start-from,original[0]!.start) : undefined,
      turn_check:s.check_turn ? checkTurn(sketch.turn,change) : undefined,
      theme, continuation:next && match(next,line), following_vs_theme:match(original,following),
      following_vs_continuation:next && match(next,following), companion,
      mean_active_tracks:flow.mean_active_tracks, attacks_per_beat:flow.attacks_per_beat,
      collective_rest:flow.collective_rest, change };
  });
  const {path_check,coverage}=reviewCoverage(summary,sketch,audit);
  // Only the declared final lead is a valid anchor. Never search for a good cadence match.
  const ending=sketch.arrival && sketchNotes(sketch.arrival);
  const arrival=ending && (path_check?.status==='complete'
    ? match(ending,entries.at(-1)!.line.slice(-ending.length)) : {status:'unlocated'});
  return {session_id:summary.session_id,revision:summary.revision,advisory_only:true,
    origin_ref:sketch.origin_ref,path_check,coverage,arrival,
    evidence_layer:'midi',sketch_name:sketch.name,planned_turn:sketch.turn,sections};
}
