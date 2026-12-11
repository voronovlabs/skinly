import OpenAI from "openai";
import type { ResponseInputItem, ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import { AssistantGatewayError, gatewayErrorFromStatus, type GatewayAdapter, type ResolvedGatewayRequest, type GatewayStreamEvent } from "../gateway-types";
import { collectStreamToCompletion } from "./shared";
import { minimizeToolData, minimizeToolOutput, redactOutboundText } from "../privacy";

/** Backend-only Responses API. No hosted tools, remote state, or SDK retries. */
export function openAiRequestBody(req: ResolvedGatewayRequest): ResponseCreateParamsStreaming {
  const input: ResponseInputItem[] = [];
  for (const m of req.messages) {
    if (m.role === "system") input.push({ role: "system", content: redactOutboundText(m.content) });
    else if (m.role === "tool") input.push({ type: "function_call_output", call_id: m.toolCallId, output: minimizeToolOutput(m.content) });
    else if (m.role === "assistant" && m.providerState?.provider === "openai") {
      // Preserve reasoning + function calls in order, transiently within this turn.
      input.push(...m.providerState.items as ResponseInputItem[]);
    } else {
      for (const b of m.content) {
        if (b.type === "text") input.push({ role: m.role, content: redactOutboundText(b.text) });
        else input.push({ type: "function_call", call_id: b.id, name: b.name, arguments: JSON.stringify(minimizeToolData(b.input)) });
      }
    }
  }
  return {
    model: req.model, input, stream: true, store: false,
    service_tier: "default", reasoning: { effort: "none" },
    include: ["reasoning.encrypted_content"],
    max_output_tokens: req.maxOutputTokens,
    ...(req.tools?.length ? { tools: req.tools.map(t => ({ type: "function" as const, name: t.name, description: t.description, parameters: t.inputSchema, strict: false })), parallel_tool_calls: false } : {}),
    ...(req.responseFormat?.type === "json" ? { text: { format: { type: "json_object" as const } } } : {}),
  };
}

function invalid(): AssistantGatewayError {
  return new AssistantGatewayError({ code: "invalid_response", message: "[gateway:openai] incomplete or invalid response", provider: "openai", retryable: false });
}

// Codes are metadata only. Never retain free-form messages, params or response bodies.
function safeCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(value) ? value : undefined;
}
const VALIDATION_CODES = new Set([
  "invalid_function_parameters", "invalid_json_schema", "invalid_schema",
  "invalid_value", "invalid_type", "missing_required_parameter", "unknown_parameter",
  "unsupported_parameter", "unsupported_value", "context_length_exceeded",
  "string_above_max_length", "array_above_max_length", "model_not_found",
]);
function providerError(error: { code?: unknown; type?: unknown; status?: number }, responseStarted: boolean): AssistantGatewayError {
  const providerCode = safeCode(error.code);
  const providerType = safeCode(error.type);
  const validation = providerCode !== undefined && VALIDATION_CODES.has(providerCode);
  // The SDK throws APIError with undefined status for nested SSE error payloads.
  // Do not invent HTTP 400. A generic type alone is insufficient to release money.
  const validationType = providerType === "invalid_request_error" && !["invalid_api_key", "rate_limit_exceeded"].includes(providerCode ?? "");
  if (validation || (error.status === undefined && validationType)) {
    return new AssistantGatewayError({ code: "invalid_response", message: "[gateway:openai] request validation failed", provider: "openai",
      status: error.status, providerCode, retryable: false,
      requestRejected: !responseStarted && (error.status === undefined ? validation : [400, 422].includes(error.status)) });
  }
  if (error.status !== undefined) {
    const normalized = gatewayErrorFromStatus("openai", error.status, providerCode);
    return new AssistantGatewayError({ ...normalized, message: normalized.message,
      requestRejected: normalized.requestRejected && !responseStarted });
  }
  const unauthorized = providerCode === "invalid_api_key" || providerType === "authentication_error";
  const limited = providerCode === "rate_limit_exceeded" || providerType === "rate_limit_error";
  return new AssistantGatewayError({ code: unauthorized ? "unauthorized" : limited ? "rate_limited" : "provider_unavailable",
    message: "[gateway:openai] provider stream error", provider: "openai", providerCode,
    retryable: !unauthorized,
    requestRejected: !responseStarted && (providerCode === "invalid_api_key" || providerCode === "rate_limit_exceeded") });
}

async function* stream(req: ResolvedGatewayRequest): AsyncGenerator<GatewayStreamEvent> {
  const client = new OpenAI({ apiKey: req.apiKey, baseURL: req.baseUrl, maxRetries: 0, timeout: 60_000 });
  let terminal = false;
  let responseStarted = false;
  const started = new Set<string>();
  try {
    const events = await client.responses.create(openAiRequestBody(req), { signal: req.signal });
    for await (const ev of events) {
      if (ev.type.startsWith("response.")) responseStarted = true;
      if (ev.type === "response.created") yield { type: "response_metadata", responseId: ev.response.id };
      else if (ev.type === "response.output_text.delta") yield { type: "text_delta", delta: ev.delta };
      else if (ev.type === "response.output_item.added" && ev.item.type === "function_call") {
        started.add(ev.item.call_id);
        yield { type: "tool_call_start", id: ev.item.call_id, name: ev.item.name };
      } else if (ev.type === "response.completed" || ev.type === "response.incomplete" || ev.type === "response.failed") {
        const r = ev.response;
        yield { type: "response_metadata", responseId: r.id };
        // Emit billing BEFORE validating tool JSON or an incomplete response.
        if (r.usage) {
          // Current API fields, including optional extensions newer than SDK 6.
          const details = r.usage.input_tokens_details as {
            cached_tokens?: number; cache_write_tokens?: number; cache_creation_tokens?: number;
            cache_write_tokens_details?: { ttl_12h_tokens?: number; ttl_30m_tokens?: number };
          };
          yield { type: "usage", usage: {
            inputTokens: r.usage.input_tokens, outputTokens: r.usage.output_tokens,
            cachedInputTokens: details.cached_tokens ?? 0,
            cacheWriteInputTokens: details.cache_write_tokens ?? details.cache_creation_tokens ?? 0,
            cacheWrite12hInputTokens: details.cache_write_tokens_details?.ttl_12h_tokens ?? (details.cache_write_tokens ?? details.cache_creation_tokens ?? 0),
            reasoningTokens: r.usage.output_tokens_details?.reasoning_tokens ?? 0,
          } };
        }
        if (ev.type !== "response.completed") throw invalid();
        let toolCalls = false;
        for (const item of r.output) {
          if (item.type === "message" && item.content.some(b => b.type === "refusal")) {
            throw new AssistantGatewayError({ code: "content_filtered", message: "[gateway:openai] refusal", provider: "openai", retryable: false });
          }
          if (item.type !== "function_call") continue;
          toolCalls = true;
          if (!started.has(item.call_id)) yield { type: "tool_call_start", id: item.call_id, name: item.name };
          let args: unknown;
          try { args = JSON.parse(item.arguments); } catch { throw invalid(); }
          yield { type: "tool_call_end", id: item.call_id, name: item.name, input: args };
        }
        yield { type: "continuation", provider: "openai", items: r.output };
        terminal = true;
        yield { type: "finish", reason: toolCalls ? "tool_calls" : "stop" };
      } else if (ev.type === "error") throw providerError({ code: ev.code }, responseStarted);
    }
    if (!terminal) throw invalid();
  } catch (e) {
    // SDK streaming may swallow AbortError and end without a terminal event.
    // Preserve cancellation instead of classifying that EOF as invalid_response.
    if (req.signal.aborted || e instanceof OpenAI.APIUserAbortError) {
      throw new AssistantGatewayError({ code: "aborted", message: "[gateway:openai] aborted", provider: "openai", retryable: false });
    }
    if (e instanceof AssistantGatewayError) throw e;
    if (e instanceof OpenAI.APIConnectionTimeoutError) {
      throw new AssistantGatewayError({ code: "timeout", message: "[gateway:openai] request timed out", provider: "openai", retryable: true });
    }
    if (e instanceof OpenAI.APIError) throw providerError(e, responseStarted);
    throw new AssistantGatewayError({ code: "provider_unavailable", message: "[gateway:openai] transport failed", provider: "openai", retryable: true });
  }
}

export const openAiAdapter: GatewayAdapter = {
  provider: "openai", stream,
  complete: req => collectStreamToCompletion({ provider: "openai", model: req.model, jsonRequested: req.responseFormat?.type === "json" }, stream(req)),
};
