"""Run the release's assistant suites on disposable RC2 databases; no external HTTP."""
import argparse,json,subprocess,time
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--image',required=True);p.add_argument('--evidence',required=True);a=p.parse_args()
assert a.image.startswith('skinly-openai-tools:rc2-')
e=Path(a.evidence).resolve();e.mkdir(parents=True,exist_ok=True);(e/'runtime').mkdir(exist_ok=True)
suites=['smoke-assistant-db','smoke-assistant-core','smoke-assistant-gateway','smoke-assistant-tools','smoke-assistant-prompts','smoke-assistant-orchestrator','smoke-assistant-pick','smoke-assistant-daily-quota','smoke-assistant-api','smoke-assistant-mutations','smoke-assistant-openai','smoke-assistant-openai-errors','smoke-release-accounting']
jobs=[(s,['node','--import','tsx','scripts/'+s+'.ts']) for s in suites]
jobs += [('eval-golden',['node','--import','tsx','scripts/eval-assistant.ts','--output','/evidence/eval-golden.json']),('eval-compat',['node','--import','tsx','scripts/eval-assistant.ts','--compat-regression','--output','/evidence/eval-compat.json'])]
results=[]
for name,command in jobs:
 db='skinly_openai_test_rc2_plain' if name in ['smoke-assistant-orchestrator','eval-golden'] else 'skinly_openai_test_rc2'
 base=['docker','run','--rm','--platform','linux/amd64','--network','container:skinly-openai-rc2-postgres','--read-only','--tmpfs','/tmp','--cap-drop','ALL','--security-opt','no-new-privileges',
  '-e','DATABASE_URL=postgresql://skinly_stage:local-staging-only-not-production@127.0.0.1:5432/'+db+'?schema=public',
  '-e','NODE_OPTIONS=--import=/app/ops/openai/offline-guard.mjs',
  '-e','NODE_ENV=test',
  '-e','AUTH_SECRET=synthetic-offline-auth-secret-never-production',
  '-e','ASSISTANT_MONTHLY_BUDGET_USD=9.90','-e','ASSISTANT_EVAL_LIVE=0','-e','ASSISTANT_EVAL_JUDGE=0',
  '-v',str(e/'runtime')+':/evidence','-v',str(e/'runtime')+':/app/reports',a.image]
 start=time.monotonic()
 with (e/(name+'.log')).open('w') as log:r=subprocess.run(base+command,stdout=log,stderr=log)
 result={'suite':name,'database':db,'exitCode':r.returncode,'seconds':round(time.monotonic()-start,2)};results.append(result)
 (e/'full-suite-results.json').write_text(json.dumps(results,indent=2));print(json.dumps(result),flush=True)
raise SystemExit(1 if any(x['exitCode'] for x in results) else 0)
