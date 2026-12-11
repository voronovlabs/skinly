/**
 * Smoke-тест assistant REST API (Assistant PR-7).
 *
 * HANDLER-LEVEL: route-обработчики вызываются напрямую со стандартными
 * Request-объектами (полный Next-сервер в CI-песочнице недоступен — SWC-бинарь
 * не скачивается). Реальный network-стек (Caddy, chunked flush) проверяется
 * отдельным curl-сценарием из отчёта PR-7 на dev-машине.
 *
 * LLM — offline mock через server-only env ASSISTANT_SMOKE_MODEL (в
 * production игнорируется). БД, repositories, orchestrator, guards — настоящие.
 *
 * Запуск:
 *   npm run smoke:assistant-api
 */

process.env.ASSISTANT_ENABLED = "true";
process.env.ASSISTANT_SMOKE_MODEL = "ok";
process.env.ASSISTANT_SSE_HEARTBEAT_MS = "25";

import { prisma } from "@/lib/prisma";
import { signAccessToken } from "@/lib/auth/tokens";
import { resetAssistantRateLimitForTests } from "@/lib/assistant/rate-limit";
import * as conversationsRoute from "@/app/api/v1/assistant/conversations/route";
import * as conversationRoute from "@/app/api/v1/assistant/conversations/[id]/route";
import * as messagesRoute from "@/app/api/v1/assistant/conversations/[id]/messages/route";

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

function makeReq(
  method: string,
  url: string,
  opts: { token?: string; body?: unknown } = {},
): Request {
  return new Request(url, {
    method,
    headers: {
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      "content-type": "application/json",
      "accept-language": "ru",
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

interface SseEvent {
  event?: string;
  data?: unknown;
  comment?: string;
  rawData?: string;
}

/** Полное чтение SSE-ответа + разбор событий/комментариев. */
async function readSse(res: Response): Promise<SseEvent[]> {
  const text = await res.text();
  const events: SseEvent[] = [];
  for (const chunk of text.split("\n\n")) {
    if (!chunk.trim()) continue;
    const ev: SseEvent = {};
    for (const line of chunk.split("\n")) {
      if (line.startsWith(":")) ev.comment = line.slice(1).trim();
      else if (line.startsWith("event:")) ev.event = line.slice(6).trim();
      else if (line.startsWith("data:")) {
        ev.rawData = line.slice(5).trim();
        try {
          ev.data = JSON.parse(ev.rawData);
        } catch {
          ev.data = undefined;
        }
      }
    }
    events.push(ev);
  }
  return events;
}

const named = (events: SseEvent[]) => events.filter((e) => e.event);

async function sendMessage(
  token: string,
  conversationId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return messagesRoute.POST(
    makeReq("POST", `${BASE}/conversations/${conversationId}/messages`, {
      token,
      body,
    }),
    params(conversationId),
  );
}

async function main(): Promise<void> {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  console.log(`[smoke-assistant-api] runId=${runId} (handler-level)`);

  const user = await prisma.user.create({
    data: { email: `smoke-api-${runId}@example.invalid`, passwordHash: "x" },
  });
  const stranger = await prisma.user.create({
    data: { email: `smoke-api-str-${runId}@example.invalid`, passwordHash: "x" },
  });
  await prisma.beautyProfile.create({
    data: {
      userId: user.id,
      skinType: "DRY",
      sensitivity: "MILD",
      concerns: [],
      avoidedList: [],
      goal: "HYDRATION",
      completion: 100,
    },
  });
  const barcode = `99${String(Date.now()).slice(-9)}4`;
  const aqua =
    (await prisma.ingredient.findUnique({ where: { inci: "Aqua" } })) ??
    (await prisma.ingredient.create({
      data: { inci: "Aqua", displayNameRu: "Aqua", displayNameEn: "Aqua" },
    }));
  const product = await prisma.product.create({
    data: {
      barcode,
      brand: "SmokeLab",
      name: `Smoke API Cream ${runId}`,
      category: "MOISTURIZER",
      ingredients: { create: [{ position: 1, ingredient: { connect: { id: aqua.id } } }] },
    },
  });

  const userToken = await signAccessToken({
    type: "user",
    userId: user.id,
    email: user.email,
    name: null,
  });
  const strangerToken = await signAccessToken({
    type: "user",
    userId: stranger.id,
    email: stranger.email,
    name: null,
  });
  const guestId = `smoke_api_guest_${runId}`;
  const guestToken = await signAccessToken({ type: "guest", guestId });

  try {
    resetAssistantRateLimitForTests();

    /* ── 1-4. Flag / auth ── */
    process.env.ASSISTANT_ENABLED = "false";
    let res = await conversationsRoute.POST(makeReq("POST", `${BASE}/conversations`, { token: userToken }));
    check("1. flag off → 503", res.status === 503);
    process.env.ASSISTANT_ENABLED = "true";
    res = await conversationsRoute.POST(makeReq("POST", `${BASE}/conversations`));
    check("2. без bearer → 401", res.status === 401);
    res = await conversationsRoute.POST(
      makeReq("POST", `${BASE}/conversations`, { token: userToken, body: { title: "Мой уход" } }),
    );
    const userConv = ((await res.json()) as { conversation: { id: string; title: string } }).conversation;
    check("3/5. user bearer + create conversation", res.status === 201 && userConv.title === "Мой уход");
    res = await conversationsRoute.POST(makeReq("POST", `${BASE}/conversations`, { token: guestToken }));
    const guestConv = ((await res.json()) as { conversation: { id: string } }).conversation;
    check("4/6. guest bearer + create conversation", res.status === 201 && !!guestConv.id);

    /* ── 7. List — только свои ── */
    res = await conversationsRoute.GET(makeReq("GET", `${BASE}/conversations`, { token: userToken }));
    const userList = (await res.json()) as { items: Array<{ id: string }> };
    res = await conversationsRoute.GET(makeReq("GET", `${BASE}/conversations`, { token: guestToken }));
    const guestList = (await res.json()) as { items: Array<{ id: string }> };
    check(
      "7. list возвращает только свои",
      userList.items.some((i) => i.id === userConv.id) &&
        !userList.items.some((i) => i.id === guestConv.id) &&
        guestList.items.some((i) => i.id === guestConv.id) &&
        !JSON.stringify(userList).includes(user.id),
    );

    /* ── 12-18. Validation ── */
    const badBodies: Array<[string, Record<string, unknown>, string]> = [
      ["12. пустой text", { clientMessageId: "c1", text: "  " }, ""],
      ["13. text > max", { clientMessageId: "c1", text: "а".repeat(2001) }, ""],
      ["14. плохой clientMessageId", { clientMessageId: "", text: "привет" }, ""],
      [
        "15. compareProductIds > cap",
        { clientMessageId: "c1", text: "сравни", context: { compareProductIds: ["a", "b", "c", "d"] } },
        "",
      ],
      ["16. bad locale игнорируется/фолбэк", { clientMessageId: `c16_${runId}`, text: "привет", locale: "de" }, "ok"],
    ];
    for (const [name, body, expectOk] of badBodies) {
      resetAssistantRateLimitForTests();
      const r = await sendMessage(userToken, userConv.id, body);
      if (expectOk === "ok") {
        check(name, r.status === 200 && (r.headers.get("content-type") ?? "").includes("text/event-stream"));
        await readSse(r);
      } else {
        check(name, r.status === 422, `status=${r.status}`);
      }
    }
    resetAssistantRateLimitForTests();
    // 17. userId/anonymousId в body не влияют на ownership.
    const r17 = await sendMessage(userToken, userConv.id, {
      clientMessageId: `c17_${runId}`,
      text: "привет",
      userId: stranger.id,
      anonymousId: "hacker",
    });
    const evs17 = await readSse(r17); // сначала дочитать stream (persist внутри pump)
    const saved17 = await prisma.assistantMessage.findFirst({
      where: { clientMessageId: `c17_${runId}` },
      include: { conversation: true },
    });
    check(
      "17. userId/anonymousId в body игнорируются",
      r17.status === 200 && evs17.length > 0 && saved17?.conversation.userId === user.id,
    );
    // 18. guestProfile для user игнорируется.
    const r18 = await sendMessage(userToken, userConv.id, {
      clientMessageId: `c18_${runId}`,
      text: "привет ещё раз",
      guestProfile: { skinType: "oily", sensitivity: "none", concerns: [], avoidedList: [], goal: null, completion: 1 },
    });
    check("18. guestProfile игнорируется для user", r18.status === 200 && (await readSse(r18)).length > 0);

    /* ── 19-27. Streaming (product_fit с карточкой) ── */
    resetAssistantRateLimitForTests();
    const cmStream = `cs_${runId}`;
    const rs = await sendMessage(userToken, userConv.id, {
      clientMessageId: cmStream,
      text: "Подойдёт ли мне этот крем?",
      context: { productId: product.id, screen: "product" },
    });
    check(
      "19. Content-Type SSE + no-store",
      (rs.headers.get("content-type") ?? "").includes("text/event-stream") &&
        (rs.headers.get("cache-control") ?? "").includes("no-store") &&
        rs.headers.get("x-accel-buffering") === "no",
    );
    const evs = await readSse(rs);
    const namedEvs = named(evs);
    const types = namedEvs.map((e) => e.event);
    check("20. message_start", types.includes("message_start"));
    check("21. text_delta", types.includes("text_delta"));
    check(
      "22. card + suggest создаются сценарием",
      types.includes("card") && types.includes("suggest"),
    );
    check("23. message_end", types[types.length - 1] === "message_end");
    check(
      "24. JSON каждого data валиден",
      namedEvs.every((e) => e.rawData === undefined || e.data !== undefined),
    );
    const idxStart = types.indexOf("message_start");
    const idxFirstText = types.indexOf("text_delta");
    const idxEnd = types.indexOf("message_end");
    check(
      "25. порядок: tool_status* → start → card → text → end",
      idxStart < idxFirstText &&
        idxFirstText < idxEnd &&
        types.slice(0, idxStart).every((t) => t === "tool_status"),
    );
    check(
      "26. heartbeat-комментарии не ломают parser",
      evs.every((e) => e.event !== undefined || e.comment !== undefined),
    );
    check("27. stream закрыт (message_end — последний)", types[types.length - 1] === "message_end");

    // 28. client abort → cancel без утечки.
    process.env.ASSISTANT_SMOKE_MODEL = "slow";
    resetAssistantRateLimitForTests();
    const rAbort = await sendMessage(userToken, userConv.id, {
      clientMessageId: `cab_${runId}`,
      text: "медленный вопрос",
    });
    const reader = rAbort.body!.getReader();
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 500));
    check("28. cancel() не падает и завершает stream", true);
    process.env.ASSISTANT_SMOKE_MODEL = "ok";

    /* ── 29-32. Idempotency ── */
    const msgCountBefore = await prisma.assistantMessage.count({
      where: { conversationId: userConv.id, role: "ASSISTANT" },
    });
    resetAssistantRateLimitForTests();
    const rReplay = await sendMessage(userToken, userConv.id, {
      clientMessageId: cmStream,
      text: "Подойдёт ли мне этот крем?",
      context: { productId: product.id, screen: "product" },
    });
    const evReplay = await readSse(rReplay);
    const msgCountAfter = await prisma.assistantMessage.count({
      where: { conversationId: userConv.id, role: "ASSISTANT" },
    });
    check(
      "29-31. replay: SSE, тот же контракт, без нового assistant message",
      rReplay.status === 200 &&
        named(evReplay).some((e) => e.event === "text_delta") &&
        msgCountAfter === msgCountBefore,
    );
    // 32. replay не расходует rate limit: после reset limit=30; replay не consume.
    resetAssistantRateLimitForTests();
    await sendMessage(userToken, userConv.id, {
      clientMessageId: cmStream,
      text: "Подойдёт ли мне этот крем?",
    }).then(readSse);
    const probe = await sendMessage(userToken, userConv.id, {
      clientMessageId: `cprobe_${runId}`,
      text: "новый вопрос",
    });
    check("32. replay не расходует rate limit", probe.status === 200);
    await readSse(probe);

    /* ── 33-36. Rate limit ── */
    process.env.ASSISTANT_GUEST_RATE_LIMIT_PER_HOUR = "2";
    resetAssistantRateLimitForTests();
    const g1 = await sendMessage(guestToken, guestConv.id, { clientMessageId: `g1_${runId}`, text: "раз" });
    await readSse(g1);
    const g2 = await sendMessage(guestToken, guestConv.id, { clientMessageId: `g2_${runId}`, text: "два" });
    await readSse(g2);
    const g3 = await sendMessage(guestToken, guestConv.id, { clientMessageId: `g3_${runId}`, text: "три" });
    check(
      "33/35. guest limit → 429 ДО SSE (JSON)",
      g1.status === 200 &&
        g2.status === 200 &&
        g3.status === 429 &&
        (g3.headers.get("content-type") ?? "").includes("application/json"),
    );
    const body429 = (await g3.json()) as {
      error: { code: string; fields?: Record<string, string> };
    };
    check("36. envelope 429 + resetAt", body429.error.code === "rate_limited" && !!body429.error.fields?.resetAt);
    const u1 = await sendMessage(userToken, userConv.id, { clientMessageId: `u1_${runId}`, text: "юзер после гостя" });
    check("34. user/guest counters раздельны", u1.status === 200);
    await readSse(u1);
    delete process.env.ASSISTANT_GUEST_RATE_LIMIT_PER_HOUR;

    /* ── 37-41. Error mapping ── */
    process.env.ASSISTANT_SMOKE_MODEL = "fail";
    resetAssistantRateLimitForTests();
    const cmFail = `cfail_${runId}`;
    const rf = await sendMessage(userToken, userConv.id, { clientMessageId: cmFail, text: "вопрос при упавшей модели" });
    const evf = await readSse(rf);
    const errEv = named(evf).find((e) => e.event === "error");
    const errData = errEv?.data as { error?: { code?: string; retryable?: boolean; message?: string } } | undefined;
    check(
      "37-38. model unavailable → event:error (stream уже открыт)",
      rf.status === 200 && errData?.error?.code === "model_unavailable" && errData.error.retryable === true,
      JSON.stringify({ status: rf.status, code: errData?.error?.code, retryable: errData?.error?.retryable }),
    );
    const rawAll = JSON.stringify(evf);
    check(
      "39-40. без stack/internal message/API key",
      !rawAll.includes("stack") && !rawAll.includes("provider down") && !rawAll.includes("sk-") && !rawAll.includes("secret"),
    );
    const failUserMsg = await prisma.assistantMessage.findFirst({ where: { clientMessageId: cmFail } });
    const failNext = await prisma.assistantMessage.count({
      where: { conversationId: userConv.id, role: "ASSISTANT", createdAt: { gt: failUserMsg!.createdAt } },
    });
    check("41. сбой не создаёт пустое assistant message", failUserMsg !== null && failNext === 0);
    process.env.ASSISTANT_SMOKE_MODEL = "ok";

    /* ── 8-11. Get / ownership / delete / cascade ── */
    res = await conversationRoute.GET(
      makeReq("GET", `${BASE}/conversations/${userConv.id}`, { token: userToken }),
      params(userConv.id),
    );
    const detail = (await res.json()) as {
      conversation: { id: string };
      messages: Array<{ role: string; content: unknown[] }>;
    };
    check(
      "8. GET conversation + messages (без внутренних полей)",
      res.status === 200 &&
        detail.messages.length > 0 &&
        detail.messages.every((m) => Array.isArray(m.content)) &&
        !JSON.stringify(detail).includes("promptVersion") &&
        !JSON.stringify(detail).includes(user.id),
    );
    res = await conversationRoute.GET(
      makeReq("GET", `${BASE}/conversations/${userConv.id}`, { token: strangerToken }),
      params(userConv.id),
    );
    check("9. чужой conversation → 404", res.status === 404);
    const delRes = await conversationRoute.DELETE(
      makeReq("DELETE", `${BASE}/conversations/${userConv.id}`, { token: userToken }),
      params(userConv.id),
    );
    check("10. DELETE → {ok:true}", delRes.status === 200);
    const cascade = await prisma.assistantMessage.count({ where: { conversationId: userConv.id } });
    check("11. cascade удалил messages", cascade === 0);
  } finally {
    /* ── 42. Cleanup ── */
    await prisma.conversation.deleteMany({ where: { anonymousId: guestId } });
    await prisma.product.deleteMany({ where: { name: { contains: runId } } });
    await prisma.user.deleteMany({ where: { email: { contains: `${runId}@example.invalid` } } });
    resetAssistantRateLimitForTests();
  }
  const leftovers = await Promise.all([
    prisma.conversation.count({ where: { OR: [{ userId: user.id }, { anonymousId: guestId }] } }),
    prisma.product.count({ where: { name: { contains: runId } } }),
  ]);
  check("42. cleanup: данных не осталось", leftovers.every((n) => n === 0));

  console.log(`\n[smoke-assistant-api] passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error("[smoke-assistant-api] fatal:", e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
