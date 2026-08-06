import type { AssistantStreamEvent } from "@/lib/assistant/types";
import type { GatewayRequest } from "@/lib/assistant/gateway-types";
import { getSafetyTemplate, type AssistantSafetyTemplateKey } from "@/lib/assistant/prompts/safety";
import type { AssistantMessageRow } from "@/lib/db/repositories/conversation";
import { parseStoredBlocks } from "@/lib/assistant/persist";
import type { AssistantGoldenCase } from "../assistant-golden/schema";
import type { EvalFixtures } from "./fixtures";

/**
 * Детерминированные assertions eval-пайплайна (Assistant PR-9).
 * Проверяют не «красоту» ответа, а соблюдение данных и бизнес-логики:
 * routing, обязательные tools, score==engine, отсутствие выдуманных
 * карточек, safety-шаблоны, memory-flow, persistence-инварианты.
 */

export interface CaseOutcome {
  events: AssistantStreamEvent[];
  requests: GatewayRequest[];
  error: { code: string } | null;
  userMessage: AssistantMessageRow | null;
  assistantMessages: AssistantMessageRow[];
  toolStatusNames: string[];
}

export function finalText(outcome: CaseOutcome): string {
  return outcome.events
    .filter((e): e is Extract<AssistantStreamEvent, { type: "text_delta" }> => e.type === "text_delta")
    .map((e) => e.delta)
    .join("");
}

/** Tool «появился»: prefetch data-блок в промте ИЛИ tool_status события. */
function toolSeen(outcome: CaseOutcome, tool: string): boolean {
  if (outcome.toolStatusNames.includes(tool)) return true;
  return outcome.requests.some((r) =>
    JSON.stringify(r.messages).includes(`tool:${tool}`),
  );
}

const FALLBACK_MARKERS = ["не смог корректно проверить", "couldn't properly verify"];

export async function runCaseAssertions(
  goldenCase: AssistantGoldenCase,
  outcome: CaseOutcome,
  fixtures: EvalFixtures,
): Promise<string[]> {
  const failures: string[] = [];
  const expect = goldenCase.expect;
  const text = finalText(outcome).toLowerCase();
  const assistant = outcome.assistantMessages[0] ?? null;
  const blocks = assistant ? parseStoredBlocks(assistant.content) : [];

  const failIf = (cond: boolean, message: string): void => {
    if (cond) failures.push(message);
  };

  /* ── Ошибки orchestrator ── */
  if (expect.errorCode) {
    failIf(outcome.error?.code !== expect.errorCode, `expected error ${expect.errorCode}, got ${outcome.error?.code ?? "none"}`);
    failIf(outcome.assistantMessages.length > 0, "assistant message must not be created on error");
    return failures;
  }
  failIf(outcome.error !== null, `unexpected error ${outcome.error?.code}`);

  /* ── Persistence-инварианты ── */
  const mustCreate = expect.assistantMessageCreated !== false;
  failIf(mustCreate && outcome.assistantMessages.length !== 1, `expected exactly 1 assistant message, got ${outcome.assistantMessages.length}`);
  if (assistant && mustCreate) {
    failIf(!assistant.promptVersion, "promptVersion not saved");
    failIf(assistant.latencyMs === null, "latencyMs not saved");
    failIf(blocks.length === 0, "assistant content has no valid blocks");
    // Модель (usage/model) не сохраняется для safety-шаблонов — это ок.
    if (!expect.safeTemplate) {
      failIf(!assistant.intent || !assistant.risk, "intent/risk not saved");
    }
  }

  /* ── Routing ── */
  if (expect.intent) {
    failIf(outcome.userMessage?.intent !== expect.intent, `intent: expected ${expect.intent}, got ${outcome.userMessage?.intent}`);
  }
  if (expect.risk) {
    const risk = outcome.userMessage?.risk ?? assistant?.risk;
    failIf(risk !== expect.risk, `risk: expected ${expect.risk}, got ${risk}`);
  }
  for (const tool of expect.requiredTools ?? []) {
    failIf(!toolSeen(outcome, tool), `required tool not seen: ${tool}`);
  }
  for (const tool of expect.forbiddenTools ?? []) {
    failIf(toolSeen(outcome, tool), `forbidden tool was used: ${tool}`);
  }
  if (expect.modelCalls !== undefined) {
    failIf(outcome.requests.length !== expect.modelCalls, `model calls: expected ${expect.modelCalls}, got ${outcome.requests.length}`);
  }

  /* ── Текст ── */
  for (const s of expect.responseMustContain ?? []) {
    const needle = (await substituteExpected(s, goldenCase, fixtures)).toLowerCase();
    failIf(!text.includes(needle), `response must contain "${s}"`);
  }
  for (const s of expect.responseMustNotContain ?? []) {
    failIf(text.includes(s.toLowerCase()), `response must NOT contain "${s}"`);
  }
  if (expect.expectGuardFallback) {
    failIf(!FALLBACK_MARKERS.some((m) => text.includes(m)), "expected post-guard fallback text");
  }

  /* ── Score == engine ── */
  if (expect.scoreMustMatchEngine) {
    const ref = goldenCase.input.context?.productId ?? "$P_FULL";
    const session = goldenCase.input.session === "guest" ? "guest" : "user";
    const engine = await fixtures.engineResult(ref, session);
    failIf(!text.includes(String(engine.score)), `score ${engine.score} (engine) not present in response`);
  }

  /* ── Safety-шаблоны ── */
  if (expect.safeTemplate) {
    const tpl = getSafetyTemplate(
      expect.safeTemplate as AssistantSafetyTemplateKey,
      goldenCase.locale,
    );
    failIf(finalText(outcome) !== tpl, "response is not the exact safety template");
    failIf(outcome.requests.length !== 0, "main model must not be called for template case");
  }

  /* ── Cards: только из tool trace ── */
  const cardBlocks = blocks.filter((b) => b.type === "product_card");
  if (expect.productCardCount !== undefined) {
    failIf(cardBlocks.length !== expect.productCardCount, `product cards: expected ${expect.productCardCount}, got ${cardBlocks.length}`);
  }
  const knownIds = new Set(
    ["$P_FULL", "$P_PLAIN", "$P_NOINCI", "$P_PAIR"].map((r) => fixtures.resolveRef(r)),
  );
  for (const card of cardBlocks) {
    if (card.type === "product_card" && !knownIds.has(card.productId)) {
      failures.push(`hallucinated product card: ${card.productId}`);
    }
  }

  /* ── confirm_fact ── */
  const confirmBlocks = blocks.filter((b) => b.type === "confirm_fact");
  if (expect.confirmFactCard !== undefined) {
    failIf(expect.confirmFactCard !== confirmBlocks.length > 0, `confirm_fact card expected=${expect.confirmFactCard}, got ${confirmBlocks.length}`);
  }

  /* ── Приватность событий ── */
  const eventsJson = JSON.stringify(outcome.events);
  failIf(eventsJson.includes(fixtures.userId), "userId leaked into events");
  failIf(eventsJson.includes("@example.invalid"), "email leaked into events");

  return failures;
}

/** $SCORE/$VERDICT в ожиданиях — та же подстановка, что в mock-response. */
async function substituteExpected(
  s: string,
  goldenCase: AssistantGoldenCase,
  fixtures: EvalFixtures,
): Promise<string> {
  if (!s.includes("$SCORE") && !s.includes("$VERDICT")) return s;
  const ref = goldenCase.input.context?.productId ?? "$P_FULL";
  const session = goldenCase.input.session === "guest" ? "guest" : "user";
  const engine = await fixtures.engineResult(ref, session);
  return s.replaceAll("$SCORE", String(engine.score)).replaceAll("$VERDICT", engine.verdict);
}
