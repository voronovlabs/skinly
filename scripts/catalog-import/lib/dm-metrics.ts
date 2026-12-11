/**
 * Замеры DM-слоя. ТОЛЬКО ЧТЕНИЕ.
 *
 * Используются и preflight'ом (замер «до»), и стадией 70 (замер «после»),
 * поэтому цифры сопоставимы по построению — считает один код.
 *
 * Гейты продублированы из sql/dm/34_reco_candidates.sql и
 * lib/db/repositories/dm-recommendations.ts. При изменении GATES править
 * все три места (это уже отмечено в SQL комментарием).
 */

import { Prisma, type PrismaClient } from "@prisma/client";

export interface DmMetrics {
  /** Строк в dm.dm_products по источникам. */
  productsBySource: Record<string, number>;
  /** Проходят все reco-гейты, по источникам. */
  passingGatesBySource: Record<string, number>;
  /** Реально попали в dm.reco_profile_feed (там LIMIT 500), по источникам. */
  inFeedBySource: Record<string, number>;
  /** Почему товары источника не проходят гейты. */
  gateFailures: Record<string, number>;
  /** Существуют ли MV на момент замера. */
  mvPresent: Record<string, boolean>;
}

const GATES = Prisma.sql`
  p.barcode IS NOT NULL
  AND p.image_url IS NOT NULL
  AND p.image_url !~* '1x1|placeholder|no[-_]image|default'
  AND p.brand_normalized IS NOT NULL
  AND p.category <> 'Прочее'
  AND p.quality_score >= 50
  AND f.recognized_ratio >= 0.3
`;

async function toMap(
  rows: { source: string | null; n: bigint }[],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const r of rows) out[r.source ?? "(null)"] = Number(r.n);
  return out;
}

export async function measureDm(
  prisma: PrismaClient,
  focusSource: string,
): Promise<DmMetrics> {
  const mv = await prisma.$queryRaw<{ rel: string; present: string | null }[]>(
    Prisma.sql`
      SELECT u.rel, to_regclass(u.rel)::text AS present
      FROM unnest(ARRAY[
        'dm.dm_products','dm.product_ingredient_features',
        'dm.product_canonical','dm.reco_profile_feed'
      ]::text[]) AS u(rel)
    `,
  );
  const mvPresent: Record<string, boolean> = {};
  for (const m of mv) mvPresent[m.rel] = Boolean(m.present);

  const empty: DmMetrics = {
    productsBySource: {},
    passingGatesBySource: {},
    inFeedBySource: {},
    gateFailures: {},
    mvPresent,
  };
  if (!mvPresent["dm.dm_products"]) return empty;

  empty.productsBySource = await toMap(
    await prisma.$queryRaw(
      Prisma.sql`SELECT source, count(*) AS n FROM dm.dm_products GROUP BY 1 ORDER BY 1`,
    ),
  );

  if (!mvPresent["dm.product_ingredient_features"]) return empty;

  empty.passingGatesBySource = await toMap(
    await prisma.$queryRaw(Prisma.sql`
      SELECT p.source, count(*) AS n
      FROM dm.dm_products p
      JOIN dm.product_ingredient_features f USING (business_key)
      WHERE ${GATES}
      GROUP BY 1 ORDER BY 1
    `),
  );

  // Разбор причин отказа — только по интересующему источнику.
  const gf = await prisma.$queryRaw<
    {
      no_barcode: bigint;
      no_image: bigint;
      no_brand: bigint;
      other_category: bigint;
      low_quality: bigint;
      low_ratio: bigint;
      total: bigint;
    }[]
  >(Prisma.sql`
    SELECT
      count(*) FILTER (WHERE p.barcode IS NULL)                         AS no_barcode,
      count(*) FILTER (WHERE p.image_url IS NULL
                          OR p.image_url ~* '1x1|placeholder|no[-_]image|default') AS no_image,
      count(*) FILTER (WHERE p.brand_normalized IS NULL)                AS no_brand,
      count(*) FILTER (WHERE p.category = 'Прочее')                     AS other_category,
      count(*) FILTER (WHERE p.quality_score < 50)                      AS low_quality,
      count(*) FILTER (WHERE coalesce(f.recognized_ratio, 0) < 0.3)     AS low_ratio,
      count(*)                                                          AS total
    FROM dm.dm_products p
    LEFT JOIN dm.product_ingredient_features f USING (business_key)
    WHERE p.source = ${focusSource}
  `);
  if (gf[0]) {
    empty.gateFailures = {
      no_barcode: Number(gf[0].no_barcode),
      no_image: Number(gf[0].no_image),
      no_brand: Number(gf[0].no_brand),
      category_other: Number(gf[0].other_category),
      quality_below_50: Number(gf[0].low_quality),
      recognized_ratio_below_03: Number(gf[0].low_ratio),
      total_in_dm: Number(gf[0].total),
    };
  }

  if (mvPresent["dm.reco_profile_feed"]) {
    empty.inFeedBySource = await toMap(
      await prisma.$queryRaw(Prisma.sql`
        SELECT p.source, count(*) AS n
        FROM dm.reco_profile_feed feed
        JOIN dm.dm_products p USING (business_key)
        GROUP BY 1 ORDER BY 1
      `),
    );
  }

  return empty;
}

/** Печать замера в консоль. */
export function printMetrics(m: DmMetrics, title: string): void {
  console.log(`\n─── ${title} ───`);
  console.log("MV на месте:");
  for (const [k, v] of Object.entries(m.mvPresent)) {
    console.log(`  ${v ? "✓" : "✗"} ${k}`);
  }
  const sources = [
    ...new Set([
      ...Object.keys(m.productsBySource),
      ...Object.keys(m.passingGatesBySource),
      ...Object.keys(m.inFeedBySource),
    ]),
  ].sort();
  if (sources.length === 0) {
    console.log("  (dm.dm_products недоступна)");
    return;
  }
  console.log(`\n${"источник".padEnd(20)} ${"в dm_products".padStart(14)} ${"проходят гейты".padStart(15)} ${"в reco_feed".padStart(12)}`);
  for (const s of sources) {
    console.log(
      `${s.padEnd(20)} ${String(m.productsBySource[s] ?? 0).padStart(14)} ` +
        `${String(m.passingGatesBySource[s] ?? 0).padStart(15)} ` +
        `${String(m.inFeedBySource[s] ?? 0).padStart(12)}`,
    );
  }
  if (Object.keys(m.gateFailures).length > 0) {
    console.log("\nпричины отказа гейтов (интересующий источник):");
    for (const [k, v] of Object.entries(m.gateFailures)) {
      console.log(`  ${k.padEnd(28)} ${v}`);
    }
  }
}

/** Разница двух замеров — для отчёта «до/после». */
export function diffMetrics(before: DmMetrics, after: DmMetrics, source: string) {
  const d = (a?: number, b?: number) => (b ?? 0) - (a ?? 0);
  return {
    dmProducts: {
      before: before.productsBySource[source] ?? 0,
      after: after.productsBySource[source] ?? 0,
      delta: d(before.productsBySource[source], after.productsBySource[source]),
    },
    passingGates: {
      before: before.passingGatesBySource[source] ?? 0,
      after: after.passingGatesBySource[source] ?? 0,
      delta: d(before.passingGatesBySource[source], after.passingGatesBySource[source]),
    },
    inFeed: {
      before: before.inFeedBySource[source] ?? 0,
      after: after.inFeedBySource[source] ?? 0,
      delta: d(before.inFeedBySource[source], after.inFeedBySource[source]),
    },
  };
}
