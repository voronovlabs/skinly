import { countDailyAttempts } from "./accounting";
import { assistantDailyMessageLimit } from "./config";

/**
 * Суточная quota AI Assistant (cost-control бесплатного MVP). ⚠️ SERVER-ONLY.
 *
 * Отличие от burst rate-limit (lib/assistant/rate-limit.ts, in-memory
 * fixed window): daily quota считается по независимому AssistantGeneration,
 * календарные UTC-сутки — переживает удаление диалогов, рестарты и реплики.
 * Миграция переносит существующие USER-сообщения. Ошибочные попытки тоже
 * расходуют лимит; выдача уже сохранённого ответа повторно — нет. Оба механизма
 * работают ОДНОВРЕМЕННО: burst защищает от всплесков, daily — от стоимости.
 *
 * Семантика суток: UTC calendar day (00:00:00Z .. следующие 00:00:00Z).
 * Timezone клиента не участвует.
 *
 * Только для user-сессий: guest не имеет доступа к ассистенту (auth-gate).
 */

export interface AssistantDailyQuota {
  limit: number;
  used: number;
  remaining: number;
  /** Следующая UTC-полночь. */
  resetAt: Date;
}

/** Начало текущих UTC-суток. */
export function utcDayStart(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

/** Следующая UTC-полночь (момент сброса quota). */
export function nextUtcMidnight(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
  );
}

/** Чистая сборка результата из счётчика (для smoke без БД). */
export function buildDailyQuota(
  used: number,
  limit: number,
  now: Date = new Date(),
): AssistantDailyQuota {
  const boundedUsed = Math.max(0, used);
  return {
    limit,
    used: boundedUsed,
    remaining: Math.max(0, limit - boundedUsed),
    resetAt: nextUtcMidnight(now),
  };
}

/** Текущий расход пользователя за UTC-сутки (DB COUNT, без загрузки строк). */
export async function getAssistantDailyQuota(
  userId: string,
  now: Date = new Date(),
): Promise<AssistantDailyQuota> {
  const used = await countDailyAttempts(userId, utcDayStart(now));
  return buildDailyQuota(used, assistantDailyMessageLimit(), now);
}

/**
 * Server-side лог срабатывания daily-лимита. Только счётчики: без userId,
 * email, текста сообщения и токенов (privacy-паттерн assistant-timing).
 */
export function logAssistantDailyLimitHit(quota: AssistantDailyQuota): void {
  console.warn(
    `[assistant-limit] kind=daily used=${quota.used} limit=${quota.limit}`,
  );
}
