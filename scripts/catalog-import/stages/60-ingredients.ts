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

/**
 * Прозаические/маркетинговые/usage ГЛАГОЛЫ (RU-стемы + EN). Ключевой сигнал
 * различения: ИНГРЕДИЕНТ — имя существительное (химическое/ботаническое имя);
 * глаголы действия («нанести», «увлажняет», «apply», «reduces») встречаются
 * ТОЛЬКО в инструкциях и маркетинге. Язык здесь не важен — важна часть речи.
 */
const PROSE_VERB = new RegExp(
  [
    // EN usage / marketing
    "\\b(appl(y|ied|ies)|rinse[sd]?|massage[sd]?|leaves?|leave|avoid(s|ed)?|repeat|lather|spread|dispense",
    "|reduc(e|es|ed)|provid(e|es|ed)|moisturi[sz]e?s?|hydrate?s?|nourish(es|ed)?|protect(s|ed)?|helps?|contains?",
    "|soothe?s?|improve?s?|smooth(s|es)?|restore?s?|strengthen(s)?|revitali[sz]e?s?|brighten(s)?|cleanse?s?",
    "|exfoliate?s?|suitable|designed|formulated|promote?s?|deliver(s|ed)?|target(s|ed)?|boost(s|ed)?)\\b",
    // RU verb stems (3rd person + imperative)
    "|нане[сcзй]|нанос|распредел|массаж|массир|втира|смой|смыв|смыть|используй|используйте|используетс|наноси",
    "|оставьте|оставить|избега|повтор|встряхн|вспень|взбива|дождит|похлопыв|промокн|растуш|впитыв|пройтись",
    "|уменьша|обеспечива|увлажня|питает|питая|восстанавлива|защища|помога|содержит|содержа|способству",
    "|придаёт|придает|действу|борется|устраня|разглажива|успока|стимулир|активиру|насыща|укрепля|тонизир",
    "|отшелушива|наполня|дар(ит|ят|я)|делает|улучша|снижа|предотвраща|возвраща|нейтрализ|смягча|оживля|освежа",
    "|работает|подходит|рекоменду|представля|созда[её]т|обладает|разработан|предназначен|порожда|переносит",
  ].join(""),
  "i",
);

/** Скобочные переводы/пояснения не считаем словами: «Aqua (Вода)» = 1 слово. */
function stripParen(s: string): string {
  return s.replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Токен похож на ИНГРЕДИЕНТ (а не на фразу прозы): 1–6 слов (ботанические
 * бывают длинными), без внутренней границы предложения и без глагола действия.
 * Язык не важен — русское «натрия хлорид» так же валидно, как «Sodium Chloride».
 */
function isIngredientToken(t: string): boolean {
  const s = stripParen(t);
  if (!s) return false;
  if (!/[a-zа-яё]/i.test(s)) return false; // должна быть буква
  if (/[.!?]\s+[A-ZА-ЯЁ0-9]/.test(s)) return false; // фрагмент ≥2 предложений
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length > 6) return false;
  if (PROSE_VERB.test(s)) return false;
  return true;
}

/** Ведущая метка секции («Состав пропитывающего лосьона:», «Ingredients:»). */
const LEADING_LABEL_RE = /^[^:]{1,60}:\s*/;

/**
 * Разбиение по разделителям СПИСКА ингредиентов. Кроме `,` `;` учитываем
 * `·` `•` `|` — некоторые бренды (Garnier, Fabrik) перечисляют INCI буллетами.
 * Запятая между цифрами («1,2-Hexanediol») разделителем НЕ считается.
 */
function tokenizeList(t: string): string[] {
  // Защищаем ТОЛЬКО запятую между цифрами («1,2-Hexanediol»); запятая после
  // числа перед словом («CI 14720, CI 16255») — настоящий разделитель.
  const SENT = "\u0000";
  return t
    .replace(/(?<=\d),(?=\d)/g, SENT)
    .split(/[,;·•|]/)
    .map((x) => x.split(SENT).join(",").trim())
    .filter(Boolean);
}

/**
 * Пригоден ли состав для записи в Ingredient — то есть ПОХОЖА ЛИ СТРОКА НА
 * СПИСОК ИНГРЕДИЕНТОВ. Пустой/непохожий → ingredients = "na".
 *
 * ЯЗЫКО-НЕЗАВИСИМО. Не требуем латиницы, конкретных ингредиентов (Aqua/…),
 * процентов или минимума английских слов — это ломало реальные составы.
 * Полностью русский INCI («Вода, натрия хлорид, глицерин…») принимается так
 * же уверенно, как классический английский. Различаем список от прозы по
 * СТРУКТУРЕ (разделители, короткие токены-существительные) и по ОТСУТСТВИЮ
 * связного текста (границы предложений, глаголы действия), а не по алфавиту.
 *
 * Прежняя реализация (латиница-обязательна, `latin <= cyr → reject`,
 * латинские INCI-маркеры) отклоняла ~272 полностью русских состава — все.
 */
export function hasUsableComposition(raw: string | null): boolean {
  if (!raw) return false;
  let t = stripSegmentLabels(raw).replace(/\s+/g, " ").trim();
  if (t.length < 12) return false;
  t = t.replace(LEADING_LABEL_RE, "");

  const tokens = tokenizeList(t);
  if (tokens.length < 3) return false;

  const ingredientLike = tokens.filter(isIngredientToken).length;
  // Основное правило: ≥4 ингредиент-подобных токена и они — большинство
  // (терпим хвост-claim «Без парабенов…» или одиночную прозу-примечание).
  if (ingredientLike >= 4 && ingredientLike / tokens.length >= 0.6) return true;
  // Короткий, но чистый список: все токены ингредиент-подобны.
  if (ingredientLike >= 3 && ingredientLike === tokens.length) return true;
  return false;
}

/** Псевдоним по смыслу — «строка похожа на список ингредиентов». */
export const looksLikeIngredientList = hasUsableComposition;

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
