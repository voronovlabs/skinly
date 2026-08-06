/**
 * Smoke-тест advisory-блокировки по EAN.
 *
 *   npm run smoke:ean-lock
 *
 * Только чтение: берутся и отпускаются advisory-локи, ни одна таблица не
 * изменяется. Проверяет то, на чём упал первый боевой прогон:
 *
 *   1. вызов проходит вообще — правильная перегрузка
 *      pg_advisory_xact_lock(bigint), а не (bigint, integer);
 *   2. ключ детерминирован: один EAN → один ключ, разные EAN → разные;
 *   3. лок реально виден в pg_locks внутри транзакции;
 *   4. взаимное исключение: пока транзакция A держит ключ, транзакция B
 *      из ДРУГОГО соединения не может его взять — именно это сериализует
 *      write-stage Product и alias-EAN apply;
 *   5. лок снимается при завершении транзакции.
 *
 * Exit code 1 — любой шаг не прошёл.
 */

import { PrismaClient } from "@prisma/client";
import { acquireEanLock, eanLockKey, tryAcquireEanLock } from "./lib/ean-lock";

const TEST_EAN = "0000000000000"; // синтетический, в каталоге отсутствует
const OTHER_EAN = "0000000000001";

let failures = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? `\n    ${detail}` : ""}`);
}

async function main(): Promise<void> {
  const a = new PrismaClient({ log: ["error"] });
  const b = new PrismaClient({ log: ["error"] });

  try {
    /* 1–3: сигнатура, детерминизм ключа, видимость в pg_locks */
    const { key, otherKey, locksHeld } = await a.$transaction(async (tx) => {
      await acquireEanLock(tx, TEST_EAN);

      const key = await eanLockKey(tx, TEST_EAN);
      const again = await eanLockKey(tx, TEST_EAN);
      const otherKey = await eanLockKey(tx, OTHER_EAN);

      check("вызов pg_advisory_xact_lock(bigint) проходит", true);
      check("ключ детерминирован (один EAN → один ключ)", key === again,
        `${key} vs ${again}`);
      check("разные EAN → разные ключи", key !== otherKey,
        `${key} vs ${otherKey}`);

      const rows = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_locks
        WHERE locktype = 'advisory' AND pid = pg_backend_pid()
      `;
      return { key, otherKey, locksHeld: Number(rows[0].n) };
    });
    check("лок виден в pg_locks внутри транзакции", locksHeld > 0,
      `advisory-локов: ${locksHeld}`);

    /* 4: взаимное исключение между соединениями */
    let bCouldLockWhileHeld: boolean | null = null;
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));

    const holder = a.$transaction(
      async (tx) => {
        await acquireEanLock(tx, TEST_EAN);
        // Держим лок, пока B проверяет.
        await Promise.race([held, sleep(8000)]);
      },
      { timeout: 20_000 },
    );

    await sleep(400); // дать A взять лок
    bCouldLockWhileHeld = await b.$transaction(async (tx) =>
      tryAcquireEanLock(tx, TEST_EAN),
    );
    release();
    await holder;

    check(
      "пока A держит ключ, B его взять не может (взаимное исключение)",
      bCouldLockWhileHeld === false,
      `B получил лок: ${bCouldLockWhileHeld}`,
    );

    /* 5: лок снят после завершения транзакции A */
    const afterRelease = await b.$transaction(async (tx) =>
      tryAcquireEanLock(tx, TEST_EAN),
    );
    check("после COMMIT лок освобождён", afterRelease === true);

    /* Разные EAN не мешают друг другу */
    const differentKeysDontBlock = await a.$transaction(async (tx) => {
      await acquireEanLock(tx, TEST_EAN);
      return tryAcquireEanLock(tx, OTHER_EAN);
    });
    check("разные EAN не блокируют друг друга", differentKeysDontBlock === true);

    console.log(
      `\nКлюч для ${TEST_EAN}: ${key}   для ${OTHER_EAN}: ${otherKey}`,
    );
  } finally {
    await a.$disconnect();
    await b.$disconnect();
  }

  console.log(failures === 0 ? "\nВсе проверки пройдены." : `\n${failures} ПРОВЕРОК УПАЛО`);
  if (failures > 0) process.exitCode = 1;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
