/**
 * Source relevance для Podrygka — «нужно ли вообще импортировать этот товар
 * в Skinly», по СТРУКТУРЕ КАТАЛОГА (path категорий из URL карточки), а НЕ по
 * ключевым словам в названии.
 *
 * Это ОТДЕЛЬНАЯ задача от ProductCategory-маппинга (в какую enum-категорию
 * Skinly товар попадёт — см. magnit-cosmetic/categories.ts). `OTHER` там НЕ
 * означает «нерелевантен»: релевантный skincare без подходящего enum остаётся
 * в каталоге как OTHER — это вопрос маппинга, а не выброса.
 *
 * Почему по path, а не по имени: в каталоге Podrygka
 * `dlya_detei/zashchita_ot_solntsa/…-spf-50-…` — это солнцезащита (нужна), а
 * `dlya_detei/zubnye_pasty/…` — зубная паста (не нужна). По названию «детский»
 * их не различить; по пути — тривиально и детерминированно.
 *
 * Решения (`decision`):
 *   allow  — импортируем (skincare / уход за кожей, есть состав, наносится на кожу);
 *   review — есть состав, но принадлежность к Skinly требует решения человека
 *            (декоративный макияж, волосы, парфюмерия, мужские средства);
 *            по умолчанию НЕ импортируем, но помечаем отдельно, не как мусор;
 *   deny   — заведомо не наш ассортимент (аксессуары, быт. химия, зуб. щётки,
 *            станки/кассеты, прокладки, полость рта и т.п.).
 *
 * Гранулярность правил — уровень пути (lvl1/lvl2/lvl3). Выигрывает САМОЕ
 * ДЛИННОЕ (специфичное) совпадение префикса, поэтому точечные исключения
 * внутри разрешённой ветки (`ukhod/telo/dezodoranty` → deny) переопределяют
 * более общее правило (`ukhod/telo` → allow).
 */

export type RelevanceDecision = "allow" | "review" | "deny";

export interface RelevanceRule {
  /** Префикс пути категорий: ["ukhod","telo"] матчит ukhod/telo/**. */
  prefix: string[];
  decision: RelevanceDecision;
  /** Короткое обоснование — попадает в отчёт/skip. */
  reason: string;
  /**
   * Категория содержит и релевантные, и нет → после получения карточки
   * допустима вторичная проверка (см. mixedGuard в normalize).
   */
  mixed?: boolean;
}

/**
 * ЯВНЫЙ allowlist путей Podrygka. Порядок значения не имеет — матч идёт по
 * самому длинному совпавшему префиксу. Все проценты/числа — на срезе sitemap
 * от 2026-08-16 (18 258 карточек), см. docs и summary.
 */
export const RELEVANCE_RULES: readonly RelevanceRule[] = [
  /* ─────────── УХОД ЗА ЛИЦОМ — ядро skincare (allow) ─────────── */
  { prefix: ["ukhod", "litso"], decision: "allow", reason: "уход за лицом (skincare)" },

  /* ─────────── УХОД ЗА ТЕЛОМ — allow, с точечными исключениями ─────────── */
  // Исключения специфичнее, поэтому переопределяют ukhod/telo → allow.
  { prefix: ["ukhod", "telo", "mochalki_i_gubki"], decision: "deny", reason: "мочалки/губки — аксессуар без состава" },
  { prefix: ["ukhod", "telo", "dezodoranty"], decision: "deny", reason: "дезодоранты — вне текущего scope Skinly" },
  { prefix: ["ukhod", "telo", "udalenie_volos"], decision: "review", reason: "удаление волос — кремы (состав) вперемешку с воском/полосками/эпиляторами", mixed: true },
  { prefix: ["ukhod", "telo"], decision: "allow", reason: "уход за телом (skincare)" },

  /* ─────────── ЗАГАР — allow (SPF, автозагар, после/актив. загара) ─────────── */
  { prefix: ["ukhod", "zagar"], decision: "allow", reason: "загар/солнцезащита (состав, наносится на кожу)" },

  { prefix: ["ukhod", "massazhery"], decision: "deny", reason: "массажёры — устройства" },
  // Прочие ukhod/* без явного правила — трактуем как уход (allow) на всякий случай.
  { prefix: ["ukhod"], decision: "allow", reason: "уход (skincare)" },

  /* ─────────── ДЕТИ — только уход и солнцезащита ─────────── */
  { prefix: ["dlya_detei", "zashchita_ot_solntsa"], decision: "allow", reason: "детская солнцезащита (SPF)" },
  { prefix: ["dlya_detei", "sredstva_po_ukhodu"], decision: "allow", reason: "детский уход за кожей", mixed: true },
  { prefix: ["dlya_detei", "zubnye_pasty"], decision: "deny", reason: "зубная паста" },
  { prefix: ["dlya_detei", "zubnye_shetki"], decision: "deny", reason: "зубная щётка — устройство" },
  { prefix: ["dlya_detei"], decision: "deny", reason: "детское — прочее (не уход за кожей)" },

  /* ─────────── ДЕКОРАТИВНЫЙ МАКИЯЖ — review (состав есть, scope под вопросом) ─────────── */
  // Крупнейший раздел (≈6.7k). Есть состав и нанесение на кожу/губы, но в enum
  // Skinly отдельных категорий нет → всё OTHER. Решение — за человеком.
  { prefix: ["makiyazh", "nogti"], decision: "deny", reason: "ногти — лаки/инструменты (не кожа)" },
  { prefix: ["makiyazh", "ukrasheniya_dlya_tela_i_volos"], decision: "deny", reason: "украшения (стразы/аппликации) — не косметика" },
  { prefix: ["makiyazh"], decision: "review", reason: "декоративный макияж — состав есть, но вне skincare-модели Skinly (→ решение)" },

  /* ─────────── ВОЛОСЫ / ПАРФЮМ — review ─────────── */
  { prefix: ["volosy"], decision: "review", reason: "уход/окрашивание/укладка волос — есть состав, вне skincare-модели (→ решение)" },
  { prefix: ["parfumeriya"], decision: "review", reason: "парфюмерия — спирт+отдушка, минимум INCI для анализа (→ решение)" },
  { prefix: ["podarki_i_parfyumeriya"], decision: "deny", reason: "подарки/игрушки/упаковка" },

  /* ─────────── МУЖСКОЕ — бритьё/дезодоранты deny, душ/уход review ─────────── */
  { prefix: ["dlya_muzhchin", "deodoranty"], decision: "deny", reason: "дезодоранты — вне scope" },
  { prefix: ["dlya_muzhchin", "dlya_britya"], decision: "deny", reason: "средства для бритья — вне scope" },
  { prefix: ["dlya_muzhchin", "posle_britya"], decision: "deny", reason: "после бритья — вне scope" },
  { prefix: ["dlya_muzhchin", "stanki"], decision: "deny", reason: "станки — устройства" },
  { prefix: ["dlya_muzhchin", "smennye_kassety"], decision: "deny", reason: "кассеты для станка — расходник без состава" },
  { prefix: ["dlya_muzhchin", "sredstva_dlya_dusha"], decision: "review", reason: "мужской гель для душа — есть состав (→ решение)" },
  { prefix: ["dlya_muzhchin"], decision: "deny", reason: "мужское — прочее" },

  /* ─────────── ЗДОРОВЬЕ/ГИГИЕНА — почти всё deny, интимная гигиена review ─────────── */
  { prefix: ["zdorove", "sredstva_dlya_intimnoy_gigieny"], decision: "review", reason: "средства для интимной гигиены — есть состав (→ решение)" },
  { prefix: ["zdorove"], decision: "deny", reason: "гигиена: полость рта / прокладки / тампоны / салфетки / санитайзеры / пластыри" },

  /* ─────────── ЗАВЕДОМО НЕ НАШЕ — deny ─────────── */
  { prefix: ["aksessuary"], decision: "deny", reason: "аксессуары (заколки, бижутерия, чулки, спонжи, кисти, чехлы, ремешки, инструменты)" },
  { prefix: ["dlya_doma"], decision: "deny", reason: "товары для дома / бытовая химия" },
  { prefix: ["tovary_dlya_vzroslykh"], decision: "deny", reason: "товары для взрослых" },
  { prefix: ["merch_podruzhka"], decision: "deny", reason: "мерч магазина" },
  { prefix: ["korea"], decision: "deny", reason: "маркетинговый раздел-дубль (товары учтены в своих категориях)" },
];

export interface RelevanceResult {
  decision: RelevanceDecision;
  reason: string;
  matchedPrefix: string;
  mixed: boolean;
}

/** Дефолт для пути, не покрытого ни одним правилом: консервативно — review. */
const DEFAULT: RelevanceResult = {
  decision: "review",
  reason: "категория не в allowlist — требует классификации",
  matchedPrefix: "(none)",
  mixed: false,
};

/**
 * Классифицирует товар по пути категорий (из URL/breadcrumbs). Возвращает
 * решение по самому длинному совпавшему префиксу.
 */
export function classifyPathRelevance(pathCategories: readonly string[]): RelevanceResult {
  const path = pathCategories.map((s) => s.toLowerCase());
  let best: RelevanceRule | null = null;
  for (const rule of RELEVANCE_RULES) {
    if (rule.prefix.length > path.length) continue;
    const ok = rule.prefix.every((seg, i) => seg.toLowerCase() === path[i]);
    if (!ok) continue;
    if (!best || rule.prefix.length > best.prefix.length) best = rule;
  }
  if (!best) return { ...DEFAULT };
  return {
    decision: best.decision,
    reason: best.reason,
    matchedPrefix: best.prefix.join("/"),
    mixed: !!best.mixed,
  };
}

/** Импортируем ли по умолчанию (в каталог идёт только `allow`). */
export function isRelevantPath(pathCategories: readonly string[]): boolean {
  return classifyPathRelevance(pathCategories).decision === "allow";
}
