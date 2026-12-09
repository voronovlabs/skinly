/**
 * Типы pipeline'а поиска реальных EAN/GTIN через LLM-агента с web search.
 *
 * Архитектура: `<Input> → BarcodeResearchAgent → BarcodeResultStore`.
 * Агент НЕ знает, откуда пришёл товар: он принимает нормализованный
 * BarcodeResearchProduct. Сейчас input — data/podrygka/normalized-products.jsonl
 * (input-podrygka.ts); позже тем же агентом можно кормить DatabaseProductInput.
 *
 * Файл matches — append-only: на externalId допускается несколько строк
 * (повторы через --retry-*), при resume побеждает ПОСЛЕДНЯЯ
 * (конвенция magnit-cosmetic/stage-barcodes и olegon-api).
 */

/* ─────────── Product (вход агента) ─────────── */

/** Нормализованный товар для research'а. Ingredients НЕ входят в обычный
 * pass (экономия токенов); поле оставлено для будущего fallback'а
 * ambiguous-кейсов и в prompt по умолчанию не попадает. */
export interface BarcodeResearchProduct {
  externalId: string;
  brand: string;
  name: string;
  /** «50 мл», «100 г», «1 шт» или null. */
  volumeHint: string | null;
  category: string | null;
  sourceUrl: string | null;
  /** Источник товара (podrygka | db | …) — только для строки результата. */
  source: string;
}

/* ─────────── Statuses ─────────── */

/**
 * strong    — точный brand+модель+объём, checksum валиден, один и тот же
 *             barcode подтверждён 2+ НЕЗАВИСИМЫМИ доменами;
 * probable  — совпадение практически точное, но barcode найден только в
 *             одном хорошем источнике (в БД автоматически НЕ применять);
 * ambiguous — 2+ правдоподобных barcode, selectedBarcode = null;
 * not_found — надёжный barcode не найден;
 * error     — agent/API/network/structured-output failure.
 */
export type BarcodeResearchStatus =
  | "strong"
  | "probable"
  | "ambiguous"
  | "not_found"
  | "error";

/* ─────────── Evidence ─────────── */

/** Что именно на странице обозначало код. */
export type EvidenceType =
  | "EAN"
  | "GTIN"
  | "Barcode"
  | "UPC"
  | "structured-data"
  | "other";

export interface EvidenceSource {
  url: string;
  domain: string;
  pageTitle: string | null;
  evidenceType: EvidenceType;
  /** Как товар назван/описан в источнике (brand/name/volume, найденные там). */
  matchedBrand: string | null;
  matchedName: string | null;
  matchedVolume: string | null;
  /** Краткая причина «почему это тот же товар» (без кусков страниц). */
  reason: string | null;
}

export interface BarcodeCandidateOut {
  /** Только цифры (нормализовано кодом). */
  barcode: string;
  /** GTIN-12/EAN-13/GTIN-14/EAN-8 — определяется кодом по длине. */
  format: string | null;
  /** Прошёл ли контрольную сумму (проверка КОДОМ, не LLM). */
  checksumValid: boolean;
  sources: EvidenceSource[];
}

/* ─────────── Usage / cost ─────────── */

/** Реальный usage, который вернул provider (суммарно по всем turn'ам товара,
 * включая pause_turn-продолжения и JSON-correction retry). */
export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearchCount: number;
  webFetchCount: number;
  /** Число HTTP-запросов к API (turn'ы + retry). */
  apiCalls: number;
}

/* ─────────── Структурированный ответ LLM (до пост-валидации) ─────────── */

export interface AgentRawResult {
  status: BarcodeResearchStatus;
  selectedBarcode: string | null;
  confidence: number;
  reason: string;
  candidates: BarcodeCandidateOut[];
}

/** Итог работы агента по одному товару (после пост-валидации кодом). */
export interface AgentResult extends AgentRawResult {
  /** Пометки пост-валидации (downgrade'ы и т.п.). */
  validationNotes: string[];
  usage: AgentUsage;
  model: string;
  provider: string;
  error: string | null;
}

/* ─────────── Строка выходного JSONL ─────────── */

/** Одна строка data/podrygka/barcode-matches.jsonl. */
export interface BarcodeMatchLine {
  source: string;
  externalId: string;
  brand: string;
  name: string;
  volumeHint: string | null;
  status: BarcodeResearchStatus;
  selectedBarcode: string | null;
  confidence: number;
  reason: string;
  candidates: BarcodeCandidateOut[];
  validationNotes: string[];
  provider: string;
  model: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearchCount: number;
  webFetchCount: number;
  apiCalls: number;
  /** Оценка по ценам из config.MODEL_PRICING (не биллинг-истина). */
  estimatedCostUsd: number;
  error: string | null;
}

/* ─────────── Provider abstraction ─────────── */

export interface ResearchProviderConfig {
  provider: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  maxTurns: number;
  maxWebSearches: number;
  maxWebFetches: number;
  /** max_tokens ОДНОГО ответа модели. */
  maxOutputTokens: number;
  /** Суммарный бюджет токенов на товар (guard кодом). */
  maxTokensPerProduct: number;
  timeoutMs: number;
  verbose: boolean;
}

/** Транспорт к конкретному вендору. Возвращает сырой JSON-текст модели +
 * usage; парсинг/валидация — забота BarcodeResearchAgent. */
export interface ResearchProvider {
  readonly name: string;
  research(args: {
    system: string;
    userPrompt: string;
    /** Correction-подсказка при битом JSON (2-я попытка, без нового research). */
    correctionOf?: { previousText: string };
    usageAcc: AgentUsage;
  }): Promise<{ text: string }>;
}
