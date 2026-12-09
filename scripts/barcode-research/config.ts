/**
 * Конфигурация barcode-research pipeline.
 *
 * Провайдер/модель — строки: core pipeline не привязан к конкретному вендору
 * (сейчас реализован providers/anthropic.ts; OpenAI-compatible добавляется
 * новым файлом в providers/ без изменения агента).
 */

import * as path from "node:path";

export const SOURCE = "barcode-research";

/* ───────── Paths ───────── */

const ROOT = path.resolve(__dirname, "..", "..");

export const PATHS = {
  root: ROOT,
  /** Источник товаров этого этапа (БД Skinly не используется). */
  defaultInput: path.join(ROOT, "data", "podrygka", "normalized-products.jsonl"),
  /** Append-only результат (последняя строка на externalId побеждает). */
  defaultOutput: path.join(ROOT, "data", "podrygka", "barcode-matches.jsonl"),
  /** Сводка последнего прогона (перезаписывается атомарно). */
  summarySuffix: "-summary.json",
};

export function summaryPath(output: string): string {
  const ext = path.extname(output); // ".jsonl"
  return output.slice(0, -ext.length) + PATHS.summarySuffix;
}

/* ───────── Provider / model ───────── */

export const DEFAULT_PROVIDER = "anthropic";
/** Массовый первый проход — самая дешёвая актуальная модель. */
export const DEFAULT_MODEL = "claude-haiku-4-5-20251001";
export const DEFAULT_BASE_URL = "https://api.anthropic.com";

/** Версии server-tools Anthropic (меняются без правки кода провайдера). */
export const ANTHROPIC_WEB_SEARCH_TOOL = "web_search_20250305";
export const ANTHROPIC_WEB_FETCH_TOOL = "web_fetch_20250910";
/** Beta-заголовок web_fetch (исторически требовался; пустая строка = не слать). */
export const ANTHROPIC_WEB_FETCH_BETA = "web-fetch-2025-09-10";

/* ───────── Research limits (escalation strategy, §6) ───────── */

export const DEFAULT_MAX_WEB_SEARCHES = 4;
export const DEFAULT_MAX_WEB_FETCHES = 4;
/** pause_turn-продолжений на товар (защита от бесконечного research). */
export const DEFAULT_MAX_TURNS = 8;
/** max_tokens одного ответа модели (final JSON компактный). */
export const DEFAULT_MAX_OUTPUT_TOKENS = 1600;
/** Суммарный token-guard на товар (input+output всех turn'ов). */
export const DEFAULT_MAX_TOKENS_PER_PRODUCT = 60_000;
export const DEFAULT_TIMEOUT_MS = 240_000;

/* ───────── Run limits ───────── */

/** Осторожный старт (§14); после теста можно поднять флагом. */
export const DEFAULT_CONCURRENCY = 2;
/** Без явного --limit полный проход запрещён (конвенция olegon-api). */
export const DEFAULT_LIMIT = 20;
/** Бюджет прогона по оценочной стоимости (§17). */
export const DEFAULT_MAX_COST_USD = 2;
export const CONSECUTIVE_ERROR_LIMIT = 5;

/** Retry HTTP-уровня (429/5xx/network) внутри провайдера. */
export const HTTP_MAX_ATTEMPTS = 4;
export const HTTP_BASE_BACKOFF_MS = 2_000;

/* ───────── Pricing ─────────
 * Источник: https://platform.claude.com/docs/en/about-claude/pricing
 * (проверено 2026-08-19). USD за 1M токенов; web search — за один поиск.
 * Если модели нет в таблице — cost не считается (показываем только токены).
 */

export interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
  /** 5m cache write. */
  cacheWritePerMTok: number;
}

export const MODEL_PRICING: Record<string, ModelPricing> = {
  "claude-haiku-4-5-20251001": {
    inputPerMTok: 1,
    outputPerMTok: 5,
    cacheReadPerMTok: 0.1,
    cacheWritePerMTok: 1.25,
  },
  "claude-sonnet-5": {
    inputPerMTok: 2,
    outputPerMTok: 10,
    cacheReadPerMTok: 0.2,
    cacheWritePerMTok: 2.5,
  },
};

export const WEB_SEARCH_COST_USD = 0.01; // $10 / 1000 searches
export const WEB_FETCH_COST_USD = 0; // только токены

export function estimateCostUsd(
  model: string,
  u: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    webSearchCount: number;
  },
): number {
  const p = MODEL_PRICING[model];
  const searches = u.webSearchCount * WEB_SEARCH_COST_USD;
  if (!p) return searches;
  return (
    (u.inputTokens / 1e6) * p.inputPerMTok +
    (u.outputTokens / 1e6) * p.outputPerMTok +
    (u.cacheReadTokens / 1e6) * p.cacheReadPerMTok +
    (u.cacheWriteTokens / 1e6) * p.cacheWritePerMTok +
    searches
  );
}

/** Полный allowlist Подружки — для прогноза стоимости полного прогона. */
export const PODRYGKA_CATALOG_SIZE = 4_187;
