import { listProducts } from "@/lib/db/repositories/product";
import type { ProductListItem } from "@/lib/db/repositories/product";
import type { SkinProfileDTO } from "@/lib/api/mappers";
import type { AssistantProductCardBlock } from "./types";
import type { AssistantToolContext } from "./tools/types";
import type { AssistantToolTraceEntry } from "./guard/post";
import type { AssistantPromptToolResult } from "./prompts/build";
import {
  evaluateCompatibilityForAssistant,
  isProfileUsable,
  resolveProfileForContext,
} from "./tools/shared/compatibility";
import {
  PICK_COMPAT_CONCURRENCY,
  PICK_POOL_SIZE,
  PICK_SHOWN_COUNT,
} from "./config";

/**
 * Deterministic pick-pipeline (intent `pick`). ⚠️ SERVER-ONLY.
 *
 * Кандидатов выбирает НЕ LLM: пул строится существующим каталожным слоем
 * (listProducts с category-фильтром — тот же путь, что GET /api/v1/products),
 * персональная совместимость считается существующим engine-путём
 * (evaluateCompatibilityForAssistant → resolveCompatibility) для ВСЕГО пула,
 * финалисты выбираются сортировкой по score движка. Никакой собственной
 * формулы ranking'а: единственный ключ сортировки — score compatibility
 * engine (tie-break — имя, для детерминизма).
 *
 * Почему НЕ getRecommendations: его profile-режим работает поверх DM-витрины,
 * таксономия которой грубая («Лицо»/«Тело»/«Волосы»/…) и не различает
 * категории уровня «сыворотка» — category-фильтр там физически не к чему
 * применить. Seed-режим («найди похожее») остаётся за get_recommendations.
 *
 * Coverage-контракт: в structured data всегда явно сказано, какая часть
 * каталога проверена (poolComplete/checked), чтобы модель не делала вывод
 * «подходящего нет» по частичной выборке.
 */

export const PICK_TRACE_NAME = "pick_products";

/* ─────────── Category detection (deterministic, без LLM) ─────────── */

/**
 * Порядок важен: более специфичные паттерны раньше (солнцезащитный крем —
 * SUNSCREEN, крем для глаз — EYE_CREAM, и только потом «крем» — MOISTURIZER).
 * Значения — ProductCategory каталога (контракт search_products/listProducts).
 */
const CATEGORY_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/spf|спф|солнцезащит|санскрин|sunscreen|от солнца/, "SUNSCREEN"],
  [/крем[а-я]* (для|вокруг|под) глаз|глаз[а-я]* крем|патч|eye cream/, "EYE_CREAM"],
  [/сыворот|serum/, "SERUM"],
  [/тоник|toner/, "TONER"],
  [/эссенц|essence/, "ESSENCE"],
  [/умыван|очищен[а-я]* (лица|кожи)|очищающ|пенк[а-я]* для|мицелляр|cleanser/, "CLEANSER"],
  [/пилинг|эксфол|скраб|exfoli/, "EXFOLIANT"],
  [/маск[аиу]|mask/, "MASK"],
  [/мист|спрей для лица|mist/, "MIST"],
  [/бальзам[а-я]* для губ|для губ|lip balm|lip care/, "LIP_CARE"],
  [/масл[оа]|face oil/, "OIL"],
  [/крем|увлажн|moisturi[sz]/, "MOISTURIZER"],
];

/** null → категория из текста не распознана (останется LLM tools-путь). */
export function detectPickCategory(text: string): string | null {
  const norm = text.toLowerCase();
  for (const [pattern, category] of CATEGORY_PATTERNS) {
    if (pattern.test(norm)) return category;
  }
  return null;
}

/* ─────────── Pipeline ─────────── */

export type PickCoverage =
  | "full_pool_checked" // проверен весь пул категории (poolComplete)
  | "partial_pool" // проверена только часть каталога категории
  | "no_candidates" // в категории ничего не нашлось
  | "profile_missing"; // пул есть, но без профиля нет персональных score

export interface PickShownItem {
  productId: string;
  name: string;
  brand: string;
  /** score/verdict — ТОЛЬКО из compatibility engine; null = не считался. */
  score: number | null;
  verdict: string | null;
}

export interface PickPipelineData {
  category: string;
  selection: "deterministic_catalog_pool_ranked_by_compatibility_engine";
  poolSize: number;
  /** true → пул покрывает ВСЮ категорию каталога (hasMore=false). */
  poolComplete: boolean;
  profileUsed: boolean;
  compatibilityChecked: number;
  /** Кандидаты с verdict good/excellent от engine. */
  goodOrBetter: number;
  coverage: PickCoverage;
  shown: PickShownItem[];
}

export interface PickPipelineResult {
  trace: AssistantToolTraceEntry;
  promptResults: AssistantPromptToolResult[];
  cards: AssistantProductCardBlock[];
  data: PickPipelineData;
}

/** DI для smoke-тестов (offline, без Postgres/engine). */
export interface PickPipelineDeps {
  listProductsFn?: typeof listProducts;
  resolveProfileFn?: typeof resolveProfileForContext;
  compatFn?: typeof evaluateCompatibilityForAssistant;
}

interface RankedCandidate {
  item: ProductListItem;
  score: number | null;
  verdict: string | null;
  /** Engine lowConfidence: состав почти не распознан, score «приблизителен». */
  lowConfidence: boolean;
}

/** Ограниченная параллельность engine-вызовов (пул до PICK_POOL_SIZE). */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next;
      next += 1;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Coverage-нота для модели: как честно формулировать ответ. */
function coverageNote(data: PickPipelineData): string {
  const base =
    "The shown candidates were selected DETERMINISTICALLY by Skinly (catalog category pool ranked by the compatibility engine). " +
    "Present the shown products in this order with their exact scores; do not re-rank, drop or add products.";
  switch (data.coverage) {
    case "full_pool_checked":
      return (
        base +
        ` The ENTIRE "${data.category}" category (${data.compatibilityChecked} products) was checked. ` +
        (data.goodOrBetter === 0
          ? "Nothing scored well; you may honestly say no product in this category fits well and explain why using the scores."
          : "Recommend the best options confidently.")
      );
    case "partial_pool":
      return (
        base +
        ` Only the first ${data.poolSize} products of this category were checked, NOT the whole catalog. ` +
        "NEVER claim that no suitable products exist. If scores are low, say these checked options fit poorly and offer to look further."
      );
    case "profile_missing":
      return (
        base +
        " The skin profile is empty, so there are no personal scores. Present the options neutrally, " +
        "never claim they suit the user personally, and suggest filling in the skin profile for a personal match."
      );
    case "no_candidates":
      return (
        `No products were found in the "${data.category}" category of the catalog. ` +
        "Say so honestly; offer to scan a product or pick another category. Do not invent products."
      );
  }
}

export async function runPickPipeline(
  ctx: AssistantToolContext,
  category: string,
  deps: PickPipelineDeps = {},
): Promise<PickPipelineResult> {
  const listFn = deps.listProductsFn ?? listProducts;
  const profileFn = deps.resolveProfileFn ?? resolveProfileForContext;
  const compatFn = deps.compatFn ?? evaluateCompatibilityForAssistant;

  const [page, profile] = await Promise.all([
    listFn({ category, limit: PICK_POOL_SIZE }),
    profileFn(ctx),
  ]);
  const pool = page.items;
  const poolComplete = page.nextCursor === null;
  const profileUsed = isProfileUsable(profile);

  // ── Персональная совместимость для ВСЕГО пула (существующий engine-путь).
  let ranked: RankedCandidate[];
  if (profileUsed && pool.length > 0) {
    ranked = await mapWithConcurrency(pool, PICK_COMPAT_CONCURRENCY, async (item) => {
      try {
        const compat = await compatFn(
          {
            id: item.id,
            barcode: item.barcode,
            name: item.name,
            brand: item.brand,
            category: item.category,
            imageUrl: item.imageUrl,
            hasIngredients: true, // нет состава → engine вернёт lowConfidence
          },
          profile as SkinProfileDTO,
          ctx.locale,
        );
        return {
          item,
          score: compat.score,
          verdict: compat.verdict,
          lowConfidence: compat.lowConfidence,
        };
      } catch {
        // Продукт без состава/данных: не выбрасываем пул, просто без score.
        return { item, score: null, verdict: null, lowConfidence: true };
      }
    });
  } else {
    ranked = pool.map((item) => ({
      item,
      score: null,
      verdict: null,
      lowConfidence: true,
    }));
  }

  // ── Детерминированный выбор: score движка ↓ (единственный ключ ранга).
  // lowConfidence (состав не распознан → score приближен к baseline) идёт
  // ПОСЛЕ уверенно оценённых — зеркало гейта recognized_ratio >= 0.3
  // recommendation-сервиса, а не новая формула. Tie-break — имя (детерминизм).
  ranked.sort((a, b) => {
    const confA = a.score !== null && !a.lowConfidence;
    const confB = b.score !== null && !b.lowConfidence;
    if (confA !== confB) return confA ? -1 : 1;
    if (a.score !== b.score) return (b.score ?? -1) - (a.score ?? -1);
    return a.item.name.localeCompare(b.item.name, "ru");
  });
  const shown = ranked.slice(0, PICK_SHOWN_COUNT);

  const compatibilityChecked = ranked.filter((r) => r.score !== null).length;
  const goodOrBetter = ranked.filter(
    (r) =>
      !r.lowConfidence && (r.verdict === "good" || r.verdict === "excellent"),
  ).length;

  const coverage: PickCoverage =
    pool.length === 0
      ? "no_candidates"
      : !profileUsed
        ? "profile_missing"
        : poolComplete
          ? "full_pool_checked"
          : "partial_pool";

  const data: PickPipelineData = {
    category,
    selection: "deterministic_catalog_pool_ranked_by_compatibility_engine",
    poolSize: pool.length,
    poolComplete,
    profileUsed,
    compatibilityChecked,
    goodOrBetter,
    coverage,
    shown: shown.map((r) => ({
      productId: r.item.id,
      name: r.item.name,
      brand: r.item.brand,
      score: r.score,
      verdict: r.verdict,
    })),
  };

  // ── Structured product_card: productId ТОЛЬКО из каталожного tool result.
  const cards: AssistantProductCardBlock[] = shown.map((r) => {
    const card: AssistantProductCardBlock = {
      type: "product_card",
      productId: r.item.id,
      barcode: r.item.barcode,
      name: r.item.name,
      brand: r.item.brand,
      imageUrl: r.item.imageUrl,
    };
    if (r.score !== null && r.verdict !== null) {
      card.compatibility = { score: r.score, verdict: r.verdict };
    }
    return card;
  });

  return {
    trace: { name: PICK_TRACE_NAME, ok: true, data },
    promptResults: [
      { name: PICK_TRACE_NAME, ok: true, data },
      { name: "candidate_coverage", ok: true, data: { note: coverageNote(data) } },
    ],
    cards,
    data,
  };
}

/** Prompt-нота при падении pipeline: запрет ложного «товаров нет». */
export function pickUnavailablePromptResults(): AssistantPromptToolResult[] {
  return [
    {
      name: PICK_TRACE_NAME,
      ok: false,
      error: {
        code: "unavailable",
        message: "Deterministic product selection is temporarily unavailable.",
      },
    },
    {
      name: "candidate_coverage",
      ok: true,
      data: {
        note:
          "The recommendation pipeline is unavailable right now. You may use the allowed tools to look up products, " +
          "but NEVER conclude that no suitable products exist: the catalog was not checked. If tools fail too, say honestly that selection is temporarily unavailable.",
      },
    },
  ];
}
