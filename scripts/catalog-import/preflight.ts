/**
 * Preflight-аудит перед импортом каталога. ТОЛЬКО ЧТЕНИЕ.
 *
 *   npm run catalog:preflight
 *
 * Проверяет всё, что может сорвать импорт или миграцию:
 *   1. дубли (source, externalId) — блокируют CREATE UNIQUE INDEX;
 *   2. применён ли уже unique-индекс;
 *   3. товары под баркодом-плейсхолдером (mc:%) от старого stage-import.ts;
 *   4. наличие функций dm.* (без них не посчитать ключи и токены INCI);
 *   5. наличие DM materialized views;
 *   6. фильтр source в dm.dm_products — увидит ли DM новые источники;
 *   7. доступность каталога изображений на запись;
 *   8. объём каталога (для оценки стоимости матчинга).
 *
 * Exit code 1 — есть блокирующие проблемы.
 */

import { promises as fs } from "node:fs";
import { Prisma } from "@prisma/client";
import { closeDb, getPrisma } from "./lib/db";
import { IMAGES_DIR } from "./config";

interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

const checks: Check[] = [];

function add(name: string, status: Check["status"], detail: string): void {
  checks.push({ name, status, detail });
}

async function main(): Promise<void> {
  const prisma = getPrisma();

  /* ── 1. дубли (source, externalId) ── */
  const dupes = await prisma.$queryRaw<
    { source: string; externalId: string; n: bigint }[]
  >(Prisma.sql`
    SELECT "source", "externalId", count(*) AS n
    FROM "Product"
    WHERE "externalId" IS NOT NULL
    GROUP BY 1, 2
    HAVING count(*) > 1
    ORDER BY n DESC
    LIMIT 20
  `);
  if (dupes.length === 0) {
    add("Дубли (source, externalId)", "ok", "не найдены — миграция применима");
  } else {
    add(
      "Дубли (source, externalId)",
      "fail",
      `${dupes.length}+ групп. CREATE UNIQUE INDEX упадёт. Примеры: ` +
        dupes
          .slice(0, 5)
          .map((d) => `${d.source}/${d.externalId} ×${d.n}`)
          .join(", "),
    );
  }

  /* ── 2. применён ли unique-индекс ── */
  const idx = await prisma.$queryRaw<{ indexname: string }[]>(Prisma.sql`
    SELECT indexname FROM pg_indexes
    WHERE tablename = 'Product' AND indexname = 'Product_source_externalId_key'
  `);
  add(
    "Индекс Product_source_externalId_key",
    idx.length > 0 ? "ok" : "warn",
    idx.length > 0
      ? "применён"
      : "не применён — выполните `npx prisma migrate deploy`",
  );

  /* ── 3. баркоды-плейсхолдеры ── */
  const placeholders = await prisma.$queryRaw<{ source: string; n: bigint }[]>(
    Prisma.sql`
      SELECT "source", count(*) AS n
      FROM "Product"
      WHERE "barcode" LIKE 'mc:%'
      GROUP BY 1
    `,
  );
  const totalPlaceholders = placeholders.reduce((a, r) => a + Number(r.n), 0);
  add(
    "Товары под плейсхолдером mc:%",
    "ok",
    totalPlaceholders === 0
      ? "нет — старый stage-import.ts в БД не отработал"
      : `${totalPlaceholders} шт. Тир 3 матчера обновит их на настоящий EAN ` +
        `(${placeholders.map((p) => `${p.source}: ${p.n}`).join(", ")})`,
  );

  /* ── 4. функции dm.* ── */
  const fns = ["norm_ingredients", "brand_key", "name_key", "extract_volume", "is_valid_ean"];
  const present = await prisma.$queryRaw<{ proname: string }[]>(Prisma.sql`
    SELECT p.proname
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'dm' AND p.proname = ANY(${fns}::text[])
  `);
  const missing = fns.filter((f) => !present.some((p) => p.proname === f));
  add(
    "Функции dm.*",
    missing.length === 0 ? "ok" : "fail",
    missing.length === 0
      ? `все на месте (${fns.length})`
      : `отсутствуют: ${missing.join(", ")}. Примените sql/dm/10_dm_functions.sql`,
  );

  /* ── 5. DM materialized views ── */
  const mvs = [
    "dm.dm_products",
    "dm.product_ingredient_features",
    "dm.product_canonical",
    "dm.reco_profile_feed",
  ];
  const mvRows = await prisma.$queryRaw<{ rel: string; present: string | null }[]>(
    Prisma.sql`
      SELECT u.rel, to_regclass(u.rel)::text AS present
      FROM unnest(${mvs}::text[]) AS u(rel)
    `,
  );
  const missingMv = mvRows.filter((r) => !r.present).map((r) => r.rel);
  add(
    "DM materialized views",
    missingMv.length === 0 ? "ok" : "warn",
    missingMv.length === 0
      ? "все четыре на месте"
      : `отсутствуют: ${missingMv.join(", ")} — рекомендации работают по ` +
        `legacy-пути. Примените sql/dm/20,32,34`,
  );

  /* ── 6. фильтр source в dm.dm_products ── */
  if (mvRows.find((r) => r.rel === "dm.dm_products")?.present) {
    const def = await prisma.$queryRaw<{ def: string }[]>(Prisma.sql`
      SELECT definition AS def FROM pg_matviews
      WHERE schemaname = 'dm' AND matviewname = 'dm_products'
    `);
    const sql = def[0]?.def ?? "";
    const narrow = /source\s*=\s*'national_catalog'/.test(sql);
    add(
      "Фильтр source в dm.dm_products",
      narrow ? "warn" : "ok",
      narrow
        ? "жёстко ограничен 'national_catalog' — товары других источников " +
          "НЕ попадут в рекомендации. Расширьте WHERE в sql/dm/20_dm_products.sql"
        : "не ограничен одним источником",
    );

    const bySource = await prisma.$queryRaw<{ source: string; n: bigint }[]>(
      Prisma.sql`
        SELECT "source", count(*) AS n
        FROM "NationalCatalogRawProduct" GROUP BY 1 ORDER BY n DESC
      `,
    );
    add(
      "Raw-слой по источникам",
      "ok",
      bySource.length
        ? bySource.map((r) => `${r.source}: ${r.n}`).join(", ")
        : "пусто",
    );
  }

  /* ── 7. хранилище изображений ── */
  try {
    await fs.mkdir(IMAGES_DIR, { recursive: true });
    await fs.access(IMAGES_DIR);
    add("Хранилище изображений", "ok", IMAGES_DIR);
  } catch (e) {
    add(
      "Хранилище изображений",
      "warn",
      `${IMAGES_DIR} недоступен: ${(e as Error).message}. ` +
        `Задайте SKINLY_STORAGE_DIR`,
    );
  }

  /* ── 8. объём каталога ── */
  const [products, ingredients, links] = await Promise.all([
    prisma.product.count(),
    prisma.ingredient.count(),
    prisma.productIngredient.count(),
  ]);
  add(
    "Объём каталога",
    "ok",
    `Product: ${products}, Ingredient: ${ingredients}, ProductIngredient: ${links}`,
  );

  /* ── вывод ── */
  const icon = { ok: "✓", warn: "⚠", fail: "✗" } as const;
  console.log("\n═══ Preflight: catalog-import ═══\n");
  for (const c of checks) {
    console.log(`${icon[c.status]} ${c.name}`);
    console.log(`    ${c.detail}\n`);
  }

  const fails = checks.filter((c) => c.status === "fail");
  const warns = checks.filter((c) => c.status === "warn");
  console.log(
    `Итог: ${checks.length - fails.length - warns.length} ok, ` +
      `${warns.length} warn, ${fails.length} fail`,
  );
  if (fails.length > 0) {
    console.log("\nЕсть блокирующие проблемы — импорт запускать нельзя.");
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(closeDb);
