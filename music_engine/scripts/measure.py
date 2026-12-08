#!/usr/bin/env python3
"""Deterministic cold-start, 32-bar/5-track dry rendering and Wave 0 comparisons.
No network, no Ardour process; all mutable artifacts stay in this repository.
"""
import hashlib,json,os,pathlib,statistics,subprocess,time
import numpy as np
from scipy.io import wavfile
ROOT=pathlib.Path(__file__).resolve().parents[1]
BIN=ROOT/'target/release/music-engine'
OUT=ROOT/'.local/measure'
class Engine:
 def __init__(self,cwd):
  env={**os.environ,'HME_AUDIO_BACKEND':'dummy','HME_SOUND_REGISTRY':''}
  self.p=subprocess.Popen([str(BIN)],cwd=cwd,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True);self.seq=0
 def call(self,op,**kw):
  self.seq+=1;q={'op':op,'request_id':f'measure-{self.seq}',**kw};self.p.stdin.write(json.dumps(q)+'\n');self.p.stdin.flush();line=self.p.stdout.readline();assert line,(self.p.poll(),self.p.stderr.read());r=json.loads(line);assert r['status']=='succeeded',r;return r['result']
 def rss(self):
  data=pathlib.Path(f'/proc/{self.p.pid}/status').read_text();return next(int(x.split()[1])for x in data.splitlines()if x.startswith('VmHWM:'))
 def close(self):self.call('shutdown');self.p.wait(timeout=10)
def db(x):return 20*float(np.log10(x))if x>0 else -300.
def stats(path):
 rate,a=wavfile.read(path)
 if a.dtype.kind=='i':a=a.astype(np.float64)/(-np.iinfo(a.dtype).min)
 return {'sample_rate':rate,'frames':len(a),'peak_dbfs':db(np.max(np.abs(a),initial=0)),'rms_dbfs':db(np.sqrt(np.mean(a.astype(np.float64)**2))),'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
def main():
 OUT.mkdir(parents=True,exist_ok=True);cold=[]
 for i in range(20):
  start=time.perf_counter();e=Engine(OUT);e.call('ping');e.call('discover');cold.append((time.perf_counter()-start)*1000);e.close()
 result={'binary_sha256':hashlib.sha256(BIN.read_bytes()).hexdigest(),'cold_start':{'definition':'spawn -> ping + discover; SF2 metadata only, no sample load; warm filesystem cache','runs_ms':cold,'p50_ms':statistics.median(cold),'p95_ms':float(np.percentile(cold,95))}}
 pre=json.loads((ROOT/'wave0/0A_preflight.json').read_text());fonts={k:v['path']for k,v in pre['sf2'].items()}
 cases={'fluid-piano':('fluid',0,0,0,60),'fluid-flute':('fluid',0,73,0,72),'fluid-drums':('fluid',128,0,9,38),'generaluser-bank8':('generaluser',8,6,0,60),'symphony':('symphony',0,0,0,60),'salamander':('salamander',0,0,0,60)}
 acoustic=[];e=Engine(OUT)
 for name,(font,bank,program,channel,pitch)in cases.items():
  sid='sf2.measure.'+font;e.call('sound_register',sound_id=sid,path=fonts[font],overwrite=True)
  project=OUT/(name+'-'+str(time.time_ns()));e.call('create',path=str(project));t=e.call('track_create',kind='midi',name='Lead')['track_id'];e.call('sound_bind',track_id=t,sound_id=sid,preset_id=f'sf2.b{bank}.p{program}');e.call('midi_edit',track_id=t,notes=[{'pitch':pitch,'start':0.5,'length':1.,'velocity':96,'channel':channel}]);path=OUT/(name+'.wav');e.call('export_stem',track_id=t,path=str(path),start_samples=0,end_samples=96000);new=stats(path);old=stats(ROOT/'wave0/0B_golden/06_audio_import_and_dry_export'/(name+'.wav'));acoustic.append({'case':name,'new':new,'wave0':old,'frame_delta':new['frames']-old['frames'],'peak_delta_db':new['peak_dbfs']-old['peak_dbfs'],'rms_delta_db':new['rms_dbfs']-old['rms_dbfs']});e.call('close')
 e.close();result['acoustic']=acoustic
 e=Engine(OUT);e.call('sound_register',sound_id='sf2.generaluser',path=fonts['generaluser']);e.call('create',path=str(OUT/('benchmark-'+str(time.time_ns()))));e.call('timeline_set',bpm=78,numerator=4,denominator=4)
 roles=[('lead',73,-4.8),('harmony',24,-5.4),('bass',32,-4.),('strings',49,-6.3),('drums',8,-12.5)];tracks=[]
 for role,program,gain in roles:
  t=e.call('track_create',kind='midi',name=role)['track_id'];tracks.append(t);bank=128 if role=='drums'else 0;channel=9 if role=='drums'else 0;e.call('sound_bind',track_id=t,sound_id='sf2.generaluser',preset_id=f'sf2.b{bank}.p{program}');e.call('mix_set',track_id=t,gain_db=gain);notes=[]
  for bar in range(32):
   root=[55,52,48,50][bar%4]
   pattern={'lead':[(0,root+24,1.5),(2,root+26,1.)],'harmony':[(j*0.5,root+[0,7,12,7][j%4],0.6)for j in range(8)],'bass':[(0,root-12,1.5),(2,root-5,1.5)],'strings':[(0,root+12,3.75),(0,root+19,3.75)],'drums':[(j*0.5,36 if j%4==0 else 38 if j%4==2 else 42,0.25)for j in range(8)]}[role]
   notes += [{'pitch':pitch,'start':bar*4+beat,'length':length,'velocity':80 if role!='drums'else 90,'channel':channel}for beat,pitch,length in pattern]
  e.call('midi_edit',track_id=t,notes=notes)
 frames=round(128*60/78*48000);started=time.perf_counter();e.call('export_wav',path=str(OUT/'benchmark-mix.wav'),start_samples=0,end_samples=frames);mix_seconds=time.perf_counter()-started;stems=[]
 for i,t in enumerate(tracks):
  s=time.perf_counter();e.call('export_stem',track_id=t,path=str(OUT/f'benchmark-stem-{i}.wav'),start_samples=0,end_samples=frames);stems.append(time.perf_counter()-s)
 result['render']={'fixture':'deterministic 32 bars, 5 tracks, 78 BPM; GeneralUser presets/gains from v30_folk_calibrated_32bar; newly generated notes (not the original API-generated lead)','note_count':32*(2+8+2+2+8),'frames':frames,'mix_seconds':mix_seconds,'stem_seconds':stems,'mix_plus_five_stems_seconds':time.perf_counter()-started,'peak_rss_kib':e.rss(),'concurrency':'Rayon parallel track synthesis for full mix, independent Synth per track, shared read-only font; five subsequent stem calls serialized by JSONL','mix_audio':stats(OUT/'benchmark-mix.wav')};e.close()
 (OUT/'metrics.json').write_text(json.dumps(result,indent=2)+'\n');print(json.dumps(result,indent=2))
if __name__=='__main__':main()
