/**
 * Smoke-тест мутаций AI Assistant (Assistant PR-8): save_user_preference,
 * confirmation flow, facts API, feedback API, privacy/cascade.
 *
 * LLM offline (DI-mock); repositories/routes/PostgreSQL — настоящие.
 * Route-проверки — handler-level (как PR-7).
 *
 * Запуск:
 *   npm run smoke:assistant-mutations
 */

process.env.ASSISTANT_ENABLED = "true";

import { prisma } from "@/lib/prisma";
import type { Session } from "@/lib/auth/session";
import { signAccessToken } from "@/lib/auth/tokens";
import { executeAssistantTool } from "@/lib/assistant/tools/registry";
import type { AssistantToolContext } from "@/lib/assistant/tools/types";
import {
  runAssistant,
  type RunAssistantInput,
} from "@/lib/assistant/orchestrator";
import type { ModelStreamFn } from "@/lib/assistant/tool-loop";
import type { AssistantStreamEvent } from "@/lib/assistant/types";
import type { GatewayRequest, GatewayStreamEvent } from "@/lib/assistant/gateway-types";
import { createConversation } from "@/lib/db/repositories/conversation";
import * as factsRoute from "@/app/api/v1/assistant/facts/route";
import * as factRoute from "@/app/api/v1/assistant/facts/[id]/route";
import * as confirmRoute from "@/app/api/v1/assistant/facts/[id]/confirm/route";
import * as feedbackRoute from "@/app/api/v1/assistant/messages/[id]/feedback/route";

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

const BASE = "http://smoke.local/api/v1/assistant";
const params = (id: string) => ({ params: Promise.resolve({ id }) });

function makeReq(method: string, url: string, token?: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function mockModel(calls: GatewayStreamEvent[][]): {
  streamFn: ModelStreamFn;
  requests: GatewayRequest[];
} {
  const requests: GatewayRequest[] = [];
  let i = 0;
  const streamFn: ModelStreamFn = async function* (req, onMeta) {
    requests.push(req);
    const script = calls[Math.min(i, calls.length - 1)];
    i += 1;
    onMeta?.({ provider: "anthropic", model: "mock", attempts: 1, fallbackUsed: false });
    for (const ev of script) yield ev;
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 10 } };
    yield {
      type: "finish",
      reason: script.some((e) => e.type === "tool_call_end") ? "tool_calls" : "stop",
    };
  };
  return { streamFn, requests };
}

const text = (t: string): GatewayStreamEvent[] => [{ type: "text_delta", delta: t }];

async function run(input: RunAssistantInput, streamFn: ModelStreamFn): Promise<AssistantStreamEvent[]> {
  const events: AssistantStreamEvent[] = [];
  for await (const ev of runAssistant(input, { streamFn })) events.push(ev);
  return events;
}

async function main(): Promise<void> {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  console.log(`[smoke-assistant-mutations] runId=${runId}`);

  const user = await prisma.user.create({
    data: { email: `smoke-mut-${runId}@example.invalid`, passwordHash: "x" },
  });
  const stranger = await prisma.user.create({
    data: { email: `smoke-mut-str-${runId}@example.invalid`, passwordHash: "x" },
  });
  await prisma.beautyProfile.create({
    data: {
      userId: user.id,
      skinType: "DRY",
      sensitivity: "HIGH",
      concerns: [],
      avoidedList: ["FRAGRANCE"],
      goal: "HYDRATION",
      completion: 100,
    },
  });
  const guestId = `smoke_mut_guest_${runId}`;
  const userSession: Session = { type: "user", userId: user.id, email: "h@x.i", name: null };
  const guestSession: Session = { type: "guest", guestId };
  const userToken = await signAccessToken(userSession);
  const strangerToken = await signAccessToken({
    type: "user",
    userId: stranger.id,
    email: "s@x.i",
    name: null,
  });
  const guestToken = await signAccessToken(guestSession);
  const userCtx: AssistantToolContext = { session: userSession, guestProfile: null, locale: "ru" };
  const guestCtx: AssistantToolContext = {
    session: guestSession,
    guestProfile: { skinType: "oily", sensitivity: "none", concerns: [], avoidedList: [], goal: null, completion: 1 },
    locale: "ru",
  };

  // Продукт с Parfum — для проверки 26 (engine не читает факты).
  const aqua =
    (await prisma.ingredient.findUnique({ where: { inci: "Aqua" } })) ??
    (await prisma.ingredient.create({ data: { inci: "Aqua", displayNameRu: "Aqua", displayNameEn: "Aqua" } }));
  const parfum =
    (await prisma.ingredient.findUnique({ where: { inci: "Parfum" } })) ??
    (await prisma.ingredient.create({ data: { inci: "Parfum", displayNameRu: "Parfum", displayNameEn: "Parfum" } }));
  const product = await prisma.product.create({
    data: {
      barcode: `99${String(Date.now()).slice(-9)}8`,
      brand: "SmokeLab",
      name: `Smoke Mut Cream ${runId}`,
      category: "MOISTURIZER",
      ingredients: {
        create: [
          { position: 1, ingredient: { connect: { id: aqua.id } } },
          { position: 2, ingredient: { connect: { id: parfum.id } } },
        ],
      },
    },
  });

  try {
    /* ── 1-8. Tool ── */
    let out = await executeAssistantTool(
      "save_user_preference",
      { kind: "preference", key: "texture_preference", value: "light", label: "Не любит плотные текстуры" },
      userCtx,
    );
    const factId1 = out.ok ? (out.data as { factId: string }).factId : "";
    check(
      "1-3. tool создаёт unconfirmed + requiresConfirmation",
      out.ok &&
        (out.data as { requiresConfirmation: boolean }).requiresConfirmation === true &&
        (await prisma.assistantFact.findUnique({ where: { id: factId1 } }))?.confirmed === false,
    );
    // 4-5. повторный вызов same key обновляет value и сбрасывает confirmed.
    await prisma.assistantFact.update({ where: { id: factId1 }, data: { confirmed: true } });
    out = await executeAssistantTool(
      "save_user_preference",
      { kind: "preference", key: "texture_preference", value: "gel", label: "Предпочитает гели" },
      userCtx,
    );
    const updated = await prisma.assistantFact.findUnique({ where: { id: factId1 } });
    check(
      "4-5. same key: value обновлён, confirmed сброшен",
      out.ok &&
        (out.data as { factId: string }).factId === factId1 &&
        updated?.confirmed === false &&
        JSON.stringify(updated?.value).includes("gel"),
    );
    out = await executeAssistantTool(
      "save_user_preference",
      { kind: "preference", key: "k", value: "v", label: "l" },
      guestCtx,
    );
    check("6. guest → unauthorized", !out.ok && out.error.code === "unauthorized");
    const invalids: Array<Record<string, unknown>> = [
      { kind: "inference", key: "k", value: "v", label: "l" },
      { kind: "preference", key: "ЗАГЛАВНЫЕ ПРОБЕЛЫ", value: "v", label: "l" },
      { kind: "preference", key: "k2", value: { obj: true }, label: "l" },
      { kind: "preference", key: "k3", value: "v", label: "l", userId: "hack" },
      { kind: "preference", key: "k4", value: "v", label: "l", confirmed: true },
    ];
    let invalidOk = true;
    for (const input of invalids) {
      const r = await executeAssistantTool("save_user_preference", input, userCtx);
      if (r.ok || r.error.code !== "invalid_input") invalidOk = false;
    }
    check("7-8. invalid kind/key/value/userId/confirmed → invalid_input", invalidOk);

    /* ── 9-16. Orchestrator memory ── */
    const conv = await createConversation({ type: "user", userId: user.id });
    const toolCallScript: GatewayStreamEvent[] = [
      {
        type: "tool_call_end",
        id: "tc_mem",
        name: "save_user_preference",
        input: { kind: "allergy", key: "avoid_inci:linalool", value: "linalool", label: "Аллергия на линалоол" },
      },
    ];
    const m9 = mockModel([
      toolCallScript,
      text("Подготовил к сохранению — подтвердите карточку ниже."),
    ]);
    const cmMem = `cm_mem_${runId}`;
    const ev9 = await run(
      {
        session: userSession,
        conversationId: conv.id,
        clientMessageId: cmMem,
        text: "Запомни: у меня аллергия на линалоол",
        locale: "ru",
      },
      m9.streamFn,
    );
    const cardEv = ev9.find(
      (e) => e.type === "card" && (e.block as { type: string }).type === "confirm_fact",
    );
    const cardFactId = cardEv
      ? ((cardEv as { block: { factId: string } }).block.factId)
      : "";
    check("9-10. memory intent → tool → confirm_fact card", m9.requests.length === 2 && !!cardFactId);
    const dbFact = await prisma.assistantFact.findUnique({ where: { id: cardFactId } });
    check("11. factId карточки существует в БД (confirmed=false)", dbFact !== null && dbFact.confirmed === false);
    const savedMsg = await prisma.assistantMessage.findFirst({
      where: { conversationId: conv.id, role: "ASSISTANT" },
      orderBy: { createdAt: "desc" },
    });
    check(
      "12. карточка в AssistantMessage.content + open_profile для allergy",
      JSON.stringify(savedMsg?.content).includes(cardFactId) &&
        JSON.stringify(savedMsg?.content).includes("open_profile"),
    );
    const mReplay = mockModel([text("НЕ ВЫЗЫВАТЬ")]);
    const evReplay = await run(
      {
        session: userSession,
        conversationId: conv.id,
        clientMessageId: cmMem,
        text: "Запомни: у меня аллергия на линалоол",
        locale: "ru",
      },
      mReplay.streamFn,
    );
    check(
      "13. replay восстанавливает карточку",
      mReplay.requests.length === 0 &&
        evReplay.some((e) => e.type === "card" && (e.block as { factId?: string }).factId === cardFactId),
    );
    // 14. LLM-придуманный factId без tool → карточки нет.
    const m14 = mockModel([text("Сохранил! confirm_fact factId=fake_123")]);
    const ev14 = await run(
      {
        session: userSession,
        conversationId: conv.id,
        clientMessageId: `cm14_${runId}`,
        text: "Запомни: люблю лёгкие кремы",
        locale: "ru",
      },
      m14.streamFn,
    );
    check(
      "14. фальшивый factId не создаёт карточку",
      !ev14.some((e) => e.type === "card") && !JSON.stringify(ev14).includes("fake_123\",\"label"),
    );
    // 15. guest memory: tool недоступен → факт не создан.
    const guestConv = await createConversation({ type: "guest", anonymousId: guestId });
    const factsBefore = await prisma.assistantFact.count();
    const m15 = mockModel([
      toolCallScript, // модель пытается вызвать tool
      text("Память доступна после входа в аккаунт."),
    ]);
    const ev15 = await run(
      {
        session: guestSession,
        conversationId: guestConv.id,
        clientMessageId: `cm15_${runId}`,
        text: "Запомни: аллергия на линалоол",
        locale: "ru",
        guestProfile: guestCtx.guestProfile,
      },
      m15.streamFn,
    );
    check(
      "15. guest memory: факт не создан, карточки нет",
      (await prisma.assistantFact.count()) === factsBefore &&
        !ev15.some((e) => e.type === "card"),
    );
    // 16. неясное «запомни это»: модель не зовёт tool → нет карточки/факта.
    const m16 = mockModel([text("Что именно сохранить? Уточните, пожалуйста.")]);
    const ev16 = await run(
      {
        session: userSession,
        conversationId: conv.id,
        clientMessageId: `cm16_${runId}`,
        text: "Запомни это",
        locale: "ru",
      },
      m16.streamFn,
    );
    check(
      "16. неясный memory → уточнение без карточки",
      m16.requests.length === 1 && !ev16.some((e) => e.type === "card"),
    );

    /* ── 17-21. Confirm API ── */
    let res = await confirmRoute.POST(
      makeReq("POST", `${BASE}/facts/${cardFactId}/confirm`, userToken),
      params(cardFactId),
    );
    const confirmBody = (await res.json()) as { fact: { confirmed: boolean; id: string } };
    check(
      "17-18. confirm → confirmed=true, DTO без userId",
      res.status === 200 &&
        confirmBody.fact.confirmed === true &&
        !JSON.stringify(confirmBody).includes(user.id),
    );
    res = await confirmRoute.POST(
      makeReq("POST", `${BASE}/facts/${cardFactId}/confirm`, userToken),
      params(cardFactId),
    );
    check("19. повторный confirm идемпотентен", res.status === 200);
    res = await confirmRoute.POST(
      makeReq("POST", `${BASE}/facts/${cardFactId}/confirm`, strangerToken),
      params(cardFactId),
    );
    check("20. чужой confirm → 404", res.status === 404);
    res = await confirmRoute.POST(
      makeReq("POST", `${BASE}/facts/${cardFactId}/confirm`, guestToken),
      params(cardFactId),
    );
    check("21. guest confirm → 401", res.status === 401);

    /* ── 22-26. Context ── */
    // texture_preference (factId1) — unconfirmed; cardFactId (линалоол) — confirmed.
    const m22 = mockModel([text("Отвечаю с учётом ваших предпочтений.")]);
    await run(
      {
        session: userSession,
        conversationId: conv.id,
        clientMessageId: `cm22_${runId}`,
        text: "Что посоветуешь на вечер?",
        locale: "ru",
      },
      m22.streamFn,
    );
    const req22 = JSON.stringify(m22.requests[0]);
    check("22. unconfirmed факт отсутствует в prompt", !req22.includes("гели"));
    check("23. confirmed факт присутствует", req22.includes("linalool"));
    await factRoute.DELETE(
      makeReq("DELETE", `${BASE}/facts/${cardFactId}`, userToken),
      params(cardFactId),
    );
    const m24 = mockModel([text("Хорошо.")]);
    await run(
      {
        session: userSession,
        conversationId: conv.id,
        clientMessageId: `cm24_${runId}`,
        text: "Что посоветуешь утром?",
        locale: "ru",
      },
      m24.streamFn,
    );
    check("24. удалённый факт исчезает из prompt", !JSON.stringify(m24.requests[0]).includes("linalool"));
    const m25 = mockModel([text("Отвечаю гостю.")]);
    await run(
      {
        session: guestSession,
        conversationId: guestConv.id,
        clientMessageId: `cm25_${runId}`,
        text: "Что посоветуешь?",
        locale: "ru",
        guestProfile: guestCtx.guestProfile,
      },
      m25.streamFn,
    );
    check("25. guest не получает user facts", !JSON.stringify(m25.requests[0]).includes("user_memory"));
    // 26. ALLERGY-факт не влияет на engine score.
    const scoreBefore = await executeAssistantTool(
      "get_compatibility",
      { idOrBarcode: product.id },
      userCtx,
    );
    const allergyOut = await executeAssistantTool(
      "save_user_preference",
      { kind: "allergy", key: "avoid_inci:parfum", value: "parfum", label: "Аллергия на отдушку" },
      userCtx,
    );
    if (allergyOut.ok) {
      await prisma.assistantFact.update({
        where: { id: (allergyOut.data as { factId: string }).factId },
        data: { confirmed: true },
      });
    }
    const scoreAfter = await executeAssistantTool(
      "get_compatibility",
      { idOrBarcode: product.id },
      userCtx,
    );
    check(
      "26. ALLERGY-факт не меняет compatibility score (engine читает только BeautyProfile)",
      scoreBefore.ok &&
        scoreAfter.ok &&
        (scoreBefore.data as { score: number }).score === (scoreAfter.data as { score: number }).score,
    );

    /* ── 27-30. List / delete API ── */
    res = await factsRoute.GET(makeReq("GET", `${BASE}/facts`, userToken));
    const list = (await res.json()) as { items: Array<{ id: string; confirmed: boolean }> };
    res = await factsRoute.GET(makeReq("GET", `${BASE}/facts`, strangerToken));
    const strangerList = (await res.json()) as { items: unknown[] };
    check(
      "27-28. GET facts: только свои, без userId, есть unconfirmed",
      list.items.some((f) => f.id === factId1 && f.confirmed === false) &&
        strangerList.items.length === 0 &&
        !JSON.stringify(list).includes(user.id),
    );
    res = await factsRoute.GET(makeReq("GET", `${BASE}/facts?confirmedOnly=true`, userToken));
    const confirmedList = (await res.json()) as { items: Array<{ confirmed: boolean }> };
    check("27b. confirmedOnly фильтрует", confirmedList.items.every((f) => f.confirmed));
    res = await factRoute.DELETE(makeReq("DELETE", `${BASE}/facts/${factId1}`, strangerToken), params(factId1));
    check("30. чужой DELETE → 404", res.status === 404);
    res = await factRoute.DELETE(makeReq("DELETE", `${BASE}/facts/${factId1}`, userToken), params(factId1));
    check(
      "29. DELETE удаляет свой факт",
      res.status === 200 && (await prisma.assistantFact.findUnique({ where: { id: factId1 } })) === null,
    );

    /* ── 31-38. Feedback ── */
    const assistantMsgId = savedMsg!.id;
    res = await feedbackRoute.POST(
      makeReq("POST", `${BASE}/messages/${assistantMsgId}/feedback`, userToken, { rating: "up" }),
      params(assistantMsgId),
    );
    const fb1 = (await res.json()) as { feedback: { rating: string; reason: string | null } };
    check("31. up feedback", res.status === 200 && fb1.feedback.rating === "up" && fb1.feedback.reason === null);
    res = await feedbackRoute.POST(
      makeReq("POST", `${BASE}/messages/${assistantMsgId}/feedback`, userToken, { rating: "down", reason: "wrong" }),
      params(assistantMsgId),
    );
    const fb2 = (await res.json()) as { feedback: { rating: string; reason: string } };
    check("32-33. down+reason, upsert обновил", res.status === 200 && fb2.feedback.rating === "down" && fb2.feedback.reason === "wrong");
    const fbCount = await prisma.assistantMessageFeedback.count({ where: { messageId: assistantMsgId } });
    check("33b. один feedback на message", fbCount === 1);
    const userMsg = await prisma.assistantMessage.findFirst({
      where: { conversationId: conv.id, role: "USER" },
    });
    res = await feedbackRoute.POST(
      makeReq("POST", `${BASE}/messages/${userMsg!.id}/feedback`, userToken, { rating: "up" }),
      params(userMsg!.id),
    );
    check("34. feedback на USER message → 404", res.status === 404);
    res = await feedbackRoute.POST(
      makeReq("POST", `${BASE}/messages/${assistantMsgId}/feedback`, strangerToken, { rating: "up" }),
      params(assistantMsgId),
    );
    check("35. чужое message → 404", res.status === 404);
    const guestAssistantMsg = await prisma.assistantMessage.findFirst({
      where: { conversationId: guestConv.id, role: "ASSISTANT" },
      orderBy: { createdAt: "desc" },
    });
    res = await feedbackRoute.POST(
      makeReq("POST", `${BASE}/messages/${guestAssistantMsg!.id}/feedback`, guestToken, { rating: "down", reason: "not_helpful" }),
      params(guestAssistantMsg!.id),
    );
    const guestFb = await prisma.assistantMessageFeedback.findUnique({
      where: { messageId: guestAssistantMsg!.id },
    });
    check("36-37. guest feedback работает, userId=null", res.status === 200 && guestFb?.userId === null);
    const badFb = await feedbackRoute.POST(
      makeReq("POST", `${BASE}/messages/${assistantMsgId}/feedback`, userToken, { rating: "meh" }),
      params(assistantMsgId),
    );
    const badReason = await feedbackRoute.POST(
      makeReq("POST", `${BASE}/messages/${assistantMsgId}/feedback`, userToken, { rating: "down", reason: "hate" }),
      params(assistantMsgId),
    );
    check("38. invalid rating/reason → 422", badFb.status === 422 && badReason.status === 422);

    /* ── 39-40. Cascade ── */
    await prisma.conversation.delete({ where: { id: conv.id } });
    check(
      "39. удаление Conversation каскадом удаляет feedback",
      (await prisma.assistantMessageFeedback.count({ where: { messageId: assistantMsgId } })) === 0,
    );
    await prisma.user.delete({ where: { id: user.id } });
    check(
      "40. удаление User каскадом удаляет facts",
      (await prisma.assistantFact.count({ where: { userId: user.id } })) === 0,
    );
  } finally {
    /* ── 41. Cleanup ── */
    await prisma.conversation.deleteMany({ where: { anonymousId: guestId } });
    await prisma.product.deleteMany({ where: { name: { contains: runId } } });
    await prisma.user.deleteMany({ where: { email: { contains: `${runId}@example.invalid` } } });
  }
  const leftovers = await Promise.all([
    prisma.conversation.count({ where: { anonymousId: guestId } }),
    prisma.product.count({ where: { name: { contains: runId } } }),
    prisma.user.count({ where: { email: { contains: `${runId}@example.invalid` } } }),
  ]);
  check("41. cleanup: данных не осталось", leftovers.every((n) => n === 0));

  console.log(`\n[smoke-assistant-mutations] passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error("[smoke-assistant-mutations] fatal:", e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
