/**
 * Парсер карточки podrygka.ru → RawPodrygkaProduct.
 *
 * Стратегия (как в scripts/magnit-cosmetic/product.ts): слоями, от самого
 * структурного к самому «текстовому», чтобы переживать смену вёрстки:
 *   1. JSON-LD / микроразметка (если сайт когда-нибудь начнёт отдавать);
 *   2. meta (og:title / og:image / canonical);
 *   3. DOM: h1, ссылка бренда, хлебные крошки, галерея, dt/dd, таблицы;
 *   4. линеаризованный текст страницы: секции «Описание», «Способ применения»,
 *      «Состав», «Характеристики» по заголовкам-строкам.
 *
 * Состав берётся ТОЛЬКО из секции «Состав» (никаких «активных компонентов»
 * или описания). Если секции нет — composition = null, и это факт, а не
 * повод что-то домысливать.
 */

import * as cheerio from "cheerio";
import type { AnyNode, Element } from "domhandler";
import { BASE_URL } from "./config";
import { brandFromTitle, cleanTitleBackticks, isUiBrandPhrase } from "./brand";
import { recoverComposition } from "./composition";
import { canonicalProductUrl } from "./discovery";
import type { PodrygkaCharacteristics, RawPodrygkaProduct } from "./types";

/* ───────── константы ───────── */

/** Заголовки секций карточки (строки-разделители линеаризованного текста). */
const SECTION_TITLES = {
  description: ["Описание", "Описание товара", "О товаре"],
  usage: ["Способ применения", "Применение", "Как использовать", "Как применять"],
  composition: ["Состав", "Состав продукта", "Ингредиенты", "Состав (INCI)", "INCI"],
  characteristics: ["Характеристики", "Параметры", "Свойства", "О продукте"],
} as const;

const ALL_SECTION_TITLES = new Set<string>(
  Object.values(SECTION_TITLES).flatMap((v) => [...v]),
);
/** Прочие «служебные» строки, которые обрывают секцию. */
const STOP_TITLES = new Set([
  "Отзывы",
  "Похожие товары",
  "С этим товаром покупают",
  "Вам может понравиться",
  "Рекомендуем",
  "Наличие в магазинах",
  "Доставка",
  "Оплата",
  "Доставка и оплата",
  "Задать вопрос",
  "Вопросы и ответы",
  "Бренд",
  "О бренде",
]);

/** Ключи характеристик, встреченные на карточках (для построчного парсинга). */
const CHAR_KEYS = [
  "Артикул",
  "Бренд",
  "Производитель",
  "Страна",
  "Страна производства",
  "Страна-производитель",
  "Объем",
  "Объём",
  "Вес",
  "Вес в упаковке",
  "Вес нетто",
  "Количество",
  "Раздел",
  "Тег",
  "Тип",
  "Тип продукта",
  "Тип средства",
  "Тип кожи",
  "Тип волос",
  "Текстура",
  "Область использования",
  "Назначение",
  "Действие",
  "Возраст",
  "Пол",
  "Аромат",
  "Цвет",
  "Оттенок",
  "Тон",
  "SPF",
  "Высота упаковки",
  "Ширина упаковки",
  "Длина упаковки",
  "Срок годности",
  "Условия хранения",
  "Особенности",
  "Линия",
  "Серия",
];

const CHAR_KEYS_BY_LEN = [...CHAR_KEYS].sort((a, b) => b.length - a.length);

const NOT_PRODUCT_IMAGE = /logo|icon|sprite|banner|placeholder|no[-_]?photo|noimage|payment|delivery|brand|badge|label|1x1|blank\.|loader|svg$/i;

/* ───────── helpers ───────── */

function clean(s: string | null | undefined): string {
  return (s ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;| /g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function nonEmpty(s: string | null | undefined): string | null {
  const c = clean(s);
  return c.length > 0 ? c : null;
}

function absUrl(u: string | null | undefined): string | null {
  const t = (u ?? "").trim();
  if (!t) return null;
  if (t.startsWith("//")) return `https:${t}`;
  if (t.startsWith("/")) return `${BASE_URL}${t}`;
  if (/^https?:\/\//i.test(t)) return t;
  return null;
}

/* ───────── Линеаризация текста (innerText-подобно) ───────── */

const BLOCK_TAGS = new Set([
  "div", "section", "article", "main", "header", "footer", "nav", "aside",
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "dl", "dt", "dd",
  "table", "thead", "tbody", "tr", "td", "th", "br", "button", "figure",
  "figcaption", "hr", "label", "summary", "details",
]);
const SKIP_TAGS = new Set(["script", "style", "noscript", "svg", "template", "iframe", "select", "option"]);

/**
 * Обходит поддерево и возвращает список непустых строк — как их «видит»
 * пользователь. Разрыв строки на границах блочных элементов, поэтому
 * заголовки секций оказываются на отдельных строках.
 */
export function linearize($: cheerio.CheerioAPI, rootSel: string): string[] {
  const root = $(rootSel).first();
  if (!root.length) return [];
  let buf = "";
  const walk = (node: AnyNode): void => {
    if (node.type === "text") {
      buf += (node as { data?: string }).data ?? "";
      return;
    }
    if (node.type !== "tag") return;
    const el = node as Element;
    const tag = el.name.toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    // скрытые технические блоки (input value и т.п.) не интересуют
    if (tag === "input" || tag === "textarea") return;
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) buf += "\n";
    for (const child of el.children as AnyNode[]) walk(child);
    if (isBlock) buf += "\n";
  };
  for (const child of (root.get(0) as Element).children as AnyNode[]) walk(child);

  return buf
    .split("\n")
    .map((l) => clean(l))
    .filter((l) => l.length > 0);
}

/* ───────── Извлечение секций по строкам ───────── */

function isTitleLine(line: string): boolean {
  const t = line.replace(/[:：]\s*$/, "");
  return ALL_SECTION_TITLES.has(t) || STOP_TITLES.has(t);
}

function titleMatches(line: string, titles: readonly string[]): boolean {
  const t = line.replace(/[:：]\s*$/, "").trim();
  return titles.some((x) => x.toLowerCase() === t.toLowerCase());
}

/**
 * Возвращает строки секции: после заголовка из `titles` до следующего
 * заголовка/стоп-строки. Берётся вхождение, за которым идёт реальный контент
 * (не заголовок) — так отсекается таб-бар. Если контентных вхождений
 * несколько — берём самое длинное (табы дублируют заголовок, контент один).
 */
function extractSectionLines(lines: string[], titles: readonly string[]): string[] {
  let best: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!titleMatches(lines[i], titles)) continue;
    const next = lines[i + 1];
    if (next === undefined || isTitleLine(next)) continue;
    const parts: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (isTitleLine(lines[j])) break;
      parts.push(lines[j]);
    }
    if (parts.join(" ").length > best.join(" ").length) best = parts;
  }
  return best;
}

/**
 * Очистка секции «Состав»: убираем дубликат usage-хвоста (граница секций на
 * карточке нечёткая) и хвостовые дисклеймеры производителя. Логика общая с
 * normalize (recoverComposition в composition.ts): загрязнение — дубль
 * «Способ применения»/«Описание», поэтому чистим по факту перекрытия, а не по
 * первому слову. Клин INCI (в т.ч. русский/смешанный) не трогается.
 */
function cleanComposition(
  raw: string | null,
  usage: string | null,
  description: string | null,
): string | null {
  return recoverComposition(raw, usage, description);
}

/* ───────── DOM-секции (табы / аккордеоны) ───────── */

const TITLE_EL_SEL = "h1,h2,h3,h4,h5,h6,dt,summary,button,a,li,span,div,p,strong,b,label";

/** Только прямые текст-узлы элемента (без текста вложенных тегов). */
function directText(el: Element): string {
  let out = "";
  for (const child of el.children as AnyNode[]) {
    if (child.type === "text") out += (child as { data?: string }).data ?? "";
  }
  return out;
}

/**
 * Секция по DOM: элемент, чей собственный текст равен заголовку секции, и
 * контент — (а) блок по `href="#id"` / `aria-controls` / `data-target`
 * (табы), (б) следующие сиблинги до следующего заголовка (аккордеон /
 * обычная разметка), (в) остаток родителя. Из кандидатов берём самый
 * длинный, чтобы табличка-табов (короткие label без контента) не победила.
 * Возвращает список строк (для характеристик) — как extractSectionLines.
 */
function domSectionLines($: cheerio.CheerioAPI, titles: readonly string[]): string[] {
  let best: string[] = [];
  const consider = (root: cheerio.Cheerio<AnyNode>) => {
    if (!root.length) return;
    const html = $.html(root);
    if (!html) return;
    const lines = linearize(cheerio.load(`<div id="__r">${html}</div>`), "#__r");
    // обрезаем по следующему заголовку/стоп-строке внутри найденного блока
    const cut: string[] = [];
    for (const l of lines) {
      if (isTitleLine(l) && cut.length > 0) break;
      if (isTitleLine(l)) continue;
      cut.push(l);
    }
    if (cut.join(" ").length > best.join(" ").length) best = cut;
  };

  $(TITLE_EL_SEL).each((_, el) => {
    const $el = $(el);
    // Собственный текст = ТОЛЬКО прямые текст-узлы: заголовок «Состав» — это
    // <h3>Состав</h3>, а не контейнер-таб <div><h3>…</h3><p>…</p></div>, чей
    // общий текст тоже начинался бы со слова «Состав» и утащил бы чужой блок.
    const own = clean(directText(el as Element));
    if (!own || !titleMatches(own, titles)) return;

    // (а) таб: ссылка на панель
    const ref =
      $el.attr("aria-controls") ??
      $el.attr("data-target") ??
      $el.attr("data-tab") ??
      $el.attr("data-id") ??
      ($el.attr("href")?.startsWith("#") ? $el.attr("href")!.slice(1) : undefined);
    if (ref) {
      const id = ref.replace(/^#/, "");
      consider($(`[id="${id}"], [data-tab-content="${id}"], [data-tab="${id}"]`).not($el));
    }
    // (б) следующие сиблинги до следующего заголовка
    const sibs: AnyNode[] = [];
    let n = $el.next();
    while (n.length) {
      const t = clean(n.text());
      if (isTitleLine(t)) break;
      sibs.push(n.get(0) as AnyNode);
      n = n.next();
    }
    if (sibs.length) consider($(sibs));
    // (в) остаток родителя (заголовок внутри контейнера секции)
    const parent = $el.parent();
    if (parent.length && parent.children().length > 1) {
      const rest = parent.clone();
      // выкидываем сам заголовок из копии
      rest.children().each((_, c) => {
        if (titleMatches(clean(directText(c as Element)), titles)) $(c).remove();
      });
      consider(rest);
    }
  });
  return best;
}

/** Секция: сначала DOM (табы/аккордеоны), затем линеаризованный текст. */
function sectionLines($: cheerio.CheerioAPI, lines: string[], titles: readonly string[]): string[] {
  const dom = domSectionLines($, titles);
  const txt = extractSectionLines(lines, titles);
  // Обе стратегии дали контент — предпочитаем DOM (точнее границы), если он
  // не подозрительно короче текстового (обрезанный таб).
  if (dom.length && txt.length) return dom.join(" ").length * 2 >= txt.join(" ").length ? dom : txt;
  return dom.length ? dom : txt;
}

function section($: cheerio.CheerioAPI, lines: string[], titles: readonly string[]): string | null {
  return nonEmpty(sectionLines($, lines, titles).join(" "));
}

/* ───────── JSON-LD ───────── */

interface JsonLdResult {
  name: string | null;
  description: string | null;
  image: string | null;
  brand: string | null;
  gtin: string | null;
  sku: string | null;
  breadcrumbs: string[];
}

function parseJsonLd($: cheerio.CheerioAPI): JsonLdResult {
  const out: JsonLdResult = {
    name: null, description: null, image: null, brand: null, gtin: null, sku: null, breadcrumbs: [],
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    const txt = $(el).contents().text();
    if (!txt.trim()) return;
    let data: unknown;
    try {
      data = JSON.parse(txt);
    } catch {
      return;
    }
    const nodes: unknown[] = [];
    const push = (d: unknown) => {
      if (Array.isArray(d)) d.forEach(push);
      else if (d && typeof d === "object") {
        nodes.push(d);
        const g = (d as { "@graph"?: unknown })["@graph"];
        if (g) push(g);
      }
    };
    push(data);
    for (const n of nodes as Array<Record<string, unknown>>) {
      const type = String(n["@type"] ?? "");
      if (/Product/i.test(type)) {
        out.name ??= nonEmpty(String(n.name ?? ""));
        out.description ??= nonEmpty(String(n.description ?? ""));
        const img = n.image;
        out.image ??= absUrl(Array.isArray(img) ? String(img[0] ?? "") : typeof img === "object" && img ? String((img as { url?: string }).url ?? "") : String(img ?? ""));
        const brand = n.brand;
        out.brand ??= nonEmpty(typeof brand === "object" && brand ? String((brand as { name?: string }).name ?? "") : String(brand ?? ""));
        out.gtin ??= nonEmpty(String(n.gtin13 ?? n.gtin ?? n.gtin14 ?? n.gtin12 ?? n.gtin8 ?? ""));
        out.sku ??= nonEmpty(String(n.sku ?? n.productID ?? n.mpn ?? ""));
      }
      if (/BreadcrumbList/i.test(type) && Array.isArray(n.itemListElement)) {
        const crumbs = (n.itemListElement as Array<Record<string, unknown>>)
          .map((it) => nonEmpty(String(it.name ?? (it.item as { name?: string } | undefined)?.name ?? "")))
          .filter((x): x is string => !!x);
        if (crumbs.length > out.breadcrumbs.length) out.breadcrumbs = crumbs;
      }
    }
  });
  return out;
}

/* ───────── DOM: заголовок, бренд, крошки ───────── */

function parseTitle($: cheerio.CheerioAPI, ld: JsonLdResult): string | null {
  const h1 = nonEmpty($("h1").first().text());
  if (h1) return h1;
  if (ld.name) return ld.name;
  const og = nonEmpty($('meta[property="og:title"]').attr("content"));
  if (og) return og.replace(/\s*[|—–-]\s*(купить|подружка).*$/i, "").trim() || og;
  const title = nonEmpty($("title").text());
  return title ? title.replace(/\s*[|—–-]\s*(купить|подружка).*$/i, "").trim() || title : null;
}

const NON_BREADCRUMB = new Set(["главная", "каталог", "home", "catalog", "магазин"]);

function parseBreadcrumbs($: cheerio.CheerioAPI, ld: JsonLdResult, name: string | null): string[] {
  const candidates: string[][] = [];
  if (ld.breadcrumbs.length) candidates.push(ld.breadcrumbs);

  const sels = [
    '[itemtype*="BreadcrumbList"] [itemprop="name"]',
    '[itemtype*="BreadcrumbList"] a, [itemtype*="BreadcrumbList"] span',
    ".breadcrumbs a, .breadcrumbs span, .breadcrumb a, .breadcrumb span",
    '[class*="breadcrumb"] a, [class*="breadcrumb"] li, [class*="crumb"] a',
    'nav[aria-label*="крошк" i] a, nav[aria-label*="breadcrumb" i] a',
  ];
  for (const sel of sels) {
    const items: string[] = [];
    $(sel).each((_, el) => {
      const t = nonEmpty($(el).text());
      if (t && !items.includes(t)) items.push(t);
    });
    if (items.length) candidates.push(items);
  }

  for (const c of candidates) {
    const crumbs = c
      .filter((x) => !NON_BREADCRUMB.has(x.toLowerCase()))
      .filter((x) => !name || x.toLowerCase() !== name.toLowerCase())
      .filter((x) => x.length <= 80);
    if (crumbs.length) return crumbs;
  }
  return [];
}

function parseBrand(
  $: cheerio.CheerioAPI,
  ld: JsonLdResult,
  chars: PodrygkaCharacteristics,
  rawTitle: string | null,
): string | null {
  // 1. Характеристики / JSON-LD
  const fromChars = nonEmpty(chars["Бренд"]) ?? nonEmpty(chars["Торговая марка"]);
  if (fromChars) return fromChars;
  if (ld.brand) return ld.brand;
  // 2. Токен в обратных кавычках из заголовка (`ARTS`) — устойчивый маркер
  //    бренда на карточке Podrygka, надёжнее текста ссылки.
  const fromTitle = brandFromTitle(rawTitle);
  if (fromTitle) return fromTitle;
  // 3. Ссылка на бренд-фильтр (`/catalog/?brand=luxvisage`, `/brands/luxvisage/`),
  //    но НЕ служебные подписи («Все товары бренда», «Перейти к бренду»…).
  const linkSels = [
    'a[href*="?brand="]',
    'a[href*="&brand="]',
    'a[href^="/brands/"]',
    'a[href*="/brands/"]',
    '[class*="brand"] a',
    '[itemprop="brand"]',
  ];
  for (const sel of linkSels) {
    let found: string | null = null;
    $(sel).each((_, el) => {
      if (found) return;
      const t = nonEmpty($(el).attr("title")) ?? nonEmpty($(el).text());
      if (t && t.length <= 60 && !/все бренды|бренды|brand/i.test(t) && !isUiBrandPhrase(t)) {
        found = t;
      }
    });
    if (found) return found;
  }
  return null;
}

/* ───────── Характеристики ───────── */

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseCharacteristics($: cheerio.CheerioAPI, sectionLines: string[]): PodrygkaCharacteristics {
  const chars: PodrygkaCharacteristics = {};
  const put = (k: string, v: string) => {
    const key = clean(k).replace(/[:：]\s*$/, "");
    const val = clean(v);
    if (key && val && key.length <= 60 && val.length <= 300 && !chars[key]) chars[key] = val;
  };

  // Вариант 1: dt/dd
  $("dt").each((_, el) => put($(el).text(), $(el).next("dd").text()));
  // Вариант 2: таблицы th/td или td/td
  $("table tr").each((_, tr) => {
    const cells = $(tr).children("th,td");
    if (cells.length === 2) put($(cells[0]).text(), $(cells[1]).text());
  });
  // Вариант 3: пары «name/value» в соседних элементах c характерными классами
  $('[class*="prop"], [class*="char"], [class*="param"], [class*="feature"], [class*="attribute"]')
    .filter((_, el) => $(el).children().length === 2)
    .each((_, el) => {
      const kids = $(el).children();
      const k = clean($(kids[0]).text());
      const v = clean($(kids[1]).text());
      if (k && v && CHAR_KEYS.some((ck) => ck.toLowerCase() === k.replace(/[:：]\s*$/, "").toLowerCase())) put(k, v);
    });

  // Вариант 4: строки секции «Характеристики»:
  //   ["Артикул", "266214"]  либо  "Артикул: 266214"  либо  "Артикул266214"
  for (let i = 0; i < sectionLines.length; i++) {
    const line = sectionLines[i];
    const bare = line.replace(/[:：]\s*$/, "");
    if (CHAR_KEYS.some((k) => k.toLowerCase() === bare.toLowerCase())) {
      const val = sectionLines[i + 1];
      if (val && !CHAR_KEYS.some((k) => k.toLowerCase() === val.replace(/[:：]\s*$/, "").toLowerCase())) {
        put(bare, val);
        i++;
        continue;
      }
    }
    for (const key of CHAR_KEYS_BY_LEN) {
      const re = new RegExp(`^${escapeRe(key)}\\s*[:：]?\\s*(.+)$`, "i");
      const m = line.match(re);
      if (m) {
        put(key, m[1]);
        break;
      }
    }
  }
  return chars;
}

/* ───────── Изображения ───────── */

/**
 * `/upload/resized/iblock/7b2/<hash>.jpg/760x760.webp` и
 * `/upload/resize_cache/iblock/7b2/760_760_1/<hash>.jpg` → оригинал
 * `/upload/iblock/7b2/<hash>.jpg` (существование оригинала проверено вручную;
 * если его вдруг нет, стадия images catalog-import зафиксирует failed и
 * запись останется NEW до повтора — «уменьшенную» копию молча не берём).
 */
export function upgradeImageUrl(url: string): string {
  let u = url;
  // /upload/resized/iblock/<dir>/<file>/<WxH>.<ext>
  u = u.replace(/\/upload\/resized\/(iblock\/[^/]+\/[^/]+)\/\d+x\d+\.[a-z0-9]+$/i, "/upload/$1");
  // /upload/resize_cache/iblock/<dir>/<W_H_flags>/<file>
  u = u.replace(/\/upload\/resize_cache\/(iblock\/[^/]+)\/\d+_\d+_[^/]+\/([^/]+)$/i, "/upload/$1/$2");
  // /upload/resize_cache/<dir>/<W_H_flags>/<file>  (uf/, medialibrary/ …)
  u = u.replace(/\/upload\/resize_cache\/([^/]+\/[^/]+)\/\d+_\d+_[^/]+\/([^/]+)$/i, "/upload/$1/$2");
  return u;
}

function isProductImageUrl(u: string): boolean {
  return /\/upload\/(resized\/|resize_cache\/)?iblock\//i.test(u) && !NOT_PRODUCT_IMAGE.test(u);
}

function collectImages($: cheerio.CheerioAPI, ld: JsonLdResult): { main: string | null; extra: string[] } {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined) => {
    for (const piece of String(raw ?? "").split(",")) {
      const cand = absUrl(piece.trim().split(/\s+/)[0]);
      if (!cand || !isProductImageUrl(cand)) continue;
      const up = upgradeImageUrl(cand);
      if (!seen.has(up)) {
        seen.add(up);
        ordered.push(up);
      }
    }
  };

  // Приоритет: явные галереи/слайдеры карточки → og:image/JSON-LD → все img
  const gallerySel = [
    '[class*="gallery"] img', '[class*="slider"] img', '[class*="swiper"] img',
    '[class*="product"] [class*="image"] img', '[class*="product"] [class*="picture"] img',
    '.product-card img', '[itemprop="image"]',
  ].join(",");
  $(gallerySel).each((_, el) => {
    const $el = $(el);
    add($el.attr("data-src") ?? $el.attr("data-lazy") ?? $el.attr("data-original"));
    add($el.attr("src"));
    add($el.attr("srcset") ?? $el.attr("data-srcset"));
    add($el.attr("content"));
  });
  $('[data-image], [data-big], [data-large], [data-zoom-image], [data-full]').each((_, el) => {
    const $el = $(el);
    add($el.attr("data-image") ?? $el.attr("data-big") ?? $el.attr("data-large") ?? $el.attr("data-zoom-image") ?? $el.attr("data-full"));
  });
  const galleryCount = ordered.length;
  add($('meta[property="og:image"]').attr("content"));
  add($('link[rel="image_src"]').attr("href"));
  add(ld.image);
  // Галерея не распознана — расширяем поиск (ссылки на оригиналы, picture,
  // любые img). Иначе не трогаем: чужие картинки («Похожие товары») не нужны.
  if (galleryCount === 0) {
    $('a[href*="/upload/"]').each((_, el) => add($(el).attr("href")));
    $("picture source").each((_, el) => add($(el).attr("srcset") ?? $(el).attr("data-srcset")));
    $("img").each((_, el) => {
      const $el = $(el);
      add($el.attr("data-src") ?? $el.attr("src"));
    });
  }

  const [main = null, ...extra] = ordered;
  return { main, extra: extra.slice(0, 12) };
}

/* ───────── Главная функция ───────── */

export function parseProductHtml(html: string, url: string): RawPodrygkaProduct {
  const $ = cheerio.load(html);
  const disc = canonicalProductUrl(url) ?? canonicalProductUrl($('link[rel="canonical"]').attr("href") ?? "");
  const canonicalHref = $('link[rel="canonical"]').attr("href");
  const canon = (canonicalHref ? canonicalProductUrl(canonicalHref) : null) ?? disc;
  if (!canon) throw new Error(`не удалось извлечь externalId из URL: ${url}`);

  const ld = parseJsonLd($);
  // Заголовок сайта выделяет бренд обратными кавычками (`ARTS`). Сохраняем
  // «сырой» заголовок для извлечения бренда, а в name кладём очищенный.
  const rawTitle = parseTitle($, ld);
  const name = rawTitle ? cleanTitleBackticks(rawTitle) : null;

  // Линеаризация всей страницы: секции ищем по строкам-заголовкам.
  const lines = linearize($, "body");

  const charLines = sectionLines($, lines, SECTION_TITLES.characteristics);
  const characteristics = parseCharacteristics($, charLines);

  const description = section($, lines, SECTION_TITLES.description) ?? ld.description;
  const usage = section($, lines, SECTION_TITLES.usage);
  const composition = cleanComposition(
    section($, lines, SECTION_TITLES.composition),
    usage,
    description,
  );

  const brand = parseBrand($, ld, characteristics, rawTitle);
  const breadcrumbs = parseBreadcrumbs($, ld, name);
  const images = collectImages($, ld);

  // Артикул из характеристик обязан совпадать с id из URL — иначе это
  // сигнал, что вёрстка изменилась (в raw сохраняем оба, решает normalize).
  const externalId = canon.externalId;

  return {
    externalId,
    url: canon.url,
    slug: canon.slug,
    name,
    brand,
    breadcrumbs,
    pathCategories: canon.pathCategories,
    description,
    composition,
    usage,
    characteristics,
    imageUrl: images.main,
    additionalImageUrls: images.extra,
    gtin: ld.gtin,
    scrapedAt: new Date().toISOString(),
  };
}

/** Страница-заглушка «товар не найден» при HTTP 200 (на всякий случай). */
export function looksLikeNotFoundPage(html: string): boolean {
  const $ = cheerio.load(html);
  const h1 = clean($("h1").first().text()).toLowerCase();
  const title = clean($("title").text()).toLowerCase();
  return (
    /страница не найдена|ничего не найдено|товар не найден|404/.test(h1) ||
    /страница не найдена|404/.test(title)
  );
}
