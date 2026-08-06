import { Prisma, type AssistantFactKind } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * AssistantFact repository (Assistant PR-1).
 *
 * Явные факты/предпочтения пользователя, сохранённые через ассистента.
 * ТОЛЬКО авторизованные пользователи (модель не имеет anonymousId by design).
 *
 * Правила:
 *   - факт создаётся неподтверждённым (confirmed=false) и НЕ попадает в промт,
 *     пока пользователь не подтвердит его в UI (confirmFact);
 *   - профиль кожи / avoidedList сюда НЕ дублируются — BeautyProfile остаётся
 *     единственным источником правды;
 *   - update/delete всегда включают userId в условие (updateMany/deleteMany —
 *     id не составляет unique с userId, паттерн выбран по migration.ts).
 */

/** Нормализованный ключ факта: "texture_preference", "avoid_inci:linalool". */
const FACT_KEY_RE = /^[a-z0-9][a-z0-9_.:\-]{0,63}$/;
/** Максимальный размер сериализованного value (стиль events/route.ts). */
const MAX_VALUE_CHARS = 2000;

export interface AssistantFactInput {
  kind: AssistantFactKind;
  key: string;
  value: Prisma.InputJsonValue;
}

function assertUserId(userId: string): void {
  if (!userId) throw new Error("[assistant-fact] empty userId");
}

function assertInput(input: AssistantFactInput): void {
  if (!FACT_KEY_RE.test(input.key)) {
    throw new Error("[assistant-fact] invalid fact key");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(input.value);
  } catch {
    throw new Error("[assistant-fact] value is not serializable");
  }
  if (serialized === undefined || serialized.length > MAX_VALUE_CHARS) {
    throw new Error("[assistant-fact] value too large");
  }
}

/**
 * Создаёт факт или обновляет существующий по unique (userId, kind, key).
 * Обновление СБРАСЫВАЕТ confirmed → false: новое значение требует нового
 * подтверждения пользователем.
 */
export async function createOrUpdateUnconfirmedFact(
  userId: string,
  input: AssistantFactInput,
) {
  assertUserId(userId);
  assertInput(input);
  return prisma.assistantFact.upsert({
    where: {
      userId_kind_key: { userId, kind: input.kind, key: input.key },
    },
    create: {
      userId,
      kind: input.kind,
      key: input.key,
      value: input.value,
      confirmed: false,
    },
    update: { value: input.value, confirmed: false },
  });
}

/**
 * Подтверждает факт пользователя.
 * @returns true, если факт найден у этого пользователя и подтверждён.
 */
export async function confirmFact(
  userId: string,
  factId: string,
): Promise<boolean> {
  assertUserId(userId);
  const res = await prisma.assistantFact.updateMany({
    where: { id: factId, userId },
    data: { confirmed: true },
  });
  return res.count > 0;
}

/** Факт пользователя по id (ownership в WHERE). PR-8: DTO для confirm-route. */
export async function findFactForUser(userId: string, factId: string) {
  assertUserId(userId);
  return prisma.assistantFact.findFirst({ where: { id: factId, userId } });
}

/** Только подтверждённые факты (идут в промт). Index (userId, confirmed). */
export async function listConfirmedFacts(userId: string) {
  assertUserId(userId);
  return prisma.assistantFact.findMany({
    where: { userId, confirmed: true },
    orderBy: { updatedAt: "desc" },
  });
}

/** Все факты пользователя (экран управления памятью). */
export async function listFacts(userId: string) {
  assertUserId(userId);
  return prisma.assistantFact.findMany({
    where: { userId },
    orderBy: { updatedAt: "desc" },
  });
}

/**
 * Удаляет факт пользователя.
 * @returns true, если запись существовала и была удалена.
 */
export async function deleteFact(
  userId: string,
  factId: string,
): Promise<boolean> {
  assertUserId(userId);
  const res = await prisma.assistantFact.deleteMany({
    where: { id: factId, userId },
  });
  return res.count > 0;
}
