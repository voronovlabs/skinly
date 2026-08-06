/**
 * Smoke-тест assistant-слоя БД (Assistant PR-1).
 *
 * Требует рабочую БД (DATABASE_URL) с применённой миграцией `assistant` и
 * сгенерированный Prisma client. Не трогает production-пользователей: создаёт
 * собственного одноразового user'а с уникальным email и подчищает ВСЁ за собой
 * (каскадом через удаление user'а + явное удаление guest-диалога).
 *
 * Запуск:
 *   npm run smoke:assistant-db
 *
 * Проверки:
 *    1. Conversation для user;
 *    2. Conversation для guest (anonymousId);
 *    3. USER-сообщение с clientMessageId;
 *    4. идемпотентность повторного clientMessageId;
 *    5. ASSISTANT-сообщение;
 *    6. feedback на ASSISTANT-сообщение (и отказ для USER-сообщения);
 *    7. неподтверждённый AssistantFact;
 *    8. факт отсутствует в listConfirmedFacts;
 *    9. подтверждение факта;
 *   10. факт появился в listConfirmedFacts;
 *   11. изоляция: чужой user не видит диалог;
 *   12. изоляция: чужой anonymousId не видит guest-диалог;
 *   13. CHECK constraint владельца + каскадная очистка тестовых данных.
 */

import { prisma } from "@/lib/prisma";
import {
  createAssistantMessage,
  createConversation,
  createUserMessage,
  deleteConversationForSubject,
  findConversationForSubject,
  listConversationMessages,
  saveMessageFeedback,
  type ConversationSubject,
} from "@/lib/db/repositories/conversation";
import {
  confirmFact,
  createOrUpdateUnconfirmedFact,
  deleteFact,
  listConfirmedFacts,
  listFacts,
} from "@/lib/db/repositories/assistant-fact";

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

async function expectThrow(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

async function main(): Promise<void> {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const email = `smoke-assistant-${runId}@example.invalid`;
  const anonymousId = `smoke_anon_${runId}`;
  const strangerAnonymousId = `smoke_anon_stranger_${runId}`;

  console.log(`[smoke-assistant-db] runId=${runId}`);

  // ── Одноразовые пользователи (НЕ production) ──
  const user = await prisma.user.create({
    data: { email, passwordHash: "smoke-not-a-real-hash" },
  });
  const stranger = await prisma.user.create({
    data: {
      email: `smoke-assistant-stranger-${runId}@example.invalid`,
      passwordHash: "smoke-not-a-real-hash",
    },
  });
  const userSubject: ConversationSubject = { type: "user", userId: user.id };
  const strangerSubject: ConversationSubject = {
    type: "user",
    userId: stranger.id,
  };
  const guestSubject: ConversationSubject = { type: "guest", anonymousId };

  let guestConversationId: string | null = null;

  try {
    // 1. Conversation для user.
    const conv = await createConversation(userSubject, {
      title: "Смоук-диалог",
    });
    check("1. createConversation(user)", conv.userId === user.id && conv.anonymousId === null);

    // 2. Conversation для guest.
    const guestConv = await createConversation(guestSubject);
    guestConversationId = guestConv.id;
    check(
      "2. createConversation(guest)",
      guestConv.anonymousId === anonymousId && guestConv.userId === null,
    );

    // 3. USER-сообщение с clientMessageId.
    const clientMessageId = `cmid_${runId}`;
    const msg1 = await createUserMessage({
      conversationId: conv.id,
      subject: userSubject,
      content: [{ type: "text", text: "Подойдёт ли мне этот крем?" }],
      clientMessageId,
    });
    check(
      "3. createUserMessage",
      msg1.ok && !msg1.deduped && msg1.message.role === "USER",
    );

    // 4. Идемпотентность повторного clientMessageId.
    const msg1again = await createUserMessage({
      conversationId: conv.id,
      subject: userSubject,
      content: [{ type: "text", text: "Дубль" }],
      clientMessageId,
    });
    check(
      "4. идемпотентность clientMessageId",
      msg1again.ok &&
        msg1again.deduped &&
        msg1.ok &&
        msg1again.message.id === msg1.message.id,
    );

    // 5. ASSISTANT-сообщение.
    const reply = await createAssistantMessage({
      conversationId: conv.id,
      subject: userSubject,
      content: [{ type: "text", text: "По вашему профилю — хорошо." }],
      model: "smoke/none",
      promptVersion: "smoke",
      usage: { inputTokens: 1, outputTokens: 1 },
      latencyMs: 1,
    });
    check("5. createAssistantMessage", reply !== null && reply.role === "ASSISTANT");

    const messages = await listConversationMessages(conv.id, userSubject);
    check("5b. listConversationMessages", messages.length === 2);

    // 6. Feedback на ASSISTANT-сообщение; отказ для USER-сообщения.
    const fb = reply
      ? await saveMessageFeedback({
          messageId: reply.id,
          subject: userSubject,
          rating: "down",
          reason: "not_helpful",
        })
      : null;
    check("6. saveMessageFeedback(assistant)", fb !== null && fb?.rating === "down");
    const fbOnUserMsg = msg1.ok
      ? await saveMessageFeedback({
          messageId: msg1.message.id,
          subject: userSubject,
          rating: "up",
        })
      : undefined;
    check("6b. feedback на USER-сообщение отклонён", fbOnUserMsg === null);

    // 7–10. AssistantFact: unconfirmed → confirm → confirmed.
    const fact = await createOrUpdateUnconfirmedFact(user.id, {
      kind: "PREFERENCE",
      key: "texture_preference",
      value: { value: "light" },
    });
    check("7. createOrUpdateUnconfirmedFact", fact.confirmed === false);
    const confirmedBefore = await listConfirmedFacts(user.id);
    check("8. не виден в listConfirmedFacts", confirmedBefore.length === 0);
    const confirmedOk = await confirmFact(user.id, fact.id);
    check("9. confirmFact", confirmedOk);
    const confirmedAfter = await listConfirmedFacts(user.id);
    check(
      "10. виден в listConfirmedFacts",
      confirmedAfter.length === 1 && confirmedAfter[0].id === fact.id,
    );
    check(
      "10b. listFacts видит всё",
      (await listFacts(user.id)).length === 1,
    );
    check(
      "10c. чужой confirmFact отклонён",
      (await confirmFact(stranger.id, fact.id)) === false,
    );

    // 11. Изоляция user-диалога.
    const strangerRead = await findConversationForSubject(conv.id, strangerSubject);
    const strangerMsgs = await listConversationMessages(conv.id, strangerSubject);
    const strangerDelete = await deleteConversationForSubject(conv.id, strangerSubject);
    check(
      "11. изоляция user-диалога",
      strangerRead === null && strangerMsgs.length === 0 && !strangerDelete,
    );

    // 12. Изоляция guest-диалога.
    const strangerGuestRead = await findConversationForSubject(guestConv.id, {
      type: "guest",
      anonymousId: strangerAnonymousId,
    });
    const userReadsGuest = await findConversationForSubject(
      guestConv.id,
      userSubject,
    );
    check(
      "12. изоляция guest-диалога",
      strangerGuestRead === null && userReadsGuest === null,
    );

    // 13a. CHECK constraint владельца (уровень БД, мимо repository).
    const bothOwnersRejected = await expectThrow(() =>
      prisma.$executeRaw`INSERT INTO "Conversation" ("id", "userId", "anonymousId", "updatedAt")
        VALUES (${`smoke_bad_${runId}`}, ${user.id}, ${anonymousId}, NOW())`,
    );
    const noOwnerRejected = await expectThrow(() =>
      prisma.$executeRaw`INSERT INTO "Conversation" ("id", "updatedAt")
        VALUES (${`smoke_bad2_${runId}`}, NOW())`,
    );
    check("13a. CHECK Conversation_owner_check", bothOwnersRejected && noOwnerRejected);

    // Явная чистка факта (для симметрии; user всё равно удалится каскадом).
    check("13b. deleteFact", await deleteFact(user.id, fact.id));
  } finally {
    // ── Очистка ──
    // Guest-диалог: у него нет FK на User → удаляем явно (сообщения каскадом).
    if (guestConversationId) {
      await deleteConversationForSubject(guestConversationId, guestSubject);
    }
    // User-данные: каскад БД от User (Conversation → Message → Feedback, Fact).
    await prisma.user.deleteMany({
      where: { email: { startsWith: `smoke-assistant-` , endsWith: `${runId}@example.invalid` } },
    });
  }

  // 13c. Проверяем, что тестовых данных не осталось.
  const [convLeft, factLeft] = await Promise.all([
    prisma.conversation.count({
      where: { OR: [{ userId: user.id }, { anonymousId }] },
    }),
    prisma.assistantFact.count({ where: { userId: user.id } }),
  ]);
  check("13c. каскадная очистка", convLeft === 0 && factLeft === 0);

  console.log(`\n[smoke-assistant-db] passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error("[smoke-assistant-db] fatal:", e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
