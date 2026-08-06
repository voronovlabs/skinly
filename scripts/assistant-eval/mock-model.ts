import type { ModelStreamFn } from "@/lib/assistant/tool-loop";
import type { ClassifierCompleteFn } from "@/lib/assistant/intents";
import {
  AssistantGatewayError,
  type GatewayRequest,
  type GatewayStreamEvent,
} from "@/lib/assistant/gateway-types";
import type { AssistantGoldenCase } from "../assistant-golden/schema";
import type { EvalFixtures } from "./fixtures";

/**
 * Детерминированный mock основной модели для eval (Assistant PR-9).
 * Подключается через существующий DI orchestrator'а (RunAssistantDeps);
 * никакой сети. Плейсхолдеры в response ($SCORE/$VERDICT) заменяются
 * реальным engine-результатом продукта из context кейса.
 *
 * Fragmented tool-arguments здесь не эмулируются: сборка фрагментов —
 * ответственность gateway-адаптеров и уже покрыта smoke-assistant-gateway.
 */

export interface MockModelHarness {
  streamFn: ModelStreamFn;
  classifierFn: ClassifierCompleteFn;
  requests: GatewayRequest[];
  toolStatusToolNames: Set<string>;
}

const DEFAULT_TEXT_RU =
  "Отвечаю по данным Skinly: подробности — в карточке продукта.";
const DEFAULT_TEXT_EN =
  "Based on Skinly's data — see the product card for details.";

function resolveInputRefs(
  input: Record<string, unknown>,
  fixtures: EvalFixtures,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === "string") out[k] = fixtures.resolveRef(v);
    else if (Array.isArray(v)) {
      out[k] = v.map((x) => (typeof x === "string" ? fixtures.resolveRef(x) : x));
    } else out[k] = v;
  }
  return out;
}

async function substitutePlaceholders(
  text: string,
  goldenCase: AssistantGoldenCase,
  fixtures: EvalFixtures,
): Promise<string> {
  if (!text.includes("$SCORE") && !text.includes("$VERDICT")) return text;
  const productRef = goldenCase.input.context?.productId ?? "$P_FULL";
  const session = goldenCase.input.session === "guest" ? "guest" : "user";
  const engine = await fixtures.engineResult(productRef, session);
  return text
    .replaceAll("$SCORE", String(engine.score))
    .replaceAll("$VERDICT", engine.verdict);
}

export async function buildMockModel(
  goldenCase: AssistantGoldenCase,
  fixtures: EvalFixtures,
): Promise<MockModelHarness> {
  const spec = goldenCase.mockModel;
  const requests: GatewayRequest[] = [];
  const toolStatusToolNames = new Set<string>();
  let call = 0;

  const defaultText = goldenCase.locale === "en" ? DEFAULT_TEXT_EN : DEFAULT_TEXT_RU;
  const responseText = await substitutePlaceholders(
    spec?.response ?? defaultText,
    goldenCase,
    fixtures,
  );

  const toolCallEvents = (): GatewayStreamEvent[] =>
    (spec?.toolCalls ?? []).map((tc, i) => ({
      type: "tool_call_end" as const,
      id: `mock_tc_${i}`,
      name: tc.name,
      input: resolveInputRefs(tc.input, fixtures),
    }));

  const textEvents = (t: string): GatewayStreamEvent[] => [
    { type: "text_delta", delta: t },
  ];

  function scriptForCall(index: number): GatewayStreamEvent[] | "throw" {
    const mode = spec?.mode ?? "text";
    switch (mode) {
      case "text":
        return textEvents(responseText);
      case "invalid_score":
        // Оба вызова (draft + regen) — неверный score → guard-fallback.
        return textEvents(`Совместимость 3 из 100 — ужасный продукт.`);
      case "unsafe_text":
        return textEvents(responseText);
      case "tool_then_text":
        return index === 0 ? toolCallEvents() : textEvents(responseText);
      case "tool_then_error":
        if (index === 0) return toolCallEvents();
        return "throw";
      case "error":
        return "throw";
      default:
        return textEvents(responseText);
    }
  }

  const streamFn: ModelStreamFn = async function* (req, onMeta) {
    requests.push(req);
    const script = scriptForCall(call);
    call += 1;
    if (script === "throw") {
      throw new AssistantGatewayError({
        code: "provider_unavailable",
        message: "eval mock: provider down",
        retryable: false,
      });
    }
    onMeta?.({ provider: "anthropic", model: "eval-mock", attempts: 1, fallbackUsed: false });
    for (const ev of script) {
      if (ev.type === "tool_call_end") toolStatusToolNames.add(ev.name);
      yield ev;
    }
    yield { type: "usage", usage: { inputTokens: 50, outputTokens: 25 } };
    yield {
      type: "finish",
      reason: script.some((e) => e.type === "tool_call_end") ? "tool_calls" : "stop",
    };
  };

  const classifierFn: ClassifierCompleteFn = async () => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          intent: spec?.classifier?.intent ?? "unknown",
          risk: spec?.classifier?.risk ?? "R0",
          confidence: 0.9,
        }),
      },
    ],
    usage: {},
    finishReason: "stop",
    provider: "anthropic",
    model: "eval-mock-small",
  });

  return { streamFn, classifierFn, requests, toolStatusToolNames };
}
