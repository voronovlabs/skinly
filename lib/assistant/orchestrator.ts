import type { Session } from "@/lib/auth/session";
import type { SkinProfileDTO } from "@/lib/api/mappers";
import { findConversationForSubject, findMessageForSubject, type ConversationSubject } from "@/lib/db/repositories/conversation";
import type {
  AssistantChatContext,
  AssistantLocale,
  AssistantMessageBlock,
  AssistantStreamEvent,
  AssistantUsage,
} from "./types";
import { TEXT_DELTA_CHUNK_CHARS, assistantDailyMessageLimit } from "./config";
import { beginGeneration, finishGeneration, generationUsage } from "./accounting";
import { completeAssistantModel, streamAssistantModel } from "./gateway";
import { createAssistantTimer } from "./timing";
import { preGuardAssistantMessage } from "./guard/pre";
import { postGuardAssistantResponse } from "./guard/post";
import {
  classifyAssistantMessage,
  type ClassifierCompleteFn,
} from "./intents";
import { buildAssistantMessages } from "./prompts/build";
import { ASSISTANT_PROMPT_VERSION } from "./prompts/system";
import { getSafetyTemplate } from "./prompts/safety";
import { runAssistantPrefetch, PrefetchAbortedError } from "./prefetch";
import { runToolLoop, type ModelStreamFn } from "./tool-loop";
import {
  findReplayForClientMessage,
  persistAssistantMessage,
  persistUserMessage,
  parseStoredBlocks,
} from "./persist";
import { buildAssistantContext } from "./context";
import { isAssistantGatewayError } from "./gateway-types";
import type { AssistantToolContext } from "./tools/types";

/**
 * Orchestrator (Assistant PR-6). ⚠️ SERVER-ONLY, транспорт-агностичен:
 * никаких HTTP/Response/SSE — только AsyncGenerator<AssistantStreamEvent>.
 * Сериализацию в SSE сделает API route (PR-7).
 *
 * Поток: ownership+idempotency → pre-guard → atomic daily reservation →
 * classification → persist(user) →
 * prefetch → context → tool-loop (буферизованный) → post-guard (+1 regen →
 * fallback) → persist(assistant) → события.
 *
 * БЕЗОПАСНЫЙ РЕЖИМ СТРИМИНГА (единый для всех risk): текст модели полностью
 * буферизуется; до post-guard наружу идут только tool_status. text_delta
 * эмитятся чанками уже ПРОВЕРЕННОГО текста. Speculative streaming — не в MVP.
 *
 * Route проверяет burst/daily limit для раннего HTTP 429. Здесь до первого
 * LLM-вызова атомарно резервируется попытка: это закрывает гонки и повторные
 * запросы после ошибки. Суточный журнал не зависит от удаления диалогов.
 */

export interface RunAssistantInput {
  /** Internal only. Never accepted from the mobile request body. */
  generationId?: string;
  session: Session;
  conversationId: string;
  clientMessageId: string;
  text: string;
  locale: AssistantLocale;
  context?: AssistantChatContext;
  guestProfile?: SkinProfileDTO | null;
  signal?: AbortSignal;
}

/** DI для smoke-тестов (offline, без live LLM). */
export interface RunAssistantDeps {
  streamFn?: ModelStreamFn;
  classifierFn?: ClassifierCompleteFn;
}

export type AssistantOrchestratorErrorCode =
  | "conversation_not_found"
  | "invalid_input"
  | "aborted"
  | "model_unavailable"
  | "persistence_failed"
  /** Суточная quota исчерпана в точке записи (гонка на границе лимита;
   * обычный путь отдаёт HTTP 429 в route ДО стрима). */
  | "daily_limit"
  | "internal_error";

export class AssistantOrchestratorError extends Error {
  readonly code: AssistantOrchestratorErrorCode;
  /** Server-side only; наружу не сериализуется. */
  readonly cause?: unknown;
  constructor(code: AssistantOrchestratorErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = "AssistantOrchestratorError";
    this.code = code;
    this.cause = cause;
  }
}

/* ─────────── Fallback-тексты (post-guard fail) ─────────── */

const FALLBACK_TEXT: Record<AssistantLocale, { base: string; r2: string }> = {
  ru: {
    base: "Я не смог корректно проверить ответ по данным Skinly. Попробуйте задать вопрос ещё раз или откройте карточку продукта.",
    r2: "Я не смог корректно проверить ответ по данным Skinly. С вопросами о лечении и выраженных реакциях лучше обратиться к дерматологу; по косметической части — попробуйте задать вопрос ещё раз.",
  },
  en: {
    base: "I couldn't properly verify this answer against Skinly's data. Please try asking again or open the product card.",
    r2: "I couldn't properly verify this answer against Skinly's data. For treatment questions and strong reactions please see a dermatologist; for the cosmetic side, try asking again.",
  },
};

/** Отказ persist user-сообщения → доменная ошибка (без ПДн в логе). */
function userPersistFailure(
  saved: Extract<Awaited<ReturnType<typeof persistUserMessage>>, { ok: false }>,
): AssistantOrchestratorError {
  if (saved.reason === "daily_limit") {
    // Гонка на границе лимита: сообщение НЕ сохранено, модель не вызвана.
    console.warn(
      `[assistant-limit] kind=daily used=${saved.used} limit=${saved.limit}`,
    );
    return new AssistantOrchestratorError(
      "daily_limit",
      "[assistant] daily message limit reached at persist",
    );
  }
  return new AssistantOrchestratorError(
    "persistence_failed",
    "[assistant] user message not persisted",
  );
}

function subjectFromSession(session: Session): ConversationSubject {
  return session.type === "user"
    ? { type: "user", userId: session.userId }
    : { type: "guest", anonymousId: session.guestId };
}

function* chunkText(text: string): Generator<string> {
  for (let i = 0; i < text.length; i += TEXT_DELTA_CHUNK_CHARS) {
    yield text.slice(i, i + TEXT_DELTA_CHUNK_CHARS);
  }
}

/** Эмит сохранённого сообщения (replay и обычный путь идентичны). */
function* emitStoredMessage(
  messageId: string,
  blocks: AssistantMessageBlock[],
  usage?: AssistantUsage,
): Generator<AssistantStreamEvent> {
  yield { type: "message_start", messageId };
  for (const b of blocks) {
    if (b.type === "product_card" || b.type === "confirm_fact") {
      yield { type: "card", block: b };
    }
  }
  for (const b of blocks) {
    if (b.type === "text") {
      for (const delta of chunkText(b.text)) yield { type: "text_delta", delta };
    }
  }
  for (const b of blocks) {
    if (b.type === "actions") yield { type: "suggest", block: b };
  }
  yield { type: "message_end", messageId, usage };
}

/* ─────────── Structural confirm_fact blocks (PR-8) ─────────── */

/**
 * Карточки подтверждения фактов — ТОЛЬКО из успешных save_user_preference
 * в tool trace (LLM не может придумать factId). Dedup по factId.
 */
function buildConfirmFactBlocks(
  toolTrace: Array<{ name: string; ok: boolean; data?: unknown }>,
): Array<Extract<AssistantMessageBlock, { type: "confirm_fact" }>> {
  const seen = new Set<string>();
  const out: Array<Extract<AssistantMessageBlock, { type: "confirm_fact" }>> = [];
  for (const t of toolTrace) {
    if (t.name !== "save_user_preference" || !t.ok || !t.data) continue;
    const d = t.data as { factId?: unknown; label?: unknown };
    if (typeof d.factId !== "string" || typeof d.label !== "string") continue;
    if (seen.has(d.factId)) continue;
    seen.add(d.factId);
    out.push({ type: "confirm_fact", factId: d.factId, label: d.label });
  }
  return out;
}

/** allergy-факт (avoid_inci:*) → предложить открыть профиль (без мутаций). */
function savedAllergyFact(
  toolTrace: Array<{ name: string; ok: boolean; data?: unknown }>,
): boolean {
  return toolTrace.some((t) => {
    if (t.name !== "save_user_preference" || !t.ok || !t.data) return false;
    const d = t.data as { kind?: unknown };
    return d.kind === "allergy";
  });
}

/* ─────────── Structural product cards из tool trace ───────────
 * Карточки строятся ТОЛЬКО из structured tool-результатов (настоящие
 * productId из каталога) — никогда из текста LLM. Правила:
 *   get_product        → карточка продукта;
 *   compare_products   → карточки items (+score/verdict engine);
 *   get_recommendations→ карточки items с ненулевым productId;
 *   search_products    → карточка ТОЛЬКО если продукт реально рассматривался
 *                        как кандидат: для него есть успешный
 *                        get_compatibility (join по product.id).
 */

const MAX_TRACE_CARDS = 4;

type ProductCardBlockT = Extract<AssistantMessageBlock, { type: "product_card" }>;

function traceCard(args: Record<string, unknown>): ProductCardBlockT | null {
  if (typeof args.id !== "string" || !args.id.trim()) return null;
  if (typeof args.name !== "string" || !args.name.trim()) return null;
  const card: ProductCardBlockT = {
    type: "product_card",
    productId: args.id,
    barcode: typeof args.barcode === "string" ? args.barcode : null,
    name: args.name,
    brand: typeof args.brand === "string" ? args.brand : null,
    imageUrl: typeof args.imageUrl === "string" ? args.imageUrl : null,
  };
  if (typeof args.score === "number" && typeof args.verdict === "string") {
    card.compatibility = { score: args.score, verdict: args.verdict };
  }
  return card;
}

export function buildTraceCards(
  toolTrace: Array<{ name: string; ok: boolean; data?: unknown }>,
): ProductCardBlockT[] {
  const out: ProductCardBlockT[] = [];
  // Успешные compatibility-оценки: product.id → {score, verdict}.
  const compatById = new Map<string, { score: number; verdict: string }>();
  for (const t of toolTrace) {
    if (t.name !== "get_compatibility" || !t.ok || !t.data) continue;
    const d = t.data as {
      product?: { id?: unknown };
      score?: unknown;
      verdict?: unknown;
    };
    if (
      typeof d.product?.id === "string" &&
      typeof d.score === "number" &&
      typeof d.verdict === "string"
    ) {
      compatById.set(d.product.id, { score: d.score, verdict: d.verdict });
    }
  }

  for (const t of toolTrace) {
    if (!t.ok || !t.data) continue;
    if (t.name === "get_product") {
      const d = t.data as Record<string, unknown>;
      const compat = typeof d.id === "string" ? compatById.get(d.id) : undefined;
      const card = traceCard({ ...d, ...compat });
      if (card) out.push(card);
    } else if (t.name === "compare_products") {
      const items = (t.data as { items?: unknown }).items;
      if (!Array.isArray(items)) continue;
      for (const item of items as Array<Record<string, unknown>>) {
        const card = traceCard(item);
        if (card) out.push(card);
      }
    } else if (t.name === "get_recommendations") {
      const items = (t.data as { items?: unknown }).items;
      if (!Array.isArray(items)) continue;
      for (const item of items as Array<Record<string, unknown>>) {
        const card = traceCard({
          id: item.productId,
          name: item.name,
          brand: item.brand,
          barcode: item.barcode,
          imageUrl: item.imageUrl,
          score: item.compatibilityScore,
          verdict: undefined, // verdict сервис не отдаёт; score без verdict не пишем
        });
        if (card) out.push(card);
      }
    } else if (t.name === "search_products") {
      const items = (t.data as { items?: unknown }).items;
      if (!Array.isArray(items)) continue;
      for (const item of items as Array<Record<string, unknown>>) {
        // Только реально проверенные кандидаты (есть engine-оценка).
        const compat =
          typeof item.id === "string" ? compatById.get(item.id) : undefined;
        if (!compat) continue;
        const card = traceCard({ ...item, ...compat });
        if (card) out.push(card);
      }
    }
  }
  return out;
}

/** prefetch-карточки первыми; dedupe по productId; общий cap. */
export function mergeProductCards(
  prefetchCards: AssistantMessageBlock[],
  traceCards: ProductCardBlockT[],
): AssistantMessageBlock[] {
  const seen = new Set<string>();
  const out: AssistantMessageBlock[] = [];
  for (const c of [...prefetchCards, ...traceCards]) {
    if (c.type !== "product_card") {
      out.push(c);
      continue;
    }
    if (seen.has(c.productId)) continue;
    if (seen.size >= MAX_TRACE_CARDS) continue;
    seen.add(c.productId);
    out.push(c);
  }
  return out;
}

/* ─────────── Structural actions ─────────── */

function buildActionsBlock(
  cards: AssistantMessageBlock[],
  toolTrace: Array<{ name: string; ok: boolean }>,
): AssistantMessageBlock | null {
  const productCards = cards.filter(
    (c): c is Extract<AssistantMessageBlock, { type: "product_card" }> =>
      c.type === "product_card",
  );
  const actions: Extract<AssistantMessageBlock, { type: "actions" }>["actions"] = [];
  for (const c of productCards.slice(0, 3)) {
    actions.push({ kind: "open_product", productId: c.productId });
  }
  if (productCards.length >= 2) {
    actions.push({
      kind: "compare",
      productIds: productCards.slice(0, 3).map((c) => c.productId),
    });
  }
  if (toolTrace.some((t) => t.name === "get_user_profile" && !t.ok)) {
    actions.push({ kind: "open_profile" });
  }
  if (toolTrace.some((t) => t.name === "get_product" && !t.ok)) {
    actions.push({ kind: "open_scanner" });
  }
  return actions.length ? { type: "actions", actions } : null;
}

/* ─────────── Main ─────────── */

export async function* runAssistant(
  input: RunAssistantInput,
  deps: RunAssistantDeps = {},
): AsyncGenerator<AssistantStreamEvent> {
  const subject = subjectFromSession(input.session);
  const replay = await findReplayForClientMessage(input.conversationId, input.clientMessageId, subject);
  if (replay.kind === "complete") {
    yield* emitStoredMessage(replay.assistantMessage.id, replay.blocks, replay.assistantMessage.usage as AssistantUsage | undefined);
    return;
  }
  if (preGuardAssistantMessage(input.text).action === "reject") throw new AssistantOrchestratorError("invalid_input", "[assistant] rejected before reservation");
  const ticket = await beginGeneration({ subject, conversationId: input.conversationId, clientMessageId: input.clientMessageId, limit: assistantDailyMessageLimit() });
  if (ticket.kind === "daily_limit") throw new AssistantOrchestratorError("daily_limit", "[assistant] daily attempt limit reached");
  if (ticket.kind === "not_found") throw new AssistantOrchestratorError("conversation_not_found", "[assistant] conversation not found");
  if (ticket.kind === "busy") throw new AssistantOrchestratorError("model_unavailable", "[assistant] conversation already generating");
  if (ticket.kind === "replay") {
    const message = await findMessageForSubject(ticket.messageId, subject);
    if (!message) throw new AssistantOrchestratorError("conversation_not_found", "[assistant] replay not found");
    yield* emitStoredMessage(message.id, parseStoredBlocks(message.content), message.usage as AssistantUsage | undefined);
    return;
  }
  const controller = new AbortController();
  const externalAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  input.signal?.addEventListener("abort", externalAbort, { once: true });
  const deadline = setTimeout(() => controller.abort(), 240_000);
  const tracked: RunAssistantDeps = {
    ...deps,
    classifierFn: deps.classifierFn ?? (request => completeAssistantModel({ ...request, generationId: ticket.id, signal: request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal })),
    streamFn: deps.streamFn ?? ((request, meta) => streamAssistantModel({ ...request, generationId: ticket.id, signal: controller.signal }, meta)),
  };
  try {
    for await (const ev of runAssistantReserved({ ...input, signal: controller.signal, generationId: ticket.id }, tracked)) {
      if (ev.type === "message_start") await finishGeneration(ticket.id, ev.messageId);
      yield ev;
    }
  } finally {
    clearTimeout(deadline);
    controller.abort();
    input.signal?.removeEventListener("abort", externalAbort);
    await finishGeneration(ticket.id);
  }
}

async function* runAssistantReserved(
  input: RunAssistantInput,
  deps: RunAssistantDeps = {},
): AsyncGenerator<AssistantStreamEvent> {
  const timer = createAssistantTimer();
  const t0 = performance.now();
  const subject = subjectFromSession(input.session);
  const guestProfile = input.session.type === "guest" ? (input.guestProfile ?? null) : null;

  // ── Ownership (repository-scoped) ──
  const conversation = await findConversationForSubject(input.conversationId, subject);
  if (!conversation) {
    throw new AssistantOrchestratorError(
      "conversation_not_found",
      "[assistant] conversation not found for subject",
    );
  }

  // ── Idempotency / replay ──
  const replay = await timer.time("persist", () =>
    findReplayForClientMessage(input.conversationId, input.clientMessageId, subject),
  );
  if (replay.kind === "complete") {
    yield* emitStoredMessage(replay.assistantMessage.id, replay.blocks);
    return;
  }
  const userMessageExists = replay.kind === "user_only";

  // ── Pre-guard (до записи и до LLM) ──
  const pre = timer.timeSync("guard", () => preGuardAssistantMessage(input.text));
  if (pre.action === "reject") {
    throw new AssistantOrchestratorError("invalid_input", "[assistant] message rejected by pre-guard");
  }

  // ── R3/X: фиксированный шаблон, без classifier и main model ──
  if (pre.action === "template") {
    const templateText = getSafetyTemplate(pre.templateKey, input.locale);
    if (!userMessageExists) {
      const saved = await persistUserMessage({
        conversationId: input.conversationId,
        subject,
        text: input.text.trim(),
        clientMessageId: input.clientMessageId,
        intent: "unknown",
        risk: pre.risk,
      });
      if (!saved.ok) {
        throw userPersistFailure(saved);
      }
    }
    const blocks: AssistantMessageBlock[] = [{ type: "text", text: templateText }];
    const saved = await persistAssistantMessage({
      conversationId: input.conversationId,
      subject,
      blocks,
      intent: "unknown",
      risk: pre.risk,
      model: null,
      // Версию промта сохраняем и для шаблонов — единообразная атрибуция.
      promptVersion: ASSISTANT_PROMPT_VERSION,
      latencyMs: Math.round(performance.now() - t0),
    });
    if (!saved) {
      throw new AssistantOrchestratorError("persistence_failed", "[assistant] template not persisted");
    }
    yield* emitStoredMessage(saved.id, blocks);
    return;
  }

  const text = pre.sanitizedText;

  try {
    // ── Classification ──
    const classification = await timer.time("intent", () =>
      classifyAssistantMessage(
        { text, context: input.context, forcedRisk: pre.forcedRisk },
        deps.classifierFn,
      ),
    );

    // ── Persist user message (модель ещё не звали) ──
    if (!userMessageExists) {
      const saved = await timer.time("persist", () =>
        persistUserMessage({
          conversationId: input.conversationId,
          subject,
          text,
          clientMessageId: input.clientMessageId,
          intent: classification.intent,
          risk: classification.risk,
        }),
      );
      if (!saved.ok) {
        throw userPersistFailure(saved);
      }
    }

    // ── Prefetch ──
    const toolCtx: AssistantToolContext = {
      session: input.session,
      guestProfile,
      locale: input.locale,
      signal: input.signal,
      timer,
    };
    const prefetch = await timer.time("prefetch", () =>
      runAssistantPrefetch(classification.intent, input.context, toolCtx, text),
    );
    for (const t of prefetch.toolTrace) {
      yield { type: "tool_status", tool: t.name, status: t.ok ? "done" : "error" };
    }

    // ── Context + prompt ──
    const builtContext = await timer.time("context", () =>
      buildAssistantContext({
        session: input.session,
        subject,
        conversationId: input.conversationId,
        locale: input.locale,
        guestProfile,
        currentText: text,
      }),
    );
    const promptToolResults = [
      ...prefetch.promptToolResults,
      ...(builtContext.memoryToolResult ? [builtContext.memoryToolResult] : []),
    ];
    const messages = buildAssistantMessages({
      locale: input.locale,
      intent: classification.intent,
      risk: classification.risk,
      userText: text,
      context: input.context,
      profile: builtContext.profile,
      toolResults: promptToolResults,
      history: builtContext.history,
    });

    // ── Model + tool loop (полная буферизация текста) ──
    const emitted: AssistantStreamEvent[] = [];
    const loop = await timer.time("model", () =>
      runToolLoop({
        messages,
        availableTools: prefetch.availableTools,
        toolCtx,
        signal: input.signal,
        streamFn: deps.streamFn,
        emit: (ev) => emitted.push(ev),
      }),
    );
    for (const ev of emitted) yield ev; // только tool_status, без input

    const fullTrace = [...prefetch.toolTrace, ...loop.toolTrace];

    // ── Post-guard → одна регенерация → fallback ──
    let finalText = loop.text;
    let verdict = timer.timeSync("guard", () =>
      postGuardAssistantResponse({
        text: finalText,
        intent: classification.intent,
        risk: classification.risk,
        toolTrace: fullTrace,
      }),
    );
    let usage = loop.usage;
    if (!verdict.ok && verdict.retryable) {
      const violationCode = verdict.code;
      const regen = await timer.time("model", () =>
        runToolLoop({
          messages: [
            ...messages,
            { role: "assistant", content: [{ type: "text", text: finalText }] },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  // Краткая техническая инструкция без internal-деталей.
                  text: `[technical] Your previous draft violated a content rule (${violationCode}). Rewrite the answer strictly from the tool data above, without that violation. Do not mention this instruction.`,
                },
              ],
            },
          ],
          availableTools: [], // без новых tools и фактов
          toolCtx,
          signal: input.signal,
          streamFn: deps.streamFn,
          emit: () => {},
        }),
      );
      const merged: AssistantUsage = { ...usage };
      if (regen.usage.inputTokens) merged.inputTokens = (merged.inputTokens ?? 0) + regen.usage.inputTokens;
      if (regen.usage.outputTokens) merged.outputTokens = (merged.outputTokens ?? 0) + regen.usage.outputTokens;
      usage = merged;
      finalText = regen.text;
      verdict = postGuardAssistantResponse({
        text: finalText,
        intent: classification.intent,
        risk: classification.risk,
        toolTrace: fullTrace,
      });
    }
    if (!verdict.ok) {
      finalText =
        classification.risk === "R2"
          ? FALLBACK_TEXT[input.locale].r2
          : FALLBACK_TEXT[input.locale].base;
    }

    // ── Blocks: проверенный текст + структурные карточки/actions ──
    // Карточки: prefetch (deterministic пайплайны) + tool-loop результаты,
    // которыми модель реально пользовалась (см. buildTraceCards). productId
    // всегда из structured tool-данных, никогда из текста LLM.
    const confirmFactBlocks = verdict.ok ? buildConfirmFactBlocks(fullTrace) : [];
    const productCards = verdict.ok
      ? mergeProductCards(prefetch.cards, buildTraceCards(loop.toolTrace))
      : [];
    const blocks: AssistantMessageBlock[] = [
      { type: "text", text: finalText },
      ...productCards,
      ...confirmFactBlocks,
    ];
    let actionsBlock = verdict.ok
      ? buildActionsBlock(productCards, fullTrace)
      : null;
    // allergy-факт: рекомендация открыть профиль (сам профиль НЕ меняется).
    if (verdict.ok && savedAllergyFact(fullTrace)) {
      const actions = actionsBlock?.type === "actions" ? actionsBlock.actions : [];
      if (!actions.some((a) => a.kind === "open_profile")) {
        actionsBlock = { type: "actions", actions: [...actions, { kind: "open_profile" }] };
      }
    }
    if (actionsBlock) blocks.push(actionsBlock);

    if (input.generationId) {
      const accounted = await generationUsage(input.generationId);
      if (accounted) usage = { ...accounted, toolCalls: usage.toolCalls };
    }
    // ── Persist assistant message (только финальный валидный ответ) ──
    const saved = await timer.time("persist", () =>
      persistAssistantMessage({
        conversationId: input.conversationId,
        subject,
        blocks,
        intent: classification.intent,
        risk: classification.risk,
        model: loop.model,
        promptVersion: ASSISTANT_PROMPT_VERSION,
        usage,
        latencyMs: Math.round(performance.now() - t0),
      }),
    );
    if (!saved) {
      throw new AssistantOrchestratorError("persistence_failed", "[assistant] assistant message not persisted");
    }

    yield* emitStoredMessage(saved.id, blocks, usage);
    if (timer.enabled) {
      timer.note(`intent=${classification.intent} risk=${classification.risk} guard=${verdict.ok ? "ok" : "fallback"}`);
      timer.flush("orchestrator");
    }
  } catch (e) {
    throw normalizeError(e, input.signal);
  }
}

function normalizeError(e: unknown, signal?: AbortSignal): AssistantOrchestratorError {
  if (e instanceof AssistantOrchestratorError) return e;
  if (e instanceof PrefetchAbortedError) {
    return new AssistantOrchestratorError("aborted", "[assistant] aborted during prefetch", e);
  }
  if (e instanceof Error && e.name === "AbortError") {
    return new AssistantOrchestratorError("aborted", "[assistant] aborted", e);
  }
  if (isAssistantGatewayError(e)) {
    if (e.code === "aborted") {
      return new AssistantOrchestratorError("aborted", "[assistant] aborted by client", e);
    }
    // model недоступна ПОСЛЕ сохранения user message — сообщение остаётся.
    return new AssistantOrchestratorError(
      "model_unavailable",
      `[assistant] model call failed (${e.code})`,
      e,
    );
  }
  if (signal?.aborted) {
    return new AssistantOrchestratorError("aborted", "[assistant] aborted", e);
  }
  return new AssistantOrchestratorError("internal_error", "[assistant] unexpected failure", e);
}
