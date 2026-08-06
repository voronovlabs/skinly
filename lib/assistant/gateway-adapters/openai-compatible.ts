import type { AssistantUsage } from "../types";
import {
  AssistantGatewayError,
  gatewayErrorFromStatus,
  type GatewayAdapter,
  type GatewayCompletion,
  type GatewayFinishReason,
  type GatewayStreamEvent,
  type ResolvedGatewayRequest,
} from "../gateway-types";
import { parseSseResponse } from "./sse";
import { collectStreamToCompletion, readRetryAfterMs, safeProviderCode } from "./shared";

/**
 * OpenAI-compatible Chat Completions adapter (Assistant PR-3). ⚠️ SERVER-ONLY.
 *
 * Реализован на fetch. Поддерживается СОВРЕМЕННЫЙ chat/completions-контракт
 * (см. .env.example: base URL — API root ВКЛЮЧАЯ версию, например
 * `https://host/v1`; адаптер добавляет только `/chat/completions`).
 * Совместимость со всеми историческими клонами API не является целью.
 *
 * Особенности:
 *   - stream: true + stream_options.include_usage (провайдеры без поддержки
 *     usage просто его не пришлют — usage остаётся частично пустым, токены
 *     НЕ выдумываются);
 *   - tool_calls стримятся фрагментами arguments → собираются по index
 *     (id/name приходят в первом фрагменте), парсинг JSON — один раз в конце;
 *     параллельные tool calls не смешиваются (раздельные index);
 *   - invalid JSON аргументов → typed invalid_response, без auto-repair;
 *   - responseFormat json → нативный response_format {type:"json_object"}
 *     (schema, если передана, НЕ enforce'ится провайдером — это отражает
 *     metadata.jsonFormatEmulated=false, но без гарантии схемы);
 *   - role:"tool" нейтрального формата → {role:"tool", tool_call_id, content}.
 */

interface OpenAiMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  name?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
}

function toOpenAiPayload(req: ResolvedGatewayRequest): Record<string, unknown> {
  const messages: OpenAiMessage[] = [];

  for (const m of req.messages) {
    if (m.role === "system") {
      messages.push({ role: "system", content: m.content });
      continue;
    }
    if (m.role === "tool") {
      if (!m.toolCallId) {
        throw new AssistantGatewayError({
          code: "invalid_response",
          message: "[gateway:openai-compatible] tool message without toolCallId",
          retryable: false,
          provider: "openai-compatible",
        });
      }
      messages.push({
        role: "tool",
        tool_call_id: m.toolCallId,
        name: m.name,
        content: m.content,
      });
      continue;
    }

    const textParts: string[] = [];
    const toolCalls: NonNullable<OpenAiMessage["tool_calls"]> = [];
    for (const b of m.content) {
      if (b.type === "text") {
        textParts.push(b.text);
      } else {
        if (m.role !== "assistant") {
          throw new AssistantGatewayError({
            code: "invalid_response",
            message:
              "[gateway:openai-compatible] tool_call block in non-assistant message",
            retryable: false,
            provider: "openai-compatible",
          });
        }
        toolCalls.push({
          id: b.id,
          type: "function",
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        });
      }
    }
    messages.push({
      role: m.role,
      content: textParts.length ? textParts.join("") : null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    });
  }

  return {
    model: req.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: req.maxOutputTokens,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.tools?.length
      ? {
          tools: req.tools.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          })),
        }
      : {}),
    ...(req.responseFormat?.type === "json"
      ? { response_format: { type: "json_object" } }
      : {}),
  };
}

function mapFinishReason(reason: unknown): GatewayFinishReason {
  switch (reason) {
    case "stop":
      return "stop";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "content_filter";
    default:
      return "unknown";
  }
}

interface PendingToolCall {
  id: string;
  name: string;
  args: string;
  started: boolean;
}

async function* streamOpenAiCompatible(
  req: ResolvedGatewayRequest,
): AsyncGenerator<GatewayStreamEvent> {
  let res: Response;
  try {
    res = await fetch(`${req.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${req.apiKey}`,
        accept: "text/event-stream",
      },
      body: JSON.stringify(toOpenAiPayload(req)),
      signal: req.signal,
    });
  } catch (e) {
    throw networkError(e);
  }

  if (!res.ok) {
    const providerCode = await safeProviderCode(res);
    throw gatewayErrorFromStatus(
      "openai-compatible",
      res.status,
      providerCode,
      readRetryAfterMs(res),
    );
  }
  if (!res.body) {
    throw new AssistantGatewayError({
      code: "invalid_response",
      message: "[gateway:openai-compatible] empty response body",
      retryable: false,
      provider: "openai-compatible",
    });
  }

  const usage: AssistantUsage = {};
  let usageSeen = false;
  let finishReason: GatewayFinishReason = "unknown";
  /** index → накопленный tool call (id/name из первого фрагмента). */
  const pending = new Map<number, PendingToolCall>();

  const finalizeToolCalls = function* (): Generator<GatewayStreamEvent> {
    for (const call of [...pending.values()]) {
      let input: unknown;
      const raw = call.args.trim();
      try {
        input = raw === "" ? {} : JSON.parse(raw);
      } catch {
        throw new AssistantGatewayError({
          code: "invalid_response",
          message:
            "[gateway:openai-compatible] invalid JSON in tool call arguments",
          retryable: false,
          provider: "openai-compatible",
        });
      }
      yield { type: "tool_call_end", id: call.id, name: call.name, input };
    }
    pending.clear();
  };

  try {
    for await (const ev of parseSseResponse(res.body)) {
      if (ev.data === "[DONE]") break;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        throw new AssistantGatewayError({
          code: "invalid_response",
          message: "[gateway:openai-compatible] malformed SSE JSON",
          retryable: false,
          provider: "openai-compatible",
        });
      }

      // usage-чанк (include_usage): choices пуст или отсутствует.
      const u = payload.usage as Record<string, unknown> | undefined;
      if (u && typeof u === "object") {
        if (typeof u.prompt_tokens === "number") usage.inputTokens = u.prompt_tokens;
        if (typeof u.completion_tokens === "number") {
          usage.outputTokens = u.completion_tokens;
        }
        const details = u.prompt_tokens_details as
          | { cached_tokens?: number }
          | undefined;
        if (typeof details?.cached_tokens === "number") {
          usage.cachedInputTokens = details.cached_tokens;
        }
        usageSeen = true;
      }

      const choice = (payload.choices as Array<Record<string, unknown>>)?.[0];
      if (!choice) continue;

      const delta = choice.delta as Record<string, unknown> | undefined;
      if (delta) {
        if (typeof delta.content === "string" && delta.content !== "") {
          yield { type: "text_delta", delta: delta.content };
        }
        const toolDeltas = delta.tool_calls as
          | Array<{
              index?: number;
              id?: string;
              function?: { name?: string; arguments?: string };
            }>
          | undefined;
        if (Array.isArray(toolDeltas)) {
          for (const td of toolDeltas) {
            const index = td.index ?? 0;
            let call = pending.get(index);
            if (!call) {
              call = { id: td.id ?? "", name: "", args: "", started: false };
              pending.set(index, call);
            }
            if (td.id) call.id = td.id;
            if (td.function?.name) call.name += td.function.name;
            if (!call.started && call.id && call.name) {
              call.started = true;
              yield { type: "tool_call_start", id: call.id, name: call.name };
            }
            if (td.function?.arguments) {
              call.args += td.function.arguments;
              if (call.started) {
                yield {
                  type: "tool_call_delta",
                  id: call.id,
                  jsonDelta: td.function.arguments,
                };
              }
            }
          }
        }
      }

      const finish = choice.finish_reason;
      if (typeof finish === "string" && finish) {
        finishReason = mapFinishReason(finish);
        if (finishReason === "tool_calls") {
          yield* finalizeToolCalls();
        }
      }
    }
  } catch (e) {
    if (e instanceof AssistantGatewayError) throw e;
    throw networkError(e);
  }

  // Провайдер мог не прислать finish_reason=tool_calls (нестрогие клоны).
  if (pending.size > 0) {
    yield* finalizeToolCalls();
    if (finishReason === "unknown") finishReason = "tool_calls";
  }

  // usage может остаться частично пустым (usageSeen=false) — токены не выдумываем.
  void usageSeen;
  yield { type: "usage", usage };
  yield { type: "finish", reason: finishReason };
}

function networkError(e: unknown): AssistantGatewayError {
  if (e instanceof Error && e.name === "AbortError") {
    return new AssistantGatewayError({
      code: "aborted",
      message: "[gateway:openai-compatible] request aborted",
      retryable: false,
      provider: "openai-compatible",
    });
  }
  return new AssistantGatewayError({
    code: "provider_unavailable",
    message: "[gateway:openai-compatible] network error",
    retryable: true,
    provider: "openai-compatible",
  });
}

export const openAiCompatibleAdapter: GatewayAdapter = {
  provider: "openai-compatible",
  stream: streamOpenAiCompatible,
  async complete(req: ResolvedGatewayRequest): Promise<GatewayCompletion> {
    return collectStreamToCompletion(
      {
        provider: "openai-compatible",
        model: req.model,
        jsonRequested: req.responseFormat?.type === "json",
      },
      streamOpenAiCompatible(req),
    );
  },
};
