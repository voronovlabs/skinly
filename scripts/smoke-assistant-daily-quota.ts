/**
 * Smoke суточного лимита AI Assistant (cost-control, 20 запросов/сутки).
 *
 * Часть A — pure (без БД): UTC-границы суток, quota-математика, env override,
 * независимость от burst rate-limit.
 * Часть B — DB (нужен Postgres из docker-compose): счёт по AssistantMessage,
 * идемпотентность clientMessageId, атомарный отказ createUserMessage,
 * orchestrator не зовёт gateway при исчерпанном лимите. Фикстуры уникальны
 * и удаляются в конце. Если БД недоступна, часть B пропускается с warning.
 *
 * Запуск: npm run smoke:assistant-daily-quota
 */

import { prisma } from "@/lib/prisma";
import { AssistantRole } from "@prisma/client";
import type { Session } from "@/lib/auth/session";
import {
  buildDailyQuota,
  getAssistantDailyQuota,
  nextUtcMidnight,
  utcDayStart,
} from "@/lib/assistant/daily-quota";
import { assistantDailyMessageLimit } from "@/lib/assistant/config";
import {
  checkAssistantRateLimit,
  resetAssistantRateLimitForTests,
} from "@/lib/assistant/rate-limit";
import {
  countAssistantUserMessagesSince,
  createConversation,
  createUserMessage,
} from "@/lib/db/repositories/conversation";
import { runAssistant, AssistantOrchestratorError } from "@/lib/assistant/orchestrator";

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

/* ─────────── Часть A: pure ─────────── */

function pureChecks(): void {
  // 11. resetAt — следующая UTC-полночь (включая границы месяца/года).
  const mid = nextUtcMidnight(new Date("2026-08-09T15:30:00Z"));
  const eom = nextUtcMidnight(new Date("2026-08-31T23:59:59Z"));
  const eoy = nextUtcMidnight(new Date("2026-12-31T10:00:00Z"));
  check(
    "A1 (кейс 11). resetAt = следующая UTC-полночь",
    mid.toISOString() === "2026-08-10T00:00:00.000Z" &&
      eom.toISOString() === "2026-09-01T00:00:00.000Z" &&
      eoy.toISOString() === "2027-01-01T00:00:00.000Z" &&
      utcDayStart(new Date("2026-08-09T00:00:00.001Z")).toISOString() ===
        "2026-08-09T00:00:00.000Z",
  );

  // Quota-математика: 0 → всё доступно; 19 → 1; 20 → 0; переполнение → 0.
  const q0 = buildDailyQuota(0, 20);
  const q19 = buildDailyQuota(19, 20);
  const q20 = buildDailyQuota(20, 20);
  const q25 = buildDailyQuota(25, 20);
  check(
    "A2 (кейсы 1-3). quota-математика 0/19/20/25 из 20",
    q0.remaining === 20 && q19.remaining === 1 && q20.remaining === 0 && q25.remaining === 0,
  );

  // 12. env override; конвенция readPositiveIntEnv: 0/мусор → fallback 20.
  const prev = process.env.ASSISTANT_DAILY_MESSAGE_LIMIT;
  process.env.ASSISTANT_DAILY_MESSAGE_LIMIT = "3";
  const three = assistantDailyMessageLimit();
  process.env.ASSISTANT_DAILY_MESSAGE_LIMIT = "0";
  const zero = assistantDailyMessageLimit();
  delete process.env.ASSISTANT_DAILY_MESSAGE_LIMIT;
  const dflt = assistantDailyMessageLimit();
  if (prev !== undefined) process.env.ASSISTANT_DAILY_MESSAGE_LIMIT = prev;
  check(
    "A3 (кейс 12). env override=3; 0/unset → default 20",
    three === 3 && zero === 20 && dflt === 20,
  );

  // 13. burst rate-limit — отдельный механизм, не тронут.
  resetAssistantRateLimitForTests();
  const burst = checkAssistantRateLimit(
    { type: "user", userId: "smoke-daily-burst" },
    Date.now(),
  );
  check(
    "A4 (кейс 13). burst limiter отдельный: shape без kind, hour-окно",
    burst.allowed &&
      !("kind" in burst) &&
      burst.resetAt.getTime() > Date.now() &&
      burst.resetAt.getTime() <= Date.now() + 61 * 60 * 1000,
  );
  resetAssistantRateLimitForTests();
}

/* ─────────── Часть B: DB ─────────── */

const RUN = `daily-smoke-${Date.now()}`;

async function dbAvailable(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

async function makeUser(tag: string): Promise<string> {
  const user = await prisma.user.create({
    data: {
      email: `${RUN}-${tag}@smoke.local`,
      passwordHash: "x",
    },
    select: { id: true },
  });
  return user.id;
}

async function seedUserMessages(args: {
  conversationId: string;
  count: number;
  createdAt: Date;
  role?: AssistantRole;
  prefix: string;
}): Promise<void> {
  for (let i = 0; i < args.count; i += 1) {
    const message = await prisma.assistantMessage.create({
      data: {
        conversationId: args.conversationId,
        role: args.role ?? AssistantRole.USER,
        content: [{ type: "text", text: "smoke" }],
        clientMessageId:
          (args.role ?? AssistantRole.USER) === AssistantRole.USER
            ? `${args.prefix}-${i}`
            : null,
        createdAt: new Date(args.createdAt.getTime() + i * 1000),
      },
    });
    if (message.role === AssistantRole.USER) {
      const conv = await prisma.conversation.findUniqueOrThrow({where:{id:args.conversationId}});
      if (conv.userId) await prisma.assistantGeneration.create({data:{id:`legacy:${message.id}`,subjectKey:`user:${conv.userId}`,userId:conv.userId,conversationId:conv.id,clientMessageId:message.clientMessageId!,status:"legacy",createdAt:message.createdAt,finishedAt:message.createdAt,leaseUntil:message.createdAt}});
    }
  }
}

async function dbChecks(): Promise<void> {
  const dayStart = utcDayStart();
  const yesterday = new Date(dayStart.getTime() - 12 * 60 * 60 * 1000);
  const userA = await makeUser("a");
  const userB = await makeUser("b");
  const subjA = { type: "user" as const, userId: userA };
  const convA1 = await createConversation(subjA, { title: "smoke" });
  const convA2 = await createConversation(subjA, { title: "smoke" });
  const convB = await createConversation({ type: "user", userId: userB }, { title: "smoke" });

  // 1. 0 сообщений сегодня → allowed.
  const fresh = await getAssistantDailyQuota(userA);
  check("B1 (кейс 1). 0 сегодня → remaining=limit", fresh.used === 0 && fresh.remaining === fresh.limit);

  // 4-6. Вчерашние / ASSISTANT / несколько диалогов.
  await seedUserMessages({ conversationId: convA1.id, count: 3, createdAt: yesterday, prefix: `${RUN}-y` });
  await seedUserMessages({ conversationId: convA1.id, count: 5, createdAt: new Date(dayStart.getTime() + 1000), prefix: `${RUN}-t1` });
  await seedUserMessages({ conversationId: convA2.id, count: 14, createdAt: new Date(dayStart.getTime() + 60_000), prefix: `${RUN}-t2` });
  await seedUserMessages({ conversationId: convA1.id, count: 4, createdAt: new Date(dayStart.getTime() + 2000), role: AssistantRole.ASSISTANT, prefix: `${RUN}-as` });
  const used = await countAssistantUserMessagesSince(userA, dayStart);
  check("B2 (кейсы 4-6). вчера/ASSISTANT не считаются; диалоги суммируются", used === 19);

  // 2. 19 сегодня → 20-е allowed (атомарный путь createUserMessage).
  const quotaArgs = { limit: 20, since: dayStart };
  const twentieth = await createUserMessage({
    conversationId: convA1.id,
    subject: subjA,
    content: [{ type: "text", text: "20th" }],
    clientMessageId: `${RUN}-20th`,
    dailyQuota: quotaArgs,
  });
  check("B3 (кейс 2). 19 → 20-е сообщение allowed", twentieth.ok && !twentieth.deduped);

  // 3+10. 20 сегодня → новый 21-й rejected ДО insert (не сохраняется).
  const before = await countAssistantUserMessagesSince(userA, dayStart);
  const twentyFirst = await createUserMessage({
    conversationId: convA2.id,
    subject: subjA,
    content: [{ type: "text", text: "21st" }],
    clientMessageId: `${RUN}-21st`,
    dailyQuota: quotaArgs,
  });
  const after = await countAssistantUserMessagesSince(userA, dayStart);
  check(
    "B4 (кейсы 3, 10). 21-й rejected: reason=daily_limit, USER message не создан",
    !twentyFirst.ok &&
      twentyFirst.reason === "daily_limit" &&
      before === 20 &&
      after === 20,
  );

  // 8. Повтор принятого clientMessageId → deduped, quota не расходуется.
  const replay = await createUserMessage({
    conversationId: convA1.id,
    subject: subjA,
    content: [{ type: "text", text: "20th" }],
    clientMessageId: `${RUN}-20th`,
    dailyQuota: quotaArgs,
  });
  const afterReplay = await countAssistantUserMessagesSince(userA, dayStart);
  check(
    "B5 (кейс 8). replay clientMessageId: deduped=true, счётчик не вырос",
    replay.ok && replay.deduped && afterReplay === 20,
  );

  // 7. Другой пользователь — собственный лимит.
  const quotaB = await getAssistantDailyQuota(userB);
  check("B6 (кейс 7). другой user: собственный счётчик", quotaB.used === 0 && quotaB.remaining === quotaB.limit);

  // 9. При исчерпанном лимите orchestrator НЕ зовёт model gateway.
  let gatewayCalls = 0;
  let classifierCalls = 0;
  const session: Session = { type: "user", userId: userA } as Session;
  let thrown: unknown = null;
  try {
    const gen = runAssistant(
      {
        session,
        conversationId: convB.id, // чужой диалог не подойдёт — берём свой:
        clientMessageId: `${RUN}-over`,
        text: "Подбери сыворотку",
        locale: "ru",
      },
      {
        classifierFn: async () => {
          classifierCalls += 1;
          return {
            content: [{ type: "text", text: JSON.stringify({ intent: "education", risk: "R0", confidence: 0.9 }) }],
            usage: {},
            finishReason: "stop",
            provider: "anthropic",
            model: "smoke",
          };
        },
        streamFn: async function* () {
          gatewayCalls += 1;
          yield { type: "finish" as const, reason: "stop" as const };
        },
      },
    );
    // Чужой conversation → ошибка сразу; повторим со своим ниже.
    for await (const _ of gen) void _;
  } catch (e) {
    thrown = e;
  }
  check(
    "B7a. чужой диалог → conversation_not_found (изоляция subject не сломана)",
    thrown instanceof AssistantOrchestratorError && thrown.code === "conversation_not_found",
  );

  thrown = null;
  try {
    const gen = runAssistant(
      {
        session,
        conversationId: convA1.id,
        clientMessageId: `${RUN}-over2`,
        text: "Подбери сыворотку",
        locale: "ru",
      },
      {
        classifierFn: async () => {
          classifierCalls += 1;
          return {
            content: [{ type: "text", text: JSON.stringify({ intent: "education", risk: "R0", confidence: 0.9 }) }],
            usage: {},
            finishReason: "stop",
            provider: "anthropic",
            model: "smoke",
          };
        },
        streamFn: async function* () {
          gatewayCalls += 1;
          yield { type: "finish" as const, reason: "stop" as const };
        },
      },
    );
    for await (const _ of gen) void _;
  } catch (e) {
    thrown = e;
  }
  const afterOver = await countAssistantUserMessagesSince(userA, dayStart);
  check(
    "B7 (кейсы 9-10). лимит исчерпан: daily_limit, gateway не вызван, сообщение не создано",
    thrown instanceof AssistantOrchestratorError &&
      thrown.code === "daily_limit" &&
      gatewayCalls === 0 &&
      afterOver === 20,
  );
  check("B7b. classifier не вызывается до атомарного допуска", classifierCalls === 0);

  // 11. resetAt из реального пути — следующая UTC-полночь.
  const quotaNow = await getAssistantDailyQuota(userA);
  check(
    "B8 (кейс 11). resetAt из getAssistantDailyQuota = nextUtcMidnight",
    quotaNow.resetAt.toISOString() === nextUtcMidnight().toISOString() &&
      quotaNow.used === 20 &&
      quotaNow.remaining === 0,
  );

  // Cleanup (cascade удалит conversations/messages).
  await prisma.user.deleteMany({ where: { email: { startsWith: RUN } } });
}

async function main(): Promise<void> {
  console.log("[smoke-assistant-daily-quota]");
  pureChecks();
  if (await dbAvailable()) {
    await dbChecks();
  } else {
    console.warn(
      "  ! Postgres недоступен: часть B (DB-кейсы 1-11) пропущена. " +
        "Запустите с локальной БД (docker compose up postgres).",
    );
  }
  console.log(`\n[smoke-assistant-daily-quota] passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
  await prisma.$disconnect().catch(() => {});
}

void main();
