import type { ConversationSubject } from "@/lib/db/repositories/conversation";
import {
  RATE_LIMIT_WINDOW_MS,
  guestRateLimitPerHour,
  userRateLimitPerHour,
} from "./config";

/**
 * In-memory rate limiter сообщений ассистента (Assistant PR-2).
 *
 * Алгоритм — FIXED WINDOW (вариант A): на ключ хранится {windowStart, count}.
 * Sliding log не нужен: при лимите 30/час погрешность фиксированного окна
 * несущественна, а память — O(1) на subject (без массивов timestamps).
 *
 * ⚠️ Limiter PROCESS-LOCAL (как compat-cache/reco-cache): при нескольких
 * backend-репликах лимит будет умножаться на их число. Для текущего деплоя
 * (одна нода docker-compose) это принятое ограничение MVP; переход на
 * распределённый limiter — только вместе с горизонтальным масштабированием.
 *
 * Приватность: хранится ТОЛЬКО ключ `user:<id>` / `guest:<id>` и счётчики.
 * Никаких сообщений, IP или токенов; значения ключей не логируются.
 *
 * Subject-тип переиспользован из repository (type-only import — runtime-цикла
 * с prisma нет: import type стирается при компиляции).
 */

export type AssistantRateLimitSubject = ConversationSubject;

export interface AssistantRateLimitResult {
  allowed: boolean;
  limit: number;
  /** Остаток ПОСЛЕ этого запроса (allowed=false → 0). */
  remaining: number;
  resetAt: Date;
}

const MAX_SUBJECT_ID_LEN = 128;
/** Cap на размер Map — защита от перебора anonymousId. */
const MAX_ENTRIES = 10_000;

interface WindowEntry {
  windowStart: number;
  count: number;
}

const store = new Map<string, WindowEntry>();

/** `user:` / `guest:` префиксы не дают ключам пересечься при равных id. */
function subjectKey(subject: AssistantRateLimitSubject): string {
  const id = subject.type === "user" ? subject.userId : subject.anonymousId;
  const trimmed = typeof id === "string" ? id.trim() : "";
  if (!trimmed || trimmed.length > MAX_SUBJECT_ID_LEN) {
    // Пустой/переросший id — баг auth-слоя выше; кидаем как assertSubject
    // в repository. Значение id в сообщение НЕ включаем.
    throw new Error("[assistant-rate-limit] invalid subject id");
  }
  return `${subject.type}:${trimmed}`;
}

/**
 * Ленивая чистка вместо background interval (each-call sweep дорог, interval
 * запрещён): вызывается только когда Map переросла cap. Сначала выбрасывает
 * истёкшие окна; если все живые — удаляет старейшие (insertion order Map).
 */
function evictIfNeeded(now: number): void {
  if (store.size < MAX_ENTRIES) return;
  for (const [key, entry] of store) {
    if (now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) store.delete(key);
  }
  while (store.size >= MAX_ENTRIES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/**
 * Проверяет и СПИСЫВАЕТ одну попытку (check-and-consume): удачный вызов
 * увеличивает счётчик окна. Вызывать один раз на входящее сообщение.
 *
 * @param now — переопределение времени для детерминированных тестов.
 */
export function checkAssistantRateLimit(
  subject: AssistantRateLimitSubject,
  now: number = Date.now(),
): AssistantRateLimitResult {
  const key = subjectKey(subject);
  const limit =
    subject.type === "user" ? userRateLimitPerHour() : guestRateLimitPerHour();

  evictIfNeeded(now);

  let entry = store.get(key);
  if (!entry || now - entry.windowStart >= RATE_LIMIT_WINDOW_MS) {
    entry = { windowStart: now, count: 0 };
    store.set(key, entry);
  }

  const resetAt = new Date(entry.windowStart + RATE_LIMIT_WINDOW_MS);
  if (entry.count >= limit) {
    return { allowed: false, limit, remaining: 0, resetAt };
  }
  entry.count += 1;
  return { allowed: true, limit, remaining: limit - entry.count, resetAt };
}

/** Полный сброс состояния — только для тестов/smoke. */
export function resetAssistantRateLimitForTests(): void {
  store.clear();
}
