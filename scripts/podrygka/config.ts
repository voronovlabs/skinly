/**
 * Подружка (podrygka.ru) — конфигурация скрейпера.
 *
 * Источник данных: Bitrix-сайт с серверным рендерингом. Полный каталог —
 * `sitemap_products.xml` (в URL карточки зашит числовой артикул:
 * `/catalog/<lvl1>/<lvl2>/<lvl3>/<id>-<slug>/`). Карточки — обычные HTML-
 * страницы (описание, способ применения, состав, характеристики), Playwright
 * не требуется. Внутреннего JSON API у карточек нет; JSON-LD на страницах
 * отсутствует (проверено 2026-08-15).
 *
 * Пайплайн повторяет scripts/magnit-cosmetic (тот же формат JSONL, resume из
 * append-only файла, атомарная перезапись производных), а импорт в БД идёт
 * через scripts/catalog-import (адаптер sources/podrygka.ts).
 */

import * as path from "node:path";

export const SOURCE = "podrygka";

export const BASE_URL = "https://www.podrygka.ru";
export const SITEMAP_INDEX_URL = `${BASE_URL}/sitemap.xml`;
export const SITEMAP_PRODUCTS_URL = `${BASE_URL}/sitemap_products.xml`;
export const SITEMAP_CATALOG_URL = `${BASE_URL}/sitemap_catalog.xml`;

/**
 * Плейсхолдер-barcode: `pd:<externalId>`. Настоящие EAN — отдельный этап
 * (как `mc:` у Магнита; апгрейд делает catalog-import тиром 3).
 */
export const BARCODE_PREFIX = "pd:";

/* ───────── HTTP ───────── */

export const FETCH_TIMEOUT_MS = 25_000;
export const MAX_RETRIES = 5;
export const BASE_BACKOFF_MS = 2_000;
/** Глобальный rate-limit между запросами (на все воркеры суммарно). */
export const MIN_INTERVAL_BETWEEN_REQUESTS_MS = 1_200;
/** Небольшой случайный джиттер поверх rate-limit. */
export const JITTER_MS = 600;
export const DEFAULT_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 3;
/** Останов прохода после N сетевых ошибок подряд (защита от бана/лежащего сайта). */
export const CONSECUTIVE_ERROR_LIMIT = 8;

export const REQUEST_HEADERS: Record<string, string> = {
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "ru-RU,ru;q=0.9,en;q=0.8",
};

/* ───────── Paths ───────── */

const ROOT = path.resolve(__dirname, "..", "..");
const DATA_DIR = path.join(ROOT, "data", "podrygka");

export const PATHS = {
  root: ROOT,
  dataDir: DATA_DIR,
  /** Append-only ground truth этапа 1 (git-ignored, как data/raw/* других источников). */
  rawJsonl: path.join(ROOT, "data", "raw", "podrygka-products.jsonl"),
  /** Кэш списка карточек из sitemap (переиспользуется между запусками, --refresh-sitemap). */
  sitemapCacheJson: path.join(DATA_DIR, "sitemap-products.json"),
  /** Неудачные карточки этапа 1 (append; retry-failed переписывает атомарно). */
  failedJsonl: path.join(DATA_DIR, "failed-products.jsonl"),
  /** Удалённые товары (404/410) — append-only, при resume пропускаются. */
  notFoundJsonl: path.join(DATA_DIR, "not-found-products.jsonl"),
  /** Результат этапа 2 (переписывается атомарно при каждом запуске). */
  normalizedJsonl: path.join(DATA_DIR, "normalized-products.jsonl"),
  /** Пропущенные нормализацией (не-косметика, мусор) — для аудита. */
  skippedJsonl: path.join(DATA_DIR, "skipped-products.jsonl"),
  summaryJson: path.join(DATA_DIR, "summary.json"),
  debugDir: path.join(DATA_DIR, "debug"),
  /** HTML-фикстуры для офлайн-проверки парсера (`check-parser`). */
  fixturesDir: path.join(DATA_DIR, "fixtures"),
};
