import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { MusicService } from '../packages/mcp-server/tools.js';

const a={arc:[[2,1,2],[1,1]],name:'A',idea:'grow out of silence',color:'brief responses',turn:{layers:'increase'},
  theme:[[null,1],[0,2],[3,1],[7,2],[5,1]],continuation:[[7,1],[5,1],[3,2]],companion:[[-5,1],[null,2],[-7,2]]};
const b={...a,name:'B',theme:[[1,4],[4,2],[8,1],[10,2]]};
test('read-only origins distinguish shared starts from different endings and map only the selected material',async t=>{
  const workspace=await fs.mkdtemp(path.resolve('.tmp-origins-'));
  const service=new MusicService({workspace,binary:process.env.HME_BINARY ?? path.resolve(import.meta.dirname,'../../music_engine/target/release/music-engine'),
    backend:'dummy',engineKind:'lite'});
  t.after(async()=>{try{await service.close();}finally{await fs.rm(workspace,{recursive:true,force:true});}});
  await service.start();
  const create=()=>service.invoke('music_project',{action:'create',name:'Study'});
  await create();
  const summary=()=>service.invoke('music_inspect',{view:'summary'});
  const before=await summary();
  const analyze=(args:Record<string,unknown>)=>service.invoke('music_analyze',args);
  const {origin_review:r}=await analyze({mode:'origins',origins:[a,b]});
  assert.equal(r.pairs[0].shared_opening_intervals,2);
  assert.equal(r.pairs[0].shared_opening_steps,2);
  assert.equal(r.pairs[0].same_turn,true);
  assert.equal(r.profiles[0].interaction.in_gaps,1);
  const swapped=(await analyze({mode:'origins',origins:[b,a]})).origin_review;
  assert.equal(swapped.profiles[1].origin_ref,r.profiles[0].origin_ref);
  assert.equal(swapped.profiles[0].origin_ref,r.profiles[1].origin_ref);
  assert.deepEqual(swapped.independent,[...r.independent].reverse());
  assert.equal(r.independent[0].origin_ref,r.profiles[0].origin_ref);
  assert.deepEqual(r.independent[0].theme,a.theme);
  for(const card of r.independent) for(const field of ['name','idea','color','index'])
    assert.ok(!(field in card));
  const args={mode:'place',origin_ref:r.profiles[0].origin_ref,root_pitch:54,unit_beats:.5,choice_reason:'Keep the delayed entry.'};
  const {placement:p}=await analyze(args);
  assert.deepEqual(p.sketch.arc,a.arc);
  assert.equal(r.independent[0].path[1].left,1);
  await assert.rejects(analyze({mode:'origins',origins:[a,{...b,arc:[[2,3,3]]}]}));
  await assert.rejects(analyze({mode:'origins',origins:[a,{...b,arc:[[0,2]]}]}));
  assert.deepEqual(p.sketch.pitches,[54,57,61,59]);
  assert.deepEqual(p.sketch.starts,[.5,1.5,2,3]);
  assert.deepEqual(p.sketch.continuation.pitches,[61,59,57]);
  assert.deepEqual(p.sketch.companion.lengths,[.5,1]);
  assert.equal(p.sketch_ref,(await analyze(args)).placement.sketch_ref);
  await assert.rejects(analyze({...args,root_pitch:121}),{code:'origin_out_of_range'});
  await assert.rejects(analyze({...args,root_pitch:4}),{code:'origin_out_of_range'});
  await assert.rejects(analyze({mode:'origins',origins:[a,{...b,theme:[[0,1],[null,2]]}]}));
  await assert.rejects(analyze({mode:'origins',origins:[a,{...b,theme:[[0,0],[3,2]]}]}));
  await assert.rejects(analyze({...args,choice_reason:undefined}));
  const after=await summary();
  assert.equal(after.revision,before.revision);
  assert.deepEqual(after.edit_history,before.edit_history);
  assert.equal(after.tracks.length,0);
  const {track_id}=await service.invoke('music_arrange',{action:'create_track',kind:'midi',name:'Part'});
  await assert.rejects(analyze({...args,expected_revision:before.revision}),{code:'stale_expected_revision'});
  await service.invoke('music_arrange',{action:'edit_midi',track_id,notes:p.sketch.pitches.map((pitch:number,i:number)=>({
    pitch,velocity:74,start:p.sketch.starts[i],length:p.sketch.lengths[i]}))});
  const {realization_review:review}=await analyze({mode:'realization',sketch_ref:p.sketch_ref,sections:[
    {name:'first',start_bar:0,end_bar:1,lead_track_id:track_id}]});
  assert.equal(review.sections[0].theme.intervals,1);
  assert.equal(review.sections[0].theme.rhythm,1);
  await service.invoke('music_project',{action:'close'});
  await create();
  await assert.rejects(analyze(args),{code:'origin_ref_unavailable'});
});

test('continuation can draw a displaced, transposed cell from the companion', async()=>{
  const {compareOrigins}=await import('../packages/core/origins.js');
  const source={name:'line',idea:'thread',color:'clear',
    theme:[[0,1],[5,1],[10,1]], companion:[[2,1],[0,1],[3,2],[2,1]],
    continuation:[[9,1],[10,2],[13,4],[12,1]]} satisfies import('../packages/core/origins.js').Origin;
  const links=compareOrigins([source,{...source,name:'other'}]).profiles[0]!.development_links;
  assert.equal(links.theme,null);
  assert.deepEqual(links.companion,{from:1,into:1,intervals:2,transpose:10,rhythm:1});
});

test('untitled material retains identity without requiring a story or palette', async t=>{
  const workspace=await fs.mkdtemp(path.resolve('.tmp-unnamed-'));
  const service=new MusicService({workspace,binary:process.env.HME_BINARY ?? path.resolve(import.meta.dirname,'../../music_engine/target/release/music-engine'),
    backend:'dummy',engineKind:'lite'});
  t.after(async()=>{try{await service.close();}finally{await fs.rm(workspace,{recursive:true,force:true});}});
  await service.start();
  await service.invoke('music_project',{action:'create',name:'Untitled'});
  const raw=[a,b].map(({theme,companion,continuation,arc})=>({theme,companion,continuation,arc}));
  const review=async (origins:unknown[])=>(await service.invoke('music_analyze',{mode:'origins',origins})).origin_review;
  await assert.rejects(service.invoke('music_analyze',{mode:'origins'}),{code:'origins_required'});
  const first=await review(raw), second=await review([...raw].reverse());
  assert.deepEqual(first.independent,[...second.independent].reverse());
  assert.notEqual(first.pairs[0].left,first.pairs[0].right);
  assert.equal(first.profiles[0].idea,undefined);
  await assert.rejects(review([raw[0],raw[0]]));
});

test('development preserves source and checks the full choice before placing and reviewing',async t=>{
  const workspace=await fs.mkdtemp(path.resolve('.tmp-development-'));
  const s=new MusicService({workspace,binary:process.env.HME_BINARY ?? path.resolve(import.meta.dirname,'../../music_engine/target/release/music-engine'),
    backend:'dummy',engineKind:'lite'});
  t.after(async()=>{try{await s.close();}finally{await fs.rm(workspace,{recursive:true,force:true});}});
  await s.start();
  await s.invoke('music_project',{action:'create',name:'Study'});
  const analyze=(args:Record<string,unknown>)=>s.invoke('music_analyze',args);
  const raw=await analyze({mode:'origins',origins:[
    {...a,theme:[[0,1],[3,1],[5,1],[2,1],[7,1]]},
    {...b,theme:[[0,1],[3,1],[5,1],[8,1],[7,1]]}]});
  const [x,y]=raw.origin_review.independent;
  const proposal={origin_ref:x.origin_ref,root_pitch:55,unit_beats:.5,choice_reason:'arc',choice_intervals:y.intervals,mode:'place'};
  await assert.rejects(analyze(proposal),{code:'choice_intervals_mismatch'});
  const d={origin_ref:x.origin_ref,arrival:[[10,1],[null,2],[13,2]],arc:[[2,1,2],[1,2]],palette:['reed']};
  const e={...d,origin_ref:y.origin_ref,arc:[[4,4,3],[2,4]],palette:['bow']};
  const develop=async (developments:unknown[])=>(await analyze({mode:'develop',developments})).origin_review;
  const r=await develop([d,e]);
  assert.deepEqual(r.independent,[...(await develop([e,d])).independent].reverse());
  assert.equal(r.independent[1].source_ref,y.origin_ref);
  assert.equal(r.independent[0].arrival_links.theme.intervals,1);
  assert.equal(r.pairs[0].same_path,true);
  assert.equal(r.pairs[0].palette_overlap,0);
  assert.deepEqual(r.contrasts,[{left_ref:r.independent[0].origin_ref,right_ref:r.independent[1].origin_ref,same_path:true,palette_overlap:0,movement:r.pairs[0].movement}]);
  assert.ok(!JSON.stringify(r.independent).includes('reed'));
  await assert.rejects(develop([d,d]));
  await assert.rejects(develop([d,{...e,arrival:[[null,1],[1,2]]}]));
  await assert.rejects(develop([d,{...e,origin_ref:'absent'}]));
  const origin_ref=r.independent[1].origin_ref;
  await assert.rejects(analyze({...proposal,origin_ref,root_pitch:115}),{code:'origin_out_of_range'});
  const {placement:p}=await analyze({...proposal,origin_ref});
  assert.equal(p.choice_check,'matched');
  assert.deepEqual(p.sketch.arrival.pitches,[65,68]);
  const {track_id}=await s.invoke('music_arrange',{action:'create_track',kind:'midi',name:'part'});
  await s.invoke('music_arrange',{action:'edit_midi',track_id,notes:[{pitch:65,length:.5,velocity:64,start:4},{pitch:68,length:1,velocity:80,start:5.5}]});
  const {realization_review:review}=await analyze({mode:'realization',sketch_ref:p.sketch_ref,
    sections:[{name:'A',start_bar:0,end_bar:1,lead_track_id:track_id},{name:'B',start_bar:1,end_bar:2,lead_track_id:track_id}]});
  assert.equal(review.origin_ref,origin_ref);
  assert.equal(review.arrival.intervals,1);
  assert.deepEqual(review.coverage.empty_planned_bars,[0]);
  const audit={mode:'form_audit',sketch_ref:p.sketch_ref,sections:[{name:'A',start_bar:0,end_bar:1},{name:'B',start_bar:1,end_bar:2}]};
  const partial=(await analyze(audit)).realization_review;
  assert.deepEqual(partial.coverage,review.coverage);
  assert.equal(partial.arrival,undefined);
  const full=(await analyze({...audit,sections:audit.sections.map(x=>({...x,lead_track_id:track_id}))})).realization_review;
  assert.deepEqual(full.arrival,review.arrival);
  await assert.rejects(analyze({...audit,sketch_ref:'missing'}),{code:'sketch_ref_unavailable'});
});
