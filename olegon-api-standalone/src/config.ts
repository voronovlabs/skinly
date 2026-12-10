/**
 * Конфигурация standalone-версии enrichment'а через официальный API
 * barcodes.olegon.ru (тема olegon.ru t=26421).
 *
 * Endpoints (верифицированы api-probe Skinly и ручным curl с VPS):
 *   POST /searchnbyn.php  n=<название>, l=<ключ>  — поиск карточек по названию
 *   POST /searchbbyid.php i=<card id>, l=<ключ>   — штрихкод по внутреннему id
 *
 * ВАЖНО: запросы ПЛАТНЫЕ. Все лимиты по умолчанию — консервативные.
 * Пути по умолчанию — относительно корня этого пакета:
 *   вход:  data/normalized-products.jsonl
 *   выход: data/out/…
 */

import * as path from "node:path";

/** Корень standalone-пакета (src/..). */
const ROOT = path.resolve(__dirname, "..");

/** Override — ТОЛЬКО для локальных тестов против mock-сервера. */
export const OLEGON_API_BASE =
  process.env.OLEGON_API_BASE_URL ?? "https://barcodes.olegon.ru";
export const SEARCH_ENDPOINT = "searchnbyn.php";
export const CARD_ENDPOINT = "searchbbyid.php";

/** Входной каталог (скопировать normalized-products.jsonl из Skinly в data/). */
export const DEFAULT_INPUT = path.join(ROOT, "data", "normalized-products.jsonl");
/** Основной append-only результат. */
export const DEFAULT_OUTPUT = path.join(
  ROOT,
  "data",
  "out",
  "magnit-cosmetic-olegon-matches.jsonl",
);

/** Безопасный лимит по умолчанию (без --all полный проход запрещён). */
export const DEFAULT_LIMIT = 10;
/** Пауза между ЛЮБЫМИ двумя API-запросами (поиск и карточки), мс. */
export const DEFAULT_DELAY_MS = 2000;
export const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Card-стратегия «симуляция → 0/1/twin» (карточка стоит 2 попытки, поиск 1):
 * итог предсказывается по preScore ДО открытия карточек (карточка не меняет
 * score — только даёт EAN). DEFAULT_MAX_CARDS — потолок карточек на запрос
 * (ветка winner + fallback при карточке без валидного EAN).
 * DEFAULT_TWIN_CARDS — максимум карточек twin-check'а (проверка вероятных
 * дубликатов одной карточки при ambiguous; 0/1 — twin-check выключен).
 */
export const DEFAULT_MAX_CARDS = 5;
export const DEFAULT_TWIN_CARDS = 2;

/** Персистентный кэш карточек (id → штрихкоды): карточка статична, платим один раз. */
export const CARD_CACHE_FILE = path.join(ROOT, "data", "cache", "cards.json");
/** Как часто (в товарах) сбрасывать кэш карточек на диск. */
export const CARD_CACHE_SAVE_EVERY = 25;

/** Сколько кандидатов сохранять в строке результата. */
export const MAX_CANDIDATES_OUT = 8;

/**
 * Retry ТОЛЬКО на чисто сетевые ошибки/timeout (fetch failed, abort) —
 * такие запросы не биллингуются. HTTP-ошибки, не-JSON, бизнес-ошибки и 429
 * НЕ ретраятся никогда. Переопределяется CLI --net-retries.
 */
export const DEFAULT_NET_RETRIES = 2;
export const NET_RETRY_BACKOFF_MS = 3000;

/** Circuit breaker: столько товаров подряд со status=error → стоп прогона. */
export const CONSECUTIVE_ERROR_LIMIT = 5;

/**
 * Первые N сырых ответов каждого endpoint'а сохраняются для верификации
 * реальной схемы (схема JSON в документации не описана).
 */
export const RAW_DEBUG_DIR = path.join(ROOT, "data", "debug", "api-enrich");
export const SAVE_RAW_FIRST = 3;

/** Производные файлы: базовое имя = output без суффикса «-matches». */
export interface DerivedPaths {
  strong: string;
  ambiguous: string;
  notFound: string;
  errors: string;
  summary: string;
}

export function derivedPaths(output: string): DerivedPaths {
  const base = output.replace(/-matches(?=\.jsonl$)/, "").replace(/\.jsonl$/, "");
  return {
    strong: `${base}-strong.jsonl`,
    ambiguous: `${base}-ambiguous.jsonl`,
    notFound: `${base}-not-found.jsonl`,
    errors: `${base}-errors.jsonl`,
    summary: `${base}-summary.json`,
  };
}
