import { listFavoriteItemsByUser } from "@/lib/db/repositories/favorite";
import { defineAssistantTool, toolError, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  normalizeLimit,
  optionalPositiveInt,
  requireObject,
} from "./validation";

/**
 * get_favorites — избранное авторизованного пользователя (Assistant PR-4).
 * guestAllowed: false — у guest'а избранное живёт в MMKV на устройстве
 * (registry вернёт unauthorized, сам tool guest-ветку не обрабатывает).
 * Совместимость НЕ считается автоматически — отдельное решение orchestrator'а.
 */

const MAX_FAVORITES_LIMIT = 20;
const DEFAULT_FAVORITES_LIMIT = 20;

interface GetFavoritesInput {
  limit: number;
}

export interface GetFavoritesOutput {
  items: Array<{
    id: string;
    barcode: string;
    name: string;
    brand: string;
    category: string;
    imageUrl: string | null;
  }>;
  count: number;
}

export const getFavoritesTool = defineAssistantTool<
  GetFavoritesInput,
  GetFavoritesOutput
>({
  name: "get_favorites",
  description:
    "List the current signed-in user's favorite products (most recent first). Not available for guests.",
  inputSchema: {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 20 },
    },
    additionalProperties: false,
  },
  guestAllowed: false,
  validateInput(input) {
    const obj = requireObject(input ?? {});
    assertNoUnknownKeys(obj, ["limit"]);
    return {
      limit: normalizeLimit(
        optionalPositiveInt(obj, "limit", { min: 1, max: MAX_FAVORITES_LIMIT }),
        DEFAULT_FAVORITES_LIMIT,
        MAX_FAVORITES_LIMIT,
      ),
    };
  },
  async execute(ctx, input) {
    if (ctx.session.type !== "user") {
      // Дублирующая защита: registry не должен сюда пускать guest'а.
      return toolError("unauthorized", "Favorites are available to signed-in users only.");
    }
    const rows = await listFavoriteItemsByUser(ctx.session.userId);
    const items = rows.slice(0, input.limit).map((r) => ({
      id: r.id,
      barcode: r.barcode,
      name: r.name,
      brand: r.brand,
      category: r.category,
      imageUrl: r.imageUrl,
    }));
    return toolOk({ items, count: items.length });
  },
});
