/**
 * Генерация поисковых запросов для barcodes.olegon.ru — автономная копия
 * Olegon-части scripts/magnit-cosmetic/query-builder.ts из Skinly
 * (buildOlegonSearchQueries + extractVolume; barcode-list-стратегия не нужна).
 *
 * Ключевое: НЕ удаляем тип товара («дезодорант», «шампунь»…) и форму выпуска
 * («стик», «спрей»…), сохраняем оттенки/тона и объём; бренд добавляется,
 * только если его нет в названии (не дублируется).
 */

/** Максимум запросов на товар. */
export const MAX_QUERIES = 3;

/** Служебные слова, которые мало помогают поиску по штрихкод-каталогу. */
const STOP_WORDS = new Set([
  "для",
  "уход",
  "ухода",
  "уходу",
  "средство",
  "средства",
  "женский",
  "женская",
  "женские",
  "женских",
  "мужской",
  "мужская",
  "мужские",
  "мужских",
  "парфюмированный",
  "парфюмированная",
  "парфюмированное",
  "парфюмированные",
  "защита",
  "защиты",
  "кожи",
  "кожей",
  "лица",
  "волос",
  "тела",
  "штук",
]);

/**
 * Объём/вес/количество: «50 мл» / «50ml» / «0.2 л» / «200 г» / «200гр» /
 * «200g» / «4 шт» / «4шт» / «4 штук». Более длинные единицы — раньше.
 */
const VOLUME_RE =
  /(\d+(?:[.,]\d+)?)\s*(мл|ml|штук|шт|гр|кг|kg|г|g|л|l)\.?(?![а-яёa-z])/gi;

const UNIT_CANON: Record<string, string> = {
  ml: "мл",
  мл: "мл",
  штук: "шт",
  шт: "шт",
  гр: "г",
  г: "г",
  g: "г",
  кг: "кг",
  kg: "кг",
  л: "л",
  l: "л",
};

/**
 * Извлечь из названия объём/вес/количество в нормализованном виде
 * («50 мл», «4 шт», «0.2 л»). Берётся первое вхождение; нет — null.
 */
export function extractVolume(name: string | null | undefined): string | null {
  if (!name) return null;
  VOLUME_RE.lastIndex = 0;
  const m = VOLUME_RE.exec(name);
  if (!m) return null;
  const n = m[1].replace(",", ".");
  const unit = UNIT_CANON[m[2].toLowerCase()] ?? m[2].toLowerCase();
  return `${n} ${unit}`;
}

/** Для сравнения токенов: lowercase + ё→е. */
function tokenKey(t: string): string {
  return t.toLowerCase().replace(/ё/g, "е");
}

/** Срезать пунктуацию по краям токена; №/%/+/-/. внутри сохраняются. */
function stripPunct(t: string): string {
  return t.replace(/^[«»"'(),.;:!?*]+|[«»"'(),.;:!?*]+$/g, "");
}

/** Токен линейки/модели/маркировки: латиница или цифры (Mach3, SPF50, №7, 03). */
function isLineToken(t: string): boolean {
  return /[a-z0-9]/i.test(t) || /№/.test(t);
}

/** Склейка частей запроса с нормализацией пробелов. */
function join(parts: Array<string | null>): string {
  return parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

export interface BuiltQueries {
  /** До MAX_QUERIES уникальных запросов, от строгого к широкому. Минимум 1. */
  queries: string[];
  /** Нормализованный объём/вес/количество («50 мл») или null. */
  volume: string | null;
}

/** Форм/тип-слова, которые Olegon-запросы обязаны СОХРАНЯТЬ. */
const OLEGON_FORM_WORDS = new Set([
  "стик",
  "спрей",
  "аэрозоль",
  "ролик",
  "шариковый",
  "твердый",
]);

/** Нормализовать единицы внутри строки: «50мл» → «50 мл», «4шт» → «4 шт». */
function normalizeVolumeUnits(s: string): string {
  VOLUME_RE.lastIndex = 0;
  return s.replace(
    VOLUME_RE,
    (_m, n: string, u: string) =>
      ` ${n.replace(",", ".")} ${UNIT_CANON[u.toLowerCase()] ?? u.toLowerCase()} `,
  );
}

/**
 * Поисковые запросы для barcodes.olegon.ru:
 *   1. Максимально полное очищенное название (бренд добавляется, только если
 *      его нет в названии):      «Дезодорант Old Spice Whitewater стик 50 мл»
 *   2. Бренд первым + ядро без служебных слов, с типом/формой + объём.
 *   3. Широкий: бренд + линейка (латиница/цифры/№, включая тона) + форм-слова.
 */
export function buildOlegonSearchQueries(
  brand: string | null,
  name: string,
): BuiltQueries {
  const volume = extractVolume(name);

  const brandKeys = new Set(
    (brand ?? "")
      .split(/\s+/)
      .map((t) => tokenKey(stripPunct(t)))
      .filter(Boolean),
  );
  const nameTokenKeys = new Set(
    name.split(/\s+/).map((t) => tokenKey(stripPunct(t))).filter(Boolean),
  );
  const nameHasBrand =
    brandKeys.size > 0 && [...brandKeys].every((k) => nameTokenKeys.has(k));

  // 1: полное название, только нормализация единиц/пробелов (+бренд при отсутствии).
  const q1 = join([nameHasBrand ? null : brand, normalizeVolumeUnits(name)]);

  // Ядро: без бренда, без объёма, без стоп-слов; тип/форма/тона СОХРАНЯЮТСЯ.
  VOLUME_RE.lastIndex = 0;
  const restNoVolume = name.replace(VOLUME_RE, " ");
  const seen = new Set<string>();
  const core: string[] = [];
  for (const raw of restNoVolume.split(/\s+/)) {
    const t = stripPunct(raw);
    if (!t) continue;
    const key = tokenKey(t);
    if (brandKeys.has(key)) continue;
    if (STOP_WORDS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    core.push(t);
  }

  // 2: бренд первым + ядро + объём.
  const q2 = join([brand, ...core, volume]);

  // 3: бренд + токены линейки/маркировки + форм-слова; если пусто — 2 первых токена ядра.
  const lineAndForm = core.filter(
    (t) => isLineToken(t) || OLEGON_FORM_WORDS.has(tokenKey(t)),
  );
  const broad = lineAndForm.length > 0 ? lineAndForm : core.slice(0, 2);
  const q3 = join([brand, ...broad]);

  const queries: string[] = [];
  const uniq = new Set<string>();
  for (const q of [q1, q2, q3]) {
    if (!q) continue;
    const key = q.toLowerCase();
    if (uniq.has(key)) continue;
    uniq.add(key);
    queries.push(q);
    if (queries.length >= MAX_QUERIES) break;
  }
  if (queries.length === 0) {
    const q = join([brand, name]);
    if (q) queries.push(q);
  }
  return { queries, volume };
}
