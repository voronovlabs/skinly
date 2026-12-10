/** RC2 regression: real OpenAI SDK + real disposable PostgreSQL; every fetch intercepted. */
import assert from "node:assert/strict";
import { prisma } from "@/lib/prisma";
import { beginGeneration, finishGeneration, settleModelCall } from "@/lib/assistant/accounting";
import { completeAssistantModel } from "@/lib/assistant/gateway";
import { AssistantGatewayError, type GatewayRequest } from "@/lib/assistant/gateway-types";

const url = new URL(process.env.DATABASE_URL ?? "http://invalid");
assert(["localhost", "127.0.0.1"].includes(url.hostname) && url.pathname.startsWith("/skinly_openai_test"), "Disposable test DB required");
Object.assign(process.env, {
  OPENAI_API_KEY: "sk-offline-regression-not-a-real-key",
  ASSISTANT_MAIN_PROVIDER: "openai", ASSISTANT_SMALL_PROVIDER: "openai",
  ASSISTANT_MAIN_MODEL: "gpt-5.4-mini-2026-03-17", ASSISTANT_SMALL_MODEL: "gpt-6-luna",
  ASSISTANT_MONTHLY_BUDGET_USD: "9.90", ASSISTANT_FALLBACK_PROVIDER: "", ASSISTANT_FALLBACK_MODEL: "",
});
const CANARY = "private-error-body@example.invalid sk-secret-body-never-log";
const originalFetch = globalThis.fetch, originalError = console.error;
const logs: string[] = [];
console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
let fetched = 0, passed = 0;
let respond: (init?: RequestInit) => Response | Promise<Response>;
globalThis.fetch = async (input, init) => {
  assert.equal(String(input), "https://api.openai.com/v1/responses");
  assert.equal(JSON.parse(String(init?.body)).store, false);
  fetched++;
  return respond(init);
};
const event = (type: string, fields: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const headers = { "content-type": "text/event-stream" };
const created = event("response.created", { response: { id: "resp_error_test" } });
const delta = event("response.output_text.delta", { delta: "synthetic" });
function sseError(code: unknown, type: unknown = "invalid_request_error", prefix = "") {
  return new Response(prefix + event("error", { error: { code, type, message: CANARY, param: CANARY } }), { status: 200, headers });
}
function httpError(status: number, code: string) {
  return new Response(JSON.stringify({ error: { code, type: status < 500 ? "invalid_request_error" : "server_error", message: CANARY } }), { status });
}
const request: GatewayRequest = { role: "main", maxOutputTokens: 64, messages: [{ role: "user", content: [{ type: "text", text: "Synthetic error test" }] }] };
async function ticket() {
  const user = await prisma.user.create({ data: { email: `errors-${crypto.randomUUID()}@synthetic.invalid`, passwordHash: "test" } });
  const conv = await prisma.conversation.create({ data: { userId: user.id } });
  const result = await beginGeneration({ subject: { type: "user", userId: user.id }, conversationId: conv.id, clientMessageId: "test", limit: 20 });
  assert.equal(result.kind, "reserved");
  if (result.kind !== "reserved") throw Error("reservation");
  return result.id;
}
type Expected = { code: string; attempts: number; state: string; retryable: boolean; providerCode?: string; status?: number; signal?: AbortSignal };
async function scenario(name: string, response: typeof respond, expected: Expected) {
  const id = await ticket(), before = fetched;
  respond = response;
  let caught: AssistantGatewayError | undefined;
  await assert.rejects(() => completeAssistantModel({ ...request, generationId: id, signal: expected.signal }), e => {
    assert(e instanceof AssistantGatewayError); caught = e;
    assert.equal(e.code, expected.code); assert.equal(e.retryable, expected.retryable);
    assert.equal(e.providerCode, expected.providerCode); assert.equal(e.status, expected.status);
    assert(!JSON.stringify(e).includes(CANARY)); assert(!e.message.includes(CANARY));
    return true;
  });
  const rows = await prisma.assistantModelCall.findMany({ where: { generationId: id }, orderBy: { attempt: "asc" } });
  assert.equal(fetched - before, expected.attempts, `${name}: exact HTTP attempts including SDK retries`);
  assert.equal(rows.length, expected.attempts);
  for (const row of rows) {
    assert.equal(row.status, expected.state);
    assert.equal(row.errorCode, expected.providerCode ?? expected.code);
    if (expected.state === "rejected") assert.equal(row.chargedNanoUsd, 0n);
    if (expected.state === "unknown") { assert.equal(row.chargedNanoUsd, row.reservedNanoUsd); assert(row.chargedNanoUsd > 0n); }
  }
  await finishGeneration(id);
  passed++; console.log(`PASS ${name}`);
  return { rows, error: caught! };
}
async function main() {
  const rejected: Expected = { code: "invalid_response", attempts: 1, state: "rejected", retryable: false, providerCode: "invalid_function_parameters" };
  await scenario("HTTP 200 nested SSE invalid_function_parameters: one request, actual code retained, zero cost", () => sseError("invalid_function_parameters"), rejected);
  await scenario("flat Responses error event: same rejection without invented HTTP 400", () => new Response(event("error", { code: "invalid_function_parameters", message: CANARY }), { headers }), rejected);
  await scenario("invalid_json_schema is not retried", () => sseError("invalid_json_schema"), { ...rejected, providerCode: "invalid_json_schema" });
  await scenario("type-only invalid_request_error is nonretryable but not proof of zero cost", () => sseError(null), { ...rejected, providerCode: undefined, state: "unknown" });
  await scenario("unknown validation code preserved; no automatic refund", () => sseError("future_validation_code"), { ...rejected, providerCode: "future_validation_code", state: "unknown" });
  await scenario("unsafe provider code and raw error body cannot enter journal/log", () => sseError(CANARY), { ...rejected, providerCode: undefined, state: "unknown" });
  await scenario("validation after response.created retains reservation", () => sseError("invalid_function_parameters", "invalid_request_error", created), { ...rejected, state: "unknown" });
  await scenario("validation after visible delta never retries or refunds", () => sseError("invalid_function_parameters", "invalid_request_error", created + delta), { ...rejected, state: "unknown" });
  for (const status of [400, 422]) {
    await scenario(`HTTP ${status} rejection`, () => httpError(status, "invalid_function_parameters"), { ...rejected, status });
  }
  await scenario("HTTP 401 preserves unauthorized mapping despite invalid_request_error type", () => httpError(401, "invalid_api_key"), { code: "unauthorized", providerCode: "invalid_api_key", status: 401, attempts: 1, state: "rejected", retryable: false });
  await scenario("HTTP 429 allows one explicit retry, both rejections zero charge", () => httpError(429, "rate_limit_exceeded"), { code: "rate_limited", providerCode: "rate_limit_exceeded", status: 429, attempts: 2, state: "rejected", retryable: true });
  for (const status of [500, 502, 503, 504]) {
    await scenario(`HTTP ${status}: exactly two attempts; both reserves retained`, () => httpError(status, "server_error"), { code: "provider_unavailable", providerCode: "server_error", status, attempts: 2, state: "unknown", retryable: true });
  }
  await scenario("statusless server error code retained with unknown billing", () => sseError("server_error", "server_error"), { code: "provider_unavailable", providerCode: "server_error", attempts: 2, state: "unknown", retryable: true });
  await scenario("SDK timeout: one gateway retry, no hidden SDK retry, reserves retained", () => { throw new DOMException("synthetic timeout", "AbortError"); }, { code: "timeout", attempts: 2, state: "unknown", retryable: true });
  const network = await scenario("network disconnect before headers retains both attempt reserves", () => { throw new TypeError("synthetic connection closed"); }, { code: "provider_unavailable", attempts: 2, state: "unknown", retryable: true });
  const aborted = new AbortController(); aborted.abort();
  await scenario("pre-aborted request makes zero HTTP and zero model reservations", () => { throw Error("must never fetch"); }, { code: "aborted", attempts: 0, state: "unknown", retryable: false, signal: aborted.signal });
  const cancel = new AbortController();
  await scenario("client abort during SDK stream retains one reserve", () => new Response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode(created));
    cancel.signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")), { once: true });
    setTimeout(() => cancel.abort(), 20);
  } }), { headers }), { code: "aborted", attempts: 1, state: "unknown", retryable: false, signal: cancel.signal });
  await scenario("network disconnect after text: no retry and no release", () => new Response(new ReadableStream({ start(c) {
    c.enqueue(new TextEncoder().encode(created + delta));
    setTimeout(() => c.error(new TypeError("synthetic stream disconnect")), 20);
  } }), { headers }), { code: "provider_unavailable", attempts: 1, state: "unknown", retryable: true });
  await scenario("clean EOF before terminal usage is unknown, not a free rejection", () => new Response(created + delta, { headers }), { code: "invalid_response", attempts: 1, state: "unknown", retryable: false });
  const completed = event("response.completed", { response: { id: "resp_error_test", output: [], usage: { input_tokens: 10, output_tokens: 3, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
  const withUsage = await scenario("usage before later validation error remains charged exactly once", () => sseError("invalid_function_parameters", "invalid_request_error", created + delta + completed), { ...rejected, state: "failed_with_usage" });
  assert.equal(withUsage.rows[0].chargedNanoUsd, 21_000n);
  // Prove a new classifier cannot retroactively erase an already-settled unknown hold.
  const old = network.rows[0];
  await settleModelCall(old.id, old.model, undefined, undefined, new AssistantGatewayError({ code: "invalid_response", message: "synthetic", retryable: false, providerCode: "invalid_function_parameters", requestRejected: true }));
  const after = await prisma.assistantModelCall.findUniqueOrThrow({ where: { id: old.id } });
  assert.deepEqual(after, old);
  passed++; console.log("PASS historical settled unknown hold unchanged by later rejection classification");
  assert(logs.length > 0); assert(logs.every(line => !line.includes("private-error-body") && !line.includes("sk-secret-body") && !line.includes(process.env.OPENAI_API_KEY!)));
  passed++; console.log("PASS safe gateway logs contain no response body, prompt or synthetic key");
  console.log(`[smoke-assistant-openai-errors] passed=${passed} failed=0; interceptedHTTP=${fetched}; paidRequests=0`);
}
main().catch(e => { originalError(e); process.exitCode = 1; }).finally(async () => { globalThis.fetch = originalFetch; console.error = originalError; await prisma.$disconnect(); });
