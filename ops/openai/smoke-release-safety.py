import subprocess,json,os,pty,select,tempfile,stat
from pathlib import Path
r=Path(__file__).resolve().parents[2];tmp=Path(tempfile.mkdtemp(prefix='skinly-safety-'));passed=[]
base=os.environ.copy();base.pop('OPENAI_API_KEY',None);base.pop('SKINLY_ALLOW_PAID_SMOKE',None)
cmd=['node','--import','tsx','scripts/smoke-openai-live.ts']
def call(args,folder=None):
 e=base.copy()
 if folder:e['SKINLY_SMOKE_STATE_DIR']=str(folder)
 return subprocess.run(cmd+args,cwd=r,env=e,capture_output=True,text=True)
p=call([]);assert p.returncode==0 and json.loads(p.stdout)['paidRequests']==0;passed.append('default mode performs zero HTTP')
p=call(['--execute']);assert p.returncode and 'opt-in' in p.stderr;passed.append('execute without explicit opt-in is rejected')
state=tmp/'mock';p=call(['--mock'],state);assert p.returncode==0;d=json.loads(p.stdout);assert d['pass'] and d['totalRecordedCalls']==3 and d['chargedUsd']<.1;passed.append('synthetic mock: classifier, function call and continuation')
ledger=json.loads((state/'ledger.json').read_text());ledger['calls'][0]['chargedNanoUsd']='100000000';(state/'ledger.json').write_text(json.dumps(ledger));before=len(ledger['calls']);p=call(['--mock'],state);assert p.returncode and 'budget reached before HTTP' in p.stderr and len(json.loads((state/'ledger.json').read_text())['calls'])==before;passed.append('persistent cumulative cap blocks before HTTP')
(state/'smoke.lock').write_text('existing');p=call(['--mock'],state);assert p.returncode;passed.append('concurrent or abandoned lock fails closed')
closed=tmp/'closed';closed.mkdir();(closed/'SMOKE-CLOSED').write_text('completed')
p=call(['--mock'],closed);assert p.returncode and not (closed/'ledger.json').exists();passed.append('closed session prevents HTTP and ledger creation')
secret=tmp/'key.env';helper=r/'scripts/set-openai-key.py'
p=subprocess.run(['python3',str(helper),'--file',str(secret)],input='',text=True,capture_output=True);assert p.returncode and not secret.exists();passed.append('secret helper rejects noninteractive stdin')
fake='sk-SYNTHETIC-NOT-A-REAL-KEY-1234567890';pid,fd=pty.fork()
if pid==0:os.execvp('python3',['python3',str(helper),'--file',str(secret)])
buf=b'';sent=False
while True:
 ready,_,_=select.select([fd],[],[],10)
 if not ready:raise RuntimeError('PTY timeout')
 try:data=os.read(fd,4096)
 except OSError:break
 if not data:break
 buf+=data
 if b'(hidden):' in buf and not sent:os.write(fd,(fake+'\n').encode());sent=True
_,status=os.waitpid(pid,0);os.close(fd)
assert status==0 and fake.encode() not in buf and secret.read_text()=='OPENAI_API_KEY='+fake+'\n' and stat.S_IMODE(secret.stat().st_mode)==0o600
passed.append('interactive helper hides typed key and writes 0600')
secret.unlink()
Path('/private/tmp/skinly-rc2-safety-tests.json').write_text(json.dumps({'passed':len(passed),'failed':0,'paidCalls':0,'checks':passed},indent=2));print(json.dumps({'passed':len(passed),'failed':0,'paidCalls':0}))
