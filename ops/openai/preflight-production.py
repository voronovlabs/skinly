#!/usr/bin/env python3
"""Read-only cutover preflight; no secrets or full Compose config are printed."""
import argparse,hashlib,json,os,stat,subprocess
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--production-dir',default='/opt/skinly');p.add_argument('--release-dir',required=True);p.add_argument('--manifest',required=True);p.add_argument('--key-file',default='/home/maksim/.config/skinly/openai.env');a=p.parse_args()
prod=Path(a.production_dir);rc=Path(a.release_dir);manifest=json.loads(Path(a.manifest).read_text())
def get(argv,env=None):
 r=subprocess.run(argv,capture_output=True,text=True,env=env)
 if r.returncode:raise SystemExit('Preflight command failed; no captured output printed: '+argv[0])
 return r.stdout
assert get(['git','-C',str(rc),'rev-parse','HEAD']).strip()==manifest['sourceCommit'],'Release source revision changed'
assert not get(['git','-C',str(rc),'status','--porcelain']).strip(),'Release checkout is not clean'
assert hashlib.sha256((rc/'package-lock.json').read_bytes()).hexdigest()==manifest['packageLockSha256'],'Release lockfile changed'
key=Path(a.key_file);assert not key.is_symlink() and key.is_file(),'Backend key file missing or symlink'
assert stat.S_IMODE(key.stat().st_mode)==0o600,'Key file must have mode 0600'
assert key.stat().st_uid==os.getuid(),'Key file must belong to deployment user'
assert key.read_text().startswith('OPENAI_API_KEY=sk-'),'Backend key file format invalid'
for item in manifest['images'].values():
 info=json.loads(get(['docker','image','inspect',item['tag']]))[0]
 assert info['Id']==item['id'],'Loaded release image differs from verified artifact'
old=json.loads(get(['docker','inspect','skinly-web']))[0]
assert old['Image']==manifest['rollback']['webImageId'],'Running production image changed; refresh rollback snapshot'
db=json.loads(get(['docker','inspect','skinly-postgres']))[0]
assert any(m['Destination']=='/var/lib/postgresql/data' and m['Source']=='/srv/skinly/postgres' for m in db['Mounts']),'Unexpected production database mount'
env=os.environ.copy();env.update(SKINLY_RELEASE_IMAGE=manifest['images']['web']['tag'],SKINLY_TOOLS_IMAGE=manifest['images']['tools']['tag'],OPENAI_ENV_FILE=str(key),ASSISTANT_ENABLED='false',SKINLY_ASSISTANT_BUDGET_USD='9.90')
cmd=['docker','compose','-p','skinly','--project-directory',str(prod),'--env-file',str(prod/'.env'),'-f',str(prod/'docker-compose.yml'),'-f',str(prod/'docker-compose.prod.yml'),'-f',str(rc/'docker-compose.openai.yml'),'-f',str(rc/'ops/openai/docker-compose.release.yml')]
c=json.loads(get(cmd+['--profile','release','config','--format','json'],env))
w=c['services']['web'];assert w['image']==manifest['images']['web']['tag']
assert any(str(x.get('published'))=='3000' and x.get('host_ip')=='127.0.0.1' for x in w['ports']),'Web must remain loopback-only'
assert w['environment']['ASSISTANT_ENABLED']=='false'
assert w['environment']['ASSISTANT_MAIN_MODEL']=='gpt-5.4-mini-2026-03-17'
assert w['environment']['ASSISTANT_SMALL_MODEL']=='gpt-6-luna'
assert w['environment']['ASSISTANT_DAILY_MESSAGE_LIMIT']=='20' and w['environment']['ASSISTANT_MONTHLY_BUDGET_USD']=='9.90'
assert not c['services']['release-tools'].get('volumes'),'Migration image must use its own schema'
assert any(v.get('source')=='/srv/skinly/postgres' and v['target']=='/var/lib/postgresql/data' for v in c['services']['postgres']['volumes'])
q='BEGIN READ ONLY; SELECT migration_name,checksum FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name; COMMIT;'
rows=get(['docker','exec','skinly-postgres','psql','-X','-qAt','-U','skinly','-d','skinly','-v','ON_ERROR_STOP=1','-c',q]).strip().splitlines()
assert len(rows)==9,'Expected nine pre-cutover migrations; investigate changed state'
exceptions=[]
for row in rows:
 name,digest=row.split('|');actual=hashlib.sha256((rc/'prisma/migrations'/name/'migration.sql').read_bytes()).hexdigest()
 if digest!=actual:
  assert (name,digest,actual)==('20260508165210_phase6_domain','94d56cedb450e827f67b93f5e5448b33204398df001bfd19c8c7b01aa82e48f6','78515efb144d11c219c9cca1c3eb961ced2260bdfa25229da563cf643c109d4d'),'New historical migration mismatch'
  exceptions.append(name)
print(json.dumps({'pass':True,'productionChanged':False,'keyPrinted':False,'newMigrationPending':'20261210010000_assistant_accounting','knownHistoricalChecksumException':exceptions}))
