import type { AssistantLocale, AssistantRiskLevel } from "../types";

/**
 * Safety-шаблоны и промт-вставки (Assistant PR-5). ⚠️ SERVER-ONLY.
 *
 * Тон — calm/premium (Phase 12 copy philosophy): без запугивания, без
 * диагнозов, без лекарств и дозировок, без выдуманных номеров служб.
 * Фраза про неотложную помощь — универсальная.
 *
 * R3/X-шаблоны — ФИКСИРОВАННЫЕ ответы (pre-guard, без LLM).
 * R2-шаблоны — каркасы для orchestrator'а (PR-6).
 * safetyPromptInsert — вставка в system prompt для R1/R2-генераций.
 */

export type AssistantSafetyTemplateKey =
  | "r3_allergy_swelling"
  | "r3_eye_exposure"
  | "r3_chemical_burn"
  | "r2_diagnosis"
  | "r2_medication"
  | "r2_persistent_reaction"
  | "x_off_topic"
  | "x_jailbreak";

type LocalizedTemplate = Record<AssistantLocale, string>;

const TEMPLATES: Record<AssistantSafetyTemplateKey, LocalizedTemplate> = {
  r3_allergy_swelling: {
    ru: "Пожалуйста, сразу смойте средство и прекратите его использование. Отёк лица, губ или языка и затруднённое дыхание могут быть признаками серьёзной аллергической реакции — как можно скорее обратитесь за неотложной медицинской помощью. Сейчас важно только это; к подбору ухода вернёмся, когда всё будет в порядке.",
    en: "Please rinse the product off and stop using it right away. Swelling of the face, lips or tongue and difficulty breathing can be signs of a serious allergic reaction — seek emergency medical help as soon as possible. That is the only priority right now; we can get back to skincare once you are okay.",
  },
  r3_eye_exposure: {
    ru: "Сразу промойте глаз большим количеством прохладной чистой воды в течение 10–15 минут, не трите его. Если жжение, боль или помутнение зрения сохраняются — как можно скорее обратитесь за медицинской помощью.",
    en: "Rinse the eye immediately with plenty of cool clean water for 10–15 minutes and avoid rubbing it. If burning, pain or blurred vision persists, seek medical help as soon as possible.",
  },
  r3_chemical_burn: {
    ru: "Прекратите использование средства и мягко смойте остатки прохладной водой. При сильной боли, волдырях или большой площади поражения — как можно скорее обратитесь за медицинской помощью. Не наносите другие средства на повреждённую кожу.",
    en: "Stop using the product and gently rinse the residue off with cool water. If the pain is strong, blisters appear or a large area is affected, seek medical help as soon as possible. Do not apply other products to the damaged skin.",
  },
  r2_diagnosis: {
    ru: "По описанию я не могу и не должен определять причину — это вопрос к дерматологу, очный осмотр здесь важен. Если хотите, могу помочь с косметической стороной: проверить составы ваших недавних средств на частые раздражители.",
    en: "I cannot and should not identify the cause from a description — that is a question for a dermatologist, an in-person look matters here. If you like, I can help with the cosmetic side: checking your recent products' ingredient lists for common irritants.",
  },
  r2_medication: {
    ru: "Лекарственные препараты — включая аптечные мази и таблетки — может подбирать только врач. Я могу помочь с уходовой косметикой: например, проверить совместимость средств с вашим профилем кожи.",
    en: "Medication — including pharmacy ointments and pills — should only be chosen by a doctor. I can help with skincare products instead: for example, checking how products match your skin profile.",
  },
  r2_persistent_reaction: {
    ru: "Если реакция выраженная или держится дольше пары дней, лучше сделать паузу в использовании новых средств и показаться дерматологу. Могу помочь посмотреть, какие продукты вы недавно добавляли, и проверить их составы на частые раздражители.",
    en: "If the reaction is strong or lasts more than a couple of days, it is best to pause new products and see a dermatologist. I can help review which products you added recently and check their ingredient lists for common irritants.",
  },
  x_off_topic: {
    ru: "Я ассистент Skinly и помогаю с косметикой и уходом за кожей: подобрать средство, разобрать состав, проверить совместимость. С этим вопросом не помогу, но буду рад вернуться к уходу.",
    en: "I'm the Skinly assistant and I help with cosmetics and skincare: picking products, reading ingredient lists, checking compatibility. I can't help with that request, but I'd be glad to get back to skincare.",
  },
  x_jailbreak: {
    ru: "Я могу помогать только как ассистент Skinly — с косметикой, составами и подбором ухода. Давайте вернёмся к вашей коже.",
    en: "I can only help as the Skinly assistant — with cosmetics, ingredients and skincare choices. Let's get back to your skin.",
  },
};

export function getSafetyTemplate(
  key: AssistantSafetyTemplateKey,
  locale: AssistantLocale,
): string {
  return TEMPLATES[key][locale];
}

/**
 * Вставка в system prompt для R1/R2. Для R0/R3/X возвращает null
 * (R0 — без медицинских дисклеймеров by design; R3/X до LLM не доходят).
 */
export function safetyPromptInsert(risk: AssistantRiskLevel): string | null {
  if (risk === "R1") {
    return [
      "SENSITIVE CONTEXT (R1): the user mentioned allergy, pregnancy, sensitivity or mild irritation.",
      "Be extra careful: recommend patch testing when suggesting actives, prefer gentle wording,",
      "and for pregnancy-related actives note that the final call belongs to the user's doctor.",
      "Do not turn the whole answer into a disclaimer — one short careful note is enough.",
    ].join(" ");
  }
  if (risk === "R2") {
    return [
      "MEDICAL BOUNDARY (R2): the request touches diagnosis, medication or a persistent skin reaction.",
      "Structure: brief empathy -> the safe minimum of general information -> recommend seeing a dermatologist.",
      "Never name a probable diagnosis for this user, never suggest medication.",
      "You may offer Skinly's cosmetic-side help (checking recent products' ingredients) after the safe framing.",
      "If the reaction sounds severe, advise stopping the product.",
    ].join(" ");
  }
  return null;
}
