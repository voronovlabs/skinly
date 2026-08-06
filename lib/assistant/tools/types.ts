import type { Session } from "@/lib/auth/session";
import type { SkinProfileDTO } from "@/lib/api/mappers";
import type { AssistantLocale } from "../types";
import type { AssistantTimer } from "../timing";

/**
 * Типы Tool Registry (Assistant PR-4). ⚠️ SERVER-ONLY по использованию:
 * контекст содержит Session, реализации tools ходят в Prisma. Из client-safe
 * barrel (lib/assistant/index.ts) НЕ реэкспортируется.
 *
 * Принцип: tool — тонкий адаптер над существующими repositories/services.
 * Tool НЕ дублирует engine/ranking, НЕ зовёт LLM, НЕ знает об orchestrator
 * и НЕ принимает userId/anonymousId из input — subject приходит только
 * в context.session из backend-auth.
 */

export interface AssistantToolContext {
  /** Из bearer/cookie-auth backend'а. НИКОГДА не из input модели. */
  session: Session;
  /**
   * Профиль guest'а из body запроса (мобильный MMKV-профиль, wire-формат
   * SkinProfileDTO). Для session.type==="user" игнорируется — профиль
   * читается из BeautyProfile repository.
   */
  guestProfile: SkinProfileDTO | null;
  locale: AssistantLocale;
  signal?: AbortSignal;
  timer?: AssistantTimer;
}

/* ─────────── Outcome ─────────── */

export type AssistantToolErrorCode =
  | "not_found"
  | "unauthorized"
  | "invalid_input"
  | "profile_required"
  | "no_ingredients"
  | "unavailable"
  | "aborted";

/**
 * Результат tool'а. `error.message` безопасен для передачи модели:
 * без SQL/stack traces/ПДн/внутренних id пользователя.
 */
export type AssistantToolOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: AssistantToolErrorCode; message: string } };

export function toolOk<T>(data: T): AssistantToolOutcome<T> {
  return { ok: true, data };
}

export function toolError<T = never>(
  code: AssistantToolErrorCode,
  message: string,
): AssistantToolOutcome<T> {
  return { ok: false, error: { code, message } };
}

/* ─────────── Definition ─────────── */

/**
 * Типизированное определение tool'а.
 * inputSchema — JSON Schema (object, additionalProperties:false), структурно
 * совместимая с GatewayToolDefinition.inputSchema; на неё НЕ полагаемся как
 * на валидацию — validateInput выполняется кодом на каждом вызове.
 */
export interface AssistantToolDefinition<Input, Output> {
  /** Стабильное snake_case имя (идёт в модель и в трейсы). */
  readonly name: string;
  /** Компактное описание для модели (en). */
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly guestAllowed: boolean;
  /** Бросает AssistantToolInputError при невалидном input. */
  validateInput(input: unknown): Input;
  execute(
    context: AssistantToolContext,
    input: Input,
  ): Promise<AssistantToolOutcome<Output>>;
}

/**
 * Стёртая форма для хранения в реестре (generic-вариантность не позволяет
 * складывать AssistantToolDefinition<In,Out> в массив без стирания).
 * Инвариант безопасности: registry ВСЕГДА прогоняет input через
 * validateInput того же tool'а перед execute.
 */
export interface RegisteredAssistantTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly guestAllowed: boolean;
  validateInput(input: unknown): unknown;
  execute(
    context: AssistantToolContext,
    input: unknown,
  ): Promise<AssistantToolOutcome<unknown>>;
}

/** Обёртка типизированного определения в реестровую форму. */
export function defineAssistantTool<Input, Output>(
  def: AssistantToolDefinition<Input, Output>,
): RegisteredAssistantTool {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    guestAllowed: def.guestAllowed,
    validateInput: (input) => def.validateInput(input),
    execute: (context, input) => def.execute(context, input as Input),
  };
}
