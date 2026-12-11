/**
 * Schema-tolerant разбор JSON-ответов официального API OlegON.
 *
 * Точная схема ответов в документации НЕ описана; api-probe с Mac до API не
 * достучался (сетевой блок), с VPS известно только «searchnbyn возвращает
 * массив кандидатов, один id может встречаться несколько раз с разными
 * названиями». Поэтому парсер:
 *   - не завязывается на конкретные имена полей: id ищется по id-подобным
 *     ключам ("i", "id", "card", "*_id"), название — по name-подобным
 *     ("n", "name", "nm", "title") с fallback'ом на «самая длинная строка
 *     с буквами»;
 *   - штрихкоды из карточки собираются как GTIN-подобные строки по всем
 *     листовым значениям (валидация контрольной суммы — на вызывающей
 *     стороне, сырые значения сохраняются как есть);
 *   - первые сырые ответы сохраняются клиентом в data/debug/olegon/api-enrich/
 *     для сверки реальной схемы после первого VPS-прогона.
 *
 * Все функции чистые (без I/O) — покрыты enrich.check.ts.
 */

/** Кандидат из выдачи searchnbyn (до дедупликации). */
export interface SearchCandidate {
  id: string;
  name: string;
}

/** Кандидат после дедупликации по id со всеми вариантами названия. */
export interface DedupedCandidate {
  id: string;
  /** Уникальные варианты названия в порядке появления. */
  names: string[];
}

export interface ParsedSearch {
  kind: "candidates" | "empty" | "business-error";
  candidates: SearchCandidate[];
  jsonStatus: number | null;
  /** Человекочитаемое сообщение бизнес-ошибки (без ключа), если есть. */
  message: string | null;
}

const MAX_WALK_DEPTH = 6;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isDigits = (v: unknown): v is string | number =>
  (typeof v === "number" && Number.isFinite(v)) ||
  (typeof v === "string" && /^\d+$/.test(v));

const looksLikeIdKey = (key: string): boolean => {
  const k = key.toLowerCase();
  return k === "i" || k === "id" || k === "card" || k === "cid" || /(^|_)id$/.test(k);
};

const looksLikeNameKey = (key: string): boolean => {
  const k = key.toLowerCase();
  return k === "n" || k === "name" || k === "names" || k === "nm" || k === "title";
};

/** Числовой `status` из объекта-ответа (200/404/429/...), иначе null. */
export function readJsonStatus(json: unknown): number | null {
  if (!isRecord(json)) return null;
  const s = json.status;
  if (typeof s === "number" && Number.isFinite(s)) return s;
  if (typeof s === "string" && /^\d+$/.test(s)) return Number(s);
  return null;
}

/** Остаток платных запросов `tries`, если API его вернул. */
export function readTries(json: unknown): number | null {
  if (!isRecord(json)) return null;
  const t = json.tries;
  if (typeof t === "number" && Number.isFinite(t)) return t;
  if (typeof t === "string" && /^\d+$/.test(t)) return Number(t);
  return null;
}

/** Из одного элемента выдачи достать { id, name }, если получается. */
function candidateFromElement(el: unknown): SearchCandidate | null {
  // Пара-массив [id, name]
  if (Array.isArray(el) && el.length >= 2 && isDigits(el[0]) && typeof el[1] === "string") {
    const name = el[1].trim();
    return name ? { id: String(el[0]), name } : null;
  }
  if (!isRecord(el)) return null;

  let id: string | null = null;
  let name: string | null = null;
  let longestString = "";

  for (const [k, v] of Object.entries(el)) {
    if (id === null && looksLikeIdKey(k) && isDigits(v)) id = String(v);
    if (looksLikeNameKey(k)) {
      if (typeof v === "string" && v.trim()) name = name ?? v.trim();
      else if (Array.isArray(v)) {
        const s = v.find((x): x is string => typeof x === "string" && x.trim().length > 0);
        if (s) name = name ?? s.trim();
      }
    }
    // fallback-название: самая длинная строка с буквами среди значений.
    if (
      typeof v === "string" &&
      /[A-Za-zА-Яа-яЁё]/.test(v) &&
      v.trim().length > longestString.length
    ) {
      longestString = v.trim();
    }
  }
  if (id === null) return null;
  const finalName = name ?? (longestString || null);
  return finalName ? { id, name: finalName } : null;
}

/** Кандидаты из массива элементов. */
function candidatesFromArray(arr: unknown[]): SearchCandidate[] {
  const out: SearchCandidate[] = [];
  for (const el of arr) {
    const c = candidateFromElement(el);
    if (c) out.push(c);
  }
  return out;
}

/** Объект-словарь вида { "<digits id>": "<name>", ... } → кандидаты. */
function candidatesFromIdMap(obj: Record<string, unknown>): SearchCandidate[] {
  const entries = Object.entries(obj).filter(([k]) => /^\d+$/.test(k));
  if (entries.length === 0) return [];
  const out: SearchCandidate[] = [];
  for (const [k, v] of entries) {
    if (typeof v === "string" && v.trim()) out.push({ id: k, name: v.trim() });
    else {
      const c = candidateFromElement(isRecord(v) ? { id: k, ...v } : v);
      if (c) out.push({ ...c, id: k });
    }
  }
  return out;
}

/** Строковые значения объекта для сообщения бизнес-ошибки (без ключей API). */
function extractMessage(json: unknown): string | null {
  if (typeof json === "string") return json.slice(0, 300) || null;
  if (!isRecord(json)) return null;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(json)) {
    if (k === "status" || k === "tries") continue;
    if (typeof v === "string" && v.trim()) parts.push(`${k}=${v.trim()}`);
    else if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
      parts.push(`${k}=${(v as string[]).join(", ")}`);
    }
  }
  return parts.length > 0 ? parts.join("; ").slice(0, 300) : null;
}

/**
 * Разобрать ответ searchnbyn.php.
 *
 *   - массив → кандидаты (пустой массив → empty);
 *   - объект: кандидаты ищутся в самом объекте, во вложенных массивах и в
 *     словаре id→name; если кандидатов нет — status 200/404/отсутствует →
 *     empty (пустая выдача), любой другой status → business-error.
 * 429 сюда не доходит — клиент обрабатывает его раньше (quota-стоп).
 */
export function parseSearchResponse(json: unknown): ParsedSearch {
  const jsonStatus = readJsonStatus(json);

  let candidates: SearchCandidate[] = [];
  if (Array.isArray(json)) {
    candidates = candidatesFromArray(json);
  } else if (isRecord(json)) {
    // 1) вложенные массивы (берём максимум кандидатов среди них)
    for (const v of Object.values(json)) {
      if (Array.isArray(v)) {
        const got = candidatesFromArray(v);
        if (got.length > candidates.length) candidates = got;
      }
    }
    // 2) сам объект как один элемент (единственный результат)
    if (candidates.length === 0) {
      const single = candidateFromElement(json);
      if (single) candidates = [single];
    }
    // 3) словарь id → name
    if (candidates.length === 0) candidates = candidatesFromIdMap(json);
  }

  if (candidates.length > 0) return { kind: "candidates", candidates, jsonStatus, message: null };

  if (jsonStatus === null || jsonStatus === 200 || jsonStatus === 404) {
    return { kind: "empty", candidates: [], jsonStatus, message: extractMessage(json) };
  }
  return { kind: "business-error", candidates: [], jsonStatus, message: extractMessage(json) };
}

/**
 * Дедупликация кандидатов по id: один id может встречаться несколько раз с
 * разными названиями — сохраняются ВСЕ уникальные варианты названия в
 * порядке появления.
 */
export function dedupeCandidates(list: SearchCandidate[]): DedupedCandidate[] {
  const byId = new Map<string, DedupedCandidate>();
  for (const c of list) {
    const known = byId.get(c.id);
    if (!known) byId.set(c.id, { id: c.id, names: [c.name] });
    else if (!known.names.includes(c.name)) known.names.push(c.name);
  }
  return [...byId.values()];
}

/**
 * GTIN-подобные строки из ответа карточки searchbbyid.php: 8/12/13/14 цифр
 * среди всех листовых значений (строки и числа), дедуп, порядок появления.
 * Контрольная сумма здесь НЕ проверяется — сырые значения нужны для
 * диагностики; валидация — на вызывающей стороне (isValidEan).
 */
export function extractBarcodes(json: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (s: string): void => {
    if (/^\d{8}$|^\d{12}$|^\d{13}$|^\d{14}$/.test(s) && !seen.has(s)) {
      seen.add(s);
      found.push(s);
    }
  };
  const visit = (v: unknown, depth: number): void => {
    if (v === null || v === undefined || depth > MAX_WALK_DEPTH) return;
    if (typeof v === "string") {
      // строка может содержать штрихкод с окружением («Товар по штрихкоду: N»)
      for (const m of v.matchAll(/\d{8,14}/g)) push(m[0]);
      return;
    }
    if (typeof v === "number" && Number.isFinite(v)) {
      push(String(v));
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1);
      return;
    }
    if (isRecord(v)) {
      for (const [k, x] of Object.entries(v)) {
        if (k === "tries" || k === "status") continue; // служебные числа — не штрихкоды
        visit(x, depth + 1);
      }
    }
  };
  visit(json, 0);
  return found;
}
