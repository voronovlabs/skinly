import { defineAssistantTool, toolError, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  normalizeProductIdentifier,
  requireObject,
  requireString,
} from "./validation";
import {
  resolveAssistantProduct,
  type AssistantProductCore,
} from "./shared/product";

/**
 * get_product — карточка продукта по id / barcode / alias (Assistant PR-4).
 * Разрешение — shared resolver (тот же порядок, что public API).
 * Не возвращает raw catalog payload / import-поля / состав (для состава —
 * get_product_ingredients).
 */

interface GetProductInput {
  idOrBarcode: string;
}

export const getProductTool = defineAssistantTool<
  GetProductInput,
  AssistantProductCore
>({
  name: "get_product",
  description:
    "Get a cosmetic product card by catalog id or EAN barcode: name, brand, category, whether ingredient list is known.",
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
  async execute(_ctx, input) {
    const product = await resolveAssistantProduct(input.idOrBarcode);
    if (!product) {
      return toolError(
        "not_found",
        "Product not found in the catalog. Suggest scanning the barcode or searching by name.",
      );
    }
    return toolOk(product);
  },
});
