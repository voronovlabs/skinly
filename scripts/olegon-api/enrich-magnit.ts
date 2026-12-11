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
 *   названий) → pre-rank по названиям → карточки searchbbyid.php для всех
 *   кандидатов в окне --pre-score-window от лучшего (максимум --max-cards,
 *   кэш на товар) → GTIN из карточки + контрольная сумма
 *   (EAN-8/UPC-A/EAN-13/GTIN-14) → classifyOlegonCandidates (боевой скоринг
 *   Playwright-пайплайна: бренд/название/вид/форма/объём/оттенок/наборы,
 *   margin-правило) → strong / ambiguous / not_found / error.
 *
 * Результат: append-only JSONL + производные strong/ambiguous/not-found/
 * errors/summary (перегенерируются в конце прогона из ПОСЛЕДНИХ строк на
 * externalId). Resume — по --resume из самого output-файла.
 *
 * Запуск (на VPS):
 *   OLEGON_API_KEY='<ключ>' npm run magnit:barcodes:api -- --limit 5
 *   OLEGON_API_KEY='<ключ>' npm run magnit:barcodes:api -- --all --resume
 *
 * API-ключ — ТОЛЬКО из env OLEGON_API_KEY; в код, логи, JSONL и ошибки
 * не попадает.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { isValidEan, type BarcodeCandidate, type FareraQueryInput } from "../farera/barcode-list";
import { classifyOlegonCandidates, pickBestCandidateName } from "../farera/olegon";
import { log, setDebug, ts } from "../magnit-cosmetic/logger";
import { buildOlegonSearchQueries } from "../magnit-cosmetic/query-builder";
import { appendJsonl, AtomicJsonlWriter, saveJson, streamJsonl } from "../magnit-cosmetic/storage";
import type { NormalizedMagnitProduct } from "../magnit-cosmetic/types";
import { OlegonApiClient, OlegonApiQuotaError } from "./client";
import {
  CONSECUTIVE_ERROR_LIMIT,
  DEFAULT_DELAY_MS,
  DEFAULT_INPUT,
  DEFAULT_LIMIT,
  DEFAULT_MAX_CARDS,
  DEFAULT_OUTPUT,
  DEFAULT_PRE_SCORE_WINDOW,
  DEFAULT_TIMEOUT_MS,
  derivedPaths,
  MAX_CANDIDATES_OUT,
} from "./config";
import { loadLastLines, loadLastStatus, shouldProcess } from "./resume";
import { scoreWithBreakdown, selectCardsToOpen } from "./scoring";
import type { OlegonApiCandidateOut, OlegonApiMatchLine, OlegonApiStatus } from "./types";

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
  /** Максимум платных карточек на один поисковый запрос. */
  maxCards: number;
  /** Окно pre-score от лучшего кандидата для открытия карточек. */
  preScoreWindow: number;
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
      "pre-score-window": { type: "string", default: String(DEFAULT_PRE_SCORE_WINDOW) },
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
    preScoreWindow: num("pre-score-window", values["pre-score-window"], 0),
  };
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
    apiRequests: { search: 0, card: 0, total: 0 },
    triesRemaining: null,
    error: null,
  };
}

async function processProduct(
  client: OlegonApiClient,
  p: ProductRef,
  opts: CliOptions,
): Promise<OlegonApiMatchLine> {
  const brand = p.brand && p.brand !== "Unknown" ? p.brand : null;
  const { queries: allQueries, volume } = buildOlegonSearchQueries(brand, p.name);
  const queries = opts.fallbackSearch ? allQueries : allQueries.slice(0, 1);
  const input: FareraQueryInput = { brand, title: p.name, volume };

  const reqBefore = { ...client.requests };
  const queriesTried: string[] = [];
  const candOut = new Map<string, OlegonApiCandidateOut>(); // по id
  const pool = new Map<string, BarcodeCandidate & { candId: string }>(); // по barcode
  const cardCache = new Map<string, { barcodes: string[] }>();
  let queryErrors = 0;
  let lastError: string | null = null;
  let matchedEarly = false;

  const classifyPool = () => classifyOlegonCandidates(input, [...pool.values()]);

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

    // Платные карточки: все кандидаты в окне preScoreWindow от лучшего
    // pre-score, но не больше maxCards (см. selectCardsToOpen).
    const toOpen = selectCardsToOpen(
      candidates.map((c) => candOut.get(c.id)!),
      opts.preScoreWindow,
      opts.maxCards,
    );

    for (const cand of toOpen) {
      let card = cardCache.get(cand.id);
      if (!card) {
        try {
          card = await client.cardById(cand.id);
        } catch (e) {
          if (e instanceof OlegonApiQuotaError) throw e;
          lastError = (e as Error).message.slice(0, 250);
          ts(`  card i=${cand.id} ERROR — ${lastError}`);
          continue;
        }
        cardCache.set(cand.id, card);
      }
      cand.cardRequested = true;
      cand.barcodesFound = card.barcodes;
      cand.barcodesValid = card.barcodes.filter(isValidEan);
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
    }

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
    score: status === "strong" || status === "ambiguous" ? res.score : 0,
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
        "Запуск: OLEGON_API_KEY='<ключ>' npm run magnit:barcodes:api -- --limit 5",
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
  for await (const { value: p } of streamJsonl<NormalizedMagnitProduct>(opts.input)) {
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
  });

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
        line = await processProduct(client, p, opts);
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
    }
  } finally {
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
        preScoreWindow: opts.preScoreWindow,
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
