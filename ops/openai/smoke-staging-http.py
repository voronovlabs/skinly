import urllib.request,urllib.error,json,uuid,concurrent.futures
from pathlib import Path
A='http://127.0.0.1:3310';B='http://127.0.0.1:3312';passed=[]
def req(method,path,body=None,token=None,base=A):
 data=None if body is None else json.dumps(body).encode()
 headers={'Content-Type':'application/json'}
 if token:headers['Authorization']='Bearer '+token
 r=urllib.request.Request(base+path,data=data,headers=headers,method=method)
 try:
  with urllib.request.urlopen(r,timeout=45) as s:return s.status,s.headers.get('content-type',''),s.read().decode()
 except urllib.error.HTTPError as e:return e.code,e.headers.get('content-type',''),e.read().decode()
def check(name,condition):
 assert condition,name;passed.append(name);print('PASS',name,flush=True)
def j(method,path,body=None,token=None,base=A):
 status,ctype,text=req(method,path,body,token,base)
 try:return status,json.loads(text)
 except json.JSONDecodeError:raise RuntimeError(f'Non-JSON response: {method} {path}: status={status} type={ctype} bytes={len(text)}')
def user():
 status,b=j('POST','/api/v1/auth/register',{'email':'rc2-'+uuid.uuid4().hex+'@synthetic.invalid','password':'Synthetic-Only-Password-123','name':'Synthetic RC2'})
 assert status in (200,201);return b['accessToken'],b['user']['id']
def conv(t,base=A):
 status,b=j('POST','/api/v1/assistant/conversations',{},t,base);assert status in (200,201);return b.get('conversation',b)['id']
def sse(text):
 out=[]
 for block in text.split('\n\n'):
  typ=next((l[7:] for l in block.splitlines() if l.startswith('event: ')),None)
  data=next((l[6:] for l in block.splitlines() if l.startswith('data: ')),None)
  if typ and data:out.append((typ,json.loads(data)))
 return out
check('unauthenticated mobile API stays 401',req('GET','/api/v1/me')[0]==401)
t,uid=user();check('register bearer contract',bool(t and uid))
check('me works on second replica',j('GET','/api/v1/me',token=t,base=B)[0]==200)
status,profile=j('PUT','/api/v1/me/beauty-profile',{'skinType':'dry','sensitivity':'mild','concerns':[],'avoidedList':[],'goal':'hydration','completion':100},t)
check('profile lowercase contract',status==200 and profile['skinType']=='dry')
status,products=j('GET','/api/v1/products?limit=2');check('production catalog readable in staging',status==200 and len(products['items'])==2)
p=products['items'][0];check('canonical product lookup',req('GET','/api/v1/products/'+p['id'],token=t)[0]==200)
c=conv(t);payload={'clientMessageId':'synthetic-http-1','text':'Здравствуйте. privacy-canary@example.invalid','locale':'ru'}
status,ctype,body=req('POST',f'/api/v1/assistant/conversations/{c}/messages',payload,t);events=sse(body);types=[e[0] for e in events]
check('real production image SSE with mocked SDK',status==200 and 'text/event-stream' in ctype and types[0]=='message_start' and types[-1]=='message_end' and 'error' not in types)
usage=events[-1][1]['usage'];check('all classifier/main/cache/reasoning usage returned',usage['inputTokens']==200 and usage['outputTokens']==60 and usage['cachedInputTokens']==40 and usage['cacheWriteInputTokens']==60 and usage['reasoningTokens']==8)
Path('/private/tmp/skinly-rc2-actual.sse').write_text(body)
_,_,again=req('POST',f'/api/v1/assistant/conversations/{c}/messages',payload,t,base=B)
check('idempotent replay across replicas',sse(again)[0][1]['messageId']==events[0][1]['messageId'])
status,hist=j('GET',f'/api/v1/assistant/conversations/{c}',token=t)
check('history hides internal model fields',status==200 and 'promptVersion' not in json.dumps(hist) and 'passwordHash' not in json.dumps(hist))
t2,_=user();check('ownership unchanged',req('GET',f'/api/v1/assistant/conversations/{c}',token=t2)[0]==404)
qt,qu=user();cs=[conv(qt, A if i%2==0 else B) for i in range(30)]
def send(i):return req('POST',f'/api/v1/assistant/conversations/{cs[i]}/messages',{'clientMessageId':'race-'+str(i),'text':'Здравствуйте','locale':'ru'},qt,base=A if i%2==0 else B)
with concurrent.futures.ThreadPoolExecutor(max_workers=30) as pool:results=list(pool.map(send,range(30)))
ok=sum('message_end' in [e[0] for e in sse(body)] for status,ct,body in results)
blocked=sum(status==429 or any(e[0]=='error' and e[1]['error']['code']=='daily_limit' for e in sse(body)) for status,ct,body in results)
check('30 HTTP requests / two replicas admit exactly 20',ok==20 and blocked==10)
for c in cs:assert req('DELETE',f'/api/v1/assistant/conversations/{c}',token=qt)[0]==200
nc=conv(qt);status,ct,body=req('POST',f'/api/v1/assistant/conversations/{nc}/messages',{'clientMessageId':'after-delete','text':'Здравствуйте'},qt)
check('delete all dialogs does not reset HTTP quota',status==429 and json.loads(body)['error']['fields']['kind']=='daily')
et,eu=user();ec=conv(et)
status,ctype,body=req('POST',f'/api/v1/assistant/conversations/{ec}/messages',{'clientMessageId':'schema-error','text':'Здравствуйте. RC2_SCHEMA_ERROR','locale':'ru'},et)
check('HTTP 200/SSE provider validation maps to controlled API error',status==200 and any(e[0]=='error' for e in sse(body)) and 'invalid_function_parameters' not in body)
# Identifiers are synthetic and used only for read-only SQL verification by the runner.
Path('/private/tmp/skinly-rc2-error-fixture.json').write_text(json.dumps({'conversationId':ec,'userId':eu}))
Path('/private/tmp/skinly-rc2-http-report.json').write_text(json.dumps({'passed':len(passed),'failed':0,'checks':passed,'quota_admitted':ok,'quota_blocked':blocked,'paid_calls':0},ensure_ascii=False,indent=2))
print('[staging-http] passed='+str(len(passed))+' failed=0',flush=True)
