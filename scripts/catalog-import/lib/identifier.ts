/**
 * Alias-EAN: связывание дополнительного штрихкода с существующим Product.
 *
 * Гарантии:
 *   • Product.barcode НЕ изменяется;
 *   • новый Product НЕ создаётся;
 *   • raw-запись НЕ создаётся (business_key 'bc:<alias>' породил бы отдельную
 *     карточку в dm.dm_products);
 *   • запись только по явному решению человека — нужен точный externalId +
 *     existingProductId. Fuzzy-совпадение основанием не является;
 *   • идемпотентно: повторный запуск не создаёт вторую связь;
 *   • при конфликте не меняется НИЧЕГО, статус EAN_ALIAS_CONFLICT;
 *   • решение применяется, только если подтверждено АКТУАЛЬНЫМ входным
 *     файлом источника (recordEan !== null и совпадает с incomingEan).
 *
 * Конфликтом считается два случая:
 *   1) alias-EAN уже связан как ProductIdentifier с ДРУГИМ товаром;
 *   2) alias-EAN является Product.barcode другого товара.
 * Второй случай СУБД проверить не может (разные таблицы, триггеров в проекте
 * нет), поэтому проверка живёт здесь и в preflight, а от гонки её защищает
 * advisory-блокировка по EAN (см. lib/ean-lock.ts).
 */

import { Prisma, type PrismaClient } from "@prisma/client";
import { acquireEanLock } from "./ean-lock";
import type { AliasEanDecision } from "./manual-decisions";

export type AliasOutcome =
  | "ALIAS_CREATED"
  | "ALIAS_ALREADY_EXISTS"
  | "EAN_ALIAS_CONFLICT"
  | "ALIAS_REJECTED";

export interface AliasPlan {
  decision: AliasEanDecision;
  outcome: AliasOutcome;
  reason: string;
  /** Что именно будет/было записано. null — записи не будет. */
  write: {
    productId: string;
    type: "EAN";
    value: string;
    source: string;
    confirmedBy: string;
    confirmedAt: string;
    note: string | null;
  } | null;
  /** Товар, с которым конфликт (для отчёта). */
  conflictWith: { id: string; barcode: string; brand: string; name: string } | null;
}

/**
 * Read-only планирование: что произойдёт, без единой записи.
 * Используется и preflight'ом, и самой стадией записи — чтобы решение
 * принималось ровно одним куском кода.
 */
export async function planAlias(
  prisma: PrismaClient | Prisma.TransactionClient,
  decision: AliasEanDecision,
  recordEan: string | null,
): Promise<AliasPlan> {
  const base = { decision, write: null, conflictWith: null } as const;

  // 0. Решение обязано быть подтверждено АКТУАЛЬНЫМ входным файлом.
  //
  // recordEan === null означает, что записи с таким externalId среди
  // strong-товаров источника сейчас нет. Причины: запись выпала из выборки,
  // сменился externalId, статус откатился со strong, товар исчез из
  // выгрузки. Ни одна из них не позволяет утверждать, что решение всё ещё
  // описывает реальный товар, — поэтому применять его нельзя.
  if (recordEan === null) {
    return {
      ...base,
      outcome: "ALIAS_REJECTED",
      reason:
        `Запись externalId=${decision.externalId} отсутствует среди ` +
        `strong-товаров источника — решение не подтверждено актуальным ` +
        `входным файлом и не применяется`,
    };
  }
  if (recordEan !== decision.incomingEan) {
    return {
      ...base,
      outcome: "ALIAS_REJECTED",
      reason:
        `incomingEan=${decision.incomingEan} не совпадает с EAN записи ` +
        `${recordEan} — файл решений устарел относительно входных данных`,
    };
  }

  // 1. Целевой товар существует и это именно он (сверка по barcode).
  const target = await prisma.product.findUnique({
    where: { id: decision.existingProductId },
    select: { id: true, barcode: true, brand: true, name: true },
  });
  if (!target) {
    return {
      ...base,
      outcome: "ALIAS_REJECTED",
      reason: `Product id=${decision.existingProductId} не найден`,
    };
  }
  if (target.barcode !== decision.existingBarcode) {
    return {
      ...base,
      outcome: "ALIAS_REJECTED",
      reason:
        `У товара ${target.id} barcode=${target.barcode}, ` +
        `в решении указан ${decision.existingBarcode} — товар изменился, ` +
        `решение требует перепроверки`,
    };
  }

  // 2. Конфликт с первичным штрихкодом другого товара.
  const primaryOwner = await prisma.product.findUnique({
    where: { barcode: decision.incomingEan },
    select: { id: true, barcode: true, brand: true, name: true },
  });
  if (primaryOwner && primaryOwner.id !== target.id) {
    return {
      ...base,
      outcome: "EAN_ALIAS_CONFLICT",
      reason:
        `EAN ${decision.incomingEan} уже является основным штрихкодом ` +
        `другого товара (${primaryOwner.id})`,
      conflictWith: primaryOwner,
    };
  }
  if (primaryOwner && primaryOwner.id === target.id) {
    return {
      ...base,
      outcome: "ALIAS_ALREADY_EXISTS",
      reason: `EAN ${decision.incomingEan} уже является основным штрихкодом этого товара`,
    };
  }

  // 3. Конфликт с уже существующим alias.
  const existing = await prisma.productIdentifier.findUnique({
    where: { type_value: { type: "EAN", value: decision.incomingEan } },
    select: {
      productId: true,
      product: { select: { id: true, barcode: true, brand: true, name: true } },
    },
  });
  if (existing) {
    if (existing.productId === target.id) {
      return {
        ...base,
        outcome: "ALIAS_ALREADY_EXISTS",
        reason: `Связь уже существует — повторная запись не требуется`,
      };
    }
    return {
      ...base,
      outcome: "EAN_ALIAS_CONFLICT",
      reason:
        `EAN ${decision.incomingEan} уже связан с другим товаром ` +
        `(${existing.productId})`,
      conflictWith: existing.product,
    };
  }

  // 4. Всё чисто — можно записывать.
  return {
    decision,
    outcome: "ALIAS_CREATED",
    reason: `Будет создана связь EAN ${decision.incomingEan} → ${target.id}`,
    conflictWith: null,
    write: {
      productId: target.id,
      type: "EAN",
      value: decision.incomingEan,
      source: decision.source,
      confirmedBy: decision.confirmedBy,
      confirmedAt: decision.confirmedAt,
      note: decision.note ?? null,
    },
  };
}

/**
 * Запись по готовому плану.
 *
 * ЗАЩИТА ОТ ГОНКИ. План, построенный вне транзакции, к моменту записи может
 * устареть: параллельная stage 40 способна создать `Product` с этим же
 * штрихкодом. СУБД такое пересечение не ловит — уникальность распределена по
 * двум таблицам, триггеров нет (см. lib/ean-lock.ts).
 *
 * Поэтому запись идёт по схеме lock → replan → write в ОДНОЙ транзакции:
 *   1. pg_advisory_xact_lock по ключу EAN — сериализует всех, кто трогает
 *      этот штрихкод, включая stage 40;
 *   2. planAlias выполняется ПОВТОРНО уже под блокировкой — именно его
 *      результат решает, писать ли;
 *   3. INSERT.
 *
 * Внешний план используется только как быстрый фильтр; истиной является
 * результат перепроверки. Поэтому preflight и запись не могут разойтись:
 * решение принимает одна и та же функция.
 *
 * Идемпотентность тройная: перепроверка под локом, @@unique([type, value])
 * и трактовка P2002 (тот же владелец → ALREADY_EXISTS, другой → конфликт).
 */
export async function applyAlias(
  prisma: PrismaClient,
  plan: AliasPlan,
  recordEan: string | null,
): Promise<{ outcome: AliasOutcome; reason: string }> {
  if (!plan.write) return { outcome: plan.outcome, reason: plan.reason };
  const ean = plan.write.value;

  return prisma.$transaction(async (tx) => {
    await acquireEanLock(tx, ean);

    // Перепроверка под блокировкой — истина именно здесь.
    const fresh = await planAlias(tx, plan.decision, recordEan);
    if (fresh.outcome !== "ALIAS_CREATED" || !fresh.write) {
      return {
        outcome: fresh.outcome,
        reason: `${fresh.reason} (обнаружено при перепроверке под блокировкой)`,
      };
    }

    try {
      await tx.productIdentifier.create({
        data: {
          productId: fresh.write.productId,
          type: "EAN",
          value: fresh.write.value,
          source: fresh.write.source,
          confirmedBy: fresh.write.confirmedBy,
          confirmedAt: new Date(fresh.write.confirmedAt),
          note: fresh.write.note,
        },
      });
      return { outcome: "ALIAS_CREATED" as const, reason: fresh.reason };
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        const row = await tx.productIdentifier.findUnique({
          where: { type_value: { type: "EAN", value: ean } },
          select: { productId: true },
        });
        return row?.productId === fresh.write.productId
          ? { outcome: "ALIAS_ALREADY_EXISTS" as const, reason: "Связь уже существует" }
          : {
              outcome: "EAN_ALIAS_CONFLICT" as const,
              reason: `EAN ${ean} связан с другим товаром (${row?.productId ?? "?"})`,
            };
      }
      throw e;
    }
  });
}
