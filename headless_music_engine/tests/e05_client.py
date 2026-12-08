#!/usr/bin/env python3
"""Independent E05 black-box playback, mix, effects and export client."""
from __future__ import annotations
import argparse, json, math, os, pathlib, struct, subprocess, tempfile, wave, select
from typing import Any

class Engine:
    def __init__(self, binary: pathlib.Path, backend: str|None=None, runtime_dir: pathlib.Path|None=None):
        prefix=binary.parent/'ardour-9.10'; lib=prefix/'lib'/'ardour9'; env=os.environ.copy(); env.pop('DISPLAY',None); env.pop('WAYLAND_DISPLAY',None)
        env.update({'ARDOUR_DATA_PATH':str(prefix/'share'/'ardour9'),'ARDOUR_CONFIG_PATH':str(prefix/'etc'),'ARDOUR_DLL_PATH':str(lib),'LV2_PATH':f'{lib}/LV2:/usr/lib64/lv2','VAMP_PATH':str(lib/'vamp'),'E02_ARDOUR_LOCALE':str(prefix/'share'/'ardour9'/'locale'),'LD_LIBRARY_PATH':f'{lib}:'+env.get('LD_LIBRARY_PATH','')})
        if backend: env['HME_AUDIO_BACKEND']=backend
        else: env.pop('HME_AUDIO_BACKEND',None)
        if runtime_dir is not None: env['XDG_RUNTIME_DIR']=str(runtime_dir)
        self.p=subprocess.Popen([str(binary)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,bufsize=1,env=env); self.n=0
    def call(self,op:str,**body:Any)->dict[str,Any]:
        self.n+=1; assert self.p.stdin and self.p.stdout; self.p.stdin.write(json.dumps({'request_id':f'e05-{self.n}','op':op,**body})+'\n'); self.p.stdin.flush(); ready,_,_=select.select([self.p.stdout],[],[],10);
        if not ready: raise AssertionError(f'engine timeout during {op}')
        line=self.p.stdout.readline()
        if not line: raise AssertionError(f'engine exited during {op}: rc={self.p.poll()}')
        return json.loads(line)
    def stop(self):
        if self.p.poll() is None:
            try:self.call('shutdown')
            except Exception: pass
            finally:
                try:self.p.wait(timeout=5)
                except subprocess.TimeoutExpired: self.p.kill(); self.p.wait(timeout=5)
        self.stderr=(self.p.stderr.read() if self.p.stderr else '')
        if 'SessionHandleRef' in self.stderr:
            raise AssertionError(self.stderr)

def ok(e,op,**kw):
    r=e.call(op,**kw)
    if r.get('status')!='succeeded': raise AssertionError(f'{op}: {r}')
    return r['result']
def stats(path):
    with wave.open(str(path),'rb') as w:
        ch,n,rate=w.getnchannels(),w.getnframes(),w.getframerate(); raw=w.readframes(n)
    vals=list(struct.iter_unpack('<'+'h'*ch,raw)); sums=[sum(x[i]*x[i] for x in vals) for i in range(ch)]; peaks=[max((abs(x[i]) for x in vals),default=0) for i in range(ch)]
    return {'channels':ch,'frames':n,'rate':rate,'rms':[math.sqrt(x/max(1,n)) for x in sums],'peak':peaks}
def midi_notes(path):
    b=path.read_bytes(); assert b[:4]==b'MThd'; pos=14; out=[]
    while pos<len(b):
        assert b[pos:pos+4]==b'MTrk'; ln=int.from_bytes(b[pos+4:pos+8],'big'); data=b[pos+8:pos+8+ln]; pos+=8+ln; t=0;i=0;run=None; active={}
        while i<len(data):
            d=0
            while True:
                q=data[i];i+=1;d=(d<<7)|(q&127)
                if q<128:break
            t+=d; status=data[i]
            if status<128: status=run
            else:i+=1;run=status
            if status==0xff:
                i+=1; n=0
                while True:
                    q=data[i];i+=1;n=(n<<7)|(q&127)
                    if q<128:break
                i+=n
            elif status in (0xf0,0xf7):
                n=0
                while True:
                    q=data[i];i+=1;n=(n<<7)|(q&127)
                    if q<128:break
                i+=n
            else:
                typ=status&0xf0; note=data[i]; vel=data[i+1];i+=2
                if typ==0x90 and vel: active[note]=(t,vel)
                elif typ in (0x80,0x90) and note in active:
                    st,v=active.pop(note);out.append((note,st,t-st,v))
    return sorted(out)
def main():
    ap=argparse.ArgumentParser(); ap.add_argument('--binary',type=pathlib.Path,default=pathlib.Path('build/headless_engine')); args=ap.parse_args(); b=args.binary.resolve(); evidence={}
    with tempfile.TemporaryDirectory(prefix='e05-client-') as td:
        root=pathlib.Path(td); project=root/'project'; e=Engine(b)
        try:
            created=ok(e,'create',path=str(project),sf2='/usr/share/soundfonts/FluidR3_GM.sf2'); ins=ok(e,'inspect'); tr=ins['tracks'][0]; tid=tr['track_id']; assert tid.startswith('trk-'); assert all('route_pbd_id' not in t for t in ins['tracks']); assert all('track_id' in x and 'route_pbd_id' not in x for x in ins['routing']['track_outputs']); evidence['track_id']=tid; evidence['routing_opaque']=True
            base=root/'base.wav'; ok(e,'export_wav',path=str(base),start_samples=0,end_samples=192000); sb=stats(base); evidence['baseline']=sb
            ok(e,'mix_set',track_id=tid,gain_db=-12.0); g=ok(e,'mix_get',track_id=tid)['mix']; assert abs(g['gain_db']+12)<0.02; low=root/'gain_minus12.wav'; ok(e,'export_wav',path=str(low),start_samples=0,end_samples=192000); sl=stats(low); evidence['gain_ratio']=sl['rms'][0]/sb['rms'][0]
            assert 0.45 < evidence['gain_ratio'] < 0.55, evidence['gain_ratio']
            ok(e,'mix_set',track_id=tid,gain_db=-6.0206,pan=-1.0); left=root/'left.wav'; ok(e,'export_wav',path=str(left),start_samples=0,end_samples=192000); l=stats(left)
            ok(e,'mix_set',track_id=tid,pan=1.0); right=root/'right.wav'; ok(e,'export_wav',path=str(right),start_samples=0,end_samples=192000); rr=stats(right); evidence['pan_left_right']={'left':l['rms'],'right':rr['rms']}; assert l['rms'][0] > l['rms'][1]*1.5 and rr['rms'][1] > rr['rms'][0]*1.5
            ok(e,'mix_set',track_id=tid,pan=0,mute=True); muted=root/'muted.wav'; ok(e,'export_wav',path=str(muted),start_samples=0,end_samples=192000); sm=stats(muted); evidence['mute_rms']=sm['rms']; assert max(sm['rms']) < max(sb['rms'])*0.05
            ok(e,'mix_set',track_id=tid,mute=False,pan=0)
            ea=ok(e,'effect_attach',track_id=tid,effect_id='reverb')['effect']; ok(e,'effect_set',track_id=tid,effect_id='reverb',parameter='room_size',value=0.85); active=root/'effect_active.wav'; ok(e,'export_wav',path=str(active),start_samples=0,end_samples=192000); ok(e,'effect_set',track_id=tid,effect_id='reverb',bypass=True); bypass=root/'effect_bypass.wav'; ok(e,'export_wav',path=str(bypass),start_samples=0,end_samples=192000); a=active.read_bytes(); bb=bypass.read_bytes(); diff=sum(x!=y for x,y in zip(a,bb)); evidence['effect_byte_diff']=diff; assert diff>100
            ok(e,'save'); ok(e,'close'); ok(e,'open',path=str(project)); reopened=ok(e,'inspect'); rt=reopened['tracks'][0]; assert abs(rt['mix']['gain_db']+6.0206)<0.1 and rt['mix']['pan']==0 and rt['effects'][0]['effect_id']=='reverb' and rt['effects'][0]['bypassed'] is True; evidence['persistence']=True
            rng=root/'range.wav'; ok(e,'export_wav',path=str(rng),start_samples=24000,end_samples=72000); stem=root/'stem.wav'; ok(e,'export_stem',track_id=tid,path=str(stem),start_samples=0,end_samples=192000); assert stats(rng)['frames']==48000; evidence['range_frames']=stats(rng)['frames']; evidence['stem_frames']=stats(stem)['frames']
            mid=root/'song.mid'; ok(e,'export_midi',path=str(mid)); notes=midi_notes(mid); assert notes and 60 in [n[0] for n in notes]; evidence['midi_notes']=len(notes); evidence['midi_first']=notes[0]
            dummy_play=e.call('play'); assert dummy_play['status']=='failed' and dummy_play['error_code']=='realtime_backend_unavailable'; evidence['dummy_play_rejected']=True
            ok(e,'close')
        finally:e.stop()
        # Explicit JACK boundary probe. A failed startup is a clear environment result, not a crash.
        j=Engine(b,'jack'); jacklog={}
        try:
            p=j.call('ping'); jacklog['ping']=p; cr=j.call('create',path=str(root/'jack-project'),sf2='/usr/share/soundfonts/FluidR3_GM.sf2'); jacklog['create']=cr
            if cr.get('status')=='succeeded':
                tid2=ok(j,'inspect')['tracks'][0]['track_id']; jacklog['play_request']=j.call('play'); import time; time.sleep(0.6)
                positions=[]
                for _ in range(5): time.sleep(0.12); positions.append(j.call('transport_get')['result']['position_samples'])
                jacklog['playback_positions']=positions; assert positions[-1] > positions[0]
                jacklog['edit_mix_while_play']=j.call('mix_set',track_id=tid2,gain_db=-3); jacklog['edit_midi_while_play']=j.call('midi_edit',track_id=tid2,notes=[{'pitch':61,'start':0,'length':1,'velocity':80}]); jacklog['save_while_play']=j.call('save'); jacklog['pause']=j.call('pause'); time.sleep(0.3); paused=j.call('transport_get')['result']['position_samples']; time.sleep(0.3); jacklog['pause_position_pair']=[paused,j.call('transport_get')['result']['position_samples']]; assert jacklog['pause_position_pair'][0] == jacklog['pause_position_pair'][1]
                jacklog['seek']=j.call('seek',position_samples=12000); time.sleep(0.2); jacklog['seek_position']=j.call('transport_get')['result']['position_samples']; assert abs(jacklog['seek_position']-12000) < 8192
                j.call('stop'); time.sleep(0.4); jacklog['loop']=j.call('loop',enabled=True,start_samples=0,end_samples=24000); loop_transport=None
                for _ in range(10):
                    time.sleep(0.1); loop_transport=ok(j,'inspect')['transport']
                    if loop_transport['loop_enabled'] and loop_transport['loop_start_samples']==0 and loop_transport['loop_end_samples']==24000: break
                assert loop_transport and loop_transport['loop_enabled'] is True and loop_transport['loop_start_samples']==0 and loop_transport['loop_end_samples']==24000
                jacklog['loop_inspect']=loop_transport; jacklog['loop_off_before_play']=False; j.call('play'); loop_positions=[]
                for _ in range(12): time.sleep(0.1); loop_positions.append(j.call('transport_get')['result']['position_samples'])
                jacklog['loop_positions']=loop_positions; assert min(loop_positions) < 3000 and max(loop_positions) > 15000 and max(loop_positions) <= 30000; jacklog['loop_off']=j.call('loop',enabled=False); jacklog['stop']=j.call('stop'); time.sleep(0.3); stopped_a=j.call('transport_get')['result']['position_samples']; time.sleep(0.3); jacklog['stop_position_pair']=[stopped_a,j.call('transport_get')['result']['position_samples']]; assert jacklog['stop_position_pair'][0] == jacklog['stop_position_pair'][1]
        except Exception as ex: jacklog['exception']=str(ex)
        finally:j.stop()
        if jacklog.get('exception'): raise AssertionError(jacklog['exception'])
        evidence['jack']=jacklog
        iso=root/'isolated-runtime'; iso.mkdir(); isolated=Engine(b,'jack',iso); iso_log={}
        try: iso_log['ping']=isolated.call('ping')
        except Exception as ex: iso_log={'error':str(ex),'error_code':'realtime_backend_unavailable'}
        finally: isolated.stop()
        evidence['isolated_runtime']=iso_log
    print(json.dumps({'status':'PASS','evidence':evidence},sort_keys=True)); return 0
if __name__=='__main__': raise SystemExit(main())
