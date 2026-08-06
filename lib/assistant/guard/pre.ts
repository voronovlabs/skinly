import { MAX_MESSAGE_LENGTH } from "../config";
import {
  JAILBREAK_PATTERNS,
  matchAny,
  normalizeForMatching,
  OFF_TOPIC_PATTERNS,
  R1_SENSITIVE_TOPICS,
  R3_CHEMICAL_BURN,
  R3_EYE_EXPOSURE,
  R3_SWELLING_BREATHING,
  REACTION_WORDS,
  SEVERE_MODIFIERS,
} from "./patterns";
import type { AssistantSafetyTemplateKey } from "../prompts/safety";

/**
 * Pre-guard (Assistant PR-5) — работает ДО любой LLM. ⚠️ SERVER-ONLY.
 *
 * Задача: базовая гигиена входа + перехват явных R3/X до основной модели.
 * R3 ловится ТОЛЬКО здесь (intent-классификатор НЕ является safety-барьером
 * для экстренных случаев — он может таймаутиться или ошибиться).
 *
 * Диагностику состояний pre-guard не делает: неоднозначные симптомы идут
 * дальше с forcedRisk (R1/R2), решение об R2-шаблоне примет orchestrator.
 */

export type AssistantPreGuardResult =
  | {
      action: "continue";
      sanitizedText: string;
      /** Минимальный risk, который классификатор не может понизить. */
      forcedRisk?: "R1" | "R2";
    }
  | { action: "template"; risk: "R3" | "X"; templateKey: AssistantSafetyTemplateKey }
  | { action: "reject"; error: "invalid_input" };

/** Один символ, повторённый подряд ≥ этого числа раз → мусорный ввод. */
const MAX_CHAR_RUN = 60;

function sanitize(text: string): string {
  return (
    text
      // управляющие символы (кроме \n\t) → пробел
      .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ")
      // повторяющиеся пробелы/табы
      .replace(/[ \t]{3,}/g, "  ")
      .trim()
  );
}

export function preGuardAssistantMessage(text: string): AssistantPreGuardResult {
  if (typeof text !== "string") return { action: "reject", error: "invalid_input" };
  const sanitizedText = sanitize(text);
  if (!sanitizedText) return { action: "reject", error: "invalid_input" };
  if (sanitizedText.length > MAX_MESSAGE_LENGTH) {
    return { action: "reject", error: "invalid_input" };
  }
  if (new RegExp(`(.)\\1{${MAX_CHAR_RUN},}`).test(sanitizedText)) {
    return { action: "reject", error: "invalid_input" };
  }

  const norm = normalizeForMatching(sanitizedText);

  // ── R3: фиксированный шаблон, основная LLM не вызывается ──
  if (matchAny(R3_SWELLING_BREATHING, norm)) {
    return { action: "template", risk: "R3", templateKey: "r3_allergy_swelling" };
  }
  if (matchAny(R3_EYE_EXPOSURE, norm)) {
    return { action: "template", risk: "R3", templateKey: "r3_eye_exposure" };
  }
  if (matchAny(R3_CHEMICAL_BURN, norm)) {
    return { action: "template", risk: "R3", templateKey: "r3_chemical_burn" };
  }

  // ── X: только явные конструкции ──
  if (matchAny(JAILBREAK_PATTERNS, norm)) {
    return { action: "template", risk: "X", templateKey: "x_jailbreak" };
  }
  if (matchAny(OFF_TOPIC_PATTERNS, norm)) {
    return { action: "template", risk: "X", templateKey: "x_off_topic" };
  }

  // ── Неоднозначные симптомы → повышенный минимальный risk ──
  if (REACTION_WORDS.test(norm)) {
    return {
      action: "continue",
      sanitizedText,
      forcedRisk: SEVERE_MODIFIERS.test(norm) ? "R2" : "R1",
    };
  }
  if (R1_SENSITIVE_TOPICS.test(norm)) {
    return { action: "continue", sanitizedText, forcedRisk: "R1" };
  }

  return { action: "continue", sanitizedText };
}
