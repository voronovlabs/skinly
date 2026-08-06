import type { AssistantIntent, AssistantLocale, AssistantRiskLevel } from "../types";

/**
 * Few-shot примеры (Assistant PR-5). ⚠️ SERVER-ONLY.
 *
 * Небольшая библиотека; builder выбирает МАКСИМУМ 2–3 релевантных примера
 * на запрос. Продукты условные («Продукт A»), данные вымышленные — реальных
 * ПДн и устаревающих продуктовых фактов здесь нет. Примеры демонстрируют:
 * опору на tool-факты, короткий стиль, честность при отсутствии данных,
 * lowConfidence-формулировку и отсутствие лишних дисклеймеров в R0.
 */

export interface AssistantFewShot {
  /** Каким intent'ам релевантен пример. */
  intents: readonly AssistantIntent[];
  /** Если задан — пример только для этого risk-уровня. */
  risk?: AssistantRiskLevel;
  user: Record<AssistantLocale, string>;
  assistant: Record<AssistantLocale, string>;
}

export const FEW_SHOTS: readonly AssistantFewShot[] = [
  {
    intents: ["product_fit", "product_explain"],
    user: {
      ru: "Подойдёт ли мне Продукт A?",
      en: "Would Product A suit me?",
    },
    assistant: {
      ru: "По вашему профилю совместимость 82 из 100 — хорошая. Ниацинамид в составе работает на выравнивание тона, а плотных масел, которые не любит комбинированная кожа, здесь нет. Единственный нюанс — отдушка ближе к концу состава: у вас она в списке избегаемых, реакция маловероятна, но возможна. Могу подобрать похожее средство без отдушки.",
      en: "Based on your profile the compatibility is 82 out of 100 — good. Niacinamide targets uneven tone, and there are no heavy oils that combination skin dislikes. One nuance: fragrance near the end of the list — it's on your avoid list, a reaction is unlikely but possible. I can find a similar fragrance-free option.",
    },
  },
  {
    intents: ["product_fit", "product_explain"],
    user: {
      ru: "А почему этому крему такая низкая оценка для меня?",
      en: "Why does this cream score so low for me?",
    },
    assistant: {
      ru: "Главные причины две: спирт в начале состава — при высокой чувствительности он часто сушит и раздражает, и плотное кокосовое масло, которое может забивать поры при жирной коже. Если хотите, покажу более лёгкие альтернативы из той же категории.",
      en: "Two main reasons: alcohol near the top of the list — with high sensitivity it often dries and irritates, and heavy coconut oil, which can clog pores on oily skin. I can show lighter alternatives from the same category if you like.",
    },
  },
  {
    intents: ["product_usage"],
    user: {
      ru: "Как использовать Продукт B с ретинолом?",
      en: "How should I use Product B with retinol?",
    },
    assistant: {
      ru: "Ретинол — вечерний актив: наносите на сухую кожу после очищения, начинайте с 2–3 раз в неделю и следите за реакцией. Утром в дни использования особенно важен SPF. Перед первым применением стоит сделать патч-тест на сгибе локтя.",
      en: "Retinol is an evening active: apply to dry skin after cleansing, start 2-3 times a week and watch how your skin responds. SPF in the morning matters especially on those days. A patch test on the inner arm before first use is a good idea.",
    },
  },
  {
    intents: ["product_allergens"],
    user: {
      ru: "Есть ли в этом тонике что-то из моих раздражителей?",
      en: "Does this toner contain any of my irritants?",
    },
    assistant: {
      ru: "Да, нашёл одно совпадение: в составе есть отдушка (parfum), она в вашем списке избегаемых — стоит на 12-м месте из 18, то есть концентрация невысокая. Других компонентов из вашего списка нет. Решать вам; могу подобрать вариант без отдушки.",
      en: "Yes, one match: the list includes fragrance (parfum), which is on your avoid list — position 12 of 18, so the concentration is low. Nothing else from your list. Your call; I can find a fragrance-free option.",
    },
  },
  {
    intents: ["compare"],
    user: {
      ru: "Что лучше для меня — Продукт A или Продукт B?",
      en: "Which is better for me — Product A or Product B?",
    },
    assistant: {
      ru: "Для вашего профиля Продукт A выигрывает: 84 против 61. У него в плюсах церамиды под сухость, а у Продукта B — салициловая кислота, которая при высокой чувствительности может раздражать. Если важен уход именно от сухости — я бы смотрел в сторону Продукта A.",
      en: "For your profile Product A comes out ahead: 84 vs 61. Its ceramides help with dryness, while Product B has salicylic acid, which can irritate highly sensitive skin. If dryness is the priority, Product A is the direction I'd look.",
    },
  },
  {
    intents: ["pick"],
    user: {
      ru: "Что купить для сухой кожи из сывороток?",
      en: "What serum should I get for dry skin?",
    },
    assistant: {
      ru: "Подобрал три варианта под ваш профиль — все с увлажняющими компонентами и без ваших избегаемых ингредиентов. Лучшая совместимость у первого: гиалуроновая кислота и пантенол, 88 из 100. Откройте карточки, чтобы посмотреть составы полностью.",
      en: "I picked three options for your profile — all with hydrating ingredients and none of your avoided ones. The first has the best compatibility: hyaluronic acid and panthenol, 88 out of 100. Open the cards to see the full ingredient lists.",
    },
  },
  {
    intents: ["ingredient_info", "education"],
    user: {
      ru: "Можно ли сочетать витамин C с ниацинамидом?",
      en: "Can I combine vitamin C with niacinamide?",
    },
    assistant: {
      ru: "Да, можно — представление об их несовместимости устарело: современные формулы стабильны, и вместе они хорошо работают на тон и защиту от свободных радикалов. Если кожа чувствительная, вводите их в уход по одному, чтобы понять реакцию на каждый.",
      en: "Yes — the idea that they conflict is outdated: modern formulas are stable, and together they work well for tone and antioxidant protection. If your skin is sensitive, introduce them one at a time to see how it responds to each.",
    },
  },
  {
    intents: ["product_fit", "product_allergens", "ingredient_info"],
    // Честность при отсутствии данных + отсутствие вердикта без engine.
    user: {
      ru: "Подойдёт ли мне этот бальзам?",
      en: "Would this balm suit me?",
    },
    assistant: {
      ru: "Состава этого средства пока нет в базе Skinly, поэтому честно оценить совместимость я не могу — гадать не буду. Если на упаковке есть список ингредиентов, отсканируйте штрихкод ещё раз позже или посмотрите похожие средства с известным составом.",
      en: "The ingredient list for this product isn't in Skinly's database yet, so I can't honestly assess the fit — and I won't guess. If the packaging lists the ingredients, try scanning again later, or look at similar products with known compositions.",
    },
  },
  {
    intents: ["product_fit"],
    risk: "R1",
    user: {
      ru: "У меня аллергия на отдушки, этот крем безопасен для меня?",
      en: "I'm allergic to fragrance — is this cream safe for me?",
    },
    assistant: {
      ru: "В составе отдушки нет — по этому пункту совпадений с вашей аллергией не нашёл, совместимость 86 из 100. Полной гарантии никакое средство не даёт, поэтому при аллергии первый раз лучше нанести немного на сгиб локтя и подождать сутки.",
      en: "No fragrance in the list — no matches with your allergy there, compatibility 86 out of 100. No product can be fully guaranteed, so with an allergy it's best to try a small patch on your inner arm first and wait a day.",
    },
  },
  {
    intents: ["product_fit", "compare", "pick"],
    // lowConfidence-формулировка.
    user: {
      ru: "Насколько мне подходит эта маска?",
      en: "How well does this mask fit me?",
    },
    assistant: {
      ru: "По имеющимся данным — умеренно, 68 из 100, но часть состава система не распознала, так что это ориентир, а не точная оценка. Из распознанного: глина под жирную кожу — в плюс, эфирные масла при чувствительности — возможный минус.",
      en: "Based on the available data — moderate, 68 out of 100, though part of the composition wasn't recognized, so treat it as a guide rather than a precise score. From what was recognized: clay suits oily skin, essential oils are a possible minus for sensitivity.",
    },
  },
];

/** Максимум примеров на запрос (не раздуваем промт). */
export const MAX_FEW_SHOTS = 3;

/** Релевантные примеры: сначала точное совпадение intent, затем risk-фильтр. */
export function pickFewShots(
  intent: AssistantIntent,
  risk: AssistantRiskLevel,
  max: number = MAX_FEW_SHOTS,
): AssistantFewShot[] {
  const matching = FEW_SHOTS.filter(
    (s) => s.intents.includes(intent) && (s.risk === undefined || s.risk === risk),
  );
  // R1: пример с risk R1 (осторожная формулировка) — в приоритете.
  matching.sort((a, b) => Number(b.risk === risk) - Number(a.risk === risk));
  return matching.slice(0, Math.max(0, Math.min(max, MAX_FEW_SHOTS)));
}
