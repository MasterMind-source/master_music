import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { MusicService } from '../packages/mcp-server/tools.js';
import { phraseConnection } from '../packages/core/phrase-connection.js';
import { compareSketches } from '../packages/core/motif-comparison.js';

const timeline = {bpm:100, numerator:3, denominator:4, sample_rate:48000,
  tempo_map:[{beat:0,bpm:100},{beat:3,bpm:80}]};
const line = [60,62,65,64,64,67].map((pitch,start)=>({pitch,start,length:.7,velocity:80}));

test('connection follows physical time across a bar and tempo change, with explicit breaths and stable replay',()=>{
  const {changes,notes} = phraseConnection(line,timeline,[1.0003]);
  assert.deepEqual(changes.map(c=>c.start),[0,2,4]);
  assert.ok(changes[1]?.across_bar);
  assert.equal(notes[1]?.length,.7);
  assert.equal(notes[3]?.length,.7);
  assert.ok(notes.every(n=>n.length < 1));
  assert.equal(phraseConnection(notes,timeline,[1]).changes.length,0);
  assert.throws(()=>phraseConnection(line,timeline,[.2]),/breath_requires/);
  assert.ok(line.every(n=>n.length===.7));
});

test('preserve detached lines, silence, drums and ambiguous parts',()=>{
  for (const passage of [line.map(n=>({...n,length:.3})), line.map(n=>({...n,channel:9})),
    [...line,line[0]!], [...line,{...line[0]!,start:8,channel:1}], [line[0]!,line[5]!]])
    assert.equal(phraseConnection(passage,timeline).changes.length,0);
});

test('sketch counts simultaneous attacks, sustained notes, rests and entries after the opening separately',()=>{
  const opening={pitches:[60,64],starts:[0,2],lengths:[1,1]};
  const companion={pitches:[50,48,51,49],starts:[0,.5,1,3],lengths:[.5,.5,1,1]};
  const {profiles}=compareSketches([{...opening,companion},opening]);
  assert.deepEqual(profiles[0]?.interaction,{simultaneous:1,under_sustain:1,in_gaps:1,after_release:1});
  assert.equal(profiles[1]?.interaction,undefined);
  assert.throws(()=>compareSketches([{...opening,companion:{...companion,starts:[0]}}]),/aligned/);
});

test('live range revision checks scope, replay, history and explicit section labels',async t=>{
  const workspace=await fs.mkdtemp(path.resolve('.tmp-connect-'));
  const service=new MusicService({binary:process.env.HME_BINARY ?? path.resolve(import.meta.dirname,'../../music_engine/target/release/music-engine'),
    workspace, backend:'dummy',engineKind:'lite'});
  t.after(async()=>{try{await service.close();}finally{await fs.rm(workspace,{recursive:true,force:true});}});
  await service.start();
  await service.invoke('music_project',{action:'create',name:'Phrasing'});
  const {track_id}=await service.invoke('music_arrange',{action:'create_track',kind:'midi',name:'Lead'});
  await service.invoke('music_arrange',{action:'edit_midi',track_id,notes:line,cc:[{beat:1,controller:11,value:85}]});
  const read=()=>service.invoke('music_inspect',{view:'summary',include_notes:true});
  const before=await read();
  assert.equal(before.tracks[0].role_hint,'lead');
  const {revision:expected_revision,session_id}=before;
  const args={action:'connect_phrase',track_id,expected_revision,session_id,start_beat:0,end_beat:4,breath_after:[1]};
  await assert.rejects(service.invoke('music_revise',{...args,end_beat:undefined}),{code:'connection_requires_range_and_revision'});
  await assert.rejects(service.invoke('music_revise',{...args,start_beat:.2}),{code:'connection_crosses_selection'});
  await assert.rejects(service.invoke('music_revise',{...args,breath_after:[4]}),{code:'breath_requires_one_selected_onset'});
  const apply={...args,operation_id:'connect-once'};
  const result=await service.invoke('music_revise',apply);
  assert.equal(result.changed_notes,2);
  assert.ok(result.protection_passed && result.undoable);
  const after=await read();
  assert.deepEqual(after.tracks[0].cc,before.tracks[0].cc);
  assert.deepEqual(after.tracks[0].notes.slice(4),before.tracks[0].notes.slice(4));
  await service.invoke('music_revise',apply);
  assert.equal((await read()).revision,after.revision);
  await assert.rejects(service.invoke('music_revise',{...apply,operation_id:'old'}),{code:'stale_expected_revision'});
  await service.invoke('music_arrange',{action:'desktop_edit',edit_action:'undo',track_id,session_id,
    expected_revision:after.revision,operation_id:'undo',edit_steps:[]});
  const undo=await read();
  assert.deepEqual(undo.tracks[0].notes,before.tracks[0].notes);
  const audit=await service.invoke('music_analyze',{mode:'form_audit',sections:[
    {id:'A',start_bar:0,end_bar:1},{section_id:'B',start_bar:1,end_bar:2}]});
  assert.equal(audit.per_section.length,2);
  assert.equal((await read()).revision,undo.revision);
});
