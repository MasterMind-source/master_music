#!/usr/bin/env python3
"""Run unchanged integration tests with a read-only host and isolated writable state."""
import argparse,hashlib,json,os,pathlib,re,shutil,subprocess,time
ROOT=pathlib.Path(__file__).resolve().parents[1]
INTEGRATION=ROOT.parent/'music_integration'
CASES=[
 ('real_engine_mcp.test.ts','real MCP demo|I02 MCP'),
 ('i03_analysis.test.ts','I03 real Ardour MCP'),
 ('i09_v23a_review.test.ts','P1.10 MCP profiles'),
 ('i10_arranger_and_jazz.test.ts','I10 real Engine'),
 ('i11_generalized_arranger_and_learning.test.ts','I11 real Engine'),
 ('i12_v30_calibration_and_audit.test.ts','real Engine calibration'),
 ('i13_v30_arrangement_spec_and_seams.test.ts','I13 real Engine'),
 ('j2_audition.test.ts','J2 EngineAdapter'),
]
def main():
 p=argparse.ArgumentParser();p.add_argument('--mock',action='store_true');p.add_argument('--case');args=p.parse_args()
 lane=ROOT/'.local/integration';lane.mkdir(parents=True,exist_ok=True)
 for name in ['tmp','build','config','cache','data','state','runtime','shm']:(lane/name).mkdir(exist_ok=True)
 (lane/'runtime').chmod(0o700)
 lane_integration=lane/'music_integration'
 if not lane_integration.exists():shutil.copytree(INTEGRATION,lane_integration,copy_function=shutil.copy2)
 mounts=['bwrap','--die-with-parent','--unshare-net','--ro-bind','/','/','--dev','/dev','--proc','/proc','--bind',str(lane),str(lane),'--bind',str(lane/'build'),str(lane_integration/'build'),'--bind',str(lane_integration),str(lane_integration),'--bind',str(lane/'tmp'),'/tmp','--bind',str(lane/'shm'),'/dev/shm','--ro-bind','/usr/bin/false',str(ROOT.parent/'headless_music_engine/build/headless_engine'),'--chdir',str(lane_integration)]
 env={'HME_BINARY':str(ROOT/'target/release/music-engine'),'HME_AUDIO_BACKEND':'dummy','HME_SOUND_REGISTRY':'','TMPDIR':'/tmp','XDG_CONFIG_HOME':str(lane/'config'),'XDG_CACHE_HOME':str(lane/'cache'),'XDG_DATA_HOME':str(lane/'data'),'XDG_STATE_HOME':str(lane/'state'),'XDG_RUNTIME_DIR':str(lane/'runtime')}
 for k,v in env.items():mounts+=['--setenv',k,v]
 for k in ['DISPLAY','WAYLAND_DISPLAY']:mounts+=['--unsetenv',k]
 results=[]
 cases=[(f,pat)for f,pat in CASES if args.case is None or args.case in f]
 if args.mock:
  matrix=(ROOT/'wave0/0B_op_test_matrix.md').read_text().splitlines()
  categories=[]
  for line in matrix:
   cells=[s.strip()for s in line.split('|')]
   if len(cells)>5 and cells[1].strip('`').isdigit():categories.append(cells[4])
  files=sorted(str(f.relative_to(lane_integration))for f in (lane_integration/'tests').glob('*.test.ts'))
  probe=mounts+['--','node','--test','--test-concurrency=1','--import','tsx','--test-reporter=tap','--test-name-pattern=^$',*files]
  listed=subprocess.run(probe,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=600).stdout
  names=re.findall(r'^# Subtest: (.*)$',listed,re.M)
  if len(names)!=len(categories):raise RuntimeError(f'Wave 0 matrix lists {len(categories)} tests but integration lists {len(names)}')
  selected=[re.escape(name)for name,category in zip(names,categories)if category=='Mock / 纯逻辑']
  cases=[('all_mock','^(?:'+'|'.join(selected)+')$')]
 for filename,pattern in cases:
  files=sorted(str(f.relative_to(INTEGRATION))for f in (INTEGRATION/'tests').glob('*.test.ts')) if filename=='all_mock' else ['tests/'+filename]
  command=mounts+['--','node','--test','--test-concurrency=1','--import','tsx','--test-reporter=tap','--test-name-pattern='+pattern,*files]
  started=time.monotonic();r=subprocess.run(command,text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=600)
  (lane/(filename+'.tap.txt')).write_text(r.stdout)
  counts={k:int(v)for k,v in re.findall(r'^# (pass|fail|skipped|tests) (\d+)$',r.stdout,re.M)}
  result={'file':filename,'pattern':pattern,'binary':env['HME_BINARY'],'binary_sha256':hashlib.sha256((ROOT/'target/release/music-engine').read_bytes()).hexdigest(),'elapsed_seconds':time.monotonic()-started,'exit_code':r.returncode,**counts,'log':str((lane/(filename+'.tap.txt')).relative_to(ROOT))};results.append(result);print(json.dumps(result),flush=True)
 (lane/('mock_results.json'if args.mock else'results.json')).write_text(json.dumps(results,indent=2)+'\n')
 return int(any(x['exit_code'] for x in results))
if __name__=='__main__':raise SystemExit(main())
