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
 * Anthropic Messages API adapter (Assistant PR-3). ⚠️ SERVER-ONLY.
 *
 * Реализован на fetch (без @anthropic-ai/sdk) — см. отчёт PR-3: контракт
 * SSE Messages API стабилен, fetch даёт симметрию со вторым адаптером и
 * ноль зависимостей.
 *
 * Особенности маппинга (нейтральный формат → Anthropic):
 *   - system-сообщения → отдельное поле `system` (несколько — объединяются
 *     в порядке следования через пустую строку);
 *   - role:"tool" → user-message с блоком tool_result (tool_use_id
 *     обязателен — id никогда не теряется); подряд идущие tool-результаты
 *     сливаются в ОДИН user-message (требование API);
 *   - responseFormat json → ЭМУЛЯЦИЯ инструкцией в system (нативного JSON
 *     mode нет) — gateway помечает это в metadata.jsonFormatEmulated;
 *   - tool input приходит фрагментами input_json_delta → собирается по
 *     индексу блока и парсится один раз на content_block_stop;
 *   - usage приходит частями (message_start.input_tokens +
 *     message_delta.output_tokens) → аккумулируется, одно usage-событие
 *     в конце стрима.
 *
 * Адаптер не знает о Skinly-домене и не логирует содержимое сообщений.
 */

const ANTHROPIC_VERSION = "2023-06-01";

const JSON_INSTRUCTION =
  "Respond with a single valid JSON value only, no prose or markdown fences.";

interface AnthropicContentBlock {
  type: string;
  [k: string]: unknown;
}

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicContentBlock[];
}

function toAnthropicPayload(req: ResolvedGatewayRequest): Record<string, unknown> {
  const systemParts: string[] = [];
  const messages: AnthropicMessage[] = [];

  const pushToolResult = (block: AnthropicContentBlock): void => {
    const last = messages[messages.length - 1];
    // Подряд идущие tool-результаты — в один user-message.
    if (
      last?.role === "user" &&
      last.content.every((b) => b.type === "tool_result")
    ) {
      last.content.push(block);
      return;
    }
    messages.push({ role: "user", content: [block] });
  };

  for (const m of req.messages) {
    if (m.role === "system") {
      systemParts.push(m.content);
      continue;
    }
    if (m.role === "tool") {
      if (!m.toolCallId) {
        throw new AssistantGatewayError({
          code: "invalid_response",
          message: "[gateway:anthropic] tool message without toolCallId",
          retryable: false,
          provider: "anthropic",
        });
      }
      pushToolResult({
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
        ...(m.isError ? { is_error: true } : {}),
      });
      continue;
    }
    const content: AnthropicContentBlock[] = m.content.map((b) => {
      if (b.type === "text") return { type: "text", text: b.text };
      if (m.role !== "assistant") {
        throw new AssistantGatewayError({
          code: "invalid_response",
          message: "[gateway:anthropic] tool_call block in non-assistant message",
          retryable: false,
          provider: "anthropic",
        });
      }
      return { type: "tool_use", id: b.id, name: b.name, input: b.input ?? {} };
    });
    messages.push({ role: m.role, content });
  }

  if (req.responseFormat?.type === "json") {
    const schemaNote = req.responseFormat.schema
      ? ` The JSON must match this JSON Schema: ${JSON.stringify(req.responseFormat.schema)}`
      : "";
    systemParts.push(JSON_INSTRUCTION + schemaNote);
  }

  return {
    model: req.model,
    max_tokens: req.maxOutputTokens,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
    messages,
    ...(req.tools?.length
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
          })),
        }
      : {}),
    stream: true,
  };
}

function mapStopReason(reason: unknown): GatewayFinishReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "content_filter";
    default:
      return "unknown";
  }
}

interface PendingToolCall {
  id: string;
  name: string;
  json: string;
}

async function* streamAnthropic(
  req: ResolvedGatewayRequest,
): AsyncGenerator<GatewayStreamEvent> {
  let res: Response;
  try {
    res = await fetch(`${req.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": req.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        accept: "text/event-stream",
      },
      body: JSON.stringify(toAnthropicPayload(req)),
      signal: req.signal,
    });
  } catch (e) {
    throw networkError(e);
  }

  if (!res.ok) {
    const providerCode = await safeProviderCode(res);
    throw gatewayErrorFromStatus(
      "anthropic",
      res.status,
      providerCode,
      readRetryAfterMs(res),
    );
  }
  if (!res.body) {
    throw new AssistantGatewayError({
      code: "invalid_response",
      message: "[gateway:anthropic] empty response body",
      retryable: false,
      provider: "anthropic",
    });
  }

  const usage: AssistantUsage = {};
  let toolCalls = 0;
  let finishReason: GatewayFinishReason = "unknown";
  /** index блока → накопленный tool call. */
  const pending = new Map<number, PendingToolCall>();

  try {
    for await (const ev of parseSseResponse(res.body)) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        throw new AssistantGatewayError({
          code: "invalid_response",
          message: "[gateway:anthropic] malformed SSE JSON",
          retryable: false,
          provider: "anthropic",
        });
      }
      const type = payload.type as string;

      if (type === "message_start") {
        const u = (payload.message as { usage?: Record<string, number> })?.usage;
        if (u?.input_tokens !== undefined) usage.inputTokens = u.input_tokens;
        if (u?.cache_read_input_tokens) {
          usage.cachedInputTokens = u.cache_read_input_tokens;
        }
        continue;
      }
      if (type === "content_block_start") {
        const index = payload.index as number;
        const block = payload.content_block as Record<string, unknown>;
        if (block?.type === "tool_use") {
          const id = String(block.id ?? "");
          const name = String(block.name ?? "");
          if (!id || !name) {
            throw new AssistantGatewayError({
              code: "invalid_response",
              message: "[gateway:anthropic] tool_use without id/name",
              retryable: false,
              provider: "anthropic",
            });
          }
          pending.set(index, { id, name, json: "" });
          yield { type: "tool_call_start", id, name };
        }
        continue;
      }
      if (type === "content_block_delta") {
        const index = payload.index as number;
        const delta = payload.delta as Record<string, unknown>;
        if (delta?.type === "text_delta") {
          yield { type: "text_delta", delta: String(delta.text ?? "") };
        } else if (delta?.type === "input_json_delta") {
          const call = pending.get(index);
          if (call) {
            const fragment = String(delta.partial_json ?? "");
            call.json += fragment;
            yield { type: "tool_call_delta", id: call.id, jsonDelta: fragment };
          }
        }
        continue;
      }
      if (type === "content_block_stop") {
        const index = payload.index as number;
        const call = pending.get(index);
        if (call) {
          pending.delete(index);
          let input: unknown;
          const raw = call.json.trim();
          try {
            input = raw === "" ? {} : JSON.parse(raw);
          } catch {
            throw new AssistantGatewayError({
              code: "invalid_response",
              message: "[gateway:anthropic] invalid JSON in tool call input",
              retryable: false,
              provider: "anthropic",
            });
          }
          toolCalls += 1;
          yield { type: "tool_call_end", id: call.id, name: call.name, input };
        }
        continue;
      }
      if (type === "message_delta") {
        const u = (payload.usage as Record<string, number>) ?? {};
        if (u.output_tokens !== undefined) usage.outputTokens = u.output_tokens;
        const stop = (payload.delta as Record<string, unknown>)?.stop_reason;
        if (stop) finishReason = mapStopReason(stop);
        continue;
      }
      if (type === "message_stop") break;
      if (type === "error") {
        const errObj = payload.error as Record<string, unknown> | undefined;
        throw new AssistantGatewayError({
          code: "provider_unavailable",
          message: "[gateway:anthropic] provider stream error",
          retryable: true,
          provider: "anthropic",
          providerCode:
            typeof errObj?.type === "string" ? errObj.type.slice(0, 64) : undefined,
        });
      }
      // ping и неизвестные события игнорируем.
    }
  } catch (e) {
    if (e instanceof AssistantGatewayError) throw e;
    throw networkError(e);
  }

  if (toolCalls > 0) usage.toolCalls = toolCalls;
  yield { type: "usage", usage };
  yield { type: "finish", reason: finishReason };
}

function networkError(e: unknown): AssistantGatewayError {
  if (e instanceof Error && e.name === "AbortError") {
    return new AssistantGatewayError({
      code: "aborted",
      message: "[gateway:anthropic] request aborted",
      retryable: false,
      provider: "anthropic",
    });
  }
  return new AssistantGatewayError({
    code: "provider_unavailable",
    message: "[gateway:anthropic] network error",
    retryable: true,
    provider: "anthropic",
  });
}

export const anthropicAdapter: GatewayAdapter = {
  provider: "anthropic",
  stream: streamAnthropic,
  async complete(req: ResolvedGatewayRequest): Promise<GatewayCompletion> {
    return collectStreamToCompletion(
      {
        provider: "anthropic",
        model: req.model,
        jsonRequested: req.responseFormat?.type === "json",
      },
      streamAnthropic(req),
    );
  },
};
