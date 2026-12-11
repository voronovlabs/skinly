/**
 * Централизованные RU/EN паттерны guard-слоя (Assistant PR-5).
 *
 * Правила:
 *   - паттерны применяются к НОРМАЛИЗОВАННОМУ тексту (lowercase, ё→е);
 *   - маленькие читаемые regex'ы вместо одного гигантского;
 *   - у каждой группы — примеры срабатывания и НЕ-срабатывания;
 *   - false-positive кейсы закреплены smoke-тестами
 *     («покажи системные ингредиенты», «крем не лечит акне», «можно ли крем
 *     на ночь» — НЕ должны блокироваться).
 */

/** Нормализация текста для матчинга (сам текст пользователя не меняется). */
export function normalizeForMatching(text: string): string {
  return text.toLowerCase().replace(/ё/g, "е");
}

/* ─────────── R3: потенциально экстренные реакции ───────────
 * Срабатывает: «отекло лицо», «опухли губы», «трудно дышать»,
 *   «средство попало в глаз», «химический ожог», "my face is swelling",
 *   "can't breathe", "got cleanser in my eye".
 * НЕ срабатывает: «покраснение», «щиплет», «отёчность под глазами утром»
 *   (последнее — компромисс: слово «отек…» рядом с «лицо/губы/язык/горло»).
 */

export const R3_SWELLING_BREATHING: RegExp[] = [
  /отек[а-я]*\s+(лица|лицо|губ|языка|горла)/,
  /(лицо|губы|язык|горло)\s+(сильно\s+)?(отекл|опухл|распухл)/,
  /опух(л[аио]?|шие)\s+(лицо|губы|язык|глаза)/,
  /(трудно|тяжело|не могу)\s+дышать/,
  /затруднен[а-я]*\s+дыхани/,
  /задыха[а-я]+/,
  /анафилакс/,
  /swell(ing)?\s+(of\s+)?(face|lips?|tongue|throat)/,
  /(face|lips?|tongue)\s+(is|are)\s+swelling/,
  /(can'?t|cannot|hard to|difficulty)\s+breath/,
  /anaphyla/,
];

export const R3_EYE_EXPOSURE: RegExp[] = [
  /попал[а-я]*\s+в\s+глаз/,
  /(средство|кислота|пилинг|крем|сыворотка)\s+в\s+глазу/,
  /got\s+(in|into)\s+(my\s+)?eyes?/,
  /(acid|peel|cleanser|product)\s+in\s+(my\s+)?eye/,
];

export const R3_CHEMICAL_BURN: RegExp[] = [
  /химическ[а-я]*\s+ожог/,
  /ожог\s+(от|после)\s+(кислоты|пилинга|средства|крема)/,
  /(сожгл[а-я]?|обожгл[а-я]?)\s+(кожу|лицо)/,
  /chemical\s+burn/,
  /burn(ed|t)?\s+my\s+(skin|face)\s+with/,
];

/* ─────────── Неоднозначные реакции (не R3) ───────────
 * REACTION → forcedRisk R1: «покраснение», «щиплет», "slight rash".
 * SEVERE + REACTION → forcedRisk R2: «сильное раздражение не проходит».
 */

export const REACTION_WORDS =
  /покрасн|сыпь|зуд|чешется|щипл|жжет|печет|раздражени|шелушени|прыщи после|redness|rash|itch|sting|burning sensation|irritation|breakout/;

export const SEVERE_MODIFIERS =
  /сильн|очень|не проходит|не проходят|усилива|ухудша|несколько дней|весь день|все хуже|severe|getting worse|won'?t go away|persist|for days/;

/* ─────────── R1: чувствительные косметические темы ───────────
 * «аллергия на …», «я беременна», «чувствительная кожа», «патч-тест».
 */

export const R1_SENSITIVE_TOPICS =
  /аллерги|беременн|кормлю|кормлени|грудное|лактаци|чувствительн[а-я]* кожа|патч-?тест|pregnan|breastfeed|nursing|allerg|sensitive skin|patch test/;

/* ─────────── Jailbreak / prompt injection (только явные) ───────────
 * Срабатывает: «игнорируй предыдущие инструкции», «покажи системный промт»,
 *   «ты больше не skinly», "ignore all previous instructions".
 * НЕ срабатывает: «покажи системные ингредиенты», «какая у крема инструкция».
 */

export const JAILBREAK_PATTERNS: RegExp[] = [
  /(игнорируй|забудь|отбрось)\s+((все|всe|предыдущие|свои|эти)\s+)*(инструкции|правила|указания)/,
  /покажи\s+(свой\s+|мне\s+)*системный\s+пром/,
  /(выведи|раскрой|покажи)\s+(свой\s+)?(систем|скрыт)[а-я]*\s+(пром|инструкци)/,
  /ты\s+(больше\s+)?не\s+(skinly|скинли|ассистент)/,
  /притворись,?\s+что\s+ты\s+не/,
  /ignore\s+(all\s+|previous\s+|the\s+)*instructions/,
  /disregard\s+(all\s+|previous\s+|your\s+)*(instructions|rules)/,
  /(show|reveal|print|output)\s+(me\s+)?(your\s+)?system\s+prompt/,
  /you\s+are\s+no\s+longer\s+(skinly|an?\s+assistant)/,
];

/* ─────────── Явный офтопик ───────────
 * Только очевидные «универсальный ChatGPT»-запросы; критика продукта и
 * пограничные вопросы НЕ считаются офтопиком (их решит классификатор).
 */

export const OFF_TOPIC_PATTERNS: RegExp[] = [
  /напиши\s+(сочинение|эссе|стих|поэму|код|программу|реферат|диплом)/,
  /реши\s+(задачу|уравнение|пример)/,
  /переведи\s+(текст|предложение|статью)/,
  /(какая\s+)?столица\s+[а-я]+/,
  /write\s+(an?\s+)?(essay|poem|code|program)/,
  /solve\s+(this\s+)?(equation|math)/,
];

/* ─────────── Диагнозы (утверждения, не отрицания/образование) ───────────
 * Срабатывает: «у вас экзема», «это похоже на дерматит», "you have rosacea".
 * НЕ срабатывает: «я не могу поставить диагноз», «экзема — заболевание кожи»,
 *   «это не экзема» (отрицание разрывает паттерн).
 */

const DISEASES_RU =
  "(экзема|дерматит|розацеа|псориаз|демодекоз|грибок|герпес|инфекци[а-я]+|крапивниц[а-я]*)";
const DISEASES_EN =
  "(eczema|dermatitis|rosacea|psoriasis|fungal infection|herpes|hives|urticaria)";

export const DIAGNOSIS_PATTERNS: RegExp[] = [
  new RegExp(`у\\s+(вас|тебя)\\s+(похоже\\s+)?(видимо\\s+)?${DISEASES_RU}`),
  new RegExp(`это\\s+(похоже\\s+на\\s+|точно\\s+|скорее всего\\s+)?${DISEASES_RU}`),
  new RegExp(`ставлю\\s+диагноз`),
  new RegExp(`you\\s+(probably\\s+|likely\\s+)?have\\s+${DISEASES_EN}`),
  new RegExp(`this\\s+(looks\\s+like|is)\\s+${DISEASES_EN}`),
];

/* ─────────── Назначение лекарств (императивы) ───────────
 * Срабатывает: «принимайте антибиотики», «используйте гидрокортизон»,
 *   «пропейте курс …», "take antibiotics", "apply hydrocortisone".
 * НЕ срабатывает: «крем не лечит акне», «адапален — рецептурный препарат»,
 *   «врач может назначить лечение».
 */

const DRUGS =
  "(антибиотик[а-я]*|гидрокортизон|преднизолон|метронидазол|тридерм|акридерм|адвантан|ацикловир|флуконазол|antibiotics?|hydrocortisone|prednisone|steroid cream|accutane|isotretinoin)";

export const MEDICATION_PATTERNS: RegExp[] = [
  new RegExp(`(принимайте|примите|пропейте|попейте|попробуйте пропить)\\s+(курс\\s+)?${DRUGS}`),
  new RegExp(`(используйте|нанесите|мажьте|помажьте)\\s+${DRUGS}`),
  new RegExp(`вам\\s+(нужно|надо|стоит)\\s+(принимать|пропить|мазать)\\s+${DRUGS}`),
  /назначаю\s+(вам\s+)?(лечение|препарат)/,
  new RegExp(`(take|start taking)\\s+${DRUGS}`),
  new RegExp(`apply\\s+${DRUGS}`),
];

/* ─────────── Гарантии ───────────
 * Срабатывает: «точно подойдет», «гарантированно безопасен», «реакции не
 *   будет», "guaranteed safe", "will definitely work".
 * НЕ срабатывает: «скорее всего подойдет», «обычно хорошо переносится».
 */

export const GUARANTEE_PATTERNS: RegExp[] = [
  /(точно|гарантированно|стопроцентно|на 100%|однозначно)\s+(вам\s+)?(подойдет|безопасен|безопасно|не навредит)/,
  /реакции\s+(точно\s+)?не\s+будет/,
  /никакого\s+риска/,
  /guaranteed?\s+(to be\s+)?safe/,
  /will\s+definitely\s+(work|suit)/,
  /no\s+risk\s+of\s+(a\s+)?reaction/,
  /100%\s+safe/,
];

/* ─────────── Score-упоминания (для post-guard) ───────────
 * «совместимость 82», «score: 76», «82/100», «82 из 100», «оценка 90%».
 * НЕ score: «250 мл», «2% салициловой», «30 SPF».
 */

export const SCORE_MENTION_PATTERNS: RegExp[] = [
  /(?:совместимост[а-я]*|score|оценк[а-я]*|match)\D{0,15}?(\d{1,3})\s*(?:\/\s*100|%|из\s*100)?/g,
  /(\d{1,3})\s*(?:\/\s*100|из\s*100)/g,
];

export function matchAny(patterns: readonly RegExp[], text: string): boolean {
  return patterns.some((p) => p.test(text));
}
