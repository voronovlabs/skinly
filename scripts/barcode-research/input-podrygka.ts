/**
 * PodrygkaJsonlInput: data/podrygka/normalized-products.jsonl →
 * BarcodeResearchProduct[]. Агент про Подружку не знает — только этот адаптер.
 *
 * В prompt НЕ попадают description/rawComposition/ingredients (§2, §15).
 * Товары с настоящим EAN (barcode без префикса "pd:") пропускаются.
 */

import { streamJsonl } from "../magnit-cosmetic/storage";
import type { BarcodeResearchProduct } from "./types";

/** Плейсхолдер-barcode Подружки (см. scripts/podrygka/config.ts). */
const PD_PREFIX = "pd:";

interface NormalizedRow {
  barcode?: string;
  brand?: string;
  name?: string;
  category?: string;
  externalId?: string;
  sourceUrl?: string;
  volumeHint?: string | null;
  source?: string;
}

export async function loadPodrygkaProducts(
  input: string,
): Promise<{ products: BarcodeResearchProduct[]; scanned: number; withRealEan: number }> {
  const products: BarcodeResearchProduct[] = [];
  let scanned = 0;
  let withRealEan = 0;
  for await (const { value: p } of streamJsonl<NormalizedRow>(input)) {
    scanned++;
    if (!p?.externalId || !p.name || !p.brand) continue;
    if (p.barcode && !p.barcode.startsWith(PD_PREFIX)) {
      withRealEan++; // настоящий EAN уже есть — research не нужен
      continue;
    }
    products.push({
      externalId: p.externalId,
      brand: p.brand,
      name: p.name,
      volumeHint: p.volumeHint ?? null,
      category: p.category ?? null,
      sourceUrl: p.sourceUrl ?? null,
      source: p.source ?? "podrygka",
    });
  }
  return { products, scanned, withRealEan };
}
