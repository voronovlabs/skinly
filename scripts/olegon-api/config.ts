/**
 * Конфигурация enrichment'а штрихкодов через ОФИЦИАЛЬНЫЙ API barcodes.olegon.ru
 * (тема olegon.ru t=26421). Существует ПАРАЛЛЕЛЬНО Playwright-клиенту
 * scripts/farera/olegon.ts и не заменяет его.
 *
 * Endpoints (верифицированы api-probe и ручным curl с VPS):
 *   POST /searchnbyn.php  n=<название>, l=<ключ>  — поиск карточек по названию
 *   POST /searchbbyid.php i=<card id>, l=<ключ>   — штрихкод по внутреннему id
 * Упоминаемый в переписке GET /api/card/... в доступной нам документации не
 * подтверждён — НЕ используется (не выдумываем endpoints).
 *
 * ВАЖНО: запросы ПЛАТНЫЕ. Все лимиты по умолчанию — консервативные.
 * Реальные запросы выполняются только на VPS (с Mac API недоступен сетево).
 */

import * as path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");

/** Override — ТОЛЬКО для локальных тестов против mock-сервера. */
export const OLEGON_API_BASE =
  process.env.OLEGON_API_BASE_URL ?? "https://barcodes.olegon.ru";
export const SEARCH_ENDPOINT = "searchnbyn.php";
export const CARD_ENDPOINT = "searchbbyid.php";

/** Входной каталог (этап 2 magnit-cosmetic). */
export const DEFAULT_INPUT = path.join(
  ROOT,
  "data",
  "magnit-cosmetic",
  "normalized-products.jsonl",
);
/** Основной append-only результат. */
export const DEFAULT_OUTPUT = path.join(
  ROOT,
  "data",
  "raw",
  "magnit-cosmetic-olegon-matches.jsonl",
);

/** Безопасный лимит по умолчанию (без --all полный проход запрещён). */
export const DEFAULT_LIMIT = 10;
/** Пауза между ЛЮБЫМИ двумя API-запросами (поиск и карточки), мс. */
export const DEFAULT_DELAY_MS = 2000;
export const DEFAULT_TIMEOUT_MS = 20_000;

/**
 * Выбор платных карточек (searchbbyid) после pre-rank'а по названиям:
 * открываются ВСЕ кандидаты с pre-score ≥ (лучший − DEFAULT_PRE_SCORE_WINDOW),
 * но не больше DEFAULT_MAX_CARDS. Дефолт 5 согласован с MAX_DETAIL_PAGES
 * Playwright-клиента (farera/olegon.ts: top-3 терял реальный SKU с
 * сокращённым названием — кейс Old Spice Whitewater). Оба значения
 * переопределяются CLI: --max-cards / --pre-score-window.
 */
export const DEFAULT_MAX_CARDS = 5;
export const DEFAULT_PRE_SCORE_WINDOW = 0.1;
/** Сколько кандидатов сохранять в строке результата (конвенция stage-barcodes). */
export const MAX_CANDIDATES_OUT = 8;

/**
 * Retry ТОЛЬКО на чисто сетевые ошибки/timeout (fetch failed, abort) — 1
 * повтор. HTTP-ошибки, не-JSON, бизнес-ошибки и 429 НЕ ретраятся никогда.
 */
export const MAX_NET_RETRIES = 1;
export const NET_RETRY_BACKOFF_MS = 3000;

/** Circuit breaker: столько товаров подряд со status=error → стоп прогона. */
export const CONSECUTIVE_ERROR_LIMIT = 5;

/**
 * Первые N сырых ответов каждого endpoint'а сохраняются для верификации
 * реальной схемы (схема JSON в документации не описана). Ключа в ответах
 * нет, но всё равно всё проходит через redact.
 */
export const RAW_DEBUG_DIR = path.join(ROOT, "data", "debug", "olegon", "api-enrich");
export const SAVE_RAW_FIRST = 3;

/**
 * Производные файлы: базовое имя = output без суффикса «-matches».
 * Для дефолтного output даёт ровно требуемые имена:
 *   data/raw/magnit-cosmetic-olegon-{strong,ambiguous,not-found,errors}.jsonl
 *   data/raw/magnit-cosmetic-olegon-summary.json
 */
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
