/**
 * Resume: последняя запись по externalId в append-only matches-JSONL —
 * актуальная (конвенция olegon-api/resume.ts, расширена статусом probable).
 */

import { streamJsonl } from "../magnit-cosmetic/storage";
import type { BarcodeMatchLine, BarcodeResearchStatus } from "./types";

export interface RetryFlags {
  retryErrors: boolean;
  retryNotFound: boolean;
  retryAmbiguous: boolean;
  retryProbable: boolean;
}

export async function loadLastStatus(
  file: string,
): Promise<Map<string, BarcodeResearchStatus>> {
  const out = new Map<string, BarcodeResearchStatus>();
  for await (const { value } of streamJsonl<BarcodeMatchLine>(file)) {
    if (value?.externalId && value.status) out.set(value.externalId, value.status);
  }
  return out;
}

export async function loadLastLines(
  file: string,
): Promise<Map<string, BarcodeMatchLine>> {
  const out = new Map<string, BarcodeMatchLine>();
  for await (const { value } of streamJsonl<BarcodeMatchLine>(file)) {
    if (value?.externalId && value.status) out.set(value.externalId, value);
  }
  return out;
}

/**
 * strong — успех финален, никогда не повторяем.
 * probable / ambiguous / not_found / error — только при соответствующем флаге.
 */
export function shouldProcess(
  prev: BarcodeResearchStatus | undefined,
  flags: RetryFlags,
): boolean {
  if (prev === undefined) return true;
  switch (prev) {
    case "strong":
      return false;
    case "probable":
      return flags.retryProbable;
    case "ambiguous":
      return flags.retryAmbiguous;
    case "not_found":
      return flags.retryNotFound;
    case "error":
      return flags.retryErrors;
  }
}
