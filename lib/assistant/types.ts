import type { AppLocale } from "@/lib/i18n";

/**
 * Базовые типы домена AI Assistant (Assistant PR-2).
 *
 * CLIENT-SAFE: только типы и словари-константы. Никакого Prisma, env, сети
 * или server-side логики. Модуль — фундамент для будущих PR (gateway,
 * orchestrator, API, mobile-зеркало); полный протокол здесь сознательно
 * НЕ описывается.
 *
 * Формат `AssistantMessageBlock[]` — это и есть содержимое
 * `AssistantMessage.content` (Json) из prisma/schema.prisma.
 */

/* ─────────── Locale ─────────── */

/**
 * Локаль ассистента = канонический AppLocale проекта ("ru" | "en",
 * lib/i18n.ts — client-safe). Отдельный alias, чтобы assistant-код не
 * зависел от cookie-констант i18n напрямую.
 */
export type AssistantLocale = AppLocale;

/* ─────────── Intent / Risk ─────────── */

/** Интенты MVP (implementation plan, Часть 7.2). */
export const ASSISTANT_INTENTS = [
  "product_fit",
  "product_explain",
  "product_usage",
  "product_allergens",
  "compare",
  "pick",
  "favorites",
  "history",
  "ingredient_info",
  "education",
  "routine",
  "memory",
  "combination",
  "unknown",
] as const;

export type AssistantIntent = (typeof ASSISTANT_INTENTS)[number];

/**
 * Уровень риска запроса (implementation plan / архдок §8.1):
 *   R0 обычный · R1 чувствительный косметический · R2 медицинская граница ·
 *   R3 экстренный · X вне домена / abuse.
 */
export const ASSISTANT_RISK_LEVELS = ["R0", "R1", "R2", "R3", "X"] as const;

export type AssistantRiskLevel = (typeof ASSISTANT_RISK_LEVELS)[number];

/* ─────────── Chat context ─────────── */

/** Экран приложения, из которого открыт чат. */
export type AssistantScreen =
  | "product"
  | "scan"
  | "favorites"
  | "dashboard"
  | "catalog"
  | "unknown";

/**
 * Контекст, который клиент передаёт вместе с сообщением.
 * Ограничения размеров (например, ≤ MAX_COMPARE_PRODUCTS) — в config.ts и
 * валидации API, не в типе.
 */
export interface AssistantChatContext {
  /** id | barcode активного продукта (резолвится как в products/[id]). */
  productId?: string;
  screen?: AssistantScreen;
  compareProductIds?: string[];
}

/* ─────────── Message content blocks ─────────── */

export interface AssistantTextBlock {
  type: "text";
  text: string;
}

/**
 * Карточка продукта в сообщении. Поля — подмножество mobile ProductDTO
 * (id/barcode/name/brand/imageUrl); полный ProductDTO сознательно не
 * используется, чтобы не тащить в assistant-домен тяжёлый тип каталога.
 */
export interface AssistantProductCardBlock {
  type: "product_card";
  productId: string;
  barcode?: string | null;
  name: string;
  brand?: string | null;
  imageUrl?: string | null;
  /** Снепшот engine-результата (score 0..100, verdict как в engine). */
  compatibility?: {
    score: number;
    verdict: string;
  };
}

export type AssistantAction =
  | { kind: "open_product"; productId: string }
  | { kind: "compare"; productIds: string[] }
  | { kind: "add_favorite"; productId: string }
  | { kind: "open_scanner" }
  | { kind: "open_profile" };

export interface AssistantActionsBlock {
  type: "actions";
  actions: AssistantAction[];
}

/** Подтверждение сохранения факта (AssistantFact.confirmed=false → UI). */
export interface AssistantConfirmFactBlock {
  type: "confirm_fact";
  factId: string;
  /** Человекочитаемое описание факта («Не любите плотные текстуры»). */
  label: string;
}

export type AssistantMessageBlock =
  | AssistantTextBlock
  | AssistantProductCardBlock
  | AssistantActionsBlock
  | AssistantConfirmFactBlock;

/* ─────────── Usage ─────────── */

/** Компактный usage-снепшот (пишется в AssistantMessage.usage). */
export interface AssistantUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  cacheWrite12hInputTokens?: number;
  reasoningTokens?: number;
  /** Calls whose usage was not returned (e.g. interrupted transport). */
  unknownUsageCalls?: number;
  toolCalls?: number;
  /** Оценка, не факт: не все вендоры отдают стоимость. */
  estimatedCostUsd?: number;
}

/* ─────────── Errors ─────────── */

/**
 * ВНУТРЕННИЕ коды ошибок assistant-домена.
 *
 * Это НЕ ApiErrorCode из lib/api/respond.ts: API-слой (будущий PR routes)
 * маппит их в существующий envelope `{error:{code,message}}` примерно так:
 *   disabled          → server_error (503)
 *   invalid_input     → validation (422)
 *   rate_limited      → rate_limited (429)
 *   timeout / model_unavailable / tool_error / internal_error → server_error
 *   guard_rejected    → не ошибка API: превращается в безопасный ответ.
 * respond.ts в этом PR не меняется.
 */
export type AssistantErrorCode =
  | "disabled"
  | "invalid_input"
  | "rate_limited"
  /** Суточный cost-control лимит (отличается от burst rate_limited). */
  | "daily_limit"
  | "timeout"
  | "model_unavailable"
  | "tool_error"
  | "guard_rejected"
  | "internal_error";

export interface AssistantStreamError {
  code: AssistantErrorCode;
  message: string;
  /** Клиент может предложить retry (обрыв сети/таймаут — да, guard — нет). */
  retryable?: boolean;
}

/* ─────────── Tools (минимум для StreamEvent) ─────────── */

/** Статус выполнения tool'а в стриме. Полный Tool Registry — PR-4. */
export type AssistantToolStatus = "running" | "done" | "error";

/* ─────────── Stream events ─────────── */

/**
 * Доменные события генерации ответа. НЕ привязаны к SSE: сериализация
 * (event:/data:) появится в API-PR. Orchestrator (PR-6) будет отдавать
 * AsyncGenerator<AssistantStreamEvent>.
 */
export type AssistantStreamEvent =
  | { type: "message_start"; messageId: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_status"; tool: string; status: AssistantToolStatus }
  | { type: "card"; block: AssistantProductCardBlock | AssistantConfirmFactBlock }
  | { type: "suggest"; block: AssistantActionsBlock }
  | { type: "message_end"; messageId: string; usage?: AssistantUsage }
  | { type: "error"; error: AssistantStreamError };
