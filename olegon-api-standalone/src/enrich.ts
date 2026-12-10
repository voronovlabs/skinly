/**
 * Поиск EAN для каталога Магнит Косметик через ОФИЦИАЛЬНЫЙ API
 * barcodes.olegon.ru (без Playwright; Playwright-пайплайн stage-barcodes
 * не изменён и продолжает работать как раньше).
 *
 * ⚠️  Запросы к API ПЛАТНЫЕ. Реальные прогоны — только на VPS (с локального
 * Mac API недоступен сетево). Без --all полный проход запрещён: по умолчанию
 * обрабатывается не больше DEFAULT_LIMIT товаров.
 *
 * Pipeline одного товара:
 *   buildOlegonSearchQueries (бренд не дублируется, тип/форма/объём
 *   сохраняются) → searchnbyn.php → дедуп кандидатов по id (все варианты
 *   названий) → pre-rank по названиям → СИМУЛЯЦИЯ итоговой классификации по
 *   preScore (карточка не влияет на score — только даёт EAN):
 *     matched   → карточка ТОЛЬКО победителя (searchbbyid, 2 попытки);
 *     ambiguous → 0 карточек, кроме twin-check (--twin-cards): топ-кандидаты
 *                 с идентичными SKU-сигнатурами — вероятные дубликаты одной
 *                 карточки, их EAN могут схлопнуться → strong;
 *     not_found → 0 карточек.
 *   Карточки берутся из персистентного кэша (data/cache/cards.json) —
 *   повторно не оплачиваются. GTIN валидируется контрольной суммой
 *   (EAN-8/UPC-A/EAN-13/GTIN-14) → classifyOlegonCandidates (боевой скоринг:
 *   бренд/название/вид/форма/объём/оттенок/наборы, margin-правило) →
 *   strong / ambiguous / not_found / error.
 *
 * Результат: append-only JSONL + производные strong/ambiguous/not-found/
 * errors/summary (перегенерируются в конце прогона из ПОСЛЕДНИХ строк на
 * externalId). Resume — по --resume из самого output-файла.
 *
 * Запуск (на VPS):
 *   OLEGON_API_KEY='<ключ>' npm run enrich -- --limit 5
 *   OLEGON_API_KEY='<ключ>' npm run enrich -- --all --resume
 *
 * API-ключ — ТОЛЬКО из env OLEGON_API_KEY; в код, логи, JSONL и ошибки
 * не попадает.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { isValidEan } from "./shared/ean";
import {
  classifyOlegonCandidates,
  pickBestCandidateName,
  type BarcodeCandidate,
  type QueryInput,
} from "./shared/scoring-core";
import { log, setDebug, ts } from "./shared/logger";
import { buildOlegonSearchQueries } from "./shared/query-builder";
import { appendJsonl, AtomicJsonlWriter, saveJson, streamJsonl } from "./shared/jsonl";
import { OlegonApiClient, OlegonApiQuotaError } from "./client";
import {
  CARD_CACHE_FILE,
  CARD_CACHE_SAVE_EVERY,
  CONSECUTIVE_ERROR_LIMIT,
  DEFAULT_DELAY_MS,
  DEFAULT_INPUT,
  DEFAULT_LIMIT,
  DEFAULT_MAX_CARDS,
  DEFAULT_NET_RETRIES,
  DEFAULT_OUTPUT,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TWIN_CARDS,
  derivedPaths,
  MAX_CANDIDATES_OUT,
} from "./config";
import { loadLastLines, loadLastStatus, shouldProcess } from "./resume";
import {
  scoreWithBreakdown,
  selectTwinCandidates,
  simulateClassification,
  type SimCandidate,
} from "./scoring";
import type {
  InputProduct,
  OlegonApiCandidateOut,
  OlegonApiMatchLine,
  OlegonApiStatus,
} from "./types";

/** Плейсхолдер-barcode Магнит Косметик (см. magnit-cosmetic/config.ts). */
const MC_PREFIX = "mc:";

/* ───────── CLI ───────── */

interface CliOptions {
  input: string;
  output: string;
  limit: number; // Infinity при --all
  offset: number;
  resume: boolean;
  all: boolean;
  delayMs: number;
  timeoutMs: number;
  retryErrors: boolean;
  retryNotFound: boolean;
  retryAmbiguous: boolean;
  dryRun: boolean;
  verbose: boolean;
  fallbackSearch: boolean;
  minScore: number;
  /** Потолок карточек на запрос (ветка winner + fallback без валидного EAN). */
  maxCards: number;
  /** Максимум карточек twin-check'а; 0 или 1 — twin-check выключен. */
  twinCards: number;
  /** Повторов на сетевые ошибки (не биллингуются). */
  netRetries: number;
}

function parseCli(): CliOptions {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      output: { type: "string" },
      limit: { type: "string" },
      offset: { type: "string", default: "0" },
      resume: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      "delay-ms": { type: "string", default: String(DEFAULT_DELAY_MS) },
      "timeout-ms": { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
      "retry-errors": { type: "boolean", default: false },
      "retry-not-found": { type: "boolean", default: false },
      "retry-ambiguous": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      "fallback-search": { type: "boolean", default: false },
      "min-score": { type: "string", default: "0" },
      "max-cards": { type: "string", default: String(DEFAULT_MAX_CARDS) },
      "twin-cards": { type: "string", default: String(DEFAULT_TWIN_CARDS) },
      "net-retries": { type: "string", default: String(DEFAULT_NET_RETRIES) },
    },
  });

  const num = (name: string, raw: string | undefined, min: number): number => {
    if (raw === undefined) return NaN;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min) {
      throw new Error(`--${name}: ожидается число ≥ ${min}, получено "${raw}"`);
    }
    return n;
  };

  const all = Boolean(values.all);
  const rawLimit = values.limit === undefined ? undefined : num("limit", values.limit, 1);
  // Без --all полный запуск запрещён: default — безопасный DEFAULT_LIMIT.
  const limit = all ? Infinity : rawLimit ?? DEFAULT_LIMIT;

  return {
    input: values.input ?? DEFAULT_INPUT,
    output: values.output ?? DEFAULT_OUTPUT,
    limit,
    offset: num("offset", values.offset, 0),
    resume: Boolean(values.resume),
    all,
    delayMs: num("delay-ms", values["delay-ms"], 0),
    timeoutMs: num("timeout-ms", values["timeout-ms"], 1000),
    retryErrors: Boolean(values["retry-errors"]),
    retryNotFound: Boolean(values["retry-not-found"]),
    retryAmbiguous: Boolean(values["retry-ambiguous"]),
    dryRun: Boolean(values["dry-run"]),
    verbose: Boolean(values.verbose),
    fallbackSearch: Boolean(values["fallback-search"]),
    minScore: num("min-score", values["min-score"], 0),
    maxCards: num("max-cards", values["max-cards"], 1),
    twinCards: num("twin-cards", values["twin-cards"], 0),
    netRetries: num("net-retries", values["net-retries"], 0),
  };
}

/** Персистентный кэш карточек: id → штрихкоды из ответа searchbbyid. */
interface CardCache {
  map: Map<string, string[]>;
  dirty: boolean;
}

/* ───────── обработка одного товара ───────── */

interface ProductRef {
  externalId: string;
  barcode: string;
  brand: string;
  name: string;
}

function emptyLine(p: ProductRef, opts: CliOptions): OlegonApiMatchLine {
  const brand = p.brand && p.brand !== "Unknown" ? p.brand : null;
  const { queries, volume } = buildOlegonSearchQueries(brand, p.name);
  return {
    source: "olegon-api",
    processedAt: new Date().toISOString(),
    externalId: p.externalId,
    product: { barcode: p.barcode, brand: p.brand, name: p.name },
    queriesTried: queries.slice(0, opts.fallbackSearch ? queries.length : 1),
    volume,
    status: "error",
    candidates: [],
    selected: null,
    foundBarcodes: [],
    selectedBarcode: null,
    score: 0,
    cardPlan: "none",
    apiRequests: { search: 0, card: 0, total: 0 },
    triesRemaining: null,
    error: null,
  };
}

async function processProduct(
  client: OlegonApiClient,
  p: ProductRef,
  opts: CliOptions,
  cardCache: CardCache,
): Promise<OlegonApiMatchLine> {
  const brand = p.brand && p.brand !== "Unknown" ? p.brand : null;
  const { queries: allQueries, volume } = buildOlegonSearchQueries(brand, p.name);
  const queries = opts.fallbackSearch ? allQueries : allQueries.slice(0, 1);
  const input: QueryInput = { brand, title: p.name, volume };

  const reqBefore = { ...client.requests };
  const queriesTried: string[] = [];
  const candOut = new Map<string, OlegonApiCandidateOut>(); // по id
  const pool = new Map<string, BarcodeCandidate & { candId: string }>(); // по barcode
  let queryErrors = 0;
  let lastError: string | null = null;
  let matchedEarly = false;
  let cardPlan: OlegonApiMatchLine["cardPlan"] = "none";

  const classifyPool = () => classifyOlegonCandidates(input, [...pool.values()]);

  /**
   * Открыть карточку (персистентный кэш → API). Заполняет кандидата и пул.
   * false — карточка не получена (ошибка запроса; quota пробрасывается).
   */
  const openCard = async (cand: OlegonApiCandidateOut): Promise<boolean> => {
    let barcodes = cardCache.map.get(cand.id);
    if (barcodes === undefined) {
      try {
        ({ barcodes } = await client.cardById(cand.id));
      } catch (e) {
        if (e instanceof OlegonApiQuotaError) throw e;
        lastError = (e as Error).message.slice(0, 250);
        ts(`  card i=${cand.id} ERROR — ${lastError}`);
        return false;
      }
      cardCache.map.set(cand.id, barcodes);
      cardCache.dirty = true;
    }
    cand.cardRequested = true;
    cand.barcodesFound = barcodes;
    cand.barcodesValid = barcodes.filter(isValidEan);
    cand.barcode = cand.barcodesValid[0] ?? null;
    const sw = scoreWithBreakdown(input, cand.bestName);
    cand.score = sw.total;
    cand.breakdown = sw;
    for (const bc of cand.barcodesValid) {
      const known = pool.get(bc);
      if (!known || sw.total > (known.score ?? 0)) {
        pool.set(bc, {
          barcode: bc,
          name: cand.bestName,
          unit: null,
          rating: null,
          score: sw.total,
          candId: cand.id,
        });
      }
    }
    return true;
  };

  for (const q of queries) {
    queriesTried.push(q);
    let candidates;
    try {
      ({ candidates } = await client.searchByName(q));
    } catch (e) {
      if (e instanceof OlegonApiQuotaError) throw e;
      queryErrors++;
      lastError = (e as Error).message.slice(0, 250);
      ts(`  query "${q.slice(0, 50)}" ERROR — ${lastError}`);
      continue;
    }
    if (candidates.length === 0) continue; // пустая выдача этого query

    // Кандидаты: merge вариантов названий, pre-rank по лучшему названию.
    for (const c of candidates) {
      const best = pickBestCandidateName(input, c.names);
      const known = candOut.get(c.id);
      if (!known) {
        candOut.set(c.id, {
          id: c.id,
          names: c.names,
          bestName: best.name,
          preScore: best.score,
          cardRequested: false,
          barcodesFound: [],
          barcodesValid: [],
          barcode: null,
          score: null,
          breakdown: null,
        });
      } else {
        for (const n of c.names) if (!known.names.includes(n)) known.names.push(n);
        const rebest = pickBestCandidateName(input, known.names);
        known.bestName = rebest.name;
        known.preScore = rebest.score;
      }
    }

    // ── card-стратегия «симуляция → 0/1/twin» ──
    // Карточка НЕ меняет score (только даёт EAN) → итог предсказуем по
    // preScore. Карточки открываются лишь когда способны изменить решение.
    const qCands: SimCandidate[] = candidates.map((c) => {
      const cand = candOut.get(c.id)!;
      return { id: cand.id, bestName: cand.bestName, preScore: cand.preScore };
    });
    const sim = simulateClassification(input, qCands);

    if (sim.status === "matched" && sim.winnerId) {
      // Один явный победитель → подтверждаем ЕГО карточкой (1 card).
      // Fallback: карточка без валидного EAN → кандидат выбывает,
      // ре-симуляция по остальным; потолок — opts.maxCards.
      cardPlan = "winner";
      let remaining = qCands;
      let cur = sim;
      let opened = 0;
      while (cur.status === "matched" && cur.winnerId && opened < opts.maxCards) {
        const cand = candOut.get(cur.winnerId)!;
        await openCard(cand);
        opened++;
        if (cand.barcodesValid.length > 0) break; // EAN получен — classifyPool решит
        ts(`  card i=${cand.id}: нет валидного EAN — кандидат выбывает, ре-симуляция`);
        remaining = remaining.filter((c) => c.id !== cur.winnerId);
        cur = simulateClassification(input, remaining);
      }
    } else if (sim.status === "ambiguous") {
      // Ambiguous по симуляции останется ambiguous и после карточек
      // (scores не изменятся) → 0 карточек. Единственное исключение —
      // twin-check: сильные кандидаты с идентичными SKU-сигнатурами,
      // вероятные дубликаты одной карточки → их EAN могут схлопнуться.
      const twinIds = selectTwinCandidates(input, qCands, opts.twinCards);
      if (twinIds.length >= 2) {
        cardPlan = "twin";
        const seenEans = new Set<string>();
        for (const id of twinIds) {
          const cand = candOut.get(id)!;
          await openCard(cand);
          for (const bc of cand.barcodesValid) seenEans.add(bc);
          if (seenEans.size >= 2) {
            ts(`  twin-check: EAN разошлись — ambiguous, остальные карточки не открываем`);
            break;
          }
        }
      } else if (opts.verbose) {
        ts(`  симуляция: ambiguous (score ${sim.score}) — карточки не открываем`);
      }
    }
    // sim.status === "not_found" → 0 карточек (кандидаты без осмысленного скоринга)

    // Ранний выход: уверенный матч найден — следующие query не тратим.
    const res = classifyPool();
    if (res.status === "matched" && res.score >= opts.minScore) {
      matchedEarly = true;
      break;
    }
  }

  // ── итоговая классификация ──
  const res = classifyPool();
  let status: OlegonApiStatus;
  let selected: OlegonApiMatchLine["selected"] = null;

  if (res.status === "matched" && res.barcode && (matchedEarly || res.score >= opts.minScore)) {
    const winner = pool.get(res.barcode);
    status = "strong";
    selected = {
      id: winner?.candId ?? "",
      name: res.matchedName ?? winner?.name ?? "",
      barcode: res.barcode,
      score: res.score,
      breakdown: scoreWithBreakdown(input, res.matchedName ?? winner?.name ?? ""),
    };
  } else if (pool.size > 0 || candOut.size > 0) {
    // Кандидаты были, но уверенности нет (или matched ниже --min-score).
    status = "ambiguous";
  } else if (queryErrors > 0 && queryErrors === queriesTried.length) {
    status = "error"; // ВСЕ запросы товара упали
  } else {
    status = "not_found";
  }

  const candidatesOut = [...candOut.values()]
    .sort((a, b) => (b.score ?? b.preScore) - (a.score ?? a.preScore))
    .slice(0, MAX_CANDIDATES_OUT);

  const foundBarcodes = [...pool.keys()];

  // Для ambiguous без открытых карточек (cardPlan=none) пул пуст —
  // показываем лучший preScore (карточки его бы не изменили).
  const bestPre = Math.max(0, ...[...candOut.values()].map((c) => c.preScore));
  const lineScore =
    status === "strong"
      ? res.score
      : status === "ambiguous"
        ? pool.size > 0
          ? res.score
          : bestPre
        : 0;

  return {
    source: "olegon-api",
    processedAt: new Date().toISOString(),
    externalId: p.externalId,
    product: { barcode: p.barcode, brand: p.brand, name: p.name },
    queriesTried,
    volume,
    status,
    candidates: candidatesOut,
    selected,
    foundBarcodes,
    selectedBarcode: selected?.barcode ?? null,
    score: lineScore,
    cardPlan,
    apiRequests: {
      search: client.requests.search - reqBefore.search,
      card: client.requests.card - reqBefore.card,
      total: client.totalRequests - (reqBefore.search + reqBefore.card),
    },
    triesRemaining: client.lastTries,
    error: lastError,
  };
}

/* ───────── производные файлы + summary ───────── */

async function rebuildDerived(
  output: string,
  runStats: Record<string, unknown>,
): Promise<void> {
  const paths = derivedPaths(output);
  const last = await loadLastLines(output);

  const byStatus: Record<OlegonApiStatus, OlegonApiMatchLine[]> = {
    strong: [],
    ambiguous: [],
    not_found: [],
    error: [],
  };
  for (const line of last.values()) byStatus[line.status]?.push(line);

  const writeAll = async (file: string, lines: OlegonApiMatchLine[]): Promise<void> => {
    const w = await AtomicJsonlWriter.open(file);
    try {
      for (const l of lines) await w.write(l);
      await w.commit();
    } catch (e) {
      await w.abort();
      throw e;
    }
  };
  await writeAll(paths.strong, byStatus.strong);
  await writeAll(paths.ambiguous, byStatus.ambiguous);
  await writeAll(paths.notFound, byStatus.not_found);
  await writeAll(paths.errors, byStatus.error);

  await saveJson(paths.summary, {
    generatedAt: new Date().toISOString(),
    totals: {
      products: last.size,
      strong: byStatus.strong.length,
      ambiguous: byStatus.ambiguous.length,
      notFound: byStatus.not_found.length,
      errors: byStatus.error.length,
    },
    lastRun: runStats,
  });

  log(`Производные файлы обновлены (последняя строка на externalId побеждает):`);
  log(`  strong:    ${byStatus.strong.length} → ${path.basename(paths.strong)}`);
  log(`  ambiguous: ${byStatus.ambiguous.length} → ${path.basename(paths.ambiguous)}`);
  log(`  not_found: ${byStatus.not_found.length} → ${path.basename(paths.notFound)}`);
  log(`  errors:    ${byStatus.error.length} → ${path.basename(paths.errors)}`);
  log(`  summary:   ${path.basename(paths.summary)}`);
}

/* ───────── main ───────── */

async function main(): Promise<void> {
  const opts = parseCli();
  setDebug(opts.verbose);

  const apiKey = process.env.OLEGON_API_KEY ?? "";
  if (!opts.dryRun && !apiKey) {
    console.error(
      "OLEGON_API_KEY не задан — ни один запрос не выполнен.\n" +
        "Запуск: OLEGON_API_KEY='<ключ>' npm run enrich -- --limit 5",
    );
    process.exit(1);
  }

  // входной файл обязан существовать
  try {
    await fs.access(opts.input);
  } catch {
    console.error(`Входной файл не найден: ${opts.input}`);
    process.exit(1);
  }

  ts(
    `olegon-api enrich: ${path.basename(opts.input)} → ${path.basename(opts.output)}` +
      `${opts.dryRun ? " (dry-run, БЕЗ запросов)" : ""}${opts.resume ? " (resume)" : ""}`,
  );

  // ── входной каталог ──
  const eligible: ProductRef[] = [];
  let scanned = 0;
  let realBarcode = 0;
  for await (const { value: p } of streamJsonl<InputProduct>(opts.input)) {
    scanned++;
    if (!p?.externalId || !p.name) continue;
    if (!p.barcode?.startsWith(MC_PREFIX)) {
      realBarcode++; // настоящий EAN уже есть — API не нужен
      continue;
    }
    eligible.push({ externalId: p.externalId, barcode: p.barcode, brand: p.brand, name: p.name });
  }
  ts(`входных записей: ${scanned}, уже с настоящим EAN: ${realBarcode}, к обработке (mc:): ${eligible.length}`);

  // ── resume ──
  const prevStatus = opts.resume
    ? await loadLastStatus(opts.output)
    : new Map<string, OlegonApiStatus>();
  if (opts.resume) {
    ts(`resume: в ${path.basename(opts.output)} записей о ${prevStatus.size} товарах`);
  } else if (!opts.dryRun) {
    const exists = await fs.access(opts.output).then(() => true, () => false);
    if (exists) {
      ts(`⚠️  ${path.basename(opts.output)} уже существует, строки будут ДОПИСАНЫ. Рекомендуется --resume.`);
    }
  }

  const flags = {
    retryErrors: opts.retryErrors,
    retryNotFound: opts.retryNotFound,
    retryAmbiguous: opts.retryAmbiguous,
  };
  const afterOffset = eligible.slice(opts.offset);
  const workAll = afterOffset.filter((p) => shouldProcess(prevStatus.get(p.externalId), flags));
  const workList = opts.limit === Infinity ? workAll : workAll.slice(0, opts.limit);
  const skippedByResume = afterOffset.length - workAll.length;

  ts(
    `план: offset=${opts.offset}, пропущено resume'ом: ${skippedByResume}, ` +
      `к обработке в этом прогоне: ${workList.length}` +
      (opts.limit !== Infinity ? ` (limit=${opts.limit}; полный проход — только с --all)` : " (--all)"),
  );

  // ── dry-run: только план, ни одного запроса ──
  if (opts.dryRun) {
    const show = Math.min(workList.length, 20);
    for (let i = 0; i < show; i++) {
      const p = workList[i];
      const brand = p.brand && p.brand !== "Unknown" ? p.brand : null;
      const { queries, volume } = buildOlegonSearchQueries(brand, p.name);
      const used = opts.fallbackSearch ? queries : queries.slice(0, 1);
      log(`[${i + 1}/${workList.length}] ${p.externalId} "${p.name.slice(0, 70)}" volume=${volume ?? "—"}`);
      used.forEach((q, qi) => log(`    query ${qi + 1}/${used.length}: "${q}"`));
    }
    if (workList.length > show) log(`… и ещё ${workList.length - show} товаров`);
    const d = derivedPaths(opts.output);
    log(`\noutput:  ${opts.output}`);
    log(`derived: ${d.strong}`);
    log(`         ${d.ambiguous}`);
    log(`         ${d.notFound}`);
    log(`         ${d.errors}`);
    log(`         ${d.summary}`);
    log(`\ndry-run завершён: API-запросы не выполнялись, файлы не записывались.`);
    return;
  }

  // ── реальный прогон ──
  const client = new OlegonApiClient({
    apiKey,
    delayMs: opts.delayMs,
    timeoutMs: opts.timeoutMs,
    log: ts,
    verbose: opts.verbose,
    netRetries: opts.netRetries,
  });

  // Персистентный кэш карточек: карточка Olegon статична — платим один раз.
  const cardCache: CardCache = { map: new Map(), dirty: false };
  try {
    const raw = JSON.parse(await fs.readFile(CARD_CACHE_FILE, "utf-8")) as Record<
      string,
      unknown
    >;
    for (const [id, v] of Object.entries(raw)) {
      if (Array.isArray(v)) {
        cardCache.map.set(id, v.filter((x): x is string => typeof x === "string"));
      }
    }
    if (cardCache.map.size > 0) {
      ts(`кэш карточек: ${cardCache.map.size} записей (${path.basename(CARD_CACHE_FILE)})`);
    }
  } catch {
    /* кэша ещё нет */
  }
  const saveCardCache = async (): Promise<void> => {
    if (!cardCache.dirty) return;
    await saveJson(CARD_CACHE_FILE, Object.fromEntries(cardCache.map));
    cardCache.dirty = false;
  };

  let stopping = false;
  let stopReason: string | null = null;
  process.on("SIGINT", () => {
    if (stopping) {
      console.error("\nвторой Ctrl+C — немедленный выход");
      process.exit(130);
    }
    stopping = true;
    stopReason = "sigint";
    ts("Ctrl+C — корректная остановка после текущего товара (повторный Ctrl+C — немедленно)");
  });

  const startedAt = Date.now();
  const stats = { processed: 0, strong: 0, ambiguous: 0, notFound: 0, errors: 0 };
  let consecutiveErrors = 0;

  try {
    for (let i = 0; i < workList.length; i++) {
      if (stopping) break;
      const p = workList[i];

      let line: OlegonApiMatchLine;
      try {
        line = await processProduct(client, p, opts, cardCache);
      } catch (e) {
        if (e instanceof OlegonApiQuotaError) {
          line = { ...emptyLine(p, opts), error: e.message, triesRemaining: client.lastTries };
          stopping = true;
          stopReason = "olegon-status-429";
        } else {
          line = {
            ...emptyLine(p, opts),
            error: (e as Error).message.slice(0, 250),
            triesRemaining: client.lastTries,
          };
        }
      }

      await appendJsonl(opts.output, line); // сразу на диск (append-only)
      stats.processed++;
      if (line.status === "strong") stats.strong++;
      else if (line.status === "ambiguous") stats.ambiguous++;
      else if (line.status === "not_found") stats.notFound++;
      else stats.errors++;

      const scoreLabel = line.score > 0 ? ` -> score ${Math.round(line.score * 100)}` : "";
      log(
        `[${i + 1}/${workList.length}] ${p.brand} ${p.name.slice(0, 50)} -> ${line.status}` +
          `${line.selectedBarcode ? ` -> ${line.selectedBarcode}` : ""}${scoreLabel}`,
      );

      // circuit breaker: подряд идущие error-товары
      if (line.status === "error") {
        consecutiveErrors++;
        if (consecutiveErrors >= CONSECUTIVE_ERROR_LIMIT && !stopping) {
          stopping = true;
          stopReason = `circuit-breaker (${CONSECUTIVE_ERROR_LIMIT} error подряд)`;
          ts(`⛔ ${stopReason} — остановка. Проверь сеть/ключ, затем --resume --retry-errors.`);
        }
      } else {
        consecutiveErrors = 0;
      }

      if (stats.processed % 10 === 0) {
        log(
          `  ── processed=${stats.processed} strong=${stats.strong} ambiguous=${stats.ambiguous} ` +
            `notFound=${stats.notFound} errors=${stats.errors} apiRequests=${client.totalRequests}` +
            `${client.lastTries !== null ? ` tries=${client.lastTries}` : ""}`,
        );
      }
      if (stats.processed % CARD_CACHE_SAVE_EVERY === 0) await saveCardCache();
    }
  } finally {
    await saveCardCache().catch(() => undefined);
    const durationSec = Math.round((Date.now() - startedAt) / 1000);
    log("\n─── Итог (olegon-api enrich) ───");
    log(`Обработано товаров:   ${stats.processed}/${workList.length}`);
    log(`strong:               ${stats.strong}`);
    log(`ambiguous:            ${stats.ambiguous}`);
    log(`not_found:            ${stats.notFound}`);
    log(`errors:               ${stats.errors}`);
    log(`API-запросов:         ${client.totalRequests} (поиск ${client.requests.search}, карточки ${client.requests.card})`);
    log(`tries (остаток):      ${client.lastTries ?? "API не вернул"}`);
    if (stopReason) log(`Остановлено:          ${stopReason}`);
    log(`Время:                ${durationSec}s\n`);

    await rebuildDerived(opts.output, {
      startedAt: new Date(startedAt).toISOString(),
      durationSec,
      ...stats,
      apiRequests: { ...client.requests, total: client.totalRequests },
      triesRemaining: client.lastTries,
      stopReason,
      options: {
        input: opts.input,
        output: opts.output,
        limit: opts.limit === Infinity ? "all" : opts.limit,
        offset: opts.offset,
        resume: opts.resume,
        fallbackSearch: opts.fallbackSearch,
        minScore: opts.minScore,
        maxCards: opts.maxCards,
        twinCards: opts.twinCards,
        netRetries: opts.netRetries,
        delayMs: opts.delayMs,
        timeoutMs: opts.timeoutMs,
        retryErrors: opts.retryErrors,
        retryNotFound: opts.retryNotFound,
        retryAmbiguous: opts.retryAmbiguous,
      },
    });
    log("\nЭто enrichment-кандидаты, не истина: в PostgreSQL импортируется отдельным шагом (не этим скриптом).");
  }
}

main().catch((e) => {
  // защита от утечки ключа в stack/message
  const key = process.env.OLEGON_API_KEY ?? "";
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  console.error(key ? msg.split(key).join("[REDACTED]") : msg);
  process.exit(1);
});
