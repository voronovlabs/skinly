import { Prisma, AssistantRole } from "@prisma/client";
import { prisma } from "@/lib/prisma";

/**
 * Conversation / AssistantMessage repository (Assistant PR-1).
 *
 * Subject-scoped доступ: КАЖДЫЙ запрос чтения/изменения/удаления фильтрует
 * владельца диалога прямо в Prisma-query (userId ИЛИ anonymousId — см.
 * ConversationSubject). Отдельного «найти по id, потом проверить владельца»
 * нет нигде, где фильтр выражается одним запросом; в транзакциях создания
 * scoped-lookup выполняется внутри той же транзакции.
 *
 * Инвариант «ровно один владелец» продублирован на трёх уровнях:
 *   1) тип ConversationSubject (нельзя передать оба id);
 *   2) ownerWhere() — всегда ставит второй столбец в null;
 *   3) CHECK constraint "Conversation_owner_check" в БД (миграция assistant).
 *
 * Никакой логики LLM / tool trace / SSE — только хранение (это PR-1).
 */

/* ─────────── Subject ─────────── */

export type ConversationSubject =
  | { type: "user"; userId: string }
  | { type: "guest"; anonymousId: string };

/** Максимальная длина anonymousId (mobile deviceId / guestId). */
const MAX_ANONYMOUS_ID_LEN = 128;
/** Максимальная длина client-generated id сообщения. */
const MAX_CLIENT_MESSAGE_ID_LEN = 128;
/** Максимальная длина заголовка диалога. */
const MAX_TITLE_LEN = 80;

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/** Клампит limit в [1..MAX_LIMIT] (стиль lib/recommendations/service.ts). */
function clampLimit(limit?: number): number {
  return Math.max(
    1,
    Math.min(Number.isFinite(limit) ? Number(limit) : DEFAULT_LIMIT, MAX_LIMIT),
  );
}

/** Валидирует subject; бросает на пустых/переросших id. */
function assertSubject(subject: ConversationSubject): void {
  if (subject.type === "user") {
    if (!subject.userId) throw new Error("[conversation] empty userId");
    return;
  }
  const anon = subject.anonymousId;
  if (!anon || anon.length > MAX_ANONYMOUS_ID_LEN) {
    throw new Error("[conversation] invalid anonymousId");
  }
}

/** WHERE-фрагмент владельца. Второй столбец ЯВНО null — против «ничейных» строк. */
function ownerWhere(
  subject: ConversationSubject,
): Pick<Prisma.ConversationWhereInput, "userId" | "anonymousId"> {
  return subject.type === "user"
    ? { userId: subject.userId, anonymousId: null }
    : { userId: null, anonymousId: subject.anonymousId };
}

/* ─────────── Conversation CRUD ─────────── */

export async function createConversation(
  subject: ConversationSubject,
  opts: { title?: string } = {},
) {
  assertSubject(subject);
  const title = opts.title?.trim().slice(0, MAX_TITLE_LEN) || null;
  return prisma.conversation.create({
    data: {
      userId: subject.type === "user" ? subject.userId : null,
      anonymousId: subject.type === "guest" ? subject.anonymousId : null,
      title,
    },
  });
}

export async function findConversationForSubject(
  conversationId: string,
  subject: ConversationSubject,
) {
  assertSubject(subject);
  return prisma.conversation.findFirst({
    where: { id: conversationId, ...ownerWhere(subject) },
  });
}

export async function listConversationsForSubject(
  subject: ConversationSubject,
  opts: { limit?: number; cursor?: string } = {},
) {
  assertSubject(subject);
  return prisma.conversation.findMany({
    where: ownerWhere(subject),
    orderBy: { updatedAt: "desc" },
    take: clampLimit(opts.limit),
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
  });
}

/**
 * Удаляет диалог владельца. Сообщения и feedback уходят каскадом БД.
 * @returns true, если диалог существовал и был удалён.
 */
export async function deleteConversationForSubject(
  conversationId: string,
  subject: ConversationSubject,
): Promise<boolean> {
  assertSubject(subject);
  const res = await prisma.conversation.deleteMany({
    where: { id: conversationId, ...ownerWhere(subject) },
  });
  return res.count > 0;
}

/* ─────────── Messages ─────────── */

export interface CreateUserMessageArgs {
  conversationId: string;
  subject: ConversationSubject;
  /** Вендор-нейтральные блоки контента (формат зафиксирует PR-2). */
  content: Prisma.InputJsonValue;
  /** Client-generated id для идемпотентности POST. */
  clientMessageId: string;
  intent?: string;
  risk?: string;
  /**
   * Атомарный суточный лимит (только user-subject; guest игнорируется).
   * Внутри транзакции создания: advisory xact-lock на пользователя →
   * COUNT AssistantGeneration с `since` → отказ ДО insert при `>= limit`.
   * Значения (limit / начало UTC-суток) считает assistant-слой.
   */
  dailyQuota?: { limit: number; since: Date };
}

export type CreateUserMessageResult =
  | { ok: true; deduped: boolean; message: AssistantMessageRow }
  | { ok: false; reason: "conversation_not_found" }
  | { ok: false; reason: "daily_limit"; used: number; limit: number };

/** Row-тип без завязки на include (для сигнатур результата). */
export type AssistantMessageRow = Prisma.AssistantMessageGetPayload<object>;

/**
 * Создаёт USER-сообщение.
 *
 * Транзакция нужна по делу: scoped-проверка владельца диалога, insert
 * сообщения и bump Conversation.updatedAt должны быть атомарны, иначе
 * возможна запись в только что удалённый диалог. Идемпотентность: гонка на
 * (conversationId, clientMessageId) ловится unique-констрейнтом (P2002) →
 * возвращаем уже существующее сообщение с deduped=true.
 */
export async function createUserMessage(
  args: CreateUserMessageArgs,
): Promise<CreateUserMessageResult> {
  assertSubject(args.subject);
  const clientMessageId = args.clientMessageId?.trim();
  if (!clientMessageId || clientMessageId.length > MAX_CLIENT_MESSAGE_ID_LEN) {
    throw new Error("[conversation] invalid clientMessageId");
  }

  // Быстрый идемпотентный путь до транзакции.
  const existing = await findMessageByClientMessageId(
    args.conversationId,
    clientMessageId,
    args.subject,
  );
  if (existing) return { ok: true, deduped: true, message: existing };

  try {
    type TxOutcome =
      | { kind: "not_found" }
      | { kind: "daily_limit"; used: number; limit: number }
      | { kind: "created"; message: AssistantMessageRow };
    const outcome = await prisma.$transaction(async (tx): Promise<TxOutcome> => {
      const conv = await tx.conversation.findFirst({
        where: { id: args.conversationId, ...ownerWhere(args.subject) },
        select: { id: true },
      });
      if (!conv) return { kind: "not_found" };

      if (args.dailyQuota && args.subject.type === "user") {
        // Advisory xact-lock сериализует count+insert на пользователя:
        // два конкурентных запроса на границе лимита (19/20) не пройдут
        // вдвоём. Лок снимается автоматически на commit/rollback.
        // Отказ происходит ДО insert — сообщение не сохраняется и не
        // отклоняется «задним числом».
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`assistant-daily:user:${args.subject.userId}`}, 0))`;
        const used = await tx.assistantGeneration.count({
          where: {
            subjectKey: `user:${args.subject.userId}`,
            createdAt: { gte: args.dailyQuota.since, lt: new Date(args.dailyQuota.since.getTime() + 86_400_000) },
          },
        });
        if (used >= args.dailyQuota.limit) {
          return { kind: "daily_limit", used, limit: args.dailyQuota.limit };
        }
      }

      const created = await tx.assistantMessage.create({
        data: {
          conversationId: args.conversationId,
          role: AssistantRole.USER,
          content: args.content,
          clientMessageId,
          intent: args.intent ?? null,
          risk: args.risk ?? null,
        },
      });
      // Compatibility for callers that reserve quota while saving, without LLM.
      // The orchestrator uses beginGeneration before ANY model call instead.
      if (args.dailyQuota && args.subject.type === "user") {
        await tx.assistantGeneration.create({ data: {
          id: `stored:${created.id}`, subjectKey: `user:${args.subject.userId}`,
          userId: args.subject.userId, conversationId: args.conversationId,
          clientMessageId, status: "legacy", createdAt: created.createdAt,
          finishedAt: created.createdAt, leaseUntil: created.createdAt,
        } });
      }
      await tx.conversation.update({
        where: { id: args.conversationId },
        data: { updatedAt: new Date() },
      });
      return { kind: "created", message: created };
    });
    if (outcome.kind === "not_found") {
      return { ok: false, reason: "conversation_not_found" };
    }
    if (outcome.kind === "daily_limit") {
      return {
        ok: false,
        reason: "daily_limit",
        used: outcome.used,
        limit: outcome.limit,
      };
    }
    return { ok: true, deduped: false, message: outcome.message };
  } catch (e) {
    // Гонка идемпотентности: параллельный POST успел первым.
    if (isUniqueViolation(e)) {
      const raced = await findMessageByClientMessageId(
        args.conversationId,
        clientMessageId,
        args.subject,
      );
      if (raced) return { ok: true, deduped: true, message: raced };
    }
    throw e;
  }
}

/**
 * Совместимое старое имя: теперь считает независимые попытки генерации
 * с момента `since`, включая перенесённые миграцией USER-сообщения.
 * Удаление диалога не уменьшает счётчик. Индекс subjectKey/createdAt.
 */
export async function countAssistantUserMessagesSince(
  userId: string,
  since: Date,
): Promise<number> {
  if (!userId) throw new Error("[conversation] empty userId");
  return prisma.assistantGeneration.count({
    where: {
      subjectKey: `user:${userId}`,
      createdAt: { gte: since },
    },
  });
}

export interface CreateAssistantMessageArgs {
  conversationId: string;
  subject: ConversationSubject;
  content: Prisma.InputJsonValue;
  intent?: string;
  risk?: string;
  model?: string;
  promptVersion?: string;
  usage?: Prisma.InputJsonValue;
  latencyMs?: number;
}

/**
 * Создаёт ASSISTANT-сообщение (clientMessageId всегда null).
 * Та же транзакция «scoped-проверка + insert + bump updatedAt».
 * @returns сообщение либо null, если диалог не найден/чужой.
 */
export async function createAssistantMessage(
  args: CreateAssistantMessageArgs,
): Promise<AssistantMessageRow | null> {
  assertSubject(args.subject);
  return prisma.$transaction(async (tx) => {
    const conv = await tx.conversation.findFirst({
      where: { id: args.conversationId, ...ownerWhere(args.subject) },
      select: { id: true },
    });
    if (!conv) return null;
    const created = await tx.assistantMessage.create({
      data: {
        conversationId: args.conversationId,
        role: AssistantRole.ASSISTANT,
        content: args.content,
        clientMessageId: null,
        intent: args.intent ?? null,
        risk: args.risk ?? null,
        model: args.model ?? null,
        promptVersion: args.promptVersion ?? null,
        usage: args.usage ?? Prisma.JsonNull,
        latencyMs: args.latencyMs ?? null,
      },
    });
    await tx.conversation.update({
      where: { id: args.conversationId },
      data: { updatedAt: new Date() },
    });
    return created;
  });
}

export async function findMessageForSubject(
  messageId: string,
  subject: ConversationSubject,
) {
  assertSubject(subject);
  return prisma.assistantMessage.findFirst({
    where: { id: messageId, conversation: ownerWhere(subject) },
  });
}

export async function listConversationMessages(
  conversationId: string,
  subject: ConversationSubject,
  opts: { limit?: number; cursor?: string; recent?: boolean } = {},
) {
  assertSubject(subject);
  return prisma.assistantMessage.findMany({
    where: { conversationId, conversation: ownerWhere(subject) },
    orderBy: [{ createdAt: opts.recent ? "desc" : "asc" }, { id: opts.recent ? "desc" : "asc" }],
    take: clampLimit(opts.limit),
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
  });
}

/**
 * Идемпотентный lookup. conversationId в сигнатуре — потому что unique
 * СОСТАВНОЙ (conversationId, clientMessageId): mobile сегодня генерирует id
 * вида `g_<ts>_<rand36>` (см. guest.store), глобальная уникальность которых
 * не гарантирована. Отклонение от implementation plan зафиксировано в отчёте.
 */
export async function findMessageByClientMessageId(
  conversationId: string,
  clientMessageId: string,
  subject: ConversationSubject,
) {
  assertSubject(subject);
  return prisma.assistantMessage.findFirst({
    where: {
      conversationId,
      clientMessageId,
      conversation: ownerWhere(subject),
    },
  });
}

/* ─────────── Feedback ─────────── */

export type FeedbackRating = "up" | "down";
export type FeedbackReason = "wrong" | "off_topic" | "not_helpful";

const FEEDBACK_RATINGS: ReadonlySet<string> = new Set(["up", "down"]);
const FEEDBACK_REASONS: ReadonlySet<string> = new Set([
  "wrong",
  "off_topic",
  "not_helpful",
]);

export interface SaveMessageFeedbackArgs {
  messageId: string;
  subject: ConversationSubject;
  rating: FeedbackRating;
  reason?: FeedbackReason;
}

/**
 * Сохраняет 👍/👎 на ASSISTANT-сообщение владельца диалога. Один feedback на
 * сообщение (unique messageId) — повторная отправка обновляет существующий
 * (паттерн ProductReview). Ограничение role=ASSISTANT невозможно выразить FK —
 * проверяется здесь, в scoped-lookup внутри транзакции.
 *
 * @returns feedback либо null (сообщение не найдено / чужое / не ASSISTANT).
 */
export async function saveMessageFeedback(args: SaveMessageFeedbackArgs) {
  assertSubject(args.subject);
  if (!FEEDBACK_RATINGS.has(args.rating)) {
    throw new Error("[conversation] invalid feedback rating");
  }
  if (args.reason !== undefined && !FEEDBACK_REASONS.has(args.reason)) {
    throw new Error("[conversation] invalid feedback reason");
  }
  const reason = args.rating === "down" ? (args.reason ?? null) : null;
  const userId = args.subject.type === "user" ? args.subject.userId : null;

  return prisma.$transaction(async (tx) => {
    const message = await tx.assistantMessage.findFirst({
      where: {
        id: args.messageId,
        role: AssistantRole.ASSISTANT,
        conversation: ownerWhere(args.subject),
      },
      select: { id: true },
    });
    if (!message) return null;
    return tx.assistantMessageFeedback.upsert({
      where: { messageId: args.messageId },
      create: { messageId: args.messageId, userId, rating: args.rating, reason },
      update: { userId, rating: args.rating, reason },
    });
  });
}

/* ─────────── helpers ─────────── */

function isUniqueViolation(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
  );
}
