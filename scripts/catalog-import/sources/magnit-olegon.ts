/**
 * Источник: Магнит Косметик + EAN из OlegON.
 *
 * Два входных файла, соединяются по ГОЛОМУ externalId:
 *
 *   olegon-api-standalone/data/out/magnit-cosmetic-olegon-matches.jsonl
 *     append-only, на externalId допускается несколько строк — побеждает
 *     ПОСЛЕДНЯЯ (конвенция scripts/olegon-api/resume.ts). Источник правды
 *     по EAN. Берём только status === "strong": ровно у них
 *     selectedBarcode !== null.
 *
 *   data/magnit-cosmetic/normalized-products.jsonl
 *     источник правды по контенту (brand, name, category, imageUrl,
 *     rawComposition, sourceUrl, breadcrumbs).
 *
 * Префикс "mc:" встречается ТОЛЬКО в поле barcode обоих файлов и является
 * баркодом-плейсхолдером до получения настоящего EAN. Джойним по голому id.
 *
 * Производные файлы (strong.jsonl / ambiguous.jsonl / errors.jsonl) НЕ
 * используются — они лишь подмножества matches.jsonl.
 */

import * as path from "node:path";
import { streamJsonl } from "../../magnit-cosmetic/storage";
import { isValidEan } from "../../magnit-cosmetic/normalize";
import { ROOT } from "../config";
import type {
  CanonicalImportRecord,
  ImportSource,
  ResolveOpts,
  ResolveStats,
} from "../types";

const SOURCE_KEY = "magnit_cosmetic";

const MATCHES_JSONL = path.join(
  ROOT,
  "olegon-api-standalone",
  "data",
  "out",
  "magnit-cosmetic-olegon-matches.jsonl",
);

const NORMALIZED_JSONL = path.join(
  ROOT,
  "data",
  "magnit-cosmetic",
  "normalized-products.jsonl",
);

/* ───────── формы входных строк (только используемые поля) ───────── */

interface MatchLine {
  externalId?: string;
  status?: string;
  selectedBarcode?: string | null;
  score?: number | null;
  selected?: { id?: string; name?: string } | null;
}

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
}

/* ───────── адаптер ───────── */

class MagnitOlegonSource implements ImportSource {
  readonly key = SOURCE_KEY;
  readonly title = "Магнит Косметик (EAN через OlegON)";
  readonly placeholderBarcodePrefix = "mc:";

  private counters: ResolveStats = emptyStats();

  stats(): ResolveStats {
    return { ...this.counters };
  }

  async *resolve(opts: ResolveOpts): AsyncIterable<CanonicalImportRecord> {
    const { log } = opts;
    this.counters = emptyStats();

    /* ── проход 1: matches.jsonl → Map<externalId, ean> (last-wins) ── */

    // В памяти держим только strong-записи (сотни), а не весь файл (5.7 МБ).
    const strong = new Map<string, { ean: string; confidence: number }>();
    const seen = new Set<string>();

    for await (const { value } of streamJsonl<MatchLine>(MATCHES_JSONL)) {
      const id = value?.externalId;
      if (!id) continue;
      this.counters.inputTotal++;
      seen.add(id);

      // last-wins: более поздняя строка перекрывает раннюю в обе стороны —
      // strong может быть отозван последующим прогоном.
      if (value.status !== "strong") {
        strong.delete(id);
        continue;
      }
      const ean = value.selectedBarcode?.trim();
      if (!ean) {
        strong.delete(id);
        continue;
      }
      strong.set(id, { ean, confidence: value.score ?? 1 });
    }

    this.counters.uniqueExternalIds = seen.size;
    this.counters.strong = strong.size;
    this.counters.nonStrong = seen.size - strong.size;

    // Отсекаем невалидные EAN до соединения — в pipeline попадают только
    // записи с прошедшей checksum (инвариант CanonicalImportRecord).
    for (const [id, m] of strong) {
      if (!isValidEan(m.ean)) {
        strong.delete(id);
        this.counters.invalidEan++;
      }
    }

    log(
      `[resolve] matches: ${this.counters.inputTotal} строк, ` +
        `${this.counters.uniqueExternalIds} уникальных id, ` +
        `strong=${this.counters.strong}, невалидный EAN=${this.counters.invalidEan}`,
    );

    /* ── проход 2: normalized-products.jsonl → выдача записей ── */

    const matchedIds = new Set<string>();
    let emitted = 0;
    let skipped = 0;
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? Infinity;

    for await (const { value } of streamJsonl<NormalizedLine>(NORMALIZED_JSONL)) {
      const id = value?.externalId;
      if (!id) continue;
      const m = strong.get(id);
      if (!m) continue;

      matchedIds.add(id);

      if (skipped < offset) {
        skipped++;
        continue;
      }
      if (emitted >= limit) continue; // дочитываем файл ради счётчика orphan

      const rec = toCanonical(value, id, m);
      if (!rec) continue;

      emitted++;
      yield rec;
    }

    // strong-записи, для которых нет контента: осиротели после смены
    // входного файла OlegON. Это НЕ ошибка — отдельный счётчик.
    this.counters.orphan = strong.size - matchedIds.size;
    this.counters.emitted = emitted;

    if (this.counters.orphan > 0) {
      const orphans = [...strong.keys()].filter((k) => !matchedIds.has(k));
      log(
        `[resolve] ⚠ ${this.counters.orphan} strong-записей без контента ` +
          `в normalized-products.jsonl: ${orphans.slice(0, 10).join(", ")}` +
          (orphans.length > 10 ? " …" : ""),
      );
    }
    log(`[resolve] отдано записей: ${emitted}`);
  }
}

/* ───────── мэппинг ───────── */

function toCanonical(
  n: NormalizedLine,
  externalId: string,
  m: { ean: string; confidence: number },
): CanonicalImportRecord | null {
  const brand = (n.brand ?? "").trim();
  const name = (n.name ?? "").trim();
  if (!name) return null; // без имени товар бессмыслен

  const breadcrumbs = Array.isArray(n.breadcrumbs) ? n.breadcrumbs : [];

  return {
    sourceKey: SOURCE_KEY,
    externalId,
    externalIdSynthetic: false,
    ean: m.ean,
    brand: brand || "Unknown",
    name,
    // Подсказка категории: последняя крошка конкретнее всего.
    categoryHint: breadcrumbs.at(-1) ?? null,
    // stage-normalize уже привёл категорию Магнита к enum ProductCategory
    // (scripts/magnit-cosmetic/categories.ts). Значение перепроверяется
    // против enum'а при записи — неизвестное схлопнется в OTHER.
    category: (n.category ?? "OTHER").trim() || "OTHER",
    descriptionRu: nullIfBlank(n.descriptionRu),
    compositionRaw: nullIfBlank(n.rawComposition),
    // imageUrl в normalized уже может быть локализован (/product-images/...).
    // Для скачивания нужен именно ВНЕШНИЙ URL.
    sourceImageUrl: nullIfBlank(n.sourceImageUrl) ?? externalOnly(n.imageUrl),
    pageUrl: nullIfBlank(n.sourceUrl),
    breadcrumbs,
    emoji: nullIfBlank(n.emoji),
    confidence: m.confidence,
    raw: n,
  };
}

function nullIfBlank(s: string | null | undefined): string | null {
  const t = s?.trim();
  return t ? t : null;
}

/** Возвращает URL, только если он внешний (не локальный /product-images/...). */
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

export const magnitOlegonSource: ImportSource = new MagnitOlegonSource();
