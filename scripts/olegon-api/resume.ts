/**
 * Resume-логика: чистые функции + чтение последнего статуса из append-only
 * matches-JSONL (конвенция magnit-cosmetic/stage-barcodes: на externalId
 * допускается несколько строк, побеждает ПОСЛЕДНЯЯ).
 */

import { streamJsonl } from "../magnit-cosmetic/storage";
import type { OlegonApiMatchLine, OlegonApiStatus } from "./types";

export interface RetryFlags {
  retryErrors: boolean;
  retryNotFound: boolean;
  retryAmbiguous: boolean;
}

/** externalId → последний статус из существующего output-файла. */
export async function loadLastStatus(
  file: string,
): Promise<Map<string, OlegonApiStatus>> {
  const out = new Map<string, OlegonApiStatus>();
  for await (const { value } of streamJsonl<OlegonApiMatchLine>(file)) {
    if (value?.externalId && value.status) out.set(value.externalId, value.status);
  }
  return out;
}

/** externalId → последняя ПОЛНАЯ строка (для генерации производных файлов). */
export async function loadLastLines(
  file: string,
): Promise<Map<string, OlegonApiMatchLine>> {
  const out = new Map<string, OlegonApiMatchLine>();
  for await (const { value } of streamJsonl<OlegonApiMatchLine>(file)) {
    if (value?.externalId && value.status) out.set(value.externalId, value);
  }
  return out;
}

/**
 * Обрабатывать ли товар при resume.
 *   - нет предыдущей записи → обрабатывать;
 *   - strong → НИКОГДА не повторяем (успех финален);
 *   - error / not_found / ambiguous → только при соответствующем флаге.
 */
export function shouldProcess(
  prev: OlegonApiStatus | undefined,
  flags: RetryFlags,
): boolean {
  if (prev === undefined) return true;
  switch (prev) {
    case "strong":
      return false;
    case "error":
      return flags.retryErrors;
    case "not_found":
      return flags.retryNotFound;
    case "ambiguous":
      return flags.retryAmbiguous;
  }
}
