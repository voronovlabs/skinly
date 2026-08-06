import type { Session } from "@/lib/auth/session";
import type { ConversationSubject } from "@/lib/db/repositories/conversation";
import type { AssistantMessageRow } from "@/lib/db/repositories/conversation";
import { parseStoredBlocks } from "@/lib/assistant/persist";
import type { AssistantLocale } from "@/lib/assistant/types";

/**
 * Общие server-only helpers assistant-API (Assistant PR-7).
 * НЕ route-файл; client-side не экспортируется.
 */

/** Subject ТОЛЬКО из Session (никогда из body/query). */
export function subjectFromSession(session: Session): ConversationSubject {
  return session.type === "user"
    ? { type: "user", userId: session.userId }
    : { type: "guest", anonymousId: session.guestId };
}

/** Локаль: явная из body → accept-language → дефолт проекта (ru). */
export function resolveLocale(
  bodyLocale: unknown,
  acceptLanguage: string | null,
): AssistantLocale {
  if (bodyLocale === "ru" || bodyLocale === "en") return bodyLocale;
  return (acceptLanguage ?? "ru").toLowerCase().startsWith("en") ? "en" : "ru";
}

export interface ConversationDTO {
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Наружу — без userId/anonymousId. */
export function conversationToDTO(row: {
  id: string;
  title: string | null;
  createdAt: Date;
  updatedAt: Date;
}): ConversationDTO {
  return {
    id: row.id,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface AssistantMessageDTO {
  id: string;
  role: "USER" | "ASSISTANT";
  /** Нормализованные AssistantMessageBlock[]; повреждённый JSON → null. */
  content: unknown[];
  createdAt: string;
}

/**
 * Наружу — только id/role/content/createdAt (usage/model/promptVersion —
 * внутренние поля). Повреждённый content не роняет route: сообщение без
 * валидных блоков пропускается (предсказуемое поведение).
 */
export function messageToDTO(row: AssistantMessageRow): AssistantMessageDTO | null {
  const blocks = parseStoredBlocks(row.content);
  if (blocks.length === 0) return null;
  return {
    id: row.id,
    role: row.role === "USER" ? "USER" : "ASSISTANT",
    content: blocks,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface AssistantFactDTO {
  id: string;
  kind: string;
  key: string;
  value: unknown;
  confirmed: boolean;
  createdAt: string;
  updatedAt: string;
}

/** AssistantFact наружу — без userId (PR-8). */
export function factToDTO(row: {
  id: string;
  kind: string;
  key: string;
  value: unknown;
  confirmed: boolean;
  createdAt: Date;
  updatedAt: Date;
}): AssistantFactDTO {
  return {
    id: row.id,
    kind: row.kind,
    key: row.key,
    value: row.value,
    confirmed: row.confirmed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const MAX_CURSOR_LEN = 64;

export function readCursor(url: URL): string | undefined {
  const raw = url.searchParams.get("cursor")?.trim();
  if (!raw) return undefined;
  if (raw.length > MAX_CURSOR_LEN || /[\s]/.test(raw)) return undefined;
  return raw;
}

export function readLimit(url: URL): number | undefined {
  const raw = url.searchParams.get("limit");
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n <= 50 ? n : undefined;
}
