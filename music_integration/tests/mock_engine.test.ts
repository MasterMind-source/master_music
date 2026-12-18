import test from 'node:test'; import assert from 'node:assert/strict'; import {IntegrationError} from '../packages/core/contracts.js'; import {Sandbox} from '../packages/core/sandbox.js'; import {protectionDiff} from '../packages/core/protection.js'; import {validateTimeline,barsToSamples} from '../packages/core/time.js'; import fs from 'node:fs/promises';
import os from 'node:os'; import path from 'node:path';
test('contracts validate finite values and exact timeline conversion',()=>{assert.equal(barsToSamples(validateTimeline({bpm:120,numerator:4,denominator:4}),1),96000);assert.throws(()=>validateTimeline({bpm:NaN}),/bpm_not_finite/)});
test('sandbox rejects traversal and scans leakage',async(t)=>{const root=await fs.mkdtemp(path.join(os.tmpdir(),'mock-sandbox-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const s=new Sandbox(root);await s.init();s.register('sess',path.join(root,'project'));assert.throws(()=>s.safeArtifact('sess','../secret.wav'),(e:any)=>e.code==='artifact_path_unsafe');assert.throws(()=>s.safeArtifact('sess','/etc/x'),(e:any)=>e.code==='artifact_path_unsafe');const x=s.sanitize({path:'/home/example/secret',route:'route_pbd_id-1'});assert(!JSON.stringify(x).includes('/home/'));assert(!JSON.stringify(x).includes('route_pbd_id'))});
test('seven protection scopes are emitted and pass for unchanged protected state',()=>{const b={timeline:{bpm:110},tracks:[{track_id:'a',notes:[{pitch:60,start:0,length:1,velocity:90}],sound_binding:{sound_id:'s'},mix:{volume_db:0}}]};const a={...b,tracks:[{...b.tracks[0],notes:[{pitch:60,start:0,length:1,velocity:90},{pitch:62,start:4,length:1,velocity:90}]}]};const d=protectionDiff({before:b,after:a,targetTrackId:'a',startBeat:2,endBeat:8});assert.equal(d.length,7);assert(d.every(x=>x.passed))});
test('error classes include partial failure and uncertain recovery',()=>{assert.throws(()=>{throw new IntegrationError('uncertain','RECOVERY_REQUIRED',true)},(e:any)=>e.category==='uncertain'); assert.throws(()=>{throw new IntegrationError('partial_failure','batch_partial')},(e:any)=>e.category==='partial_failure')});
test('expression protection diff checks real CC events inside vs outside target scope',()=>{
  const base={timeline:{bpm:110},tracks:[
    {track_id:'lead',notes:[{pitch:60,start:0,length:1,velocity:90}],cc:[{controller:64,beat:0,value:127,channel:0},{controller:11,beat:5,value:80,channel:0}],sound_binding:{sound_id:'sf2.fluidr3_gm',preset_id:'gm.flute',midi_channel:0},mix:{volume_db:0}},
    {track_id:'piano',notes:[],cc:[{controller:64,beat:0,value:127,channel:0}],sound_binding:{sound_id:'sf2.fluidr3_gm',preset_id:'gm.electric_piano',midi_channel:0},mix:{volume_db:-6}},
  ]};
  const okAfter={...base,tracks:[{...base.tracks[0],cc:[{controller:64,beat:0,value:127,channel:0},{controller:11,beat:5,value:115,channel:0}]},base.tracks[1]]};
  const okDiff=protectionDiff({before:base,after:okAfter,targetTrackId:'lead',startBeat:4,endBeat:8});
  assert.equal(okDiff.find(x=>x.kind==='expression')?.passed,true);
  const badOutOfRange={...base,tracks:[{...base.tracks[0],cc:[{controller:64,beat:0,value:0,channel:0},{controller:11,beat:5,value:115,channel:0}]},base.tracks[1]]};
  const badDiff=protectionDiff({before:base,after:badOutOfRange,targetTrackId:'lead',startBeat:4,endBeat:8});
  assert.equal(badDiff.find(x=>x.kind==='expression')?.passed,false);
  const badOtherTrack={...base,tracks:[base.tracks[0],{...base.tracks[1],cc:[{controller:64,beat:0,value:0,channel:0}]}]};
  const badOtherDiff=protectionDiff({before:base,after:badOtherTrack,targetTrackId:'lead',startBeat:4,endBeat:8});
  assert.equal(badOtherDiff.find(x=>x.kind==='expression')?.passed,false);
});
