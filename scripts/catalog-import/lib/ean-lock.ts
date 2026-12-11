/**
 * Транзакционная блокировка по EAN — защита от гонки между записью
 * `Product.barcode` и `ProductIdentifier.value`.
 *
 * ПРОБЛЕМА. Уникальность штрихкода в проекте распределена по двум таблицам:
 *   • `Product.barcode`                  @unique
 *   • `ProductIdentifier.(type, value)`  @unique
 * СУБД не может проверить их пересечение: это разные таблицы, а триггеров в
 * проекте нет (см. аудит — ни одного CREATE TRIGGER). Значит существует окно:
 *
 *   T1 (stage 40): проверил, что EAN X свободен → …
 *   T2 (alias):    проверил, что EAN X свободен → …
 *   T1:            INSERT Product(barcode = X)          ✓
 *   T2:            INSERT ProductIdentifier(value = X)  ✓ ← оба прошли,
 *                  один и тот же штрихкод указывает на два разных товара
 *
 * РЕШЕНИЕ. Обе операции берут advisory-блокировку, ключом которой служит сам
 * EAN, и делают проверку ВНУТРИ неё. Тогда второй участник дождётся первого,
 * перепроверит состояние и корректно завершится конфликтом.
 *
 * Почему advisory, а не SELECT … FOR UPDATE: блокировать нужно ЗНАЧЕНИЕ,
 * которого может ещё не быть ни в одной таблице. Строки для блокировки нет.
 *
 * `pg_advisory_xact_lock` освобождается автоматически при COMMIT/ROLLBACK,
 * поэтому упавший процесс не оставляет висящую блокировку — в отличие от
 * session-scoped `pg_advisory_lock`, который в пуле Prisma вообще ненадёжен
 * (следующий запрос может уйти в другое соединение).
 *
 * ИНВАРИАНТ, который обязаны соблюдать все write-операции со штрихкодами:
 *   любая проверка «свободен ли EAN» и последующая запись выполняются
 *   в ОДНОЙ транзакции, начатой с acquireEanLock(tx, ean).
 */

import { Prisma } from "@prisma/client";

/**
 * Префикс пространства имён. Advisory-локи глобальны для всей БД, поэтому
 * ключ строится из префикса — так он не столкнётся с любым другим кодом,
 * который вздумает брать advisory-локи по своим значениям.
 *
 * Раньше пространство имён передавалось отдельным первым аргументом
 * двухаргументной формы. Это привело к ошибке:
 *
 *   ERROR: function pg_advisory_xact_lock(bigint, integer) does not exist
 *
 * Prisma отправляла JS-число как int8, а `hashtext` возвращает int4 —
 * такой перегрузки в PostgreSQL нет (есть только `(bigint)` и `(int4, int4)`).
 * Теперь используется ОДНА однозначная сигнатура `pg_advisory_xact_lock(bigint)`
 * с ключом от `hashtextextended(text, bigint) → bigint`, поэтому путаницы
 * перегрузок не возникает в принципе.
 */
const EAN_LOCK_PREFIX = "skinly:ean:";

/** Ключ блокировки. Единая точка — обе операции обязаны считать его одинаково. */
function lockKey(ean: string): string {
  return `${EAN_LOCK_PREFIX}${ean}`;
}

/**
 * Берёт транзакционную блокировку по EAN. Блокирующая: если ключ занят,
 * ждёт освобождения, а не падает — конкурирующие операции над одним
 * штрихкодом должны выполниться последовательно, а не отвалиться.
 *
 * Вызывать ПЕРВЫМ действием транзакции, до любых проверок.
 *
 * Значение EAN передаётся ПАРАМЕТРОМ (`$1`), а не конкатенацией в текст
 * запроса: строка приходит из внешнего источника данных.
 */
export async function acquireEanLock(
  tx: Prisma.TransactionClient,
  ean: string,
): Promise<void> {
  await tx.$executeRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(ean)}::text, 0::bigint))`,
  );
}

/**
 * Неблокирующий вариант — для мест, где ждать нельзя и корректнее пропустить
 * запись до следующего прогона. Возвращает false, если ключ занят.
 */
export async function tryAcquireEanLock(
  tx: Prisma.TransactionClient,
  ean: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ locked: boolean }[]>(
    Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey(ean)}::text, 0::bigint)) AS locked`,
  );
  return rows[0]?.locked === true;
}

/**
 * Тот же ключ, что использует блокировка, — для диагностики и smoke-теста.
 * Вычисляется на стороне Postgres, чтобы совпадение было гарантированным,
 * а не воспроизведённым в TS.
 */
export async function eanLockKey(
  tx: Prisma.TransactionClient,
  ean: string,
): Promise<bigint> {
  const rows = await tx.$queryRaw<{ key: bigint }[]>(
    Prisma.sql`SELECT hashtextextended(${lockKey(ean)}::text, 0::bigint) AS key`,
  );
  return rows[0].key;
}
