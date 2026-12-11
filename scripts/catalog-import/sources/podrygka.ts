/**
 * Источник: Подружка (podrygka.ru). Штрихкодов у источника НЕТ.
 *
 * Вход: data/podrygka/normalized-products.jsonl (этап 2 scripts/podrygka),
 * одна строка на externalId (нормализация уже схлопнула повторы last-wins).
 *
 * `ean` = плейсхолдер `pd:<externalId>` c `eanIsPlaceholder: true` (см.
 * types.ts): он занимает `Product.barcode` до отдельного этапа поиска EAN,
 * как `mc:` у Магнита. Матчер для таких записей: свой товар → EXISTS_BY_EXTERNAL_ID,
 * иначе тиры 4–5 (SUSPECT_DUPLICATE / REVIEW_CANDIDATE — только отчёт) и NEW.
 *
 * ResolveStats переиспользуем в терминах «strong = записей с валидной формой».
 */

import * as path from "node:path";
import { streamJsonl } from "../../magnit-cosmetic/storage";
import { BARCODE_PREFIX, PATHS, SOURCE } from "../../podrygka/config";
import type {
  CanonicalImportRecord,
  ImportSource,
  ResolveOpts,
  ResolveStats,
} from "../types";

const NORMALIZED_JSONL = PATHS.normalizedJsonl;

interface NormalizedLine {
  externalId?: string;
  barcode?: string;
  brand?: string;
  name?: string;
  category?: string | null;
  emoji?: string | null;
  imageUrl?: string | null;
  sourceImageUrl?: string | null;
  descriptionRu?: string | null;
  rawComposition?: string | null;
  sourceUrl?: string | null;
  breadcrumbs?: string[] | null;
  country?: string | null;
  manufacturer?: string | null;
  volumeHint?: string | null;
}

class PodrygkaSource implements ImportSource {
  readonly key = SOURCE;
  readonly title = "Подружка (podrygka.ru, без EAN)";
  readonly placeholderBarcodePrefix = BARCODE_PREFIX;

  private counters: ResolveStats = emptyStats();

  stats(): ResolveStats {
    return { ...this.counters };
  }

  async *resolve(opts: ResolveOpts): AsyncIterable<CanonicalImportRecord> {
    const { log } = opts;
    this.counters = emptyStats();
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? Infinity;

    const seen = new Set<string>();
    let emitted = 0;
    let skipped = 0;
    let malformed = 0;

    for await (const { value } of streamJsonl<NormalizedLine>(NORMALIZED_JSONL)) {
      const id = value?.externalId?.trim();
      if (!id) {
        malformed++;
        continue;
      }
      this.counters.inputTotal++;
      if (seen.has(id)) continue; // на всякий случай: normalized и так уникален
      seen.add(id);

      const rec = toCanonical(value, id);
      if (!rec) {
        malformed++;
        continue;
      }
      if (skipped < offset) {
        skipped++;
        continue;
      }
      if (emitted >= limit) continue; // дочитываем ради счётчиков
      emitted++;
      yield rec;
    }

    this.counters.uniqueExternalIds = seen.size;
    this.counters.strong = seen.size - malformed;
    this.counters.nonStrong = malformed;
    this.counters.emitted = emitted;
    log(
      `[resolve] ${path.basename(NORMALIZED_JSONL)}: ${this.counters.inputTotal} строк, ` +
        `${seen.size} уникальных id, невалидных=${malformed}, отдано=${emitted}` +
        (this.counters.inputTotal === 0
          ? " — файл пуст: сначала npm run podrygka:scrape / podrygka:normalize"
          : ""),
    );
  }
}

function toCanonical(n: NormalizedLine, externalId: string): CanonicalImportRecord | null {
  const name = (n.name ?? "").trim();
  if (!name) return null;
  const brand = (n.brand ?? "").trim() || "Unknown";
  const breadcrumbs = Array.isArray(n.breadcrumbs) ? n.breadcrumbs : [];
  // Нормализация могла подставить настоящий gtin из микроразметки — тогда
  // это обычная EAN-запись; иначе плейсхолдер.
  const barcode = (n.barcode ?? "").trim() || `${BARCODE_PREFIX}${externalId}`;
  const isPlaceholder = barcode.startsWith(BARCODE_PREFIX);

  return {
    sourceKey: SOURCE,
    externalId,
    externalIdSynthetic: false,
    ean: barcode,
    eanIsPlaceholder: isPlaceholder,
    brand,
    name,
    categoryHint: breadcrumbs.at(-1) ?? null,
    category: (n.category ?? "OTHER").trim() || "OTHER",
    descriptionRu: nullIfBlank(n.descriptionRu),
    compositionRaw: nullIfBlank(n.rawComposition),
    sourceImageUrl: nullIfBlank(n.sourceImageUrl) ?? externalOnly(n.imageUrl),
    pageUrl: nullIfBlank(n.sourceUrl),
    breadcrumbs,
    emoji: nullIfBlank(n.emoji),
    confidence: 1,
    raw: n,
  };
}

function nullIfBlank(s: string | null | undefined): string | null {
  const t = s?.trim();
  return t ? t : null;
}

function externalOnly(url: string | null | undefined): string | null {
  const t = nullIfBlank(url);
  if (!t) return null;
  return /^https?:\/\//i.test(t) ? t : null;
}

function emptyStats(): ResolveStats {
  return {
    inputTotal: 0,
    uniqueExternalIds: 0,
    strong: 0,
    nonStrong: 0,
    orphan: 0,
    invalidEan: 0,
    emitted: 0,
  };
}

export const podrygkaSource: ImportSource = new PodrygkaSource();
