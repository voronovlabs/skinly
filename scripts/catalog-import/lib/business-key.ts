/**
 * Бизнес-ключ raw-записи: детерминированный внутренний URI.
 *
 * ПОЧЕМУ НЕ URL СТРАНИЦЫ.
 * `NationalCatalogRawProduct.sourceUrl` — единственный unique-ключ таблицы,
 * то есть ключ идемпотентности. URL карточки ритейлера для этой роли не
 * годится: он содержит slug, который меняется при переименовании товара
 * (`/product/1000000023-gillette_mach3_turbo_aloe_kassety_4_sht_...`),
 * обрастает UTM, различается по http/https/www/трейлинг-слэшу, а у части
 * источников (API-выгрузки, агрегаторы) его нет вообще. Нестабильный ключ →
 * повторный прогон создаёт дубль вместо обновления.
 *
 * ПРАВИЛО: sourceUrl вычисляется ТОЛЬКО из (sourceKey, externalId).
 * Реальный URL страницы сохраняется в payload.sourceUrl и на идемпотентность
 * не влияет.
 *
 * Формирование URI — ответственность общего кода, а не адаптера: так формат
 * гарантированно одинаков для всех источников.
 *
 * См. docs/catalog-import-architecture.md §Stage 50.
 */

import { createHash } from "node:crypto";

/** Схема URI должна быть валидным идентификатором: [a-z0-9_]. */
const SOURCE_KEY_RE = /^[a-z][a-z0-9_]*$/;

/**
 * `magnit_cosmetic://product/1000000023`
 *
 * Свойства: стабилен при переименовании товара, не зависит от доступности
 * сайта, работает для источников без веб-карточки, однозначно обратим.
 */
export function businessUri(sourceKey: string, externalId: string): string {
  if (!SOURCE_KEY_RE.test(sourceKey)) {
    throw new Error(
      `businessUri: недопустимый sourceKey "${sourceKey}" ` +
        `(ожидается [a-z][a-z0-9_]*)`,
    );
  }
  const id = externalId.trim();
  if (!id) {
    throw new Error(`businessUri: пустой externalId для источника "${sourceKey}"`);
  }
  // externalId у ритейлеров — цифро-буквенный id, но подстрахуемся от
  // пробелов/слэшей, которые сломали бы разбор URI.
  return `${sourceKey}://product/${encodeURIComponent(id)}`;
}

/** Обратное преобразование — для отчётов и ручного разбора. */
export function parseBusinessUri(
  uri: string,
): { sourceKey: string; externalId: string } | null {
  const m = /^([a-z][a-z0-9_]*):\/\/product\/(.+)$/.exec(uri);
  if (!m) return null;
  return { sourceKey: m[1], externalId: decodeURIComponent(m[2]) };
}

/**
 * Детерминированный суррогат externalId для источников без собственного id.
 *
 * Считается от нормализованных бизнес-полей, поэтому одинаков между
 * выгрузками. Использовать номер строки файла ЗАПРЕЩЕНО — он меняется при
 * каждой перегенерации входных данных и ломает идемпотентность.
 *
 * Записи с таким id обязаны нести externalIdSynthetic: true.
 */
export function syntheticExternalId(parts: {
  brand: string;
  name: string;
  volume?: string | null;
}): string {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const payload = [norm(parts.brand), norm(parts.name), norm(parts.volume ?? "")].join(
    "|",
  );
  return `syn_${createHash("sha1").update(payload).digest("hex").slice(0, 16)}`;
}
