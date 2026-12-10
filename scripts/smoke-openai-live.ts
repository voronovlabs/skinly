/** Opt-in synthetic smoke. Default is a NO-NETWORK plan; persistent lifetime cap $0.10. */
import fs from "node:fs";
import path from "node:path";
import { openAiAdapter } from "@/lib/assistant/gateway-adapters/openai";
import { reserveCost, usageCost, PRICING_VERSION } from "@/lib/assistant/pricing";
import { AssistantGatewayError, type ResolvedGatewayRequest } from "@/lib/assistant/gateway-types";
import type { AssistantUsage } from "@/lib/assistant/types";

const CAP=100_000_000n;
const args=new Set(process.argv.slice(2));
const mock=args.has("--mock");
const execute=args.has("--execute");
const dir=process.env.SKINLY_SMOKE_STATE_DIR;
const basic=(model:string):ResolvedGatewayRequest=>({provider:"openai",model,apiKey:"not-loaded",baseUrl:"https://api.openai.com/v1",signal:AbortSignal.timeout(30_000),maxOutputTokens:192,messages:[{role:"system",content:"Use only this synthetic test. Do not use personal data."},{role:"user",content:[{type:"text",text:"Reply with the word SYNTHETIC_OK."}]}]});
const small={...basic("gpt-6-luna"),responseFormat:{type:"json" as const},messages:[{role:"system" as const,content:'Classify this synthetic skincare query. Return JSON only: {"intent":"education"}.'},{role:"user" as const,content:[{type:"text" as const,text:"Why does a synthetic skincare routine include moisturizer?"}]}]};
const main={...basic("gpt-5.4-mini-2026-03-17"),tools:[{name:"echo_test",description:"Echo synthetic test text; no database, web or personal data.",inputSchema:{type:"object",properties:{text:{type:"string",enum:["SYNTHETIC_OK"]}},required:["text"],additionalProperties:false}}],messages:[{role:"system" as const,content:"This is a synthetic function-calling smoke test. Call echo_test exactly once with text SYNTHETIC_OK. After its result, reply SYNTHETIC_OK."},{role:"user" as const,content:[{type:"text" as const,text:"Run the synthetic test."}]}]};
if(!mock&&!execute){console.log(JSON.stringify({mode:"plan",paidRequests:0,models:[small.model,main.model],maxCalls:3,outputCapPerCall:192,sdkRetries:0,store:false,lifetimeBudgetUsd:0.10,firstTwoReservationsUsd:Number(reserveCost(small)+reserveCost(main))/1e9,followupReservedBeforeSending:true,pricingVersion:PRICING_VERSION}));process.exit(0);}
if(execute&&(mock||process.env.SKINLY_ALLOW_PAID_SMOKE!=="explicit"))throw Error("Explicit paid-smoke opt-in required; no key read and no HTTP sent");
if(!dir||!path.isAbsolute(dir))throw Error("Absolute SKINLY_SMOKE_STATE_DIR required");
fs.mkdirSync(dir,{recursive:true,mode:0o700});
if(fs.existsSync(path.join(dir,"SMOKE-CLOSED")))throw Error("Completed smoke session; explicit review required before any further requests");
const lock=path.join(dir,"smoke.lock"),file=path.join(dir,"ledger.json");
if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw Error("Refusing symlink ledger");
const lockFd=fs.openSync(lock,"wx",0o600);fs.writeSync(lockFd,String(process.pid));fs.fsyncSync(lockFd);
type Call={model:string;status:string;reservedNanoUsd:string;chargedNanoUsd:string;usage?:AssistantUsage;responseId?:string;errorCode?:string};
let ledger:{version:number;capNanoUsd:string;pricingVersion:string;calls:Call[]}={version:1,capNanoUsd:String(CAP),pricingVersion:PRICING_VERSION,calls:[]};
function save(){const temp=file+".tmp";const fd=fs.openSync(temp,"w",0o600);fs.writeSync(fd,JSON.stringify(ledger,null,2));fs.fsyncSync(fd);fs.closeSync(fd);fs.renameSync(temp,file);const parent=fs.openSync(dir!,"r");fs.fsyncSync(parent);fs.closeSync(parent);}
const originalFetch=globalThis.fetch;
if(mock){globalThis.fetch=async(input,init)=>{
 if(String(input)!=="https://api.openai.com/v1/responses")throw Error("Mock forbids all networking");
 const body=JSON.parse(String(init?.body));if(body.store!==false)throw Error("store must be false");
 const tool=body.model===main.model&&body.tools?.length;
 const text=body.model===small.model?'{"intent":"education"}':"SYNTHETIC_OK";
 const output=tool?[{type:"function_call",id:"fc_mock",call_id:"call_mock",name:"echo_test",arguments:'{"text":"SYNTHETIC_OK"}',status:"completed"}]:[{type:"message",id:"msg_mock",role:"assistant",status:"completed",content:[{type:"output_text",text,annotations:[]}]}];
 const event=(type:string,data:object)=>`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`;
 return new Response((tool?"":event("response.output_text.delta",{delta:text}))+event("response.completed",{response:{id:"resp_mock",output,usage:{input_tokens:100,output_tokens:30,input_tokens_details:{cached_tokens:20,cache_write_tokens:30,cache_write_tokens_details:{ttl_30m_tokens:20,ttl_12h_tokens:10}},output_tokens_details:{reasoning_tokens:4}}}}),{headers:{"content-type":"text/event-stream"}});
};}
async function call(request:ResolvedGatewayRequest){
 const reserve=reserveCost(request),spent=ledger.calls.reduce((n,c)=>n+BigInt(c.chargedNanoUsd),0n);
 if(spent+reserve>CAP)throw Error("Smoke lifetime budget reached before HTTP");
 const row:Call={model:request.model,status:"reserved",reservedNanoUsd:String(reserve),chargedNanoUsd:String(reserve)};ledger.calls.push(row);save();
 let usage:AssistantUsage|undefined;let text="";const calls:{id:string;name:string;input:unknown}[]=[];let items:unknown[]=[];
 try{
  for await(const ev of openAiAdapter.stream({...request,signal:AbortSignal.timeout(30_000),apiKey:mock?"sk-mock-smoke-no-network":process.env.OPENAI_API_KEY!.trim()})){
   if(ev.type==="usage")usage={...usage,...ev.usage};
   else if(ev.type==="response_metadata")row.responseId=ev.responseId;
   else if(ev.type==="text_delta")text+=ev.delta;
   else if(ev.type==="tool_call_end")calls.push(ev);
   else if(ev.type==="continuation")items=ev.items;
  }
  row.status="completed";
  return {text,calls,items};
 }catch(e){row.status="unknown";row.errorCode=e instanceof AssistantGatewayError?(e.providerCode??e.code):"local_error";if(!usage&&e instanceof AssistantGatewayError&&e.requestRejected){row.status="rejected";row.chargedNanoUsd="0";}throw Error(`Synthetic smoke failed: ${row.errorCode}`);
 }finally{
  if(usage){row.usage=usage;try{row.chargedNanoUsd=String(usageCost(request.model,usage));if(row.status==="unknown")row.status="failed_with_usage";}catch{row.status="unknown";}}
  save();
 }
}
async function run(){
 if(fs.existsSync(file)){ledger=JSON.parse(fs.readFileSync(file,"utf8"));if(ledger.version!==1||ledger.capNanoUsd!==String(CAP)||ledger.pricingVersion!==PRICING_VERSION||!Array.isArray(ledger.calls))throw Error("Unknown ledger format/prices; review required");for(const c of ledger.calls)if(BigInt(c.chargedNanoUsd)<0n)throw Error("Invalid ledger");}
 if(!mock&&!process.env.OPENAI_API_KEY?.trim())throw Error("Backend key missing; no HTTP sent");
 const classification=await call(small);if(JSON.parse(classification.text).intent!=="education")throw Error("Unexpected synthetic classification");
 const tool=await call(main);if(tool.calls.length!==1||tool.calls[0].name!=="echo_test"||(tool.calls[0].input as {text:string}).text!=="SYNTHETIC_OK")throw Error("Unexpected synthetic function call; no tool executed");
 const follow={...basic(main.model),messages:[...main.messages,{role:"assistant" as const,content:[],providerState:{provider:"openai" as const,items:tool.items}},{role:"tool" as const,toolCallId:tool.calls[0].id,name:"echo_test",content:'{"text":"SYNTHETIC_OK"}'}]};
 const result=await call(follow);if(!result.text.includes("SYNTHETIC_OK"))throw Error("Unexpected synthetic final answer");
 console.log(JSON.stringify({mode:mock?"mock":"live",pass:true,totalRecordedCalls:ledger.calls.length,chargedUsd:Number(ledger.calls.reduce((n,c)=>n+BigInt(c.chargedNanoUsd),0n))/1e9,budgetUsd:0.1}));
}
run().catch(e=>{console.error(e instanceof Error?e.message:"Synthetic smoke failed");process.exitCode=1;}).finally(()=>{globalThis.fetch=originalFetch;fs.closeSync(lockFd);fs.unlinkSync(lock);});
