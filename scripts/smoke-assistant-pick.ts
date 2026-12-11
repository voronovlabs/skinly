/**
 * Smoke deterministic pick-pipeline (intent `pick`).
 *
 * Полностью OFFLINE: listProducts / profile / compatibility подменяются DI,
 * Postgres и LLM не нужны. Проверяет regression-кейсы TestFlight-дефекта
 * «Посоветуй сыворотку → 2 случайных товара + ложное "подходящих нет"».
 *
 * Запуск: npm run smoke:assistant-pick
 */

import type { AssistantToolContext } from "@/lib/assistant/tools/types";
import type { SkinProfileDTO } from "@/lib/api/mappers";
import type { ProductListItem, ProductListPage } from "@/lib/db/repositories/product";
import {
  detectPickCategory,
  pickUnavailablePromptResults,
  runPickPipeline,
  PICK_TRACE_NAME,
  type PickPipelineDeps,
} from "@/lib/assistant/pick";
import { PICK_POOL_SIZE, PICK_SHOWN_COUNT } from "@/lib/assistant/config";
import { postGuardAssistantResponse } from "@/lib/assistant/guard/post";
import { buildTraceCards, mergeProductCards } from "@/lib/assistant/orchestrator";
import { classifyAssistantMessage } from "@/lib/assistant/intents";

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

/* ─────────── Fixtures ─────────── */

const ctx: AssistantToolContext = {
  session: { type: "user", userId: "u-smoke" } as AssistantToolContext["session"],
  guestProfile: null,
  locale: "ru",
};

const profile: SkinProfileDTO = {
  skinType: "dry",
  sensitivity: "high",
  concerns: ["redness"],
  avoidedList: ["fragrance"],
  goal: "hydration",
  completion: 100,
} as unknown as SkinProfileDTO;

function item(id: number): ProductListItem {
  return {
    id: `prod-${id}`,
    barcode: `460000000${String(id).padStart(4, "0")}`,
    brand: `Brand${id}`,
    name: `Serum ${String(id).padStart(2, "0")}`,
    category: "SERUM",
    emoji: null,
    imageUrl: `https://img/${id}.jpg`,
  };
}

function page(items: ProductListItem[], hasMore: boolean): ProductListPage {
  return { items, nextCursor: hasMore ? "cursor-next" : null, total: items.length };
}

/** score по id: детерминированная псевдо-«engine»-функция для smoke. */
function fakeDeps(args: {
  items: ProductListItem[];
  hasMore: boolean;
  profile: SkinProfileDTO | null;
  scoreFor?: (id: string) => { score: number; verdict: string; lowConfidence: boolean };
  compatCalls?: string[];
}): PickPipelineDeps {
  return {
    listProductsFn: async () => page(args.items, args.hasMore),
    resolveProfileFn: async () => args.profile,
    compatFn: async (product) => {
      args.compatCalls?.push(product.id);
      const s = args.scoreFor?.(product.id) ?? {
        score: 70,
        verdict: "mixed",
        lowConfidence: false,
      };
      return {
        score: s.score,
        verdict: s.verdict,
        lowConfidence: s.lowConfidence,
        source: "dm" as const,
        reasons: [],
        positives: [],
        warnings: [],
      };
    },
  };
}

async function main(): Promise<void> {
  console.log("[smoke-assistant-pick]");

  /* 1. Категория определяется детерминированно (не LLM) */
  check(
    "1. detectPickCategory: базовые запросы",
    detectPickCategory("Посоветуй сыворотку") === "SERUM" &&
      detectPickCategory("Подбери крем") === "MOISTURIZER" &&
      detectPickCategory("Что мне взять для увлажнения?") === "MOISTURIZER" &&
      detectPickCategory("нужен санскрин на лето") === "SUNSCREEN" &&
      detectPickCategory("посоветуй крем для глаз") === "EYE_CREAM" &&
      detectPickCategory("привет, как дела") === null,
  );

  /* 2. Пул не ограничивается 1-2 случайными результатами поиска */
  const bigPool = Array.from({ length: PICK_POOL_SIZE }, (_, i) => item(i + 1));
  const compatCalls: string[] = [];
  const r2 = await runPickPipeline(
    ctx,
    "SERUM",
    fakeDeps({
      items: bigPool,
      hasMore: true,
      profile,
      compatCalls,
      scoreFor: (id) => ({
        score: 20 + (Number(id.split("-")[1]) % 70),
        verdict: "mixed",
        lowConfidence: false,
      }),
    }),
  );
  check(
    `2. весь пул (${PICK_POOL_SIZE}) проверяется совместимостью, не 2 результата`,
    r2.data.poolSize === PICK_POOL_SIZE &&
      compatCalls.length === PICK_POOL_SIZE &&
      r2.data.compatibilityChecked === PICK_POOL_SIZE,
  );

  /* 3. score каждого рекомендуемого товара равен engine-результату */
  const engineScore = (id: string): number => 20 + (Number(id.split("-")[1]) % 70);
  check(
    "3. score shown == compatibility engine (без пересчёта)",
    r2.data.shown.every((s) => s.score === engineScore(s.productId)),
  );

  /* 4. risky не выбирается выше явно более совместимого */
  const r4 = await runPickPipeline(
    ctx,
    "SERUM",
    fakeDeps({
      items: [item(1), item(2), item(3)],
      hasMore: false,
      profile,
      scoreFor: (id) =>
        id === "prod-1"
          ? { score: 25, verdict: "risky", lowConfidence: false }
          : id === "prod-2"
            ? { score: 84, verdict: "good", lowConfidence: false }
            : { score: 79, verdict: "good", lowConfidence: false },
    }),
  );
  check(
    "4. risky (25) не выше совместимых (84, 79); порядок по score движка",
    r4.data.shown.map((s) => s.productId).join(",") === "prod-2,prod-3,prod-1" &&
      r4.data.goodOrBetter === 2,
  );

  /* 5. lowConfidence (нераспознанный состав) не обгоняет уверенные оценки */
  const r5 = await runPickPipeline(
    ctx,
    "SERUM",
    fakeDeps({
      items: [item(1), item(2)],
      hasMore: false,
      profile,
      scoreFor: (id) =>
        id === "prod-1"
          ? { score: 90, verdict: "excellent", lowConfidence: true }
          : { score: 70, verdict: "mixed", lowConfidence: false },
    }),
  );
  check(
    "5. lowConfidence 90 ранжируется ниже уверенного 70 (зеркало reco-гейта)",
    r5.data.shown[0].productId === "prod-2" && r5.data.goodOrBetter === 0,
  );

  /* 6. coverage: нельзя заявлять «ничего нет» при неполном пуле */
  const partialNote = String(
    (r2.promptResults.find((p) => p.name === "candidate_coverage")?.data as { note?: string })
      ?.note ?? "",
  );
  check(
    "6. partial pool → coverage=partial_pool + запрет «ничего не подходит»",
    r2.data.coverage === "partial_pool" &&
      !r2.data.poolComplete &&
      partialNote.includes("NEVER claim"),
  );
  check(
    "6b. полный пул → full_pool_checked (честное «нет подходящих» разрешено)",
    r4.data.coverage === "full_pool_checked" && r4.data.poolComplete,
  );

  /* 7. пустой пул и пустой профиль — отдельные coverage-состояния */
  const r7empty = await runPickPipeline(
    ctx,
    "SERUM",
    fakeDeps({ items: [], hasMore: false, profile }),
  );
  const r7noProfile = await runPickPipeline(
    ctx,
    "SERUM",
    fakeDeps({ items: [item(1), item(2)], hasMore: false, profile: null }),
  );
  check(
    "7. no_candidates / profile_missing различаются",
    r7empty.data.coverage === "no_candidates" &&
      r7noProfile.data.coverage === "profile_missing" &&
      r7noProfile.data.shown.every((s) => s.score === null),
  );

  /* 8. недоступный recommendation-механизм ≠ «товаров нет» */
  const unavailable = pickUnavailablePromptResults();
  const unavailableNote = String(
    (unavailable.find((p) => p.name === "candidate_coverage")?.data as { note?: string })?.note ??
      "",
  );
  check(
    "8. pipeline unavailable → явный запрет вывода об отсутствии товаров",
    unavailable.some((p) => p.name === PICK_TRACE_NAME && p.ok === false) &&
      unavailableNote.includes("NEVER conclude"),
  );

  /* 9. каждый рекомендованный товар: настоящий productId + product_card */
  check(
    "9. product_card для каждого shown; productId из tool result, не из текста",
    r4.cards.length === Math.min(PICK_SHOWN_COUNT, 3) &&
      r4.cards.every(
        (c, i) =>
          c.type === "product_card" &&
          c.productId === r4.data.shown[i].productId &&
          c.productId.startsWith("prod-") &&
          c.compatibility?.score === r4.data.shown[i].score,
      ),
  );

  /* 10. post-guard принимает score из pick_products и режет выдуманные */
  const trace = [r4.trace];
  const okVerdict = postGuardAssistantResponse({
    text: "Лучший вариант: совместимость 84 из 100. Второй: 79/100.",
    intent: "pick",
    risk: "R0",
    toolTrace: trace,
  });
  const badVerdict = postGuardAssistantResponse({
    text: "Отличный вариант, совместимость 97 из 100.",
    intent: "pick",
    risk: "R0",
    toolTrace: trace,
  });
  const noTrace = postGuardAssistantResponse({
    text: "Совместимость 84 из 100.",
    intent: "pick",
    risk: "R0",
    toolTrace: [],
  });
  check(
    "10. post-guard: engine-score проходят, выдуманные блокируются",
    okVerdict.ok &&
      !badVerdict.ok &&
      badVerdict.code === "score_mismatch" &&
      !noTrace.ok &&
      noTrace.code === "unsupported_score",
  );

  /* 11. Карточки из tool-loop trace: только structured данные */
  const loopTrace = [
    {
      name: "get_product",
      ok: true,
      data: { id: "p-x", barcode: "460", name: "Крем X", brand: "B", imageUrl: null },
    },
    {
      name: "get_compatibility",
      ok: true,
      data: { product: { id: "p-x", name: "Крем X", brand: "B" }, score: 66, verdict: "mixed" },
    },
    {
      name: "search_products",
      ok: true,
      data: {
        items: [
          { id: "p-x", barcode: "460", name: "Крем X", brand: "B", imageUrl: null },
          { id: "p-unchecked", barcode: "461", name: "Крем Y", brand: "B", imageUrl: null },
        ],
      },
    },
    {
      name: "get_recommendations",
      ok: true,
      data: {
        items: [
          { productId: "p-reco", barcode: "462", name: "Сыворотка R", brand: "R", imageUrl: null },
          { productId: null, barcode: "463", name: "Вне каталога", brand: "R", imageUrl: null },
        ],
      },
    },
  ];
  const traceCards = buildTraceCards(loopTrace);
  check(
    "11. trace cards: get_product+compat, reco с productId; search без compat и null-id пропущены",
    traceCards.some((c) => c.productId === "p-x" && c.compatibility?.score === 66) &&
      traceCards.some((c) => c.productId === "p-reco") &&
      !traceCards.some((c) => c.productId === "p-unchecked") &&
      traceCards.every((c) => c.productId && c.productId !== "null"),
  );

  /* 12. merge: prefetch первыми, dedupe, cap */
  const merged = mergeProductCards(r4.cards, traceCards);
  const ids = merged
    .filter((c) => c.type === "product_card")
    .map((c) => (c as { productId: string }).productId);
  check(
    "12. merge: dedupe по productId и cap 4",
    new Set(ids).size === ids.length && ids.length <= 4 && ids[0] === "prod-2",
  );

  /* 13. Стартовые подсказки мобильного чата → поддержанный pick-сценарий.
   * Классификатор-DI бросает: intent обязан определиться HEURISTIC'ой,
   * без small-модели; категория — детерминированным словарём. */
  const throwingClassifier = async (): Promise<never> => {
    throw new Error("classifier must not be called for start prompts");
  };
  const startPrompts: Array<[string, string]> = [
    ["Подбери увлажняющий крем", "MOISTURIZER"],
    ["Подбери сыворотку", "SERUM"],
    ["Подбери очищающее средство", "CLEANSER"],
  ];
  let promptsOk = true;
  for (const [label, expectedCategory] of startPrompts) {
    const cls = await classifyAssistantMessage({ text: label }, throwingClassifier);
    if (
      cls.intent !== "pick" ||
      cls.source !== "heuristic" ||
      detectPickCategory(label) !== expectedCategory
    ) {
      promptsOk = false;
      console.error(
        `    prompt "${label}": intent=${cls.intent} source=${cls.source} category=${detectPickCategory(label)}`,
      );
    }
  }
  check(
    "13. каждая стартовая «Подбери …» → heuristic pick + категория pipeline",
    promptsOk,
  );
  const ingredientPrompt = await classifyAssistantMessage(
    { text: "Что такое ниацинамид и кому он подходит?" },
    throwingClassifier,
  );
  check(
    "13b. каталожная подсказка про ниацинамид → heuristic ingredient_info",
    ingredientPrompt.intent === "ingredient_info" &&
      ingredientPrompt.source === "heuristic",
  );

  console.log(`\n[smoke-assistant-pick] passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

void main();
