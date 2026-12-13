import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { MusicService } from '../packages/mcp-server/tools.js';

const theme = {pitches:[57,60,59],starts:[0,1,2],lengths:[.5,1,.5]};
const answer = {pitches:[62,61,59],starts:[0,.5,2],lengths:[.5,.75,1]};
const sketch = {...theme,turn:{layers:'increase' as const,handoff:false},name:'idea',continuation:answer,companion:{pitches:[41,45],starts:[.5,1.5],lengths:[.5,.5]}};
const notes=(line:typeof theme,offset=0)=>line.starts.map((start,i)=>({
  start:start+offset,length:line.lengths[i]!,pitch:line.pitches[i]!,velocity:72,
}));

test('compare original and written material across revisions, with explicit handoff and scope',async t=>{
  const workspace=await fs.mkdtemp(path.resolve('.tmp-realization-'));
  const s=new MusicService({workspace,binary:process.env.HME_BINARY ?? path.resolve(import.meta.dirname,'../../music_engine/target/release/music-engine'),
    backend:'dummy',engineKind:'lite'});
  t.after(async()=>{try{await s.close();}finally{await fs.rm(workspace,{recursive:true,force:true});}});
  await s.start();
  const create=()=>s.invoke('music_project',{action:'create',name:'Study'});
  await create();
  const {sketch_review}=await s.invoke('music_analyze',{mode:'sketch',sketches:[sketch,answer]});
  const sketch_ref=sketch_review.profiles[0].sketch_ref;
  assert.ok(sketch_ref);
  assert.notEqual(sketch_ref,sketch_review.profiles[1].sketch_ref);
  const track=async(name:string)=>(await s.invoke('music_arrange',{action:'create_track',kind:'midi',name})).track_id;
  const a=await track('I'), b=await track('II');
  const write=(track_id:string,line:ReturnType<typeof notes>)=>s.invoke('music_arrange',{action:'edit_midi',track_id,notes:line});
  await write(a,[...notes(theme),...notes(theme,4)]);
  await write(b,notes(sketch.companion));
  const first={name:'first',start_bar:0,end_bar:2,lead_track_id:a,companion_track_id:b};
  const second={check_turn:true,name:'next',start_bar:2,end_bar:3,lead_track_id:b,companion_track_id:a};
  const request={mode:'realization',sketch_ref,sections:[first,second]};
  const summary=()=>s.invoke('music_inspect',{view:'summary'});
  const before=await summary();
  const initial=(await s.invoke('music_analyze',request)).realization_review;
  assert.equal(initial.sections[0].theme.intervals,1);
  assert.equal(initial.sections[0].following_vs_theme.intervals,1);
  assert.equal(initial.sections[0].following_vs_continuation.intervals,0);
  assert.equal(initial.sections[0].companion.actual.in_gaps,1);
  assert.equal(initial.sections[1].theme.status,'insufficient_attacks');
  assert.equal(initial.sections[1].change,undefined);
  assert.equal(initial.sections[1].turn_check.status,'insufficient_evidence');
  assert.equal((await summary()).revision,before.revision);
  await write(b,notes(answer,8));
  await assert.rejects(s.invoke('music_analyze',{...request,expected_revision:before.revision}),{code:'stale_expected_revision'});
  const current=await summary();
  const follow=(await s.invoke('music_analyze',request)).realization_review;
  assert.equal(follow.revision,current.revision);
  assert.equal(follow.sections[1].continuation.intervals,1);
  assert.equal(follow.sections[1].change.handoff,true);
  assert.ok(follow.sections[1].turn_check.differences.includes('handoff'));
  assert.equal(follow.sections[1].turn_check.planned.handoff,false);
  assert.ok(follow.sections[1].change.occupancy_change>0);
  for(const sections of [[{...first,entry_beat:8}],[first,first],[{...first,lead_track_id:'missing'}],[{...first,lead_track_id:b}]])
    await assert.rejects(s.invoke('music_analyze',{...request,sections}));
  assert.equal((await summary()).revision,current.revision);
  await s.invoke("music_project",{action:"close"});
  await create();
  await assert.rejects(s.invoke('music_analyze',request),{code:'sketch_ref_unavailable'});
});

import { reviewRealization } from '../packages/core/realization.js';
import type { SessionSummary } from '../packages/core/contracts.js';

test('anchor at a declared entry, preserve an intended thinning and exclude off-window notes',()=>{
  const summary:SessionSummary={session_id:'song',revision:3,dirty:false,
    timeline:{bpm:100,numerator:3,denominator:4,sample_rate:48000,
      meter_map:[{beat:0,numerator:3,denominator:4},{beat:3,numerator:5,denominator:4}]},
    tracks:[{kind:'midi',track_id:'main',notes:[...notes(theme),...notes(theme,3),...notes(answer,6)]},
      {kind:'midi',track_id:'other',notes:[...notes(sketch.companion),...notes(sketch.companion).map(n=>({...n,pitch:n.pitch+5}))]}]};
  const sections=[{name:'source',start_bar:0,end_bar:1,lead_track_id:'main',companion_track_id:'other'},
    {name:'return',start_bar:1,end_bar:2,lead_track_id:'main',entry_beat:6,check_turn:true}];
  const review=reviewRealization(summary,{...sketch,turn:{layers:'decrease',handoff:false}},sections);
  assert.equal(review.sections[0]?.companion?.actual.in_gaps,1);
  assert.equal(review.sections[1]?.continuation?.status,'insufficient_attacks');
  assert.equal(review.sections[1]?.change?.handoff,false);
  assert.deepEqual(review.sections[1]?.turn_check?.differences,[]);
  assert.equal(review.sections[1]?.entry_shift,0);
  assert.equal(reviewRealization(summary,theme,sections).sections[1]?.turn_check?.status,'undeclared');
});

test('ambiguous lead declines single-voice comparison and permits no companion inference',()=>{
  const summary:SessionSummary={session_id:'song',revision:1,dirty:false,
    timeline:{bpm:120,numerator:4,denominator:4,sample_rate:48000},
    tracks:[{kind:'midi',track_id:'main',notes:[...notes(theme),...notes(answer)]},
      {kind:'midi',track_id:'other',notes:notes(sketch.companion)}]};
  const review=reviewRealization(summary,{...sketch,turn:undefined},[{name:'one',start_bar:0,end_bar:1,lead_track_id:'main',companion_track_id:'other'}]);
  assert.equal(review.sections[0]?.theme.status,'overlapping_notes');
  assert.equal(review.sections[0]?.companion,undefined);
});

test('compare a planned voice path against a contiguous prefix without assuming a voice mapping',()=>{
  const summary:SessionSummary={session_id:'song',revision:2,dirty:false,
    timeline:{bpm:96,numerator:3,denominator:4,sample_rate:48000},
    tracks:[{kind:'midi',track_id:'a',notes:notes(theme)},
      {kind:'midi',track_id:'b',notes:[...notes(theme),...notes(answer,6)]},
      {kind:'midi',track_id:'c',notes:notes(theme,6)}]};
  const plan={...sketch,arc:[[2,3,7],[1,7],[3,1,7]]};
  const parts=[{name:'I',start_bar:0,end_bar:2,lead_track_id:'a'},
    {name:'II',start_bar:2,end_bar:3,lead_track_id:'b'}];
  const result=reviewRealization(summary,plan,parts);
  assert.equal(result.path_check?.status,'prefix');
  const change=result.path_check?.comparisons?.[1];
  assert.equal(change?.planned.span_ratio,.5);
  assert.equal(change?.observed.span_ratio,.5);
  assert.equal(change?.planned.entered,0);
  assert.equal(change?.observed.entered,1);
  assert.deepEqual(change?.differences,['active','entered']);
  assert.equal(reviewRealization(summary,plan,parts.slice(1)).path_check?.status,'unaligned');
  assert.equal(reviewRealization(summary,sketch,parts).path_check,undefined);
});

test('empty declarations cannot stand in for missing music, intentional rests remain possible',()=>{
  const summary:SessionSummary={session_id:'song',revision:1,dirty:false,
    timeline:{bpm:120,numerator:4,denominator:4,sample_rate:48000},
    tracks:[{kind:'midi',track_id:'main',notes:notes(theme)}]};
  const plan={...sketch,arc:[[8,1],[8,1,2],[4],[8,2]]};
  const parts=[0,8,16,20].map((start_bar,i)=>({name:String(i),start_bar,end_bar:[8,16,20,28][i]!,lead_track_id:'main'}));
  const first=reviewRealization(summary,plan,parts.slice(0,1));
  assert.equal(first.coverage.status,'prefix');
  assert.equal(first.coverage.remaining_sections,3);
  const result=reviewRealization(summary,plan,parts);
  assert.equal(result.path_check?.status,'complete');
  assert.equal(result.coverage.status,'missing_activity');
  assert.deepEqual(result.coverage.empty_planned_bars,[8,20]);
  assert.equal(result.coverage.last_release,2.5);
  assert.equal(reviewRealization(summary,plan,parts.slice(1)).coverage.status,'unaligned');
  assert.equal(reviewRealization(summary,sketch,parts).coverage.status,'undeclared');
  assert.equal(reviewRealization(summary,{...sketch,arc:[[1,1],[1]]},parts.slice(0,2)).coverage.status,'covered');
});

test('sustain, fresh attacks and overhang are distinct evidence even with a covered path',()=>{
  const summary:SessionSummary={session_id:'song',revision:1,dirty:false,
    timeline:{bpm:120,numerator:3,denominator:4,sample_rate:48000},
    tracks:[{kind:'midi',track_id:'main',notes:[{pitch:60,start:0,length:6.1,velocity:72}]}]};
  const plan={...sketch,arrival:answer,arc:[[1,1],[1,1]]};
  const parts=[0,1].map(start_bar=>({name:String(start_bar),start_bar,end_bar:start_bar+1,lead_track_id:'main'}));
  const result=reviewRealization(summary,plan,parts);
  assert.equal(result.coverage.status,'covered');
  assert.deepEqual(result.coverage.sustained_only_bars,[1]);
  assert.equal(result.coverage.after_sections.voices[0]?.sustained,1);
  assert.equal(result.arrival?.status,'insufficient_attacks');
  assert.equal(reviewRealization(summary,plan,parts.slice(0,1)).arrival?.status,'unlocated');
});
