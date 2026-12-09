/**
 * ProductCategory-маппинг для Podrygka — PATH-FIRST.
 *
 * Это ОТДЕЛЬНАЯ задача от source relevance (relevance.ts). Сюда попадают
 * только уже релевантные товары; задача — выбрать существующую категорию
 * enum Skinly. Правила приоритета:
 *   1) Podrygka category path (lvl3 → lvl2) — основной сигнал типа товара;
 *   2) конкретный ТИП продукта из названия (форма средства) — только там, где
 *      он специфичнее пути (патчи, мист, салфетки, средства для ванны/душа/мыло);
 *   3) бренд и маркетинговые слова НЕ влияют на категорию.
 *
 * Enum `ProductCategory` не расширяем. Если подходящей категории нет
 * (гель для душа, мыло, средства для ванны, автозагар, после-укусов и т.п.) —
 * это корректный `OTHER`, а не повод выкидывать товар (тот факт решается в
 * relevance.ts, не здесь).
 *
 * Почему не берём общий magnit-cosmetic mapper: он матчит РЕГЭКСПАМИ по
 * полному имени, из-за чего бренд `ESSENCE` в названии патчей давал категорию
 * `ESSENCE`, а `essence`/`cleanser`-слова в марк-тексте ломали тип. Здесь
 * первичен путь каталога, а имя — только по строгим формам средства.
 */

import type { ProductCategory } from "@prisma/client";

/**
 * Путь категории Podrygka → ProductCategory. Ключ — "lvl1/lvl2/lvl3" или
 * "lvl1/lvl2". Значение "REFINE" = путь неоднозначен, решаем по имени.
 */
const PATH_CATEGORY: Record<string, ProductCategory | "REFINE"> = {
  // ── УХОД ЗА ЛИЦОМ ──
  "ukhod/litso/kremy": "MOISTURIZER",
  "ukhod/litso/syvorotki": "SERUM",
  "ukhod/litso/toniki_i_losony": "TONER",
  "ukhod/litso/umyvanie": "CLEANSER",
  "ukhod/litso/maski": "MASK",
  "ukhod/litso/glaza": "EYE_CREAM",
  "ukhod/litso/patchi": "EYE_CREAM",
  "ukhod/litso/skraby_i_pilingi": "EXFOLIANT",
  "ukhod/litso/dlya_snyatiya_makiyazha": "CLEANSER", // демакияж = класс очищения
  "ukhod/litso/guby": "LIP_CARE",
  "ukhod/litso/dlya_problemnoi_kozhi": "TREATMENT",
  "ukhod/litso": "REFINE",

  // ── УХОД ЗА ТЕЛОМ ──
  "ukhod/telo/pitanie_i_uvlazhnenie": "MOISTURIZER",
  "ukhod/telo/sredstva_dlya_ruk": "MOISTURIZER",
  "ukhod/telo/sredstva_dlya_nog": "MOISTURIZER",
  "ukhod/telo/skraby_i_pilingi": "EXFOLIANT",
  // очищение тела и ванна — в enum нет подходящей категории (CLEANSER = для лица)
  "ukhod/telo/geli_i_krema_dlya_dusha": "OTHER",
  "ukhod/telo/mylo": "OTHER",
  "ukhod/telo/pena_sol_masla_dlya_vanny": "OTHER",
  "ukhod/telo": "REFINE",

  // ── ЗАГАР ──
  "ukhod/zagar/zashchita_ot_solntsa": "SUNSCREEN",
  "ukhod/zagar/posle_zagara": "MOISTURIZER", // после-загара = успокаивающий leave-on
  "ukhod/zagar/avtozagar": "OTHER",
  "ukhod/zagar/aktivatsiya_zagara": "OTHER",
  "ukhod/zagar": "OTHER",

  // ── ДЕТИ ──
  "dlya_detei/zashchita_ot_solntsa": "SUNSCREEN",
  "dlya_detei/sredstva_po_ukhodu": "REFINE",
};

/**
 * Строгие сигналы ТИПА средства из названия (форма продукта, не бренд).
 * Применяются ПЕРЕД путём, когда тип в названии специфичнее рубрики
 * (патчи в «глаза», мист в «питании», салфетки в «демакияже»).
 * Порядок = приоритет. Все паттерны — по русским словам-формам средства.
 */
interface TypeRule {
  re: RegExp;
  category: ProductCategory;
}
// Границы слова заданы явными lookahead/lookbehind по НЕ-буквенным символам:
// JS `\b` без флага u не видит кириллицу (после «мист»+пробел границы нет).
const B = "(?:^|[^а-яёa-z])"; // левая граница
const E = "(?=[^а-яёa-z]|$)"; // правая граница
const NAME_TYPE_OVERRIDES: TypeRule[] = [
  { re: new RegExp(`${B}патч`, "i"), category: "EYE_CREAM" },
  { re: new RegExp(`${B}мист${E}|термальн\\w*\\s+вода|гидролат`, "i"), category: "MIST" },
  { re: /салфетк/i, category: "OTHER" }, // матирующие/очищающие салфетки — не cleanser
  { re: /бомбочк|соль для ванн|пена для ванн|масл[оа] для ванн|для ванны|гель[- ]?пена|гель для душа|пена для душа|скраб для душа/i, category: "OTHER" },
  { re: new RegExp(`${B}мыло${E}`, "i"), category: "OTHER" },
];

/**
 * Мягкий разбор по имени для REFINE-путей (когда путь не задаёт тип).
 * Только формы leave-on skincare; иначе null → OTHER.
 */
function refineByName(n: string): ProductCategory | null {
  if (/сыворотк/i.test(n)) return "SERUM";
  if (/тонер|тоник для лица/i.test(n)) return "TONER";
  if (/пенка для умыв|гель для умыв|мицелляр|молочко для умыв|гидрофильн\w* масл/i.test(n)) return "CLEANSER";
  if (/маска для лица/i.test(n)) return "MASK";
  if (/скраб для лица|пилинг для лица/i.test(n)) return "EXFOLIANT";
  if (/патч/i.test(n)) return "EYE_CREAM";
  if (/бальзам для губ|уход за губами|масло для губ|помад/i.test(n)) return "LIP_CARE";
  if (/точечн\w* (гель|средств|уход)|анти-?акне|против прыщей|stop acne/i.test(n)) return "TREATMENT";
  if (/солнцезащит|\bspf ?\d/i.test(n)) return "SUNSCREEN";
  // leave-on крем/лосьон/молочко для кожи → увлажнение
  if (/крем для (лица|тела|рук|ног)|лосьон для тела|молочко для тела|флюид/i.test(n)) return "MOISTURIZER";
  return null;
}

export function mapPodrygkaCategory(
  pathCategories: readonly string[],
  name: string,
): ProductCategory {
  const path = pathCategories.map((s) => s.toLowerCase());
  const n = name.toLowerCase();

  // 1) Строгие сигналы типа из названия (специфичнее пути)
  for (const rule of NAME_TYPE_OVERRIDES) {
    if (rule.re.test(n)) return rule.category;
  }

  // 2) Путь каталога: lvl3 → lvl2
  const key3 = path.slice(0, 3).join("/");
  const key2 = path.slice(0, 2).join("/");
  const base = PATH_CATEGORY[key3] ?? PATH_CATEGORY[key2];
  if (base && base !== "REFINE") return base;

  // 3) REFINE / неизвестный путь → по имени, иначе OTHER
  return refineByName(n) ?? "OTHER";
}
