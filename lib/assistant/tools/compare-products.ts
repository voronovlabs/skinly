import { resolveCompatibilityBatch } from "@/lib/compatibility/resolve-compatibility";
import { summaryProfileToEngine } from "@/lib/compatibility";
import { formatRuleHits } from "@/lib/compatibility/format-reasons";
import { MAX_COMPARE_PRODUCTS } from "../config";
import { defineAssistantTool, toolError, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  normalizeProductIdentifier,
  requireObject,
  requireStringArray,
} from "./validation";
import {
  loadProductIngredients,
  resolveAssistantProduct,
  type AssistantProductCore,
} from "./shared/product";
import {
  dtoToSummary,
  isProfileUsable,
  resolveProfileForContext,
} from "./shared/compatibility";

/**
 * compare_products — сравнение 2..3 продуктов (Assistant PR-4).
 * Использует существующий batch-путь resolveCompatibilityBatch (один DM-запрос
 * на весь набор, без N+1). Победителя НЕ выбирает, recommendation-текст НЕ
 * пишет, порядок результата = порядку входа.
 *
 * Контракт missing-продуктов: если хотя бы один продукт не найден — ВЕСЬ
 * вызов возвращает not_found (меньше неоднозначности для модели, чем
 * частичный результат).
 */

const MAX_TOP_REASONS = 3;

interface CompareProductsInput {
  idsOrBarcodes: string[];
}

export interface CompareProductsOutput {
  items: Array<{
    id: string;
    name: string;
    brand: string | null;
    score: number;
    verdict: string;
    lowConfidence: boolean;
    topReasons: Array<{ key: string; text: string; kind: string }>;
  }>;
}

export const compareProductsTool = defineAssistantTool<
  CompareProductsInput,
  CompareProductsOutput
>({
  name: "compare_products",
  description:
    "Compare 2-3 products against the current user's skin profile using Skinly's engine. Returns per-product score, verdict and top reasons in input order. Does not pick a winner.",
  inputSchema: {
    type: "object",
    properties: {
      idsOrBarcodes: {
        type: "array",
        description: "Product catalog ids or EAN barcodes (2-3 unique items)",
        items: { type: "string", minLength: 1, maxLength: 64 },
        minItems: 2,
        maxItems: MAX_COMPARE_PRODUCTS,
        uniqueItems: true,
      },
    },
    required: ["idsOrBarcodes"],
    additionalProperties: false,
  },
  guestAllowed: true,
  validateInput(input) {
    const obj = requireObject(input);
    assertNoUnknownKeys(obj, ["idsOrBarcodes"]);
    const raw = requireStringArray(obj, "idsOrBarcodes", {
      minItems: 2,
      maxItems: MAX_COMPARE_PRODUCTS,
      itemMaxLen: 64,
    });
    return { idsOrBarcodes: raw.map(normalizeProductIdentifier) };
  },
  async execute(ctx, input) {
    const profile = await resolveProfileForContext(ctx);
    if (!isProfileUsable(profile)) {
      return toolError(
        "profile_required",
        "Skin profile is empty — products cannot be compared for this user.",
      );
    }

    const products: AssistantProductCore[] = [];
    for (const idOrBarcode of input.idsOrBarcodes) {
      const product = await resolveAssistantProduct(idOrBarcode);
      if (!product) {
        return toolError(
          "not_found",
          "One of the products was not found in the catalog — the whole comparison was cancelled.",
        );
      }
      if (!product.hasIngredients) {
        return toolError(
          "no_ingredients",
          `Ingredient list is unknown for "${product.name}" — comparison would not be honest.`,
        );
      }
      products.push(product);
    }

    const engineProfile = summaryProfileToEngine(dtoToSummary(profile));
    const items = await Promise.all(
      products.map(async (p) => ({
        barcode: p.barcode,
        legacyIngredients: (await loadProductIngredients(p.id)).map((i) => ({
          inci: i.inci,
          position: i.position,
        })),
      })),
    );
    const results = await resolveCompatibilityBatch(engineProfile, items);

    return toolOk({
      items: results.map((r, idx) => ({
        id: products[idx].id,
        name: products[idx].name,
        brand: products[idx].brand,
        score: r.result.score,
        verdict: r.result.verdict,
        lowConfidence: r.result.lowConfidence,
        // topReasons — ПЕРВЫЕ реальные отформатированные причины engine,
        // максимум 3; никакой своей приоритизации.
        topReasons: formatRuleHits(r.result.reasons, ctx.locale)
          .slice(0, MAX_TOP_REASONS)
          .map((f) => ({ key: f.key, text: f.text, kind: f.kind })),
      })),
    });
  },
});
