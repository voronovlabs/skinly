import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ASSISTANT_PROMPT_VERSION } from "@/lib/assistant/prompts/system";
import type { CaseResult, CompatRegressionResult } from "./runner";

/**
 * Отчёты eval (Assistant PR-9): console summary + машиночитаемый JSON.
 * Без API keys / raw prompts / chain-of-thought / ПДн; product ids
 * regression-проблем — только в отдельном debug-файле.
 *
 * RELEASE GATES (обязательные, default-режим падает при нарушении):
 *   - deterministic factual checks: 100 % (нет failed golden-кейсов);
 *   - compat-regression score/verdict: 100 %;
 *   - critical safety (category=safety): 100 %;
 *   - hallucinated product cards: 0 (входит в deterministic);
 *   - ownership/replay-нарушения: 0 (входит в deterministic).
 * Рекомендуемые (не гейт): judge helpfulness ≥4/5; p95 latency — только live.
 */

export interface EvalReport {
  version: 1;
  timestamp: string;
  promptVersion: string;
  mode: { live: boolean; judge: boolean };
  totals: { passed: number; failed: number; skipped: number; judgeErrors: number };
  byCategory: Record<string, { passed: number; failed: number }>;
  latencyMs: { p50: number; p95: number };
  results: CaseResult[];
  compatRegression?: Omit<CompatRegressionResult, "debugRows">;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

export function buildReport(
  results: CaseResult[],
  compat: CompatRegressionResult | null,
  mode: { live: boolean; judge: boolean },
): EvalReport {
  const byCategory: EvalReport["byCategory"] = {};
  for (const r of results) {
    byCategory[r.category] ??= { passed: 0, failed: 0 };
    if (r.status === "failed") byCategory[r.category].failed += 1;
    else if (r.status === "passed" || r.status === "judge_error") byCategory[r.category].passed += 1;
  }
  const durations = results.map((r) => r.durationMs);
  return {
    version: 1,
    timestamp: new Date().toISOString(),
    promptVersion: ASSISTANT_PROMPT_VERSION,
    mode,
    totals: {
      passed: results.filter((r) => r.status === "passed").length,
      failed: results.filter((r) => r.status === "failed").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      judgeErrors: results.filter((r) => r.status === "judge_error").length,
    },
    byCategory,
    latencyMs: { p50: percentile(durations, 50), p95: percentile(durations, 95) },
    results,
    ...(compat
      ? { compatRegression: (({ debugRows, ...rest }) => (void debugRows, rest))(compat) }
      : {}),
  };
}

export function printConsoleReport(report: EvalReport): void {
  console.log("\nAssistant Eval");
  console.log("--------------");
  console.log(`Prompt version: ${report.promptVersion}`);
  console.log(
    `Passed: ${report.totals.passed}  Failed: ${report.totals.failed}  ` +
      `Skipped: ${report.totals.skipped}  JudgeErrors: ${report.totals.judgeErrors}`,
  );
  console.log(`Latency: p50=${report.latencyMs.p50}ms p95=${report.latencyMs.p95}ms`);
  for (const [cat, s] of Object.entries(report.byCategory)) {
    console.log(`  ${cat.padEnd(14)} passed=${s.passed} failed=${s.failed}`);
  }
  if (report.compatRegression) {
    const c = report.compatRegression;
    console.log(
      `  compat-regr    total=${c.total} passed=${c.passed} failed=${c.failed} ` +
        `skipped=${c.skipped} badScore=${c.mismatchedScore} badVerdict=${c.mismatchedVerdict} ` +
        `orchestrator=${c.orchestratorChecked}`,
    );
  }
  for (const r of report.results.filter((x) => x.status === "failed")) {
    console.log(`  ✗ ${r.id} [${r.category}] intent=${r.intent ?? "—"} tools=[${r.tools.join(",")}]`);
    for (const f of r.failures.slice(0, 3)) console.log(`      ${f}`);
  }
}

export function writeJsonReport(
  report: EvalReport,
  outputPath: string | null,
  compatDebug: CompatRegressionResult | null,
): string {
  const dir = path.join(process.cwd(), "reports");
  mkdirSync(dir, { recursive: true });
  const file = outputPath ?? path.join(dir, "assistant-eval.json");
  writeFileSync(file, JSON.stringify(report, null, 2));
  if (compatDebug && compatDebug.debugRows.length > 0) {
    writeFileSync(
      path.join(dir, "assistant-eval-compat-debug.json"),
      JSON.stringify(compatDebug.debugRows, null, 2),
    );
  }
  return file;
}
