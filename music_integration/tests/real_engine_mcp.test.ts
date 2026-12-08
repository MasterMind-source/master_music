import test from 'node:test'; import assert from 'node:assert/strict'; import {execFile} from 'node:child_process'; import {promisify} from 'node:util'; import path from 'node:path';
const run=promisify(execFile);
test('real MCP demo reaches black-box engine and emits verified WAVs',async()=>{const {stdout}=await run(process.execPath,['--import','tsx','scripts/run_real_mcp_demo.ts'],{cwd:path.resolve('.'),env:{...process.env,DEMO_DIR:'build/i01_test_demo'},maxBuffer:5_000_000}); const x=JSON.parse(stdout); assert.equal(x.discover_capabilities,11); assert.equal(x.catalog_items,5); assert.equal(x.summary_tracks,2); assert.equal(x.protection_passed,true); assert.equal(x.v1.sample_rate,48000); assert.equal(x.v1.non_silent,true); assert.notEqual(x.v1.sha256,x.v2.sha256); assert.equal(x.audition.availability,'unavailable'); assert.equal(x.reopened_tracks,2);});

test('I02 MCP exposes 28 GM presets, Channel 10 drums, CC expression diff, and sliced summary',async()=>{
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const {StdioClientTransport}=await import('@modelcontextprotocol/sdk/client/stdio.js');
  const fs=await import('node:fs/promises'); const os=await import('node:os');
  const ws=await fs.mkdtemp(path.join(os.tmpdir(),'mi-i02-'));
  const binary=process.env.HME_BINARY??path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const transport=new StdioClientTransport({command:process.execPath,args:['--import','tsx','packages/mcp-server/index.ts'],env:{...process.env,HME_BINARY:binary,WORKSPACE:ws,HME_AUDIO_BACKEND:'dummy'}});
  const client=new Client({name:'i02-test',version:'0.1.0'});
  const call=async(name:string,args:Record<string,unknown>={})=>{const r=await client.callTool({name,arguments:args}); const text=(r.content as any[])?.find((c:any)=>c.type==='text')?.text??'{}'; assert.equal(Boolean(r.isError),false,`${name} failed: ${text}`); return JSON.parse(text);};
  try{
    await client.connect(transport);
    const cat=await call('music_sound_catalog');
    const sf2=(cat.resources??cat).find((x:any)=>x.sound_id==='sf2.fluidr3_gm');
    assert.ok(sf2 && sf2.presets.length>=28);
    assert.equal(sf2.presets.find((p:any)=>p.preset_id==='gm.drums_standard')?.midi_channel,9);
    await call('music_create_project',{name:'i02-test'});
    await call('music_set_timeline',{bpm:110,numerator:4,denominator:4});
    const drums=await call('music_create_track',{kind:'midi',name:'Drums'});
    const piano=await call('music_create_track',{kind:'midi',name:'EP'});
    const db=await call('music_bind_sound',{track_id:drums.track_id,sound_id:'sf2.fluidr3_gm',preset_id:'gm.drums_standard'});
    assert.equal(db.binding.midi_channel,9);
    await call('music_bind_sound',{track_id:piano.track_id,sound_id:'sf2.fluidr3_gm',preset_id:'gm.electric_piano'});
    await call('music_midi_edit',{track_id:drums.track_id,notes:[{pitch:36,start:0,length:0.5,velocity:100},{pitch:38,start:1,length:0.5,velocity:96}]});
    await call('music_midi_edit',{track_id:piano.track_id,notes:[{pitch:60,start:0,length:1,velocity:85},{pitch:64,start:8,length:1,velocity:85}],cc:[{controller:64,beat:0,value:127},{controller:64,beat:3.8,value:0},{controller:11,beat:9,value:85}]});
    const sliced=await call('music_session_summary',{include_notes:true,track_id:piano.track_id,start_bar:2,end_bar:4});
    assert.equal(sliced.tracks.length,1);
    assert.equal(sliced.tracks[0].notes.length,1);
    assert.equal(sliced.tracks[0].cc.length,1);
    const replaced=await call('music_midi_range_replace',{track_id:piano.track_id,start_bar:2,end_bar:4,notes:[{pitch:67,start:8,length:1,velocity:92}],cc:[{controller:11,beat:9,value:115}]});
    assert.equal(replaced.protection_passed,true);
    assert.equal(replaced.protection_diff.find((d:any)=>d.kind==='expression')?.passed,true);
    assert.match(replaced.protection_diff.find((d:any)=>d.kind==='expression')?.details??'',/CC expression events preserved/u);
    await call('music_save_verify');
    const wav=await call('music_export_artifact',{artifact:'artifacts/i02_auto_range.wav',format:'wav'});
    assert.equal(wav.sample_rate,48000);
    assert.equal(wav.non_silent,true);
    await call('music_close_project');
  }finally{
    await client.close();
    await fs.rm(ws,{recursive:true,force:true});
  }
});
