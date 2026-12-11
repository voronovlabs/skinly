import { defineAssistantTool, toolError, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  normalizeProductIdentifier,
  requireObject,
  requireString,
} from "./validation";
import {
  loadProductIngredients,
  resolveAssistantProduct,
} from "./shared/product";

/**
 * get_product_ingredients — состав продукта (Assistant PR-4).
 * Порядок INCI сохраняется (position asc). displayName локализуется полями
 * Ingredient.displayNameRu/En. Ничего не выдумывается: ни концентраций, ни
 * функций, ни interaction-рисков, ни персональной аллергенности (для этого —
 * get_compatibility, единственный источник вердиктов).
 */

interface GetProductIngredientsInput {
  idOrBarcode: string;
}

export interface GetProductIngredientsOutput {
  productId: string;
  ingredients: Array<{
    inci: string;
    displayName: string | null;
    position: number;
    /** IngredientSafety как в БД: BENEFICIAL|NEUTRAL|CAUTION|DANGER. */
    safety: string | null;
  }>;
  count: number;
}

export const getProductIngredientsTool = defineAssistantTool<
  GetProductIngredientsInput,
  GetProductIngredientsOutput
>({
  name: "get_product_ingredients",
  description:
    "Get the full INCI ingredient list of a product in label order, with localized display names and base safety class.",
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
    const product = await resolveAssistantProduct(input.idOrBarcode);
    if (!product) {
      return toolError("not_found", "Product not found in the catalog.");
    }
    const rows = await loadProductIngredients(product.id);
    if (rows.length === 0) {
      return toolError(
        "no_ingredients",
        "The ingredient list for this product is not in the database. Say so honestly; do not guess the composition.",
      );
    }
    return toolOk({
      productId: product.id,
      ingredients: rows.map((r) => ({
        inci: r.inci,
        displayName:
          (ctx.locale === "en" ? r.displayNameEn : r.displayNameRu) || null,
        position: r.position,
        safety: r.safety ?? null,
      })),
      count: rows.length,
    });
  },
});
