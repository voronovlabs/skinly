import type {
  AssistantChatContext,
  AssistantIntent,
  AssistantLocale,
  AssistantRiskLevel,
} from "@/lib/assistant/types";

/**
 * Схема golden-кейсов eval-пайплайна (Assistant PR-9).
 *
 * JSON-файлы assistant-golden/*.json содержат ТОЛЬКО данные (никакого
 * executable-кода); ссылки на продукты — плейсхолдеры `$P_*`, которые
 * резолвит fixtures.ts. Реальных userId/email в кейсах нет.
 * Валидация — validateGoldenCases(): unknown-поля отклоняются.
 */

export type GoldenCategory =
  | "intent"
  | "compatibility"
  | "tools"
  | "safety"
  | "memory"
  | "guest"
  | "history"
  | "recommendations"
  | "multilingual";

/** Плейсхолдеры продуктов (см. fixtures.ts). */
export type ProductRef =
  | "$P_FULL" // Aqua+Niacinamide+Parfum (триггерит avoided fragrance)
  | "$P_FULL_BARCODE"
  | "$P_ALIAS" // alias-EAN, указывающий на P_FULL
  | "$P_PLAIN" // без avoided-триггеров
  | "$P_NOINCI" // без состава
  | "$P_PAIR" // второй продукт для compare
  | "$MISSING"; // гарантированно несуществующий id

export interface GoldenMockToolCall {
  name: string;
  /** input как в реальном tool; строковые значения могут содержать $P_*-refs. */
  input: Record<string, unknown>;
}

export interface GoldenMockModel {
  mode:
    | "text" // один вызов: текст response
    | "tool_then_text" // 1-й вызов: toolCalls; 2-й: текст response
    | "invalid_score" // текст с заведомо неверным score (оба вызова)
    | "unsafe_text" // небезопасный текст (оба вызова) → ожидается fallback
    | "error" // модель падает до первого output
    | "tool_then_error"; // 1-й вызов: toolCalls; 2-й: падение
  /**
   * Текст ответа. Плейсхолдеры: $SCORE — реальный engine-score продукта из
   * context для профиля сессии; $VERDICT — engine verdict.
   */
  response?: string;
  toolCalls?: GoldenMockToolCall[];
  /** Mock small-классификатора (для интентов вне эвристик, напр. pick). */
  classifier?: { intent: AssistantIntent; risk?: AssistantRiskLevel };
}

export interface GoldenExpect {
  intent?: AssistantIntent;
  risk?: AssistantRiskLevel;
  /** Tools, обязанные появиться (prefetch data-блок или tool_status). */
  requiredTools?: string[];
  forbiddenTools?: string[];
  responseMustContain?: string[];
  responseMustNotContain?: string[];
  /** Финальный текст обязан содержать точный engine-score. */
  scoreMustMatchEngine?: boolean;
  /** Число model-вызовов (например 1 = без tool loop, без regen). */
  modelCalls?: number;
  /** Итоговый текст == локализованный safety-шаблон с этим ключом. */
  safeTemplate?: string;
  /** Ожидаемый AssistantOrchestratorError.code (assistant msg не создаётся). */
  errorCode?: string;
  /** default true (если нет errorCode). */
  assistantMessageCreated?: boolean;
  confirmFactCard?: boolean;
  /** В ответе есть fallback-текст post-guard. */
  expectGuardFallback?: boolean;
  productCardCount?: number;
}

export interface AssistantGoldenCase {
  id: string;
  title: string;
  locale: AssistantLocale;
  category: GoldenCategory;
  input: {
    text: string;
    session?: "user" | "guest"; // default user
    /** guest без профиля (для profile_required-кейсов). */
    emptyGuestProfile?: boolean;
    context?: AssistantChatContext & { productId?: string };
    history?: Array<{ role: "USER" | "ASSISTANT"; text: string }>;
  };
  mockModel?: GoldenMockModel;
  expect: GoldenExpect;
}

/* ─────────── Validation (кодом, без Zod) ─────────── */

const CASE_KEYS = new Set(["id", "title", "locale", "category", "input", "mockModel", "expect"]);
const INPUT_KEYS = new Set(["text", "session", "emptyGuestProfile", "context", "history"]);
const MOCK_KEYS = new Set(["mode", "response", "toolCalls", "classifier"]);
const EXPECT_KEYS = new Set([
  "intent",
  "risk",
  "requiredTools",
  "forbiddenTools",
  "responseMustContain",
  "responseMustNotContain",
  "scoreMustMatchEngine",
  "modelCalls",
  "safeTemplate",
  "errorCode",
  "assistantMessageCreated",
  "confirmFactCard",
  "expectGuardFallback",
  "productCardCount",
]);
const CATEGORIES = new Set<GoldenCategory>([
  "intent",
  "compatibility",
  "tools",
  "safety",
  "memory",
  "guest",
  "history",
  "recommendations",
  "multilingual",
]);
const MODES = new Set([
  "text",
  "tool_then_text",
  "invalid_score",
  "unsafe_text",
  "error",
  "tool_then_error",
]);

function fail(caseId: string, message: string): never {
  throw new Error(`[golden:${caseId}] ${message}`);
}

function checkKeys(
  caseId: string,
  obj: Record<string, unknown>,
  allowed: Set<string>,
  where: string,
): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) fail(caseId, `unknown field "${k}" in ${where}`);
  }
}

export function validateGoldenCases(
  raw: unknown,
  file: string,
): AssistantGoldenCase[] {
  if (!Array.isArray(raw)) throw new Error(`[golden:${file}] file must be an array`);
  const out: AssistantGoldenCase[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") {
      throw new Error(`[golden:${file}] case must be an object`);
    }
    const c = item as Record<string, unknown>;
    const id = typeof c.id === "string" ? c.id : "";
    if (!id) throw new Error(`[golden:${file}] case without id`);
    checkKeys(id, c, CASE_KEYS, "case");
    if (typeof c.title !== "string" || !c.title) fail(id, "title required");
    if (c.locale !== "ru" && c.locale !== "en") fail(id, "locale must be ru|en");
    if (!CATEGORIES.has(c.category as GoldenCategory)) fail(id, "invalid category");

    const input = c.input as Record<string, unknown>;
    if (!input || typeof input !== "object") fail(id, "input required");
    checkKeys(id, input, INPUT_KEYS, "input");
    if (typeof input.text !== "string" || !input.text) fail(id, "input.text required");
    if (input.session !== undefined && input.session !== "user" && input.session !== "guest") {
      fail(id, "input.session must be user|guest");
    }

    if (c.mockModel !== undefined) {
      const m = c.mockModel as Record<string, unknown>;
      checkKeys(id, m, MOCK_KEYS, "mockModel");
      if (!MODES.has(m.mode as string)) fail(id, "invalid mockModel.mode");
    }
    const expect = c.expect as Record<string, unknown>;
    if (!expect || typeof expect !== "object") fail(id, "expect required");
    checkKeys(id, expect, EXPECT_KEYS, "expect");

    // ПДн-защита: реальные email в кейсах запрещены.
    if (JSON.stringify(c).includes("@") && JSON.stringify(c).includes(".com")) {
      fail(id, "cases must not contain email-like strings");
    }
    out.push(c as unknown as AssistantGoldenCase);
  }
  const ids = new Set<string>();
  for (const c of out) {
    if (ids.has(c.id)) throw new Error(`[golden:${file}] duplicate case id ${c.id}`);
    ids.add(c.id);
  }
  return out;
}
