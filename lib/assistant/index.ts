/**
 * Assistant domain — CLIENT-SAFE barrel (Assistant PR-2).
 *
 * Отсюда можно импортировать из любого кода (client components, будущие
 * mobile-зеркала типов): только чистые типы и pure-константы.
 *
 * НЕ реэкспортируются (server-only по использованию; импортить напрямую из
 * серверного кода — паттерн lib/compatibility/resolve-compatibility.ts):
 *   - ./rate-limit   (in-memory состояние процесса)
 *   - ./timing       (env-флаг + console)
 *   - @/lib/flags    (env)
 *   - env-функции из ./config (userRateLimitPerHour, providerCredentials …)
 *   - ./gateway, ./gateway-types, ./gateway-adapters/* (PR-3)
 *   - ./tools/* — Tool Registry и реализации (PR-4)
 *   - будущие orchestrator / persist.
 */

export type {
  AssistantLocale,
  AssistantIntent,
  AssistantRiskLevel,
  AssistantScreen,
  AssistantChatContext,
  AssistantTextBlock,
  AssistantProductCardBlock,
  AssistantAction,
  AssistantActionsBlock,
  AssistantConfirmFactBlock,
  AssistantMessageBlock,
  AssistantUsage,
  AssistantErrorCode,
  AssistantStreamError,
  AssistantToolStatus,
  AssistantStreamEvent,
} from "./types";

export { ASSISTANT_INTENTS, ASSISTANT_RISK_LEVELS } from "./types";

export {
  MAX_MESSAGE_LENGTH,
  MAX_CONTEXT_MESSAGES,
  MAX_COMPARE_PRODUCTS,
  MAX_TOOL_ROUNDS,
  RATE_LIMIT_WINDOW_MS,
  DEFAULT_USER_RATE_LIMIT_PER_HOUR,
  DEFAULT_GUEST_RATE_LIMIT_PER_HOUR,
  CLASSIFIER_TIMEOUT_MS,
  MODEL_FIRST_TOKEN_TIMEOUT_MS,
  MODEL_TOTAL_TIMEOUT_MS,
  TOOL_TIMEOUT_MS,
} from "./config";
