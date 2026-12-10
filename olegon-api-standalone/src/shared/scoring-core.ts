/**
 * Ядро скоринга — автономная копия чистых функций из Skinly:
 *   - базовый scoreCandidate: scripts/farera/barcode-list.ts;
 *   - Olegon-скоринг (scoreOlegonCandidate, наборы, вид/форма, оттенки,
 *     classifyOlegonCandidates, pickBestCandidateName): scripts/farera/olegon.ts
 *     (только pure-функции, без Playwright/cheerio).
 *
 * Логика скопирована 1:1 — это тот же боевой скоринг production-пайплайна
 * Skinly. При изменении оригинала копию нужно синхронизировать вручную.
 */

import { isValidEan } from "./ean";

/* ───────── базовые типы ───────── */

export interface BarcodeCandidate {
  barcode: string;
  name: string;
  unit: string | null;
  rating: number | null;
  /** Заполняется на этапе scoring. */
  score?: number;
}

export type MatchStatus = "matched" | "ambiguous" | "not_found";

export interface QueryInput {
  brand: string | null;
  title: string | null;
  volume: string | null;
}

/* ───────── базовый scoring (barcode-list.ts) ───────── */

/** Порог уверенного матча. */
export const MATCH_THRESHOLD = 0.6;
/** Менее строгий порог, когда результат ровно один. */
const SINGLE_RESULT_THRESHOLD = 0.5;

const STOPWORDS = new Set([
  "для",
  "и",
  "с",
  "в",
  "на",
  "от",
  "по",
  "the",
  "for",
  "and",
  "with",
]);

function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(s: string): string[] {
  return normalizeText(s)
    .split(" ")
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

/** Бренд без странового суффикса в скобках: «Aravia (Россия)» → «Aravia». */
function brandCore(brand: string): string {
  return brand.replace(/\(.*?\)/g, " ").trim();
}

export interface VolumeParsed {
  n: number;
  unit: string;
}

export function parseVolume(s: string | null | undefined): VolumeParsed | null {
  if (!s) return null;
  const m = s.match(/(\d+(?:[.,]\d+)?)\s*(мл|ml|мг|л|гр|г|g|шт)(?![а-яёa-z])/i);
  if (!m) return null;
  let unit = m[2].toLowerCase();
  if (unit === "ml") unit = "мл";
  if (unit === "g" || unit === "гр") unit = "г";
  return { n: parseFloat(m[1].replace(",", ".")), unit };
}

/**
 * Оценка одного кандидата. Возвращает score 0..1.
 * Веса: brand 0.4, пересечение слов названия 0.4, объём 0.2.
 * Если объёма нет — вес объёма перераспределяется на brand+title.
 */
export function scoreCandidate(input: QueryInput, cand: BarcodeCandidate): number {
  const nameNorm = normalizeText(cand.name);
  const nameTokens = new Set(tokenize(cand.name));

  // brand
  let brandScore = 0;
  if (input.brand) {
    const bTokens = tokenize(brandCore(input.brand));
    if (bTokens.length > 0) {
      const hit = bTokens.filter((t) => nameNorm.includes(t)).length;
      brandScore = hit / bTokens.length;
    }
  }

  // title overlap
  let titleScore = 0;
  if (input.title) {
    const tTokens = tokenize(input.title).filter((t) => !/^\d+$/.test(t));
    if (tTokens.length > 0) {
      const hit = tTokens.filter((t) => nameTokens.has(t)).length;
      titleScore = hit / tTokens.length;
    }
  }

  // volume
  const pv = parseVolume(input.volume ?? input.title);
  const cv = parseVolume(cand.name);
  let volScore = 0;
  let volWeighted = true;
  if (pv && cv) {
    if (pv.n === cv.n && pv.unit === cv.unit) volScore = 1;
    else if (pv.n === cv.n) volScore = 0.6;
    else volScore = 0;
  } else {
    volWeighted = false;
  }

  if (volWeighted) {
    return round2(brandScore * 0.4 + titleScore * 0.4 + volScore * 0.2);
  }
  return round2(brandScore * 0.5 + titleScore * 0.5);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/* ───────── Olegon-scoring (farera/olegon.ts, pure-часть) ───────── */

/** Отрыв первого от второго сильного кандидата для matched при ≥2 сильных. */
export const MATCH_MARGIN = 0.15;

/**
 * Объёмы/веса в названии БЕЗ «шт» (штуки — количество в мультипаке одного
 * SKU, а не второй товар: «МЫЛО 4ШТ 75Г» — один товар).
 */
const VOLUME_ALL_RE = /(\d+(?:[.,]\d+)?)\s*(мл|ml|гр|г|g|кг|kg|л|l)(?![а-яёa-z])/gi;

/** Множество РАЗНЫХ объёмов из названия (числа; «50МЛ … 250МЛ» → {50, 250}). */
export function volumesOf(name: string): Set<number> {
  const seen = new Set<number>();
  for (const m of name.matchAll(VOLUME_ALL_RE)) {
    seen.add(parseFloat(m[1].replace(",", ".")));
  }
  return seen;
}

/** Сколько РАЗНЫХ объёмов упомянуто в названии («50МЛ … 250МЛ» → 2). */
export function countDistinctVolumes(name: string): number {
  return volumesOf(name).size;
}

/** lowercase, ё→е, всё кроме букв/цифр → пробел, токены. */
function normTokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^a-zа-я0-9]+/gi, " ")
    .split(" ")
    .filter(Boolean);
}

/**
 * «Якоря» вида товара. Несколько РАЗНЫХ видов в одном названии — признак
 * набора; вид кандидата, не пересекающийся с видом товара, — конфликт.
 * NB: «стик»/«твердый» — форм-фактор дезодоранта, НЕ отдельный вид.
 */
const KIND_ANCHORS: Record<string, (t: string) => boolean> = {
  deo: (t) => t.startsWith("дезодорант") || t === "дез" || t.startsWith("антиперс"),
  gel: (t) => t === "гель" || t === "геля",
  lotion: (t) => t.startsWith("лосьон"),
  shampoo: (t) => t.startsWith("шампун"),
  balm: (t) => t.startsWith("бальзам"),
  soap: (t) => t === "мыло",
  foam: (t) => t === "пена",
  razor: (t) => t.startsWith("станок") || t.startsWith("бритв"),
  blades: (t) => t.startsWith("кассет"),
};

/** Виды товара, упомянутые в тексте. */
export function kindsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of normTokens(text)) {
    for (const [kind, match] of Object.entries(KIND_ANCHORS)) {
      if (match(t)) out.add(kind);
    }
  }
  return out;
}

/** Форм-факторы дезодоранта: стик ≠ спрей/аэрозоль ≠ ролик. */
const FORM_GROUPS: Record<string, (t: string) => boolean> = {
  stick: (t) => t === "стик" || t === "тв" || t.startsWith("тверд"),
  spray: (t) => t.startsWith("спрей") || t.startsWith("аэрозол"),
  roll: (t) => t.startsWith("ролик") || t.startsWith("шарик") || t === "ролл",
};

/** Форм-факторы, упомянутые в тексте. */
export function formsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of normTokens(text)) {
    for (const [form, match] of Object.entries(FORM_GROUPS)) {
      if (match(t)) out.add(form);
    }
  }
  return out;
}

/** «тип/тип» — два вида товара через слэш («СТИК/ГЕЛЬ», «50МЛ/ГЕЛЬ»). */
const TYPE_SLASH_RE =
  /(стик|гель|спрей|аэрозол\w*|лосьон\w*|шампун\w*|бальзам\w*|мыло|пена|дез\w*|антиперс\w*|мл|гр?)\s*\.?\s*\/\s*(стик|гель|спрей|аэрозол\w*|лосьон\w*|шампун\w*|бальзам\w*|мыло|пена|дез\w*|антиперс\w*)/i;

/**
 * Набор / объединённая позиция нескольких товаров в одном названии.
 * Маркеры: «П/Н», «НАБОР», «ПОДАРОЧН…», «+», «тип/тип», несколько РАЗНЫХ
 * объёмов, несколько РАЗНЫХ видов товара. Такой кандидат никогда не получает
 * auto-matched (максимум ambiguous), если сам исходный товар — не набор.
 */
export function detectBundleOrMultiProduct(name: string): boolean {
  if (/(^|[\s"(])п\/н[\s.)]/i.test(` ${name} `)) return true;
  if (/(^|[\s"(])набор([\s")]|$|:)/i.test(` ${name} `)) return true;
  if (/подарочн/i.test(name)) return true;
  if (name.includes("+")) return true;
  if (TYPE_SLASH_RE.test(name)) return true;
  if (countDistinctVolumes(name) >= 2) return true;
  if (kindsOf(name).size >= 2) return true;
  return false;
}

/** «тон 08» / «оттенок 1-0» / standalone «3-65» (но не «50-60МЛ»). */
const SHADE_PREFIX_RE = /(?:тон|оттенок|ton)[\s№.]*([a-zа-яё]?\d{1,3}(?:[.\-/]\d{1,3})?)/i;
const SHADE_STANDALONE_RE =
  /(?<![\d.,-])(\d{1,2}[.-]\d{1,3})(?!\s*(?:мл|ml|гр|г|g|кг|kg|л|l|шт|%))(?!\d)/i;

/*
 * РАСШИРЕНИЕ относительно копии Skinly: алфавитно-цифровые оттенки без
 * префикса «тон» — «3.N», «3N» (цифры+буква) и «N4», «R3» (буква+цифры).
 * Такие тона L'Oréal/Garnier и т.п. раньше не извлекались вовсе → кандидаты
 * с чужим оттенком не штрафовались. Защита от ложных срабатываний:
 *   - буквенная часть — РОВНО один символ («Mach3», «SPF50» не матчатся);
 *   - буквы-единицы (г/л/g/l) исключены («40г», «5l» — вес/объём);
 *   - цифровая часть ≤ 2 цифр («200г» не матчится).
 * Нормализация: lowercase, разделители убираются («3.N» ≡ «3N» → «3n»).
 */
const SHADE_ALNUM_DIGIT_LETTER_RE = /^(\d{1,2})\.?([a-zа-яё])$/i; // 3N, 3.N
const SHADE_ALNUM_LETTER_DIGIT_RE = /^([a-zа-яё])(\d{1,2})$/i; // N4, R3
const SHADE_UNIT_LETTERS = new Set(["г", "л", "g", "l"]);

function extractAlnumShade(text: string): string | null {
  for (const raw of text.split(/\s+/)) {
    const t = raw.replace(/^[«»"'(),.;:!?*]+|[«»"'(),.;:!?*]+$/g, "");
    let m = SHADE_ALNUM_DIGIT_LETTER_RE.exec(t);
    if (m && !SHADE_UNIT_LETTERS.has(m[2].toLowerCase())) {
      return `${parseInt(m[1], 10)}${m[2].toLowerCase()}`;
    }
    m = SHADE_ALNUM_LETTER_DIGIT_RE.exec(t);
    if (m && !SHADE_UNIT_LETTERS.has(m[1].toLowerCase())) {
      return `${m[1].toLowerCase()}${parseInt(m[2], 10)}`;
    }
  }
  return null;
}

/** Нормализованный тон/оттенок из текста или null. */
export function extractShade(text: string): string | null {
  const m = SHADE_PREFIX_RE.exec(text) ?? SHADE_STANDALONE_RE.exec(text);
  if (!m) return extractAlnumShade(text);
  return m[1]
    .toLowerCase()
    .replace(",", ".")
    .split(/([.\-/])/)
    .map((part) => (/^\d+$/.test(part) ? String(parseInt(part, 10)) : part))
    .join("");
}

/** Штрафы/бонусы поверх базового scoreCandidate. */
export const PENALTY_BUNDLE = 0.3;
export const PENALTY_FORM_CONFLICT = 0.25;
export const PENALTY_KIND_CONFLICT = 0.25;
export const PENALTY_VOLUME_MISMATCH = 0.2;
export const PENALTY_SHADE_MISMATCH = 0.35;
export const BONUS_FORM_MATCH = 0.05;

/**
 * Оценка кандидата для Olegon: scoreCandidate + штрафы за набор, конфликт
 * вида товара, конфликт форм-фактора, несовпадение объёма и тона/оттенка;
 * небольшой бонус за совпавший форм-фактор. 0..1.
 */
export function scoreOlegonCandidate(input: QueryInput, cand: BarcodeCandidate): number {
  let s = scoreCandidate(input, cand);

  const inputIsBundle = detectBundleOrMultiProduct(input.title ?? "");
  const candIsBundle = detectBundleOrMultiProduct(cand.name);
  if (candIsBundle && !inputIsBundle) s -= PENALTY_BUNDLE;

  const inForms = formsOf(input.title ?? "");
  const candForms = formsOf(cand.name);
  if (inForms.size > 0 && candForms.size > 0) {
    if ([...inForms].some((f) => candForms.has(f))) s += BONUS_FORM_MATCH;
    else s -= PENALTY_FORM_CONFLICT;
  }

  const inKinds = kindsOf(input.title ?? "");
  const candKinds = kindsOf(cand.name);
  if (
    inKinds.size > 0 &&
    candKinds.size > 0 &&
    ![...inKinds].some((k) => candKinds.has(k))
  ) {
    s -= PENALTY_KIND_CONFLICT;
  }

  // Объём: набор-против-набора — множества объёмов; одиночный SKU — первый.
  if (inputIsBundle && candIsBundle) {
    const iv = volumesOf(input.volume ?? input.title ?? "");
    const cvs = volumesOf(cand.name);
    if (iv.size > 0 && cvs.size > 0 && ![...iv].some((v) => cvs.has(v))) {
      s -= PENALTY_VOLUME_MISMATCH;
    }
  } else {
    const pv = parseVolume(input.volume ?? input.title);
    const cv = parseVolume(cand.name);
    if (pv && cv && pv.n !== cv.n) s -= PENALTY_VOLUME_MISMATCH;
  }

  const pShade = extractShade(input.title ?? "");
  const cShade = extractShade(cand.name);
  if (pShade && cShade && pShade !== cShade) s -= PENALTY_SHADE_MISMATCH;

  return Math.round(Math.min(1, Math.max(0, s)) * 100) / 100;
}

/**
 * Лучшее название кандидата: из всех вариантов наименования выбирается то,
 * что даёт максимальный score против товара (все варианты — названия ОДНОГО
 * товара/EAN, это не cherry-picking).
 */
export function pickBestCandidateName(
  input: QueryInput,
  names: string[],
): { name: string; score: number } {
  let best = { name: names[0] ?? "", score: -1 };
  for (const name of names) {
    if (!name) continue;
    const score = scoreOlegonCandidate(input, { barcode: "", name, unit: null, rating: null });
    if (score > best.score) best = { name, score };
  }
  return best;
}

/* ───────── классификация ───────── */

export interface ClassifyResult {
  status: MatchStatus;
  barcode: string | null;
  matchedName: string | null;
  score: number;
  /** Все кандидаты со score, отсортированы по убыванию. */
  candidates: BarcodeCandidate[];
}

/**
 * Классификация кандидатов (тот же контракт, что в Skinly):
 *   - 0 кандидатов → not_found;
 *   - НАБОР никогда не auto-matched (максимум ambiguous), если товар не набор;
 *   - единственный кандидат: валидный EAN, score ≥ 0.5, не набор → matched;
 *   - ровно один сильный (≥ MATCH_THRESHOLD + валидный EAN) → matched;
 *   - ≥2 сильных РАЗНЫХ EAN → matched топ-1 только при отрыве ≥ MATCH_MARGIN;
 *   - иначе ambiguous.
 */
export function classifyOlegonCandidates(
  input: QueryInput,
  candidates: BarcodeCandidate[],
): ClassifyResult {
  const scored = candidates
    .map((c) => ({ ...c, score: scoreOlegonCandidate(input, c) }))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (scored.length === 0) {
    return { status: "not_found", barcode: null, matchedName: null, score: 0, candidates: [] };
  }

  const inputIsBundle = detectBundleOrMultiProduct(input.title ?? "");
  const matchable = (c: BarcodeCandidate): boolean =>
    inputIsBundle || !detectBundleOrMultiProduct(c.name);

  const best = scored[0];
  const strong = scored.filter(
    (c) => (c.score ?? 0) >= MATCH_THRESHOLD && isValidEan(c.barcode) && matchable(c),
  );

  if (
    scored.length === 1 &&
    isValidEan(best.barcode) &&
    (best.score ?? 0) >= SINGLE_RESULT_THRESHOLD &&
    matchable(best)
  ) {
    return {
      status: "matched",
      barcode: best.barcode,
      matchedName: best.name,
      score: best.score ?? 0,
      candidates: scored,
    };
  }

  if (strong.length === 1) {
    return {
      status: "matched",
      barcode: strong[0].barcode,
      matchedName: strong[0].name,
      score: strong[0].score ?? 0,
      candidates: scored,
    };
  }

  if (strong.length >= 2) {
    const margin = (strong[0].score ?? 0) - (strong[1].score ?? 0);
    if (margin >= MATCH_MARGIN) {
      return {
        status: "matched",
        barcode: strong[0].barcode,
        matchedName: strong[0].name,
        score: strong[0].score ?? 0,
        candidates: scored,
      };
    }
  }

  return {
    status: "ambiguous",
    barcode: null,
    matchedName: null,
    score: best.score ?? 0,
    candidates: scored,
  };
}
