/**
 * ЭТАП 1 — только скачивание карточек (DISCOVERY + FETCH).
 *
 * sitemap → HTTP-карточки (~1 запрос/1.2–1.8 с, retry с backoff) →
 * append-only data/raw/podrygka-products.jsonl. Никакой нормализации, никакой БД.
 *
 * Resume — из самого JSONL: externalId, уже присутствующий в файле, повторно
 * не скачивается (--refetch — осознанная перекачка; свежая запись дописывается
 * в конец, этап 2 берёт последнюю). Удалённые товары (404/410) уходят в
 * not-found-products.jsonl и тоже пропускаются при resume.
 *
 * Ошибки карточек НЕ останавливают проход: строка уходит в
 * failed-products.jsonl, парсер идёт дальше. Повтор — командой `retry-failed`.
 * Подряд CONSECUTIVE_ERROR_LIMIT сетевых ошибок → останов (сайт лежит или
 * нас режут; продолжение — просто перезапуск той же команды).
 */

import { CONSECUTIVE_ERROR_LIMIT, DEFAULT_CONCURRENCY, MAX_CONCURRENCY, PATHS, SOURCE } from "./config";
import {
  canonicalProductUrl,
  loadProductList,
  selectRepresentativeSample,
  type DiscoveredProduct,
} from "./discovery";
import { classifyPathRelevance } from "./relevance";
import { FetchError, ProductNotFoundError, fetchText } from "./fetcher";
import { log, ts } from "./logger";
import { looksLikeNotFoundPage, parseProductHtml } from "./parser";
import {
  AtomicJsonlWriter,
  appendJsonl,
  readJsonlKeys,
  saveDebugHtml,
  saveJson,
  streamJsonl,
} from "./storage";
import type { FailedProduct, RawPodrygkaProduct } from "./types";

export interface ScrapeOptions {
  limit: number;
  offset: number;
  /** Скачать одну карточку по URL (диагностика). */
  productUrl?: string;
  /** Ограничить префиксом пути URL (`ukhod`, `ukhod/litso`). */
  pathPrefix?: string;
  /** Репрезентативная выборка round-robin по подкатегориям (для dry-run). */
  sample: boolean;
  all: boolean;
  concurrency: number;
  debug: boolean;
  /** Скачивать заново даже если externalId уже есть в JSONL. */
  refetch: boolean;
  refreshSitemap: boolean;
  /** Включить в выборку категории уровня `review` (макияж, волосы, парфюм…). */
  includeReview?: boolean;
}

export interface FetchQueueResult {
  fetched: number;
  notFound: number;
  failed: FailedProduct[];
  aborted: boolean;
}

/** Одна карточка: HTTP → parse → RawPodrygkaProduct (+ html для debug). */
export async function fetchProduct(url: string): Promise<{ raw: RawPodrygkaProduct; html: string }> {
  const res = await fetchText(url);
  if (looksLikeNotFoundPage(res.text)) throw new ProductNotFoundError(url, 200);
  const raw = parseProductHtml(res.text, res.finalUrl || url);
  return { raw, html: res.text };
}

/**
 * Скачивает очередь карточек в append-only JSONL. Общая рабочая лошадка
 * scrape и retry-failed.
 */
export async function fetchQueue(
  queue: DiscoveredProduct[],
  opts: { concurrency: number; debug: boolean },
): Promise<FetchQueueResult> {
  let fetched = 0;
  let notFound = 0;
  const failed: FailedProduct[] = [];
  let consecutiveErrors = 0;
  let aborted = false;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (!aborted) {
      const item = queue[cursor++];
      if (!item) return;
      const t0 = Date.now();
      try {
        const { raw, html } = await fetchProduct(item.url);
        await appendJsonl(PATHS.rawJsonl, raw); // сразу на диск
        fetched++;
        consecutiveErrors = 0;
        if (opts.debug) await saveDebugHtml(item.externalId, html);
        const marks = [
          raw.composition ? "+состав" : "−состав",
          raw.brand ? "" : "−бренд",
          raw.imageUrl ? "" : "−фото",
        ].filter(Boolean).join(" ");
        ts(`product ${item.externalId}: fetched (${marks}) ${Date.now() - t0}ms  [${fetched + notFound + failed.length}/${queue.length}]`);
      } catch (e) {
        if (e instanceof ProductNotFoundError) {
          notFound++;
          consecutiveErrors = 0;
          await appendJsonl(PATHS.notFoundJsonl, {
            externalId: item.externalId,
            url: item.url,
            status: e.status,
            notFoundAt: new Date().toISOString(),
          });
          ts(`product ${item.externalId}: NOT FOUND (${e.status}) — в not-found-products.jsonl`);
          continue;
        }
        const err = (e as Error).message.slice(0, 200);
        failed.push({
          externalId: item.externalId,
          url: item.url,
          error: err,
          failedAt: new Date().toISOString(),
        });
        const isNetwork = e instanceof FetchError || /abort|timeout|network|fetch failed|ECONN|ETIMEDOUT/i.test(err);
        consecutiveErrors = isNetwork ? consecutiveErrors + 1 : 0;
        ts(`product ${item.externalId}: FAILED — ${err}`);
        if (consecutiveErrors >= CONSECUTIVE_ERROR_LIMIT) {
          aborted = true;
          ts(`⛔ ${consecutiveErrors} сетевых ошибок подряд — останавливаюсь (перезапустите позже, resume продолжит).`);
        }
      }
    }
  };

  const n = Math.max(1, Math.min(opts.concurrency, MAX_CONCURRENCY));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return { fetched, notFound, failed, aborted };
}

/* ───────── scrape ───────── */

export async function runScrape(opts: ScrapeOptions): Promise<void> {
  const startedAt = Date.now();
  ts(`stage 1 (scrape): source=${SOURCE} → ${PATHS.rawJsonl}`);

  /* — discovery — */
  let discovered: DiscoveredProduct[];
  if (opts.productUrl) {
    const one = canonicalProductUrl(opts.productUrl);
    if (!one) throw new Error(`не похоже на URL карточки: ${opts.productUrl}`);
    discovered = [one]; // явный URL — фильтр релевантности не применяем
  } else {
    discovered = await loadProductList({ refresh: opts.refreshSitemap });
    const total = discovered.length;

    // ── Relevance-фильтр по СТРУКТУРЕ КАТАЛОГА (см. relevance.ts) ──
    // Отсекаем нерелевантные категории ещё до скачивания, чтобы не тянуть
    // тысячи ненужных карточек. По умолчанию — только `allow`; `review`
    // добавляется флагом --include-review.
    const counts = { allow: 0, review: 0, deny: 0 };
    discovered = discovered.filter((p) => {
      const d = classifyPathRelevance(p.pathCategories).decision;
      counts[d]++;
      return d === "allow" || (opts.includeReview && d === "review");
    });
    ts(
      `discovery: allowlist — из ${total} оставлено ${discovered.length} ` +
        `(allow=${counts.allow}, review=${counts.review}${opts.includeReview ? " [включены]" : " [исключены]"}, deny=${counts.deny})`,
    );

    if (opts.pathPrefix) {
      const pre = opts.pathPrefix.replace(/^\/+|\/+$/g, "");
      discovered = discovered.filter((p) => p.pathCategories.join("/").startsWith(pre));
      ts(`discovery: фильтр пути "${pre}" → ${discovered.length} карточек`);
    }
  }

  /* — resume: уже скачанные и удалённые пропускаем — */
  const done = opts.refetch ? new Set<string>() : await readJsonlKeys(PATHS.rawJsonl, "externalId");
  const gone = opts.refetch ? new Set<string>() : await readJsonlKeys(PATHS.notFoundJsonl, "externalId");
  let pending = discovered.filter((p) => !done.has(p.externalId) && !gone.has(p.externalId));
  ts(`discovery: всего ${discovered.length}, уже скачано ${done.size}, удалённых ${gone.size}, к загрузке ${pending.length}`);

  /* — выборка / лимиты — */
  if (opts.offset > 0) pending = pending.slice(opts.offset);
  let queue: DiscoveredProduct[];
  if (opts.all) {
    queue = pending;
  } else {
    const limit = opts.limit > 0 ? opts.limit : 20;
    queue = opts.sample
      ? selectRepresentativeSample(pending, limit)
      : pending.slice(0, limit);
  }
  if (queue.length === 0) {
    log("Нечего скачивать: все карточки уже в JSONL (или очередь пуста).");
    return;
  }
  ts(`очередь: ${queue.length} карточек, concurrency=${opts.concurrency || DEFAULT_CONCURRENCY}`);

  const res = await fetchQueue(queue, {
    concurrency: opts.concurrency || DEFAULT_CONCURRENCY,
    debug: opts.debug,
  });
  for (const f of res.failed) await appendJsonl(PATHS.failedJsonl, f);

  const durationSec = Math.round((Date.now() - startedAt) / 1000);
  await saveJson(PATHS.summaryJson, {
    stage: "scrape",
    startedAt: new Date(startedAt).toISOString(),
    durationSec,
    discovered: discovered.length,
    alreadyDone: done.size,
    queued: queue.length,
    fetched: res.fetched,
    notFound: res.notFound,
    failed: res.failed.length,
    aborted: res.aborted,
  });

  log("\n─── Итог (этап 1: scrape) ───");
  log(`В sitemap:              ${discovered.length}`);
  log(`Уже было в JSONL:       ${done.size}`);
  log(`Скачано сейчас:         ${res.fetched}`);
  log(`Удалено на сайте (404): ${res.notFound}`);
  log(`Ошибок (retry-failed):  ${res.failed.length}`);
  log(`Время:                  ${durationSec}s`);
  if (res.aborted) log("⚠ Проход прерван по лимиту сетевых ошибок — перезапустите позже.");
}

/* ───────── retry-failed ───────── */

export async function runRetryFailed(opts: { concurrency: number; debug: boolean }): Promise<void> {
  const byId = new Map<string, FailedProduct>();
  for await (const { value } of streamJsonl<FailedProduct>(PATHS.failedJsonl)) {
    if (value?.externalId) byId.set(value.externalId, value);
  }
  const done = await readJsonlKeys(PATHS.rawJsonl, "externalId");
  const gone = await readJsonlKeys(PATHS.notFoundJsonl, "externalId");
  const queue: DiscoveredProduct[] = [];
  for (const f of byId.values()) {
    if (done.has(f.externalId) || gone.has(f.externalId)) continue;
    const d = canonicalProductUrl(f.url);
    if (d) queue.push(d);
  }
  ts(`retry-failed: в файле ${byId.size}, к повтору ${queue.length}`);
  if (queue.length === 0) {
    const w = await AtomicJsonlWriter.open(PATHS.failedJsonl);
    await w.commit();
    return;
  }
  const res = await fetchQueue(queue, opts);
  // failed переписываем атомарно: остаются только всё ещё неудачные
  const w = await AtomicJsonlWriter.open(PATHS.failedJsonl);
  for (const f of res.failed) await w.write(f);
  await w.commit();
  log(`retry-failed: успешно ${res.fetched}, удалено ${res.notFound}, осталось ошибок ${res.failed.length}`);
}
