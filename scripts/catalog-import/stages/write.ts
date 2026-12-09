/**
 * Оркестратор write-стадий 30–60.
 *
 * ПОРЯДОК И АТОМАРНОСТЬ.
 * Изображение (30) качается ДО транзакции: это сетевой I/O на секунды, держать
 * на нём транзакцию нельзя. Три обязательные стадии (40 product, 50 raw,
 * 60 ingredients) выполняются в ОДНОЙ транзакции на запись.
 *
 * Почему одной, а не тремя отдельными проходами: иначе падение между ними
 * оставляет запись в состоянии PARTIAL — товар есть, raw нет, в рекомендации
 * он не попадает, и это надо чинить отдельным прогоном. С единой транзакцией
 * PARTIAL по вине краша не возникает вовсе: либо все три, либо ни одной.
 *
 * ЧТО ИМПОРТИРУЕТСЯ. Только outcome === "NEW". Всё остальное — существующие
 * товары (EXISTS_*, PLACEHOLDER_UPGRADE) и заблокированное (SUSPECT_DUPLICATE,
 * REVIEW_CANDIDATE, EAN_CONFLICT) — пропускается без единой записи.
 */

import type { PrismaClient } from "@prisma/client";
import { acquireEanLock } from "../lib/ean-lock";
import { createProduct, safeCategoryName, upsertRaw } from "./40-product";
import { ensureImage, mapWithConcurrency, type ImageStatus } from "./30-images";
import { planIngredients, writeIngredients } from "./60-ingredients";
import type { CanonicalImportRecord, MatchResult } from "../types";

/** Построчный план: что именно будет сделано с каждой записью. */
export interface WritePlanRow {
  externalId: string;
  ean: string;
  brand: string;
  name: string;
  /** Категория, которая будет записана в Product.category. */
  category: string;
  imageStatus: ImageStatus;
  /** Токенов INCI после dm.norm_ingredients и дедупа. */
  inciTokens: number;
  /** Ingredient, которых нет в каталоге — будут созданы. */
  newIngredients: number;
  /** Ingredient, которые уже есть. */
  existingIngredients: number;
  /** Сколько связей ProductIngredient появится. */
  plannedLinks: number;
  /** Причина пропуска записи, если она не будет импортирована. */
  skipped: "image_failed" | "duplicate_ean_in_input" | null;
  /**
   * Для duplicate_ean_in_input — externalId записи, которая забрала этот EAN.
   * Позволяет разобрать, какой из товаров получил штрихкод.
   */
  eanTakenBy: string | null;
}

export interface WriteStats {
  eligible: number;

  /**
   * ПЛАН: что будет сделано. Заполняется всегда, в том числе в dry-run.
   * Не означает, что запись состоялась.
   */
  planned: {
    products: number;
    raw: number;
    ingredients: number;
    productIngredients: number;
  };

  /**
   * ФАКТ: что реально записано в БД. В dry-run остаются нулями — отчёт
   * физически не может заявить о несуществующих записях.
   */
  created: {
    products: number;
    raw: number;
    ingredients: number;
    productIngredients: number;
  };

  ingredientsExisting: number;
  ingredientsNa: number;
  images: Record<ImageStatus, number>;
  skippedNotNew: number;
  skippedNotAllowlisted: number;
  /**
   * Запись пропущена: у источника ЕСТЬ URL картинки, но скачать не удалось.
   * Product/raw/ingredients не создаются намеренно — иначе товар навсегда
   * остался бы без изображения: следующий прогон увидел бы его как
   * EXISTS_BY_BARCODE и не вернулся к нему. Пропуская запись целиком, мы
   * оставляем её в состоянии NEW, и повторный запуск снова попробует
   * скачать картинку.
   *
   * Отсутствие URL (`no_image`) импорт НЕ блокирует: возвращаться там не за чем.
   */
  skippedImageFailed: number;
  /**
   * Один и тот же EAN встречается у НЕСКОЛЬКИХ записей входного файла.
   * Импортируется первая, остальные пропускаются.
   *
   * Это НЕ гонка процессов — это качество матчинга EAN на входе: OlegON
   * присвоил один штрихкод разным товарам (например, разным ароматам одной
   * линейки). Раньше такие записи попадали в `raceLost` и выглядели как
   * «EAN занят другим процессом», что уводило диагностику в сторону.
   */
  duplicateEanInInput: number;
  /** Настоящая гонка: EAN занят между match и записью ДРУГИМ процессом. */
  raceLost: number;
  errors: number;
  plan: WritePlanRow[];
}

export function emptyWriteStats(): WriteStats {
  return {
    eligible: 0,
    planned: { products: 0, raw: 0, ingredients: 0, productIngredients: 0 },
    created: { products: 0, raw: 0, ingredients: 0, productIngredients: 0 },
    ingredientsExisting: 0,
    ingredientsNa: 0,
    images: {
      downloaded: 0,
      would_download: 0,
      skipped_existing: 0,
      no_image: 0,
      failed: 0,
    },
    skippedNotNew: 0,
    skippedNotAllowlisted: 0,
    skippedImageFailed: 0,
    duplicateEanInInput: 0,
    raceLost: 0,
    errors: 0,
    plan: [],
  };
}

export async function runWriteStages(args: {
  prisma: PrismaClient;
  results: readonly MatchResult[];
  allowlist: Set<string> | null;
  apply: boolean;
  imageConcurrency: number;
  log: (m: string) => void;
}): Promise<WriteStats> {
  const { prisma, results, allowlist, apply, log } = args;
  const stats = emptyWriteStats();

  /* ── отбор: только NEW, затем allowlist ── */

  const eligible: CanonicalImportRecord[] = [];
  for (const r of results) {
    if (r.outcome !== "NEW") {
      stats.skippedNotNew++;
      continue;
    }
    if (allowlist && !allowlist.has(r.record.externalId)) {
      stats.skippedNotAllowlisted++;
      continue;
    }
    eligible.push(r.record);
  }
  stats.eligible = eligible.length;

  /**
   * Дубликаты EAN ВНУТРИ входа. Один штрихкод не может принадлежать двум
   * товарам: первая запись забирает его, остальные пропускаются.
   *
   * Определяем ЗАРАНЕЕ, а не по факту отказа вставки, — иначе причина
   * неотличима от настоящей гонки процессов.
   */
  const eanOwner = new Map<string, string>(); // ean → externalId первой записи
  const duplicateOf = new Map<string, string>(); // externalId → externalId владельца
  for (const rec of eligible) {
    const owner = eanOwner.get(rec.ean);
    if (owner) duplicateOf.set(rec.externalId, owner);
    else eanOwner.set(rec.ean, rec.externalId);
  }
  if (duplicateOf.size > 0) {
    log(
      `[write] ⚠ ${duplicateOf.size} записей делят EAN с другими записями входа ` +
        `(${eanOwner.size} уникальных EAN на ${eligible.length} записей). ` +
        `Импортируется первая по каждому EAN — это качество матчинга OlegON, ` +
        `а не конкуренция процессов.`,
    );
  }

  log(
    `[write] к импорту: ${eligible.length}` +
      (allowlist ? ` (allowlist ${allowlist.size})` : "") +
      `; пропущено не-NEW: ${stats.skippedNotNew}` +
      (allowlist ? `, вне allowlist: ${stats.skippedNotAllowlisted}` : "") +
      `; режим: ${apply ? "APPLY" : "DRY-RUN"}`,
  );
  if (eligible.length === 0) return stats;

  /* ── Stage 30: изображения, до транзакций, пулом ── */

  log(`[write] stage 30: изображения (параллельно ${args.imageConcurrency})`);
  const images = await mapWithConcurrency(eligible, args.imageConcurrency, async (rec) => {
    const res = await ensureImage(rec, { apply });
    stats.images[res.status]++;
    if (res.status === "failed") {
      log(`[write] ⚠ картинка ${rec.externalId}: ${res.error}`);
    }
    return res;
  });
  log(
    `[write] stage 30: скачано ${stats.images.downloaded}, ` +
      `из кэша ${stats.images.skipped_existing}, без картинки ${stats.images.no_image}, ` +
      `ошибок ${stats.images.failed}`,
  );

  /* ── Stages 40–60: по записи, в одной транзакции ── */

  log(`[write] stages 40–60: ${apply ? "запись" : "read-only расчёт плана"}`);

  for (const [i, record] of eligible.entries()) {
    const imageUrl = images[i].imageUrl;
    try {
      // План считается ВСЕГДА — и в dry-run, и перед записью. Это реальный
      // вызов dm.norm_ingredients и реальная выборка Ingredient из БД,
      // просто без единой записи. Так dry-run показывает те же числа,
      // которые получатся при --apply.
      const ing = await planIngredients(prisma, record.compositionRaw);
      const imageFailed = images[i].status === "failed";
      const dupOwner = duplicateOf.get(record.externalId) ?? null;

      stats.plan.push({
        externalId: record.externalId,
        ean: record.ean,
        brand: record.brand,
        name: record.name,
        category: safeCategoryName(record.category),
        imageStatus: images[i].status,
        inciTokens: ing.tokens.length,
        newIngredients: ing.newCount,
        existingIngredients: ing.existingCount,
        plannedLinks: ing.tokens.length,
        skipped: dupOwner
          ? "duplicate_ean_in_input"
          : imageFailed
            ? "image_failed"
            : null,
        eanTakenBy: dupOwner,
      });

      // EAN уже забрала другая запись этого же входа. Не гонка — дубликат.
      if (dupOwner) {
        stats.duplicateEanInInput++;
        log(
          `[write] ${record.externalId}: EAN ${record.ean} уже присвоен записи ` +
            `${dupOwner} из этого же входа — пропуск (DUPLICATE_EAN_IN_INPUT)`,
        );
        continue;
      }

      // Картинка была, но не скачалась → не импортируем запись вовсе.
      // Так она останется NEW и следующий прогон повторит загрузку.
      if (imageFailed) {
        stats.skippedImageFailed++;
        log(
          `[write] ${record.externalId}: пропуск — изображение не скачалось ` +
            `(${images[i].error}). Товар останется NEW до следующего прогона.`,
        );
        continue;
      }

      stats.planned.products++;
      stats.planned.raw++;
      stats.planned.ingredients += ing.newCount;
      stats.planned.productIngredients += ing.tokens.length;
      stats.ingredientsExisting += ing.existingCount;
      if (ing.status === "na_no_composition") stats.ingredientsNa++;

      if (!apply) continue; // dry-run: только план, ни одной записи

      const written = await prisma.$transaction(async (tx) => {
        // Лок по EAN: сериализует с любой другой операцией над этим
        // штрихкодом (в т.ч. со стадией alias) — см. lib/ean-lock.ts.
        await acquireEanLock(tx, record.ean);

        // Перепроверка под локом: между match и записью товар мог появиться.
        const taken = await tx.product.findUnique({
          where: { barcode: record.ean },
          select: { id: true },
        });
        if (taken) return null; // гонку проиграли — не наша запись

        const productId = await createProduct(tx, record, imageUrl);
        await upsertRaw(tx, record, imageUrl);
        const written = await writeIngredients(tx, productId, record.compositionRaw);
        return { productId, ing: written };
      });

      if (!written) {
        // Сюда попадаем только если EAN заняли МЕЖДУ match и записью, причём
        // не записью этого же входа (те отсеяны выше). Это настоящая гонка.
        stats.raceLost++;
        log(
          `[write] ${record.externalId}: EAN ${record.ean} занят другим ПРОЦЕССОМ ` +
            `между проверкой и записью — пропуск`,
        );
        continue;
      }

      stats.created.products++;
      stats.created.raw++;
      stats.created.ingredients += written.ing.ingredientsCreated;
      stats.created.productIngredients += written.ing.linksCreated;

      if ((stats.created.products + stats.raceLost) % 25 === 0) {
        log(`[write] обработано ${i + 1}/${eligible.length}`);
      }
    } catch (e) {
      stats.errors++;
      log(`[write] ✗ ${record.externalId}: ${(e as Error).message}`);
    }
  }

  return stats;
}
