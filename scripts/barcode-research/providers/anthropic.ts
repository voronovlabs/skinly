/**
 * Anthropic Messages API provider для BarcodeResearchAgent.
 *
 * Реализован на fetch БЕЗ SDK — та же осознанная конвенция, что в
 * lib/assistant/gateway-adapters/anthropic.ts (контракт Messages API
 * стабилен, ноль зависимостей). Non-streaming: агент короткоживущий,
 * стрим не нужен.
 *
 * Web search / web fetch — СЕРВЕРНЫЕ tools Anthropic: модель исследует сама
 * внутри запроса, лимиты — через max_uses. Особенности:
 *   - stop_reason "pause_turn" → продолжаем разговор, вернув assistant-контент
 *     как есть (максимум maxTurns продолжений);
 *   - usage аккумулируется по ВСЕМ HTTP-вызовам товара (input/output/cache +
 *     server_tool_use.web_search_requests / web_fetch_requests);
 *   - token-guard: превышение maxTokensPerProduct обрывает research ошибкой;
 *   - 429/5xx/network → экспоненциальный backoff (HTTP_MAX_ATTEMPTS), c
 *     уважением retry-after;
 *   - если API отверг web_fetch tool (400) — деградируем до web search only
 *     на весь остаток прогона.
 *
 * API-ключ — только из env; в логи/ошибки/JSONL не попадает.
 */

import {
  ANTHROPIC_WEB_FETCH_BETA,
  ANTHROPIC_WEB_FETCH_TOOL,
  ANTHROPIC_WEB_SEARCH_TOOL,
  HTTP_BASE_BACKOFF_MS,
  HTTP_MAX_ATTEMPTS,
} from "../config";
import { debug } from "../../magnit-cosmetic/logger";
import { CORRECTION_PROMPT } from "../schema";
import type { AgentUsage, ResearchProvider, ResearchProviderConfig } from "../types";

const ANTHROPIC_VERSION = "2023-06-01";
/** Потолок токенов контента одной web_fetch-страницы (экономия input). */
const FETCH_MAX_CONTENT_TOKENS = 6_000;

interface AnthropicResponse {
  content: Array<Record<string, unknown>>;
  stop_reason: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    server_tool_use?: {
      web_search_requests?: number;
      web_fetch_requests?: number;
    };
  };
}

export class AnthropicResearchProvider implements ResearchProvider {
  readonly name = "anthropic";
  /** true → API отверг web_fetch tool, работаем без него до конца прогона. */
  private webFetchUnsupported = false;

  constructor(private readonly cfg: ResearchProviderConfig) {}

  private tools(): Array<Record<string, unknown>> {
    const tools: Array<Record<string, unknown>> = [
      {
        type: ANTHROPIC_WEB_SEARCH_TOOL,
        name: "web_search",
        max_uses: this.cfg.maxWebSearches,
      },
    ];
    if (!this.webFetchUnsupported && this.cfg.maxWebFetches > 0) {
      tools.push({
        type: ANTHROPIC_WEB_FETCH_TOOL,
        name: "web_fetch",
        max_uses: this.cfg.maxWebFetches,
        max_content_tokens: FETCH_MAX_CONTENT_TOKENS,
      });
    }
    return tools;
  }

  private addUsage(acc: AgentUsage, u: AnthropicResponse["usage"]): void {
    acc.apiCalls += 1;
    if (!u) return;
    acc.inputTokens += u.input_tokens ?? 0;
    acc.outputTokens += u.output_tokens ?? 0;
    acc.cacheReadTokens += u.cache_read_input_tokens ?? 0;
    acc.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
    acc.webSearchCount += u.server_tool_use?.web_search_requests ?? 0;
    acc.webFetchCount += u.server_tool_use?.web_fetch_requests ?? 0;
  }

  /** Один HTTP-вызов с retry/backoff. Бросает Error без ключа в тексте. */
  private async call(
    body: Record<string, unknown>,
    deadline: number,
  ): Promise<AnthropicResponse> {
    let lastErr: Error | null = null;
    for (let attempt = 1; attempt <= HTTP_MAX_ATTEMPTS; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("product timeout exceeded");
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), remaining);
      try {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          "x-api-key": this.cfg.apiKey,
          "anthropic-version": ANTHROPIC_VERSION,
        };
        if (ANTHROPIC_WEB_FETCH_BETA && !this.webFetchUnsupported) {
          headers["anthropic-beta"] = ANTHROPIC_WEB_FETCH_BETA;
        }
        const res = await fetch(`${this.cfg.baseUrl}/v1/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });

        if (res.ok) return (await res.json()) as AnthropicResponse;

        const errText = (await res.text().catch(() => "")).slice(0, 400);
        // web_fetch не поддержан моделью/версией → деградация без него.
        if (res.status === 400 && /web_fetch/i.test(errText)) {
          this.webFetchUnsupported = true;
          debug("anthropic: web_fetch отвергнут API — продолжаю без него");
          const tools = (body.tools as Array<{ name?: string }>) ?? [];
          return this.call(
            { ...body, tools: tools.filter((t) => t.name !== "web_fetch") },
            deadline,
          );
        }

        const retryable = res.status === 429 || res.status >= 500 || res.status === 408;
        const code = safeErrorCode(errText) ?? `status ${res.status}`;
        lastErr = new Error(`anthropic ${res.status}: ${code}`);
        if (!retryable || attempt === HTTP_MAX_ATTEMPTS) throw lastErr;

        const ra = Number(res.headers.get("retry-after"));
        const backoff = Number.isFinite(ra) && ra > 0
          ? ra * 1000
          : HTTP_BASE_BACKOFF_MS * 2 ** (attempt - 1);
        debug(`anthropic: ${code}, retry ${attempt}/${HTTP_MAX_ATTEMPTS} через ${backoff}ms`);
        await sleep(Math.min(backoff, Math.max(0, deadline - Date.now())));
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("anthropic ")) throw e;
        if (e instanceof Error && e.message === "product timeout exceeded") throw e;
        const aborted = e instanceof Error && e.name === "AbortError";
        lastErr = new Error(aborted ? "request aborted (timeout)" : "network error");
        if (attempt === HTTP_MAX_ATTEMPTS) throw lastErr;
        await sleep(HTTP_BASE_BACKOFF_MS * 2 ** (attempt - 1));
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr ?? new Error("anthropic: unknown error");
  }

  async research(args: {
    system: string;
    userPrompt: string;
    correctionOf?: { previousText: string };
    usageAcc: AgentUsage;
  }): Promise<{ text: string }> {
    const deadline = Date.now() + this.cfg.timeoutMs;

    const messages: Array<Record<string, unknown>> = [
      { role: "user", content: [{ type: "text", text: args.userPrompt }] },
    ];
    // Correction-режим: НЕ новый research — короткий диалог без tools.
    const correction = args.correctionOf !== undefined;
    if (args.correctionOf) {
      messages.push(
        { role: "assistant", content: [{ type: "text", text: args.correctionOf.previousText }] },
        { role: "user", content: [{ type: "text", text: CORRECTION_PROMPT }] },
      );
    }

    for (let turn = 0; turn < Math.max(1, this.cfg.maxTurns); turn++) {
      const body: Record<string, unknown> = {
        model: this.cfg.model,
        max_tokens: this.cfg.maxOutputTokens,
        system: args.system,
        messages,
        ...(correction ? {} : { tools: this.tools() }),
      };
      const res = await this.call(body, deadline);
      this.addUsage(args.usageAcc, res.usage);

      const total = args.usageAcc.inputTokens + args.usageAcc.outputTokens;
      if (total > this.cfg.maxTokensPerProduct) {
        throw new Error(
          `max-tokens-per-product exceeded (${total} > ${this.cfg.maxTokensPerProduct})`,
        );
      }

      if (res.stop_reason === "pause_turn") {
        // Продолжение long-running server-tool research: контент как есть.
        messages.push({ role: "assistant", content: res.content });
        continue;
      }

      const text = (res.content ?? [])
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text as string)
        .join("\n")
        .trim();
      if (res.stop_reason === "max_tokens" && !text.endsWith("}")) {
        throw new Error("reply truncated by max_tokens");
      }
      return { text };
    }
    throw new Error(`maxTurns (${this.cfg.maxTurns}) exceeded without final reply`);
  }
}

/** Достаёт БЕЗОПАСНЫЙ короткий код ошибки из body (без свободного текста). */
function safeErrorCode(bodyText: string): string | null {
  try {
    const parsed = JSON.parse(bodyText) as { error?: { type?: string; message?: string } };
    const t = parsed.error?.type;
    const m = parsed.error?.message;
    if (t && m) return `${t}: ${m.slice(0, 160)}`;
    return t ?? null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
