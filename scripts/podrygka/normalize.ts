/**
 * Нормализация RawPodrygkaProduct → структура Prisma `Product`
 * (NormalizedPodrygkaProduct, 1:1 с magnit-cosmetic → читается адаптером
 * catalog-import без изменений стадий).
 *
 * Правила (те же, что у magnit-cosmetic/normalize.ts):
 *   - barcode: настоящего EAN у Подружки нет → технический ключ `pd:<externalId>`;
 *     валидный gtin из микроразметки (если вдруг появится) — берём его;
 *   - brand: со страницы (ссылка бренда / характеристика), кейс источника
 *     сохраняем; пусто → "Unknown" (соглашение импортеров);
 *   - descriptionRu: «Описание» + «Способ применения: …», без цен/HTML;
 *   - rawComposition: текст секции «Состав» КАК ЕСТЬ (RU или EN INCI),
 *     ничего не домысливаем; нет секции → null;
 *   - объём/вес отдельного поля в Product нет: остаётся в name
 *     (dm.extract_volume(name) в дедупе и DM); в volumeHint — для аудита;
 *   - category: PATH-FIRST маппер scripts/podrygka/category.ts (путь каталога
 *     → тип продукта; бренд/маркетинг на категорию не влияют).
 */

import { BARCODE_PREFIX, SOURCE } from "./config";
import { brandFromTitle, cleanTitleBackticks, isUiBrandPhrase } from "./brand";
import { mapPodrygkaCategory } from "./category";
import { recoverComposition } from "./composition";
import { classifyPathRelevance } from "./relevance";
import { isBeautyRelevant, pickEmoji } from "../magnit-cosmetic/categories";
import {
  isValidEan,
  normalizeBrand,
  sanitizeDescription,
} from "../magnit-cosmetic/normalize";
import type {
  NormalizedPodrygkaProduct,
  RawPodrygkaProduct,
  SkippedProduct,
} from "./types";

function cleanSpaces(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

const NAME_FORBIDDEN = /₽|в корзину|добавить|скидк|финальная цена|отзыв|рейтинг|купить/i;
const HTML_TAG = /<[^>]+>/;

/* ───────── source relevance ───────── */

/**
 * Релевантность товара Skinly определяется СТРУКТУРОЙ КАТАЛОГА
 * (path категорий Podrygka), а не ключевыми словами названия — см.
 * relevance.ts и docs. По умолчанию импортируется только `allow`
 * (skincare-ядро); `review` (декоративный макияж, волосы, парфюм, мужской
 * душ, интимная гигиена) и `deny` — не импортируются.
 *
 * `isBeautyRelevant` из categories.ts остаётся ТОЛЬКО как защитный второй
 * уровень для смешанных категорий (`mixed`): даже внутри разрешённой ветки
 * он отсекает явную не-косметику по стоп-листу (корм/быт.химия/бумага…), но
 * не по «наличию нужного слова».
 */
export function isPodrygkaBeautyRelevant(
  raw: RawPodrygkaProduct,
  name: string,
): { ok: boolean; reason?: string } {
  const rel = classifyPathRelevance(raw.pathCategories);
  if (rel.decision !== "allow") {
    return { ok: false, reason: `${rel.decision}: ${rel.matchedPrefix} (${rel.reason})` };
  }
  // Вторичная защита только для смешанных категорий.
  if (rel.mixed) {
    const haystack = `${raw.breadcrumbs.map((c) => c.toLowerCase()).join(" / ")} ${name}`;
    if (!isBeautyRelevant({ breadcrumbs: ["уход"], name: haystack })) {
      return { ok: false, reason: `mixed-category stop-word: ${rel.matchedPrefix}` };
    }
  }
  return { ok: true };
}

/* ───────── volume ───────── */

// `\b` в JS без флага u не видит кириллицу — граница задаётся lookahead'ом.
const VOLUME_RE = /(\d+(?:[.,]\d+)?)\s*(мл|ml|гр|г|g|кг|kg|л|l|шт|pcs)(?![a-zа-яё])/i;

/**
 * Характеристики, ЯВНО означающие объём/массу самого продукта (нетто).
 * Namelly НЕ «Вес в упаковке» / «…упаковки» — это параметры упаковки, а не
 * товара: у крема 50 мл «Вес в упаковке» = 207 г (флакон + коробка). Любой
 * ключ, содержащий «упаков», исключается защитно.
 */
const PRODUCT_VOLUME_KEYS = [
  "Объем", "Объём", "Объем нетто", "Объём нетто",
  "Вес нетто", "Масса нетто", "Нетто",
  "Количество", // штучные товары (патчи, ватные диски) — количество продукта
];

/**
 * Подсказка объёма/массы ПРОДУКТА для аудита (в Product не пишется — объём
 * живёт в name, dm.extract_volume(name)).
 *
 * Источник — только достоверный объём/масса самого товара:
 *   1) название товара (там объём — часть наименования: «… 50 мл»);
 *   2) характеристика, явно означающая нетто-объём/массу продукта.
 * «Вес в упаковке», габариты упаковки и прочие параметры упаковки НЕ
 * используются. Достоверного значения нет → null.
 */
export function extractVolumeHint(name: string, chars: Record<string, string>): string | null {
  const norm = (m: RegExpMatchArray) => `${m[1].replace(",", ".")} ${m[2].toLowerCase()}`;

  // 1) из названия — самый надёжный источник объёма/массы продукта
  const nm = name.match(VOLUME_RE);
  if (nm) return norm(nm);

  // 2) характеристика, явно означающая нетто-объём/массу продукта (не упаковки)
  for (const [key, value] of Object.entries(chars)) {
    const k = key.replace(/[:：]\s*$/, "").trim();
    if (/упаков/i.test(k)) continue; // «Вес в упаковке», «Высота упаковки» и т.п.
    if (!PRODUCT_VOLUME_KEYS.some((pk) => pk.toLowerCase() === k.toLowerCase())) continue;
    const m = value?.match(VOLUME_RE);
    if (m) return norm(m);
  }
  return null;
}

/* ───────── main ───────── */

export interface NormalizeResult {
  product: NormalizedPodrygkaProduct | null;
  skip: SkippedProduct | null;
  flags: {
    noBrand: boolean;
    noImage: boolean;
    noDescription: boolean;
    noComposition: boolean;
    noCategory: boolean;
    articleMismatch: boolean;
  };
}

export function normalizeProduct(raw: RawPodrygkaProduct): NormalizeResult {
  const flags = {
    noBrand: false, noImage: false, noDescription: false,
    noComposition: false, noCategory: false, articleMismatch: false,
  };
  const skip = (reason: string, detail?: string): NormalizeResult => ({
    product: null,
    skip: { externalId: raw.externalId, url: raw.url, reason, detail },
    flags,
  });

  /* — обязательные поля — */
  if (!raw.externalId) return skip("missing externalId");
  // Заголовок сайта выделяет бренд обратными кавычками (`ARTS`) — в имени
  // товара их быть не должно, поэтому чистим; сам бренд извлекаем ниже.
  const name = raw.name ? cleanTitleBackticks(raw.name) : "";
  if (!name) return skip("missing name");
  if (name.length > 500) return skip("name too long");
  if (HTML_TAG.test(name)) return skip("html in name");
  if (NAME_FORBIDDEN.test(name)) return skip("ui garbage in name", name);

  /* — артикул со страницы должен совпадать с id из URL — */
  const article = raw.characteristics["Артикул"]?.replace(/\D+/g, "");
  if (article && article !== raw.externalId) {
    flags.articleMismatch = true;
    return skip("article mismatch", `url=${raw.externalId} page=${article}`);
  }

  /* — beauty-фильтр — */
  const rel = isPodrygkaBeautyRelevant(raw, name);
  if (!rel.ok) return skip("not beauty-relevant", rel.reason);

  /* — barcode: настоящий gtin или технический ключ — */
  const gtin = raw.gtin && isValidEan(raw.gtin) ? raw.gtin : null;
  const barcode = gtin ?? `${BARCODE_PREFIX}${raw.externalId}`;

  /* — brand — приоритет: характеристика → токен из заголовка (`ARTS`) →
     ссылка бренда (кроме служебных подписей «Все товары бренда» и т.п.). */
  const linkBrand = isUiBrandPhrase(raw.brand) ? null : raw.brand;
  const brand =
    normalizeBrand(raw.characteristics["Бренд"]) ??
    normalizeBrand(raw.characteristics["Торговая марка"]) ??
    normalizeBrand(brandFromTitle(raw.name)) ??
    normalizeBrand(linkBrand) ??
    null;
  if (!brand) flags.noBrand = true;

  /* — category — PATH-FIRST (путь каталога → тип из имени; бренд/маркетинг
     на категорию не влияют, см. category.ts) — */
  const category = mapPodrygkaCategory(raw.pathCategories, name);
  if (category === "OTHER") flags.noCategory = true;

  /* — image — */
  let imageUrl: string | null = raw.imageUrl;
  if (imageUrl && (!/^https:\/\//.test(imageUrl) || /placeholder|data:image|blob:/i.test(imageUrl))) {
    imageUrl = null;
  }
  if (!imageUrl) flags.noImage = true;

  /* — description: описание + способ применения — */
  const cleanDesc = sanitizeDescription(raw.description);
  const cleanUsage = sanitizeDescription(raw.usage);
  const descParts: string[] = [];
  if (cleanDesc) descParts.push(cleanDesc);
  if (cleanUsage) descParts.push(`Способ применения: ${cleanUsage}`);
  let descriptionRu: string | null = descParts.join("\n\n") || null;
  if (descriptionRu && descriptionRu.toLowerCase().startsWith(name.toLowerCase())) {
    descriptionRu = cleanSpaces(descriptionRu.slice(name.length).replace(/^[\s.:,;—–-]+/, "")) || null;
  }
  if (!descriptionRu) flags.noDescription = true;

  /* — composition: восстановление INCI из (возможно загрязнённой usage-хвостом)
     секции «Состав» — детерминированно, без LLM (см. composition.ts) — */
  const rawComposition = recoverComposition(raw.composition, raw.usage, raw.description);
  if (!rawComposition) flags.noComposition = true;

  const product: NormalizedPodrygkaProduct = {
    barcode,
    brand: brand ?? "Unknown",
    name,
    category,
    emoji: pickEmoji(category, raw.breadcrumbs, name),
    imageUrl,
    descriptionRu,
    descriptionEn: null,
    source: SOURCE,
    externalId: raw.externalId,
    sourceImageUrl: imageUrl,
    rawComposition,
    sourceUrl: raw.url,
    breadcrumbs: raw.breadcrumbs,
    country: raw.characteristics["Страна"] ?? raw.characteristics["Страна производства"] ?? raw.characteristics["Страна-производитель"] ?? null,
    manufacturer: raw.characteristics["Производитель"] ?? null,
    volumeHint: extractVolumeHint(name, raw.characteristics),
  };

  return { product, skip: null, flags };
}
