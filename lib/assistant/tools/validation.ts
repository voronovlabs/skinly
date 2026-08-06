/**
 * Ручная валидация input'ов tools (Assistant PR-4).
 *
 * Стиль проекта — ручные проверки без Zod (паттерн app/api/v1/events/route.ts).
 * Сообщения ошибок безопасны для модели: называют поле и правило, но НЕ
 * включают сам input целиком.
 */

export class AssistantToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssistantToolInputError";
  }
}

const MAX_STRING_LEN = 200;
/** id | barcode | alias: cuid / EAN / артикул. Параметризуется в Prisma —
 * SQL-инъекция невозможна by construction; проверяем только размер/мусор. */
const MAX_IDENTIFIER_LEN = 64;

function fail(message: string): never {
  throw new AssistantToolInputError(message);
}

export function requireObject(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("input must be a JSON object");
  }
  return input as Record<string, unknown>;
}

export function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`unknown field "${key}"`);
  }
}

export function requireString(
  obj: Record<string, unknown>,
  key: string,
  maxLen = MAX_STRING_LEN,
): string {
  const raw = obj[key];
  if (typeof raw !== "string") fail(`"${key}" must be a string`);
  const value = raw.trim();
  if (!value) fail(`"${key}" must not be empty`);
  if (value.length > maxLen) fail(`"${key}" is too long (max ${maxLen})`);
  return value;
}

export function optionalString(
  obj: Record<string, unknown>,
  key: string,
  maxLen = MAX_STRING_LEN,
): string | undefined {
  if (obj[key] === undefined || obj[key] === null) return undefined;
  return requireString(obj, key, maxLen);
}

export function requireStringArray(
  obj: Record<string, unknown>,
  key: string,
  opts: { minItems: number; maxItems: number; itemMaxLen?: number },
): string[] {
  const raw = obj[key];
  if (!Array.isArray(raw)) fail(`"${key}" must be an array of strings`);
  if (raw.length < opts.minItems || raw.length > opts.maxItems) {
    fail(`"${key}" must contain ${opts.minItems}..${opts.maxItems} items`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") fail(`"${key}" items must be strings`);
    const value = item.trim();
    if (!value) fail(`"${key}" items must not be empty`);
    if (value.length > (opts.itemMaxLen ?? MAX_STRING_LEN)) {
      fail(`"${key}" item is too long`);
    }
    out.push(value);
  }
  // Дубликаты ОТКЛОНЯЮТСЯ (не удаляются молча): предсказуемо и совпадает
  // с uniqueItems в JSON Schema.
  if (new Set(out).size !== out.length) {
    fail(`"${key}" must not contain duplicates`);
  }
  return out;
}

export function optionalPositiveInt(
  obj: Record<string, unknown>,
  key: string,
  opts: { min: number; max: number },
): number | undefined {
  const raw = obj[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    fail(`"${key}" must be an integer`);
  }
  if (raw < opts.min || raw > opts.max) {
    fail(`"${key}" must be in ${opts.min}..${opts.max}`);
  }
  return raw;
}

/** Клампит limit к [1..max] с дефолтом (после optionalPositiveInt). */
export function normalizeLimit(
  value: number | undefined,
  fallback: number,
  max: number,
): number {
  const n = value ?? fallback;
  return Math.max(1, Math.min(n, max));
}

/** Идентификатор продукта (id | barcode | alias): trim + размер + без CR/LF. */
export function normalizeProductIdentifier(value: string): string {
  const v = value.trim();
  if (!v || v.length > MAX_IDENTIFIER_LEN) {
    fail("product identifier must be 1..64 chars");
  }
  if (/[\r\n\t]/.test(v)) fail("product identifier contains invalid characters");
  return v;
}
