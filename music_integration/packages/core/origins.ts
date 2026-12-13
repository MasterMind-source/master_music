import { compareMotion, motionOf, type Gesture } from './formation.js';
import { describePath, type VoicePath } from './voice-path.js';
import { IntegrationError } from './contracts.js';
import { compareLines, sketchNotes, compareSketches, type Sketch, type Turn } from './motif-comparison.js';

// These offsets have no MIDI key, time signature, meter grid or instrumentation.
// Null is an explicit rest. All voices use the same local pitch and time units.
type Line = [number | null, number][];
export type Origin = {
  gesture_ref?:string; gesture?:Gesture;
  source_ref?:string; arrival?:Line; palette?:string[];
  arc?:VoicePath; name:string; idea?:string; color?:string; turn?:Turn;
  theme:Line; continuation:Line; companion:Line;
};

function expand(events:Line, root:number, unit:number) {
  const pitches:number[]=[], starts:number[]=[], lengths:number[]=[];
  let time=0;
  for (const [offset,span] of events) {
    if (offset !== null) {
      pitches.push(root+offset);
      starts.push(time*unit);
      lengths.push(span*unit);
    }
    time+=span;
  }
  return {pitches,starts,lengths};
}

function lines(o:Origin, root:number, unit:number):Sketch {
  return {name:o.name,turn:o.turn,arc:o.arc,palette:o.palette,arrival:o.arrival && expand(o.arrival,root,unit),...expand(o.theme,root,unit),
    continuation:expand(o.continuation,root,unit),companion:expand(o.companion,root,unit)};
}

function bounds(s:Sketch) {
  const offsets=[...s.pitches,...s.continuation!.pitches,...s.companion!.pitches,...(s.arrival?.pitches ?? [])];
  return [Math.max(0,-Math.min(...offsets)), Math.min(127,127-Math.max(...offsets))] as const;
}

export function placeOrigin(origin:Origin, root:number, unit:number) {
  const [lo,hi]=bounds(lines(origin,0,1));
  if (root<lo || root>hi) throw new IntegrationError('invalid_input','origin_out_of_range',false,'use_root_pitch_range');
  const sketch=lines(origin,root,unit);
  for (const line of [sketch,sketch.continuation!,sketch.companion!,sketch.arrival]) {
    if (!line) continue;
    if (line.starts.at(-1)! + line.lengths.at(-1)! > 1024)
      throw new IntegrationError('invalid_input','origin_time_out_of_range');
  }
  return sketch;
}

function prefix(a:number[],b:number[]) {
  let count=0;
  while(count<Math.min(a.length,b.length) && Math.abs(a[count]!-b[count]!)<1e-6) count++;
  return count;
}

function steps(starts:number[]) {
  const first=starts[1]!-starts[0]!;
  return starts.slice(1).map((t,i)=>(t-starts[i]!)/first);
}

function span(events:Line) {
  return events.reduce((sum,[,units])=>sum+units,0);
}

// Longest common run of directed intervals. Report the first tie, never rank ideas.
function developmentLink(source:NonNullable<Sketch['companion']>, target:NonNullable<Sketch['continuation']>) {
  const a=sketchNotes(source), b=sketchNotes(target);
  let intervals=0, from=0, into=0;
  // Scan backwards so the previous row still holds the suffix lengths at i+1.
  const suffix=Array<number>(b.length).fill(0);
  for (let i=a.length-2;i>=0;i--) {
    for (let j=0;j<b.length-1;j++) {
      const same=a[i+1]!.pitch-a[i]!.pitch===b[j+1]!.pitch-b[j]!.pitch;
      const n=suffix[j]=same ? 1+suffix[j+1]! : 0;
      if (n>intervals || (n===intervals && i<from)) {
        intervals=n; from=i; into=j;
      }
    }
  }
  if (!intervals) return null;
  const match=compareLines(a.slice(from,from+intervals+1),b.slice(into,into+intervals+1));
  return {from,into,intervals,transpose:b[into]!.pitch-a[from]!.pitch,
    rhythm:intervals>1 ? match.rhythm : null};
}

export function verifyChoice(origin:Origin, intervals?:number[]) {
  if (!intervals) return 'undeclared';
  const {pitches}=expand(origin.theme,0,1);
  if (intervals.length!==pitches.length-1 || intervals.some((v,i)=>pitches[i+1]!-pitches[i]!==v))
    throw new IntegrationError('invalid_input','choice_intervals_mismatch',false,'check_origin_ref_and_full_theme_intervals');
  return 'matched';
}

export function compareOrigins(origins:Origin[]) {
  const sketches=origins.map(o=>lines(o,0,1));
  const comparison=compareSketches(sketches);
  const movements=origins.map(o=>motionOf(o));
  const profiles=comparison.profiles.map((p,i)=>{
    const o=origins[i]!, sketch=sketches[i]!;
    const root_pitch_range=bounds(sketch);
    if (root_pitch_range[0]>root_pitch_range[1])
      throw new IntegrationError('invalid_input','origin_span_exceeds_midi');
    // Include trailing rests in phrase proportions. Relative timing is not loudness.
    const theme=span(o.theme), follow=span(o.continuation);
    return {motion:movements[i]!.motion,
      gesture_check:o.gesture && compareMotion(motionOf(o.gesture,true),movements[i]!),
      path:o.arc && describePath(o.arc),name:o.name,idea:o.idea,color:o.color,turn:o.turn,root_pitch_range,
      intervals:p.intervals, entry_units:p.onset, theme_units:theme, continuation_units:follow,
      arrival_links:sketch.arrival && {
        theme:developmentLink(sketch,sketch.arrival),
        continuation:developmentLink(sketch.continuation!,sketch.arrival),
        companion:developmentLink(sketch.companion!,sketch.arrival)},
      development:p.development, interaction:p.interaction,
      development_links:{theme:developmentLink(sketch,sketch.continuation!),
        companion:developmentLink(sketch.companion!,sketch.continuation!)},
      attack_rate_ratio:Number((sketch.continuation!.pitches.length*theme/(p.attacks*follow)).toFixed(3))};
  });
  const pairs=comparison.pairs.map(pair=>{
    const a=profiles[pair.left]!,b=profiles[pair.right]!;
    const same_turn=a.turn && b.turn ? (['layers','attacks','rest','handoff'] as const)
      .every(key=>a.turn![key]===b.turn![key]) : undefined;
    return {left:a.name,right:b.name, contour:pair.contour, rhythm:pair.rhythm,
      shared_opening_intervals:prefix(a.intervals,b.intervals),
      shared_opening_steps:prefix(steps(sketches[pair.left]!.starts),steps(sketches[pair.right]!.starts)),
      same_interaction_counts:JSON.stringify(a.interaction)===JSON.stringify(b.interaction),
      movement:compareMotion(movements[pair.left]!,movements[pair.right]!),
      same_path:a.path && b.path ? JSON.stringify(a.path)===JSON.stringify(b.path) : undefined,
      palette_overlap:pair.palette_overlap,same_turn};
  });
  return {profiles,pairs,advisory_only:true};
}

// A whitelist is intentional. Pair names, authored prose and original indices
// must not cross into an independent reading, even if profiles grow new fields.
export function independentCard(origin:Origin, profile:ReturnType<typeof compareOrigins>['profiles'][number], origin_ref:string) {
  const {theme,companion,continuation,turn}=origin;
  const {root_pitch_range,intervals,interaction,development_links,attack_rate_ratio}=profile;
  return {origin_ref,gesture_ref:origin.gesture_ref,gesture_check:profile.gesture_check,motion:profile.motion,
    source_ref:origin.source_ref,arrival:origin.arrival,arrival_links:profile.arrival_links,
    arc:origin.arc,path:profile.path,theme,companion,continuation,turn,root_pitch_range,intervals,
    interaction,development_links,attack_rate_ratio};
}
