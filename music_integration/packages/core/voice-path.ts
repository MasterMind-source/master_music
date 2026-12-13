// Each row uses a local duration unit and opaque, distinct active voice IDs.
// Only changes in counts are comparable across planned IDs and project track IDs.
export type VoicePath = number[][];

type Region<T> = { span:number; active:T[] };
function describe<T>(regions:Region<T>[]) {
  return regions.map(({span,active},i)=>{
    const previous=regions[i-1]?.active;
    return {
      span_ratio:Number((span/regions[0]!.span).toFixed(4)),
      active:active.length,
      entered:previous ? active.filter(id=>!previous.includes(id)).length : null,
      left:previous ? previous.filter(id=>!active.includes(id)).length : null,
    };
  });
}

export function describePath(arc:VoicePath) {
  return describe(arc.map(([units,...active])=>({span:units!,active})));
}

type Flow = {start_bar:number;end_bar:number;voices:{track_id:string}[]};
export function checkPath(arc:VoicePath, flow:Flow[]) {
  const planned=describePath(arc);
  // A detached excerpt cannot be aligned by its position in the request.
  if (flow.length>arc.length || flow.some((s,i)=>s.start_bar!==(flow[i-1]?.end_bar ?? 0)))
    return {status:'unaligned' as const,planned};
  const actual=describe(flow.map(s=>({span:s.end_bar-s.start_bar,active:s.voices.map(v=>v.track_id)})));
  const comparisons=actual.map((observed,i)=>{
    const target=planned[i]!;
    const differences=(['span_ratio','active','entered','left'] as const).filter(k=>observed[k]!==target[k]);
    return {planned:target,observed,differences};
  });
  return {status:flow.length===arc.length?'complete' as const:'prefix' as const,comparisons,
    remaining:planned.slice(flow.length)};
}
