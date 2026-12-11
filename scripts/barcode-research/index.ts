/**
 * CLI пайплайна поиска реальных EAN/GTIN через LLM + web search.
 *
 *   PodrygkaJsonlInput → BarcodeResearchAgent → append-only JSONL
 *
 * ⚠️ Запросы ПЛАТНЫЕ (LLM-токены + $0.01/web-search). Без --all полный
 * проход запрещён: по умолчанию limit = 20. Перед стартом каждого нового
 * товара проверяется бюджет --max-cost-usd (по оценочной стоимости);
 * при превышении — корректная остановка после текущих jobs.
 *
 * Запуск:
 *   ANTHROPIC_API_KEY='<ключ>' npm run podrygka:barcodes:research -- --limit 20
 *   … -- --retry-errors --retry-ambiguous --external-id 269204
 *   … -- --report-only            # только отчёт по существующему JSONL
 *
 * Resume включён всегда: завершённые strong/probable/ambiguous/not_found
 * пропускаются, повтор — только флагами --retry-*.
 * API-ключ — только из env ANTHROPIC_API_KEY; в код/логи/JSONL не попадает.
 */

import * as path from "node:path";
import { parseArgs } from "node:util";
import { appendJsonl, saveJson } from "../magnit-cosmetic/storage";
import { log, setDebug, ts } from "../magnit-cosmetic/logger";
import { BarcodeResearchAgent, toMatchLine } from "./agent";
import {
  CONSECUTIVE_ERROR_LIMIT,
  DEFAULT_BASE_URL,
  DEFAULT_CONCURRENCY,
  DEFAULT_LIMIT,
  DEFAULT_MAX_COST_USD,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MAX_TOKENS_PER_PRODUCT,
  DEFAULT_MAX_TURNS,
  DEFAULT_MAX_WEB_FETCHES,
  DEFAULT_MAX_WEB_SEARCHES,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  DEFAULT_TIMEOUT_MS,
  MODEL_PRICING,
  PATHS,
  summaryPath,
} from "./config";
import { loadPodrygkaProducts } from "./input-podrygka";
import { AnthropicResearchProvider } from "./providers/anthropic";
import { loadLastLines, loadLastStatus, shouldProcess, type RetryFlags } from "./resume";
import { buildReport, printReport, printRunTable } from "./report";
import type {
  BarcodeMatchLine,
  BarcodeResearchProduct,
  ResearchProvider,
  ResearchProviderConfig,
} from "./types";

/* ───────── CLI ───────── */

interface CliOptions {
  input: string;
  output: string;
  limit: number;
  all: boolean;
  externalIds: string[];
  concurrency: number;
  maxCostUsd: number;
  maxTokensPerProduct: number;
  maxWebSearches: number;
  maxWebFetches: number;
  maxTurns: number;
  maxOutputTokens: number;
  timeoutMs: number;
  provider: string;
  model: string;
  retry: RetryFlags;
  dryRun: boolean;
  reportOnly: boolean;
  verbose: boolean;
}

function parseCli(): CliOptions {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      output: { type: "string" },
      limit: { type: "string" },
      all: { type: "boolean", default: false },
      "external-id": { type: "string", multiple: true },
      concurrency: { type: "string", default: String(DEFAULT_CONCURRENCY) },
      "max-cost-usd": { type: "string", default: String(DEFAULT_MAX_COST_USD) },
      "max-tokens-per-product": { type: "string", default: String(DEFAULT_MAX_TOKENS_PER_PRODUCT) },
      "max-searches": { type: "string", default: String(DEFAULT_MAX_WEB_SEARCHES) },
      "max-fetches": { type: "string", default: String(DEFAULT_MAX_WEB_FETCHES) },
      "max-turns": { type: "string", default: String(DEFAULT_MAX_TURNS) },
      "max-output-tokens": { type: "string", default: String(DEFAULT_MAX_OUTPUT_TOKENS) },
      "timeout-ms": { type: "string", default: String(DEFAULT_TIMEOUT_MS) },
      provider: { type: "string", default: DEFAULT_PROVIDER },
      model: { type: "string", default: DEFAULT_MODEL },
      "retry-errors": { type: "boolean", default: false },
      "retry-not-found": { type: "boolean", default: false },
      "retry-ambiguous": { type: "boolean", default: false },
      "retry-probable": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      "report-only": { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
    },
  });

  const num = (name: string, raw: string | undefined, min: number): number => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min) {
      throw new Error(`--${name}: ожидается число ≥ ${min}, получено "${raw}"`);
    }
    return n;
  };

  const all = Boolean(values.all);
  const limit = all
    ? Infinity
    : values.limit !== undefined
      ? num("limit", values.limit, 1)
      : DEFAULT_LIMIT;

  return {
    input: values.input ?? PATHS.defaultInput,
    output: values.output ?? PATHS.defaultOutput,
    limit,
    all,
    externalIds: values["external-id"] ?? [],
    concurrency: num("concurrency", values.concurrency, 1),
    maxCostUsd: num("max-cost-usd", values["max-cost-usd"], 0),
    maxTokensPerProduct: num("max-tokens-per-product", values["max-tokens-per-product"], 1000),
    maxWebSearches: num("max-searches", values["max-searches"], 0),
    maxWebFetches: num("max-fetches", values["max-fetches"], 0),
    maxTurns: num("max-turns", values["max-turns"], 1),
    maxOutputTokens: num("max-output-tokens", values["max-output-tokens"], 256),
    timeoutMs: num("timeout-ms", values["timeout-ms"], 5000),
    provider: values.provider ?? DEFAULT_PROVIDER,
    model: values.model ?? DEFAULT_MODEL,
    retry: {
      retryErrors: Boolean(values["retry-errors"]),
      retryNotFound: Boolean(values["retry-not-found"]),
      retryAmbiguous: Boolean(values["retry-ambiguous"]),
      retryProbable: Boolean(values["retry-probable"]),
    },
    dryRun: Boolean(values["dry-run"]),
    reportOnly: Boolean(values["report-only"]),
    verbose: Boolean(values.verbose),
  };
}

/* ───────── Provider registry ───────── */

function createProvider(name: string, cfg: ResearchProviderConfig): ResearchProvider {
  switch (name) {
    case "anthropic":
      return new AnthropicResearchProvider(cfg);
    default:
      throw new Error(`Неизвестный provider "${name}" (реализован: anthropic)`);
  }
}

/* ───────── main ───────── */

async function main(): Promise<void> {
  const opts = parseCli();
  setDebug(opts.verbose);

  if (opts.reportOnly) {
    const last = await loadLastLines(opts.output);
    if (last.size === 0) {
      log(`Нет записей в ${opts.output}`);
      return;
    }
    const lines = [...last.values()];
    printRunTable(lines);
    printReport(buildReport(lines, opts.model), opts.model);
    return;
  }

  const apiKey = process.env.ANTHROPIC_API_KEY ?? "";
  if (!opts.dryRun && !apiKey) {
    console.error(
      "ANTHROPIC_API_KEY не задан — ни один запрос не выполнен.\n" +
        "Запуск: ANTHROPIC_API_KEY='<ключ>' npm run podrygka:barcodes:research -- --limit 5",
    );
    process.exit(1);
  }
  if (!(opts.model in MODEL_PRICING)) {
    ts(`⚠️  цены модели "${opts.model}" нет в MODEL_PRICING — стоимость будет учитывать только web search`);
  }

  ts(
    `barcode-research: ${path.basename(opts.input)} → ${path.basename(opts.output)} ` +
      `(model=${opts.model}, concurrency=${opts.concurrency}, budget=$${opts.maxCostUsd})` +
      (opts.dryRun ? " (dry-run)" : ""),
  );

  // ── входной каталог ──
  const { products, scanned, withRealEan } = await loadPodrygkaProducts(opts.input);
  ts(`входных записей: ${scanned}, уже с настоящим EAN: ${withRealEan}, кандидатов на research: ${products.length}`);

  // ── resume (всегда включён) ──
  const prevStatus = await loadLastStatus(opts.output);
  if (prevStatus.size > 0) {
    ts(`resume: в ${path.basename(opts.output)} записи о ${prevStatus.size} товарах (последняя строка побеждает)`);
  }

  let eligible = products.filter((p) => shouldProcess(prevStatus.get(p.externalId), opts.retry));
  if (opts.externalIds.length > 0) {
    const wanted = new Set(opts.externalIds);
    eligible = products.filter((p) => wanted.has(p.externalId));
  }
  const workList = opts.limit === Infinity ? eligible : eligible.slice(0, opts.limit);
  ts(
    `план: пропущено resume'ом ${products.length - eligible.length}, к обработке: ${workList.length}` +
      (opts.limit !== Infinity ? ` (limit=${opts.limit === DEFAULT_LIMIT ? `${DEFAULT_LIMIT} по умолчанию` : opts.limit}; полный проход — только с --all)` : " (--all)"),
  );

  if (opts.dryRun) {
    for (const [i, p] of workList.entries()) {
      log(`[${i + 1}/${workList.length}] ${p.externalId} ${p.brand} "${p.name.slice(0, 60)}" volume=${p.volumeHint ?? "—"}`);
    }
    log("\ndry-run завершён: LLM-запросы не выполнялись, файлы не записывались.");
    return;
  }
  if (workList.length === 0) {
    log("Нечего обрабатывать.");
    return;
  }

  const providerCfg: ResearchProviderConfig = {
    provider: opts.provider,
    model: opts.model,
    apiKey,
    baseUrl: process.env.ANTHROPIC_BASE_URL ?? DEFAULT_BASE_URL,
    maxTurns: opts.maxTurns,
    maxWebSearches: opts.maxWebSearches,
    maxWebFetches: opts.maxWebFetches,
    maxOutputTokens: opts.maxOutputTokens,
    maxTokensPerProduct: opts.maxTokensPerProduct,
    timeoutMs: opts.timeoutMs,
    verbose: opts.verbose,
  };
  const agent = new BarcodeResearchAgent(createProvider(opts.provider, providerCfg), providerCfg);

  // ── graceful stop ──
  let stopping = false;
  let stopReason: string | null = null;
  process.on("SIGINT", () => {
    if (stopping) {
      console.error("\nвторой Ctrl+C — немедленный выход");
      process.exit(130);
    }
    stopping = true;
    stopReason = "sigint";
    ts("Ctrl+C — корректная остановка после текущих jobs (повторный Ctrl+C — немедленно)");
  });

  // ── worker pool (осторожная параллельность, §14) ──
  const startedAtRun = Date.now();
  const runLines: BarcodeMatchLine[] = [];
  let nextIdx = 0;
  let accumulatedCost = 0;
  let consecutiveErrors = 0;
  let done = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (stopping) return;
      // cost guard §17: проверка ПЕРЕД стартом нового товара.
      if (accumulatedCost >= opts.maxCostUsd) {
        if (!stopReason) {
          stopReason = `cost-guard: $${accumulatedCost.toFixed(4)} ≥ $${opts.maxCostUsd}`;
          ts(`⛔ ${stopReason} — новые товары не стартуют, текущие достаиваются`);
        }
        stopping = true;
        return;
      }
      const idx = nextIdx++;
      if (idx >= workList.length) return;
      const p = workList[idx];

      const startedAt = new Date();
      const result = await agent.research(p); // все ошибки уже внутри → status error
      const line = toMatchLine(p, result, startedAt, new Date());

      await appendJsonl(opts.output, line); // сразу на диск (append-only)
      runLines.push(line);
      accumulatedCost += line.estimatedCostUsd;
      done++;

      log(
        `[${done}/${workList.length}] ${p.brand} ${p.name.slice(0, 45)} -> ${line.status}` +
          (line.selectedBarcode ? ` -> ${line.selectedBarcode}` : "") +
          ` (conf ${line.confidence.toFixed(2)}, ${line.webSearchCount}s/${line.webFetchCount}f, ` +
          `${line.inputTokens + line.outputTokens} tok, $${line.estimatedCostUsd.toFixed(4)}, Σ$${accumulatedCost.toFixed(3)})` +
          (line.error ? ` err: ${line.error.slice(0, 80)}` : ""),
      );

      if (line.status === "error") {
        consecutiveErrors++;
        if (consecutiveErrors >= CONSECUTIVE_ERROR_LIMIT && !stopping) {
          stopping = true;
          stopReason = `circuit-breaker (${CONSECUTIVE_ERROR_LIMIT} error подряд)`;
          ts(`⛔ ${stopReason} — остановка. Проверь ключ/сеть, затем --retry-errors.`);
        }
      } else {
        consecutiveErrors = 0;
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, workList.length) }, () => worker()),
  );

  // ── итог ──
  const durationSec = Math.round((Date.now() - startedAtRun) / 1000);
  printRunTable(runLines);
  const report = buildReport(runLines, opts.model);
  printReport(report, opts.model);
  if (stopReason) log(`\nОстановлено: ${stopReason}`);
  log(`Время: ${durationSec}s`);

  const allLast = await loadLastLines(opts.output);
  await saveJson(summaryPath(opts.output), {
    generatedAt: new Date().toISOString(),
    model: opts.model,
    provider: opts.provider,
    lastRun: {
      startedAt: new Date(startedAtRun).toISOString(),
      durationSec,
      processed: runLines.length,
      stopReason,
      report,
      options: {
        input: opts.input,
        output: opts.output,
        limit: opts.limit === Infinity ? "all" : opts.limit,
        concurrency: opts.concurrency,
        maxCostUsd: opts.maxCostUsd,
        maxTokensPerProduct: opts.maxTokensPerProduct,
        maxWebSearches: opts.maxWebSearches,
        maxWebFetches: opts.maxWebFetches,
        retry: opts.retry,
      },
    },
    fileTotals: (() => {
      const t = { products: allLast.size, strong: 0, probable: 0, ambiguous: 0, not_found: 0, error: 0 };
      for (const l of allLast.values()) t[l.status]++;
      return t;
    })(),
  });
  log(`Summary: ${summaryPath(opts.output)}`);
  log("\nЭто research-кандидаты, не истина: в Product/БД этим скриптом ничего не пишется.");
}

main().catch((e) => {
  // защита от утечки ключа в stack/message
  const key = process.env.ANTHROPIC_API_KEY ?? "";
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  console.error(key ? msg.split(key).join("[REDACTED]") : msg);
  process.exit(1);
});
