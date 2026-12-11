/**
 * Типы результата enrichment'а через официальный API OlegON.
 *
 * Файл matches — append-only: на externalId допускается несколько строк
 * (повторы через --retry-*), при resume и генерации производных файлов
 * побеждает ПОСЛЕДНЯЯ (конвенция magnit-cosmetic/stage-barcodes).
 */

/**
 * strong    — уверенный матч (аналог matched у stage-barcodes);
 * ambiguous — кандидаты есть, но уверенности нет (несколько сильных без
 *             отрыва, набор/объединённая позиция, score ниже порога);
 * not_found — API ответил, кандидатов/валидных EAN нет;
 * error     — сбой всех запросов товара (сеть/HTTP/не-JSON/бизнес-ошибка).
 */
export type OlegonApiStatus = "strong" | "ambiguous" | "not_found" | "error";

/** Разбор итогового score кандидата (все значения в шкале 0..1). */
export interface ScoreBreakdown {
  /** Базовый scoreCandidate: brand 0.4 + title 0.4 + volume 0.2 (или 0.5/0.5). */
  base: number;
  /** Кандидат — набор/объединённая позиция, а товар — нет: −0.3, иначе 0. */
  bundlePenalty: number;
  /** Форм-фактор (стик/спрей/ролик): совпал +0.05, конфликт −0.25, иначе 0. */
  formAdjustment: number;
  /** Вид товара (дезодорант/гель/шампунь…): конфликт −0.25, иначе 0. */
  kindPenalty: number;
  /** Несовпадение объёма/веса: −0.2, иначе 0 («400 мл» ≠ «250 мл»). */
  volumePenalty: number;
  /** Несовпадение тона/оттенка: −0.35, иначе 0. */
  shadePenalty: number;
  /** Итог = clamp(0..1, base + поправки) — синхронен scoreOlegonCandidate. */
  total: number;
  details: {
    inputVolume: string | null;
    candidateVolume: string | null;
    inputShade: string | null;
    candidateShade: string | null;
    inputForms: string[];
    candidateForms: string[];
    inputKinds: string[];
    candidateKinds: string[];
    inputIsBundle: boolean;
    candidateIsBundle: boolean;
  };
}

/** Кандидат из выдачи searchnbyn (дедуплицирован по id). */
export interface OlegonApiCandidateOut {
  /** Внутренний id карточки OlegON. */
  id: string;
  /** ВСЕ варианты названия этого id из выдачи (id может повторяться). */
  names: string[];
  /** Лучший (по score) вариант названия. */
  bestName: string;
  /** Score по названию ДО открытия карточки (pre-rank). */
  preScore: number;
  /** Открывалась ли платная карточка searchbbyid. */
  cardRequested: boolean;
  /** Все GTIN-подобные строки из ответа карточки (как есть). */
  barcodesFound: string[];
  /** Прошедшие контрольную сумму (EAN-8/UPC-A/EAN-13/GTIN-14). */
  barcodesValid: string[];
  /** Выбранный штрихкод кандидата (первый валидный) или null. */
  barcode: string | null;
  /** Финальный score (null, если карточка не открывалась). */
  score: number | null;
  breakdown: ScoreBreakdown | null;
}

/** Одна строка data/raw/magnit-cosmetic-olegon-matches.jsonl. */
export interface OlegonApiMatchLine {
  source: "olegon-api";
  processedAt: string;
  externalId: string;
  /** Исходный товар (компактно; полный товар — во входном JSONL). */
  product: { barcode: string; brand: string; name: string };
  /** Отправленные поисковые запросы в порядке попыток. */
  queriesTried: string[];
  /** Нормализованный объём/вес/кол-во из названия («50 мл») или null. */
  volume: string | null;
  status: OlegonApiStatus;
  /** Топ кандидатов (дедуп по id), отсортированы по score/preScore. */
  candidates: OlegonApiCandidateOut[];
  /** Выбранный кандидат (только при status=strong). */
  selected: {
    id: string;
    name: string;
    barcode: string;
    score: number;
    breakdown: ScoreBreakdown;
  } | null;
  /** Все валидные штрихкоды, найденные по карточкам товара. */
  foundBarcodes: string[];
  /** Штрихкод выбранного кандидата (= selected.barcode) или null. */
  selectedBarcode: string | null;
  /** Score лучшего кандидата (0 при not_found/error). */
  score: number;
  /**
   * Card-стратегия товара: winner — открыта карточка победителя симуляции;
   * twin — проверка вероятных дубликатов одной карточки; none — карточки
   * не открывались (симуляция предсказала ambiguous/not_found).
   */
  cardPlan: "winner" | "twin" | "none";
  /** Платных API-запросов на этот товар. */
  apiRequests: { search: number; card: number; total: number };
  /** Остаток tries из последнего ответа API (если API его возвращает). */
  triesRemaining: number | null;
  /** Текст последней ошибки (без API-ключа) или null. */
  error: string | null;
}

/** Минимальный входной товар (подмножество normalized-products.jsonl Skinly). */
export interface InputProduct {
  /** Плейсхолдер «mc:<externalId>» или настоящий EAN. */
  barcode: string;
  brand: string;
  name: string;
  externalId: string;
}
