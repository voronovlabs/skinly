/**
 * Discovery: полный список URL карточек — из sitemap.
 *
 *   sitemap.xml (index) → sitemap_products*.xml (urlset) → <loc>
 *
 * URL карточки: https://www.podrygka.ru/catalog/<lvl1>/<lvl2>/<lvl3>/<id>-<slug>/
 * Числовой <id> = «Артикул» в характеристиках = стабильный externalId.
 *
 * Листинги категорий (`?PAGEN_1=N`) не используются: закрыты в robots.txt и
 * не нужны — sitemap полнее (товар в нескольких категориях встречается по
 * одному URL). Дубли по id внутри sitemap схлопываются здесь же.
 */

import { promises as fs } from "node:fs";
import { gunzipSync } from "node:zlib";
import { BASE_URL, PATHS, SITEMAP_INDEX_URL, SITEMAP_PRODUCTS_URL } from "./config";
import { fetchText } from "./fetcher";
import { debug, ts } from "./logger";
import { saveJson } from "./storage";

export interface DiscoveredProduct {
  externalId: string;
  url: string;
  slug: string;
  /** Сегменты пути между /catalog/ и <id>-<slug>/ (ukhod/litso/kremy). */
  pathCategories: string[];
}

const PRODUCT_PATH_RE =
  /^https?:\/\/(?:www\.)?podrygka\.ru\/catalog\/((?:[a-z0-9_\-]+\/)*)(\d+)-([a-z0-9_\-]+)\/?(?:[?#].*)?$/i;

/** Канонизирует URL карточки: абсолютный, https, www, без query/fragment, со слэшем. */
export function canonicalProductUrl(href: string): DiscoveredProduct | null {
  const abs = href.startsWith("/") ? `${BASE_URL}${href}` : href;
  const m = abs.match(PRODUCT_PATH_RE);
  if (!m) return null;
  const [, pathPart, externalId, slug] = m;
  const pathCategories = pathPart.split("/").filter(Boolean);
  return {
    externalId,
    slug,
    pathCategories,
    url: `${BASE_URL}/catalog/${pathCategories.map((c) => c + "/").join("")}${externalId}-${slug}/`,
  };
}

function extractLocs(xml: string): string[] {
  const out: string[] = [];
  for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) out.push(m[1].trim());
  return out;
}

async function fetchXml(url: string): Promise<string> {
  const res = await fetchText(url, { notFoundIsError: false });
  const text = res.text;
  // .xml.gz отдаётся как бинарь — на всякий случай (сейчас sitemap не сжат).
  if (/\.gz(\?|$)/i.test(url) && !text.trimStart().startsWith("<")) {
    return gunzipSync(Buffer.from(text, "latin1")).toString("utf-8");
  }
  return text;
}

/**
 * Список sitemap-файлов с товарами: из индекса берём все `sitemap_products*.xml`;
 * если индекс недоступен/пуст — используем известный URL напрямую.
 */
async function productSitemapUrls(): Promise<string[]> {
  try {
    const xml = await fetchXml(SITEMAP_INDEX_URL);
    const locs = extractLocs(xml).filter((u) => /sitemap_products[^/]*\.xml/i.test(u));
    if (locs.length > 0) return locs;
  } catch (e) {
    ts(`sitemap index: ${(e as Error).message} — использую ${SITEMAP_PRODUCTS_URL}`);
  }
  return [SITEMAP_PRODUCTS_URL];
}

/** Все товары из sitemap (дедуп по externalId, порядок sitemap сохраняется). */
export async function discoverFromSitemap(): Promise<DiscoveredProduct[]> {
  const urls = await productSitemapUrls();
  const byId = new Map<string, DiscoveredProduct>();
  let seenLocs = 0;
  let nonProduct = 0;
  for (const smUrl of urls) {
    ts(`sitemap: fetching ${smUrl}`);
    const xml = await fetchXml(smUrl);
    for (const loc of extractLocs(xml)) {
      seenLocs++;
      const p = canonicalProductUrl(loc);
      if (!p) {
        nonProduct++;
        debug(`sitemap: не карточка — ${loc}`);
        continue;
      }
      if (!byId.has(p.externalId)) byId.set(p.externalId, p);
    }
  }
  const out = [...byId.values()];
  ts(`sitemap: <loc>=${seenLocs}, карточек=${out.length}, не карточек=${nonProduct}, дублей id=${seenLocs - nonProduct - out.length}`);
  return out;
}

/** Sitemap с кэшем на диске (полный список ~десятки тысяч URL). */
export async function loadProductList(opts: { refresh: boolean }): Promise<DiscoveredProduct[]> {
  if (!opts.refresh) {
    try {
      const raw = await fs.readFile(PATHS.sitemapCacheJson, "utf-8");
      const parsed = JSON.parse(raw) as { fetchedAt: string; products: DiscoveredProduct[] };
      if (Array.isArray(parsed.products) && parsed.products.length > 0) {
        ts(`sitemap: кэш ${PATHS.sitemapCacheJson} (${parsed.products.length} карточек, ${parsed.fetchedAt}); --refresh-sitemap для обновления`);
        return parsed.products;
      }
    } catch {
      /* кэша нет — качаем */
    }
  }
  const products = await discoverFromSitemap();
  await saveJson(PATHS.sitemapCacheJson, { fetchedAt: new Date().toISOString(), products });
  return products;
}

/* ───────── Репрезентативная выборка (--sample) ───────── */

/**
 * Round-robin по группам (lvl1/lvl2 пути URL): для --limit 20 даёт товары
 * из ~20 разных подкатегорий, а не 20 блесков одной линейки подряд.
 * Детерминирована (порядок sitemap), чтобы resume/повторы были воспроизводимы.
 */
export function selectRepresentativeSample(
  products: readonly DiscoveredProduct[],
  limit: number,
  opts: { pathPrefix?: string } = {},
): DiscoveredProduct[] {
  const pool = opts.pathPrefix
    ? products.filter((p) => p.pathCategories.join("/").startsWith(opts.pathPrefix!))
    : products;
  const groups = new Map<string, DiscoveredProduct[]>();
  for (const p of pool) {
    // Группируем по 3 уровням пути (напр. ukhod/litso/kremy) — так выборка
    // расходится по конкретным подкатегориям, а не сваливает весь «litso» вместе.
    const key = p.pathCategories.slice(0, 3).join("/") || "_root";
    const arr = groups.get(key) ?? [];
    arr.push(p);
    groups.set(key, arr);
  }
  const keys = [...groups.keys()].sort();
  const out: DiscoveredProduct[] = [];
  const cursors = new Map(keys.map((k) => [k, 0]));
  while (out.length < limit) {
    let progressed = false;
    for (const k of keys) {
      const arr = groups.get(k)!;
      const i = cursors.get(k)!;
      if (i >= arr.length) continue;
      out.push(arr[i]);
      cursors.set(k, i + 1);
      progressed = true;
      if (out.length >= limit) break;
    }
    if (!progressed) break;
  }
  return out;
}
