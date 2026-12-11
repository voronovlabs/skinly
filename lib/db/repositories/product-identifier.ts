/**
 * Разрешение ключа товара (id | штрихкод | alias-штрихкод) → productId.
 *
 * До появления ProductIdentifier каждая точка входа искала товар сама:
 *   app/actions/products.ts, app/product/[barcode]/page.tsx,
 *   app/api/v1/products/[id]/route.ts, .../compatibility/route.ts,
 *   lib/db/repositories/review.ts
 * — пять почти одинаковых findUnique. Теперь порядок поиска задан здесь.
 *
 * Порядок (важен): сначала первичный штрихкод, затем id, и только потом
 * alias. Alias — редкий случай, дополнительный запрос делается лишь когда
 * первые два промахнулись, поэтому горячий путь сканера не замедляется.
 */

import { prisma } from "@/lib/prisma";

export interface ResolvedProductRef {
  id: string;
  barcode: string;
  /** Как именно нашли — для аналитики и отладки. */
  via: "barcode" | "id" | "alias";
}

/**
 * Ищет товар по произвольному ключу. Возвращает null, если не найден.
 * Не бросает на «не найдено», но пробрасывает ошибки БД — их обрабатывает
 * вызывающий (у сканера это `db_unavailable`).
 */
export async function resolveProductRef(
  key: string,
): Promise<ResolvedProductRef | null> {
  const k = key.trim();
  if (!k) return null;

  const byBarcode = await prisma.product.findUnique({
    where: { barcode: k },
    select: { id: true, barcode: true },
  });
  if (byBarcode) return { ...byBarcode, via: "barcode" };

  const byId = await prisma.product.findUnique({
    where: { id: k },
    select: { id: true, barcode: true },
  });
  if (byId) return { ...byId, via: "id" };

  return resolveByAlias(k);
}

/**
 * Только штрихкод + alias, без поиска по id. Для сканера: там ключ заведомо
 * цифровой, и лишний findUnique по id — гарантированный промах.
 */
export async function resolveProductRefByBarcode(
  barcode: string,
): Promise<ResolvedProductRef | null> {
  const k = barcode.trim();
  if (!k) return null;

  const byBarcode = await prisma.product.findUnique({
    where: { barcode: k },
    select: { id: true, barcode: true },
  });
  if (byBarcode) return { ...byBarcode, via: "barcode" };

  return resolveByAlias(k);
}

/**
 * Дополнительный идентификатор → товар.
 *
 * Возвращает ПЕРВИЧНЫЙ barcode товара, а не alias: дальше по коду штрихкод
 * используется как ключ товара (ScanHistory, отзывы, DM-совместимость), и
 * подстановка alias'а раздвоила бы историю одного товара.
 */
async function resolveByAlias(value: string): Promise<ResolvedProductRef | null> {
  const alias = await prisma.productIdentifier.findUnique({
    where: { type_value: { type: "EAN", value } },
    select: { product: { select: { id: true, barcode: true } } },
  });
  return alias ? { ...alias.product, via: "alias" } : null;
}

/**
 * Только Product.id по alias-значению — для мест, где товар потом
 * догружается со своим `include` / `select` (карточка, API, совместимость).
 * Возвращает null быстро, если alias'а нет.
 */
export async function resolveProductIdByAlias(
  value: string,
): Promise<string | null> {
  const v = value.trim();
  if (!v) return null;
  const alias = await prisma.productIdentifier.findUnique({
    where: { type_value: { type: "EAN", value: v } },
    select: { productId: true },
  });
  return alias?.productId ?? null;
}
