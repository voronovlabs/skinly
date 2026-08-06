/**
 * Stage 60 — ингредиенты: compositionRaw → Ingredient + ProductIngredient.
 *
 * Консолидация четырёх существующих реализаций (import-caretobeauty-ingredients,
 * import-manual-ingredients, import-aderma-ingredients, normalize-national-catalog).
 *
 * Конвейер:
 *   stripSegmentLabels  снять «Ingredients:», «Крем-краска:» и т.п.
 *   isLikelyInci        отсечь маркетинговый текст и русскоязычные описания
 *   dm.norm_ingredients ЕДИНЫЙ нормализатор inci-ключей (SQL) — тот же, что
 *                       использует весь каталог и dm.dm_products. Своя
 *                       TS-нормализация означала бы расхождение ключей.
 *   Ingredient          findMany → createMany(skipDuplicates) → перечитать id
 *   ProductIngredient   createMany(skipDuplicates) с position = i + 1
 *
 * Идемпотентность на уровне схемы: Ingredient.inci @unique,
 * ProductIngredient @@id([productId, ingredientId]).
 */

import { Prisma, type PrismaClient } from "@prisma/client";

export interface IngredientWriteResult {
  status: "written" | "na_no_composition";
  tokens: number;
  ingredientsCreated: number;
  ingredientsExisting: number;
  linksCreated: number;
  linksExisting: number;
}

/**
 * Сегментные метки перед списком INCI.
 *
 * Расширено против оригинала (import-manual-ingredients.ts:107): у розничных
 * источников встречаются метки формы продукта — «Conditioner, rinse off:»,
 * «Крем-краска:». Замер на 612 товарах Магнита: старая регулярка спасала
 * 0 из 66 ложноотрицательных, поэтому добавлена общая ветка «короткий
 * префикс до первого двоеточия».
 */
const SEGMENT_LABEL_RE =
  /(^|[.,;/])\s*(?:active ingredients?|inactive ingredients?|may contain|full ingredients list|ingredients list|ingredients|inci|composition|состав|step\s*\d[^:,;]*)\s*:\s*/gi;

/** Ведущая метка формы продукта: до 40 символов и двоеточие в самом начале. */
const LEADING_FORM_LABEL_RE = /^[^:]{1,40}:\s*/;

export function stripSegmentLabels(raw: string): string {
  return raw.replace(SEGMENT_LABEL_RE, "$1 ").replace(LEADING_FORM_LABEL_RE, "");
}

/** Маркетинговая проза — то, что не должно попадать в Ingredient. */
const PROSE_MARKERS = /(this product|helps to|apply every|such as|способству|обеспечива|благодаря)/i;

/** Хотя бы один опознаваемый INCI-маркер. */
const INCI_MARKERS =
  /\b(aqua|water|eau|glycerin|glycerine|alcohol|dimethicone|caprylic|sodium|potassium|glycol|extract|seed oil|butter|[a-z]+ic acid|chloride|benzoate|phenoxyethanol|tocopher(ol|yl)|parfum|fragrance|cetearyl|cetyl|niacinamide|squalane|paraffinum|butyrospermum|carbomer|hyaluron|panthenol|xanthan|silica|oxide|ci ?\d{4,5})\b/i;

/**
 * Пригоден ли состав для записи. Пустой/непригодный → ingredients = "na".
 *
 * ПОЧЕМУ НЕ isLikelyInci. Тот валидатор написан для враждебного окружения —
 * извлечения состава из HTML-страницы, где рядом лежит маркетинг и
 * инструкции. Здесь вход другой: выделенное поле `rawComposition`
 * структурированного источника. Замер на 612 товарах Магнита показал, что
 * isLikelyInci отклоняет 66 нормальных латинских составов:
 *
 *   25  содержат «;»          — а это ЛЕГАЛЬНЫЙ разделитель INCI,
 *                               dm.norm_ingredients режет по [,;/]
 *   19  больше одной точки    — «C12-15 alkyl benzoate», «0.5%», сокращения
 *   15  слово «hydrated»      — ложное срабатывание APP_WORDS на реальном
 *                               ингредиенте «hydrated silica» (зубные пасты)
 *    4  меньше 3 запятых      — короткие, но настоящие составы
 *    3  слишком короткие
 *
 * Поэтому здесь свой валидатор под структурированный вход. Задача та же —
 * не пустить в Ingredient маркетинг и русскоязычные описания вида
 * «Комплекс пивных дрожжей, вытяжка красного перца» (в таблице уже 73 440
 * строк, см. docs/ingredient-dedup-plan.md), — но критерии соответствуют
 * реальному формату поля.
 *
 * Известное ограничение: составы, записанные кириллицей (транслитерация
 * INCI у части российских брендов), отклоняются. Это осознанно: отличить их
 * от русскоязычного маркетингового описания без словаря невозможно.
 */
export function hasUsableComposition(raw: string | null): boolean {
  if (!raw) return false;
  const t = stripSegmentLabels(raw).replace(/\s+/g, " ").trim();
  if (t.length < 12) return false;
  if (PROSE_MARKERS.test(t)) return false;

  // INCI — латиница. Кириллическое преобладание = описание, а не состав.
  const latin = (t.match(/[a-z]/gi) ?? []).length;
  const cyr = (t.match(/[а-яё]/gi) ?? []).length;
  if (latin <= cyr) return false;

  // Разделители те же, что у dm.norm_ingredients.
  const tokens = t
    .split(/[,;/]/)
    .map((x) => x.trim())
    .filter((x) => x.length >= 2 && x.length <= 200);
  if (tokens.length < 3) return false;

  // Проза распознаётся по длине токенов: ингредиент — это 1–4 слова,
  // предложение — заметно больше.
  const avgWords =
    tokens.reduce((s, x) => s + x.split(/\s+/).length, 0) / tokens.length;
  if (avgWords > 4) return false;

  return INCI_MARKERS.test(t);
}

type DbClient = PrismaClient | Prisma.TransactionClient;

export interface IngredientPlan {
  status: "planned" | "na_no_composition";
  /** Токены после dm.norm_ingredients и дедупа, в порядке состава. */
  tokens: string[];
  /** Ingredient, которые уже есть в каталоге. */
  existingCount: number;
  /** Ingredient, которых нет — будут созданы. */
  newCount: number;
}

/**
 * READ-ONLY расчёт состава. Ничего не создаёт.
 *
 * Используется и dry-run'ом, и записью — поэтому план и результат не могут
 * разойтись: нормализация и подсчёт выполняются одним кодом.
 */
export async function planIngredients(
  client: DbClient,
  compositionRaw: string | null,
): Promise<IngredientPlan> {
  const na: IngredientPlan = {
    status: "na_no_composition",
    tokens: [],
    existingCount: 0,
    newCount: 0,
  };
  if (!hasUsableComposition(compositionRaw)) return na;

  const cleaned = stripSegmentLabels(compositionRaw as string);

  // Единый нормализатор каталога. Требует применённого sql/dm/10_dm_functions.sql.
  const rows = await client.$queryRaw<{ tokens: string[] | null }[]>(
    Prisma.sql`SELECT dm.norm_ingredients(${cleaned}) AS tokens`,
  );

  // dm.norm_ingredients уже делает DISTINCT ON, но дедуп повторён здесь
  // намеренно: контракт «первое вхождение побеждает, порядок сохраняется»
  // должен соблюдаться и если нормализатор когда-то изменится. Дубликат в
  // массиве привёл бы к нарушению @@id([productId, ingredientId]) и к
  // расхождению position с реальным порядком состава.
  const tokens = dedupePreservingOrder(
    (rows[0]?.tokens ?? []).filter((t) => t && t.length >= 2 && t.length <= 200),
  );
  if (tokens.length === 0) return na;

  const existing = await client.ingredient.findMany({
    where: { inci: { in: tokens } },
    select: { inci: true },
  });

  return {
    status: "planned",
    tokens,
    existingCount: existing.length,
    newCount: tokens.length - existing.length,
  };
}

/** Первое вхождение побеждает, порядок сохраняется. */
export function dedupePreservingOrder(tokens: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tokens) {
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export async function writeIngredients(
  tx: Prisma.TransactionClient,
  productId: string,
  compositionRaw: string | null,
): Promise<IngredientWriteResult> {
  const plan = await planIngredients(tx, compositionRaw);
  if (plan.status === "na_no_composition") {
    return {
      status: "na_no_composition",
      tokens: 0,
      ingredientsCreated: 0,
      ingredientsExisting: 0,
      linksCreated: 0,
      linksExisting: 0,
    };
  }
  const { tokens } = plan;

  // 1. Что уже есть.
  const existing = await tx.ingredient.findMany({
    where: { inci: { in: tokens } },
    select: { id: true, inci: true },
  });
  const idByInci = new Map(existing.map((e) => [e.inci, e.id]));

  // 2. Недостающие. Счётчик берём из РЕЗУЛЬТАТА createMany, а не из размера
  //    входного массива: skipDuplicates молча отбрасывает строки, которые
  //    успел создать параллельный процесс, и `missing.length` завысил бы
  //    фактическое число созданных записей.
  const missing = tokens.filter((t) => !idByInci.has(t));
  let ingredientsCreated = 0;
  if (missing.length > 0) {
    const res = await tx.ingredient.createMany({
      data: missing.map((inci) => ({
        inci,
        displayNameRu: titleCase(inci),
        displayNameEn: titleCase(inci),
      })),
      skipDuplicates: true,
    });
    ingredientsCreated = res.count;

    const created = await tx.ingredient.findMany({
      where: { inci: { in: missing } },
      select: { id: true, inci: true },
    });
    for (const c of created) idByInci.set(c.inci, c.id);
  }

  // 3. Связи. Позиция = порядок в исходном составе (1 = первый).
  const links = tokens
    .map((t, i) => ({ productId, ingredientId: idByInci.get(t), position: i + 1 }))
    .filter((l): l is { productId: string; ingredientId: string; position: number } =>
      Boolean(l.ingredientId),
    );

  // Тот же принцип: фактическое число вставленных строк, а не размер links.
  const linkRes = await tx.productIngredient.createMany({
    data: links,
    skipDuplicates: true,
  });

  return {
    status: "written",
    tokens: tokens.length,
    ingredientsCreated,
    ingredientsExisting: tokens.length - ingredientsCreated,
    linksCreated: linkRes.count,
    linksExisting: links.length - linkRes.count,
  };
}

function titleCase(s: string): string {
  return s.replace(/\b[a-zа-яё]/gi, (c) => c.toUpperCase());
}
