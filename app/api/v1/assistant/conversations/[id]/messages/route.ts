import { getSessionFromAuthorizationHeader } from "@/lib/auth/bearer";
import { isAssistantEnabled } from "@/lib/flags";
import {
  findConversationForSubject,
  findMessageByClientMessageId,
} from "@/lib/db/repositories/conversation";
import {
  apiError,
  apiPreflight,
  notFound,
  sseHeaders,
  unauthorized,
  validation,
} from "@/lib/api/respond";
import type { SkinProfileDTO } from "@/lib/api/mappers";
import {
  MAX_COMPARE_PRODUCTS,
  MAX_MESSAGE_LENGTH,
} from "@/lib/assistant/config";
import { checkAssistantRateLimit } from "@/lib/assistant/rate-limit";
import { findReplayForClientMessage } from "@/lib/assistant/persist";
import {
  getAssistantDailyQuota,
  logAssistantDailyLimitHit,
} from "@/lib/assistant/daily-quota";
import {
  runAssistant,
  type RunAssistantDeps,
  type RunAssistantInput,
} from "@/lib/assistant/orchestrator";
import type {
  AssistantChatContext,
  AssistantScreen,
} from "@/lib/assistant/types";
import { AssistantGatewayError } from "@/lib/assistant/gateway-types";
import { assistantEventsToSseStream } from "../../../stream";
import { resolveLocale, subjectFromSession } from "../../../shared";

/**
 * POST /api/v1/assistant/conversations/:id/messages — главный streaming route
 * (Assistant PR-7). Route ТОЛЬКО валидирует и вызывает runAssistant():
 * classifier/tools/gateway/prompts напрямую не импортируются — вся
 * бизнес-логика в orchestrator (PR-6).
 *
 * Порядок (429/404/422 — ДО открытия SSE):
 *   flag → auth → ownership → validate body → replay-check (идемпотентный
 *   повтор НЕ расходует rate limit) → checkAssistantRateLimit → SSE stream.
 *
 * Conversation auto-create сознательно НЕТ: mobile сначала POST
 * /conversations, потом POST /messages (явный двухшаговый контракт).
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const SCREENS: ReadonlySet<string> = new Set([
  "product",
  "scan",
  "favorites",
  "dashboard",
  "catalog",
  "unknown",
]);

export function OPTIONS() {
  return apiPreflight();
}

interface ParsedBody {
  clientMessageId: string;
  text: string;
  locale: unknown;
  context?: AssistantChatContext;
  guestProfile: SkinProfileDTO | null;
}

function parseBody(raw: unknown): ParsedBody | { error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "body must be a JSON object" };
  }
  const b = raw as Record<string, unknown>;

  const clientMessageId =
    typeof b.clientMessageId === "string" ? b.clientMessageId.trim() : "";
  if (!clientMessageId || clientMessageId.length > 128) {
    return { error: "clientMessageId is required (1..128 chars)" };
  }
  const text = typeof b.text === "string" ? b.text : "";
  if (!text.trim() || text.length > MAX_MESSAGE_LENGTH) {
    return { error: `text is required (1..${MAX_MESSAGE_LENGTH} chars)` };
  }

  let context: AssistantChatContext | undefined;
  if (b.context !== undefined && b.context !== null) {
    if (typeof b.context !== "object" || Array.isArray(b.context)) {
      return { error: "context must be an object" };
    }
    const c = b.context as Record<string, unknown>;
    context = {};
    if (c.productId !== undefined) {
      if (typeof c.productId !== "string" || !c.productId.trim() || c.productId.length > 64) {
        return { error: "context.productId must be a short string" };
      }
      context.productId = c.productId.trim();
    }
    if (c.screen !== undefined) {
      if (typeof c.screen !== "string" || !SCREENS.has(c.screen)) {
        return { error: "context.screen is invalid" };
      }
      context.screen = c.screen as AssistantScreen;
    }
    if (c.compareProductIds !== undefined) {
      if (
        !Array.isArray(c.compareProductIds) ||
        c.compareProductIds.length > MAX_COMPARE_PRODUCTS ||
        !c.compareProductIds.every(
          (x) => typeof x === "string" && x.trim() && x.length <= 64,
        )
      ) {
        return { error: `context.compareProductIds must be ≤${MAX_COMPARE_PRODUCTS} short strings` };
      }
      const ids = (c.compareProductIds as string[]).map((x) => x.trim());
      if (new Set(ids).size !== ids.length) {
        return { error: "context.compareProductIds must be unique" };
      }
      context.compareProductIds = ids;
    }
  }

  // guestProfile: узкая структурная проверка; глубокая валидация — в tools.
  let guestProfile: SkinProfileDTO | null = null;
  if (b.guestProfile !== undefined && b.guestProfile !== null) {
    const p = b.guestProfile as Record<string, unknown>;
    if (typeof p !== "object" || Array.isArray(p)) {
      return { error: "guestProfile must be an object" };
    }
    const str = (v: unknown): string | null =>
      typeof v === "string" && v.trim() ? v.trim().slice(0, 32) : null;
    const arr = (v: unknown): string[] =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === "string").slice(0, 10)
        : [];
    guestProfile = {
      skinType: str(p.skinType),
      sensitivity: str(p.sensitivity),
      concerns: arr(p.concerns),
      avoidedList: arr(p.avoidedList),
      goal: str(p.goal),
      completion: typeof p.completion === "number" ? p.completion : 0,
    } as SkinProfileDTO;
  }

  return { clientMessageId, text, locale: b.locale, context, guestProfile };
}

/**
 * Server-only override модели ТОЛЬКО для offline-smoke (env, не HTTP-параметр;
 * в production игнорируется). Клиент переключать gateway не может.
 */
function smokeDeps(): RunAssistantDeps | undefined {
  if (process.env.NODE_ENV === "production") return undefined;
  const mode = process.env.ASSISTANT_SMOKE_MODEL;
  if (!mode) return undefined;
  const classifierFn: RunAssistantDeps["classifierFn"] = async () => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({ intent: "education", risk: "R0", confidence: 0.9 }),
      },
    ],
    usage: {},
    finishReason: "stop",
    provider: "anthropic",
    model: "smoke-small",
  });
  if (mode === "fail") {
    return {
      classifierFn,
      streamFn: async function* () {
        // Same module instance under the Node 20 offline tsx runner.
        throw new AssistantGatewayError({
          code: "provider_unavailable",
          message: "smoke: provider down",
          retryable: false,
        });
      },
    };
  }
  return {
    classifierFn,
    streamFn: async function* (_req, onMeta) {
      onMeta?.({ provider: "anthropic", model: "smoke-main", attempts: 1, fallbackUsed: false });
      if (mode === "slow") await new Promise((r) => setTimeout(r, 400));
      yield {
        type: "text_delta",
        delta:
          "Отвечаю по данным Skinly: откройте карточку продукта, чтобы посмотреть детали.",
      };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 10 } };
      yield { type: "finish", reason: "stop" };
    },
  };
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  // 1. Feature flag — до БД.
  if (!isAssistantEnabled()) {
    return apiError("server_error", "Assistant is disabled", 503);
  }
  // 2. Auth.
  const session = await getSessionFromAuthorizationHeader(req);
  if (!session) return unauthorized();
  const subject = subjectFromSession(session);
  const { id: conversationId } = await ctx.params;

  try {
    // 3. Ownership (чужой/несуществующий → 404 до стрима).
    const conversation = await findConversationForSubject(conversationId, subject);
    if (!conversation) return notFound("Conversation not found");

    // 4. Body.
    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return validation("Invalid JSON body");
    }
    const parsed = parseBody(rawBody);
    if ("error" in parsed) return validation(parsed.error);
    const locale = resolveLocale(parsed.locale, req.headers.get("accept-language"));

    // 5. Лимиты — ПОСЛЕ replay-check: идемпотентный повтор (тот же
    // clientMessageId) не расходует ни burst, ни daily quota.
    const replay = await findReplayForClientMessage(
      conversationId,
      parsed.clientMessageId,
      subject,
    );
    if (replay.kind !== "complete") {
      // 5a. Burst rate-limit (существующий, in-memory): защита от всплесков.
      const rate = checkAssistantRateLimit(subject);
      if (!rate.allowed) {
        return apiError("rate_limited", "Message limit reached", 429, {
          remaining: String(rate.remaining),
          resetAt: rate.resetAt.toISOString(),
        });
      }
      // 5b. Daily quota (DB, UTC-сутки, только user): cost-control. 21-й
      // запрос не сохраняется, не запускает orchestrator и не тратит токены.
      // Атомарная страховка от гонки на границе — в createUserMessage.
      if (session.type === "user") {
        const quota = await getAssistantDailyQuota(session.userId);
        if (quota.remaining <= 0) {
          logAssistantDailyLimitHit(quota);
          return apiError("rate_limited", "Daily assistant limit reached", 429, {
            kind: "daily",
            limit: String(quota.limit),
            used: String(quota.used),
            remaining: "0",
            resetAt: quota.resetAt.toISOString(),
          });
        }
      }
    }

    // 6. SSE stream. Дальше HTTP-статус зафиксирован; ошибки — event:error.
    const abort = new AbortController();
    req.signal?.addEventListener?.("abort", () => abort.abort(), { once: true });
    const input: RunAssistantInput = {
      session,
      conversationId,
      clientMessageId: parsed.clientMessageId,
      text: parsed.text,
      locale,
      context: parsed.context,
      // guestProfile только для guest; для user игнорируется (и orchestrator
      // дополнительно это гарантирует).
      guestProfile: session.type === "guest" ? parsed.guestProfile : null,
      signal: abort.signal,
    };
    const stream = assistantEventsToSseStream(runAssistant(input, smokeDeps()), {
      locale,
      onCancel: () => abort.abort(),
    });
    return new Response(stream, { status: 200, headers: sseHeaders() });
  } catch (e) {
    console.error("[api/v1/assistant/messages] POST failed:", e);
    return apiError("server_error", "Internal server error", 500);
  }
}
