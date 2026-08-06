import type { AssistantUsage } from "../types";
import {
  AssistantGatewayError,
  type AssistantProvider,
  type GatewayCompletion,
  type GatewayContentBlock,
  type GatewayFinishReason,
  type GatewayStreamEvent,
} from "../gateway-types";

/**
 * Общие helpers адаптеров (Assistant PR-3): сборка non-stream результата из
 * стрима и безопасное извлечение метаданных ошибок. Без vendor-логики.
 */

export interface CompletionDescriptor {
  provider: AssistantProvider;
  model: string;
  jsonRequested: boolean;
}

/**
 * complete() через накопление stream() — один parsing-путь на адаптер,
 * без дублирования логики между stream/complete.
 */
export async function collectStreamToCompletion(
  desc: CompletionDescriptor,
  stream: AsyncGenerator<GatewayStreamEvent>,
): Promise<GatewayCompletion> {
  const content: GatewayContentBlock[] = [];
  let textBuffer = "";
  let usage: AssistantUsage = {};
  let finishReason: GatewayFinishReason = "unknown";

  const flushText = (): void => {
    if (textBuffer) {
      content.push({ type: "text", text: textBuffer });
      textBuffer = "";
    }
  };

  for await (const ev of stream) {
    switch (ev.type) {
      case "text_delta":
        textBuffer += ev.delta;
        break;
      case "tool_call_end":
        flushText();
        content.push({
          type: "tool_call",
          id: ev.id,
          name: ev.name,
          input: ev.input,
        });
        break;
      case "usage":
        usage = ev.usage;
        break;
      case "finish":
        finishReason = ev.reason;
        break;
      default:
        break; // tool_call_start/delta в completion не нужны
    }
  }
  flushText();

  return {
    content,
    usage,
    finishReason,
    provider: desc.provider,
    model: desc.model,
    metadata: desc.jsonRequested
      ? { jsonFormatEmulated: desc.provider === "anthropic" }
      : undefined,
  };
}

/** Retry-After (секунды или HTTP-date) → мс; null при отсутствии/мусоре. */
export function readRetryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

/**
 * Извлекает КОРОТКИЙ безопасный код ошибки вендора из JSON-тела
 * (`error.type` / `error.code`). Свободный текст сообщений вендора НЕ
 * возвращается — он может содержать фрагменты промта.
 */
export async function safeProviderCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as {
      error?: { type?: unknown; code?: unknown };
    };
    const code = body?.error?.type ?? body?.error?.code;
    return typeof code === "string" ? code.slice(0, 64) : undefined;
  } catch {
    return undefined;
  }
}

/** Утверждение «этого не должно случиться» для исчерпывающих switch'ей. */
export function unreachableGatewayState(message: string): AssistantGatewayError {
  return new AssistantGatewayError({
    code: "invalid_response",
    message,
    retryable: false,
  });
}
