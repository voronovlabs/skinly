import type { AssistantUsage } from "./types";

/**
 * Вендор-нейтральный транспортный контракт model gateway (Assistant PR-3).
 *
 * Типовой модуль без side-effects (аналог types.ts), но предназначен ТОЛЬКО
 * для server-кода: в client-safe barrel (lib/assistant/index.ts) и в
 * mobile-зеркало типов НЕ реэкспортируется.
 *
 * Правило контракта: ни один тип конкретного вендора/SDK сюда не протекает.
 * Различия форматов (Anthropic tool_result vs OpenAI role:"tool" и т.п.)
 * решаются внутри adapters.
 */

/* ─────────── Roles / providers ─────────── */

/** Роли моделей MVP: основной диалог и дешёвый классификатор/суммаризатор. */
export type AssistantModelRole = "main" | "small";

export type AssistantProvider = "anthropic" | "openai-compatible" | "openai";

/* ─────────── Messages ─────────── */

export interface GatewayTextBlock {
  type: "text";
  text: string;
}

/** Вызов tool'а моделью. `input` — уже распарсенный JSON. */
export interface GatewayToolCallBlock {
  type: "tool_call";
  id: string;
  name: string;
  input: unknown;
}

export type GatewayContentBlock = GatewayTextBlock | GatewayToolCallBlock;

/**
 * История диалога в нейтральном формате.
 * role:"tool" — результат выполнения tool'а (Anthropic-адаптер конвертирует
 * его в user-message с tool_result-блоком; OpenAI — в role:"tool").
 */
export type GatewayMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: GatewayContentBlock[] }
  | { role: "assistant"; content: GatewayContentBlock[]; providerState?: { provider: AssistantProvider; items: unknown[] } }
  | {
      role: "tool";
      toolCallId: string;
      name: string;
      content: string;
      isError?: boolean;
    };

/* ─────────── Tools (transport-только) ─────────── */

/** Описание tool'а для модели. НЕ Tool Registry (он в PR-4) — без execute. */
export interface GatewayToolDefinition {
  name: string;
  description: string;
  /** JSON Schema объекта аргументов. */
  inputSchema: Record<string, unknown>;
}

/* ─────────── Request ─────────── */

export type GatewayResponseFormat =
  | { type: "json"; schema?: Record<string, unknown> }
  | { type: "text" };

export interface GatewayRequest {
  /** Durable generation reservation. Required for the OpenAI production path. */
  generationId?: string;
  role: AssistantModelRole;
  messages: GatewayMessage[];
  tools?: GatewayToolDefinition[];
  temperature?: number;
  maxOutputTokens?: number;
  responseFormat?: GatewayResponseFormat;
  /** Внешняя отмена (обрыв SSE-соединения клиента и т.п.). */
  signal?: AbortSignal;
}

/**
 * Запрос, разрешённый gateway'ем для конкретного адаптера: модель,
 * credentials, base URL и объединённый (внешний + таймауты) signal.
 * Адаптер НЕ читает env и НЕ решает retry/fallback.
 */
export interface ResolvedGatewayRequest {
  provider: AssistantProvider;
  model: string;
  apiKey: string;
  /** Нормализованный base URL (без завершающего "/"). */
  baseUrl: string;
  messages: GatewayMessage[];
  tools?: GatewayToolDefinition[];
  temperature?: number;
  maxOutputTokens: number;
  responseFormat?: GatewayResponseFormat;
  signal: AbortSignal;
}

/* ─────────── Stream events ─────────── */

export type GatewayFinishReason =
  | "stop"
  | "tool_calls"
  | "max_tokens"
  | "content_filter"
  | "unknown";

/**
 * События стрима адаптера. `tool_call_delta.jsonDelta` — сырые фрагменты
 * JSON-аргументов (для прогресс-индикации); собранный и распарсенный input
 * приходит ТОЛЬКО в `tool_call_end`.
 */
export type GatewayStreamEvent =
  | { type: "text_delta"; delta: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; jsonDelta: string }
  | { type: "tool_call_end"; id: string; name: string; input: unknown }
  | { type: "usage"; usage: AssistantUsage }
  | { type: "response_metadata"; responseId: string }
  | { type: "continuation"; provider: AssistantProvider; items: unknown[] }
  | { type: "finish"; reason: GatewayFinishReason };

/* ─────────── Non-stream result ─────────── */

export interface GatewayCompletion {
  content: GatewayContentBlock[];
  usage: AssistantUsage;
  finishReason: GatewayFinishReason;
  provider: string;
  model: string;
  metadata?: {
    /**
     * true → вендор не поддерживает JSON-формат нативно и адаптер
     * эмулировал его инструкцией в промте (Anthropic).
     */
    jsonFormatEmulated?: boolean;
    /** Использован fallback-провайдер вместо primary. */
    fallbackUsed?: boolean;
    /** Число выполненных попыток (1 = без retry). */
    attempts?: number;
  };
}

/* ─────────── Adapter interface ─────────── */

export interface GatewayAdapter {
  readonly provider: AssistantProvider;
  stream(request: ResolvedGatewayRequest): AsyncGenerator<GatewayStreamEvent>;
  complete(request: ResolvedGatewayRequest): Promise<GatewayCompletion>;
}

/* ─────────── Errors ─────────── */

export type AssistantGatewayErrorCode =
  | "budget_exceeded"
  | "invalid_config"
  | "unauthorized"
  | "rate_limited"
  | "timeout"
  | "provider_unavailable"
  | "invalid_response"
  | "content_filtered"
  | "aborted";

/**
 * Типизированная ошибка gateway-слоя.
 *
 * Безопасность: message пригоден для server-лога, но НЕ для показа
 * пользователю. В message/полях НИКОГДА нет: API key, текста промта,
 * tool input, сырого response body. Допустим короткий безопасный
 * provider error code (`providerCode`). Mapping в AssistantErrorCode
 * (types.ts) выполнит API-слой в следующих PR.
 */
export class AssistantGatewayError extends Error {
  readonly code: AssistantGatewayErrorCode;
  readonly retryable: boolean;
  readonly provider?: string;
  readonly status?: number;
  /** Короткий код ошибки вендора ("overloaded_error"), не свободный текст. */
  readonly providerCode?: string;
  /** Explicit pre-generation rejection evidence; never inferred from retryability. */
  readonly requestRejected: boolean;
  /** Подсказка Retry-After (мс), если вендор её прислал. */
  readonly retryAfterMs?: number;

  constructor(args: {
    code: AssistantGatewayErrorCode;
    message: string;
    retryable: boolean;
    provider?: string;
    status?: number;
    providerCode?: string;
    requestRejected?: boolean;
    retryAfterMs?: number;
  }) {
    super(args.message);
    this.name = "AssistantGatewayError";
    this.code = args.code;
    this.retryable = args.retryable;
    this.provider = args.provider;
    this.status = args.status;
    this.providerCode = args.providerCode;
    this.requestRejected = args.requestRejected ?? false;
    this.retryAfterMs = args.retryAfterMs;
  }
}

export function isAssistantGatewayError(
  e: unknown,
): e is AssistantGatewayError {
  return e instanceof AssistantGatewayError;
}

/**
 * Нормализация HTTP-статуса вендора в typed error (общая для адаптеров).
 * `providerCode` — уже извлечённый БЕЗОПАСНЫЙ код (без свободного текста).
 */
export function gatewayErrorFromStatus(
  provider: AssistantProvider,
  status: number,
  providerCode?: string,
  retryAfterMs?: number,
): AssistantGatewayError {
  const base = { provider, status, providerCode, retryAfterMs,
    requestRejected: [400, 401, 403, 404, 422, 429].includes(status) };
  if (status === 401 || status === 403) {
    return new AssistantGatewayError({
      ...base,
      code: "unauthorized",
      message: `[gateway:${provider}] auth failed (status ${status})`,
      retryable: false,
    });
  }
  if (status === 429) {
    return new AssistantGatewayError({
      ...base,
      code: "rate_limited",
      message: `[gateway:${provider}] rate limited (status 429)`,
      retryable: true,
    });
  }
  if (status === 408) {
    return new AssistantGatewayError({
      ...base,
      code: "timeout",
      message: `[gateway:${provider}] request timeout (status 408)`,
      retryable: true,
    });
  }
  if (status >= 500) {
    return new AssistantGatewayError({
      ...base,
      code: "provider_unavailable",
      message: `[gateway:${provider}] provider error (status ${status})`,
      retryable: status === 500 || status === 502 || status === 503 || status === 504,
    });
  }
  // 400 и прочие 4xx: некорректный запрос с нашей стороны — не ретраим.
  return new AssistantGatewayError({
    ...base,
    code: "invalid_response",
    message: `[gateway:${provider}] provider rejected request (status ${status})`,
    retryable: false,
  });
}
