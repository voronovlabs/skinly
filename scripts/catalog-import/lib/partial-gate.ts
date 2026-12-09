/**
 * Гейт PARTIAL: запрет refresh DM-слоя при незавершённых записях.
 *
 * Проверка идёт ПО СОСТОЯНИЮ БД, а не по входному файлу и не по леджеру:
 * refresh может запускаться отдельно от импорта, спустя дни, на другой
 * машине. Единственный надёжный источник — сама база.
 *
 * Запись источника считается PARTIAL, если выполнено хотя бы одно:
 *   • есть Product, но нет соответствующей raw-записи
 *     → товар не попадёт в dm.dm_products и в рекомендации;
 *   • есть Product и непустой compositionRaw в raw payload,
 *     но ни одной связи ProductIngredient
 *     → recognized_ratio будет 0, товар отсечётся гейтом.
 *
 * Почему это блокирует refresh: dm.dm_products строится из raw, а
 * product_ingredient_features — из состава того же raw. Refresh на полпути
 * публикует в рекомендации товары с неполными данными: они либо исчезнут
 * при следующем refresh, либо попадут в ленту с пустым составом. И то и
 * другое — нестабильная выдача для пользователя.
 */

import { Prisma, type PrismaClient } from "@prisma/client";

export interface PartialReport {
  productsWithoutRaw: number;
  productsWithoutIngredients: number;
  total: number;
  examples: Array<{ id: string; barcode: string; name: string; reason: string }>;
}

export async function checkPartial(
  prisma: PrismaClient,
  source: string,
): Promise<PartialReport> {
  // Бизнес-ключ raw-записи детерминирован: <source>://product/<externalId>.
  // Сверяем существование напрямую, без загрузки входного файла.
  const rows = await prisma.$queryRaw<
    { id: string; barcode: string; name: string; reason: string }[]
  >(Prisma.sql`
    WITH p AS (
      SELECT p.id, p.barcode, p.name, p."externalId",
             ${source} || '://product/' || p."externalId" AS uri
      FROM "Product" p
      WHERE p.source = ${source} AND p."externalId" IS NOT NULL
    ),
    joined AS (
      SELECT p.*,
             r."sourceUrl" IS NOT NULL                       AS has_raw,
             coalesce(btrim(r.payload->>'compositionRaw'), '') <> '' AS has_composition,
             EXISTS (SELECT 1 FROM "ProductIngredient" pi WHERE pi."productId" = p.id) AS has_links
      FROM p
      LEFT JOIN "NationalCatalogRawProduct" r ON r."sourceUrl" = p.uri
    )
    SELECT id, barcode, name,
           CASE
             WHEN NOT has_raw THEN 'no_raw'
             ELSE 'no_ingredients'
           END AS reason
    FROM joined
    WHERE NOT has_raw
       OR (has_composition AND NOT has_links)
    ORDER BY reason, barcode
  `);

  return {
    productsWithoutRaw: rows.filter((r) => r.reason === "no_raw").length,
    productsWithoutIngredients: rows.filter((r) => r.reason === "no_ingredients").length,
    total: rows.length,
    examples: rows.slice(0, 20),
  };
}

export function printPartial(p: PartialReport, source: string): void {
  console.log(`\n─── Гейт PARTIAL (${source}) ───`);
  console.log(`  Product без raw-записи:        ${p.productsWithoutRaw}`);
  console.log(`  Product без ингредиентов:      ${p.productsWithoutIngredients}`);
  console.log(`  ВСЕГО незавершённых:           ${p.total}`);
  if (p.total > 0) {
    console.log("\n  примеры:");
    for (const e of p.examples.slice(0, 10)) {
      console.log(`    [${e.reason}] ${e.barcode}  ${e.name.slice(0, 60)}`);
    }
    console.log(
      "\n  Refresh запрещён. Допишите недостающее повторным прогоном импорта\n" +
        "  либо снимите гейт осознанно флагом --allow-partial-refresh.",
    );
  }
}
