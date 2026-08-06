/**
 * Stage 40 — создание Product. И 50 — raw-запись для DM-слоя.
 *
 * ╔══════════════════════════════════════════════════════════════════════╗
 * ║ ТОЛЬКО INSERT. Существующие товары не изменяются НИКОГДА.            ║
 * ║ Записи с исходами EXISTS_* / PLACEHOLDER_UPGRADE / SUSPECT_DUPLICATE ║
 * ║ / REVIEW_CANDIDATE / EAN_CONFLICT до этой стадии не доходят.         ║
 * ╚══════════════════════════════════════════════════════════════════════╝
 *
 * Никаких merge-правил, никакого upsert по (source, externalId): в текущем
 * релизе стадия умеет ровно одно — завести новый товар. Это резко сужает
 * поверхность риска: невозможно испортить карточку, которая уже работает.
 *
 * ── ПОЛИТИКА ПРИ НЕУДАЧНОЙ ЗАГРУЗКЕ ИЗОБРАЖЕНИЯ ────────────────────────────
 *
 * Изображение не скачалось → `Product.imageUrl = NULL`,
 * `Product.sourceImageUrl` = исходный CDN-адрес.
 *
 * Внешний URL в `imageUrl` НЕ подставляется, хотя технически он бы отобразился.
 * Причины:
 *   1. Повторяемость. `scripts/migrate-product-images.ts --resume` пропускает
 *      строки, у которых уже заполнен sourceImageUrl, а stage 30 узнаёт
 *      «картинки нет» по отсутствию файла. Пустой imageUrl — однозначный
 *      маркер «локализация не выполнена», по которому повторный прогон
 *      подхватит товар и доведёт дело до конца.
 *   2. Целостность витрины. Тот же URL идёт в raw payload → dm.dm_products.
 *      Если положить туда внешний адрес, товар получит +10 к quality_score и
 *      пройдёт reco-гейт `image_url IS NOT NULL`, но в карточке картинки не
 *      будет: домен Магнита не в next.config.ts remotePatterns и не
 *      обслуживается Caddy. Лучше честный NULL, чем битая карточка в ленте.
 *   3. Отсутствие внешней зависимости. Каталог не должен ссылаться на CDN
 *      ритейлера: ссылка протухнет, а мы об этом не узнаем.
 */

import { Prisma } from "@prisma/client";
import { businessUri } from "../lib/business-key";
import type { CanonicalImportRecord } from "../types";

/** Значения enum ProductCategory — для валидации того, что отдал адаптер. */
const CATEGORIES = new Set([
  "CLEANSER", "TONER", "ESSENCE", "SERUM", "MOISTURIZER", "EYE_CREAM",
  "SUNSCREEN", "EXFOLIANT", "MASK", "MIST", "OIL", "LIP_CARE", "TREATMENT",
  "OTHER",
]);

/** Значение enum ProductCategory, которое реально будет записано. */
export function safeCategoryName(c: string): string {
  return CATEGORIES.has(c) ? c : "OTHER";
}

/**
 * Stage 40. Создаёт Product. Вызывается ВНУТРИ транзакции, уже под
 * advisory-локом по EAN (см. lib/ean-lock.ts).
 */
export async function createProduct(
  tx: Prisma.TransactionClient,
  record: CanonicalImportRecord,
  imageUrl: string | null,
): Promise<string> {
  const created = await tx.product.create({
    data: {
      barcode: record.ean,
      brand: record.brand,
      name: record.name,
      category: safeCategoryName(record.category) as never,
      emoji: record.emoji,
      // ПОЛИТИКА ПРИ НЕУДАЧНОЙ ЗАГРУЗКЕ (см. шапку модуля):
      // imageUrl = локальный URL или NULL. Внешний CDN-адрес сюда не пишем.
      imageUrl,
      sourceImageUrl: record.sourceImageUrl,
      descriptionRu: record.descriptionRu,
      // descriptionEn намеренно не трогаем — у источника его нет,
      // конвенция всех импортёров проекта.
      source: record.sourceKey,
      externalId: record.externalId,
    },
    select: { id: true },
  });
  return created.id;
}

/**
 * Stage 50 — raw-запись для DM-слоя.
 *
 * Без неё товар не попадёт ни в dm.dm_products, ни в рекомендации: витрина
 * строится ИСКЛЮЧИТЕЛЬНО из NationalCatalogRawProduct (sql/dm/20_dm_products.sql).
 *
 * Ключ идемпотентности — детерминированный businessUri, а не URL страницы
 * (slug ритейлера нестабилен). Реальный URL живёт в payload.sourceUrl.
 *
 * Форма payload обязана соответствовать контракту 20_dm_products.sql:
 * title / brand / imageUrl / compositionRaw / categoryPath.
 */
export async function upsertRaw(
  tx: Prisma.TransactionClient,
  record: CanonicalImportRecord,
  imageUrl: string | null,
): Promise<void> {
  const uri = businessUri(record.sourceKey, record.externalId);
  const payload = {
    title: record.name,
    brand: record.brand,
    // Та же политика, что у Product.imageUrl: только локальный URL или null.
    // Внешний адрес дал бы товару +10 к quality_score и пропуск reco-гейта
    // при фактически отсутствующей картинке в карточке.
    imageUrl,
    compositionRaw: record.compositionRaw,
    categoryPath: record.breadcrumbs,
    // Служебное, DM не читает — для отладки и обратной трассировки.
    sourceUrl: record.pageUrl,
    externalId: record.externalId,
    ean: record.ean,
  };

  await tx.nationalCatalogRawProduct.upsert({
    where: { sourceUrl: uri },
    create: {
      source: record.sourceKey,
      sourceUrl: uri,
      barcode: record.ean,
      payload,
      scrapedAt: new Date(),
    },
    update: {
      barcode: record.ean,
      payload,
      scrapedAt: new Date(),
    },
  });
}
