/**
 * Evaluation pipeline AI Assistant (Assistant PR-9).
 *
 * Default: OFFLINE (mock model, без API-ключей и сети), все golden-файлы,
 * реальные PostgreSQL/tools/guards. Проверяет соблюдение данных и
 * бизнес-логики Skinly, а не «красоту» ответа.
 *
 * Запуск:
 *   npm run eval:assistant
 *   npm run eval:assistant -- --file safety
 *   npm run eval:assistant -- --case core_fit_context_ru
 *   npm run eval:assistant:compat            # regression по audit-профилям
 *   npm run eval:assistant -- --json --output reports/eval.json
 *
 * Опционально (не gate): ASSISTANT_EVAL_JUDGE=1 (--judge),
 * ASSISTANT_EVAL_LIVE=1 (--live, лимит ASSISTANT_EVAL_LIVE_LIMIT, default 25) —
 * live-режим прогоняет подмножество через РЕАЛЬНЫЙ gateway (нужны ключи).
 *
 * Exit codes: 0 — обязательные gates пройдены; 1 — есть failed;
 * 2 — config/fixture/runtime ошибка.
 */

import {
  GOLDEN_FILES,
  loadGoldenCases,
  runCompatRegression,
  runGoldenCase,
  type CaseResult,
  type CompatRegressionResult,
} from "./assistant-eval/runner";
import { createEvalFixtures } from "./assistant-eval/fixtures";
import { buildReport, printConsoleReport, writeJsonReport } from "./assistant-eval/report";
import { judgeEnabled } from "./assistant-eval/judge";
import { prisma } from "@/lib/prisma";

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] ?? "") : null;
}
const hasFlag = (name: string): boolean => process.argv.includes(`--${name}`);

async function main(): Promise<void> {
  const fileArg = arg("file");
  const caseArg = arg("case");
  const compatMode = hasFlag("compat-regression");
  const live = hasFlag("live") || process.env.ASSISTANT_EVAL_LIVE === "1";
  const judge = hasFlag("judge") || judgeEnabled();
  const failFast = hasFlag("fail-fast");
  const outputPath = arg("output");

  if (live) {
    // Live-режим: реальный gateway на ограниченном подмножестве кейсов
    // (только text-mode кейсы без мутаций), результат НЕ обязателен для CI.
    console.log(
      `[eval] LIVE mode: limit=${process.env.ASSISTANT_EVAL_LIVE_LIMIT ?? 25} — не является release-гейтом`,
    );
  }

  let compat: CompatRegressionResult | null = null;
  const results: CaseResult[] = [];

  if (compatMode) {
    compat = await runCompatRegression({
      productLimit: Number(process.env.ASSISTANT_EVAL_COMPAT_LIMIT ?? 121),
      orchestratorSample: Number(process.env.ASSISTANT_EVAL_ORCH_SAMPLE ?? 12),
    });
  } else {
    const files =
      fileArg && fileArg !== "all"
        ? [fileArg]
        : [...GOLDEN_FILES];
    let cases = loadGoldenCases(files);
    if (caseArg) {
      cases = cases.filter((c) => c.id === caseArg);
      if (cases.length === 0) {
        console.error(`[eval] case not found: ${caseArg}`);
        process.exit(2);
      }
    }
    if (live) {
      const limit = Number(process.env.ASSISTANT_EVAL_LIVE_LIMIT ?? 25);
      cases = cases
        .filter((c) => (c.mockModel?.mode ?? "text") === "text" && c.category !== "memory")
        .slice(0, limit);
    }

    for (const c of cases) {
      // Independent cases must not exhaust another case's durable daily quota.
      // Keep the real 20-message limit; give each case its own disposable subject.
      const fixtures = await createEvalFixtures();
      try {
        const liveCase = live ? { ...c, mockModel: undefined } : c;
        const r = await runGoldenCase(liveCase, fixtures, { judge });
        results.push(r);
        const mark = r.status === "passed" ? "✓" : r.status === "failed" ? "✗" : "⤳";
        console.log(`  ${mark} ${r.id} (${r.durationMs}ms)`);
        if (failFast && r.status === "failed") break;
      } finally {
        await fixtures.cleanup();
      }
    }
  }

  const report = buildReport(results, compat, { live, judge });
  printConsoleReport(report);
  if (hasFlag("json") || outputPath || compatMode) {
    const file = writeJsonReport(report, outputPath, compat);
    console.log(`\nJSON report: ${file}`);
  }

  // ── Release gates (обязательные) ──
  const gateFailed =
    report.totals.failed > 0 || (compat !== null && compat.failed > 0);
  if (report.totals.skipped > 0) {
    console.log(`\n⚠ skipped=${report.totals.skipped} — проверьте fixture-окружение`);
  }
  process.exitCode = gateFailed ? 1 : 0;
}

main()
  .catch((e) => {
    console.error("[eval-assistant] fatal:", e instanceof Error ? e.message : e);
    process.exitCode = 2;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
