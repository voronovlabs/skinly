/**
 * Stage 70 — включение источника в DM-слой и refresh зависимых витрин.
 *
 *   npm run catalog:dm-preflight -- magnit_cosmetic     ← только чтение
 *   npm run catalog:dm-refresh   -- magnit_cosmetic --apply
 *
 * ЧТО ДЕЛАЕТ И ЧЕГО НЕ ДЕЛАЕТ.
 * Скрипт НЕ применяет DDL-файлы sql/dm/*.sql. В 10_dm_functions.sql 24
 * вхождения `$$` (тела функций), а Prisma не умеет multi-statement — наивный
 * split по ';' разорвал бы тело функции посередине. DDL применяется через
 * psql скриптом scripts/dm/apply-dm-layer.sh, который знает правильный
 * порядок сноса зависимых MV.
 *
 * Здесь: preflight, гейт PARTIAL, вызов трёх refresh-функций в обязательном
 * порядке и замер «до/после».
 *
 * Порядок refresh фиксирован (sql/dm/34_reco_candidates.sql:110-113):
 *   dm.refresh_dm_products()
 *   dm.refresh_product_ingredient_features()
 *   dm.refresh_reco_candidates()
 * Нарушение порядка даёт витрину, построенную на устаревшем слое.
 */

import { parseArgs } from "node:util";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { Prisma } from "@prisma/client";
import { closeDb, getPrisma } from "./lib/db";
import { measureDm, printMetrics, diffMetrics, type DmMetrics } from "./lib/dm-metrics";
import { checkPartial, printPartial } from "./lib/partial-gate";
import { ROOT } from "./config";

const REFRESH_STEPS = [
  { fn: "dm.refresh_dm_products()", note: "витрина товаров" },
  { fn: "dm.refresh_product_ingredient_features()", note: "признаки состава" },
  { fn: "dm.refresh_reco_candidates()", note: "product_canonical + reco_profile_feed" },
] as const;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      apply: { type: "boolean", default: false },
      "allow-partial-refresh": { type: "boolean", default: false },
      "statement-timeout-ms": { type: "string", default: "600000" },
    },
  });

  const source = positionals[0];
  if (!source) {
    console.log("Использование: npm run catalog:dm-refresh -- <source> [--apply]");
    return;
  }

  const prisma = getPrisma();
  const apply = Boolean(values.apply);

  console.log(`\n═══ DM Stage 70: ${source} ═══`);
  console.log(`режим: ${apply ? "APPLY (refresh витрин)" : "READ-ONLY (preflight)"}\n`);

  /* ── 1. Предусловия ── */

  const fns = await prisma.$queryRaw<{ proname: string }[]>(Prisma.sql`
    SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'dm' AND p.proname = ANY(ARRAY[
      'refresh_dm_products','refresh_product_ingredient_features',
      'refresh_reco_candidates','norm_cat_level'
    ]::text[])
  `);
  const have = new Set(fns.map((f) => f.proname));
  const missing = [
    "refresh_dm_products",
    "refresh_product_ingredient_features",
    "refresh_reco_candidates",
    "norm_cat_level",
  ].filter((f) => !have.has(f));

  console.log("─── Предусловия ───");
  for (const f of ["norm_cat_level", ...REFRESH_STEPS.map((s) => s.fn.replace("dm.", "").replace("()", ""))]) {
    console.log(`  ${have.has(f) ? "✓" : "✗"} dm.${f}`);
  }
  if (missing.length > 0) {
    console.log(
      `\n✗ Не применён актуальный DDL: отсутствуют ${missing.join(", ")}.\n` +
        `  Выполните: bash scripts/dm/apply-dm-layer.sh\n` +
        `  (dm.norm_cat_level нужна для маппинга категорий Магнита.)`,
    );
    process.exitCode = 1;
    return;
  }

  // Видит ли dm_products новый источник — то есть применён ли обновлённый
  // 20_dm_products.sql с расширенным списком источников.
  const def = await prisma.$queryRaw<{ def: string }[]>(Prisma.sql`
    SELECT definition AS def FROM pg_matviews
    WHERE schemaname = 'dm' AND matviewname = 'dm_products'
  `);
  const sees = def[0]?.def?.includes(source) ?? false;
  console.log(`  ${sees ? "✓" : "✗"} dm.dm_products включает источник "${source}"`);
  if (!sees) {
    console.log(
      `\n✗ Определение dm.dm_products не содержит "${source}".\n` +
        `  Примените обновлённый sql/dm/20_dm_products.sql:\n` +
        `  bash scripts/dm/apply-dm-layer.sh`,
    );
    process.exitCode = 1;
    return;
  }

  /* ── 2. Замер «до» ── */

  const before = await measureDm(prisma, source);
  printMetrics(before, "Замер ДО");

  /* ── 3. Гейт PARTIAL ── */

  const partial = await checkPartial(prisma, source);
  printPartial(partial, source);

  const gateBlocks = partial.total > 0 && !values["allow-partial-refresh"];
  if (gateBlocks) {
    console.log("\n✗ Refresh НЕ выполнен: есть незавершённые записи.");
    await saveBaseline(source, before, partial, null);
    process.exitCode = 2;
    return;
  }
  if (partial.total > 0) {
    console.log(
      `\n⚠ Гейт снят флагом --allow-partial-refresh: ${partial.total} ` +
        `незавершённых записей будут опубликованы как есть.`,
    );
  }

  if (!apply) {
    console.log("\n─── План ───");
    for (const [i, s] of REFRESH_STEPS.entries()) {
      console.log(`  ${i + 1}. SELECT ${s.fn};   — ${s.note}`);
    }
    console.log("\nREAD-ONLY: refresh не выполнялся. Для применения добавьте --apply.");
    await saveBaseline(source, before, partial, null);
    return;
  }

  /* ── 4. Refresh ── */

  console.log("\n─── Refresh ───");
  const timeout = Number(values["statement-timeout-ms"]);
  for (const [i, step] of REFRESH_STEPS.entries()) {
    const t0 = Date.now();
    // CONCURRENTLY внутри функций — приложение не блокируется. Таймаут
    // локальный, глобальные настройки PostgreSQL не изменяются.
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${timeout}`);
        await tx.$executeRawUnsafe(`SELECT ${step.fn}`);
      },
      { timeout: timeout + 30_000, maxWait: 30_000 },
    );
    console.log(
      `  ${i + 1}/${REFRESH_STEPS.length} ${step.fn} — ${Math.round((Date.now() - t0) / 1000)} с`,
    );
  }

  /* ── 5. Замер «после» ── */

  const after = await measureDm(prisma, source);
  printMetrics(after, "Замер ПОСЛЕ");

  const d = diffMetrics(before, after, source);
  console.log(`\n─── Изменение для ${source} ───`);
  console.log(`  в dm.dm_products:     ${d.dmProducts.before} → ${d.dmProducts.after}  (${sign(d.dmProducts.delta)})`);
  console.log(`  проходят reco-гейты:  ${d.passingGates.before} → ${d.passingGates.after}  (${sign(d.passingGates.delta)})`);
  console.log(`  в reco_profile_feed:  ${d.inFeed.before} → ${d.inFeed.after}  (${sign(d.inFeed.delta)})`);
  console.log(
    "\n⚠ reco_profile_feed ограничен LIMIT 500 по всему каталогу — прирост " +
      "может быть меньше числа прошедших гейты.",
  );
  console.log("\n⚠ Перезапустите web: memo hasRecoMvs кэшируется на процесс.");

  await saveBaseline(source, before, partial, after);
}

function sign(n: number): string {
  return n > 0 ? `+${n}` : String(n);
}

async function saveBaseline(
  source: string,
  before: DmMetrics,
  partial: Awaited<ReturnType<typeof checkPartial>>,
  after: DmMetrics | null,
): Promise<void> {
  const dir = path.join(ROOT, "reports", "catalog-import");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `dm-${source}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await fs.writeFile(
    file,
    JSON.stringify({ source, at: new Date().toISOString(), before, partial, after }, null, 2),
    "utf-8",
  );
  console.log(`\nЗамер сохранён: ${file}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(closeDb);
