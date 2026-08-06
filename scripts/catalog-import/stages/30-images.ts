/**
 * Stage 30 — изображения.
 *
 * Схема адресации умышленно совпадает с scripts/migrate-product-images.ts и
 * scripts/magnit-cosmetic/stage-images.ts:
 *
 *   <SKINLY_STORAGE_DIR>/<sha256(url)[0:2]>/<[2:4]>/<sha256(url)>.<ext>
 *
 * Ключ — sha256 ИСХОДНОГО URL, а не externalId. Отсюда бесплатный кэш: один
 * и тот же URL не скачивается дважды ни при повторном прогоне, ни между
 * источниками. Проверка «файл есть» — это stat(), а не запись в леджере.
 *
 * Стадия НЕОБЯЗАТЕЛЬНАЯ: отсутствие картинки не блокирует импорт, товар
 * просто не пройдёт reco-гейт image_url IS NOT NULL.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import {
  IMAGES_DIR,
  IMAGE_MIN_BYTES,
  IMAGE_URL_PREFIX,
  PUBLIC_BASE_URL,
} from "../config";
import type { CanonicalImportRecord } from "../types";

const KNOWN_EXTS = ["jpg", "jpeg", "png", "webp", "avif", "gif"] as const;

const EXT_BY_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/avif": "avif",
  "image/gif": "gif",
};

const FETCH_TIMEOUT_MS = 15_000;
const RETRIES = 2;
const MAX_BYTES = 25 * 1024 * 1024;

/**
 * `downloaded`       файл РЕАЛЬНО записан на диск в этом прогоне;
 * `would_download`   dry-run: файла нет, при --apply он был бы скачан;
 * `skipped_existing` файл уже был в хранилище — сети не касались;
 * `no_image`         у источника нет URL изображения;
 * `failed`           загрузка не удалась после всех попыток.
 */
export type ImageStatus =
  | "downloaded"
  | "would_download"
  | "skipped_existing"
  | "no_image"
  | "failed";

export interface ImageResult {
  status: ImageStatus;
  /**
   * Публичный URL локального файла для `Product.imageUrl`.
   * null — локального файла нет (не скачан / dry-run / ошибка).
   * Внешний CDN-URL сюда НЕ подставляется, см. политику в 40-product.ts.
   */
  imageUrl: string | null;
  error: string | null;
}

function relPath(url: string, ext: string): string {
  const h = createHash("sha256").update(url).digest("hex");
  return path.join(h.slice(0, 2), h.slice(2, 4), `${h}.${ext}`);
}

function publicUrl(rel: string): string {
  return `${PUBLIC_BASE_URL}${IMAGE_URL_PREFIX}/${rel.split(path.sep).join("/")}`;
}

/** Уже скачанный файл любого известного расширения. */
async function findExisting(url: string): Promise<string | null> {
  for (const ext of KNOWN_EXTS) {
    const rel = relPath(url, ext);
    try {
      const st = await fs.stat(path.join(IMAGES_DIR, rel));
      // Файл меньше порога — оборванная загрузка, считаем отсутствующим.
      if (st.size >= IMAGE_MIN_BYTES) return rel;
    } catch {
      /* нет такого расширения — пробуем следующее */
    }
  }
  return null;
}

export async function ensureImage(
  record: CanonicalImportRecord,
  opts: { apply: boolean },
): Promise<ImageResult> {
  const url = record.sourceImageUrl;
  if (!url) return { status: "no_image", imageUrl: null, error: null };

  const existing = await findExisting(url);
  if (existing) {
    return { status: "skipped_existing", imageUrl: publicUrl(existing), error: null };
  }
  if (!opts.apply) {
    // dry-run: файла нет и мы его не создаём. Отдельный статус, чтобы
    // `downloaded` в отчёте означал ровно одно — реально записанный файл.
    return { status: "would_download", imageUrl: null, error: null };
  }

  let lastErr = "";
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const rel = await download(url);
      return { status: "downloaded", imageUrl: publicUrl(rel), error: null };
    } catch (e) {
      lastErr = (e as Error).message;
      if (attempt < RETRIES) await sleep(1000 * (attempt + 1));
    }
  }
  return { status: "failed", imageUrl: null, error: lastErr };
}

async function download(url: string): Promise<string> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const ct = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = EXT_BY_TYPE[ct] ?? extFromUrl(url);
    if (!ext) throw new Error(`неизвестный тип "${ct}"`);

    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < IMAGE_MIN_BYTES) throw new Error(`слишком мал (${buf.length} б)`);
    if (buf.length > MAX_BYTES) throw new Error(`слишком велик (${buf.length} б)`);

    const rel = relPath(url, ext);
    const abs = path.join(IMAGES_DIR, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    // Атомарно: прерывание не оставит битый файл, который пройдёт stat-проверку.
    await fs.writeFile(`${abs}.part`, buf);
    await fs.rename(`${abs}.part`, abs);
    return rel;
  } finally {
    clearTimeout(t);
  }
}

function extFromUrl(url: string): string | null {
  const m = /\.(jpe?g|png|webp|avif|gif)(?:[?#]|$)/i.exec(url);
  if (!m) return null;
  const e = m[1].toLowerCase();
  return e === "jpeg" ? "jpg" : e;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Ограниченный пул параллельных загрузок. Последовательная загрузка 556
 * картинок с паузами занимала бы минуты чистого ожидания сети.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}
