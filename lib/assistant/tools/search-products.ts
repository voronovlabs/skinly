import { ProductCategory } from "@prisma/client";
import { listProducts } from "@/lib/db/repositories/product";
import { defineAssistantTool, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  AssistantToolInputError,
  normalizeLimit,
  optionalPositiveInt,
  optionalString,
  requireObject,
} from "./validation";

/**
 * search_products — поиск по каталогу (Assistant PR-4).
 * ТОЛЬКО существующий listProducts (тот же путь, что GET /api/v1/products):
 * Cyrillic-safe raw-поиск по q, Prisma-браузинг по категории. Никакого
 * нового ranking'а/фильтров по ингредиентам или цене. Совместимость НЕ
 * считается (отдельный tool get_compatibility).
 */

const MAX_SEARCH_LIMIT = 10;
const DEFAULT_SEARCH_LIMIT = 5;

const CATEGORY_VALUES = Object.values(ProductCategory) as string[];

interface SearchProductsInput {
  query?: string;
  category?: string;
  limit: number;
}

export interface SearchProductsOutput {
  items: Array<{
    id: string;
    barcode: string;
    name: string;
    brand: string;
    category: string;
    imageUrl: string | null;
  }>;
  hasMore: boolean;
  /** null — существующий API не считает total для поиска. */
  total: number | null;
}

export const searchProductsTool = defineAssistantTool<
  SearchProductsInput,
  SearchProductsOutput
>({
  name: "search_products",
  description:
    "Search the cosmetics catalog by free-text query and/or category. Returns product cards without compatibility scores.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Free-text search: product name or brand",
        minLength: 1,
        maxLength: 100,
      },
      category: {
        type: "string",
        description:
          "Category filter: cleanser, toner, essence, serum, moisturizer, eye_cream, sunscreen, exfoliant, mask, mist, oil, lip_care, treatment, other",
        minLength: 1,
        maxLength: 32,
      },
      limit: { type: "integer", minimum: 1, maximum: 10 },
    },
    additionalProperties: false,
  },
  guestAllowed: true,
  validateInput(input) {
    const obj = requireObject(input);
    assertNoUnknownKeys(obj, ["query", "category", "limit"]);
    const query = optionalString(obj, "query", 100);
    let category = optionalString(obj, "category", 32);
    if (category !== undefined) {
      const upper = category.toUpperCase();
      if (!CATEGORY_VALUES.includes(upper)) {
        throw new AssistantToolInputError(
          `"category" must be one of the documented category values`,
        );
      }
      category = upper;
    }
    return {
      query,
      category,
      limit: normalizeLimit(
        optionalPositiveInt(obj, "limit", { min: 1, max: MAX_SEARCH_LIMIT }),
        DEFAULT_SEARCH_LIMIT,
        MAX_SEARCH_LIMIT,
      ),
    };
  },
  async execute(_ctx, input) {
    // Пустой запрос без категории = браузинг каталога — существующий API
    // это разрешает (listProducts({}) → первая страница), сохраняем поведение.
    const page = await listProducts({
      q: input.query,
      category: input.category,
      limit: input.limit,
    });
    if (page.items.length === 0) {
      return toolOk({ items: [], hasMore: false, total: page.total ?? 0 });
    }
    return toolOk({
      items: page.items.map((p) => ({
        id: p.id,
        barcode: p.barcode,
        name: p.name,
        brand: p.brand,
        category: p.category,
        imageUrl: p.imageUrl,
      })),
      hasMore: page.nextCursor !== null,
      total: page.total,
    });
  },
});
