import { AssistantGatewayError, type ResolvedGatewayRequest } from "./gateway-types";
import type { AssistantUsage } from "./types";
import { openAiRequestBody } from "./gateway-adapters/openai";

export const PRICING_VERSION = "openai-standard-2026-12-10";
// Nanodollars per token = USD per million tokens * 1000. No floating money.
const MINI = { input: 750n, cached: 75n, output: 4500n, write: 750n, write12h: 750n };
const PRICES = {
  "gpt-5.4-mini-2026-03-17": MINI, "gpt-5.4-mini": MINI,
  "gpt-6-luna": { input: 100n, cached: 10n, output: 500n, write: 125n, write12h: 250n },
} as const;
function invalid(): never {
  throw new AssistantGatewayError({ code: "invalid_config", message: "[assistant-billing] unpriced model or invalid usage", retryable: false });
}
export function modelPrice(model: string) {
  if (!(model in PRICES)) return invalid();
  return PRICES[model as keyof typeof PRICES];
}
export function monthlyBudgetNanoUsd(): bigint {
  const raw = process.env.ASSISTANT_MONTHLY_BUDGET_USD ?? "10";
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return invalid();
  const cents = Math.round(Number(raw) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 1000) return invalid();
  return BigInt(cents) * 10_000_000n;
}
export function reserveCost(req: ResolvedGatewayRequest): bigint {
  if (req.provider !== "openai") return invalid();
  const p = modelPrice(req.model);
  const bytes = Buffer.byteLength(JSON.stringify(openAiRequestBody(req)), "utf8");
  if (bytes > 128_000 || !Number.isInteger(req.maxOutputTokens) || req.maxOutputTokens < 1 || req.maxOutputTokens > 2048) return invalid();
  // UTF-8 bytes upper-bound text tokenization; allowance for protocol/tool framing.
  // Well below 272K tokens: standard short-context rates, no hosted tools.
  return BigInt(bytes + 8192) * (p.write12h > p.input ? p.write12h : p.input) + BigInt(req.maxOutputTokens) * p.output;
}
export function usageCost(model: string, u: AssistantUsage): bigint {
  const p = modelPrice(model);
  const values = [u.inputTokens, u.outputTokens, u.cachedInputTokens ?? 0, u.cacheWriteInputTokens ?? 0, u.cacheWrite12hInputTokens ?? 0];
  if (values.some(v => !Number.isSafeInteger(v) || v! < 0)) return invalid();
  const [input, output, cached, write, write12h] = values as number[];
  if (cached + write > input || write12h > write) return invalid();
  return BigInt(input - cached - write) * p.input + BigInt(cached) * p.cached + BigInt(write - write12h) * p.write + BigInt(write12h) * p.write12h + BigInt(output) * p.output;
}
