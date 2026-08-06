/**
 * Подключение к БД для скриптов импорта.
 * Конвенция та же, что в scripts/inn-skin/storage.ts: ленивый синглтон,
 * явный closeDb() в finally. НЕ используем @/lib/prisma (это клиент Next.js).
 */

import { PrismaClient } from "@prisma/client";

let client: PrismaClient | null = null;

export function getPrisma(): PrismaClient {
  if (!client) {
    client = new PrismaClient({ log: ["error", "warn"] });
  }
  return client;
}

export async function closeDb(): Promise<void> {
  if (client) {
    await client.$disconnect();
    client = null;
  }
}
