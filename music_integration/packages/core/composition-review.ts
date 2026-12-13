type Pair = {left:number; right:number; contour:number; rhythm:number; intervals:number; palette_overlap?:number};
type Section = {start_bar:number; end_bar:number; occupancy_change:number|null; attacks_per_beat:number};
export function compositionReview(body: Record<string, unknown>) {
  const sketch = body.sketch_review as {pairs?:Pair[]; profiles?:{development?:Pair}[]}|undefined;
  if (Array.isArray(sketch?.pairs)) {
    const related = sketch.pairs.filter(p => p.rhythm === 1 && (p.contour === 1 || p.intervals === 1));
    const shared = sketch.pairs.filter(p=>p.palette_overlap === 1);
    const unchanged = Array.isArray(sketch.profiles) ? sketch.profiles.flatMap((p,i)=>{
      const d=p?.development;
      return d?.intervals===1 && d.rhythm===1 ? [i] : [];
    }) : [];
    return {advisory_only:true, unchanged_interval_and_rhythm:unchanged,
      focus:unchanged.length ? "check_intended_restatement_or_develop" : related.length ? "reconsider_shared_gesture" :
      shared.length ? "justify_shared_instrumentation" : "choose_by_development_and_articulation",
      related_pairs:related.map(p=>[p.left,p.right]), same_palette:shared.map(p=>[p.left,p.right])};
  }
  if (!Array.isArray(body.section_flow) || body.section_flow.length<2) return;
  const flow = body.section_flow as Section[];
  const transitions = flow.slice(1).flatMap((s,i)=>{
    const prior=flow[i]!;
    if (typeof s?.occupancy_change !== "number" || !Number.isFinite(s.occupancy_change) ||
        !Number.isFinite(s.attacks_per_beat) || !Number.isFinite(prior?.attacks_per_beat) ||
        !Number.isFinite(s.start_bar) || prior.end_bar !== s.start_bar) return [];
    return [{bar:s.start_bar, occupancy_change:s.occupancy_change,
      attack_change:Math.abs(s.attacks_per_beat-prior.attacks_per_beat)}];
  });
  if (!transitions.length) return;
  const abrupt = Array.isArray(body.diagnostic_flags) ? body.diagnostic_flags.flatMap(f=>
    f?.code==="abrupt_section_boundary" && Array.isArray(f.boundary_bars)
      ? f.boundary_bars.filter((bar:unknown)=>transitions.some(t=>t.bar===bar)) : []) : [];
  // Surface the smallest change in voice occupancy, without deciding whether a contrast was intended.
  const leastMotion=transitions.reduce((a,b)=>a.occupancy_change<=b.occupancy_change?a:b);
  return {advisory_only:true, focus:abrupt.length ? "verify_cut_or_connect_phrases" : "compare_with_intended_turn_or_continuity",
    check_cuts:abrupt, boundary:leastMotion.bar, occupancy_change:leastMotion.occupancy_change,
    attack_change:Number(leastMotion.attack_change.toFixed(3))};
}
