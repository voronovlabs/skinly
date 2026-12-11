/**
 * Scoring с breakdown'ом поверх боевого scoreOlegonCandidate.
 *
 * Итоговый score НЕ пересчитывается заново: authoritative-значение берётся из
 * scoreOlegonCandidate (scripts/farera/olegon.ts) — той же функции, что
 * использует Playwright-пайплайн. Здесь дополнительно раскладываются
 * компоненты (base + штрафы/бонусы) для сохранения в JSONL: веса продублированы
 * из farera/olegon.ts (там они не экспортируются), а enrich.check.ts
 * гарантирует, что сумма компонентов сходится с authoritative-числом —
 * любой дрейф весов уронит проверки.
 */

import {
  parseVolume,
  scoreCandidate,
  type BarcodeCandidate,
  type FareraQueryInput,
} from "../farera/barcode-list";
import {
  detectBundleOrMultiProduct,
  extractShade,
  formsOf,
  kindsOf,
  scoreOlegonCandidate,
} from "../farera/olegon";
import type { ScoreBreakdown } from "./types";

/** Веса — зеркало констант farera/olegon.ts (проверяются enrich.check.ts). */
const PENALTY_BUNDLE = 0.3;
const PENALTY_FORM_CONFLICT = 0.25;
const PENALTY_KIND_CONFLICT = 0.25;
const PENALTY_VOLUME_MISMATCH = 0.2;
const PENALTY_SHADE_MISMATCH = 0.35;
const BONUS_FORM_MATCH = 0.05;

/** Объёмы/веса БЕЗ «шт» — зеркало VOLUME_ALL_RE из farera/olegon.ts. */
const VOLUME_ALL_RE = /(\d+(?:[.,]\d+)?)\s*(мл|ml|гр|г|g|кг|kg|л|l)(?![а-яёa-z])/gi;

function volumesOf(name: string): Set<number> {
  const seen = new Set<number>();
  for (const m of name.matchAll(VOLUME_ALL_RE)) {
    seen.add(parseFloat(m[1].replace(",", ".")));
  }
  return seen;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

const volumeLabel = (v: ReturnType<typeof parseVolume>): string | null =>
  v ? `${v.n} ${v.unit}` : null;

/**
 * Оценить кандидата (по названию) против товара и вернуть детальный breakdown.
 * `total` всегда равен scoreOlegonCandidate(input, cand) — см. шапку файла.
 */
export function scoreWithBreakdown(
  input: FareraQueryInput,
  candidateName: string,
): ScoreBreakdown {
  const cand: BarcodeCandidate = {
    barcode: "",
    name: candidateName,
    unit: null,
    rating: null,
  };

  const base = scoreCandidate(input, cand);
  const title = input.title ?? "";

  const inputIsBundle = detectBundleOrMultiProduct(title);
  const candidateIsBundle = detectBundleOrMultiProduct(candidateName);
  const bundlePenalty = candidateIsBundle && !inputIsBundle ? -PENALTY_BUNDLE : 0;

  const inputForms = [...formsOf(title)];
  const candidateForms = [...formsOf(candidateName)];
  let formAdjustment = 0;
  if (inputForms.length > 0 && candidateForms.length > 0) {
    formAdjustment = inputForms.some((f) => candidateForms.includes(f))
      ? BONUS_FORM_MATCH
      : -PENALTY_FORM_CONFLICT;
  }

  const inputKinds = [...kindsOf(title)];
  const candidateKinds = [...kindsOf(candidateName)];
  const kindPenalty =
    inputKinds.length > 0 &&
    candidateKinds.length > 0 &&
    !inputKinds.some((k) => candidateKinds.includes(k))
      ? -PENALTY_KIND_CONFLICT
      : 0;

  // Объём: набор-против-набора — множества объёмов; одиночный SKU — первый объём.
  let volumePenalty = 0;
  const pv = parseVolume(input.volume ?? input.title);
  const cv = parseVolume(candidateName);
  if (inputIsBundle && candidateIsBundle) {
    const iv = volumesOf(input.volume ?? input.title ?? "");
    const cvs = volumesOf(candidateName);
    if (iv.size > 0 && cvs.size > 0 && ![...iv].some((v) => cvs.has(v))) {
      volumePenalty = -PENALTY_VOLUME_MISMATCH;
    }
  } else if (pv && cv && pv.n !== cv.n) {
    volumePenalty = -PENALTY_VOLUME_MISMATCH;
  }

  const inputShade = extractShade(title);
  const candidateShade = extractShade(candidateName);
  const shadePenalty =
    inputShade && candidateShade && inputShade !== candidateShade
      ? -PENALTY_SHADE_MISMATCH
      : 0;

  // Authoritative-итог — боевой скоринг (никакого собственного пересчёта).
  const total = scoreOlegonCandidate(input, cand);

  return {
    base,
    bundlePenalty: round2(bundlePenalty),
    formAdjustment: round2(formAdjustment),
    kindPenalty: round2(kindPenalty),
    volumePenalty: round2(volumePenalty),
    shadePenalty: round2(shadePenalty),
    total,
    details: {
      inputVolume: input.volume ?? volumeLabel(pv),
      candidateVolume: volumeLabel(cv),
      inputShade,
      candidateShade,
      inputForms,
      candidateForms,
      inputKinds,
      candidateKinds,
      inputIsBundle,
      candidateIsBundle,
    },
  };
}

/**
 * Выбор кандидатов для открытия платных карточек по pre-score:
 * все, кто не дальше `window` от лучшего, но не больше `maxCards`.
 * Абсолютного порога нет намеренно — как у Playwright-клиента
 * (MAX_DETAIL_PAGES без порога): точный SKU может иметь низкий pre-score
 * из-за сокращённого названия в выдаче.
 */
export function selectCardsToOpen<T extends { preScore: number }>(
  candidates: readonly T[],
  window: number,
  maxCards: number,
): T[] {
  if (candidates.length === 0 || maxCards <= 0) return [];
  const ranked = [...candidates].sort((a, b) => b.preScore - a.preScore);
  const best = ranked[0].preScore;
  return ranked.filter((c) => c.preScore >= best - window).slice(0, maxCards);
}

/**
 * Сумма компонентов breakdown (clamped 0..1) — для сверки с total в
 * enrich.check.ts (защита от дрейфа продублированных весов).
 */
export function breakdownSum(b: ScoreBreakdown): number {
  const raw =
    b.base +
    b.bundlePenalty +
    b.formAdjustment +
    b.kindPenalty +
    b.volumePenalty +
    b.shadePenalty;
  return round2(Math.min(1, Math.max(0, raw)));
}
