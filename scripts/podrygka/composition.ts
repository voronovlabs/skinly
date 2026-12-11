/**
 * Очистка/восстановление секции «Состав» Podrygka.
 *
 * ПРОБЛЕМА (root cause): на карточках Podrygka текст «Способ применения»
 * граничит с «Составом», и парсер секций затягивает ХВОСТ инструкции по
 * применению в начало состава. Пример (263978):
 *   «…Распределить лёгкими массирующими движениями… MIXIT LAB Atopyx С3
 *    Aqua, Butyrospermum Parkii (Shea) Butter, Glycerin, …»
 * Реальный INCI начинается с «Aqua…», а перед ним — дубль usage-текста.
 * Так загрязнено ~40% составов.
 *
 * РЕШЕНИЕ (детерминированное, без LLM): загрязнение — это ДУБЛЬ текста из
 * «Способ применения»/«Описание». Поэтому у состава, который НАЧИНАЕТСЯ с
 * прозы, срезаем ведущий префикс, совпадающий с usage/description; если
 * совпадение слабое — режем ведущие usage-предложения до начала INCI-ряда.
 *
 * ГАРАНТИЯ ТОЧЕЧНОСТИ: если состав НЕ начинается с прозы (обычный INCI, в т.ч.
 * русский/смешанный) — он возвращается КАК ЕСТЬ (только схлопывание пробелов
 * и срез хвостовых дисклеймеров производителя). Ни первое слово, ни «Aqua»
 * не хардкодятся.
 */

function cleanSpaces(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** Нормализация для сопоставления перекрытий: регистр, кавычки, пробелы у пунктуации. */
function matchKey(s: string): string {
  return cleanSpaces(s)
    .toLowerCase()
    .replace(/[«»"'`]/g, "")
    .replace(/\s*([.,;:()/\-–—])\s*/g, "$1");
}

/**
 * Граница предложения: русское/латинское слово + `.`/`!`/`?` (+ опц. кавычка)
 * + пробел + заглавная/цифра. INCI-списки (в т.ч. РУССКИЕ, разделённые
 * запятыми) таких границ НЕ содержат — поэтому это надёжный признак прозы,
 * а не состава. Именно наличие такой границы (а не словарь глаголов) — сигнал
 * загрязнения usage-текстом.
 */
const SENTENCE_BOUNDARY = /[а-яёa-z]{3,}[.!?]["»)]?\s+[А-ЯЁA-Z0-9]/;

/** Хвостовые дисклеймеры и UI-артефакты («…Подробнее», «Обзор от бренда»). */
const COMPOSITION_TRAILERS: RegExp[] = [
  /\*?\s*(производитель|изготовитель)\s+(оставляет за собой право|может)\s.*$/i,
  /\*?\s*состав\s+(может|указан)\s.*$/i,
  /\*?\s*актуальн\w+\s+состав\s.*$/i,
  /\*?\s*(точный|полный)\s+состав\s+(смотрите|указан)\s.*$/i,
  /[.\s]*подробнее[\s.].*$/i, // «… натрия хлорид. Подробнее» (\b не видит кириллицу в JS)
  /[.\s]*подробнее$/i,
  /[.\s]*обзор от бренда.*$/i,
];

/** Есть ли в составе граница предложения = проза (usage/описание) внутри поля. */
export function hasLeadingProse(comp: string): boolean {
  return SENTENCE_BOUNDARY.test(comp);
}

/**
 * Токен похож на ИНГРЕДИЕНТ (а не на прозу-предложение). Лениво: допускаем
 * ботанические/«Aqua with infusions of … Extract»/русские названия и скобки.
 * Отсекаем только явные фрагменты предложений (внутренняя граница `.` + Заглавная,
 * либо слишком длинный многословный кусок).
 */
function isIngredientToken(t: string): boolean {
  const s = t.trim();
  if (!s) return false;
  if (!/[A-Za-zА-Яа-я]/.test(s)) return false;
  if (/[.!?]\s+[А-ЯA-Z]/.test(s)) return false; // фрагмент из ≥2 предложений
  // Скобочные переводы («(экстракт цветка Кактуса)») не считаем словами —
  // они раздувают длину ботанических токенов «Aqua with infusion of: X (…)».
  const words = s.replace(/\([^)]*\)/g, " ").trim().split(/\s+/).filter(Boolean).length;
  return words <= 10;
}

/**
 * Строка — список ингредиентов? ≥3 запятых-токена, первый — ингредиент (не
 * проза), ≥50% токенов ингредиент-подобны. Русские comma-списки проходят.
 */
function isIngredientList(s: string): boolean {
  const toks = s.split(",").map((t) => t.trim()).filter(Boolean);
  if (toks.length < 3) return false;
  if (!isIngredientToken(toks[0])) return false; // первый токен не должен быть прозой
  const good = toks.filter(isIngredientToken).length / toks.length;
  return good >= 0.5;
}

/**
 * Срез по границе прозы: разделитель (конец предложения ИЛИ метка
 * «Состав:/Ingredients:»), после которого идёт список ингредиентов, А ПЕРЕД
 * которым — проза (не список). Берём САМЫЙ РАННИЙ такой разделитель = начало
 * INCI. Это защищает от точек/многоточий ВНУТРИ состава (например
 * «…вода, парфюмерная … композиция, …»): у такой границы префикс сам является
 * списком, поэтому она пропускается.
 */
function delimiterCut(comp: string): string | null {
  const re = /(?:[.!?…]["»)]?\s+)|(?:(?:^|\s)(?:состав(?:\s+продукта)?|ingredients?|inci)\s*[:：]\s*)/gi;
  const matches = [...comp.matchAll(re)];
  for (const m of matches) {
    const suffix = comp.slice(m.index! + m[0].length).trim();
    if (!isIngredientList(suffix)) continue;
    // Префикс перед границей должен быть прозой, а не хвостом того же INCI-списка.
    const prefixTail = comp.slice(Math.max(0, m.index! - 180), m.index!);
    if (isIngredientList(prefixTail)) continue;
    return suffix;
  }
  return null;
}

/**
 * Длина (в СЛОВАХ) ведущего префикса состава, который дословно встречается в
 * корпусе usage+description (непрерывно от начала). Для случая, когда INCI
 * приклеен к usage БЕЗ знака препинания («…Atopyx С3 Aqua, …»).
 */
function usageEchoWords(comp: string, usage: string, desc: string): number {
  const corpus = matchKey(`${usage ?? ""} \n ${desc ?? ""}`);
  if (!corpus) return 0;
  const words = comp.split(/\s+/);
  let best = 0;
  for (let i = 1; i <= Math.min(words.length, 160); i++) {
    const pref = matchKey(words.slice(0, i).join(" "));
    if (pref.length >= 6 && corpus.includes(pref)) best = i;
    else if (best > 0) break;
  }
  return best;
}

function stripTrailers(s: string): string {
  let t = s;
  for (const re of COMPOSITION_TRAILERS) t = t.replace(re, "").trim();
  return t;
}

function stripLeadLabel(s: string): string {
  return s.replace(/^(состав(\s+продукта)?|ингредиенты|ingredients|inci)\s*[:：]\s*/i, "");
}

/**
 * Главная функция: вернуть чистый INCI из (возможно загрязнённого) состава.
 *   - пустой вход → null;
 *   - НЕ начинается с прозы → как есть (пробелы + хвост-дисклеймеры);
 *   - начинается с прозы → срезать usage/desc-эхо, иначе usage-предложения
 *     до начала INCI-ряда; если INCI не найден вовсе → null (это был чистый
 *     usage-текст, ошибочно попавший в поле состава).
 */
export function recoverComposition(
  compositionRaw: string | null | undefined,
  usage?: string | null,
  description?: string | null,
): string | null {
  const comp0 = stripLeadLabel(cleanSpaces(compositionRaw));
  if (!comp0) return null;

  // Чистый состав (нет границ предложений = нет прозы) — не трогаем,
  // только хвостовые дисклеймеры. Русские comma-списки сюда попадают как есть.
  if (!hasLeadingProse(comp0)) {
    return cleanSpaces(stripTrailers(comp0)) || null;
  }

  let c = comp0;

  // 1) Срез по последней границе прозы (предложение/метка) → INCI-хвост.
  const cut = delimiterCut(c);
  if (cut) c = cut;

  // 2) Приклеенный без пунктуации INCI («…Atopyx С3 Aqua,…») — срез эха usage.
  if (hasLeadingProse(c)) {
    const k = usageEchoWords(c, usage ?? "", description ?? "");
    if (k >= 4) {
      c = c.split(/\s+/).slice(k).join(" ").replace(/^[\s,;.:—–-]+/, "").trim();
    }
  }

  c = stripLeadLabel(cleanSpaces(stripTrailers(c)));
  if (!c) return null;

  // Консервативный финал: НИКОГДА не обнуляем реальный список ингредиентов.
  if (isIngredientList(c)) return c;
  // Есть список, но с остатком прозы впереди — ещё одна ленивая попытка среза.
  const commaCount = c.split(",").filter((t) => t.trim()).length;
  if (hasLeadingProse(c)) {
    const pc = delimiterCut(c);
    if (pc) return pc;
  }
  // Списка нет вовсе (<3 запятых-токена) → это был usage-текст → состава нет.
  if (commaCount < 3) return null;
  // Иначе сохраняем содержимое (лучше немного прозы, чем потерять реальный INCI).
  return c;
}
