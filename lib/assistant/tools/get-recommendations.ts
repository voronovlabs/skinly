import { getRecommendations } from "@/lib/recommendations/service";
import { prisma } from "@/lib/prisma";
import { defineAssistantTool, toolError, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  normalizeLimit,
  normalizeProductIdentifier,
  optionalPositiveInt,
  optionalString,
  requireObject,
} from "./validation";
import { resolveAssistantProduct } from "./shared/product";
import {
  dtoToSummary,
  isProfileUsable,
  resolveProfileForContext,
} from "./shared/compatibility";

/**
 * get_recommendations — подбор/альтернативы (Assistant PR-4).
 * ТОЛЬКО существующий lib/recommendations/service.getRecommendations:
 * seed-режим (похожие на продукт) и profile-режим. Никакого нового ranking'а,
 * дополнительной сортировки или подмены обычным search'ем.
 *
 * Персональные preference (UserProductEvent) — только через существующий
 * subject-механизм сервиса: user → {userId}; guest → subject null
 * (guest использует guestProfile без event-preference).
 *
 * ⚠️ Результат НЕ называть «дешёвой альтернативой»: цены сервисом не
 * учитываются (зафиксировано в description для модели).
 */

const MAX_RECO_LIMIT = 10;
const DEFAULT_RECO_LIMIT = 5;

interface GetRecommendationsInput {
  seedProductIdOrBarcode?: string;
  limit: number;
}

export interface GetRecommendationsOutput {
  mode: "seed" | "profile";
  items: Array<{
    /** Каталожный Product.id; null — товара нет в каталоге (только в DM). */
    productId: string | null;
    barcode: string;
    name: string;
    brand: string;
    category: string;
    imageUrl: string | null;
    recommendationScore: number;
    /** 0..100 из engine; null — профиль пуст или нет состава. */
    compatibilityScore: number | null;
    confidence: string;
    reasons: string[];
  }>;
  count: number;
}

export const getRecommendationsTool = defineAssistantTool<
  GetRecommendationsInput,
  GetRecommendationsOutput
>({
  name: "get_recommendations",
  description:
    "Get product recommendations from Skinly's recommendation service: similar to a seed product, or profile-based when no seed is given. Prices are NOT considered — never present results as cheaper alternatives.",
  inputSchema: {
    type: "object",
    properties: {
      seedProductIdOrBarcode: {
        type: "string",
        description:
          "Optional seed product (catalog id or barcode) to find similar products for",
        minLength: 1,
        maxLength: 64,
      },
      limit: { type: "integer", minimum: 1, maximum: 10 },
    },
    additionalProperties: false,
  },
  guestAllowed: true,
  validateInput(input) {
    const obj = requireObject(input ?? {});
    assertNoUnknownKeys(obj, ["seedProductIdOrBarcode", "limit"]);
    const seed = optionalString(obj, "seedProductIdOrBarcode", 64);
    return {
      seedProductIdOrBarcode: seed
        ? normalizeProductIdentifier(seed)
        : undefined,
      limit: normalizeLimit(
        optionalPositiveInt(obj, "limit", { min: 1, max: MAX_RECO_LIMIT }),
        DEFAULT_RECO_LIMIT,
        MAX_RECO_LIMIT,
      ),
    };
  },
  async execute(ctx, input) {
    const profile = await resolveProfileForContext(ctx);

    let seedBarcode: string | null = null;
    if (input.seedProductIdOrBarcode) {
      const seed = await resolveAssistantProduct(input.seedProductIdOrBarcode);
      if (!seed) {
        return toolError("not_found", "Seed product not found in the catalog.");
      }
      seedBarcode = seed.barcode;
    } else if (!isProfileUsable(profile)) {
      // profile-режим без профиля дал бы неперсональный топ — честнее
      // попросить профиль (совместимо с engine sentinel-поведением).
      return toolError(
        "profile_required",
        "Skin profile is empty and no seed product was given — nothing to base recommendations on.",
      );
    }

    const items = await getRecommendations({
      barcode: seedBarcode,
      limit: input.limit,
      profile: profile ? dtoToSummary(profile) : null,
      subject:
        ctx.session.type === "user"
          ? { userId: ctx.session.userId, anonymousId: null }
          : null,
    });

    // Настоящие каталожные productId для structured product_card / navigation:
    // сервис отдаёт только barcode (DM-витрина), id резолвится батчем.
    const idByBarcode = new Map<string, string>();
    if (items.length > 0) {
      const rows = await prisma.product.findMany({
        where: { barcode: { in: items.map((r) => r.barcode) } },
        select: { id: true, barcode: true },
      });
      for (const row of rows) idByBarcode.set(row.barcode, row.id);
    }

    return toolOk({
      mode: seedBarcode ? ("seed" as const) : ("profile" as const),
      items: items.map((r) => ({
        productId: idByBarcode.get(r.barcode) ?? null,
        barcode: r.barcode,
        name: r.name,
        brand: r.brand,
        category: r.category,
        imageUrl: r.imageUrl,
        recommendationScore: r.recommendationScore,
        compatibilityScore: r.compatibilityScore,
        confidence: r.confidence,
        reasons: r.reasons,
      })),
      count: items.length,
    });
  },
});
