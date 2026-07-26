/**
 * ВРЕМЕННЫЙ исследовательский скрипт v3: карточки barcodes.olegon.ru
 * ЧИСТЫМ node fetch с cookies из data/olegon/session.json (без Playwright).
 *
 * v2 показал структуру выдачи searchn.php:
 *   <div id="sresult"><form method="POST" action="/">
 *     <input type="hidden" name="i" value="<internalId>">
 *     <button …>НАЗВАНИЕ</button></form>…</div>
 *   пустая выдача: <div id="sresult">Нет таких товаров, уточните запрос.</div>
 * и что fetch с cookies проходит антибот (реплей searchn вернул реальные
 * результаты; HTTP-статус при этом был 404 — проверяем этот феномен здесь).
 *
 * Карточка товара открывается POST / с полем i. Скрипт:
 *   1. GET search.php               — жива ли сессия;
 *   2. POST searchn.php sn=<query>  — выдача (статус? маркеры?);
 *   3. POST / i=468182              — карточка (ожидаем EAN 4084500490581);
 *   4. POST / i=19448918            — карточка «П/Н …» (набор);
 *   5. POST / i=1162664             — карточка 65МЛ (другой EAN);
 * Всё в data/debug/olegon/research/2x-*.html + meta3.json.
 * Это репетиция production-транспорта. Темп >= 2.5 сек, последовательно.
 *
 * Запуск:  npx tsx scripts/olegon/research-card.ts
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const OUT_DIR = path.join(ROOT, "data", "debug", "olegon", "research");
const SESSION_FILE = path.join(ROOT, "data", "olegon", "session.json");

const BASE = "https://barcodes.olegon.ru";
const QUERY = "ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ";
const TARGET_EAN = "4084500490581";
const PAUSE_MS = 2500;

function ts(msg: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface SessionFile {
  userAgent: string;
  cookies: Array<{ name: string; value: string; domain: string }>;
}

async function main(): Promise<void> {
  const session = JSON.parse(await fs.readFile(SESSION_FILE, "utf-8")) as SessionFile;
  const cookieHeader = session.cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const headers: Record<string, string> = {
    "User-Agent": session.userAgent,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
    Cookie: cookieHeader,
    Origin: BASE,
    Referer: `${BASE}/search.php`,
  };
  await fs.mkdir(OUT_DIR, { recursive: true });
  const meta: Record<string, unknown> = { v: 3, startedAt: new Date().toISOString() };

  const doFetch = async (
    label: string,
    file: string,
    url: string,
    body?: string,
  ): Promise<string> => {
    const res = await fetch(url, {
      method: body != null ? "POST" : "GET",
      headers: body != null ? { ...headers, "Content-Type": "application/x-www-form-urlencoded" } : headers,
      body,
      redirect: "follow",
    });
    const text = await res.text();
    await fs.writeFile(path.join(OUT_DIR, file), text, "utf-8");
    const info = {
      status: res.status,
      bytes: text.length,
      finalUrl: res.url,
      antibot: /likebot|Проверка на ботов/i.test(text),
      hasTargetEan: text.includes(TARGET_EAN),
      title: (text.match(/<title>(.*?)<\/title>/s)?.[1] ?? "").trim().slice(0, 100),
    };
    meta[label] = info;
    ts(`${label}: HTTP ${info.status} ${info.bytes}b antibot=${info.antibot} targetEan=${info.hasTargetEan} title="${info.title}"`);
    return text;
  };

  try {
    await doFetch("sessionCheck", "20-fetch-search-form.html", `${BASE}/search.php`);
    await sleep(PAUSE_MS);

    await doFetch(
      "searchn",
      "20-fetch-searchn.html",
      `${BASE}/searchn.php`,
      `sn=${encodeURIComponent(QUERY)}`,
    );
    await sleep(PAUSE_MS);

    for (const [i, id] of (["468182", "19448918", "1162664"] as const).entries()) {
      await doFetch(`card_${id}`, `2${i + 1}-card-${id}.html`, `${BASE}/`, `i=${id}`);
      await sleep(PAUSE_MS);
    }
  } finally {
    meta.finishedAt = new Date().toISOString();
    await fs.writeFile(path.join(OUT_DIR, "meta3.json"), JSON.stringify(meta, null, 2), "utf-8");
    ts("meta3.json сохранён");
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
