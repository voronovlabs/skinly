/**
 * Исследовательский probe официального API barcodes.olegon.ru
 * (документация: olegon.ru/showthread.php?t=26421).
 *
 * Цель — зафиксировать РЕАЛЬНЫЕ ответы API перед проектированием
 * типизированного клиента. Схемы JSON в документации не приведены —
 * ничего не предполагаем, сохраняем raw-ответы как есть.
 *
 * Endpoint'ы:
 *   POST /searchnbyn.php  n=<название>, l=<ключ>  — поиск карточек по названию
 *   POST /searchbbyid.php i=<card id>, l=<ключ>   — штрихкод по внутреннему id
 *
 * Отдельный balance-endpoint в документации/репозитории не найден —
 * не выдумываем; поле `tries` отслеживается из каждого JSON-ответа.
 *
 * Бюджет: ЖЁСТКИЙ лимит MAX_REQUESTS=8 за запуск, фактический сценарий —
 * до 5 запросов (3 поиска + до 2 карточек). Каждый запрос платный.
 * НИКАКИХ retry: сетевая ошибка, timeout, не-JSON, HTTP != 200 или
 * JSON status 429 → сохранить диагностику и немедленно остановиться.
 *
 * Безопасность ключа: OLEGON_API_KEY нигде не логируется и не сохраняется;
 * в safeRequest поле l всегда "[REDACTED]"; все сохраняемые/выводимые строки
 * дополнительно проходят redact().
 *
 * Результаты: data/debug/olegon/api-probe/NN-*.json + summary.json
 * (директория под /data/debug/ — в .gitignore).
 *
 * Запуск:
 *   OLEGON_API_KEY='<ключ>' npx tsx scripts/olegon/api-probe.ts
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";

const ROOT = path.resolve(__dirname, "..", "..");
const OUT_DIR = path.join(ROOT, "data", "debug", "olegon", "api-probe");

const BASE = "https://barcodes.olegon.ru";
const MAX_REQUESTS = 8;
const TIMEOUT_MS = 20_000;
const PAUSE_MS = 2_500;
const MAX_RAW_BODY_CHARS = 150_000; // ~150 КБ, защита от гигантского HTML

const QUERY_OLD_SPICE = "ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ";
const QUERY_VICHY = "VICHY ШАМПУНЬ";
const QUERY_NOT_FOUND = "SKINLY_PROBE_PRODUCT_DOES_NOT_EXIST_928374";

/* ────────────────────────── лог + redaction ────────────────────────── */

let API_KEY = "";

/** Убирает ключ из любой строки перед логом/сохранением (defense in depth). */
function redact(s: string): string {
  if (!API_KEY) return s;
  return s.split(API_KEY).join("[REDACTED]");
}

function log(msg: string): void {
  console.log(`[olegon-probe] ${redact(msg)}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/* ────────────────────────── типы записей ────────────────────────── */

interface SafeRequest {
  method: "POST";
  params: Record<string, string>; // l всегда "[REDACTED]"
}

interface ProbeResponse {
  httpStatus: number;
  contentType: string | null;
  durationMs: number;
  rawBody: string;
  rawBodyTruncated: boolean;
  jsonParsed: boolean;
  json: unknown;
}

interface ProbeRecord {
  timestamp: string;
  requestNumber: number;
  endpoint: string;
  safeRequest: SafeRequest;
  response: ProbeResponse | null;
  error: string | null;
}

interface Summary {
  startedAt: string;
  finishedAt: string | null;
  requestLimit: number;
  requestsPerformed: number;
  requestsSucceeded: number;
  requestsFailed: number;
  stoppedEarly: boolean;
  stopReason: string | null;
  discoveredSchemas: {
    balance: unknown; // endpoint не задокументирован — null
    search: unknown;
    barcodeById: unknown;
  };
  triesObserved: Array<{ requestNumber: number; endpoint: string; tries: number }>;
  observations: string[];
}

/* ────────────────────────── HTTP (без retry) ────────────────────────── */

interface State {
  performed: number;
  succeeded: number;
  failed: number;
}

async function saveRecord(file: string, rec: ProbeRecord): Promise<void> {
  const target = path.join(OUT_DIR, file);
  await fs.writeFile(target, redact(JSON.stringify(rec, null, 2)), "utf-8");
  log(`saved: data/debug/olegon/api-probe/${file}`);
}

/**
 * Один платный запрос. Retry ОТСУТСТВУЕТ намеренно: любой сбой фиксируется
 * и возвращается наверх, повторов нет.
 */
async function apiRequest(
  state: State,
  endpoint: string,
  params: Record<string, string>,
  file: string,
  label: string,
): Promise<ProbeRecord> {
  if (state.performed >= MAX_REQUESTS) {
    throw new Error(`request budget exceeded: ${state.performed}/${MAX_REQUESTS}`);
  }
  state.performed += 1;
  const requestNumber = state.performed;

  const safeParams: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    safeParams[k] = k === "l" ? "[REDACTED]" : v;
  }
  const rec: ProbeRecord = {
    timestamp: new Date().toISOString(),
    requestNumber,
    endpoint,
    safeRequest: { method: "POST", params: safeParams },
    response: null,
    error: null,
  };

  log(`${requestNumber}/${MAX_REQUESTS} ${label}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE}/${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
      signal: controller.signal,
      redirect: "follow",
    });
    const text = await res.text();
    const durationMs = Date.now() - t0;

    let jsonParsed = false;
    let json: unknown = null;
    try {
      json = JSON.parse(text);
      jsonParsed = true;
    } catch {
      /* не JSON — тоже результат, сохраняем rawBody */
    }

    rec.response = {
      httpStatus: res.status,
      contentType: res.headers.get("content-type"),
      durationMs,
      rawBody: text.slice(0, MAX_RAW_BODY_CHARS),
      rawBodyTruncated: text.length > MAX_RAW_BODY_CHARS,
      jsonParsed,
      json,
    };
    state.succeeded += 1;
    log(`status=${res.status} json=${jsonParsed ? "yes" : "NO"} duration=${durationMs}ms`);
  } catch (e) {
    rec.error = redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    state.failed += 1;
    log(`ERROR ${rec.error}`);
  } finally {
    clearTimeout(timer);
  }

  await saveRecord(file, rec);
  return rec;
}

/**
 * Причина остановки после запроса, или null если можно продолжать.
 * 429 (HTTP или внутри JSON) может значить что угодно (баланс/ключ/лимит) —
 * не классифицируем, просто немедленно прекращаем платные запросы.
 */
function stopReasonFor(rec: ProbeRecord): string | null {
  if (rec.error) return "network-error";
  const r = rec.response;
  if (!r) return "no-response";
  const jsonStatus =
    r.jsonParsed && typeof r.json === "object" && r.json !== null
      ? (r.json as Record<string, unknown>).status
      : undefined;
  if (r.httpStatus === 429 || jsonStatus === 429 || jsonStatus === "429") {
    return "olegon-status-429";
  }
  if (!r.jsonParsed) return "non-json-response";
  if (r.httpStatus !== 200) return `http-status-${r.httpStatus}`;
  return null;
}

/* ────────────────────── анализ формы данных ────────────────────── */

/** Рекурсивное описание формы значения (для discoveredSchemas). */
function describeShape(v: unknown, depth = 0): unknown {
  if (v === null) return "null";
  const t = typeof v;
  if (t !== "object") return t;
  if (Array.isArray(v)) {
    return {
      type: `array(len=${v.length})`,
      items: v.length > 0 ? describeShape(v[0], depth + 1) : "(empty)",
    };
  }
  if (depth >= 5) return "object(depth-limit)";
  const keys: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    keys[k] = describeShape(val, depth + 1);
  }
  return { type: "object", keys };
}

const looksLikeIdKey = (key: string): boolean =>
  key === "i" || key === "id" || key === "ids" || key.endsWith("id") || key.endsWith("_id");

const looksLikeNameKey = (key: string): boolean =>
  key === "n" || key === "name" || key === "names" || key === "title";

const isDigits = (v: unknown): v is string | number =>
  typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v));

/** Generic-извлечение кандидатов из ответа поиска БЕЗ предположений о схеме. */
function extractCandidates(json: unknown): { ids: string[]; namesFound: boolean } {
  const ids: string[] = [];
  let namesFound = false;
  const visit = (v: unknown, depth: number): void => {
    if (v === null || depth > 6) return;
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
      return;
    }
    if (typeof v !== "object") return;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const key = k.toLowerCase();
      if (looksLikeIdKey(key)) {
        if (isDigits(val)) ids.push(String(val));
        else if (Array.isArray(val)) for (const x of val) if (isDigits(x)) ids.push(String(x));
      }
      if (looksLikeNameKey(key)) {
        if (typeof val === "string" && val.trim().length > 0) namesFound = true;
        else if (Array.isArray(val) && val.some((x) => typeof x === "string" && x.trim().length > 0)) {
          namesFound = true;
        }
      }
      visit(val, depth + 1);
    }
  };
  visit(json, 0);
  return { ids: [...new Set(ids)], namesFound };
}

/** GTIN mod-10 checksum (EAN-8 / UPC-A / EAN-13 / GTIN-14). */
function isValidGtin(s: string): boolean {
  if (!/^\d{8}$|^\d{12}$|^\d{13}$|^\d{14}$/.test(s)) return false;
  const digits = s.split("").map(Number);
  const check = digits.pop() as number;
  let sum = 0;
  // с конца: нечётные позиции × 3
  digits.reverse().forEach((d, i) => {
    sum += d * (i % 2 === 0 ? 3 : 1);
  });
  return (10 - (sum % 10)) % 10 === check;
}

/** Все GTIN-подобные строки среди листовых значений JSON (только диагностика). */
function findGtinLike(json: unknown): string[] {
  const found: string[] = [];
  const visit = (v: unknown, depth: number): void => {
    if (v === null || depth > 6) return;
    if (Array.isArray(v)) {
      for (const item of v) visit(item, depth + 1);
      return;
    }
    if (typeof v === "object") {
      for (const val of Object.values(v as Record<string, unknown>)) visit(val, depth + 1);
      return;
    }
    const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
    if (/^\d{8}$|^\d{12,14}$/.test(s)) found.push(s);
  };
  visit(json, 0);
  return [...new Set(found)];
}

function readTries(json: unknown): number | null {
  if (typeof json === "object" && json !== null && !Array.isArray(json)) {
    const t = (json as Record<string, unknown>).tries;
    if (typeof t === "number") return t;
    if (typeof t === "string" && /^\d+$/.test(t)) return Number(t);
  }
  return null;
}

function jsonStatusOf(rec: ProbeRecord): unknown {
  const j = rec.response?.json;
  return typeof j === "object" && j !== null && !Array.isArray(j)
    ? (j as Record<string, unknown>).status
    : undefined;
}

/* ────────────────────────── main ────────────────────────── */

async function main(): Promise<void> {
  const key = process.env.OLEGON_API_KEY;
  if (!key) {
    console.error(
      "[olegon-probe] OLEGON_API_KEY не задан — ни один запрос не выполнен.\n" +
        "Запуск: OLEGON_API_KEY='<ключ>' npx tsx scripts/olegon/api-probe.ts",
    );
    process.exit(1);
  }
  API_KEY = key;

  await fs.mkdir(OUT_DIR, { recursive: true });

  const state: State = { performed: 0, succeeded: 0, failed: 0 };
  const summary: Summary = {
    startedAt: new Date().toISOString(),
    finishedAt: null,
    requestLimit: MAX_REQUESTS,
    requestsPerformed: 0,
    requestsSucceeded: 0,
    requestsFailed: 0,
    stoppedEarly: false,
    stopReason: null,
    discoveredSchemas: { balance: null, search: null, barcodeById: null },
    triesObserved: [],
    observations: [
      "balance endpoint is not documented in repo/docs — skipped; `tries` is tracked from each JSON response instead",
    ],
  };
  const obs = (s: string): void => {
    summary.observations.push(s);
  };

  const records: ProbeRecord[] = [];

  /** Общая пост-обработка запроса: tries, mismatch, стоп-условия. */
  const track = (rec: ProbeRecord): string | null => {
    records.push(rec);
    const tries = rec.response?.jsonParsed ? readTries(rec.response.json) : null;
    if (tries !== null) {
      summary.triesObserved.push({ requestNumber: rec.requestNumber, endpoint: rec.endpoint, tries });
    }
    const jsonStatus = jsonStatusOf(rec);
    if (rec.response && jsonStatus !== undefined && jsonStatus !== rec.response.httpStatus) {
      obs(
        `request #${rec.requestNumber} (${rec.endpoint}): HTTP status ${rec.response.httpStatus} != JSON status ${JSON.stringify(jsonStatus)}`,
      );
    }
    return stopReasonFor(rec);
  };

  try {
    /* 1. Поиск: Old Spice */
    const recOldSpice = await apiRequest(
      state,
      "searchnbyn.php",
      { n: QUERY_OLD_SPICE, l: key },
      "01-search-old-spice.json",
      `search: "${QUERY_OLD_SPICE.slice(0, 30)}..."`,
    );
    let stop = track(recOldSpice);
    if (recOldSpice.response?.jsonParsed) {
      const j = recOldSpice.response.json;
      summary.discoveredSchemas.search = describeShape(j);
      obs(`search response (old-spice) is ${Array.isArray(j) ? "array" : typeof j}`);
      obs(`search response (old-spice) json.status: ${JSON.stringify(jsonStatusOf(recOldSpice))}`);
    }
    if (stop) {
      summary.stopReason = stop;
      summary.stoppedEarly = true;
      return;
    }

    await sleep(PAUSE_MS);

    /* 2. Поиск: VICHY */
    const recVichy = await apiRequest(
      state,
      "searchnbyn.php",
      { n: QUERY_VICHY, l: key },
      "02-search-vichy.json",
      `search: "${QUERY_VICHY}"`,
    );
    stop = track(recVichy);
    if (stop) {
      summary.stopReason = stop;
      summary.stoppedEarly = true;
      return;
    }

    await sleep(PAUSE_MS);

    /* 3. Поиск: заведомо несуществующий */
    const recNotFound = await apiRequest(
      state,
      "searchnbyn.php",
      { n: QUERY_NOT_FOUND, l: key },
      "03-search-not-found.json",
      `search (not-found probe): "${QUERY_NOT_FOUND}"`,
    );
    stop = track(recNotFound);
    if (recNotFound.response?.jsonParsed) {
      const j = recNotFound.response.json;
      if (Array.isArray(j) && j.length === 0) obs("not-found is expressed as an empty array");
      else if (jsonStatusOf(recNotFound) === 404) obs("not-found is expressed as JSON status 404");
      else obs(`not-found response shape: ${JSON.stringify(describeShape(j))}`);
    }
    if (stop) {
      summary.stopReason = stop;
      summary.stoppedEarly = true;
      return;
    }

    /* Извлечение кандидатов из Old Spice */
    const { ids, namesFound } = extractCandidates(recOldSpice.response?.json ?? null);
    obs(
      ids.length > 0
        ? `candidate ID field(s) found in old-spice search: ${ids.length} unique id(s)`
        : "no candidate ID fields recognized in old-spice search response",
    );
    obs(
      namesFound
        ? "candidate name field(s) found in old-spice search response"
        : "no candidate name fields recognized in old-spice search response",
    );

    /* 4–5. Карточки по id (максимум две) */
    const idsToProbe = ids.slice(0, 2);
    if (idsToProbe.length === 0) {
      obs("searchbbyid.php skipped: no candidate ids extracted");
      return;
    }
    for (let k = 0; k < idsToProbe.length; k += 1) {
      await sleep(PAUSE_MS);
      const rec = await apiRequest(
        state,
        "searchbbyid.php",
        { i: idsToProbe[k], l: key },
        `0${4 + k}-barcode-old-spice-${k + 1}.json`,
        `barcode by id: ${idsToProbe[k]}`,
      );
      stop = track(rec);
      if (rec.response?.jsonParsed) {
        if (summary.discoveredSchemas.barcodeById === null) {
          summary.discoveredSchemas.barcodeById = describeShape(rec.response.json);
        }
        const gtins = findGtinLike(rec.response.json);
        if (gtins.length > 0) {
          for (const g of gtins) {
            obs(
              `barcode response (id=${idsToProbe[k]}): GTIN-like value "${g}" (len=${g.length}, checksum ${isValidGtin(g) ? "valid" : "INVALID"})`,
            );
          }
        } else {
          obs(`barcode response (id=${idsToProbe[k]}): no GTIN-like values found`);
        }
      }
      if (stop) {
        summary.stopReason = stop;
        summary.stoppedEarly = true;
        return;
      }
    }
  } finally {
    /* tries before/after */
    const t = summary.triesObserved;
    if (t.length >= 2) {
      const first = t[0].tries;
      const last = t[t.length - 1].tries;
      obs(`tries changed from ${first} (request #${t[0].requestNumber}) to ${last} (request #${t[t.length - 1].requestNumber}), delta ${last - first}`);
    } else if (t.length === 1) {
      obs(`tries observed once: ${t[0].tries} (request #${t[0].requestNumber})`);
    } else {
      obs("no `tries` field observed in any JSON response");
    }

    summary.finishedAt = new Date().toISOString();
    summary.requestsPerformed = state.performed;
    summary.requestsSucceeded = state.succeeded;
    summary.requestsFailed = state.failed;
    await fs.writeFile(
      path.join(OUT_DIR, "summary.json"),
      redact(JSON.stringify(summary, null, 2)),
      "utf-8",
    );
    log(`saved: data/debug/olegon/api-probe/summary.json`);
    log(`requests used: ${state.performed}/${MAX_REQUESTS}`);
    if (summary.stoppedEarly) log(`stopped early: ${summary.stopReason}`);
    log("complete");
  }
}

main().catch((e) => {
  console.error(`[olegon-probe] fatal: ${redact(e instanceof Error ? `${e.name}: ${e.message}` : String(e))}`);
  process.exit(1);
});
