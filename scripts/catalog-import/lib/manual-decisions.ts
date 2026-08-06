/**
 * Файл ручных решений: чтение и валидация.
 *
 * Формат описан в data/catalog-import/manual-decisions.schema.md.
 *
 * Принцип: файл редактируется ТОЛЬКО человеком. Pipeline его читает и никогда
 * не дописывает — иначе гарантия «alias добавляется только по явному решению»
 * обесценивается. Автоматическое добавление alias по fuzzy-совпадению
 * невозможно by design: нужен точный externalId + existingProductId.
 */

import * as path from "node:path";
import { streamJsonl } from "../../magnit-cosmetic/storage";
import { ROOT } from "../config";

export interface AliasEanDecision {
  decision: "alias_ean";
  source: string;
  externalId: string;
  incomingEan: string;
  existingProductId: string;
  existingBarcode: string;
  confirmedBy: string;
  confirmedAt: string;
  note?: string;
}

export type ManualDecision = AliasEanDecision;

export interface LoadedDecisions {
  /** externalId → решение. */
  byExternalId: Map<string, ManualDecision>;
  /** Строки, отклонённые валидацией, с причиной. */
  invalid: Array<{ line: number; reason: string; raw: unknown }>;
}

export function manualDecisionsPath(sourceKey: string): string {
  return path.join(ROOT, "data", "catalog-import", sourceKey, "manual-decisions.jsonl");
}

const REQUIRED: Array<keyof AliasEanDecision> = [
  "source",
  "externalId",
  "incomingEan",
  "existingProductId",
  "existingBarcode",
  "confirmedBy",
  "confirmedAt",
];

/**
 * Читает и валидирует файл решений.
 *
 * Бросает при дублях (source, externalId): угадывать, какое из двух
 * противоречивых решений верное, нельзя.
 */
export async function loadManualDecisions(
  sourceKey: string,
): Promise<LoadedDecisions> {
  const file = manualDecisionsPath(sourceKey);
  const byExternalId = new Map<string, ManualDecision>();
  const invalid: LoadedDecisions["invalid"] = [];

  for await (const { value, line } of streamJsonl<Record<string, unknown>>(file)) {
    const reason = validate(value, sourceKey);
    if (reason) {
      invalid.push({ line, reason, raw: value });
      continue;
    }
    const d = value as unknown as ManualDecision;
    if (byExternalId.has(d.externalId)) {
      throw new Error(
        `manual-decisions.jsonl: дублирующееся решение для externalId=${d.externalId} ` +
          `(строка ${line}). Оставьте ровно одно — какое из них верное, ` +
          `pipeline угадывать не будет.`,
      );
    }
    byExternalId.set(d.externalId, d);
  }

  return { byExternalId, invalid };
}

function validate(v: Record<string, unknown>, sourceKey: string): string | null {
  if (v?.decision !== "alias_ean") {
    return `неизвестный decision="${String(v?.decision)}" (поддерживается только alias_ean)`;
  }
  for (const f of REQUIRED) {
    const val = v[f];
    if (typeof val !== "string" || val.trim() === "") {
      return `отсутствует или пустое обязательное поле "${f}"`;
    }
  }
  if (v.source !== sourceKey) {
    return `source="${String(v.source)}" не совпадает с прогоном "${sourceKey}"`;
  }
  if (!/^\d{8}$|^\d{12,14}$/.test(String(v.incomingEan))) {
    return `incomingEan="${String(v.incomingEan)}" не похож на EAN/GTIN`;
  }
  if (Number.isNaN(Date.parse(String(v.confirmedAt)))) {
    return `confirmedAt="${String(v.confirmedAt)}" не разбирается как дата ISO-8601`;
  }
  return null;
}
