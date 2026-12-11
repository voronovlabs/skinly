/**
 * Skinly · клиент barcodes.olegon.ru — поиск EAN по наименованию товара.
 *
 * ⚠️  Как и barcode-list.ru, это enrichment-КАНДИДАТЫ, а не источник истины.
 *
 * Транспорт: ТОЛЬКО Playwright (Chrome, persistent-профиль
 * data/olegon/chrome-profile — тот же, что у bootstrap-session).
 * Прямые HTTP-запросы (fetch/undici/curl) к сайту не проходят на уровне
 * соединения (fetch failed/timeout и на Mac, и на сервере), при этом
 * браузер и Playwright работают идеально — поэтому HTTP-клиент здесь
 * полностью заменён браузером:
 *   - ОДИН launchPersistentContext + ОДНА Page на весь прогон (lazy),
 *     без перезапуска браузера и новых вкладок на каждый товар;
 *   - поиск: goto search.php → fill input[name="sn"] (форма searchn.php,
 *     поиск штрихкода ПО НАИМЕНОВАНИЮ) → Enter → page.content();
 *   - карточка: page.evaluate(fetch("/", POST i=<id>)) внутри браузерного
 *     контекста (same-origin, те же cookies) — без навигации, Page остаётся
 *     на странице выдачи;
 *   - после прогона вызвать closeOlegonBrowser() (stage делает это в finally);
 *   - повторной авторизации нет: антибот пройден один раз bootstrap'ом,
 *     cookies живут в persistent-профиле. Антибот в ответе →
 *     OlegonAntibotError (обновить сессию: scripts/olegon/bootstrap-session.ts).
 * HTML из page.content() передаётся в существующие парсеры БЕЗ изменений
 * (маркеры и структура те же, что в фикстурах исследования).
 *
 * Маркеры (из реальных фикстур, не угаданы):
 *   выдача:  <h1>Результаты поиска по фразе: …</h1> +
 *            <div id="sresult"><form…><input name="i" value="…">
 *            <button…>НАЗВАНИЕ</button></form>…</div>
 *   пусто:   #sresult = «Нет таких товаров, уточните запрос.»
 *   карточка: <h1 itemprop="name">Товар по штрихкоду: 4084500490581</h1> +
 *            div.data[itemprop=text] «Варианты наименования:…»
 *   антибот: <title>Проверка на ботов</title> / likebot
 *
 * Оркестрация одного query: поиск → pre-rank названий выдачи (карточки НЕ
 * открываем все) → топ MAX_DETAIL_PAGES карточек → EAN (только из явного
 * h1-блока, с проверкой isValidEan) → classifyOlegonCandidates.
 *
 * Классификация переиспользует scoreCandidate/isValidEan/типы barcode-list,
 * добавляя поверх: детектор наборов/объединённых позиций
 * (detectBundleOrMultiProduct: П/Н, НАБОР, «+», «тип/тип», несколько
 * объёмов/видов товара — такие кандидаты НИКОГДА не auto-matched, максимум
 * ambiguous), конфликты вида товара (гель ≠ дезодорант) и форм-фактора
 * (стик ≠ спрей/аэрозоль), штрафы несовпадения объёма и тона/оттенка,
 * выбор лучшего названия кандидата из вариантов карточки и margin-правило:
 * matched при ≥2 сильных кандидатах только если отрыв ≥ MATCH_MARGIN;
 * одинаково сильные разные EAN → ambiguous.
 *
 * Rate limit: общий для поиска и карточек, 1 запрос / 2–3 сек,
 * последовательно. Retry (2, exponential backoff) — только сетевые
 * ошибки / timeout / 429 / 5xx. Антибот и битая структура НЕ ретраятся:
 * бросаются типизированные ошибки → у stage статус error (не not_found).
 *
 * Debug: BARCODE_DEBUG_HTML=1 сохраняет HTML в data/debug/olegon/http/.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as cheerio from "cheerio";
import { chromium, type BrowserContext, type Page } from "playwright";
import {
  isValidEan,
  parseVolume,
  scoreCandidate,
  MATCH_THRESHOLD,
  type BarcodeCandidate,
  type ClassifyResult,
  type FareraQueryInput,
} from "./barcode-list";

const ROOT = path.resolve(__dirname, "..", "..");

export const OLEGON_BASE = "https://barcodes.olegon.ru";
/** Страница с формами поиска (форма searchn.php — поиск по наименованию). */
export const OLEGON_SEARCH_PAGE_URL = `${OLEGON_BASE}/search.php`;
/** Persistent-профиль Chrome (общий с scripts/olegon/bootstrap-session.ts). */
export const OLEGON_PROFILE_DIR = path.join(ROOT, "data", "olegon", "chrome-profile");
const DEBUG_HTML_DIR = path.join(ROOT, "data", "debug", "olegon", "http");

/** Темп: 1 действие (поиск ИЛИ карточка) в 2–3 секунды, общий лимитер. */
const MIN_INTERVAL_MS = 2000;
const JITTER_MS = 1000;
const NAV_TIMEOUT_MS = 30_000;
const SELECTOR_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 2; // 2 повтора (итого до 3 попыток), только сеть/timeout
const BASE_BACKOFF_MS = 1500;

/**
 * Сколько карточек максимум открывать на один query (после pre-rank).
 * Сайт отдаёт максимум 5 результатов («Выводятся только первые 5») —
 * открываем все прошедшие PRE_SCORE_MIN: точный товар в живой выдаче может
 * прийти под сокращённым названием («50МЛ OS ТВ ДЕЗ WHITEWATER») с низким
 * pre-score, и top-3 его терял (реальный кейс Old Spice Whitewater).
 */
export const MAX_DETAIL_PAGES = 5;
/** Отрыв первого от второго сильного кандидата для matched при ≥2 сильных. */
export const MATCH_MARGIN = 0.15;

/* ───────── ошибки транспорта/структуры (НЕ ретраятся) ───────── */

/** Антибот-страница: сессия истекла → нужно обновить session.json. */
export class OlegonAntibotError extends Error {
  readonly code = "OLEGON_ANTIBOT" as const;
  constructor(where: string) {
    super(
      `olegon: антибот-страница (${where}). Обнови сессию: npx tsx scripts/olegon/bootstrap-session.ts`,
    );
    this.name = "OlegonAntibotError";
  }
}

/** Структура страницы не соответствует ожидаемой (не empty-state!). */
export class OlegonInvalidPageError extends Error {
  readonly code = "OLEGON_INVALID_PAGE" as const;
  constructor(where: string, detail: string) {
    super(`olegon: неожиданная структура страницы (${where}): ${detail}`);
    this.name = "OlegonInvalidPageError";
  }
}

/* ───────── browser transport: один Chrome на весь прогон ───────── */

let browserSession: { context: BrowserContext; page: Page } | null = null;

/** Lazy-запуск ОДНОГО persistent Chrome; та же Page на все товары. */
async function getPage(log: (msg: string) => void): Promise<Page> {
  if (browserSession) return browserSession.page;
  try {
    await fs.access(OLEGON_PROFILE_DIR);
  } catch {
    throw new Error(
      `olegon: нет Chrome-профиля ${path.relative(ROOT, OLEGON_PROFILE_DIR)} ` +
        "(антибот не пройден). Создай сессию: npx tsx scripts/olegon/bootstrap-session.ts",
    );
  }
  const headful = process.env.OLEGON_HEADFUL === "1";
  log(
    `[olegon] запускаю Chrome (${headful ? "headful" : "headless"}, profile: ${path.relative(ROOT, OLEGON_PROFILE_DIR)})`,
  );
  const context = await chromium.launchPersistentContext(OLEGON_PROFILE_DIR, {
    channel: "chrome",
    headless: !headful,
    viewport: { width: 1440, height: 900 },
    locale: "ru-RU",
    timezoneId: "Europe/Moscow",
  });
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  page.setDefaultTimeout(SELECTOR_TIMEOUT_MS);
  browserSession = { context, page };
  return page;
}

/**
 * Закрыть браузер после прогона (иначе процесс stage не завершится).
 * Вызывается в finally у stage-barcodes / integration-check; повторный
 * вызов и вызов без запуска — no-op.
 */
export async function closeOlegonBrowser(): Promise<void> {
  if (!browserSession) return;
  const { context } = browserSession;
  browserSession = null;
  await context.close().catch(() => undefined);
}

/* ───────── transport core: rate limit + retry + antibot ───────── */

let lastRequestAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function rateLimit(): Promise<void> {
  const wait = MIN_INTERVAL_MS + Math.floor(Math.random() * JITTER_MS);
  const elapsed = Date.now() - lastRequestAt;
  if (elapsed < wait) await sleep(wait - elapsed);
  lastRequestAt = Date.now();
}

/** Антибот-страница? (маркеры из реальной фикстуры 06-fetch-no-cookies.html) */
export function looksLikeAntibot(html: string, finalUrl = ""): boolean {
  if (/likebot/i.test(finalUrl)) return true;
  return /likebot|Проверка на ботов/i.test(html);
}

async function saveDebugHtml(kind: string, key: string, html: string): Promise<void> {
  if (process.env.BARCODE_DEBUG_HTML !== "1") return;
  const safe = key.replace(/[^a-z0-9а-яё_-]+/gi, "_").slice(0, 60);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 8);
  const file = path.join(DEBUG_HTML_DIR, `${kind}-${safe}-${hash}.html`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, html, "utf-8");
}

/**
 * Обёртка retry для браузерных действий: 2 повтора с exponential backoff
 * ТОЛЬКО для сетевых/timeout-ошибок навигации. Антибот и битая структура
 * (OlegonAntibotError / OlegonInvalidPageError) не ретраятся.
 */
async function withRetry<T>(
  what: string,
  log: (msg: string) => void,
  fn: () => Promise<T>,
): Promise<T> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await rateLimit();
    try {
      return await fn();
    } catch (e) {
      if (e instanceof OlegonAntibotError || e instanceof OlegonInvalidPageError) throw e;
      lastErr = e;
      if (attempt < MAX_RETRIES) {
        const backoff = BASE_BACKOFF_MS * Math.pow(2, attempt);
        log(
          `[olegon] fail ${what} (${e instanceof Error ? e.message.slice(0, 120) : e}), ` +
            `retry ${attempt + 1}/${MAX_RETRIES} in ${backoff}ms`,
        );
        await sleep(backoff);
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`olegon ${what} failed`);
}

/** Селектор формы поиска по наименованию (из реального HTML search.php). */
const SEARCHN_INPUT_SELECTOR = 'form[action="searchn.php"] input[name="sn"]';

/**
 * Открыть search.php устойчиво. Сайт держит висящие соединения рекламных
 * скриптов, из-за чего load-события могут таймаутиться при УЖЕ загруженном
 * DOM (наблюдалось: 2 попытки goto по 30с впустую, третья «проходила»).
 * Поэтому: goto(waitUntil:"commit") + ожидание РЕАЛЬНОГО маркера готовности
 * (форма searchn), а таймаут goto при фактически доступном DOM на нужном
 * URL не считается провалом.
 */
async function gotoSearchForm(page: Page, log: (msg: string) => void): Promise<void> {
  try {
    await page.goto(OLEGON_SEARCH_PAGE_URL, { waitUntil: "commit" });
  } catch (e) {
    if (!page.url().startsWith(OLEGON_BASE)) throw e;
    log(`[olegon] goto timeout, но URL уже ${page.url()} — жду маркер готовности`);
  }
  try {
    await page.waitForSelector(SEARCHN_INPUT_SELECTOR, { timeout: SELECTOR_TIMEOUT_MS });
  } catch {
    const html = await page.content().catch(() => "");
    if (looksLikeAntibot(html, page.url())) {
      await saveDebugHtml("antibot", "search-form", html);
      throw new OlegonAntibotError("search.php");
    }
    // Обычная ошибка (не Invalid/Antibot) → withRetry повторит попытку.
    throw new Error(
      `search.php: форма searchn не появилась (url=${page.url()}, bytes=${html.length})`,
    );
  }
}

/**
 * Поиск по наименованию ЧЕРЕЗ БРАУЗЕР: search.php → fill input[name="sn"]
 * → Enter → ожидание маркера выдачи (#sresult) → page.content().
 * Антибот на любом шаге → OlegonAntibotError (обновить bootstrap-сессию).
 */
export async function fetchOlegonSearchHtml(
  query: string,
  log: (msg: string) => void,
): Promise<string> {
  const html = await withRetry(`search "${query.slice(0, 60)}"`, log, async () => {
    const page = await getPage(log);
    await gotoSearchForm(page, log);
    const input = page.locator(SEARCHN_INPUT_SELECTOR);
    await input.fill(query);
    await sleep(300);
    await input.press("Enter");
    // Ждём маркер ВЫДАЧИ, а не load-событие (см. gotoSearchForm).
    try {
      await page.waitForSelector("#sresult", { timeout: SELECTOR_TIMEOUT_MS });
    } catch {
      const stuck = await page.content().catch(() => "");
      if (looksLikeAntibot(stuck, page.url())) {
        await saveDebugHtml("antibot", query, stuck);
        throw new OlegonAntibotError("searchn.php");
      }
      throw new Error(
        `searchn.php: выдача не появилась (url=${page.url()}, bytes=${stuck.length})`,
      );
    }
    const text = await page.content();
    log(`[olegon] search bytes=${text.length} url=${page.url()}`);
    if (looksLikeAntibot(text, page.url())) {
      await saveDebugHtml("antibot", query, text);
      throw new OlegonAntibotError("searchn.php");
    }
    return text;
  });
  await saveDebugHtml("search", query, html);
  return html;
}

/**
 * Карточка (POST /, поле i) ЧЕРЕЗ БРАУЗЕРНЫЙ same-origin fetch
 * (page.evaluate): те же cookies, без навигации — Page остаётся на выдаче.
 */
export async function fetchOlegonCardHtml(
  id: string,
  log: (msg: string) => void,
): Promise<string> {
  const html = await withRetry(`detail i=${id}`, log, async () => {
    const page = await getPage(log);
    // same-origin fetch требует, чтобы Page была на barcodes.olegon.ru
    // (после поиска — так; защита на случай прямого вызова).
    if (!page.url().startsWith(OLEGON_BASE)) {
      await gotoSearchForm(page, log);
    }
    const text = await page.evaluate(async (cardId: string) => {
      const r = await fetch("/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `i=${encodeURIComponent(cardId)}`,
        credentials: "include",
      });
      return r.text();
    }, id);
    log(`[olegon] detail i=${id} bytes=${text.length}`);
    if (looksLikeAntibot(text, "")) {
      await saveDebugHtml("antibot", `detail-${id}`, text);
      throw new OlegonAntibotError("card (POST /)");
    }
    return text;
  });
  await saveDebugHtml("detail", id, html);
  return html;
}

/* ───────── парсинг выдачи ───────── */

export interface OlegonSearchResult {
  /** Название результата (текст кнопки). */
  name: string;
  /** Внутренний id карточки (hidden input name="i"). */
  id: string;
  /** URL «карточки» для логов (реально открывается POST /, поле i). */
  url: string;
  /** Позиция в выдаче, 0-based. */
  position: number;
}

export type OlegonSearchPage =
  | { kind: "results"; results: OlegonSearchResult[] }
  | { kind: "empty" };

const EMPTY_STATE_RE = /Нет таких товаров/i;
const SEARCH_H1_RE = /Результаты поиска по фразе/i;

function cleanText(s: string): string {
  return s.replace(/ /g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Распарсить страницу выдачи searchn.php.
 * Явный empty-state → { kind: "empty" } (это будущий not_found).
 * Отсутствие ожидаемых маркеров (h1 + #sresult) → OlegonInvalidPageError
 * (это будущий error, НЕ not_found).
 */
export function parseOlegonSearchPage(html: string): OlegonSearchPage {
  if (looksLikeAntibot(html)) throw new OlegonAntibotError("search page");
  const $ = cheerio.load(html);

  const h1 = cleanText($("h1").first().text());
  const sresult = $("#sresult");
  if (!SEARCH_H1_RE.test(h1) || sresult.length === 0) {
    throw new OlegonInvalidPageError(
      "search",
      `нет маркеров выдачи (h1="${h1.slice(0, 60)}", #sresult=${sresult.length}, bytes=${html.length})`,
    );
  }

  if (EMPTY_STATE_RE.test(cleanText(sresult.text()))) return { kind: "empty" };

  const results: OlegonSearchResult[] = [];
  sresult.find("form").each((_, form) => {
    const id = $(form).find('input[name="i"]').attr("value");
    const name = cleanText($(form).find("button").first().text());
    if (!id || !/^\d+$/.test(id) || !name) return; // служебные формы пропускаем
    results.push({
      name,
      id,
      url: `${OLEGON_BASE}/ (POST i=${id})`,
      position: results.length,
    });
  });

  if (results.length === 0) {
    // #sresult есть, но ни результатов, ни явного empty-state — подозрительно.
    throw new OlegonInvalidPageError(
      "search",
      `#sresult без результатов и без явного empty-state (bytes=${html.length})`,
    );
  }
  return { kind: "results", results };
}

/* ───────── парсинг карточки ───────── */

export interface OlegonCard {
  /** EAN из явного блока «Товар по штрихкоду: N»; null, если блока нет. */
  ean: string | null;
  /** Варианты наименования (для диагностики). */
  names: string[];
  /** «Производство: …», если есть. */
  production: string | null;
  /** «Характеристики товара: …», если есть. */
  characteristics: string | null;
}

const CARD_EAN_RE = /Товар по штрихкоду:\s*(\d{8,14})/;

/**
 * Распарсить карточку товара (ответ POST /, поле i).
 * EAN берётся ТОЛЬКО из явного h1-блока «Товар по штрихкоду: N» — никаких
 * «случайных чисел со всей страницы». Карточка без обоих маркеров (нет ни
 * h1-штрихкода, ни «Варианты наименования») → OlegonInvalidPageError.
 */
export function parseOlegonCardHtml(html: string): OlegonCard {
  if (looksLikeAntibot(html)) throw new OlegonAntibotError("card page");
  const $ = cheerio.load(html);

  let ean: string | null = null;
  $("h1").each((_, el) => {
    if (ean) return;
    const m = cleanText($(el).text()).match(CARD_EAN_RE);
    if (m) ean = m[1];
  });

  let names: string[] = [];
  let production: string | null = null;
  let characteristics: string | null = null;
  $("div.data").each((_, el) => {
    const text = cleanText($(el).text());
    if (/^Варианты наименования:/i.test(text)) {
      names = text
        .replace(/^Варианты наименования:\s*/i, "")
        .split(/,\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (/^Производство:/i.test(text)) {
      production = text.replace(/^Производство:\s*/i, "").trim() || null;
    } else if (/^Характеристики товара:/i.test(text)) {
      characteristics = text.replace(/^Характеристики товара:\s*/i, "").trim() || null;
    }
  });

  if (ean == null && names.length === 0) {
    throw new OlegonInvalidPageError(
      "card",
      `нет ни «Товар по штрихкоду», ни «Варианты наименования» (bytes=${html.length})`,
    );
  }
  return { ean, names, production, characteristics };
}

/* ───────── scoring поверх scoreCandidate ───────── */

/**
 * Объёмы/веса в названии БЕЗ «шт» (штуки — количество в мультипаке одного
 * SKU, а не второй товар: «МЫЛО 4ШТ 75Г» — один товар).
 */
const VOLUME_ALL_RE = /(\d+(?:[.,]\d+)?)\s*(мл|ml|гр|г|g|кг|kg|л|l)(?![а-яёa-z])/gi;

/** Множество РАЗНЫХ объёмов из названия (числа; «50МЛ … 250МЛ» → {50, 250}). */
function volumesOf(name: string): Set<number> {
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
 * набора/объединённой позиции; вид кандидата, не пересекающийся с видом
 * товара, — конфликт («гель для душа» ≠ дезодорант).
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
 * Маркеры (из реальных названий olegon): «П/Н», «НАБОР», «ПОДАРОЧН…», «+»,
 * «тип/тип» через слэш, несколько РАЗНЫХ объёмов, несколько РАЗНЫХ видов
 * товара. Такой кандидат никогда не получает auto-matched (максимум
 * ambiguous), если сам исходный товар — не набор.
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
const SHADE_STANDALONE_RE = /(?<![\d.,-])(\d{1,2}[.-]\d{1,3})(?!\s*(?:мл|ml|гр|г|g|кг|kg|л|l|шт|%))(?!\d)/i;

/** Нормализованный тон/оттенок из текста или null. */
export function extractShade(text: string): string | null {
  const m = SHADE_PREFIX_RE.exec(text) ?? SHADE_STANDALONE_RE.exec(text);
  if (!m) return null;
  // нормализация: lowercase, запятая→точка, ведущие нули числовых частей
  return m[1]
    .toLowerCase()
    .replace(",", ".")
    .split(/([.\-/])/)
    .map((part) => (/^\d+$/.test(part) ? String(parseInt(part, 10)) : part))
    .join("");
}

/** Штрафы/бонусы поверх базового scoreCandidate (см. шапку файла). */
const PENALTY_BUNDLE = 0.3;
const PENALTY_FORM_CONFLICT = 0.25;
const PENALTY_KIND_CONFLICT = 0.25;
const PENALTY_VOLUME_MISMATCH = 0.2;
const PENALTY_SHADE_MISMATCH = 0.35;
const BONUS_FORM_MATCH = 0.05;

/**
 * Оценка кандидата для Olegon: scoreCandidate + штрафы за набор/объединённую
 * позицию, конфликт вида товара (гель ≠ дезодорант), конфликт форм-фактора
 * (стик ≠ спрей/аэрозоль), несовпадение объёма и тона/оттенка; небольшой
 * бонус за совпавший форм-фактор. 0..1.
 */
export function scoreOlegonCandidate(input: FareraQueryInput, cand: BarcodeCandidate): number {
  let s = scoreCandidate(input, cand);

  // Штраф набора — только если сам товар НЕ набор (набор-к-набору честно).
  const inputIsBundle = detectBundleOrMultiProduct(input.title ?? "");
  const candIsBundle = detectBundleOrMultiProduct(cand.name);
  if (candIsBundle && !inputIsBundle) s -= PENALTY_BUNDLE;

  // Форм-фактор: «стик» должен совпадать со «стик»; спрей/аэрозоль — конфликт.
  const inForms = formsOf(input.title ?? "");
  const candForms = formsOf(cand.name);
  if (inForms.size > 0 && candForms.size > 0) {
    if ([...inForms].some((f) => candForms.has(f))) s += BONUS_FORM_MATCH;
    else s -= PENALTY_FORM_CONFLICT;
  }

  // Вид товара: кандидат-«гель д/душа» против товара-дезодоранта — конфликт.
  const inKinds = kindsOf(input.title ?? "");
  const candKinds = kindsOf(cand.name);
  if (
    inKinds.size > 0 &&
    candKinds.size > 0 &&
    ![...inKinds].some((k) => candKinds.has(k))
  ) {
    s -= PENALTY_KIND_CONFLICT;
  }

  // Объём. Набор-против-набора сравнивается МНОЖЕСТВАМИ объёмов (первый
  // объём в двух записях одного набора может быть разным: «250мл+50мл» vs
  // «50МЛ/…250МЛ»); одиночный SKU — по первому объёму, как в scoreCandidate.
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
 * Лучшее название кандидата: из названия результата поиска и вариантов
 * наименования карточки выбирается то, что даёт максимальный score против
 * товара. Это легитимно: все варианты — названия ОДНОГО товара (одного EAN);
 * в живой выдаче точный товар часто приходит под сокращённым названием
 * («50МЛ OS ТВ ДЕЗ WHITEWATER»), а полный вариант лежит в карточке.
 */
export function pickBestCandidateName(
  input: FareraQueryInput,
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

/**
 * classifyCandidates для Olegon: тот же контракт ClassifyResult, но
 * с scoreOlegonCandidate и margin-правилом:
 *   - 0 кандидатов → not_found (вызывающий убеждается, что это empty-state);
 *   - НАБОР/объединённая позиция НИКОГДА не auto-matched (максимум
 *     ambiguous) — если только сам товар не набор;
 *   - единственный кандидат: валидный EAN, score ≥ 0.5, не набор → matched;
 *   - ровно один сильный (≥ MATCH_THRESHOLD + валидный EAN, не набор) → matched;
 *   - ≥2 сильных РАЗНЫХ EAN → matched топ-1 ТОЛЬКО при отрыве
 *     ≥ MATCH_MARGIN, иначе ambiguous (одинаково сильные → ambiguous);
 *   - иначе ambiguous.
 */
export function classifyOlegonCandidates(
  input: FareraQueryInput,
  candidates: BarcodeCandidate[],
): ClassifyResult {
  const scored = candidates
    .map((c) => ({ ...c, score: scoreOlegonCandidate(input, c) }))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

  if (scored.length === 0) {
    return { status: "not_found", barcode: null, matchedName: null, score: 0, candidates: [] };
  }

  // Товар сам набор → кандидатам-наборам можно матчиться.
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
    (best.score ?? 0) >= 0.5 &&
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

/* ───────── pre-rank выдачи ───────── */

export interface OlegonRankedResult {
  id: string;
  /** Лучшее (по pre-score) название среди дублей одного id. */
  name: string;
  /** Pre-score ТОЛЬКО по названию (карточка ещё не открыта). */
  pre: number;
}

/**
 * Ранжирование результатов выдачи по названиям БЕЗ открытия карточек.
 * Дедуп по id карточки (несколько вариантов названия могут вести на одну
 * карточку — берём лучший по pre-score). Сортировка по убыванию pre.
 */
export function preRankOlegonResults(
  input: FareraQueryInput,
  results: OlegonSearchResult[],
): OlegonRankedResult[] {
  const byId = new Map<string, OlegonRankedResult>();
  for (const r of results) {
    const pre = scoreOlegonCandidate(input, {
      barcode: "",
      name: r.name,
      unit: null,
      rating: null,
    });
    const known = byId.get(r.id);
    if (!known || pre > known.pre) byId.set(r.id, { id: r.id, name: r.name, pre });
  }
  return [...byId.values()].sort((a, b) => b.pre - a.pre);
}

/* ───────── оркестрация одного query ───────── */

/**
 * Полный цикл одного поискового запроса:
 *   поиск → parse → pre-rank названий → топ MAX_DETAIL_PAGES карточек
 *   (кэш карточек шарится между fallback-query одного товара) →
 *   EAN + isValidEan → classifyOlegonCandidates.
 *
 * Возвращает ClassifyResult (та же семантика, что у barcode-list):
 *   - not_found — явный empty-state либо ни одной карточки с валидным EAN;
 *   - matched / ambiguous — по classifyOlegonCandidates.
 * Ошибки транспорта/структуры (включая антибот) БРОСАЮТСЯ — у вызывающего
 * это error, не not_found.
 */
export async function searchOlegonAndClassify(
  input: FareraQueryInput,
  query: string,
  log: (msg: string) => void,
  opts: {
    /** Кэш карточек между query одного товара: id → карточка. */
    cardCache?: Map<string, OlegonCard>;
    /** Счётчик HTTP-запросов (для статистики stage). */
    onHttp?: (kind: "search" | "detail") => void;
  } = {},
): Promise<ClassifyResult> {
  const cardCache = opts.cardCache ?? new Map<string, OlegonCard>();

  opts.onHttp?.("search");
  const html = await fetchOlegonSearchHtml(query, log);
  const page = parseOlegonSearchPage(html);

  if (page.kind === "empty") {
    log(`[olegon] query="${query}" — явный empty-state`);
    return { status: "not_found", barcode: null, matchedName: null, score: 0, candidates: [] };
  }

  log(`[olegon] query="${query}" results=${page.results.length}`);

  // Pre-rank ТОЛЬКО по названиям выдачи; дедуп по id (лучшее название).
  const ranked = preRankOlegonResults(input, page.results);

  // Olegon отдаёт максимум 5 результатов. Открываем все top-N без
  // предварительного порога: точный товар может иметь сокращённое имя
  // в выдаче и низкий pre-score, но полные варианты названия есть в карточке.
  const toOpen = ranked.slice(0, MAX_DETAIL_PAGES);

  if (toOpen.length === 0) {
    throw new OlegonInvalidPageError(
      "search",
      `выдача распарсилась, но после дедупликации нет карточек`,
    );
  }

  // Карточки: только топ-N, последовательно, с кэшем.
  const pool = new Map<string, BarcodeCandidate>(); // barcode → кандидат
  for (let i = 0; i < toOpen.length; i++) {
    const r = toOpen[i];
    let card = cardCache.get(r.id);
    if (!card) {
      log(`[olegon] detail ${i + 1}/${toOpen.length} id=${r.id} pre=${r.pre}`);
      opts.onHttp?.("detail");
      const cardHtml = await fetchOlegonCardHtml(r.id, log);
      card = parseOlegonCardHtml(cardHtml);
      cardCache.set(r.id, card);
    } else {
      log(`[olegon] detail id=${r.id} из кэша`);
    }
    if (!card.ean) {
      log(`[olegon] detail id=${r.id} — карточка без EAN-блока, пропускаю`);
      continue;
    }
    if (!isValidEan(card.ean)) {
      log(`[olegon] detail id=${r.id} EAN=${card.ean} невалидная контрольная сумма, пропускаю`);
      continue;
    }
    // Название кандидата — ЛУЧШИЙ вариант из (название результата поиска +
    // варианты наименования карточки): в выдаче точный товар может прийти
    // под сокращённым именем, а полный вариант лежит в карточке (все
    // варианты — имена одного EAN, это не cherry-picking чужого названия).
    const bestName = pickBestCandidateName(input, [r.name, ...card.names]);
    log(
      `[olegon] detail EAN=${card.ean} score=${bestName.score} name="${bestName.name.slice(0, 80)}"`,
    );
    const known = pool.get(card.ean);
    const knownScore = known ? pickBestCandidateName(input, [known.name]).score : -1;
    if (!known || bestName.score > knownScore) {
      pool.set(card.ean, { barcode: card.ean, name: bestName.name, unit: null, rating: null });
    }
  }

  return classifyOlegonCandidates(input, [...pool.values()]);
}
