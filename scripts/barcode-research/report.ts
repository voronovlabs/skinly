/**
 * Отчёт по прогону: таблица, сводка статусов, качество EAN, экономика и
 * прогноз стоимости полного каталога (optimistic/base/pessimistic).
 */

import {
  estimateCostUsd,
  MODEL_PRICING,
  PODRYGKA_CATALOG_SIZE,
  WEB_SEARCH_COST_USD,
} from "./config";
import { log } from "../magnit-cosmetic/logger";
import type { BarcodeMatchLine, BarcodeResearchStatus } from "./types";

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

const fmt = (n: number, d = 0): string =>
  n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d });

export interface ScenarioForecast {
  name: string;
  perProduct: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    webSearches: number;
    costUsd: number | null;
  };
  catalog: {
    products: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    webSearches: number;
    costUsd: number | null;
  };
}

export interface RunReport {
  totals: Record<BarcodeResearchStatus, number> & { products: number };
  tokens: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    avgPerProduct: number;
    medianPerProduct: number;
    p90PerProduct: number;
  };
  searches: { total: number; avgPerProduct: number };
  fetches: { total: number; avgPerProduct: number };
  actualCostUsd: number;
  forecast: ScenarioForecast[];
}

export function buildReport(lines: BarcodeMatchLine[], model: string): RunReport {
  const totals = {
    products: lines.length,
    strong: 0,
    probable: 0,
    ambiguous: 0,
    not_found: 0,
    error: 0,
  };
  for (const l of lines) totals[l.status]++;

  const perTotal = lines
    .map((l) => l.inputTokens + l.outputTokens)
    .sort((a, b) => a - b);
  const sum = (f: (l: BarcodeMatchLine) => number): number =>
    lines.reduce((a, l) => a + f(l), 0);

  const priced = model in MODEL_PRICING;
  const scenario = (name: string, subset: BarcodeMatchLine[]): ScenarioForecast => {
    const inTok = mean(subset.map((l) => l.inputTokens));
    const outTok = mean(subset.map((l) => l.outputTokens));
    const cacheR = mean(subset.map((l) => l.cacheReadTokens));
    const cacheW = mean(subset.map((l) => l.cacheWriteTokens));
    const searches = mean(subset.map((l) => l.webSearchCount));
    const per = priced
      ? estimateCostUsd(model, {
          inputTokens: inTok,
          outputTokens: outTok,
          cacheReadTokens: cacheR,
          cacheWriteTokens: cacheW,
          webSearchCount: searches,
        })
      : searches * WEB_SEARCH_COST_USD;
    const n = PODRYGKA_CATALOG_SIZE;
    return {
      name,
      perProduct: {
        inputTokens: Math.round(inTok),
        outputTokens: Math.round(outTok),
        totalTokens: Math.round(inTok + outTok),
        webSearches: Math.round(searches * 100) / 100,
        costUsd: priced ? Math.round(per * 1e4) / 1e4 : null,
      },
      catalog: {
        products: n,
        inputTokens: Math.round(inTok * n),
        outputTokens: Math.round(outTok * n),
        totalTokens: Math.round((inTok + outTok) * n),
        webSearches: Math.round(searches * n),
        costUsd: priced ? Math.round(per * n) : null,
      },
    };
  };

  // optimistic — «быстрая» половина (нижняя по суммарным токенам, без error);
  // base — фактическое среднее по всем; pessimistic — верхний дециль (p90+).
  const ok = lines.filter((l) => l.status !== "error");
  const byTokens = [...(ok.length ? ok : lines)].sort(
    (a, b) => a.inputTokens + a.outputTokens - (b.inputTokens + b.outputTokens),
  );
  const half = byTokens.slice(0, Math.max(1, Math.ceil(byTokens.length / 2)));
  const p90cut = quantile(perTotal, 0.9);
  const slow = lines.filter((l) => l.inputTokens + l.outputTokens >= p90cut);

  return {
    totals,
    tokens: {
      input: sum((l) => l.inputTokens),
      output: sum((l) => l.outputTokens),
      cacheRead: sum((l) => l.cacheReadTokens),
      cacheWrite: sum((l) => l.cacheWriteTokens),
      total: sum((l) => l.inputTokens + l.outputTokens),
      avgPerProduct: Math.round(mean(perTotal)),
      medianPerProduct: Math.round(quantile(perTotal, 0.5)),
      p90PerProduct: Math.round(p90cut),
    },
    searches: {
      total: sum((l) => l.webSearchCount),
      avgPerProduct: Math.round(mean(lines.map((l) => l.webSearchCount)) * 100) / 100,
    },
    fetches: {
      total: sum((l) => l.webFetchCount),
      avgPerProduct: Math.round(mean(lines.map((l) => l.webFetchCount)) * 100) / 100,
    },
    actualCostUsd: Math.round(sum((l) => l.estimatedCostUsd) * 1e4) / 1e4,
    forecast: [
      scenario("optimistic", half),
      scenario("base", lines),
      scenario("pessimistic", slow.length ? slow : lines),
    ],
  };
}

/* ───────── Печать ───────── */

export function printRunTable(lines: BarcodeMatchLine[]): void {
  log("\nexternalId | brand | product | status | barcode | conf | sources | searches | tokens | cost");
  log("-".repeat(120));
  for (const l of lines) {
    const srcCount = l.selectedBarcode
      ? l.candidates.find((c) => c.barcode === l.selectedBarcode)?.sources.length ?? 0
      : l.candidates.reduce((a, c) => a + c.sources.length, 0);
    log(
      [
        l.externalId,
        l.brand.slice(0, 14),
        l.name.slice(0, 38),
        l.status,
        l.selectedBarcode ?? "—",
        l.confidence.toFixed(2),
        srcCount,
        l.webSearchCount,
        l.inputTokens + l.outputTokens,
        `$${l.estimatedCostUsd.toFixed(4)}`,
      ].join(" | "),
    );
  }
}

export function printReport(r: RunReport, model: string): void {
  log("\n─── Сводка ───");
  log(`products: ${r.totals.products}  strong: ${r.totals.strong}  probable: ${r.totals.probable}  ambiguous: ${r.totals.ambiguous}  not_found: ${r.totals.not_found}  error: ${r.totals.error}`);

  log("\n─── Экономика (фактически) ───");
  log(`input tokens:  ${fmt(r.tokens.input)}   output: ${fmt(r.tokens.output)}   cacheRead: ${fmt(r.tokens.cacheRead)}   cacheWrite: ${fmt(r.tokens.cacheWrite)}`);
  log(`total tokens:  ${fmt(r.tokens.total)}   avg/product: ${fmt(r.tokens.avgPerProduct)}   median: ${fmt(r.tokens.medianPerProduct)}   p90: ${fmt(r.tokens.p90PerProduct)}`);
  log(`web searches:  ${r.searches.total} (avg ${r.searches.avgPerProduct}/product)   web fetches: ${r.fetches.total} (avg ${r.fetches.avgPerProduct})`);
  log(`фактическая стоимость прогона: $${r.actualCostUsd}`);

  log(`\n─── Прогноз полного каталога (${fmt(PODRYGKA_CATALOG_SIZE)} товаров, модель ${model}) ───`);
  for (const s of r.forecast) {
    const per = s.perProduct;
    const cat = s.catalog;
    log(
      `${s.name.padEnd(11)} per-product: ${fmt(per.totalTokens)} tok (${fmt(per.inputTokens)} in / ${fmt(per.outputTokens)} out), ` +
        `${per.webSearches} searches${per.costUsd !== null ? `, $${per.costUsd.toFixed(4)}` : ""}`,
    );
    log(
      `${"".padEnd(11)} catalog:     ${fmt(cat.totalTokens)} tok (${fmt(cat.inputTokens)} in / ${fmt(cat.outputTokens)} out), ` +
        `${fmt(cat.webSearches)} searches${cat.costUsd !== null ? `, ≈$${fmt(cat.costUsd)}` : " (цена модели неизвестна — только токены)"}`,
    );
  }
}
