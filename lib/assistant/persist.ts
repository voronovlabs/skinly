import type { Prisma } from "@prisma/client";
import {
  createAssistantMessage,
  createUserMessage,
  findMessageByClientMessageId,
  listConversationMessages,
  type AssistantMessageRow,
  type ConversationSubject,
} from "@/lib/db/repositories/conversation";
import type { AssistantMessageBlock, AssistantUsage } from "./types";
import { assistantDailyMessageLimit } from "./config";
import { utcDayStart } from "./daily-quota";

/**
 * Persistence-слой orchestrator'а (Assistant PR-6). ⚠️ SERVER-ONLY.
 * Тонкая обёртка над repositories PR-1.
 *
 * В AssistantMessage.content сохраняются ТОЛЬКО AssistantMessageBlock[]
 * (text / product_card / actions). НЕ сохраняются: system prompt, tool trace,
 * tool inputs, chain-of-thought, raw provider responses, error bodies,
 * stack traces. usage — компактный AssistantUsage-JSON; model — строка
 * "provider/model" без ключей и URL.
 */

export interface PersistUserMessageArgs {
  conversationId: string;
  subject: ConversationSubject;
  text: string;
  clientMessageId: string;
  intent?: string;
  risk?: string;
}

export type PersistUserMessageResult =
  | { ok: true; deduped: boolean; message: AssistantMessageRow }
  | { ok: false; reason: "conversation_not_found" }
  | { ok: false; reason: "daily_limit"; used: number; limit: number };

export async function persistUserMessage(
  args: PersistUserMessageArgs,
): Promise<PersistUserMessageResult> {
  const blocks: AssistantMessageBlock[] = [{ type: "text", text: args.text }];
  const res = await createUserMessage({
    conversationId: args.conversationId,
    subject: args.subject,
    content: blocks as unknown as Prisma.InputJsonValue,
    clientMessageId: args.clientMessageId,
    intent: args.intent,
    risk: args.risk,
    // Атомарная страховка daily-лимита в точке записи (user-subject).
    // Основная проверка — в route ДО SSE; эта закрывает конкурентную гонку
    // на границе лимита: отказ происходит до insert, «сохранили и потом
    // отклонили» невозможно.
    dailyQuota:
      args.subject.type === "user"
        ? { limit: assistantDailyMessageLimit(), since: utcDayStart() }
        : undefined,
  });
  return res;
}

export interface PersistAssistantMessageArgs {
  conversationId: string;
  subject: ConversationSubject;
  blocks: AssistantMessageBlock[];
  intent?: string;
  risk?: string;
  /** "provider/model" (без ключей/URL) либо null для шаблонов. */
  model?: string | null;
  promptVersion?: string | null;
  usage?: AssistantUsage;
  latencyMs?: number;
}

/** null → диалог не найден/чужой (persistence_failed для orchestrator'а). */
export async function persistAssistantMessage(
  args: PersistAssistantMessageArgs,
): Promise<AssistantMessageRow | null> {
  if (args.blocks.length === 0) {
    // Инвариант: никаких пустых assistant-сообщений.
    throw new Error("[assistant-persist] refusing to persist empty assistant message");
  }
  return createAssistantMessage({
    conversationId: args.conversationId,
    subject: args.subject,
    content: args.blocks as unknown as Prisma.InputJsonValue,
    intent: args.intent,
    risk: args.risk,
    model: args.model ?? undefined,
    promptVersion: args.promptVersion ?? undefined,
    usage: args.usage as unknown as Prisma.InputJsonValue,
    latencyMs: args.latencyMs,
  });
}

/* ─────────── Replay / idempotency ─────────── */

export type ReplayLookupResult =
  | { kind: "none" }
  | { kind: "user_only"; userMessage: AssistantMessageRow }
  | {
      kind: "complete";
      userMessage: AssistantMessageRow;
      assistantMessage: AssistantMessageRow;
      blocks: AssistantMessageBlock[];
    };

/**
 * Идемпотентность повторного POST c тем же clientMessageId.
 *
 * Assistant-ответ связывается с user-сообщением ПРАВИЛОМ (schema PR-1 не
 * имеет прямого FK, миграций в PR-6 нет): «первое ASSISTANT-сообщение сразу
 * после данного USER-сообщения (cursor по createdAt/id) и до следующего
 * USER-сообщения». Ограничение: при гипотетической конкурентной записи двух
 * веток в один диалог правило может связать не тот ответ; для линейного
 * чата (наш случай) — корректно.
 */
export async function findReplayForClientMessage(
  conversationId: string,
  clientMessageId: string,
  subject: ConversationSubject,
): Promise<ReplayLookupResult> {
  const userMessage = await findMessageByClientMessageId(
    conversationId,
    clientMessageId,
    subject,
  );
  if (!userMessage) return { kind: "none" };

  const next = await listConversationMessages(conversationId, subject, {
    cursor: userMessage.id,
    limit: 1,
  });
  const candidate = next[0];
  if (!candidate || candidate.role !== "ASSISTANT") {
    return { kind: "user_only", userMessage };
  }
  return {
    kind: "complete",
    userMessage,
    assistantMessage: candidate,
    blocks: parseStoredBlocks(candidate.content),
  };
}

/** Безопасный разбор сохранённого content → AssistantMessageBlock[]. */
export function parseStoredBlocks(content: unknown): AssistantMessageBlock[] {
  if (!Array.isArray(content)) return [];
  const out: AssistantMessageBlock[] = [];
  for (const raw of content) {
    if (raw === null || typeof raw !== "object") continue;
    const b = raw as { type?: unknown };
    if (
      b.type === "text" ||
      b.type === "product_card" ||
      b.type === "actions" ||
      b.type === "confirm_fact"
    ) {
      out.push(raw as AssistantMessageBlock);
    }
  }
  return out;
}
