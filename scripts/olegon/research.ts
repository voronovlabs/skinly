/**
 * ВРЕМЕННЫЙ исследовательский скрипт barcodes.olegon.ru (НЕ production). v2.
 *
 * Прогон v1 показал (data/debug/olegon/research/meta.json):
 *   - на search.php ДВЕ формы: POST / (поле `c`, поиск товара ПО ШТРИХКОДУ)
 *     и POST searchn.php (поле `sn`, поиск ШТРИХКОДА ПО НАИМЕНОВАНИЮ);
 *   - v1 ошибочно заполнял `c` названием → «Товар по штрихкоду … не найден»;
 *   - обычный fetch С cookies из Playwright проходит антибот (200, не likebot);
 *     без cookies → «Проверка на ботов» (likebot.php).
 *
 * v2 работает с ПРАВИЛЬНОЙ формой searchn.php (селектор взят из реального
 * HTML 01-search-form.html, не угадан):
 *   1. поиск sn=«ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ» → HTML выдачи;
 *   2. открыть до 8 ссылок выдачи → HTML карточек (ищем EAN 4084500490581);
 *   3. пустая выдача searchn (мусорный запрос);
 *   4. реплей searchn-POST обычным fetch с cookies (+ lowercase-вариант);
 *   5. сохранить сессию для production-клиента: data/olegon/session.json
 *      ({ userAgent, cookies }).
 *
 * Файлы: data/debug/olegon/research/1x-*.html|png + meta2.json.
 *
 * Запуск:  npx tsx scripts/olegon/research.ts   (--headless опционально)
 * Темп: >= 2.5 сек между действиями, без параллельности.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page, type Request } from "playwright";

const ROOT = path.resolve(__dirname, "..", "..");
const OUT_DIR = path.join(ROOT, "data", "debug", "olegon", "research");
const PROFILE_DIR = path.join(ROOT, "data", "olegon", "chrome-profile");
const SESSION_FILE = path.join(ROOT, "data", "olegon", "session.json");

const BASE = "https://barcodes.olegon.ru";
const SEARCH_URL = `${BASE}/search.php`;

const QUERY = "ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ";
const EMPTY_QUERY = "ЗЦЩШФЫВАПР0987654321НЕТАКОГО";
const TARGET_EAN = "4084500490581";

const MAX_DETAIL_PAGES = 8;
const PAUSE_MS = 2500;
const ANTIBOT_WAIT_MS = 180_000;

/** Селекторы из РЕАЛЬНОГО HTML (01-search-form.html), не угаданы. */
const SEARCHN_FORM = 'form[action="searchn.php"]';
const SEARCHN_INPUT = `${SEARCHN_FORM} input[name="sn"]`;

const { values: args } = parseArgs({
  options: { headless: { type: "boolean", default: false } },
});

function ts(msg: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
function looksLikeAntibot(html: string, url: string): boolean {
  if (/likebot/i.test(url)) return true;
  return /likebot|Проверка на ботов/i.test(html);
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

/** Открыть search.php и заполнить форму searchn (поиск ПО НАИМЕНОВАНИЮ). */
async function searchByName(page: Page, query: string): Promise<void> {
  await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded" });
  if (!(await waitAntibot(page))) throw new Error("антибот не пройден");
  const input = page.locator(SEARCHN_INPUT);
  await input.waitFor({ state: "visible" });
  await input.fill(query);
  await sleep(400);
  await Promise.all([page.waitForLoadState("domcontentloaded"), input.press("Enter")]);
  await waitAntibot(page);
  await sleep(PAUSE_MS);
}

interface CapturedRequest {
  method: string;
  url: string;
  postData: string | null;
  contentType: string | null;
}

async function main(): Promise<void> {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const meta: Record<string, unknown> = { v: 2, startedAt: new Date().toISOString() };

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
    /* ── 1. Поиск по наименованию (searchn.php, поле sn) ── */
    ts(`searchn: "${QUERY}"`);
    await searchByName(page, QUERY);
    const resultsHtml = await snapshot(page, "10-searchn-results");
    meta.searchnResultsUrl = page.url();
    meta.searchnHasTargetEan = resultsHtml.includes(TARGET_EAN);

    const links = await page.evaluate(() =>
      [...document.querySelectorAll("a[href]")].map((a) => ({
        href: (a as HTMLAnchorElement).href,
        text: (a.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
      })),
    );
    meta.searchnLinks = links;

    /* ── 2. Карточки результатов ── */
    const NAV_RE = /search\.php|searchn\.php|likebot|faq\.php|forumdisplay|r\.php|favicon|^$|#/;
    const detail = links
      .filter((l) => l.href.startsWith(BASE))
      .filter((l) => !NAV_RE.test(l.href.slice(BASE.length)))
      .filter((l) => l.text.length >= 3);
    const seen = new Set<string>();
    const toVisit = detail
      .filter((l) => (seen.has(l.href) ? false : (seen.add(l.href), true)))
      .slice(0, MAX_DETAIL_PAGES);
    meta.detailVisited = [] as unknown[];

    let foundTarget = false;
    for (let i = 0; i < toVisit.length; i++) {
      const l = toVisit[i];
      await sleep(PAUSE_MS);
      ts(`detail ${i + 1}/${toVisit.length}: ${l.href}`);
      await page.goto(l.href, { waitUntil: "domcontentloaded" });
      await waitAntibot(page);
      const html = await snapshot(page, `11-detail-${i + 1}`);
      const hasEan = html.includes(TARGET_EAN);
      (meta.detailVisited as unknown[]).push({ url: l.href, text: l.text, hasTargetEan: hasEan });
      if (hasEan && !foundTarget) {
        foundTarget = true;
        await save(`11-detail-TARGET-${TARGET_EAN}.html`, html);
        ts(`✓ карточка с EAN ${TARGET_EAN}: ${l.href}`);
      }
    }
    meta.foundTargetEan = foundTarget;

    /* ── 3. Пустая выдача searchn ── */
    await sleep(PAUSE_MS);
    ts(`searchn (пустой): "${EMPTY_QUERY}"`);
    await searchByName(page, EMPTY_QUERY);
    await snapshot(page, "12-searchn-empty");
    meta.searchnEmptyUrl = page.url();

    /* ── 4. Реплей searchn обычным fetch с cookies ── */
    const cookies = await context.cookies(BASE);
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const ua = await page.evaluate(() => navigator.userAgent);

    const searchnReq = [...requests].reverse().find(
      (r) => r.method === "POST" && r.url.includes("searchn.php") && r.postData?.includes("sn="),
    );
    meta.capturedRequests = requests.filter((r) => r.url.includes("searchn"));

    if (searchnReq) {
      const doFetch = async (body: string, name: string) => {
        const res = await fetch(searchnReq.url, {
          method: "POST",
          headers: {
            "User-Agent": ua,
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: cookieHeader,
          },
          body,
          redirect: "follow",
        });
        const text = await res.text();
        await save(name, text);
        return {
          status: res.status,
          bytes: text.length,
          antibot: looksLikeAntibot(text, res.url),
          hasTargetEan: text.includes(TARGET_EAN),
          finalUrl: res.url,
        };
      };
      // Тот же запрос, что слал браузер.
      meta.fetchReplay = await doFetch(searchnReq.postData!, "13-fetch-searchn-cookies.html");
      ts(`fetch replay: ${JSON.stringify(meta.fetchReplay)}`);
      await sleep(PAUSE_MS);
      // lowercase — проверка чувствительности к регистру (форма аппер-кейсит JS'ом).
      meta.fetchReplayLower = await doFetch(
        `sn=${encodeURIComponent(QUERY.toLowerCase())}`,
        "14-fetch-searchn-lowercase.html",
      );
      ts(`fetch replay lowercase: ${JSON.stringify(meta.fetchReplayLower)}`);
    } else {
      ts("⚠ POST searchn.php не пойман — см. meta2.json");
    }

    /* ── 5. Сессия для production-клиента ── */
    await fs.mkdir(path.dirname(SESSION_FILE), { recursive: true });
    await fs.writeFile(
      SESSION_FILE,
      JSON.stringify({ savedAt: new Date().toISOString(), userAgent: ua, cookies }, null, 2),
      "utf-8",
    );
    ts(`сессия сохранена: ${path.relative(ROOT, SESSION_FILE)}`);
  } finally {
    meta.finishedAt = new Date().toISOString();
    await save("meta2.json", JSON.stringify(meta, null, 2));
    await context.close().catch(() => undefined);
  }
  ts("готово. Изучи data/debug/olegon/research/1x-*.html и meta2.json");
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
