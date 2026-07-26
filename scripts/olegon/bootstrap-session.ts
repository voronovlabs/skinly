/**
 * Bootstrap / обновление сессии barcodes.olegon.ru → data/olegon/session.json.
 *
 * Сайт закрыт антибот-проверкой (likebot): без её cookies обычный fetch
 * получает «Проверка на ботов». Playwright используется ТОЛЬКО здесь —
 * пройти проверку и сохранить cookies + User-Agent. Дальше весь pipeline
 * (scripts/farera/olegon.ts) работает обычным fetch с этими cookies.
 *
 * Когда запускать:
 *   - перед первым запуском magnit:barcodes с источником olegon;
 *   - когда stage начал падать с OlegonAntibotError (сессия истекла).
 *
 * Запуск (локально, нужен установленный Google Chrome):
 *   npx tsx scripts/olegon/bootstrap-session.ts             # headful
 *   npx tsx scripts/olegon/bootstrap-session.ts --headless  # если проверка
 *                                                           # проходит сама
 * Профиль Chrome: data/olegon/chrome-profile (переживает запуски — обычно
 * повторный bootstrap проходит без ручного клика).
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright";

const ROOT = path.resolve(__dirname, "..", "..");
const PROFILE_DIR = path.join(ROOT, "data", "olegon", "chrome-profile");
const SESSION_FILE = path.join(ROOT, "data", "olegon", "session.json");

const BASE = "https://barcodes.olegon.ru";
const SEARCH_URL = `${BASE}/search.php`;
/** Сколько ждать прохождения антибот-проверки (headful — можно кликнуть). */
const ANTIBOT_WAIT_MS = 180_000;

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

async function main(): Promise<void> {
  ts(`launch Chrome (${args.headless ? "headless" : "headful"}), profile: ${path.relative(ROOT, PROFILE_DIR)}`);
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless: args.headless ?? false,
    viewport: { width: 1440, height: 900 },
    locale: "ru-RU",
    timezoneId: "Europe/Moscow",
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    page.setDefaultNavigationTimeout(30_000);

    await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded" });

    const t0 = Date.now();
    let warned = false;
    for (;;) {
      const html = await page.content().catch(() => "");
      if (html.length > 0 && !looksLikeAntibot(html, page.url())) break;
      if (Date.now() - t0 > ANTIBOT_WAIT_MS) {
        throw new Error("антибот-проверка не пройдена за отведённое время");
      }
      if (!warned) {
        ts("антибот-проверка: жду (если открыто окно — пройди её вручную)…");
        warned = true;
      }
      await sleep(2000);
    }

    // Sanity: форма поиска по наименованию должна присутствовать.
    const hasForm = (await page.locator('form[action="searchn.php"] input[name="sn"]').count()) > 0;
    if (!hasForm) {
      throw new Error("страница поиска без формы searchn — структура сайта изменилась?");
    }

    const cookies = await context.cookies(BASE);
    const userAgent = await page.evaluate(() => navigator.userAgent);
    await fs.mkdir(path.dirname(SESSION_FILE), { recursive: true });
    await fs.writeFile(
      SESSION_FILE,
      JSON.stringify({ savedAt: new Date().toISOString(), userAgent, cookies }, null, 2),
      "utf-8",
    );
    ts(`✓ сессия сохранена: ${path.relative(ROOT, SESSION_FILE)} (${cookies.length} cookies)`);
  } finally {
    await context.close().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
