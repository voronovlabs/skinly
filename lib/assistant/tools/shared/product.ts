import { prisma } from "@/lib/prisma";
import { resolveProductIdByAlias } from "@/lib/db/repositories/product-identifier";

/**
 * Общий product-resolver для tools (Assistant PR-4). ⚠️ SERVER-ONLY.
 *
 * Порядок разрешения `idOrBarcode` — ТОТ ЖЕ, что в существующих routes
 * (`app/api/v1/products/[id]/compatibility/route.ts`):
 *   findUnique(id) → findUnique(barcode) → resolveProductIdByAlias → byId.
 *
 * Сами routes сознательно НЕ рефакторились: у них свои select'ы (тяжёлый
 * ingredients-select) и timing-инструментация; вынос общего кода дал бы
 * поведенчески нейтральный, но рискованный diff вне scope PR-4.
 *
 * Возвращается минимальная плоская структура — НЕ raw Prisma entity:
 * без source/externalId/sourceImageUrl/descriptions (supplier/import-поля
 * модели не нужны и не отдаются).
 */

export interface AssistantProductCore {
  id: string;
  barcode: string;
  name: string;
  brand: string;
  /** Прямое значение ProductCategory ("SERUM", ...) — как в ProductListItem. */
  category: string;
  imageUrl: string | null;
  hasIngredients: boolean;
}

const CORE_SELECT = {
  id: true,
  barcode: true,
  name: true,
  brand: true,
  category: true,
  imageUrl: true,
  _count: { select: { ingredients: true } },
} as const;

type CoreRow = {
  id: string;
  barcode: string;
  name: string;
  brand: string;
  category: string;
  imageUrl: string | null;
  _count: { ingredients: number };
};

function toCore(row: CoreRow): AssistantProductCore {
  return {
    id: row.id,
    barcode: row.barcode,
    name: row.name,
    brand: row.brand,
    category: row.category,
    imageUrl: row.imageUrl,
    hasIngredients: row._count.ingredients > 0,
  };
}

/** null → продукт не найден ни по id, ни по barcode, ни по alias. */
export async function resolveAssistantProduct(
  idOrBarcode: string,
): Promise<AssistantProductCore | null> {
  const byId = await prisma.product.findUnique({
    where: { id: idOrBarcode },
    select: CORE_SELECT,
  });
  if (byId) return toCore(byId);

  const byBarcode = await prisma.product.findUnique({
    where: { barcode: idOrBarcode },
    select: CORE_SELECT,
  });
  if (byBarcode) return toCore(byBarcode);

  const aliasId = await resolveProductIdByAlias(idOrBarcode);
  if (!aliasId) return null;
  const byAlias = await prisma.product.findUnique({
    where: { id: aliasId },
    select: CORE_SELECT,
  });
  return byAlias ? toCore(byAlias) : null;
}

/** Состав (inci + position) в порядке INCI — для engine и ingredients-tool. */
export async function loadProductIngredients(productId: string): Promise<
  Array<{
    inci: string;
    displayNameRu: string;
    displayNameEn: string;
    position: number;
    safety: string;
  }>
> {
  const rows = await prisma.productIngredient.findMany({
    where: { productId },
    orderBy: { position: "asc" },
    select: {
      position: true,
      ingredient: {
        select: {
          inci: true,
          displayNameRu: true,
          displayNameEn: true,
          safety: true,
        },
      },
    },
  });
  return rows.map((r) => ({
    inci: r.ingredient.inci,
    displayNameRu: r.ingredient.displayNameRu,
    displayNameEn: r.ingredient.displayNameEn,
    position: r.position,
    safety: r.ingredient.safety,
  }));
}
