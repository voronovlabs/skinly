import type {
  AssistantChatContext,
  AssistantIntent,
  AssistantMessageBlock,
  AssistantProductCardBlock,
} from "./types";
import type { AssistantToolContext } from "./tools/types";
import { executeAssistantTool, listAssistantToolsForContext } from "./tools/registry";
import type { AssistantToolTraceEntry } from "./guard/post";
import type { AssistantPromptToolResult } from "./prompts/build";
import { MAX_COMPARE_PRODUCTS } from "./config";
import {
  detectPickCategory,
  PICK_TRACE_NAME,
  pickUnavailablePromptResults,
  runPickPipeline,
} from "./pick";

/**
 * Deterministic prefetch (Assistant PR-6). ⚠️ SERVER-ONLY.
 *
 * Для интентов с заранее известным набором данных tools вызываются ДО
 * основной модели (план §7.1: 80 % сценариев не требуют agent-loop).
 * Ошибки tools (not_found / profile_required / no_ingredients / unavailable)
 * попадают в промт как структурированные данные — модель обязана честно
 * объяснить отсутствие данных. `aborted` прерывает обработку (throw).
 */

export interface AssistantPrefetchResult {
  toolTrace: AssistantToolTraceEntry[];
  promptToolResults: AssistantPromptToolResult[];
  cards: AssistantMessageBlock[];
  /** Allowlist tools для tool-loop (уже с учётом guest-фильтра registry). */
  availableTools: string[];
}

/** Allowlist tools по intent (план PR-6 §6). */
const TOOL_ALLOWLIST: Record<AssistantIntent, string[]> = {
  product_fit: [],
  product_explain: [],
  product_allergens: [],
  product_usage: ["get_product_ingredients"],
  compare: ["get_product", "compare_products"],
  pick: ["search_products", "get_recommendations", "get_product", "get_compatibility"],
  favorites: ["get_favorites", "compare_products", "get_compatibility"],
  history: ["get_scan_history", "get_product"],
  ingredient_info: ["get_product_ingredients", "get_product"],
  education: [],
  combination: ["get_product_ingredients", "get_product"],
  // PR-8: единственный intent с mutation-tool; guest отфильтруется registry.
  memory: ["save_user_preference"],
  routine: ["search_products", "get_recommendations"],
  unknown: [
    "get_user_profile",
    "get_product",
    "search_products",
    "get_product_ingredients",
    "get_compatibility",
    "compare_products",
    "get_favorites",
    "get_scan_history",
    "get_recommendations",
  ],
};

class PrefetchAbortedError extends Error {
  constructor() {
    super("[assistant-prefetch] aborted");
    this.name = "PrefetchAbortedError";
  }
}
export { PrefetchAbortedError };

interface Collector {
  trace: AssistantToolTraceEntry[];
  prompt: AssistantPromptToolResult[];
}

async function call(
  collector: Collector,
  ctx: AssistantToolContext,
  name: string,
  input: unknown,
): Promise<unknown | null> {
  const outcome = await executeAssistantTool(name, input, ctx);
  if (!outcome.ok && outcome.error.code === "aborted") throw new PrefetchAbortedError();
  collector.trace.push({
    name,
    ok: outcome.ok,
    data: outcome.ok ? outcome.data : undefined,
  });
  collector.prompt.push(
    outcome.ok
      ? { name, ok: true, data: outcome.data }
      : { name, ok: false, error: outcome.error },
  );
  return outcome.ok ? outcome.data : null;
}

/* ─────────── Cards (структурно, не из текста LLM) ─────────── */

function productCard(data: unknown): AssistantProductCardBlock | null {
  const d = data as {
    id?: unknown;
    barcode?: unknown;
    name?: unknown;
    brand?: unknown;
    imageUrl?: unknown;
  } | null;
  if (!d || typeof d.id !== "string" || typeof d.name !== "string") return null;
  return {
    type: "product_card",
    productId: d.id,
    barcode: typeof d.barcode === "string" ? d.barcode : null,
    name: d.name,
    brand: typeof d.brand === "string" ? d.brand : null,
    imageUrl: typeof d.imageUrl === "string" ? d.imageUrl : null,
  };
}

function dedupeCards(cards: AssistantMessageBlock[]): AssistantMessageBlock[] {
  const seen = new Set<string>();
  return cards.filter((c) => {
    if (c.type !== "product_card") return true;
    if (seen.has(c.productId)) return false;
    seen.add(c.productId);
    return true;
  });
}

/* ─────────── Pipelines ─────────── */

export async function runAssistantPrefetch(
  intent: AssistantIntent,
  chatContext: AssistantChatContext | undefined,
  toolCtx: AssistantToolContext,
  /** Текст пользователя: детерминированное определение категории для pick. */
  userText?: string,
): Promise<AssistantPrefetchResult> {
  const collector: Collector = { trace: [], prompt: [] };
  const cards: AssistantMessageBlock[] = [];
  const productId = chatContext?.productId;
  /** pick-pipeline отработал с непустым пулом → tool-loop не нужен. */
  let deterministicPick = false;

  const compatCard = (
    product: unknown,
    compat: unknown,
  ): void => {
    const card = productCard(product);
    if (!card) return;
    const c = compat as { score?: unknown; verdict?: unknown } | null;
    if (c && typeof c.score === "number" && typeof c.verdict === "string") {
      card.compatibility = { score: c.score, verdict: c.verdict };
    }
    cards.push(card);
  };

  switch (intent) {
    case "product_fit":
    case "product_explain":
    case "product_allergens": {
      if (!productId) break;
      const [product] = await Promise.all([
        call(collector, toolCtx, "get_product", { idOrBarcode: productId }),
        call(collector, toolCtx, "get_user_profile", {}),
      ]);
      // compatibility — главный результат; ingredients — вспомогательный.
      const [compat] = await Promise.all([
        call(collector, toolCtx, "get_compatibility", { idOrBarcode: productId }),
        call(collector, toolCtx, "get_product_ingredients", { idOrBarcode: productId }),
      ]);
      compatCard(product, compat);
      break;
    }
    case "product_usage": {
      if (!productId) break;
      const [product] = await Promise.all([
        call(collector, toolCtx, "get_product", { idOrBarcode: productId }),
        call(collector, toolCtx, "get_product_ingredients", { idOrBarcode: productId }),
      ]);
      compatCard(product, null);
      break;
    }
    case "compare": {
      const ids = (chatContext?.compareProductIds ?? []).slice(0, MAX_COMPARE_PRODUCTS);
      if (ids.length >= 2) {
        const data = await call(collector, toolCtx, "compare_products", {
          idsOrBarcodes: ids,
        });
        const items = (data as { items?: unknown[] } | null)?.items;
        if (Array.isArray(items)) {
          for (const item of items) {
            compatCard(item, item);
          }
        }
      }
      break;
    }
    case "favorites": {
      await call(collector, toolCtx, "get_favorites", {});
      break;
    }
    case "history": {
      await call(collector, toolCtx, "get_scan_history", {});
      break;
    }
    case "pick": {
      await call(collector, toolCtx, "get_user_profile", {});
      // Deterministic candidate pool: категорию определяет словарь (не LLM),
      // пул строит каталожный слой, ранжирует compatibility engine. LLM
      // получает готовых финалистов + coverage и только объясняет выбор.
      const category = userText ? detectPickCategory(userText) : null;
      if (category) {
        try {
          const pick = await runPickPipeline(toolCtx, category);
          collector.trace.push(pick.trace);
          collector.prompt.push(...pick.promptResults);
          cards.push(...pick.cards);
          deterministicPick = pick.data.poolSize > 0;
          // Диагностика recommendation flow (ASSISTANT_TIMING=1; без ПДн).
          toolCtx.timer?.note(
            `pick category=${category} candidates=${pick.data.poolSize} ` +
              `compatible=${pick.data.compatibilityChecked} good=${pick.data.goodOrBetter} ` +
              `shown=${pick.data.shown.length} complete=${pick.data.poolComplete} ` +
              `coverage=${pick.data.coverage}`,
          );
        } catch {
          if (toolCtx.signal?.aborted) throw new PrefetchAbortedError();
          // Pipeline упал → LLM tools-fallback, но с явным запретом вывода
          // «товаров нет» (каталог не был проверен).
          collector.trace.push({ name: PICK_TRACE_NAME, ok: false });
          collector.prompt.push(...pickUnavailablePromptResults());
          toolCtx.timer?.note(`pick category=${category} pipeline=unavailable`);
        }
      } else {
        // Категория из текста не распознана: остаётся tools-путь, но модель
        // предупреждена, что search — частичная выборка каталога.
        collector.prompt.push({
          name: "candidate_coverage",
          ok: true,
          data: {
            note:
              "Any search_products result is a PARTIAL view of the catalog, not the full assortment. " +
              "Prefer search_products with a category filter over free-text queries when picking products. " +
              "NEVER claim that no suitable products exist based on a search; say which checked options did not fit and offer to look further.",
          },
        });
      }
      break;
    }
    case "combination": {
      // Interaction engine отсутствует (Phase 10.4) — только составы для
      // образовательного ответа; вердикты «безопасно сочетать» запрещены
      // системным промтом + отдельной data-заметкой.
      const ids = (chatContext?.compareProductIds ?? []).slice(0, MAX_COMPARE_PRODUCTS);
      for (const id of ids) {
        await call(collector, toolCtx, "get_product_ingredients", { idOrBarcode: id });
      }
      collector.prompt.push({
        name: "combination_notice",
        ok: true,
        data: {
          note: "Skinly has NO ingredient-interaction engine yet. Give only general educational information about combining actives; never claim products are definitely compatible or safe together.",
        },
      });
      break;
    }
    case "routine": {
      collector.prompt.push({
        name: "routine_notice",
        ok: true,
        data: {
          note: "Building a full skincare routine is not supported yet. Explain this honestly and offer to pick products for one category instead.",
        },
      });
      break;
    }
    case "memory": {
      collector.prompt.push({
        name: "memory_notice",
        ok: true,
        data:
          toolCtx.session.type === "user"
            ? {
                note:
                  "The user asked to remember something. If (and ONLY if) the message states one specific fact explicitly, call save_user_preference with it. " +
                  "Never invent or infer facts from earlier conversation. The fact is saved ONLY after the user confirms the card — say it is prepared and needs confirmation, never that it is saved. " +
                  "If the request is vague (e.g. just 'remember this'), do NOT call the tool — ask what exactly to remember.",
              }
            : {
                note:
                  "Memory is available to signed-in users only. Honestly say that saving preferences requires an account; do not promise to remember anything.",
              },
      });
      break;
    }
    default:
      break; // ingredient_info / education / unknown — без prefetch
  }

  // Allowlist для tool-loop: intent-таблица ∩ доступные сессии tools.
  // Детерминированный pick с непустым пулом: tools модели не нужны — выбор
  // уже сделан, LLM только объясняет (никакого повторного поиска).
  const sessionToolNames = new Set(
    listAssistantToolsForContext(toolCtx).map((t) => t.name),
  );
  const availableTools = deterministicPick
    ? []
    : TOOL_ALLOWLIST[intent].filter((t) => sessionToolNames.has(t));

  return {
    toolTrace: collector.trace,
    promptToolResults: collector.prompt,
    cards: dedupeCards(cards),
    availableTools,
  };
}
