/** Cross-process PostgreSQL lock checks. ONLY a disposable local test DB; no HTTP. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { prisma } from "@/lib/prisma";
import { beginGeneration, reserveModelCall } from "@/lib/assistant/accounting";
import { monthlyBudgetNanoUsd, reserveCost } from "@/lib/assistant/pricing";
import type { ResolvedGatewayRequest } from "@/lib/assistant/gateway-types";
const url=new URL(process.env.DATABASE_URL??"http://invalid");
assert(["127.0.0.1","localhost"].includes(url.hostname)&&url.pathname.startsWith("/skinly_openai_test"));
globalThis.fetch=async()=>{throw Error("No network in accounting test");};
const req:ResolvedGatewayRequest={provider:"openai",model:"gpt-5.4-mini-2026-03-17",apiKey:"unused",baseUrl:"https://api.openai.com/v1",messages:[{role:"user",content:[{type:"text",text:"Synthetic concurrency check"}]}],maxOutputTokens:192,signal:new AbortController().signal};
process.env.ASSISTANT_MONTHLY_BUDGET_USD??="10";
const run=promisify(execFile);
async function worker(payload:object){const {stdout}=await run(process.execPath,["--import","tsx","scripts/smoke-release-accounting.ts","--worker",JSON.stringify(payload)],{env:process.env,maxBuffer:100000});return JSON.parse(stdout.trim());}
async function main(){
 if(process.argv[2]==="--worker"){
  const p=JSON.parse(process.argv[3]);
  if(p.kind==="daily")console.log(JSON.stringify(await Promise.all(p.conversations.map((id:string)=>beginGeneration({subject:{type:"user",userId:p.userId},conversationId:id,clientMessageId:id,limit:20})))));
  else {try{await reserveModelCall(p.generationId,req,"main",1);console.log(JSON.stringify({kind:"reserved"}));}catch(e){console.log(JSON.stringify({kind:(e as {code:string}).code}));}}
  return;
 }
 const user=await prisma.user.create({data:{email:`race-${crypto.randomUUID()}@synthetic.invalid`,passwordHash:"synthetic"}});
 const conversations=await Promise.all(Array.from({length:21},()=>prisma.conversation.create({data:{userId:user.id}})));
 const results=(await Promise.all(Array.from({length:7},(_,i)=>worker({kind:"daily",userId:user.id,conversations:conversations.slice(i*3,i*3+3).map(c=>c.id)})))).flat();
 assert.equal(results.filter((x:{kind:string})=>x.kind==="reserved").length,20);assert.equal(results.filter((x:{kind:string})=>x.kind==="daily_limit").length,1);
 await prisma.conversation.deleteMany({where:{userId:user.id}});assert.equal(await prisma.assistantGeneration.count({where:{subjectKey:`user:${user.id}`}}),20);
 console.log("PASS seven processes: 21 concurrent admissions -> exactly 20; deletion preserves quota");
 const b=await prisma.user.create({data:{email:`budget-${crypto.randomUUID()}@synthetic.invalid`,passwordHash:"synthetic"}});
 const ids:string[]=[];
 for(let i=0;i<8;i++){const c=await prisma.conversation.create({data:{userId:b.id}});const t=await beginGeneration({subject:{type:"user",userId:b.id},conversationId:c.id,clientMessageId:c.id,limit:20});assert.equal(t.kind,"reserved");if(t.kind==="reserved")ids.push(t.id);}
 const now=new Date();const month=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),1));
 const used=(await prisma.assistantModelCall.aggregate({where:{createdAt:{gte:month}},_sum:{chargedNanoUsd:true}}))._sum.chargedNanoUsd??0n;
 const reserve=reserveCost(req),cap=monthlyBudgetNanoUsd();assert(used+reserve<cap);
 await prisma.assistantModelCall.create({data:{generationId:ids[0],provider:"test",model:"fixture",role:"main",attempt:0,reservedNanoUsd:0n,chargedNanoUsd:cap-used-reserve,pricingVersion:"test",status:"fixture"}});
 const budget=await Promise.all(ids.map(generationId=>worker({kind:"budget",generationId})));
 assert.equal(budget.filter(x=>x.kind==="reserved").length,1);assert.equal(budget.filter(x=>x.kind==="budget_exceeded").length,7);
 const total=(await prisma.assistantModelCall.aggregate({where:{createdAt:{gte:month}},_sum:{chargedNanoUsd:true}}))._sum.chargedNanoUsd;
 assert.equal(total,cap);
 console.log(`PASS eight processes: exactly one remaining reservation admitted; total never above $${Number(cap)/1e9}`);
 await prisma.assistantModelCall.deleteMany({where:{generationId:{in:ids}}});
 console.log("[smoke-release-accounting] passed=2 failed=0; separate processes, zero model requests");
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>prisma.$disconnect());
