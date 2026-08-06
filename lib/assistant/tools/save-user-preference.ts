import type { AssistantFactKind } from "@prisma/client";
import { createOrUpdateUnconfirmedFact } from "@/lib/db/repositories/assistant-fact";
import { defineAssistantTool, toolError, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  AssistantToolInputError,
  requireObject,
  requireString,
} from "./validation";

/**
 * save_user_preference — ЕДИНСТВЕННЫЙ mutation-tool MVP (Assistant PR-8).
 *
 * Только для ЯВНЫХ просьб пользователя («Запомни, что…»); intent memory —
 * единственный allowlist, где tool доступен. Инференс-факты запрещены
 * промтом и prefetch-инструкцией.
 *
 * Ключевое правило: LLM НЕ может окончательно изменить память пользователя.
 * Факт создаётся ТОЛЬКО неподтверждённым (confirmed=false, repository
 * гарантирует, а повторный вызов того же key СБРАСЫВАЕТ confirmed);
 * активация — отдельным явным API-запросом пользователя
 * (POST /assistant/facts/:id/confirm). BeautyProfile / avoidedList этот tool
 * НЕ трогает; на compatibility engine факты не влияют.
 */

const KIND_MAP: Record<string, AssistantFactKind> = {
  preference: "PREFERENCE",
  allergy: "ALLERGY",
  constraint: "CONSTRAINT",
  other: "OTHER",
};

const MAX_LABEL_LEN = 120;
const MAX_VALUE_STRING = 300;
const MAX_VALUE_ARRAY = 10;

interface SaveUserPreferenceInput {
  kind: AssistantFactKind;
  key: string;
  value: string | number | boolean | string[];
  label: string;
}

export interface SaveUserPreferenceOutput {
  factId: string;
  requiresConfirmation: true;
  label: string;
  /** lowercase kind — для structural-логики orchestrator'а (open_profile). */
  kind: string;
  key: string;
}

function validateValue(raw: unknown): string | number | boolean | string[] {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const v = raw.trim();
    if (!v || v.length > MAX_VALUE_STRING) {
      throw new AssistantToolInputError(`"value" string must be 1..${MAX_VALUE_STRING} chars`);
    }
    return v;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.length > MAX_VALUE_ARRAY) {
      throw new AssistantToolInputError(`"value" array must have 1..${MAX_VALUE_ARRAY} items`);
    }
    return raw.map((item) => {
      if (typeof item !== "string" || !item.trim() || item.length > MAX_VALUE_STRING) {
        throw new AssistantToolInputError('"value" array items must be short strings');
      }
      return item.trim();
    });
  }
  throw new AssistantToolInputError('"value" must be string, number, boolean or string[]');
}

export const saveUserPreferenceTool = defineAssistantTool<
  SaveUserPreferenceInput,
  SaveUserPreferenceOutput
>({
  name: "save_user_preference",
  description:
    "Prepare an EXPLICITLY stated user preference/allergy/constraint for saving to memory. Requires user confirmation in the UI — never promise it is saved. Only call when the user clearly asked to remember something specific.",
  inputSchema: {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: ["preference", "allergy", "constraint", "other"],
        description: "Category of the fact",
      },
      key: {
        type: "string",
        description:
          'Normalized snake_case key, e.g. "texture_preference", "avoid_inci:linalool", "budget"',
        minLength: 1,
        maxLength: 64,
      },
      value: {
        description: "The fact value: short string, number, boolean or array of short strings",
      },
      label: {
        type: "string",
        description: "Short human-readable label for the confirmation card, in the user's language",
        minLength: 1,
        maxLength: 120,
      },
    },
    required: ["kind", "key", "value", "label"],
    additionalProperties: false,
  },
  guestAllowed: false,
  validateInput(input) {
    const obj = requireObject(input);
    // userId / confirmed / sensitive и любые другие поля — отклоняются.
    assertNoUnknownKeys(obj, ["kind", "key", "value", "label"]);
    const rawKind = requireString(obj, "kind", 20).toLowerCase();
    const kind = KIND_MAP[rawKind];
    if (!kind) {
      throw new AssistantToolInputError('"kind" must be preference | allergy | constraint | other');
    }
    return {
      kind,
      // Формат key валидирует repository (FACT_KEY_RE) при записи.
      key: requireString(obj, "key", 64).toLowerCase(),
      value: validateValue(obj.value),
      label: requireString(obj, "label", MAX_LABEL_LEN),
    };
  },
  async execute(ctx, input) {
    if (ctx.session.type !== "user") {
      // Дублирующая защита: registry не пускает guest'а (guestAllowed=false).
      return toolError("unauthorized", "Saving preferences requires a signed-in account.");
    }
    try {
      const fact = await createOrUpdateUnconfirmedFact(ctx.session.userId, {
        kind: input.kind,
        key: input.key,
        // label сохраняем вместе со значением — понадобится Settings-экрану.
        value: { value: input.value, label: input.label },
      });
      return toolOk({
        factId: fact.id,
        requiresConfirmation: true as const,
        label: input.label,
        kind: input.kind.toLowerCase(),
        key: input.key,
      });
    } catch (e) {
      // Repository-валидация (key/value) → безопасный invalid_input.
      if (e instanceof Error && e.message.startsWith("[assistant-fact]")) {
        return toolError("invalid_input", "The fact key or value is not valid.");
      }
      throw e;
    }
  },
});
