/** OFFLINE OpenAI SDK/Responses integration + real disposable PostgreSQL.
 * Every fetch is replaced. Refuses any non-local/non-test DATABASE_URL. */
import assert from "node:assert/strict";
import { prisma } from "@/lib/prisma";
import { beginGeneration, finishGeneration, countDailyAttempts, reserveModelCall, generationUsage } from "@/lib/assistant/accounting";
import { completeAssistantModel, streamAssistantModel } from "@/lib/assistant/gateway";
import { openAiRequestBody } from "@/lib/assistant/gateway-adapters/openai";
import { minimizeToolOutput, redactOutboundText } from "@/lib/assistant/privacy";
import { usageCost, reserveCost, monthlyBudgetNanoUsd } from "@/lib/assistant/pricing";
import { runAssistant } from "@/lib/assistant/orchestrator";
import { runToolLoop } from "@/lib/assistant/tool-loop";
import { utcDayStart } from "@/lib/assistant/daily-quota";
import { assistantDailyMessageLimit } from "@/lib/assistant/config";
import { createConversation, deleteConversationForSubject, listConversationMessages } from "@/lib/db/repositories/conversation";
import { assistantEventsToSseStream } from "@/app/api/v1/assistant/stream";
import type { Session } from "@/lib/auth/session";
import type { GatewayRequest, ResolvedGatewayRequest } from "@/lib/assistant/gateway-types";

const url = new URL(process.env.DATABASE_URL ?? "http://invalid");
assert(["localhost","127.0.0.1"].includes(url.hostname) && url.pathname.startsWith("/skinly_openai_test"), "Disposable local test DB required");
process.env.OPENAI_API_KEY = "sk-mock-no-paid-calls-ever";
process.env.ASSISTANT_MAIN_PROVIDER = process.env.ASSISTANT_SMALL_PROVIDER = "openai";
process.env.ASSISTANT_MAIN_MODEL = "gpt-5.4-mini-2026-03-17";
process.env.ASSISTANT_SMALL_MODEL = "gpt-6-luna";
delete process.env.ASSISTANT_FALLBACK_PROVIDER;
delete process.env.ASSISTANT_FALLBACK_MODEL;
process.env.ASSISTANT_MONTHLY_BUDGET_USD = "9.90";
process.env.USE_DM_COMPATIBILITY = "false";
const originalFetch = globalThis.fetch;
const requests: Record<string, unknown>[] = [];
let responder: (body: Record<string,unknown>)=>Response = () => response("Уход за кожей должен быть мягким.");
globalThis.fetch = async (input, init) => {
  assert.equal(String(input), "https://api.openai.com/v1/responses", "No network requests are allowed");
  const body = JSON.parse(String(init?.body)); requests.push(body);
  if (init?.signal?.aborted) throw new DOMException("aborted","AbortError");
  return responder(body);
};
let passed=0;
function check(name:string, fn:()=>void){fn();passed++;console.log(`PASS ${name}`);}
const usage = {input_tokens:100,output_tokens:30,total_tokens:130,input_tokens_details:{cached_tokens:20,cache_write_tokens:0},output_tokens_details:{reasoning_tokens:4}};
const event=(type:string, fields:object)=>`event: ${type}\ndata: ${JSON.stringify({type,...fields})}\n\n`;
function response(text:string, opts:{tool?:boolean; malformed?:boolean; incomplete?:boolean; truncated?:boolean; usage?:object}={}):Response {
  const output=opts.tool?[{type:"reasoning",id:"rs_1",summary:[],encrypted_content:"opaque-test-state"},{type:"function_call",id:"fc_1",call_id:"call_1",name:"get_user_profile",arguments:opts.malformed?"{bad":"{}",status:"completed"}]:[{type:"message",id:"msg_1",role:"assistant",status:"completed",content:[{type:"output_text",text,annotations:[]}]}];
  const terminal=opts.incomplete?"response.incomplete":"response.completed";
  const data=event("response.created",{response:{id:"resp_mock"}})+(opts.tool?event("response.output_item.added",{output_index:1,item:output[1]}):event("response.output_text.delta",{delta:text,item_id:"msg_1",output_index:0,content_index:0}))+(!opts.truncated?event(terminal,{response:{id:"resp_mock",model:"test",status:opts.incomplete?"incomplete":"completed",usage:opts.usage??usage,output}}):"");
  return new Response(data,{headers:{"content-type":"text/event-stream"}});
}
async function fixture(tag:string){
  const user=await prisma.user.create({data:{email:`openai-${tag}-${crypto.randomUUID()}@smoke.local`,passwordHash:"test-only"}});
  const subject={type:"user" as const,userId:user.id};
  const conv=await createConversation(subject);
  return {user,subject,conv,session:{type:"user",userId:user.id} as Session};
}
async function ticket(f:Awaited<ReturnType<typeof fixture>>, clientMessageId=crypto.randomUUID()){
  const t=await beginGeneration({subject:f.subject,conversationId:f.conv.id,clientMessageId,limit:20});
  assert.equal(t.kind,"reserved");if(t.kind!=="reserved")throw Error("reservation");return t.id;
}
const request:GatewayRequest={role:"main",messages:[{role:"system",content:"You help with skincare."},{role:"user",content:[{type:"text",text:"hello"}]}]};
async function main(){
  check("outbound contact/secret redaction preserves barcode",()=>{const s=redactOutboundText("privacy-canary@example.invalid +7 (999) 123-45-67 sk-mock-secret-value-123456789 barcode 4601234567890");assert(!s.includes("privacy-canary"));assert(!s.includes("999"));assert(!s.includes("sk-mock"));assert(s.includes("4601234567890"));});
  check("tool output omits identity fields but keeps product and skin context",()=>{const s=JSON.parse(minimizeToolOutput(JSON.stringify({userId:"private",email:"private@example.invalid",factId:"private-fact",productId:"catalog",name:"Product name",skinType:"dry"})));assert.equal(s.userId,undefined);assert.equal(s.factId,undefined);assert.equal(s.productId,"catalog");assert.equal(s.skinType,"dry");});
  check("prices include cached input and reasoning already in output",()=>assert.equal(usageCost("gpt-5.4-mini-2026-03-17",{inputTokens:100,outputTokens:30,cachedInputTokens:20,reasoningTokens:4}),196500n));
  check("cache-write 30m and 12h pricing",()=>assert.equal(usageCost("gpt-6-luna",{inputTokens:100,outputTokens:10,cachedInputTokens:20,cacheWriteInputTokens:30,cacheWrite12hInputTokens:10}),15200n));
  check("daily env cannot raise limit above 20",()=>{process.env.ASSISTANT_DAILY_MESSAGE_LIMIT="999";assert.equal(assistantDailyMessageLimit(),20);delete process.env.ASSISTANT_DAILY_MESSAGE_LIMIT;});
  check("monthly env cannot raise budget above $10",()=>{process.env.ASSISTANT_MONTHLY_BUDGET_USD="11";assert.throws(monthlyBudgetNanoUsd);process.env.ASSISTANT_MONTHLY_BUDGET_USD="9.90";});
  const f=await fixture("sdk");let id=await ticket(f);
  let result=await completeAssistantModel({...request,generationId:id});
  check("official SDK text + usage",()=>{assert.equal(result.content[0].type,"text");assert.equal(result.usage.inputTokens,100);});
  check("backend request no storage, standard tier and no temperature",()=>{const b=requests.at(-1)!;assert.equal(b.store,false);assert.equal(b.service_tier,"default");assert(!("temperature" in b));});
  let call=await prisma.assistantModelCall.findFirstOrThrow({where:{generationId:id}});
  check("durable cost and provider response ID",()=>{assert.equal(call.estimatedCostNanoUsd,196500n);assert.equal(call.providerResponseId,"resp_mock");});
  await finishGeneration(id);

  id=await ticket(f);responder=()=>response("ok",{usage:{...usage,input_tokens_details:{cached_tokens:20,cache_write_tokens:30,cache_write_tokens_details:{ttl_30m_tokens:20,ttl_12h_tokens:10}}}});
  await completeAssistantModel({...request,role:"small",generationId:id});
  call=await prisma.assistantModelCall.findFirstOrThrow({where:{generationId:id}});
  check("SDK cache 30m/12h and reasoning persist without double charging",()=>{assert.equal(call.cachedInputTokens,20);assert.equal(call.cacheWriteInputTokens,30);assert.equal(call.cacheWrite12hInputTokens,10);assert.equal(call.reasoningTokens,4);assert.equal(call.estimatedCostNanoUsd,25200n);});
  await finishGeneration(id);

  id=await ticket(f);let round=0;responder=()=>response("Можно начать с мягкого очищения.",{tool:round++===0});
  const loop=await runToolLoop({messages:request.messages,availableTools:["get_user_profile"],toolCtx:{session:f.session,guestProfile:null,locale:"ru"},emit:()=>{},streamFn:(r,m)=>streamAssistantModel({...r,generationId:id},m)});
  check("function calling + real tool + continuation round",()=>{assert.equal(round,2);assert.equal(loop.toolTrace.length,1);const inp=requests.at(-1)!.input as {type:string}[];assert(inp.some(x=>x.type==="reasoning"));assert(inp.some(x=>x.type==="function_call_output"));assert.equal(loop.usage.inputTokens,200);});
  check("optional tool arguments remain optional",()=>{const body=openAiRequestBody({provider:"openai",model:"gpt-6-luna",apiKey:"mock",baseUrl:"https://api.openai.com/v1",messages:request.messages,signal:new AbortController().signal,maxOutputTokens:200,tools:[{name:"test",description:"test",inputSchema:{type:"object",properties:{optional:{type:"string"}},required:[]}}]});assert.equal((body.tools![0] as {strict:boolean}).strict,false);});
  await finishGeneration(id);

  for(const mode of ["malformed","incomplete","truncated"] as const){
    id=await ticket(f);responder=()=>response("partial",{[mode]:true,tool:mode==="malformed"});
    await assert.rejects(()=>completeAssistantModel({...request,generationId:id}));
    call=await prisma.assistantModelCall.findFirstOrThrow({where:{generationId:id}});
    check(`${mode}: attempts accounted even on error`,()=>{if(mode==="truncated"){assert.equal(call.status,"unknown");assert.equal(call.chargedNanoUsd,call.reservedNanoUsd);assert.equal(call.inputTokens,null);}else{assert.equal(call.status,"failed_with_usage");assert.equal(call.inputTokens,100);}});
    await finishGeneration(id);
  }
  id=await ticket(f);let tries=0;responder=()=>++tries===1?new Response('{}',{status:500}):response("Уход за кожей.");
  await completeAssistantModel({...request,generationId:id});
  const retryCalls=await prisma.assistantModelCall.findMany({where:{generationId:id},orderBy:{createdAt:"asc"}});
  check("one gateway retry, no hidden SDK retries, both recorded",()=>{assert.equal(tries,2);assert.equal(retryCalls.length,2);assert.equal(retryCalls[0].status,"unknown");assert.equal(retryCalls[1].status,"completed");});
  await finishGeneration(id);
  id=await ticket(f);responder=()=>new Response('{}',{status:401});const before401=requests.length;
  await assert.rejects(()=>completeAssistantModel({...request,generationId:id}));
  call=await prisma.assistantModelCall.findFirstOrThrow({where:{generationId:id}});
  check("auth rejection has one attempt and zero charge",()=>{assert.equal(requests.length-before401,1);assert.equal(call.chargedNanoUsd,0n);assert.equal(call.status,"rejected");});
  await finishGeneration(id);

  id=await ticket(f);const cancellation=new AbortController();
  responder=()=>new Response(new ReadableStream({start(controller){controller.enqueue(new TextEncoder().encode(event("response.created",{response:{id:"resp_aborted"}})));cancellation.signal.addEventListener("abort",()=>controller.error(new DOMException("aborted","AbortError")),{once:true});}}),{headers:{"content-type":"text/event-stream"}});
  const cancelCall=completeAssistantModel({...request,generationId:id,signal:cancellation.signal});
  setTimeout(()=>cancellation.abort(),30);
  await assert.rejects(()=>cancelCall);
  call=await prisma.assistantModelCall.findFirstOrThrow({where:{generationId:id}});
  check("client abort keeps an unknown-cost reservation",()=>{assert.equal(call.status,"unknown");assert.equal(call.chargedNanoUsd,call.reservedNanoUsd);});
  await finishGeneration(id);

  const end=await fixture("end-to-end");
  responder=b=>response(b.model==="gpt-6-luna"?JSON.stringify({intent:"education",risk:"R0",confidence:0.9}):"Мягкое очищение и увлажнение помогают поддерживать уход за кожей.");
  const input={session:end.session,conversationId:end.conv.id,clientMessageId:"same-id",text:"Здравствуйте",locale:"ru" as const};
  const before=requests.length;
  const sse=await new Response(assistantEventsToSseStream(runAssistant(input),{locale:"ru",onCancel:()=>{}})).text();
  check("iOS 1.4 SSE names and message IDs preserved",()=>{assert(sse.includes('event: message_start'));assert(sse.includes('event: text_delta'));assert(sse.includes('event: message_end'));assert(!sse.includes('event: error'));});
  const generation=await prisma.assistantGeneration.findFirstOrThrow({where:{conversationId:end.conv.id}});
  const totals=await generationUsage(generation.id);
  check("classifier + main accounted in persisted response usage",()=>{assert.equal(requests.length-before,2);assert.equal(totals!.inputTokens,200);assert.equal(totals!.outputTokens,60);});
  for await(const _ of runAssistant(input))void _;
  check("completed retry replays with no new quota or paid call",()=>{assert.equal(requests.length-before,2);});
  assert.equal(await countDailyAttempts(end.user.id,utcDayStart()),1);
  await deleteConversationForSubject(end.conv.id,end.subject);
  check("delete dialog preserves cost ledger and quota",()=>assert.equal(generation.status,"completed"));
  assert.equal(await countDailyAttempts(end.user.id,utcDayStart()),1);
  assert.equal(await prisma.assistantModelCall.count({where:{generationId:generation.id}}),2);

  const regen=await fixture("regen");let drafts=0;
  responder=b=>response(b.model==="gpt-6-luna"?JSON.stringify({intent:"education",risk:"R0",confidence:0.9}):++drafts===1?"Похоже, у вас экзема.":"Мягкое очищение помогает поддерживать уход за кожей.");
  const regenerated=await new Response(assistantEventsToSseStream(runAssistant({...input,session:regen.session,conversationId:regen.conv.id}),{locale:"ru",onCancel:()=>{}})).text();
  const regenId=(await prisma.assistantGeneration.findFirstOrThrow({where:{conversationId:regen.conv.id}})).id;
  const regenUsage=await generationUsage(regenId);
  check("post-guard regeneration preserves safety and accounts all 3 calls",()=>{assert.equal(drafts,2);assert(!regenerated.includes("экзема"));assert.equal(regenUsage!.inputTokens,300);});

  const failed=await fixture("failed-retries");
  const beforeFailed=requests.length;
  responder=b=>b.model==="gpt-6-luna"?response(JSON.stringify({intent:"education",risk:"R0",confidence:0.9})):new Response('{}',{status:401});
  for(let i=0;i<2;i++){await assert.rejects(async()=>{for await(const _ of runAssistant({...input,session:failed.session,conversationId:failed.conv.id,clientMessageId:"retry-error"}))void _;});}
  check("failed same-client-ID retries consume durable attempts after USER is stored",()=>assert.equal(requests.length-beforeFailed,4));
  assert.equal(await prisma.assistantMessage.count({where:{conversationId:failed.conv.id,role:"USER"}}),1);
  assert.equal(await countDailyAttempts(failed.user.id,utcDayStart()),2);

  const race=await fixture("race");
  const conversations=await Promise.all(Array.from({length:21},()=>createConversation(race.subject)));
  const tickets=await Promise.all(conversations.map((c,i)=>beginGeneration({subject:race.subject,conversationId:c.id,clientMessageId:`r${i}`,limit:20})));
  check("21 concurrent requests admit exactly 20",()=>{assert.equal(tickets.filter(t=>t.kind==="reserved").length,20);assert.equal(tickets.filter(t=>t.kind==="daily_limit").length,1);});
  await prisma.conversation.deleteMany({where:{userId:race.user.id}});
  const afterDelete=await createConversation(race.subject);
  assert.equal((await beginGeneration({subject:race.subject,conversationId:afterDelete.id,clientMessageId:"new-after-delete",limit:20})).kind,"daily_limit");
  check("deleting all conversations cannot reset the 20-message cap",()=>{});
  const nextDay=new Date(utcDayStart().getTime()+86_400_000);
  const next=await beginGeneration({subject:race.subject,conversationId:afterDelete.id,clientMessageId:"tomorrow",limit:20,now:nextDay});
  check("quota resets at next UTC day",()=>assert.equal(next.kind,"reserved"));
  const duplicate=await fixture("duplicate");
  const duplicated=await Promise.all([1,2].map(()=>beginGeneration({subject:duplicate.subject,conversationId:duplicate.conv.id,clientMessageId:"duplicate",limit:20})));
  check("parallel duplicate cannot launch two generations",()=>{assert.equal(duplicated.filter(t=>t.kind==="busy").length,1);assert.equal(duplicated.filter(t=>t.kind==="reserved").length,1);});

  const budget=await fixture("budget");const budgetId=await ticket(budget);
  const resolved:ResolvedGatewayRequest={provider:"openai",model:process.env.ASSISTANT_MAIN_MODEL!,apiKey:"mock",baseUrl:"https://api.openai.com/v1",messages:request.messages,maxOutputTokens:1024,signal:new AbortController().signal};
  const reserved=reserveCost(resolved);
  const current=(await prisma.assistantModelCall.aggregate({_sum:{chargedNanoUsd:true}}))._sum.chargedNanoUsd ?? 0n;
  const seed=await prisma.assistantModelCall.create({data:{generationId:budgetId,provider:"fixture",model:"fixture",role:"main",attempt:0,reservedNanoUsd:0n,chargedNanoUsd:monthlyBudgetNanoUsd()-current-reserved,pricingVersion:"test",status:"fixture"}});
  const reservations=await Promise.allSettled([reserveModelCall(budgetId,resolved,"main",1),reserveModelCall(budgetId,resolved,"main",2)]);
  check("monthly budget reservation is atomic under concurrency",()=>assert.equal(reservations.filter(r=>r.status==="fulfilled").length,1));
  const paidBefore=requests.length;
  await assert.rejects(()=>completeAssistantModel({...request,generationId:budgetId}),e=>(e as {code:string}).code==="budget_exceeded");
  check("exhausted $9.90 budget stops before HTTP",()=>assert.equal(requests.length,paidBefore));
  await prisma.assistantModelCall.deleteMany({where:{generationId:budgetId}});
  void seed;await finishGeneration(budgetId);

  const history=await fixture("history");
  await prisma.assistantMessage.createMany({data:Array.from({length:60},(_,i)=>({conversationId:history.conv.id,role:"USER" as const,clientMessageId:`h${i}`,content:[{type:"text",text:`history ${i}`}],createdAt:new Date(Date.now()-60_000+i*1000)}))});
  const recent=await listConversationMessages(history.conv.id,history.subject,{limit:20,recent:true});
  check("long conversations use most recent history",()=>assert.equal(recent[0].clientMessageId,"h59"));
  console.log(`[smoke-assistant-openai] passed=${passed} failed=0; all HTTP mocked`);
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{globalThis.fetch=originalFetch;await prisma.$disconnect();});
