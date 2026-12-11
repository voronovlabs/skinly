/**
 * Конфигурация assistant-домена (Assistant PR-2): лимиты и таймауты.
 *
 * Стиль — плоские константы, как в lib/recommendations/service.ts
 * (POOL_SIZE / COMPAT_TOP_K / MAX_LIMIT). Env-override — только там, где он
 * операционно полезен (rate limits), через ленивое чтение в функции
 * (паттерн ttlMs() из lib/compatibility/compat-cache.ts): невалидный env →
 * fallback, чтение не падает при импорте.
 *
 * Здесь НЕТ ключей API и названий моделей — это PR-3 (gateway).
 * Секция «pure constants» client-safe и реэкспортируется из index.ts.
 */

/* ─────────── Pure constants (client-safe) ─────────── */

/** Максимальная длина пользовательского сообщения (символы). */
export const MAX_MESSAGE_LENGTH = 2000;

/** Сколько последних сообщений диалога идёт в контекст модели. */
export const MAX_CONTEXT_MESSAGES = 20;

/** Максимум продуктов в compare-контексте (см. implementation plan §3.3). */
export const MAX_COMPARE_PRODUCTS = 3;

/** Максимум tool-раундов после первого вызова модели (план §7.1). */
export const MAX_TOOL_ROUNDS = 2;

/** Максимум tool-вызовов в одном round (защита от каскада). */
export const MAX_TOOL_CALLS_PER_ROUND = 5;

/** Размер чанка text_delta при выдаче буферизованного текста. */
export const TEXT_DELTA_CHUNK_CHARS = 400;

/* ─────────── Deterministic pick-pipeline (intent `pick`) ─────────── */

/** Пул кандидатов категории из каталога (listProducts) для intent pick. */
export const PICK_POOL_SIZE = 30;

/** Сколько лучших кандидатов показывается пользователю (карточки + prompt). */
export const PICK_SHOWN_COUNT = 3;

/** Параллельность compatibility-оценок пула (DB-friendly). */
export const PICK_COMPAT_CONCURRENCY = 8;

/** Окно rate limit. */
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

/** Дефолтные лимиты сообщений в окно (env-override — функции ниже). */
export const DEFAULT_USER_RATE_LIMIT_PER_HOUR = 30;
export const DEFAULT_GUEST_RATE_LIMIT_PER_HOUR = 10;

/**
 * Бюджет промта в символах (~6-7k токенов для RU/EN микса). Tokenizer не
 * подключаем (PR-5): builder оценивает по символам и режет history → few-shots.
 */
export const PROMPT_CHAR_BUDGET = 24_000;

/* Таймауты (сервер; значения из implementation plan §10.2 арх-дока). */
export const CLASSIFIER_TIMEOUT_MS = 3_000;
export const MODEL_FIRST_TOKEN_TIMEOUT_MS = 10_000;
export const MODEL_TOTAL_TIMEOUT_MS = 60_000;
export const TOOL_TIMEOUT_MS = 5_000;

/* ─────────── Env override helpers (server) ─────────── */

/**
 * Читает положительный int из env с fallback и caps.
 * Любой невалидный ввод (NaN, 0, отрицательное, вне [min..max]) → fallback.
 * Никогда не бросает.
 */
export function readPositiveIntEnv(
  name: string,
  fallback: number,
  min = 1,
  max = 10_000,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/**
 * Суточный cost-control лимит: USER-сообщений ассистенту на пользователя за
 * календарные UTC-сутки. Env: ASSISTANT_DAILY_MESSAGE_LIMIT (default 20).
 * Конвенция проекта (readPositiveIntEnv): 0/невалидное значение → fallback;
 * отдельного «0 = выключено» в конфиге нет и не вводится.
 */
export const DEFAULT_ASSISTANT_DAILY_MESSAGE_LIMIT = 20;

export function assistantDailyMessageLimit(): number {
  return readPositiveIntEnv(
    "ASSISTANT_DAILY_MESSAGE_LIMIT",
    DEFAULT_ASSISTANT_DAILY_MESSAGE_LIMIT,
    1,
    20,
  );
}

/** Лимит сообщений user'а в окно. Env: ASSISTANT_USER_RATE_LIMIT_PER_HOUR. */
export function userRateLimitPerHour(): number {
  return readPositiveIntEnv(
    "ASSISTANT_USER_RATE_LIMIT_PER_HOUR",
    DEFAULT_USER_RATE_LIMIT_PER_HOUR,
    1,
    1_000,
  );
}

/** Лимит сообщений guest'а в окно. Env: ASSISTANT_GUEST_RATE_LIMIT_PER_HOUR. */
export function guestRateLimitPerHour(): number {
  return readPositiveIntEnv(
    "ASSISTANT_GUEST_RATE_LIMIT_PER_HOUR",
    DEFAULT_GUEST_RATE_LIMIT_PER_HOUR,
    1,
    1_000,
  );
}

/** Таймаут до первого значимого события стрима (env-override для тестов). */
export function modelFirstTokenTimeoutMs(): number {
  return readPositiveIntEnv(
    "ASSISTANT_MODEL_FIRST_TOKEN_TIMEOUT_MS",
    MODEL_FIRST_TOKEN_TIMEOUT_MS,
    50,
    120_000,
  );
}

/** Полный таймаут одного model-вызова (env-override для тестов). */
export function modelTotalTimeoutMs(): number {
  return readPositiveIntEnv(
    "ASSISTANT_MODEL_TOTAL_TIMEOUT_MS",
    MODEL_TOTAL_TIMEOUT_MS,
    100,
    600_000,
  );
}

/* ─────────── Model gateway providers (SERVER-ONLY функции, PR-3) ───────────
 *
 * Env-модель (см. .env.example):
 *   ASSISTANT_MAIN_PROVIDER / ASSISTANT_MAIN_MODEL     — роль "main"
 *   ASSISTANT_SMALL_PROVIDER / ASSISTANT_SMALL_MODEL   — роль "small"
 *   ASSISTANT_FALLBACK_PROVIDER / ASSISTANT_FALLBACK_MODEL — общий fallback
 *   ANTHROPIC_API_KEY (уже существует) / ANTHROPIC_BASE_URL (optional)
 *   OPENAI_COMPATIBLE_API_KEY / OPENAI_COMPATIBLE_BASE_URL (base ОБЯЗАТЕЛЕН)
 *
 * Ключи НЕ читаются при import'е модуля: только при реальном вызове
 * соответствующих функций (то есть при обращении к provider'у). Отсутствие
 * env не ломает build. Секреты никогда не попадают в сообщения ошибок.
 *
 * Из client-safe barrel (index.ts) эти функции НЕ реэкспортируются.
 */

import {
  AssistantGatewayError,
  type AssistantModelRole,
  type AssistantProvider,
} from "./gateway-types";

/** Дефолтный max_tokens ответа (Anthropic требует явное значение). */
export const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";

export interface AssistantModelTarget {
  provider: AssistantProvider;
  model: string;
}

function invalidConfig(message: string): AssistantGatewayError {
  return new AssistantGatewayError({
    code: "invalid_config",
    message: `[assistant-config] ${message}`,
    retryable: false,
  });
}

function parseProvider(raw: string | undefined, envName: string): AssistantProvider {
  if (raw === "anthropic" || raw === "openai-compatible" || raw === "openai") return raw;
  throw invalidConfig(
    `${envName} must be "openai" | "anthropic" | "openai-compatible" (got ${raw ? "unsupported value" : "nothing"})`,
  );
}

/** Primary provider+model для роли. Бросает typed error при неполном env. */
export function resolveModelTarget(role: AssistantModelRole): AssistantModelTarget {
  const prefix = role === "main" ? "ASSISTANT_MAIN" : "ASSISTANT_SMALL";
  const provider = parseProvider(
    process.env[`${prefix}_PROVIDER`] ?? "openai",
    `${prefix}_PROVIDER`,
  );
  const model = process.env[`${prefix}_MODEL`]?.trim() || (provider === "openai" ? (role === "main" ? "gpt-5.4-mini-2026-03-17" : "gpt-6-luna") : undefined);
  if (!model) throw invalidConfig(`${prefix}_MODEL is required`);
  return { provider, model };
}

/** Общий fallback (для любой роли) или null, если не настроен. */
export function resolveFallbackTarget(): AssistantModelTarget | null {
  const rawProvider = process.env.ASSISTANT_FALLBACK_PROVIDER?.trim();
  const model = process.env.ASSISTANT_FALLBACK_MODEL?.trim();
  if (!rawProvider && !model) return null;
  if (!rawProvider || !model) {
    throw invalidConfig(
      "ASSISTANT_FALLBACK_PROVIDER and ASSISTANT_FALLBACK_MODEL must be set together",
    );
  }
  return {
    provider: parseProvider(rawProvider, "ASSISTANT_FALLBACK_PROVIDER"),
    model,
  };
}

export interface ProviderCredentials {
  apiKey: string;
  /** Нормализован: без завершающего "/". */
  baseUrl: string;
}

function normalizeBaseUrl(raw: string, envName: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalidConfig(`${envName} is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw invalidConfig(`${envName} must be http(s)`);
  }
  return raw.replace(/\/+$/, "");
}

/**
 * Credentials провайдера. Вызывается ТОЛЬКО в момент обращения к провайдеру.
 *
 * OPENAI_COMPATIBLE_BASE_URL — API root ВКЛЮЧАЯ версию, например
 * `https://host/v1` (адаптер добавляет только `/chat/completions`;
 * завершающие "/" и хвост "/chat/completions" отбрасываются, "/v1" НЕ
 * дописывается автоматически).
 */
export function providerCredentials(
  provider: AssistantProvider,
): ProviderCredentials {
  if (provider === "openai") {
    if (typeof window !== "undefined") throw invalidConfig("OpenAI is backend-only");
    const apiKey = process.env.OPENAI_API_KEY?.trim();
    if (!apiKey) throw invalidConfig("OPENAI_API_KEY is required");
    // Never route this credential to a configurable compatible endpoint.
    return { apiKey, baseUrl: "https://api.openai.com/v1" };
  }
  if (provider === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) throw invalidConfig("ANTHROPIC_API_KEY is required");
    const baseUrl = normalizeBaseUrl(
      process.env.ANTHROPIC_BASE_URL?.trim() || DEFAULT_ANTHROPIC_BASE_URL,
      "ANTHROPIC_BASE_URL",
    );
    return { apiKey, baseUrl };
  }
  const apiKey = process.env.OPENAI_COMPATIBLE_API_KEY?.trim();
  if (!apiKey) throw invalidConfig("OPENAI_COMPATIBLE_API_KEY is required");
  const rawBase = process.env.OPENAI_COMPATIBLE_BASE_URL?.trim();
  if (!rawBase) throw invalidConfig("OPENAI_COMPATIBLE_BASE_URL is required");
  let baseUrl = normalizeBaseUrl(rawBase, "OPENAI_COMPATIBLE_BASE_URL");
  // Мягкая защита от «полного» URL: не даём получить двойной /chat/completions.
  baseUrl = baseUrl.replace(/\/chat\/completions$/, "");
  return { apiKey, baseUrl };
}
