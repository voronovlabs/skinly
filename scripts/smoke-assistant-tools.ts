/**
 * Smoke-тест Tool Registry (Assistant PR-4).
 *
 * Требует рабочую БД (DATABASE_URL). НЕ трогает реальные данные: создаёт
 * собственные fixture-сущности (user, профиль, продукты с составом, alias,
 * favorite, сканы) с уникальными ключами и подчищает их в конце.
 *
 * Если в БД нет DM-инфраструктуры (schema dm.* для рекомендаций) — сценарий
 * get_recommendations помечается как SKIP с объяснением; остальные проверки
 * обязаны быть зелёными.
 *
 * Запуск:
 *   npm run smoke:assistant-tools
 */

import { prisma } from "@/lib/prisma";
import type { Session } from "@/lib/auth/session";
import type { SkinProfileDTO } from "@/lib/api/mappers";
import {
  ASSISTANT_READ_TOOLS,
  buildAssistantToolRegistry,
  executeAssistantTool,
  listAssistantToolsForContext,
  toGatewayToolDefinitions,
} from "@/lib/assistant/tools/registry";
import type { AssistantToolContext } from "@/lib/assistant/tools/types";
import { summaryProfileToEngine } from "@/lib/compatibility";
import { resolveCompatibility } from "@/lib/compatibility/resolve-compatibility";

let passed = 0;
let failed = 0;
let skipped = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function skip(name: string, reason: string): void {
  skipped += 1;
  console.log(`  ⤳ SKIP ${name} — ${reason}`);
}

async function main(): Promise<void> {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const barcode1 = `99${String(Date.now()).slice(-9)}1`;
  const barcode2 = `99${String(Date.now()).slice(-9)}2`;
  const aliasEan = `98${String(Date.now()).slice(-9)}7`;
  console.log(`[smoke-assistant-tools] runId=${runId}`);

  /* ─────────── Fixtures ─────────── */

  const user = await prisma.user.create({
    data: {
      email: `smoke-tools-${runId}@example.invalid`,
      passwordHash: "smoke-not-a-real-hash",
    },
  });
  await prisma.beautyProfile.create({
    data: {
      userId: user.id,
      skinType: "DRY",
      sensitivity: "HIGH",
      concerns: ["REDNESS"],
      avoidedList: ["FRAGRANCE"],
      goal: "HYDRATION",
      completion: 100,
    },
  });

  // Ингредиенты: reuse существующих по inci; создаём только отсутствующие.
  const INCI = ["Niacinamide", "Parfum", "Glycerin", "Retinol", "Aqua"];
  const existing = await prisma.ingredient.findMany({
    where: { inci: { in: INCI } },
    select: { id: true, inci: true },
  });
  const byInci = new Map(existing.map((i) => [i.inci, i.id]));
  const createdIngredientIds: string[] = [];
  for (const inci of INCI) {
    if (byInci.has(inci)) continue;
    const created = await prisma.ingredient.create({
      data: { inci, displayNameRu: inci, displayNameEn: inci },
    });
    byInci.set(inci, created.id);
    createdIngredientIds.push(created.id);
  }

  const link = (inci: string, position: number) => ({
    position,
    ingredient: { connect: { id: byInci.get(inci)! } },
  });
  const product1 = await prisma.product.create({
    data: {
      barcode: barcode1,
      brand: "SmokeLab",
      name: `Smoke Assistant Cream ${runId}`,
      category: "MOISTURIZER",
      ingredients: {
        create: [link("Aqua", 1), link("Niacinamide", 2), link("Parfum", 3)],
      },
    },
  });
  const product2 = await prisma.product.create({
    data: {
      barcode: barcode2,
      brand: "SmokeLab",
      name: `Smoke Assistant Serum ${runId}`,
      category: "SERUM",
      ingredients: { create: [link("Aqua", 1), link("Glycerin", 2)] },
    },
  });
  const productNoInci = await prisma.product.create({
    data: {
      barcode: `97${String(Date.now()).slice(-9)}3`,
      brand: "SmokeLab",
      name: `Smoke Assistant Mystery ${runId}`,
      category: "OTHER",
    },
  });
  await prisma.productIdentifier.create({
    data: {
      productId: product1.id,
      type: "EAN",
      value: aliasEan,
      source: "manual",
      note: "smoke-assistant-tools fixture",
    },
  });
  await prisma.favorite.create({
    data: { userId: user.id, productId: product1.id },
  });
  await prisma.scanHistory.create({
    data: { userId: user.id, productId: product1.id, matchScore: 42 },
  });

  const userSession: Session = {
    type: "user",
    userId: user.id,
    email: "hidden@example.invalid",
    name: null,
  };
  const guestSession: Session = { type: "guest", guestId: `smoke_guest_${runId}` };
  const guestProfile: SkinProfileDTO = {
    skinType: "oily",
    sensitivity: "none",
    concerns: ["acne"],
    avoidedList: [],
    goal: "clear_skin",
    completion: 80,
  };
  const userCtx: AssistantToolContext = {
    session: userSession,
    guestProfile: null,
    locale: "ru",
  };
  const guestCtx: AssistantToolContext = {
    session: guestSession,
    guestProfile,
    locale: "ru",
  };

  try {
    /* 4. get_user_profile (user). */
    let out = await executeAssistantTool("get_user_profile", {}, userCtx);
    check(
      "4. get_user_profile(user)",
      out.ok &&
        (out.data as { skinType: string }).skinType === "dry" &&
        (out.data as { avoidedList: string[] }).avoidedList.includes("fragrance") &&
        !JSON.stringify(out).includes(user.id) &&
        !JSON.stringify(out).includes("@"),
    );

    /* 5. get_user_profile (guest). */
    out = await executeAssistantTool("get_user_profile", {}, guestCtx);
    check(
      "5. get_user_profile(guest)",
      out.ok && (out.data as { skinType: string }).skinType === "oily",
    );

    /* 6-7. get_product по id и barcode. */
    out = await executeAssistantTool("get_product", { idOrBarcode: product1.id }, userCtx);
    check(
      "6. get_product(id)",
      out.ok &&
        (out.data as { barcode: string }).barcode === barcode1 &&
        (out.data as { hasIngredients: boolean }).hasIngredients === true,
    );
    out = await executeAssistantTool("get_product", { idOrBarcode: barcode2 }, userCtx);
    check(
      "7. get_product(barcode)",
      out.ok && (out.data as { id: string }).id === product2.id,
    );

    /* 8. get_product по alias (ProductIdentifier). */
    out = await executeAssistantTool("get_product", { idOrBarcode: aliasEan }, userCtx);
    check(
      "8. get_product(alias)",
      out.ok && (out.data as { id: string }).id === product1.id,
    );

    /* 9. search_products (Cyrillic-safe raw путь + category-браузинг). */
    out = await executeAssistantTool(
      "search_products",
      { query: `Smoke Assistant Cream ${runId}` },
      guestCtx,
    );
    const searchItems = out.ok
      ? (out.data as { items: Array<{ id: string }> }).items
      : [];
    check(
      "9a. search_products(query)",
      out.ok && searchItems.some((i) => i.id === product1.id),
    );
    out = await executeAssistantTool(
      "search_products",
      { category: "serum", limit: 10 },
      guestCtx,
    );
    check(
      "9b. search_products(category)",
      out.ok &&
        (out.data as { items: Array<{ category: string }> }).items.every(
          (i) => i.category === "SERUM",
        ),
    );

    /* 10. get_product_ingredients — порядок INCI сохранён. */
    out = await executeAssistantTool(
      "get_product_ingredients",
      { idOrBarcode: barcode1 },
      userCtx,
    );
    const inciOrder = out.ok
      ? (out.data as { ingredients: Array<{ inci: string; position: number }> }).ingredients
      : [];
    check(
      "10. get_product_ingredients порядок",
      out.ok &&
        inciOrder.map((i) => i.inci).join(",") === "Aqua,Niacinamide,Parfum" &&
        inciOrder.every((i, idx) => i.position === idx + 1),
    );
    out = await executeAssistantTool(
      "get_product_ingredients",
      { idOrBarcode: productNoInci.id },
      userCtx,
    );
    check(
      "10b. пустой состав → no_ingredients",
      !out.ok && out.error.code === "no_ingredients",
    );

    /* 11. get_compatibility + сверка с прямым engine-вызовом. */
    out = await executeAssistantTool(
      "get_compatibility",
      { idOrBarcode: barcode1 },
      userCtx,
    );
    const direct = await resolveCompatibility({
      barcode: barcode1,
      legacyIngredients: [
        { inci: "Aqua", position: 1 },
        { inci: "Niacinamide", position: 2 },
        { inci: "Parfum", position: 3 },
      ],
      profile: summaryProfileToEngine({
        skinType: "dry",
        sensitivity: "high",
        concerns: ["redness"],
        avoidedList: ["fragrance"],
        goal: "hydration",
      }),
    });
    const compat = out.ok
      ? (out.data as {
          score: number;
          verdict: string;
          warnings: Array<{ kind: string }>;
        })
      : null;
    check(
      "11. get_compatibility == engine",
      out.ok &&
        compat !== null &&
        compat.score === direct.result.score &&
        compat.verdict === direct.result.verdict &&
        compat.score > 0,
      out.ok
        ? `tool=${compat?.score} engine=${direct.result.score}`
        : JSON.stringify(out),
    );
    check(
      "11b. avoided fragrance дал warning",
      compat !== null && compat.warnings.length > 0,
    );
    out = await executeAssistantTool(
      "get_compatibility",
      { idOrBarcode: productNoInci.id },
      userCtx,
    );
    check(
      "11c. без состава → no_ingredients",
      !out.ok && out.error.code === "no_ingredients",
    );
    out = await executeAssistantTool(
      "get_compatibility",
      { idOrBarcode: barcode1 },
      { ...guestCtx, guestProfile: null },
    );
    check(
      "11d. пустой профиль → profile_required",
      !out.ok && out.error.code === "profile_required",
    );

    /* 12. compare_products (2 продукта, порядок входа). */
    out = await executeAssistantTool(
      "compare_products",
      { idsOrBarcodes: [barcode2, barcode1] },
      userCtx,
    );
    const cmp = out.ok
      ? (out.data as {
          items: Array<{ id: string; score: number; topReasons: unknown[] }>;
        }).items
      : [];
    check(
      "12. compare_products порядок и score",
      out.ok &&
        cmp.length === 2 &&
        cmp[0].id === product2.id &&
        cmp[1].id === product1.id &&
        cmp[1].score === direct.result.score &&
        cmp.every((i) => i.topReasons.length <= 3),
    );
    out = await executeAssistantTool(
      "compare_products",
      { idsOrBarcodes: [barcode1, "nonexistent-product-id"] },
      userCtx,
    );
    check(
      "12b. missing продукт → весь вызов not_found",
      !out.ok && out.error.code === "not_found",
    );

    /* 13-14. get_favorites. */
    out = await executeAssistantTool("get_favorites", {}, userCtx);
    check(
      "13. get_favorites",
      out.ok &&
        (out.data as { items: Array<{ id: string }> }).items.some(
          (i) => i.id === product1.id,
        ),
    );
    await prisma.favorite.deleteMany({ where: { userId: user.id } });
    out = await executeAssistantTool("get_favorites", {}, userCtx);
    check(
      "14. пустые favorites → ok, items:[]",
      out.ok && (out.data as { count: number }).count === 0,
    );

    /* 15. get_scan_history. */
    out = await executeAssistantTool(
      "get_scan_history",
      { sinceDays: 7 },
      userCtx,
    );
    const scans = out.ok
      ? (out.data as {
          items: Array<{ matchScore: number; scannedDate: string }>;
        }).items
      : [];
    check(
      "15. get_scan_history (снепшот score, date-only)",
      out.ok &&
        scans.length === 1 &&
        scans[0].matchScore === 42 &&
        /^\d{4}-\d{2}-\d{2}$/.test(scans[0].scannedDate),
    );

    /* 16. get_recommendations (seed-режим); без DM-инфраструктуры — SKIP. */
    out = await executeAssistantTool(
      "get_recommendations",
      { seedProductIdOrBarcode: barcode1, limit: 5 },
      userCtx,
    );
    if (!out.ok && out.error.code === "unavailable") {
      skip(
        "16. get_recommendations",
        "recommendations service недоступен в этой БД (нет dm.*-схемы) — прогнать на dev-БД",
      );
    } else {
      check(
        "16. get_recommendations(seed)",
        out.ok && (out.data as { mode: string }).mode === "seed",
        out.ok ? "" : JSON.stringify(out),
      );
    }

    /* 17. Guest-запрет favorites/history. */
    const favGuest = await executeAssistantTool("get_favorites", {}, guestCtx);
    const histGuest = await executeAssistantTool("get_scan_history", {}, guestCtx);
    check(
      "17. guest → unauthorized (favorites/history)",
      !favGuest.ok &&
        favGuest.error.code === "unauthorized" &&
        !histGuest.ok &&
        histGuest.error.code === "unauthorized",
    );
    check(
      "17b. listAssistantToolsForContext прячет user-only",
      listAssistantToolsForContext(guestCtx).every((t) => t.guestAllowed) &&
        // PR-8: user видит read-tools + mutation tool (save_user_preference).
        listAssistantToolsForContext(userCtx).length >=
          ASSISTANT_READ_TOOLS.length,
    );

    /* 18. Invalid input каждого класса. */
    const invalidCases: Array<[string, unknown]> = [
      ["get_product", {}],                                   // missing required
      ["get_product", { idOrBarcode: "" }],                  // empty string
      ["get_product", { idOrBarcode: "x", extra: 1 }],       // unknown key
      ["search_products", { limit: 99 }],                    // out of range
      ["search_products", { category: "nope" }],             // bad enum
      ["compare_products", { idsOrBarcodes: ["a"] }],        // too few
      ["compare_products", { idsOrBarcodes: ["a", "a"] }],   // duplicates
      ["get_scan_history", { sinceDays: 400 }],              // out of range
      ["get_recommendations", { seedProductIdOrBarcode: 5 }], // wrong type
    ];
    let invalidOk = true;
    for (const [tool, input] of invalidCases) {
      const res = await executeAssistantTool(tool, input, userCtx);
      if (res.ok || res.error.code !== "invalid_input") {
        invalidOk = false;
        console.error(`    invalid-case провален: ${tool} ${JSON.stringify(input)}`);
      }
    }
    check("18. invalid input → invalid_input (9 кейсов)", invalidOk);

    /* 19. Неизвестное имя tool. */
    out = await executeAssistantTool("nonexistent_tool", {}, userCtx);
    check("19. unknown tool → invalid_input", !out.ok && out.error.code === "invalid_input");

    /* 20. Duplicate names защита. */
    let dupThrew = false;
    try {
      buildAssistantToolRegistry([
        ASSISTANT_READ_TOOLS[0],
        ASSISTANT_READ_TOOLS[0],
      ]);
    } catch {
      dupThrew = true;
    }
    check("20. duplicate tool names → throw", dupThrew);

    /* 21. AbortSignal. */
    const aborted = new AbortController();
    aborted.abort();
    out = await executeAssistantTool(
      "get_product",
      { idOrBarcode: barcode1 },
      { ...userCtx, signal: aborted.signal },
    );
    check("21. aborted signal → aborted", !out.ok && out.error.code === "aborted");

    /* 22. Ошибки не содержат userId/anonymousId/email. */
    const errOutcomes = [favGuest, histGuest];
    const serialized = JSON.stringify(errOutcomes);
    check(
      "22. ошибки без ПДн",
      !serialized.includes(user.id) &&
        !serialized.includes(guestSession.guestId) &&
        !serialized.includes("@"),
    );

    /* 23. JSON schemas + конвертация в gateway-формат. */
    const gwTools = toGatewayToolDefinitions(ASSISTANT_READ_TOOLS);
    const schemasOk = ASSISTANT_READ_TOOLS.every((t) => {
      const s = t.inputSchema as {
        type?: string;
        additionalProperties?: boolean;
        properties?: Record<string, unknown>;
      };
      return (
        /^[a-z][a-z0-9_]*$/.test(t.name) &&
        t.description.length > 0 &&
        t.description.length < 300 &&
        s.type === "object" &&
        s.additionalProperties === false &&
        typeof s.properties === "object"
      );
    });
    check(
      "23. schemas корректны и конвертируются",
      schemasOk &&
        gwTools.length === 9 &&
        gwTools.every(
          (t) =>
            typeof t.name === "string" &&
            typeof t.description === "string" &&
            JSON.stringify(t.inputSchema).length < 2000,
        ),
    );
  } finally {
    /* 24. Очистка fixtures. */
    await prisma.scanHistory.deleteMany({ where: { userId: user.id } });
    await prisma.favorite.deleteMany({ where: { userId: user.id } });
    await prisma.product.deleteMany({
      where: { id: { in: [product1.id, product2.id, productNoInci.id] } },
    });
    for (const id of createdIngredientIds) {
      // Только созданные нами и только если не появилось чужих связей.
      await prisma.ingredient.delete({ where: { id } }).catch(() => {});
    }
    await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
  }

  const [prodLeft, ingLeft] = await Promise.all([
    prisma.product.count({ where: { name: { contains: runId } } }),
    prisma.ingredient.count({ where: { id: { in: createdIngredientIds } } }),
  ]);
  check("24. очистка fixtures", prodLeft === 0 && ingLeft === 0);

  console.log(
    `\n[smoke-assistant-tools] passed=${passed} failed=${failed} skipped=${skipped}`,
  );
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    console.error("[smoke-assistant-tools] fatal:", e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
