import type { VoicePath } from './voice-path.js';

type Events = [number|null, number][];
export type Gesture = {theme:Events; companion:Events; arc?:VoicePath};

// One shared clock preserves relative entry offsets, including leading rests.
// A gesture encodes direction directly. Pitched proposals encode relative semitones.
function readLine(events:Events, directional:boolean) {
  const attacks:{start:number; end:number}[]=[], contour:number[]=[];
  let previous:number|undefined, time=0;
  for (const [value,length] of events) {
    if (value!==null) {
      if (previous!==undefined) contour.push(directional ? value : Math.sign(value-previous));
      previous=value;
      attacks.push({start:time,end:time+length});
    }
    time+=length;
  }
  return {attacks,contour,time};
}

const rounded=(n:number)=>Number(n.toFixed(6));

// A multiset of presence histories distinguishes return from replacement even
// when both paths have identical numbers of entrances and departures.
function form(arc:VoicePath) {
  const voices=new Map<number,number[]>();
  const spans=arc.map(([units,...ids],i)=>{
    for (const id of ids) {
      if (!voices.has(id)) voices.set(id,[]);
      voices.get(id)!.push(i);
    }
    return units!;
  });
  const duration=spans.reduce((a,b)=>a+b,0);
  return {proportions:spans.map(n=>rounded(n/duration)),
    history:[...voices.values()].map(indices=>indices.join(',')).sort()};
}

export function motionOf(material:Gesture, directional=false) {
  const a=readLine(material.theme,directional), b=readLine(material.companion,directional);
  const span=Math.max(a.time,b.time);
  const timing=(line:typeof a)=>line.attacks.map(({start,end})=>[rounded(start/span),rounded(end/span)]);
  const theme=timing(a), companion=timing(b);
  const order=new Map<number,string>();
  for (const [at] of theme) order.set(at!,'T');
  for (const [at] of companion) order.set(at!,order.has(at!)?'=':'C');
  const onset_order=[...order.keys()].sort((x,y)=>x-y).map(t=>order.get(t)).join('');
  let together=0;
  // Both voices are sequential, so pair intersections never double-count.
  for (const x of a.attacks) for (const y of b.attacks)
    together+=Math.max(0,Math.min(x.end,y.end)-Math.max(x.start,y.start));
  const occupied=(line:typeof a)=>line.attacks.reduce((sum,n)=>sum+n.end-n.start,0);
  const motion={onset_order,overlap:rounded(together/span),
    shared_rest:rounded(Math.max(0,1-(occupied(a)+occupied(b)-together)/span))};
  return {motion,theme,companion,themeContour:a.contour,companionContour:b.contour,
    form:material.arc && form(material.arc)};
}

type Motion = ReturnType<typeof motionOf>;
export function compareMotion(a:Motion,b:Motion) {
  const equal=(x:unknown,y:unknown)=>JSON.stringify(x)===JSON.stringify(y);
  return {theme_contour:equal(a.themeContour,b.themeContour),theme_timing:equal(a.theme,b.theme),
    companion_contour:equal(a.companionContour,b.companionContour),companion_timing:equal(a.companion,b.companion),
    same_onset_order:a.motion.onset_order===b.motion.onset_order,
    same_proportions:a.form && b.form && equal(a.form.proportions,b.form.proportions),
    same_cast_history:a.form && b.form && a.form.proportions.length===b.form.proportions.length &&
      equal(a.form.history,b.form.history)};
}
