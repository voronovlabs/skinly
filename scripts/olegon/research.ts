/**
 * ВРЕМЕННЫЙ исследовательский скрипт barcodes.olegon.ru (НЕ production).
 *
 * Цель — собрать реальные HTML-примеры для написания парсера
 * (селекторы не угадываем):
 *   1. search.php после прохождения антибот-проверки (likebot.htm);
 *   2. выдача по запросу «ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ»;
 *   3. карточки результатов (ищем ту, где EAN 4084500490581);
 *   4. пустая выдача (заведомо мусорный запрос);
 *   5. проверка: работают ли cookies из Playwright с обычным fetch
 *      (реплей последнего search-запроса без браузера).
 *
 * Всё сохраняется в data/debug/olegon/research/:
 *   *.html, *.png и meta.json (URL'ы, метод/параметры формы, вердикты).
 *
 * Запуск (локально, нужен установленный Google Chrome):
 *   npx tsx scripts/olegon/research.ts             # headful (по умолчанию —
 *                                                  # антибот может требовать клика)
 *   npx tsx scripts/olegon/research.ts --headless
 *
 * Темп: >= 2.5 сек между действиями, никакой параллельности.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page, type Request } from "playwright";

const ROOT = path.resolve(__dirname, "..", "..");
const OUT_DIR = path.join(ROOT, "data", "debug", "olegon", "research");
const PROFILE_DIR = path.join(ROOT, "data", "olegon", "chrome-profile");

const BASE = "https://barcodes.olegon.ru";
const SEARCH_URL = `${BASE}/search.php`;

const QUERY = "ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ";
const EMPTY_QUERY = "зцщшфывапр0987654321нетакого";
const TARGET_EAN = "4084500490581";

/** Сколько карточек результатов максимум открыть при исследовании. */
const MAX_DETAIL_PAGES = 8;
/** Пауза между действиями (антибот; никакой параллельности). */
const PAUSE_MS = 2500;
/** Сколько ждать прохождения антибот-проверки (headful — можно кликнуть руками). */
const ANTIBOT_WAIT_MS = 180_000;

const { values: args } = parseArgs({
  options: {
    headless: { type: "boolean", default: false },
  },
});

function ts(msg: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Антибот-страница: редирект на likebot.htm или характерный текст. */
function looksLikeAntibot(html: string, url: string): boolean {
  if (/likebot/i.test(url)) return true;
  return /likebot|Проверка на ботов|проверка, что вы не бот/i.test(html);
}

async function save(name: string, content: string | Buffer): Promise<void> {
  const file = path.join(OUT_DIR, name);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  ts(`saved ${path.relative(ROOT, file)} (${content.length} bytes)`);
}

async function snapshot(page: Page, base: string): Promise<string> {
  const html = await page.content();
  await save(`${base}.html`, html);
  await page.screenshot({ path: path.join(OUT_DIR, `${base}.png`), fullPage: true }).catch(() => undefined);
  return html;
}

/** Дождаться, пока страница перестанет быть антибот-заглушкой. */
async function waitAntibot(page: Page): Promise<boolean> {
  const t0 = Date.now();
  let warned = false;
  while (Date.now() - t0 < ANTIBOT_WAIT_MS) {
    const html = await page.content().catch(() => "");
    if (html.length > 0 && !looksLikeAntibot(html, page.url())) return true;
    if (!warned) {
      ts("антибот-проверка: жду прохождения (если открыто окно — пройди её вручную)…");
      warned = true;
    }
    await sleep(2000);
  }
  return false;
}

interface CapturedRequest {
  method: string;
  url: string;
  postData: string | null;
  contentType: string | null;
}

async function main(): Promise<void> {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const meta: Record<string, unknown> = { startedAt: new Date().toISOString() };

  ts(`launch Chrome (${args.headless ? "headless" : "headful"}), profile: ${path.relative(ROOT, PROFILE_DIR)}`);
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless: args.headless ?? false,
    viewport: { width: 1440, height: 900 },
    locale: "ru-RU",
    timezoneId: "Europe/Moscow",
  });
  const page = context.pages()[0] ?? (await context.newPage());
  page.setDefaultNavigationTimeout(30_000);
  page.setDefaultTimeout(15_000);

  // Ловим реальные запросы к сайту — чтобы узнать метод/параметры формы поиска.
  const requests: CapturedRequest[] = [];
  page.on("request", (req: Request) => {
    if (req.url().includes("olegon.ru") && req.isNavigationRequest()) {
      requests.push({
        method: req.method(),
        url: req.url(),
        postData: req.postData(),
        contentType: req.headers()["content-type"] ?? null,
      });
    }
  });

  try {
    /* ── 1. Форма поиска (+ антибот) ── */
    ts(`goto ${SEARCH_URL}`);
    await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded" });
    const passed = await waitAntibot(page);
    meta.antibotPassed = passed;
    if (!passed) {
      await snapshot(page, "antibot-stuck");
      throw new Error("антибот-проверка не пройдена за отведённое время");
    }
    await sleep(PAUSE_MS);
    await snapshot(page, "01-search-form");
    meta.searchFormUrl = page.url();

    // Инвентаризация форм и полей — чтобы не угадывать имена параметров.
    meta.forms = await page.evaluate(() =>
      [...document.querySelectorAll("form")].map((f) => ({
        action: f.getAttribute("action"),
        method: f.getAttribute("method"),
        inputs: [...f.querySelectorAll("input,select,textarea,button")].map((i) => ({
          tag: i.tagName.toLowerCase(),
          type: i.getAttribute("type"),
          name: i.getAttribute("name"),
          value: (i as HTMLInputElement).value?.slice(0, 60) ?? null,
        })),
      })),
    );
    ts(`forms: ${JSON.stringify(meta.forms)}`);

    /* ── 2. Поиск Old Spice ── */
    const input = page
      .locator('form input[type="text"], form input[type="search"], form input:not([type])')
      .first();
    await input.waitFor({ state: "visible" });
    await input.fill(QUERY);
    await sleep(500);
    await Promise.all([
      page.waitForLoadState("domcontentloaded"),
      input.press("Enter"),
    ]);
    await waitAntibot(page);
    await sleep(PAUSE_MS);
    const resultsHtml = await snapshot(page, "02-search-results");
    meta.searchResultsUrl = page.url();
    meta.searchResultsHasTargetEan = resultsHtml.includes(TARGET_EAN);

    // Все ссылки выдачи — для изучения структуры (какие ведут на карточки).
    const links = await page.evaluate(() =>
      [...document.querySelectorAll("a[href]")].map((a) => ({
        href: (a as HTMLAnchorElement).href,
        text: (a.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
      })),
    );
    meta.resultLinks = links;

    /* ── 3. Карточки результатов ── */
    // Товарные ссылки: на этот же хост, не служебные (search/index/likebot/#).
    const detailLinks = links
      .filter((l) => l.href.startsWith(BASE))
      .filter((l) => !/search\.php|likebot|index\.php|^\s*$|#/.test(l.href.slice(BASE.length)))
      .filter((l) => l.text.length >= 5);
    const seen = new Set<string>();
    const toVisit = detailLinks.filter((l) => {
      if (seen.has(l.href)) return false;
      seen.add(l.href);
      return true;
    }).slice(0, MAX_DETAIL_PAGES);
    meta.detailVisited = [] as unknown[];

    let foundTarget = false;
    for (let i = 0; i < toVisit.length; i++) {
      const l = toVisit[i];
      await sleep(PAUSE_MS);
      ts(`detail ${i + 1}/${toVisit.length}: ${l.href}`);
      await page.goto(l.href, { waitUntil: "domcontentloaded" });
      await waitAntibot(page);
      const html = await snapshot(page, `03-detail-${i + 1}`);
      const hasEan = html.includes(TARGET_EAN);
      (meta.detailVisited as unknown[]).push({ url: l.href, text: l.text, hasTargetEan: hasEan });
      if (hasEan && !foundTarget) {
        foundTarget = true;
        await save(`03-detail-TARGET-${TARGET_EAN}.html`, html);
        ts(`✓ карточка с EAN ${TARGET_EAN} найдена: ${l.href}`);
      }
    }
    meta.foundTargetEan = foundTarget;

    /* ── 4. Пустая выдача ── */
    await sleep(PAUSE_MS);
    await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded" });
    await waitAntibot(page);
    const input2 = page
      .locator('form input[type="text"], form input[type="search"], form input:not([type])')
      .first();
    await input2.waitFor({ state: "visible" });
    await input2.fill(EMPTY_QUERY);
    await sleep(500);
    await Promise.all([
      page.waitForLoadState("domcontentloaded"),
      input2.press("Enter"),
    ]);
    await waitAntibot(page);
    await sleep(PAUSE_MS);
    await snapshot(page, "04-empty-results");
    meta.emptyResultsUrl = page.url();

    /* ── 5. Cookies из Playwright + обычный fetch ── */
    const cookies = await context.cookies(BASE);
    meta.cookies = cookies.map((c) => ({ name: c.name, domain: c.domain, expires: c.expires }));
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const ua = await page.evaluate(() => navigator.userAgent);
    meta.userAgent = ua;

    // Реплей поискового запроса (метод/URL/тело — как ходил браузер).
    const searchReq =
      [...requests].reverse().find((r) => r.url.includes("search.php") && r.url !== SEARCH_URL) ??
      [...requests].reverse().find((r) => r.url.includes("search.php"));
    meta.capturedRequests = requests;

    if (searchReq) {
      ts(`replay ${searchReq.method} ${searchReq.url} обычным fetch с cookies…`);
      const res = await fetch(searchReq.url, {
        method: searchReq.method,
        headers: {
          "User-Agent": ua,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
          Cookie: cookieHeader,
          ...(searchReq.contentType ? { "Content-Type": searchReq.contentType } : {}),
        },
        body: searchReq.method === "POST" ? searchReq.postData : undefined,
        redirect: "follow",
      });
      const body = await res.text();
      await save("05-fetch-with-cookies.html", body);
      meta.fetchWithCookies = {
        status: res.status,
        bytes: body.length,
        antibot: looksLikeAntibot(body, searchReq.url),
        finalUrl: res.url,
      };
      ts(`fetch+cookies: HTTP ${res.status}, ${body.length} bytes, antibot=${looksLikeAntibot(body, searchReq.url)}`);

      // Контрольный фетч БЕЗ cookies — нужны ли они вообще.
      await sleep(PAUSE_MS);
      const res2 = await fetch(searchReq.url, {
        method: searchReq.method,
        headers: {
          "User-Agent": ua,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
          ...(searchReq.contentType ? { "Content-Type": searchReq.contentType } : {}),
        },
        body: searchReq.method === "POST" ? searchReq.postData : undefined,
        redirect: "follow",
      });
      const body2 = await res2.text();
      await save("06-fetch-no-cookies.html", body2);
      meta.fetchNoCookies = {
        status: res2.status,
        bytes: body2.length,
        antibot: looksLikeAntibot(body2, searchReq.url),
        finalUrl: res2.url,
      };
      ts(`fetch без cookies: HTTP ${res2.status}, ${body2.length} bytes, antibot=${looksLikeAntibot(body2, searchReq.url)}`);
    } else {
      ts("⚠ не удалось поймать search-запрос (см. meta.json → capturedRequests)");
    }
  } finally {
    meta.finishedAt = new Date().toISOString();
    await save("meta.json", JSON.stringify(meta, null, 2));
    await context.close().catch(() => undefined);
  }

  ts("готово. Изучи data/debug/olegon/research/*.html и meta.json");
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
