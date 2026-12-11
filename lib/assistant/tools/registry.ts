import type { GatewayToolDefinition } from "../gateway-types";
import {
  toolError,
  type AssistantToolContext,
  type AssistantToolOutcome,
  type RegisteredAssistantTool,
} from "./types";
import { AssistantToolInputError } from "./validation";
import { getUserProfileTool } from "./get-user-profile";
import { getProductTool } from "./get-product";
import { searchProductsTool } from "./search-products";
import { getProductIngredientsTool } from "./get-product-ingredients";
import { getCompatibilityTool } from "./get-compatibility";
import { compareProductsTool } from "./compare-products";
import { getFavoritesTool } from "./get-favorites";
import { getScanHistoryTool } from "./get-scan-history";
import { getRecommendationsTool } from "./get-recommendations";
import { saveUserPreferenceTool } from "./save-user-preference";

/**
 * Tool Registry (Assistant PR-4). ⚠️ SERVER-ONLY — из client-safe barrel
 * (lib/assistant/index.ts) НЕ реэкспортируется.
 *
 * Гарантии executeAssistantTool:
 *   - guest не может вызвать user-only tool (unauthorized ДО execute);
 *   - input ВСЕГДА проходит validateInput кодом;
 *   - AbortSignal проверяется до и после выполнения;
 *   - неожиданные исключения нормализуются в unavailable (без stack trace,
 *     SQL и ПДн в message);
 *   - время пишется в AssistantTimer (label `tool:<name>`), если он передан.
 *
 * Единственный импорт из gateway-слоя — транспортный тип GatewayToolDefinition
 * для конвертации схем (сами tools gateway не знают).
 */

/** Builder с защитой от дубликатов имён (экспортирован для smoke-теста). */
export function buildAssistantToolRegistry(
  tools: readonly RegisteredAssistantTool[],
): ReadonlyMap<string, RegisteredAssistantTool> {
  const map = new Map<string, RegisteredAssistantTool>();
  for (const tool of tools) {
    if (map.has(tool.name)) {
      throw new Error(`[assistant-tools] duplicate tool name: ${tool.name}`);
    }
    map.set(tool.name, tool);
  }
  return map;
}

/** Read-only tools MVP (PR-4). */
export const ASSISTANT_READ_TOOLS: readonly RegisteredAssistantTool[] = [
  getUserProfileTool,
  getProductTool,
  searchProductsTool,
  getProductIngredientsTool,
  getCompatibilityTool,
  compareProductsTool,
  getFavoritesTool,
  getScanHistoryTool,
  getRecommendationsTool,
];

/** Mutation tools (PR-8): ровно один — save_user_preference (confirmed=false). */
export const ASSISTANT_MUTATION_TOOLS: readonly RegisteredAssistantTool[] = [
  saveUserPreferenceTool,
];

export const ALL_ASSISTANT_TOOLS: readonly RegisteredAssistantTool[] = [
  ...ASSISTANT_READ_TOOLS,
  ...ASSISTANT_MUTATION_TOOLS,
];

const REGISTRY = buildAssistantToolRegistry(ALL_ASSISTANT_TOOLS);

export function getAssistantTool(name: string): RegisteredAssistantTool | null {
  return REGISTRY.get(name) ?? null;
}

/** Tools, доступные данной сессии (guest — только guestAllowed). */
export function listAssistantToolsForContext(
  context: AssistantToolContext,
): RegisteredAssistantTool[] {
  const isGuest = context.session.type === "guest";
  return ALL_ASSISTANT_TOOLS.filter((t) => !isGuest || t.guestAllowed);
}

/** Конвертация в транспортный формат gateway (для запроса к модели). */
export function toGatewayToolDefinitions(
  tools: readonly RegisteredAssistantTool[],
): GatewayToolDefinition[] {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
}

function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === "AbortError";
}

/** Безопасное выполнение tool по имени со всеми гарантиями registry. */
export async function executeAssistantTool(
  name: string,
  input: unknown,
  context: AssistantToolContext,
): Promise<AssistantToolOutcome<unknown>> {
  const tool = getAssistantTool(name);
  if (!tool) {
    return toolError("invalid_input", `Unknown tool "${name}".`);
  }
  if (context.session.type === "guest" && !tool.guestAllowed) {
    return toolError(
      "unauthorized",
      "This tool is available to signed-in users only.",
    );
  }
  if (context.signal?.aborted) {
    return toolError("aborted", "The request was cancelled.");
  }

  let parsed: unknown;
  try {
    parsed = tool.validateInput(input);
  } catch (e) {
    const message =
      e instanceof AssistantToolInputError
        ? e.message
        : "Invalid tool input.";
    return toolError("invalid_input", message);
  }

  const run = (): Promise<AssistantToolOutcome<unknown>> =>
    tool.execute(context, parsed);

  try {
    const outcome = context.timer
      ? await context.timer.time(`tool:${tool.name}`, run)
      : await run();
    if (context.signal?.aborted) {
      return toolError("aborted", "The request was cancelled.");
    }
    return outcome;
  } catch (e) {
    if (isAbortError(e) || context.signal?.aborted) {
      return toolError("aborted", "The request was cancelled.");
    }
    // Безопасный server-лог: имя tool'а и класс ошибки, без содержимого.
    console.error(
      `[assistant-tools] ${tool.name} failed:`,
      e instanceof Error ? e.name : typeof e,
    );
    return toolError(
      "unavailable",
      "The tool is temporarily unavailable. Answer honestly that the data could not be checked; do not guess.",
    );
  }
}
