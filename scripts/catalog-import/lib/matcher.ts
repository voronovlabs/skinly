/**
 * Проверка существования товара в каталоге. ТОЛЬКО ЧТЕНИЕ.
 *
 * Пять тиров, первый сработавший побеждает:
 *
 *   1 EXISTS_BY_BARCODE      Product.barcode = ean
 *   2 EXISTS_BY_EXTERNAL_ID  Product(source, externalId)
 *   3 PLACEHOLDER_UPGRADE    Product.barcode = '<prefix><externalId>' → EAN свободен
 *   4 SUSPECT_DUPLICATE      brand_key + name_key + volume совпали   ← только отчёт
 *   5 REVIEW_CANDIDATE       similarity(name_key) внутри бренда      ← только отчёт
 *     EAN_CONFLICT           EAN занят другим товаром                ← только отчёт
 *     NEW                    ничего не найдено
 *
 * Тиры 4–5 НИКОГДА не мержат автоматически — политика merge-caretobeauty.ts
 * и merge-inn-skin.ts, где --apply запрещён по умолчанию.
 *
 * Источники без EAN (record.eanIsPlaceholder): тиры 1 и 3 неприменимы —
 * у записи нет штрихкода, который можно найти или которым можно апгрейдить.
 * Свой товар ищется по плейсхолдеру / source+externalId → EXISTS_BY_EXTERNAL_ID
 * (в т.ч. если ему уже присвоили настоящий EAN другим этапом), иначе — тиры
 * 4–5 и NEW. Поведение EAN-источников не меняется.
 *
 * Ключи считаются теми же функциями dm.brand_key / dm.name_key /
 * dm.extract_volume, что и весь каталог: собственная нормализация здесь
 * означала бы расхождение ключей с dm.dm_products.
 */

import { Prisma, type PrismaClient } from "@prisma/client";
import { FUZZY_THRESHOLD } from "../config";
import { externalKey, type BatchFacts } from "./verify-state";
import type {
  CanonicalImportRecord,
  MatchOutcome,
  MatchedProductRef,
} from "../types";

export interface IdentityMatch {
  outcome: MatchOutcome;
  existing: MatchedProductRef | null;
  confidence: number;
  reason: string;
}

/* ═════════════════ Тиры 1–3 + EAN_CONFLICT (по фактам батча) ═════════════════ */

export function matchIdentity(
  record: CanonicalImportRecord,
  facts: BatchFacts,
  placeholderPrefix: string | undefined,
): IdentityMatch {
  const eanOwner = facts.byBarcode.get(record.ean) ?? null;
  const byExternal =
    facts.byExternalId.get(externalKey(record.sourceKey, record.externalId)) ?? null;
  const placeholderRow = placeholderPrefix
    ? (facts.byPlaceholder.get(`${placeholderPrefix}${record.externalId}`) ?? null)
    : null;

  /* ── источник без EAN: только «наш ли это товар» ── */
  if (record.eanIsPlaceholder) {
    const ourRow = placeholderRow ?? byExternal;
    if (ourRow) {
      const upgraded =
        placeholderPrefix && !ourRow.barcode.startsWith(placeholderPrefix);
      return {
        outcome: "EXISTS_BY_EXTERNAL_ID",
        existing: ourRow,
        confidence: 1,
        reason: upgraded
          ? `Товар этого источника уже импортирован (barcode ${ourRow.barcode} — уже настоящий EAN)`
          : "Товар этого источника уже импортирован (плейсхолдер-баркод)",
      };
    }
    return { outcome: "NEW", existing: null, confidence: 1, reason: "Не найден (источник без EAN)" };
  }

  /* ── тир 1: EAN уже в каталоге ── */
  if (eanOwner) {
    const isOurs =
      eanOwner.source === record.sourceKey && eanOwner.externalId === record.externalId;
    if (isOurs) {
      return {
        outcome: "EXISTS_BY_EXTERNAL_ID",
        existing: eanOwner,
        confidence: 1,
        reason: "Товар этого источника уже импортирован с настоящим EAN",
      };
    }
    // EAN глобален: та же строка штрихкода = тот же физический товар,
    // просто заведённый другим источником. Не дубль и не конфликт —
    // импортировать нечего.
    return {
      outcome: "EXISTS_BY_BARCODE",
      existing: eanOwner,
      confidence: 1,
      reason: `EAN уже в каталоге (source=${eanOwner.source})`,
    };
  }

  /* ── тир 3: наш товар лежит под баркодом-плейсхолдером ── */
  // Проверяется раньше тира 2, потому что это его частный, более
  // информативный случай: известно КАКОЕ действие требуется.
  const ourRow = placeholderRow ?? byExternal;
  if (ourRow && placeholderPrefix && ourRow.barcode.startsWith(placeholderPrefix)) {
    // eanOwner === null проверен выше → EAN свободен.
    return {
      outcome: "PLACEHOLDER_UPGRADE",
      existing: ourRow,
      confidence: 1,
      reason: `Плейсхолдер ${ourRow.barcode} → настоящий EAN ${record.ean}`,
    };
  }

  /* ── тир 2: наш товар есть, но с ДРУГИМ настоящим баркодом ── */
  if (ourRow) {
    if (ourRow.barcode === record.ean) {
      return {
        outcome: "EXISTS_BY_EXTERNAL_ID",
        existing: ourRow,
        confidence: 1,
        reason: "Товар этого источника уже импортирован",
      };
    }
    // Источник утверждает один EAN, в каталоге записан другой. Молча
    // перезаписывать баркод нельзя — это ломает историю сканов и отзывы.
    return {
      outcome: "EAN_CONFLICT",
      existing: ourRow,
      confidence: 1,
      reason:
        `В каталоге EAN ${ourRow.barcode}, источник даёт ${record.ean} — ` +
        `расхождение, требуется ручной разбор`,
    };
  }

  return { outcome: "NEW", existing: null, confidence: 1, reason: "Не найден" };
}

/* ═════════════════ Тиры 4–5: дубли по нормализованному имени ═════════════════ */

interface KeyRow {
  external_id: string;
  id: string;
  barcode: string;
  brand: string;
  name: string;
  source: string;
  product_external_id: string | null;
  similarity: number;
  exact: boolean;
}

export interface DuplicateScanResult {
  matches: Map<string, IdentityMatch>;
  /** Записи, для которых проверка на дубли не выполнена (таймаут батча). */
  skipped: number;
  batches: { total: number; failed: number };
}

/**
 * Дешёвый ключ бренда: lower + ё→е + только буквы/цифры.
 *
 * Инвариант (важен для корректности): равенство `dm.brand_key` ВЛЕЧЁТ
 * равенство этого ключа. `dm.brand_key` = lower(norm_brand(brand)), а
 * norm_brand отличается от исходной строки лишь удалением ™®©«»" и
 * схлопыванием пробелов — всё это данная функция удаляет тоже. Значит
 * фильтр по cheapKey даёт НАДМНОЖЕСТВО кандидатов, и точный `dm.brand_key`
 * достаточно посчитать только на них.
 *
 * Зачем: прежняя версия звала `dm.brand_key(p.brand)` в WHERE по всей
 * таблице `Product` (63k строк). Внутри — norm_brand → is_garbage_brand с
 * несколькими regexp_replace на строку, что и давало statement timeout.
 * Дешёвый предфильтр — один regexp на строку.
 */
function cheapBrandKey(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-zа-я0-9]+/g, "");
}

/**
 * Ищет потенциальные дубли среди товаров, которые тиры 1–3 признали NEW.
 *
 * Стратегия (переработана после таймаута на каталоге 63k):
 *
 *   • вход режется на батчи по `batchSize`; каждый батч — ОТДЕЛЬНАЯ короткая
 *     транзакция со своим `SET LOCAL statement_timeout`. Глобальные настройки
 *     PostgreSQL не трогаются, длинных транзакций не появляется;
 *   • отбор кандидатов из `Product` идёт по ДЕШЁВОМУ ключу бренда (см.
 *     cheapBrandKey) — один regexp на строку вместо цепочки norm_brand;
 *   • отобранное кладётся во временную таблицу с btree(bk) и GIN-триграммным
 *     индексом по name_key, поэтому LATERAL не делает полный перебор;
 *   • fuzzy-сравнение выполняется оператором `%` (индексируемым), а порог
 *     задаётся `SET LOCAL pg_trgm.similarity_threshold` — тоже локально;
 *   • CTE помечены MATERIALIZED там, где инлайнинг привёл бы к повторному
 *     сканированию `Product` на каждую входную строку.
 *
 * Отказ отдельного батча не роняет стадию: тиры 4–5 — advisory. Записи
 * такого батча попадают в счётчик `skipped` и остаются NEW.
 */
export async function findDuplicateCandidates(
  prisma: PrismaClient,
  records: readonly CanonicalImportRecord[],
  opts: {
    statementTimeoutMs: number;
    batchSize: number;
    log: (m: string) => void;
  },
): Promise<DuplicateScanResult> {
  const matches = new Map<string, IdentityMatch>();
  let skipped = 0;
  let failed = 0;

  // Записи без пригодных ключей проверять нечем: пустой brand_key совпал бы
  // со всеми «мусорными» брендами каталога.
  const usable = records.filter((r) => cheapBrandKey(r.brand) !== "");
  skipped += records.length - usable.length;

  const batches: CanonicalImportRecord[][] = [];
  for (let i = 0; i < usable.length; i += opts.batchSize) {
    batches.push(usable.slice(i, i + opts.batchSize));
  }

  for (const [n, batch] of batches.entries()) {
    try {
      const rows = await scanBatch(prisma, batch, opts.statementTimeoutMs);
      for (const r of rows) {
        const existing: MatchedProductRef = {
          id: r.id,
          barcode: r.barcode,
          brand: r.brand,
          name: r.name,
          source: r.source,
          externalId: r.product_external_id,
        };
        matches.set(
          r.external_id,
          r.exact
            ? {
                outcome: "SUSPECT_DUPLICATE",
                existing,
                confidence: 0.97,
                reason:
                  "Совпали brand_key + name_key + volume — вероятно тот же " +
                  "товар из другого источника. Автоматически не мержим.",
              }
            : {
                outcome: "REVIEW_CANDIDATE",
                existing,
                confidence: r.similarity,
                reason:
                  `Похожее название внутри бренда (similarity=` +
                  `${r.similarity.toFixed(2)}). Требуется ручная проверка.`,
              },
        );
      }
      opts.log(
        `[match] дубли: батч ${n + 1}/${batches.length} — ` +
          `${batch.length} записей, найдено ${rows.length}`,
      );
    } catch (e) {
      failed++;
      skipped += batch.length;
      opts.log(
        `[match] ⚠ батч ${n + 1}/${batches.length} не выполнен ` +
          `(${(e as Error).message}). ${batch.length} записей остаются NEW ` +
          `без проверки на дубли; тиры 1–3 не затронуты.`,
      );
    }
  }

  return { matches, skipped, batches: { total: batches.length, failed } };
}

/** Один батч = одна короткая транзакция. */
async function scanBatch(
  prisma: PrismaClient,
  batch: readonly CanonicalImportRecord[],
  statementTimeoutMs: number,
): Promise<KeyRow[]> {
  const externalIds = batch.map((r) => r.externalId);
  const brands = batch.map((r) => r.brand);
  const names = batch.map((r) => r.name);
  const cheapKeys = [...new Set(batch.map((r) => cheapBrandKey(r.brand)))];

  return prisma.$transaction(
    async (tx) => {
      // Только на эту транзакцию. Глобальный statement_timeout не меняется.
      await tx.$executeRawUnsafe(
        `SET LOCAL statement_timeout = ${Math.trunc(statementTimeoutMs)}`,
      );
      // Порог для оператора % (pg_trgm). Тоже локально.
      await tx.$executeRawUnsafe(
        `SET LOCAL pg_trgm.similarity_threshold = ${FUZZY_THRESHOLD}`,
      );

      // Кандидаты каталога: дешёвый предфильтр, точные ключи — только на
      // выживших. Один проход по Product на батч.
      await tx.$executeRaw(Prisma.sql`
        CREATE TEMP TABLE _ci_cand ON COMMIT DROP AS
        SELECT
          p.id, p.barcode, p.brand, p.name, p.source,
          p."externalId"             AS product_external_id,
          dm.brand_key(p.brand)      AS bk,
          dm.name_key(p.name)        AS nk,
          dm.extract_volume(p.name)  AS vol
        FROM "Product" p
        WHERE regexp_replace(
                translate(lower(p.brand), 'ё', 'е'), '[^a-zа-я0-9]+', '', 'g'
              ) = ANY(${cheapKeys}::text[])
      `);

      // Без индексов LATERAL выродился бы в полный перебор кандидатов
      // на каждую входную строку.
      await tx.$executeRaw(Prisma.sql`CREATE INDEX ON _ci_cand (bk)`);
      await tx.$executeRaw(
        Prisma.sql`CREATE INDEX ON _ci_cand USING gin (nk gin_trgm_ops)`,
      );
      await tx.$executeRaw(Prisma.sql`ANALYZE _ci_cand`);

      return tx.$queryRaw<KeyRow[]>(Prisma.sql`
        WITH inp AS MATERIALIZED (
          SELECT
            t.external_id,
            dm.brand_key(t.brand)     AS bk,
            dm.name_key(t.name)       AS nk,
            dm.extract_volume(t.name) AS vol
          FROM unnest(
                 ${externalIds}::text[], ${brands}::text[], ${names}::text[]
               ) AS t(external_id, brand, name)
        )
        SELECT
          i.external_id,
          c.id, c.barcode, c.brand, c.name, c.source, c.product_external_id,
          similarity(i.nk, c.nk)::float8 AS similarity,
          (i.nk = c.nk AND coalesce(i.vol,'') = coalesce(c.vol,'')) AS exact
        FROM inp i
        JOIN LATERAL (
          SELECT k.*
          FROM _ci_cand k
          WHERE k.bk = i.bk
            AND k.nk IS NOT NULL
            AND (
              (k.nk = i.nk AND coalesce(k.vol,'') = coalesce(i.vol,''))
              OR k.nk % i.nk          -- индексируемый аналог similarity() >= порог
            )
          ORDER BY
            (k.nk = i.nk AND coalesce(k.vol,'') = coalesce(i.vol,'')) DESC,
            similarity(i.nk, k.nk) DESC
          LIMIT 1
        ) c ON true
        WHERE i.bk <> '' AND i.nk IS NOT NULL
      `);
    },
    { timeout: statementTimeoutMs + 15_000, maxWait: 15_000 },
  );
}
