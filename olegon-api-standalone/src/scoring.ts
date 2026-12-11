/**
 * Scoring с breakdown'ом поверх боевого scoreOlegonCandidate.
 *
 * Итоговый score НЕ пересчитывается заново: authoritative-значение берётся из
 * scoreOlegonCandidate (shared/scoring-core — копия боевого скоринга Skinly). Здесь дополнительно раскладываются
 * компоненты (base + штрафы/бонусы) для сохранения в JSONL: веса импортируются из
 * shared/scoring-core, а enrich.check.ts гарантирует, что сумма компонентов
 * сходится с authoritative-числом.
 */

import {
  BONUS_FORM_MATCH,
  classifyOlegonCandidates,
  detectBundleOrMultiProduct,
  extractShade,
  formsOf,
  kindsOf,
  MATCH_THRESHOLD,
  parseVolume,
  PENALTY_BUNDLE,
  PENALTY_FORM_CONFLICT,
  PENALTY_KIND_CONFLICT,
  PENALTY_SHADE_MISMATCH,
  PENALTY_VOLUME_MISMATCH,
  scoreCandidate,
  scoreOlegonCandidate,
  volumesOf,
  type BarcodeCandidate,
  type MatchStatus,
  type QueryInput,
} from "./shared/scoring-core";
import type { ScoreBreakdown } from "./types";

const round2 = (n: number): number => Math.round(n * 100) / 100;

const volumeLabel = (v: ReturnType<typeof parseVolume>): string | null =>
  v ? `${v.n} ${v.unit}` : null;

/**
 * Оценить кандидата (по названию) против товара и вернуть детальный breakdown.
 * `total` всегда равен scoreOlegonCandidate(input, cand) — см. шапку файла.
 */
export function scoreWithBreakdown(
  input: QueryInput,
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

/* ───────── card-стратегия: симуляция итога ДО платных карточек ─────────
 *
 * Ключевой факт API-пайплайна: карточка (searchbbyid) возвращает ТОЛЬКО
 * штрихкод и НЕ влияет на score (score считается по bestName из выдачи
 * поиска). Значит итоговую классификацию можно предсказать сразу после
 * search — с точностью до валидности EAN и совпадения EAN у дубликатов.
 * Карточки открываются лишь когда они способны изменить решение:
 *   - симуляция = matched  → одна карточка победителя (подтвердить EAN);
 *   - симуляция = ambiguous → 0 карточек, КРОМЕ twin-check (топ-кандидаты —
 *     вероятные дубликаты одной карточки: их EAN могут совпасть → strong);
 *   - симуляция = not_found → 0 карточек.
 */

/** Кандидат для симуляции (id + лучшее название из выдачи). */
export interface SimCandidate {
  id: string;
  bestName: string;
  preScore: number;
}

export interface SimulatedOutcome {
  status: MatchStatus;
  /** id кандидата-победителя при status=matched, иначе null. */
  winnerId: string | null;
  score: number;
}

/**
 * Синтетический валидный EAN-13 (уникальный на индекс) — для прогона
 * classifyOlegonCandidates до открытия карточек. Префикс 2xx — внутренний
 * диапазон GTIN, с реальными EAN не пересекается.
 */
export function makeSyntheticEan(i: number): string {
  const body = String(200000000000 + i).slice(0, 12);
  const digits = body.split("").map(Number);
  let sum = 0;
  for (let j = digits.length - 1, pos = 1; j >= 0; j--, pos++) {
    sum += digits[j] * (pos % 2 === 1 ? 3 : 1);
  }
  return body + String((10 - (sum % 10)) % 10);
}

/**
 * Симуляция итоговой классификации по preScore (та же боевая
 * classifyOlegonCandidates: порог 0.6, margin 0.15, наборы, single ≥ 0.5) в
 * предположении «каждая карточка вернёт валидный уникальный EAN».
 */
export function simulateClassification(
  input: QueryInput,
  cands: readonly SimCandidate[],
): SimulatedOutcome {
  const synth: BarcodeCandidate[] = cands.map((c, i) => ({
    barcode: makeSyntheticEan(i),
    name: c.bestName,
    unit: null,
    rating: null,
  }));
  const res = classifyOlegonCandidates(input, synth);
  let winnerId: string | null = null;
  if (res.status === "matched" && res.barcode) {
    const idx = synth.findIndex((s) => s.barcode === res.barcode);
    winnerId = idx >= 0 ? cands[idx].id : null;
  }
  return { status: res.status, winnerId, score: res.score };
}

/**
 * Сигнатура SKU по названию: объём + оттенок + вид + форма + признак набора.
 * Совпадение сигнатур у топ-кандидатов — признак дубликатов одной карточки.
 */
export function skuSignature(name: string): string {
  const v = parseVolume(name);
  return JSON.stringify({
    volume: v ? `${v.n} ${v.unit}` : null,
    shade: extractShade(name),
    kinds: [...kindsOf(name)].sort(),
    forms: [...formsOf(name)].sort(),
    bundle: detectBundleOrMultiProduct(name),
  });
}

/**
 * Twin-check: симуляция дала ambiguous из-за нескольких сильных кандидатов
 * без отрыва, но их SKU-сигнатуры ИДЕНТИЧНЫ — вероятно, это дубликаты одной
 * карточки товара, и их карточки схлопнутся в один EAN → strong.
 * Возвращает id для открытия (по убыванию preScore) либо [] — если сильных
 * меньше 2, больше maxTwinCards (слишком дорого/подозрительно) или
 * сигнатуры различаются (открывать бессмысленно — останется ambiguous).
 */
export function selectTwinCandidates(
  input: QueryInput,
  cands: readonly SimCandidate[],
  maxTwinCards: number,
): string[] {
  if (maxTwinCards < 2) return [];
  const inputIsBundle = detectBundleOrMultiProduct(input.title ?? "");
  const strong = cands.filter(
    (c) =>
      c.preScore >= MATCH_THRESHOLD &&
      (inputIsBundle || !detectBundleOrMultiProduct(c.bestName)),
  );
  if (strong.length < 2 || strong.length > maxTwinCards) return [];
  const sig = skuSignature(strong[0].bestName);
  if (!strong.every((c) => skuSignature(c.bestName) === sig)) return [];
  return [...strong].sort((a, b) => b.preScore - a.preScore).map((c) => c.id);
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
