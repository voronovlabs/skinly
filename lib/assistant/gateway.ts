import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  modelFirstTokenTimeoutMs,
  modelTotalTimeoutMs,
  providerCredentials,
  resolveFallbackTarget,
  resolveModelTarget,
  type AssistantModelTarget,
} from "./config";
import {
  AssistantGatewayError,
  isAssistantGatewayError,
  type AssistantProvider,
  type GatewayAdapter,
  type GatewayCompletion,
  type GatewayRequest,
  type GatewayStreamEvent,
  type ResolvedGatewayRequest,
} from "./gateway-types";
import { anthropicAdapter } from "./gateway-adapters/anthropic";
import { openAiCompatibleAdapter } from "./gateway-adapters/openai-compatible";
import { collectStreamToCompletion } from "./gateway-adapters/shared";
import { openAiAdapter } from "./gateway-adapters/openai";
import { reserveModelCall, settleModelCall } from "./accounting";
import type { AssistantUsage } from "./types";

/**
 * Model gateway (Assistant PR-3). ⚠️ SERVER-ONLY — НЕ реэкспортируется из
 * client-safe barrel (lib/assistant/index.ts); импортить только из
 * серверного кода (паттерн lib/compatibility/resolve-compatibility.ts).
 *
 * Тонкий транспортный слой над адаптерами: resolve роли → provider/model,
 * таймауты, retry, fallback. НЕ знает о продуктах, пользователях и
 * compatibility engine. Без singleton'а — состояния между вызовами нет.
 *
 * Поведение (attempt-план):
 *   1. primary provider/model для роли;
 *   2. при retryable-ошибке — максимум ОДИН retry того же provider
 *      (backoff: min(Retry-After, 2000мс) + jitter 50–250мс);
 *   3. затем fallback provider (если настроен), одна попытка;
 *   4. иначе — typed AssistantGatewayError.
 *
 * КРИТИЧЕСКОЕ ПРАВИЛО стриминга: retry и fallback возможны ТОЛЬКО до
 * первого значимого события (text_delta / tool_call_*). После того как
 * потребитель получил хоть один осмысленный кусок ответа, ошибка
 * пробрасывается как есть — иначе получился бы «сшитый» из двух моделей
 * ответ.
 *
 * Логи: только provider/model/role/attempt/latency/error code. НИКОГДА:
 * prompt, messages, tool input, ключи, raw body.
 */

const ADAPTERS: Record<AssistantProvider, GatewayAdapter> = {
  openai: openAiAdapter,
  anthropic: anthropicAdapter,
  "openai-compatible": openAiCompatibleAdapter,
};

const RETRY_AFTER_CAP_MS = 2_000;
const JITTER_MIN_MS = 50;
const JITTER_MAX_MS = 250;

function backoffMs(retryAfterMs?: number): number {
  const base = Math.min(retryAfterMs ?? 0, RETRY_AFTER_CAP_MS);
  const jitter =
    JITTER_MIN_MS + Math.random() * (JITTER_MAX_MS - JITTER_MIN_MS);
  return base + jitter;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

/** Значимое (user-visible) событие: после него retry/fallback запрещены. */
function isSignificantEvent(ev: GatewayStreamEvent): boolean {
  return (
    ev.type === "text_delta" ||
    ev.type === "tool_call_start" ||
    ev.type === "tool_call_delta" ||
    ev.type === "tool_call_end"
  );
}

interface AttemptTarget extends AssistantModelTarget {
  kind: "primary" | "retry" | "fallback";
}

/** План попыток: primary → primary(retry) → fallback (если настроен). */
function buildAttemptPlan(request: GatewayRequest): AttemptTarget[] {
  const primary = resolveModelTarget(request.role);
  const plan: AttemptTarget[] = [
    { ...primary, kind: "primary" },
    { ...primary, kind: "retry" },
  ];
  const fallback = resolveFallbackTarget();
  if (
    fallback &&
    (fallback.provider !== primary.provider || fallback.model !== primary.model)
  ) {
    plan.push({ ...fallback, kind: "fallback" });
  }
  return plan;
}

interface LinkedAbort {
  signal: AbortSignal;
  /** Отменить first-token таймер (вызвать при первом значимом событии). */
  clearFirstTokenTimer: () => void;
  /** Причина внутреннего аборта, если он произошёл. */
  reason: () => "first_token_timeout" | "total_timeout" | null;
  cleanup: () => void;
}

/**
 * Объединяет внешний signal + total timeout + first-token timeout в один
 * AbortSignal. Реализовано вручную (без AbortSignal.any) — совместимо с
 * Node 20 из Dockerfile и гарантирует снятие таймеров/листенеров.
 */
function linkAbort(external: AbortSignal | undefined): LinkedAbort {
  const controller = new AbortController();
  let internalReason: "first_token_timeout" | "total_timeout" | null = null;

  const onExternalAbort = (): void => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }

  const totalTimer = setTimeout(() => {
    internalReason = "total_timeout";
    controller.abort();
  }, modelTotalTimeoutMs());
  let firstTokenTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    internalReason = "first_token_timeout";
    controller.abort();
  }, modelFirstTokenTimeoutMs());

  return {
    signal: controller.signal,
    clearFirstTokenTimer: () => {
      if (firstTokenTimer) {
        clearTimeout(firstTokenTimer);
        firstTokenTimer = null;
      }
    },
    reason: () => internalReason,
    cleanup: () => {
      clearTimeout(totalTimer);
      if (firstTokenTimer) clearTimeout(firstTokenTimer);
      external?.removeEventListener("abort", onExternalAbort);
    },
  };
}

function resolveRequest(
  request: GatewayRequest,
  target: AssistantModelTarget,
  signal: AbortSignal,
): ResolvedGatewayRequest {
  const creds = providerCredentials(target.provider);
  return {
    provider: target.provider,
    model: target.model,
    apiKey: creds.apiKey,
    baseUrl: creds.baseUrl,
    messages: request.messages,
    tools: request.tools,
    temperature: request.temperature,
    maxOutputTokens: request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    responseFormat: request.responseFormat,
    signal,
  };
}

/**
 * Переводит abort-ошибку адаптера в timeout, если аборт вызвал НАШ таймер,
 * а не внешний signal (внешний остаётся кодом "aborted", не ретраится).
 */
function normalizeAbort(
  e: AssistantGatewayError,
  link: LinkedAbort,
): AssistantGatewayError {
  if (e.code !== "aborted") return e;
  const reason = link.reason();
  if (reason === null) return e; // внешний abort
  return new AssistantGatewayError({
    code: "timeout",
    message: `[gateway] ${reason} (provider ${e.provider ?? "?"})`,
    retryable: true,
    provider: e.provider,
  });
}

function toGatewayError(e: unknown): AssistantGatewayError {
  if (isAssistantGatewayError(e)) return e;
  return new AssistantGatewayError({
    code: "provider_unavailable",
    message: "[gateway] unexpected adapter failure",
    retryable: false,
  });
}

/* ─────────── Public API ─────────── */

export interface GatewayStreamMeta {
  provider: AssistantProvider;
  model: string;
  attempts: number;
  fallbackUsed: boolean;
}

/**
 * Стриминг ответа модели с retry/fallback (правила — в шапке модуля).
 * `onMeta` (опционально) сообщает провайдера/модель фактически отвечающей
 * попытки — вызывается до первого события этой попытки.
 */
export async function* streamAssistantModel(
  request: GatewayRequest,
  onMeta?: (meta: GatewayStreamMeta) => void,
): AsyncGenerator<GatewayStreamEvent> {
  const plan = buildAttemptPlan(request);
  let lastError: AssistantGatewayError | null = null;

  for (let attempt = 0; attempt < plan.length; attempt++) {
    const target = plan[attempt];
    // Не-retryable ошибка primary: retry того же provider'а пропускаем,
    // но fallback-попытка (другой provider) дальше по плану остаётся.
    if (target.kind === "retry" && lastError && !lastError.retryable) continue;
    if (target.kind === "retry" && lastError) {
      await sleep(backoffMs(lastError.retryAfterMs));
    }

    const link = linkAbort(request.signal);
    let significantEmitted = false;
    let callId: string | undefined;
    let usage: AssistantUsage | undefined;
    let responseId: string | undefined;
    let callError: AssistantGatewayError | undefined;
    const t0 = performance.now();
    try {
      const resolved = resolveRequest(request, target, link.signal);
      if (link.signal.aborted) throw new AssistantGatewayError({ code: "aborted", message: "[gateway] aborted before request", retryable: false });
      if (target.provider === "openai" && !request.generationId) throw new AssistantGatewayError({ code: "invalid_config", message: "[gateway] durable accounting is required", retryable: false });
      if (request.generationId) callId = (await reserveModelCall(request.generationId, resolved, request.role, attempt + 1)).id;
      onMeta?.({
        provider: target.provider,
        model: target.model,
        attempts: attempt + 1,
        fallbackUsed: target.kind === "fallback",
      });
      const stream = ADAPTERS[target.provider].stream(resolved);
      for await (const ev of stream) {
        if (ev.type === "usage") usage = { ...usage, ...ev.usage };
        if (ev.type === "response_metadata") responseId = ev.responseId;
        if (!significantEmitted && isSignificantEvent(ev)) {
          significantEmitted = true;
          link.clearFirstTokenTimer();
        }
        yield ev;
      }
      link.cleanup();
      return; // успех
    } catch (e) {
      link.cleanup();
      const err = normalizeAbort(toGatewayError(e), link);
      callError = err;
      console.error(
        `[assistant-gateway] role=${request.role} provider=${target.provider} ` +
          `attempt=${attempt + 1}/${plan.length} kind=${target.kind} ` +
          `error=${err.code}${err.status ? ` status=${err.status}` : ""} ` +
          `latency=${(performance.now() - t0).toFixed(0)}ms`,
      );
      // ПОСЛЕ первого значимого события — никакого retry/fallback.
      if (significantEmitted) throw err;
      // Внешний abort и invalid_config не ретраятся и не фолбэчатся.
      if (err.code === "aborted" || err.code === "invalid_config" || err.code === "budget_exceeded") throw err;
      lastError = err;
      // Не-retryable ошибка: retry пропускаем, но fallback (другой provider)
      // может помочь (например, 401 у primary при живом fallback).
      continue;
    } finally {
      link.cleanup();
      if (callId) {
        try { await settleModelCall(callId, target.model, usage, responseId, callError); }
        catch { throw new AssistantGatewayError({ code: "invalid_config", message: "[gateway] accounting unavailable; reservation retained", retryable: false }); }
      }
    }
  }

  throw (
    lastError ??
    new AssistantGatewayError({
      code: "provider_unavailable",
      message: "[gateway] no providers attempted",
      retryable: false,
    })
  );
}

/** Non-stream вызов: собирает stream в GatewayCompletion (+metadata). */
export async function completeAssistantModel(
  request: GatewayRequest,
): Promise<GatewayCompletion> {
  let meta: GatewayStreamMeta | null = null;
  const stream = streamAssistantModel(request, (m) => {
    meta = m;
  });
  // onMeta вызывается ДО первого события попытки, поэтому после успешного
  // потребления стрима meta гарантированно заполнена последней попыткой.
  const primary = resolveModelTarget(request.role);
  const completion = await collectStreamToCompletion(
    {
      // Плейсхолдер до чтения meta ниже (перезаписывается фактическими).
      provider: primary.provider,
      model: primary.model,
      jsonRequested: request.responseFormat?.type === "json",
    },
    stream,
  );
  const m = meta as GatewayStreamMeta | null;
  const provider = m?.provider ?? completion.provider;
  return {
    ...completion,
    provider,
    model: m?.model ?? completion.model,
    metadata: {
      ...(completion.metadata ?? {}),
      ...(request.responseFormat?.type === "json"
        ? { jsonFormatEmulated: provider === "anthropic" }
        : {}),
      attempts: m?.attempts ?? 1,
      fallbackUsed: m?.fallbackUsed ?? false,
    },
  };
}
