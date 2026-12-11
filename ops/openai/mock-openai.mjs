// Staging-only preload. Not loaded by production compose. Never forwards HTTP.
const fixedUsage={input_tokens:100,output_tokens:30,total_tokens:130,input_tokens_details:{cached_tokens:20,cache_write_tokens:30,cache_write_tokens_details:{ttl_30m_tokens:20,ttl_12h_tokens:10}},output_tokens_details:{reasoning_tokens:4}};
globalThis.fetch=async(input,init)=>{
 const url=String(input instanceof Request?input.url:input);
 if(url!=="https://api.openai.com/v1/responses")throw Error("STAGING_EXTERNAL_NETWORK_BLOCKED");
 const b=JSON.parse(String(init?.body));
 if(b.store!==false||b.service_tier!=="default")throw Error("STAGING_REQUEST_CONFIG_INVALID");
 if(!["gpt-6-luna","gpt-5.4-mini-2026-03-17"].includes(b.model))throw Error("STAGING_MODEL_NOT_ALLOWED");
 if(JSON.stringify(b).includes("privacy-canary@"))throw Error("STAGING_PRIVACY_CANARY_LEAKED");
 // Allow concurrent budget reservations to overlap in real handler tests.
 await new Promise(r=>setTimeout(r,120));
 const text=b.model==="gpt-6-luna"?JSON.stringify({intent:"education",risk:"R0",confidence:0.9}):"Мягкое очищение и увлажнение помогают поддерживать уход за кожей.";
 const event=(type,data)=>`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`;
 if(b.model==="gpt-5.4-mini-2026-03-17"&&JSON.stringify(b.input).includes("RC2_SCHEMA_ERROR")){
  return new Response(event("error",{error:{type:"invalid_request_error",code:"invalid_function_parameters",message:"Synthetic schema rejection"}}),{status:200,headers:{"content-type":"text/event-stream"}});
 }
 const id="resp_staging_"+crypto.randomUUID();
 return new Response(event("response.created",{response:{id}})+event("response.output_text.delta",{delta:text})+event("response.completed",{response:{id,output:[{type:"message",id:"msg_staging",role:"assistant",status:"completed",content:[{type:"output_text",text,annotations:[]}]}],usage:fixedUsage}}),{headers:{"content-type":"text/event-stream"}});
};
