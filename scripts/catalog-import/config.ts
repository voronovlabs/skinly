/**
 * Пути и константы source-agnostic импорта.
 * Конвенция путей — как в scripts/magnit-cosmetic/config.ts (CJS __dirname,
 * запуск через tsx).
 */

import * as path from "node:path";

export const ROOT = path.resolve(__dirname, "..", "..");

/** Хранилище изображений — общее с migrate-product-images.ts и stage-images.ts. */
export const IMAGES_DIR =
  process.env.SKINLY_STORAGE_DIR ?? path.join(ROOT, "storage", "product-images");

export const IMAGE_URL_PREFIX = "/product-images";

export const PUBLIC_BASE_URL =
  process.env.SKINLY_PUBLIC_BASE_URL ?? "https://skinly.msvoronov.com";

/** Файл считается отсутствующим, если меньше этого размера (битая загрузка). */
export const IMAGE_MIN_BYTES = 100;

/** Размер батча верификации состояния в БД (3–4 запроса на батч). */
export const VERIFY_BATCH = 500;

/** Порог similarity для тира 5 (REVIEW_CANDIDATE). */
export const FUZZY_THRESHOLD = 0.6;

/**
 * Таймаут одного запроса поиска дублей. Применяется через
 * `SET LOCAL statement_timeout` внутри транзакции батча — глобальные
 * настройки PostgreSQL не изменяются.
 */
export const DUP_STATEMENT_TIMEOUT_MS = 60_000;

/**
 * Размер батча поиска дублей. Каждый батч — отдельная короткая транзакция
 * с одним проходом по `Product`. Меньше батч → больше проходов, но короче
 * каждый запрос; больше батч → наоборот. 400 подобрано так, чтобы 612
 * записей укладывались в 2 батча, а 5000 — в 13.
 */
export const DUP_BATCH_SIZE = 400;

/** Останов стадии после N ошибок подряд (приём из stage-barcodes.ts). */
export const CONSECUTIVE_ERROR_LIMIT = 10;

export function ledgerPath(sourceKey: string): string {
  return path.join(ROOT, "data", "catalog-import", sourceKey, "ledger.jsonl");
}

export function reportDir(sourceKey: string, runId: string): string {
  return path.join(ROOT, "reports", "catalog-import", `${sourceKey}-${runId}`);
}
