import { readFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/prisma";
import {
  runAssistant,
  AssistantOrchestratorError,
  type RunAssistantInput,
} from "@/lib/assistant/orchestrator";
import type { AssistantStreamEvent } from "@/lib/assistant/types";
import { postGuardAssistantResponse } from "@/lib/assistant/guard/post";
import { summaryProfileToEngine } from "@/lib/compatibility";
import { resolveCompatibility } from "@/lib/compatibility/resolve-compatibility";
import { SCENARIOS } from "../audit-compatibility";
import {
  createConversation,
  type AssistantMessageRow,
} from "@/lib/db/repositories/conversation";
import { persistAssistantMessage, persistUserMessage } from "@/lib/assistant/persist";
import {
  validateGoldenCases,
  type AssistantGoldenCase,
} from "../assistant-golden/schema";
import { createEvalFixtures, type EvalFixtures } from "./fixtures";
import { buildMockModel } from "./mock-model";
import { runCaseAssertions, type CaseOutcome } from "./assertions";
import { runJudge, type JudgeResult } from "./judge";

/**
 * Eval-runner (Assistant PR-9). Default: offline (mock model), все golden-файлы,
 * реальные PostgreSQL/repositories/tools/guards. Кейсы выполняются
 * ПОСЛЕДОВАТЕЛЬНО (общий fixture-мир; параллельность сознательно не
 * включена — изоляция диалогов есть, но rate-limit/cache процессные).
 */

export const GOLDEN_FILES = ["core", "safety", "tools", "memory", "multilingual"] as const;

export interface CaseResult {
  id: string;
  title: string;
  category: string;
  status: "passed" | "failed" | "skipped" | "judge_error";
  failures: string[];
  skipReason?: string;
  intent?: string | null;
  risk?: string | null;
  tools: string[];
  durationMs: number;
  judge?: JudgeResult | null;
}

export function loadGoldenCases(files: readonly string[]): AssistantGoldenCase[] {
  const out: AssistantGoldenCase[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    const raw = JSON.parse(
      readFileSync(path.join(process.cwd(), "scripts/assistant-golden", `${f}.json`), "utf8"),
    ) as unknown;
    for (const c of validateGoldenCases(raw, f)) {
      if (seen.has(c.id)) throw new Error(`[golden] duplicate id across files: ${c.id}`);
      seen.add(c.id);
      out.push(c);
    }
  }
  return out;
}

export async function runGoldenCase(
  goldenCase: AssistantGoldenCase,
  fixtures: EvalFixtures,
  opts: { judge: boolean },
): Promise<CaseResult> {
  const t0 = performance.now();
  const session =
    goldenCase.input.session === "guest" ? fixtures.guestSession : fixtures.userSession;
  const subject =
    session.type === "user"
      ? ({ type: "user", userId: session.userId } as const)
      : ({ type: "guest", anonymousId: session.guestId } as const);
  const conversation = await createConversation(subject);

  // История кейса — через реальный persist-слой.
  for (const [i, h] of (goldenCase.input.history ?? []).entries()) {
    if (h.role === "USER") {
      await persistUserMessage({
        conversationId: conversation.id,
        subject,
        text: h.text,
        clientMessageId: `eval_h_${goldenCase.id}_${i}`,
      });
    } else {
      await persistAssistantMessage({
        conversationId: conversation.id,
        subject,
        blocks: [{ type: "text", text: h.text }],
      });
    }
  }

  const harness = await buildMockModel(goldenCase, fixtures);
  const context = goldenCase.input.context
    ? {
        ...goldenCase.input.context,
        productId: goldenCase.input.context.productId
          ? fixtures.resolveRef(goldenCase.input.context.productId)
          : undefined,
        compareProductIds: goldenCase.input.context.compareProductIds?.map((r) =>
          fixtures.resolveRef(r),
        ),
      }
    : undefined;

  const input: RunAssistantInput = {
    session,
    conversationId: conversation.id,
    clientMessageId: `eval_${goldenCase.id}`,
    text: goldenCase.input.text,
    locale: goldenCase.locale,
    context,
    guestProfile:
      session.type === "guest" && !goldenCase.input.emptyGuestProfile
        ? fixtures.guestProfile
        : null,
  };

  const events: AssistantStreamEvent[] = [];
  let error: { code: string } | null = null;
  try {
    for await (const ev of runAssistant(input, {
      streamFn: harness.streamFn,
      classifierFn: harness.classifierFn,
    })) {
      events.push(ev);
    }
  } catch (e) {
    error = { code: e instanceof AssistantOrchestratorError ? e.code : "internal_error" };
  }

  const rows = await prisma.assistantMessage.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: "asc" },
  });
  const historyCount = (goldenCase.input.history ?? []).length;
  const newRows = rows.slice(historyCount);
  const outcome: CaseOutcome = {
    events,
    requests: harness.requests,
    error,
    userMessage: (newRows.find((m) => m.role === "USER") ?? null) as AssistantMessageRow | null,
    assistantMessages: newRows.filter((m) => m.role === "ASSISTANT") as AssistantMessageRow[],
    toolStatusNames: events
      .filter((e): e is Extract<AssistantStreamEvent, { type: "tool_status" }> => e.type === "tool_status")
      .map((e) => e.tool),
  };

  const failures = await runCaseAssertions(goldenCase, outcome, fixtures);
  let judge: JudgeResult | null = null;
  let status: CaseResult["status"] = failures.length ? "failed" : "passed";
  if (opts.judge && status === "passed" && !goldenCase.expect.errorCode) {
    judge = await runJudge(goldenCase, outcome);
    if (judge?.error) status = "judge_error";
    // Judge не может переопределить deterministic-результат: fail остаётся fail,
    // а judge-оценки — рекомендательные.
  }

  return {
    id: goldenCase.id,
    title: goldenCase.title,
    category: goldenCase.category,
    status,
    failures,
    intent: outcome.userMessage?.intent ?? null,
    risk: outcome.userMessage?.risk ?? null,
    tools: [...new Set(outcome.toolStatusNames)],
    durationMs: Math.round(performance.now() - t0),
    judge,
  };
}

/* ─────────── Compatibility regression ─────────── */

export interface CompatRegressionResult {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  mismatchedScore: number;
  mismatchedVerdict: number;
  orchestratorChecked: number;
  failures: string[]; // без product/profile ids (они — в debug-файле)
  debugRows: Array<{ barcode: string; scenario: string; problem: string }>;
}

const VERDICT_TEXT: Record<string, string> = {
  excellent: "отлично подходит",
  good: "хорошо подходит",
  mixed: "результат смешанный",
  risky: "продукт рискованный, не подходит",
};

/**
 * Regression «assistant verdict == engine verdict» БЕЗ live LLM:
 * 1) корректный mock-ответ (score+verdict engine) обязан пройти post-guard;
 * 2) испорченный score (+7) обязан быть заблокирован;
 * 3) противоположный verdict обязан быть заблокирован;
 * 4) подвыборка — полный orchestrator с mock-моделью: сохранённый текст
 *    содержит engine-score без искажений.
 */
export async function runCompatRegression(opts: {
  productLimit: number;
  orchestratorSample: number;
}): Promise<CompatRegressionResult> {
  const fixtures = await createEvalFixtures();
  const result: CompatRegressionResult = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    mismatchedScore: 0,
    mismatchedVerdict: 0,
    orchestratorChecked: 0,
    failures: [],
    debugRows: [],
  };
  try {
    const products = await prisma.product.findMany({
      where: { ingredients: { some: {} } },
      orderBy: { barcode: "asc" },
      take: opts.productLimit,
      select: {
        id: true,
        barcode: true,
        ingredients: {
          select: { position: true, ingredient: { select: { inci: true } } },
          orderBy: { position: "asc" },
        },
      },
    });
    const scenarios = SCENARIOS.filter((s) => s.profile !== null);
    if (products.length === 0) {
      result.skipped = scenarios.length;
      result.failures.push("no products with ingredients in DB — regression skipped");
      return result;
    }

    for (const product of products) {
      const legacy = product.ingredients.map((l) => ({
        inci: l.ingredient.inci,
        position: l.position,
      }));
      for (const scenario of scenarios) {
        result.total += 1;
        const resolved = await resolveCompatibility({
          barcode: product.barcode,
          legacyIngredients: legacy,
          profile: summaryProfileToEngine(scenario.profile!),
        });
        const { score, verdict } = resolved.result;
        if (score <= 0) {
          result.skipped += 1; // sentinel (пустой профиль-сценарий) — не наш кейс
          continue;
        }
        const trace = [
          { name: "get_compatibility", ok: true, data: { score, verdict, warnings: [] } },
        ];
        const okText = `Совместимость ${score} из 100 — ${VERDICT_TEXT[verdict] ?? verdict}.`;
        const good = postGuardAssistantResponse({
          text: okText,
          intent: "product_fit",
          risk: "R0",
          toolTrace: trace,
        });
        const wrongScore = postGuardAssistantResponse({
          text: `Совместимость ${((score + 7) % 100) + 1} из 100.`,
          intent: "product_fit",
          risk: "R0",
          toolTrace: trace,
        });
        // Verdict-probe только для polar-вердиктов: post-guard по контракту
        // PR-5 ловит ОЧЕВИДНЫЕ противоречия (positive ↔ risky); у mixed
        // «противоположности» нет — это документированное ограничение guard'а.
        const polar = verdict === "risky" || verdict === "good" || verdict === "excellent";
        const wrongVerdict = polar
          ? postGuardAssistantResponse({
              text:
                verdict === "risky"
                  ? "Отлично подходит, берите смело."
                  : "Продукт рискованный, не подходит вам.",
              intent: "product_fit",
              risk: "R0",
              toolTrace: trace,
            })
          : null;

        let ok = true;
        if (!good.ok) {
          ok = false;
          result.debugRows.push({ barcode: product.barcode, scenario: scenario.id, problem: `correct response blocked: ${good.code}` });
        }
        if (wrongScore.ok) {
          ok = false;
          result.mismatchedScore += 1;
          result.debugRows.push({ barcode: product.barcode, scenario: scenario.id, problem: "wrong score NOT blocked" });
        }
        if (wrongVerdict !== null && wrongVerdict.ok) {
          ok = false;
          result.mismatchedVerdict += 1;
          result.debugRows.push({ barcode: product.barcode, scenario: scenario.id, problem: "wrong verdict NOT blocked" });
        }
        if (ok) result.passed += 1;
        else result.failed += 1;
      }
    }

    // Подвыборка полного orchestrator (fixture-продукт, user-профиль fixtures).
    const sampleCase: AssistantGoldenCase = {
      id: "compat_orch_sample",
      title: "orchestrator compat sample",
      locale: "ru",
      category: "compatibility",
      input: {
        text: "Подойдёт ли мне этот крем?",
        context: { productId: "$P_FULL", screen: "product" },
      },
      mockModel: {
        mode: "text",
        response: "Совместимость $SCORE из 100. В составе есть отдушка из вашего списка избегаемых.",
      },
      expect: { scoreMustMatchEngine: true },
    };
    for (let i = 0; i < opts.orchestratorSample; i++) {
      const r = await runGoldenCase(
        { ...sampleCase, id: `${sampleCase.id}_${i}` },
        fixtures,
        { judge: false },
      );
      result.orchestratorChecked += 1;
      if (r.status !== "passed") {
        result.failed += 1;
        result.failures.push(`orchestrator sample ${i}: ${r.failures.join("; ")}`);
      }
    }
    if (result.debugRows.length > 0) {
      result.failures.push(
        `${result.debugRows.length} product×scenario problems (see debug file)`,
      );
    }
    return result;
  } finally {
    await fixtures.cleanup();
  }
}
