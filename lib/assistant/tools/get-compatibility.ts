import { defineAssistantTool, toolError, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  normalizeProductIdentifier,
  requireObject,
  requireString,
} from "./validation";
import { resolveAssistantProduct } from "./shared/product";
import {
  evaluateCompatibilityForAssistant,
  isProfileUsable,
  resolveProfileForContext,
  type AssistantCompatibilityResult,
} from "./shared/compatibility";

/**
 * get_compatibility — ЕДИНСТВЕННЫЙ источник вердикта «подойдёт ли»
 * (Assistant PR-4). Вызывает существующий engine-путь (resolveCompatibility +
 * formatRuleHits) через shared glue. Tool НЕ пересчитывает score, НЕ меняет
 * verdict, НЕ добавляет своих причин и НЕ сглаживает lowConfidence.
 *
 * Отклонения от route-поведения (задокументировано в отчёте PR-4):
 * route при пустом профиле/составе возвращает sentinel score 0; для модели
 * sentinel опасен (выглядит как «очень плохой продукт»), поэтому tool
 * возвращает явные ошибки profile_required / no_ingredients.
 */

interface GetCompatibilityInput {
  idOrBarcode: string;
}

export interface GetCompatibilityOutput extends AssistantCompatibilityResult {
  product: { id: string; name: string; brand: string | null };
}

export const getCompatibilityTool = defineAssistantTool<
  GetCompatibilityInput,
  GetCompatibilityOutput
>({
  name: "get_compatibility",
  description:
    "Evaluate how well a product fits the current user's skin profile using Skinly's deterministic engine. Returns score 0-100, verdict and localized reasons. ALWAYS use this instead of guessing fit yourself.",
  inputSchema: {
    type: "object",
    properties: {
      idOrBarcode: {
        type: "string",
        description: "Product catalog id or EAN barcode",
        minLength: 1,
        maxLength: 64,
      },
    },
    required: ["idOrBarcode"],
    additionalProperties: false,
  },
  guestAllowed: true,
  validateInput(input) {
    const obj = requireObject(input);
    assertNoUnknownKeys(obj, ["idOrBarcode"]);
    return {
      idOrBarcode: normalizeProductIdentifier(requireString(obj, "idOrBarcode", 64)),
    };
  },
  async execute(ctx, input) {
    const profile = await resolveProfileForContext(ctx);
    if (!isProfileUsable(profile)) {
      return toolError(
        "profile_required",
        "Skin profile is empty — compatibility cannot be evaluated. Suggest completing the skin profile first.",
      );
    }
    const product = await resolveAssistantProduct(input.idOrBarcode);
    if (!product) {
      return toolError("not_found", "Product not found in the catalog.");
    }
    if (!product.hasIngredients) {
      return toolError(
        "no_ingredients",
        "The ingredient list for this product is unknown — compatibility cannot be evaluated honestly.",
      );
    }
    const result = await evaluateCompatibilityForAssistant(
      product,
      profile,
      ctx.locale,
    );
    return toolOk({
      product: { id: product.id, name: product.name, brand: product.brand },
      ...result,
    });
  },
});
