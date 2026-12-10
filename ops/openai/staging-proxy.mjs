import http from 'node:http';
for(const [port,target] of [[3000,'skinly-openai-rc2-web'],[3001,'skinly-openai-rc2-peer']]){
 http.createServer((req,res)=>{
  // One upstream connection per request avoids stale pooled sockets after SSE.
  const proxy=http.request({hostname:target,port:3000,path:req.url,method:req.method,headers:req.headers,agent:false},upstream=>{res.writeHead(upstream.statusCode,upstream.headers);upstream.pipe(res);});
  proxy.on('error',()=>{if(!res.headersSent)res.writeHead(503);res.end('staging upstream unavailable');});
  req.on('aborted',()=>proxy.destroy());req.pipe(proxy);
 }).listen(port,'0.0.0.0');
}
