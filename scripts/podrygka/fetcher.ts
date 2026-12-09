/**
 * HTTP fetcher: native fetch + глобальный rate-limit + retry с exponential
 * backoff. Паттерн — scripts/magnit-cosmetic/fetcher.ts.
 *
 * Ретраим 429 / 5xx / timeout / network (429 — с увеличенным backoff и
 * уважением Retry-After). 404/410 → ProductNotFoundError (не ретраится:
 * товар удалён). Остальные 4xx — фатал сразу.
 */

import {
  BASE_BACKOFF_MS,
  FETCH_TIMEOUT_MS,
  JITTER_MS,
  MAX_RETRIES,
  MIN_INTERVAL_BETWEEN_REQUESTS_MS,
  REQUEST_HEADERS,
} from "./config";
import { ts } from "./logger";

let lastRequestAt = 0;
/** Промис-цепочка сериализует выдачу «слотов» между конкурентными воркерами. */
let rateGate: Promise<void> = Promise.resolve();

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireSlot(): Promise<void> {
  const prev = rateGate;
  let release!: () => void;
  rateGate = new Promise((r) => (release = r));
  await prev;
  const jitter = Math.floor(Math.random() * JITTER_MS);
  const wait = lastRequestAt + MIN_INTERVAL_BETWEEN_REQUESTS_MS + jitter - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
  release();
}

export class FetchError extends Error {
  constructor(
    message: string,
    readonly url: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "FetchError";
  }
}

/** Товар удалён (404/410) — не временная ошибка. */
export class ProductNotFoundError extends Error {
  readonly code = "PRODUCT_NOT_FOUND";
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`HTTP ${status} — товар не найден`);
    this.name = "ProductNotFoundError";
  }
}

export interface FetchTextResult {
  text: string;
  status: number;
  finalUrl: string;
  contentType: string | null;
}

function parseRetryAfter(h: string | null): number | undefined {
  if (!h) return undefined;
  const sec = Number(h);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(sec * 1000, 120_000);
  const at = Date.parse(h);
  if (!Number.isNaN(at)) return Math.max(0, Math.min(at - Date.now(), 120_000));
  return undefined;
}

/**
 * Текстовый запрос с retry. Бинарные ответы (картинки) сюда не ходят —
 * изображения качает стадия images catalog-import.
 */
export async function fetchText(
  url: string,
  opts: { headers?: Record<string, string>; notFoundIsError?: boolean } = {},
): Promise<FetchTextResult> {
  let lastErr: unknown = null;

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    await acquireSlot();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(url, {
        method: "GET",
        headers: { ...REQUEST_HEADERS, ...opts.headers },
        signal: controller.signal,
        redirect: "follow",
      });
      clearTimeout(timer);

      if (res.status === 404 || res.status === 410) {
        if (opts.notFoundIsError !== false) throw new ProductNotFoundError(url, res.status);
      }
      if (res.status === 429 || res.status >= 500) {
        throw new FetchError(
          `HTTP ${res.status}`,
          url,
          res.status,
          parseRetryAfter(res.headers.get("retry-after")),
        );
      }
      if (!res.ok) {
        throw new FetchError(`HTTP ${res.status} ${res.statusText}`, url, res.status);
      }
      return {
        text: await res.text(),
        status: res.status,
        finalUrl: res.url || url,
        contentType: res.headers.get("content-type"),
      };
    } catch (e) {
      clearTimeout(timer);
      lastErr = e;

      if (e instanceof ProductNotFoundError) throw e;

      const isAbort = (e as { name?: string })?.name === "AbortError";
      const status =
        e instanceof FetchError ? e.status : isAbort ? "timeout" : "network";

      // 4xx кроме 429 — не ретраим
      if (
        e instanceof FetchError &&
        e.status !== undefined &&
        e.status >= 400 &&
        e.status < 500 &&
        e.status !== 429
      ) {
        throw e;
      }

      if (attempt < MAX_RETRIES - 1) {
        const factor = status === 429 ? 4 : 1;
        let backoff = BASE_BACKOFF_MS * factor * Math.pow(2, attempt);
        if (e instanceof FetchError && e.retryAfterMs) backoff = Math.max(backoff, e.retryAfterMs);
        backoff = Math.min(backoff, 120_000);
        ts(`fetch: ${url} fail (${status}), retry ${attempt + 1}/${MAX_RETRIES} in ${backoff}ms`);
        await sleep(backoff);
      }
    }
  }

  throw lastErr instanceof Error
    ? lastErr
    : new FetchError(`failed after ${MAX_RETRIES} attempts`, url);
}
