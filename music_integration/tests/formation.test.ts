import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {MusicService} from '../packages/mcp-server/tools.js';
import {compareOrigins, type Origin} from '../packages/core/origins.js';

const a:Origin={name:'a',theme:[[0,1],[3,1],[7,2]],companion:[[0,1],[null,1],[5,2]],
  continuation:[[0,1],[-2,2]],arc:[[4,1],[4,2],[4,1]]};
const b:Origin={...a,name:'b',theme:[[10,2],[13,2],[17,4]],companion:[[null,2],[3,2],[5,4]],
  arc:[[1,8],[1,9],[1,10]]};

test('equal counts and equal turnover can hide different entrances and returning parts',()=>{
  const pair=compareOrigins([a,b]).pairs[0]!;
  assert.equal(pair.same_interaction_counts,true);
  assert.equal(pair.same_path,true);
  assert.deepEqual(pair.movement,{theme_contour:true,theme_timing:true,companion_contour:true,companion_timing:false,
    same_onset_order:false,same_proportions:true,same_cast_history:false});
});

test('formation survives scaling and renaming and reports the changed dimensions independently',()=>{
  const copy:Origin={...b,companion:[[5,2],[null,2],[10,4]],arc:[[1,30],[1,10],[1,30]]};
  const review=compareOrigins([a,copy]);
  assert.ok(Object.values(review.pairs[0]!.movement).every(Boolean));
  assert.deepEqual(review.profiles[0]!.motion,{onset_order:'=T=',overlap:0.75,shared_rest:0});
  const shifted:Origin={...a,theme:[[null,1],[0,1],[-3,1],[-7,2]],companion:[[null,1],[1,1],[3,1]],arc:undefined};
  const changed=compareOrigins([a,shifted]);
  assert.equal(changed.pairs[0]!.movement.theme_contour,false);
  assert.equal(changed.pairs[0]!.movement.theme_timing,false);
  assert.equal(changed.pairs[0]!.movement.same_cast_history,undefined);
  assert.equal(changed.profiles[1]!.motion.shared_rest,.2);
});

test('anonymous gesture references compare the actual proposal and development without changing the project',async t=>{
  const workspace=await fs.mkdtemp(path.resolve('.tmp-formation-'));
  const s=new MusicService({workspace,binary:process.env.HME_BINARY ?? path.resolve(import.meta.dirname,'../../music_engine/target/release/music-engine'),
    backend:'dummy',engineKind:'lite'});
  t.after(async()=>{try{await s.close();}finally{await fs.rm(workspace,{recursive:true,force:true});}});
  await s.start();
  const create=()=>s.invoke('music_project',{action:'create',name:'Test'});
  await create();
  const inspect=()=>s.invoke('music_inspect',{view:'summary'});
  const before=await inspect();
  const analyze=(args:object)=>s.invoke('music_analyze',args);
  const first={theme:[[0,1],[1,1],[1,2]],companion:[[0,1],[null,1],[1,2]],arc:a.arc};
  const second={...first,companion:[[null,1],[0,1],[1,2]],arc:b.arc};
  const submit=async(gestures:unknown[])=>(await analyze({mode:'gestures',gestures})).origin_review;
  const source=await submit([first,second]);
  assert.deepEqual(source.gestures,[...(await submit([second,first])).gestures].reverse());
  assert.equal(source.contrasts[0].movement.same_onset_order,false);
  // A model sent alternating direction/span scalars instead of nested pairs.
  const flat=[first,second].map(g=>({...g,theme:g.theme.flat(),companion:g.companion.flat()}));
  assert.deepEqual((await submit(flat)).gestures,source.gestures);
  await assert.rejects(submit([first,{...second,theme:[0,2,1,1,0]}]));
  await assert.rejects(submit([first,{...second,theme:[0,2,1,null]}]));
  await assert.rejects(submit([first,{...second,theme:[[0,2],1,1]}]));
  const [x,y]=source.gestures;
  const origins=[{...a,gesture_ref:x.gesture_ref},{...b,gesture_ref:y.gesture_ref}];
  const result=(await analyze({mode:'origins',origins})).origin_review;
  assert.equal(result.independent[0].gesture_ref,x.gesture_ref);
  assert.ok(Object.values(result.independent[1].gesture_check).every(Boolean));
  const developments=result.independent.map((c:any)=>({origin_ref:c.origin_ref,arrival:[[0,1],[1,2]],arc:a.arc}));
  const developed=(await analyze({mode:'develop',developments})).origin_review;
  assert.equal(developed.independent[1].gesture_check.same_cast_history,false);
  assert.equal(developed.independent[0].gesture_check.same_cast_history,true);
  await assert.rejects(submit([first,{...second,theme:[[0,1],[4,2]]}]),{code:'gesture_direction_required'});
  await assert.rejects(submit([first,{...second,theme:[[null,1],[1,1],[1,2]]}]),{code:'gesture_direction_required'});
  await assert.rejects(analyze({mode:'gestures',gestures:[first,second],expected_revision:before.revision+1}),{code:'stale_expected_revision'});
  await assert.rejects(submit([first,{...second,theme:[[0,1],[null,2]]}]));
  await assert.rejects(analyze({mode:'origins',origins:[a,{...b,gesture_ref:'unknown'}]}),{code:'gesture_ref_unavailable'});
  await assert.rejects(analyze({mode:'place',gestures:[first,second]}),{code:'origin_mode_mismatch'});
  const after=await inspect();
  assert.equal(before.revision,after.revision);
  assert.deepEqual(before.edit_history,after.edit_history);
  await s.invoke('music_project',{action:'close'});await create();
  await assert.rejects(analyze({mode:'origins',origins}),{code:'gesture_ref_unavailable'});
});
