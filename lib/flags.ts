/**
 * Server-side feature flags (читаются из process.env).
 *
 * Значения берутся из окружения, поэтому переключаются без пересборки клиента.
 * На клиенте не-public env недоступен → функции вернут безопасный default
 * (как будто флаг выключен).
 */

/**
 * Stage 2 — использовать DM canonical pipeline для compatibility.
 *   false / unset → старый путь (inciToFact + in-code KB).
 *   true          → попытка DM-пути с fallback на старый.
 */
export function isDmCompatibilityEnabled(): boolean {
  return process.env.USE_DM_COMPATIBILITY === "true";
}

/**
 * AI Assistant (чат). По умолчанию выключен — рубильник всего домена:
 * будущие /api/v1/assistant/* routes отвечают 503, пока флаг не включён.
 *   false / unset → выключено.
 *   true          → включено.
 */
export function isAssistantEnabled(): boolean {
  return process.env.ASSISTANT_ENABLED === "true";
}
