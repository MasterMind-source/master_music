#!/usr/bin/env python3
"""Four local SF2s -> pack -> two complete arrangements -> JSONL bundle and CLI.
Offline; no changes outside music_engine/.local/wave2. WAVs are untracked.
Uses the same local numpy/scipy measurement tools as Wave 1.
"""
import argparse, hashlib, json, math, os, pathlib, shutil, subprocess, time
import numpy as np
from scipy.io import wavfile
ROOT = pathlib.Path(__file__).resolve().parents[1]
BIN = ROOT / 'target/release/music-engine'

class Engine:
    def __init__(self, cwd, env):
        self.process = subprocess.Popen([str(BIN)], cwd=cwd, env=env, text=True,
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.seq = 0
    def call(self, op, **fields):
        self.seq += 1
        self.process.stdin.write(json.dumps({'op': op, 'request_id': f'w2-{self.seq}', **fields}) + '\n')
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            raise RuntimeError(f'engine exited {self.process.poll()}: {self.process.stderr.read()}')
        response = json.loads(line)
        assert response['status'] == 'succeeded', response
        return response['result']
    def rss(self):
        return next(int(s.split()[1]) for s in pathlib.Path(f'/proc/{self.process.pid}/status').read_text().splitlines() if s.startswith('VmHWM:'))
    def close(self):
        self.call('shutdown')
        self.process.wait(timeout=10)
        self.process.stdin.close()
        self.process.stdout.close()
        self.process.stderr.close()

def analyze(path):
    rate, samples = wavfile.read(path)
    samples = samples.astype(np.float64)
    peak = float(np.max(np.abs(samples)))
    rms = float(np.sqrt(np.mean(samples ** 2)))
    window = rate // 20
    active = sum(float(np.mean(samples[i:i+window] ** 2)) > 1e-6 for i in range(0, len(samples), window))
    return {'frames': len(samples), 'peak_dbfs': 20*math.log10(max(peak, 1e-6)),
            'rms_dbfs': 20*math.log10(max(rms, 1e-6)), 'clipping': bool(np.any(np.abs(samples) >= 1)),
            'active_ratio': active / math.ceil(len(samples)/window), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}

def note(pitch, start, length, velocity=78):
    return {'pitch': pitch, 'start': start, 'length': length, 'velocity': velocity}

def composition(name, bars, meter, bpm):
    total = bars * meter
    outro = total - meter * 4
    tracks = []
    for role in ['guitar', 'bass', 'drums', 'strings', 'piano', 'rhodes']:
        notes = []
        for bar in range(bars):
            root = [48, 53, 55, 48, 57, 53, 55, 48][bar % 8]
            start = bar * meter
            if role == 'guitar':
                notes += [note(root+[0,7,12,16,12,7,19,7][j%8], start+j*.5, .42, 62+(j%3)*6) for j in range(meter*2)]
            elif role == 'bass':
                notes += [note(root-12, start, .85, 74), note(root-5, start+meter-1, .85, 66)]
            elif role == 'drums':
                notes += [note(36, start, .2, 66), note(38, start+(2 if meter==4 else 1), .2, 52)]
                notes += [note(42, start+j*.5, .15, 38+(j%2)*8) for j in range(meter*2)]
            elif role == 'strings':
                notes += [note(root+12, start, meter-.1, 48), note(root+19, start, meter-.1, 43)]
            elif role == 'piano':
                melody = [0,4,7,12,9,7,4,2][bar%8]
                notes += [note(root+24+melody, start, 1.5, 76), note(root+24+(melody+2)%12, start+meter-1, .8, 70)]
            else:
                notes += [note(root+12, start+1, meter-1.1, 55), note(root+16, start+1, meter-1.1, 50)]
        automation = [{'parameter':'gain_db', 'points':[{'beat':0,'value':0,'curve':'step'},
                        {'beat':outro,'value':0,'curve':'linear'}, {'beat':total,'value':-12}]}]
        if role == 'strings':
            automation.append({'parameter':'cc','controller':11,'points':[{'beat':0,'value':90},
                               {'beat':outro,'value':100}, {'beat':total,'value':45}]})
        tracks.append({'track_id':role,'name':role.title(),'role':role,'kind':'midi','notes':notes,
                       'automation':automation,'effects':[{'effect_id':'reverb','parameters':{'blend':.08 if role=='drums' else .12,'room_size':.65}}]})
    return {'name':name, 'sample_rate':48000,
            'timeline':{'bpm':bpm,'numerator':meter,'denominator':4,
                        'tempo_map':[{'beat':0,'bpm':bpm,'curve':'step'}, {'beat':outro,'bpm':bpm,'curve':'linear'}, {'beat':total,'bpm':bpm*.72}],
                        'meter_map':[{'beat':0,'numerator':meter,'denominator':4}]},
            'master':{'gain_db':-2,'effects':[{'effect_id':'compressor','parameters':{'threshold':-14,'ratio':1.8,'attack':20,'release':150}}]},
            'tracks':tracks}

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', type=pathlib.Path, default=ROOT/'.local/wave2/e2e')
    args = parser.parse_args()
    out = args.out.resolve()
    out.relative_to(ROOT/'.local')
    out.mkdir(parents=True, exist_ok=True)
    pre = json.loads((ROOT/'wave0/0A_preflight.json').read_text())
    fonts = {k:pathlib.Path(pre['sf2'][k]['path']) for k in ['generaluser','symphony','salamander']}
    fonts['rhodes'] = ROOT.parent/'music_agent_core/build/v24_jazz_demo/isolation/integration-workspace/sounds/jrhodes3_1977_mark1.sf2'
    pack = {'pack_id':'wave2-four-fonts','name':'Explicit four SF2 ensemble', 'version':'1.0',
            'sounds':[{'sound_id':'sf2.w2.'+key,'path':str(path)} for key,path in fonts.items()],
            'roles':{}}
    specs = {'guitar':('generaluser',0,24,0,3,-.2), 'bass':('generaluser',0,32,0,1,0),
             'drums':('generaluser',128,0,9,2,0), 'strings':('symphony',0,48,0,6,.2),
             'piano':('salamander',0,0,0,6,-.1), 'rhodes':('rhodes',0,0,0,5,.15)}
    for role,(font,bank,program,channel,gain,pan) in specs.items():
        pack['roles'][role]={'sound_id':'sf2.w2.'+font,'preset_id':f'sf2.b{bank}.p{program}',
                             'midi_channel':channel,'default_gain_db':gain,'default_pan':pan}
    manifest=out/'sound_pack.json'
    manifest.write_text(json.dumps(pack,indent=2)+'\n')
    registry=out/'sound_registry.json'
    # Permit repeated measurement runs without importing a duplicate pack.
    if registry.exists(): registry.unlink()
    packs=out/'sound_packs.json'
    if packs.exists(): packs.unlink()
    env={**os.environ,'HME_SOUND_REGISTRY':str(registry),'HME_AUDIO_BACKEND':'dummy'}
    engine=Engine(out,env)
    imported=engine.call('sound_pack_import',path=str(manifest),allow_external_paths=True)
    assert len(imported['created_sound_ids']) == 4
    results={'binary_sha256':hashlib.sha256(BIN.read_bytes()).hexdigest(),
             'fonts':{k:{'file':v.name,'bytes':v.stat().st_size,'sha256':hashlib.sha256(v.read_bytes()).hexdigest()} for k,v in fonts.items()},
             'pack':imported['pack'],'pieces':[]}
    try:
        for name,bars,meter,bpm in [('folk32',32,4,88),('waltz24',24,3,108)]:
            project=composition(name,bars,meter,bpm)
            work=out/(name+'-session')
            if work.exists(): shutil.rmtree(work)
            engine.call('create',path=str(work))
            engine.call('project_apply',mode='replace',project=project)
            engine.call('sound_pack_apply',pack_id=pack['pack_id'],apply_default_mix=True)
            # Automation values are absolute dB; preserve each pack gain through the fade.
            engine.call('project_apply',mode='merge',project={'tracks':[
                {'track_id':t['track_id'],'automation':[
                    {**a,'points':[{**p,'value':p['value']+specs[t['track_id']][4]} for p in a['points']]} if a['parameter']=='gain_db' else a
                    for a in t['automation']]} for t in project['tracks']]})
            project=engine.call('project_dump')['project']
            project_path=out/(name+'.mproj.json')
            project_path.write_text(json.dumps(project,indent=2)+'\n')
            started=time.perf_counter()
            bundle=engine.call('render_bundle',out_dir=str(out/(name+'-bundle')),track_ids='all',start_beat=0,end_beat=bars*meter,tail_seconds=1.5)
            bundle_seconds=time.perf_counter()-started
            midi=engine.call('export_midi',path=str(out/(name+'.mid')))
            stats={r['track_id']:analyze(out/(name+'-bundle')/r['artifact']) for r in [bundle['master'],*bundle['tracks']]}
            for r in [bundle['master'],*bundle['tracks']]:
                actual=stats[r['track_id']]
                assert abs(actual['peak_dbfs']-r['metrics']['peak_dbfs'])<1e-5
                assert abs(actual['rms_dbfs']-r['metrics']['rms_dbfs'])<1e-5
                assert actual['clipping']==r['metrics']['clipping']
                assert actual['active_ratio']==r['metrics']['active_ratio']
                assert actual['active_ratio']>0 and actual['rms_dbfs']>-60 and not actual['clipping'], (r['track_id'], actual)
            started=time.perf_counter()
            cli=subprocess.run([str(BIN),'render',str(project_path),'-o',str(out/(name+'-cli')),'--stems','all','--midi','--json-report'],env=env,cwd=out,text=True,capture_output=True,timeout=180)
            cli_seconds=time.perf_counter()-started
            assert cli.returncode==0,(cli.stdout,cli.stderr)
            cli_report=json.loads(cli.stdout)['result']
            assert cli_report['master']['metrics']['silent'] is False
            engine.call('render_bundle',out_dir=str(out/(name+'-compare')),track_ids='all',start_samples=0,end_samples=cli_report['end_samples'])
            for track in ['master',*specs]:
                assert hashlib.sha256((out/(name+'-cli')/(track+'.wav')).read_bytes()).digest()==hashlib.sha256((out/(name+'-compare')/(track+'.wav')).read_bytes()).digest()
            assert (out/(name+'.mid')).read_bytes()==(out/(name+'-cli/project.mid')).read_bytes()
            results['pieces'].append({'name':name,'bars':bars,'meter':f'{meter}/4','bpm':bpm,'outro_bpm':bpm*.72,
                'notes':sum(len(t['notes']) for t in project['tracks']),'bundle_seconds':bundle_seconds,'cli_seconds':cli_seconds,
                'content_samples':bundle['content_samples'],'tail_samples':bundle['tail_samples'],'peak_rss_kib':engine.rss(),
                'metrics':stats,'midi':midi,'cli_master_metrics':cli_report['master']['metrics'], 'cli_equivalence':'all 7 WAVs byte-identical to JSONL at identical sample range; SMF byte-identical'})
            engine.call('close')
            print(json.dumps(results['pieces'][-1]),flush=True)
    finally:
        engine.close()
    (out/'metrics.json').write_text(json.dumps(results,indent=2)+'\n')
    return 0

if __name__=='__main__':
    raise SystemExit(main())
