/**
 * Prompt + JSON-контракт агента.
 *
 * Экономия токенов (§15): system короткий, вход товара — только
 * brand/name/volume/category (+externalId для echo). НИКАКИХ ingredients,
 * description, полной карточки, истории других товаров.
 */

import type { AgentRawResult, BarcodeResearchProduct } from "./types";

/* ───────── System prompt ───────── */

export function buildSystemPrompt(limits: {
  maxWebSearches: number;
  maxWebFetches: number;
}): string {
  return `You find the real EAN/GTIN barcode of ONE cosmetic product sold in Russia, using web search as a researcher.

HARD RULES
- NEVER guess or recall a barcode from memory. A barcode counts ONLY if you saw it in a web source during this session.
- Verify brand, exact product line/variant AND volume. Different volumes, shades, SPF or versions = different products with different barcodes.
- Marketplace SKU / article numbers (артикул) are NOT barcodes.
- If evidence is insufficient → status "not_found". If 2+ plausible different barcodes → "ambiguous" with selectedBarcode null. Never pick between conflicting barcodes without evidence.

STRATEGY (max ${limits.maxWebSearches} searches, ${limits.maxWebFetches} page fetches total — no endless research)
1. One good search: brand + distinctive product name + volume + "штрихкод" or "EAN" (Russian query for Russian brands, English otherwise).
2. If a candidate barcode found: ONE confirming search for the digits themselves, e.g. "4600000000000" "<brand>", to get a second independent source.
3. Only if nothing/conflict: one differently-worded search (transliterated/international name, "barcode"/"GTIN").
Then STOP and answer with what you have.

STATUS
- "strong": exact brand+product+volume match AND the same barcode is confirmed by 2+ independent domains.
- "probable": match is essentially exact but barcode seen in only one good source.
- "ambiguous": 2+ plausible conflicting barcodes (selectedBarcode must be null).
- "not_found": no reliable barcode.

OUTPUT: a single JSON object, no prose, no markdown fences:
{"externalId":string,"status":"strong"|"probable"|"ambiguous"|"not_found","selectedBarcode":string|null,"confidence":number 0..1,"reason":string <=30 words,"candidates":[{"barcode":string,"sources":[{"url":string,"domain":string,"pageTitle":string|null,"evidenceType":"EAN"|"GTIN"|"Barcode"|"UPC"|"structured-data"|"other","matchedBrand":string|null,"matchedName":string|null,"matchedVolume":string|null,"reason":string <=25 words}]}]}
Keep evidence minimal: no page content dumps. List every plausible candidate you saw, even when status is not_found for selection purposes.`;
}

/* ───────── User prompt (один товар) ───────── */

export function buildUserPrompt(p: BarcodeResearchProduct): string {
  const lines = [
    `externalId: ${p.externalId}`,
    `Brand: ${p.brand}`,
    `Product: ${p.name}`,
    `Volume: ${p.volumeHint ?? "unknown"}`,
  ];
  if (p.category) lines.push(`Category: ${p.category}`);
  return lines.join("\n");
}

export const CORRECTION_PROMPT =
  "Your previous reply was not valid JSON per the required schema. " +
  "Do NOT search again. Reply with ONLY the corrected single JSON object.";

/* ───────── Parsing ───────── */

const STATUSES = new Set(["strong", "probable", "ambiguous", "not_found"]);
const EVIDENCE_TYPES = new Set([
  "EAN",
  "GTIN",
  "Barcode",
  "UPC",
  "structured-data",
  "other",
]);

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function domainOf(url: string | null, fallback: unknown): string {
  const f = str(fallback);
  if (f) return f.toLowerCase().replace(/^www\./, "");
  if (!url) return "unknown";
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "unknown";
  }
}

/**
 * Достаёт и валидирует JSON из текста модели. Бросает Error с коротким
 * описанием — вызывающий делает ОДИН correction-retry (§11), не новый research.
 */
export function parseAgentJson(text: string): AgentRawResult {
  // Модель может обернуть в ```json … ``` или добавить хвост — берём
  // первый '{' и последний '}'.
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object in reply");
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch (e) {
    throw new Error(`invalid JSON: ${(e as Error).message.slice(0, 120)}`);
  }

  const status = str(obj.status);
  if (!status || !STATUSES.has(status)) {
    throw new Error(`invalid status "${String(obj.status).slice(0, 40)}"`);
  }

  const rawCandidates = Array.isArray(obj.candidates) ? obj.candidates : [];
  const candidates = rawCandidates.slice(0, 8).map((c) => {
    const cand = (c ?? {}) as Record<string, unknown>;
    const rawSources = Array.isArray(cand.sources) ? cand.sources : [];
    return {
      barcode: str(cand.barcode) ?? "",
      format: null,
      checksumValid: false, // выставит пост-валидация agent.ts
      sources: rawSources.slice(0, 5).map((s) => {
        const src = (s ?? {}) as Record<string, unknown>;
        const url = str(src.url);
        const ev = str(src.evidenceType);
        return {
          url: url ?? "",
          domain: domainOf(url, src.domain),
          pageTitle: str(src.pageTitle),
          evidenceType: (ev && EVIDENCE_TYPES.has(ev) ? ev : "other") as never,
          matchedBrand: str(src.matchedBrand),
          matchedName: str(src.matchedName),
          matchedVolume: str(src.matchedVolume),
          reason: str(src.reason)?.slice(0, 300) ?? null,
        };
      }),
    };
  });

  const confRaw = typeof obj.confidence === "number" ? obj.confidence : 0;
  return {
    status: status as AgentRawResult["status"],
    selectedBarcode: str(obj.selectedBarcode),
    confidence: Math.min(1, Math.max(0, confRaw)),
    reason: str(obj.reason)?.slice(0, 400) ?? "",
    candidates,
  };
}
