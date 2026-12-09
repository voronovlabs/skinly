/**
 * Публичные типы source-agnostic импорта каталога.
 *
 * Дизайн: всё, что специфично для источника (Магнит, Золотое Яблоко, Лэтуаль,
 * Ozon), живёт в одном файле в sources/. Pipeline работает только с
 * CanonicalImportRecord и ничего не знает про формат входных файлов.
 *
 * См. docs/catalog-import-architecture.md
 */

/* ═══════════════════════════ Источник ═══════════════════════════ */

export interface ResolveOpts {
  /** Ограничить число отдаваемых записей (для --limit). */
  limit?: number;
  /** Пропустить первые N записей. */
  offset?: number;
  log: (msg: string) => void;
}

/**
 * Адаптер источника. Добавление нового источника = новый файл в sources/
 * + строка в registry.ts. Стадии pipeline не меняются.
 */
export interface ImportSource {
  /** Стабильный ключ. Попадает в Product.source и в businessUri(). */
  readonly key: string;
  /** Человекочитаемое имя для логов/отчётов. */
  readonly title: string;
  /**
   * Технический префикс баркода-плейсхолдера, если источник им пользовался
   * до получения настоящих EAN (у Магнита — "mc:"). Используется тиром 3
   * матчера для апгрейда плейсхолдера на настоящий EAN.
   */
  readonly placeholderBarcodePrefix?: string;
  /** Ленивый поток готовых к импорту записей. */
  resolve(opts: ResolveOpts): AsyncIterable<CanonicalImportRecord>;
  /** Диагностика входных данных для отчёта (числа до фильтрации). */
  stats?(): ResolveStats;
}

/** Счётчики стадии 10, заполняются адаптером по ходу resolve(). */
export interface ResolveStats {
  /** Всего строк во входном файле (до дедупа). */
  inputTotal: number;
  /** Уникальных externalId после last-wins дедупа. */
  uniqueExternalIds: number;
  /** Записей с матчем высокой уверенности (status === "strong"). */
  strong: number;
  /** ambiguous / error / not_found — не импортируем. */
  nonStrong: number;
  /** strong, но нет соответствия в контентном файле источника. */
  orphan: number;
  /** strong с невалидным EAN (не прошёл checksum). */
  invalidEan: number;
  /** Записей, отданных наружу (== strong − orphan − invalidEan). */
  emitted: number;
}

/* ═══════════════════════════ Каноническая запись ═══════════════════════════ */

/**
 * Единица импорта. Всё, что нужно pipeline, — и ничего больше.
 *
 * Инвариант: `ean` — либо валидный EAN (проверен адаптером; фильтрация по
 * статусу матчинга и checksum — его ответственность), либо, для источников
 * без штрихкодов, баркод-плейсхолдер `<placeholderBarcodePrefix><externalId>`
 * с явным `eanIsPlaceholder: true`. Плейсхолдер занимает `Product.barcode`
 * (он NOT NULL UNIQUE) до отдельного этапа поиска EAN — ровно так уже живут
 * `mc:`-товары Магнита; апгрейд на настоящий EAN делает тир 3 матчера.
 */
export interface CanonicalImportRecord {
  sourceKey: string;
  /** Стабильный идентификатор товара В ИСТОЧНИКЕ. Без префиксов. */
  externalId: string;
  /**
   * true → externalId вычислен адаптером (у источника своего id нет).
   * Обязан быть детерминированным (sha1 от ключей), НЕ номером строки.
   */
  externalIdSynthetic: boolean;
  /** Валидный EAN-8/12/13/14 — либо баркод-плейсхолдер (см. eanIsPlaceholder). */
  ean: string;
  /**
   * true → `ean` не настоящий штрихкод, а плейсхолдер источника без EAN.
   * Матчер не считает такую запись «носителем EAN»: найденный по
   * source+externalId (или по плейсхолдеру) товар — это EXISTS_BY_EXTERNAL_ID,
   * а не EAN_CONFLICT/PLACEHOLDER_UPGRADE, даже если у него уже настоящий
   * штрихкод. Отсутствие/false — поведение EAN-источников не меняется.
   */
  eanIsPlaceholder?: boolean;

  brand: string;
  name: string;
  /** Сырая подсказка категории (breadcrumb / категория источника). */
  categoryHint: string | null;
  /**
   * Категория каталога Skinly. Валидное значение enum ProductCategory —
   * ответственность адаптера (он знает таксономию источника). Неизвестное
   * значение адаптер обязан свести к "OTHER", а не пробрасывать наружу.
   */
  category: string;
  descriptionRu: string | null;
  compositionRaw: string | null;
  sourceImageUrl: string | null;
  /** Реальный URL карточки. НЕ бизнес-ключ — кладётся в payload. См. §Stage 50. */
  pageUrl: string | null;
  breadcrumbs: string[];
  emoji: string | null;

  /** Уверенность матчинга EAN (0..1) — для отчёта и будущих гейтов. */
  confidence: number;
  /** Исходная запись источника, попадает в raw payload. */
  raw: unknown;
}

/* ═══════════════════════════ Матчинг ═══════════════════════════ */

/**
 * Исход проверки существования. Порядок = приоритет тиров.
 * Тиры 4–5 (SUSPECT_DUPLICATE / REVIEW_CANDIDATE) НИКОГДА не мержатся
 * автоматически — только в отчёт.
 */
export type MatchOutcome =
  /** тир 1: Product.barcode = ean */
  | "EXISTS_BY_BARCODE"
  /** тир 2: Product(source, externalId) */
  | "EXISTS_BY_EXTERNAL_ID"
  /** тир 3: Product.barcode = '<prefix><externalId>' → апгрейд на настоящий EAN */
  | "PLACEHOLDER_UPGRADE"
  /** тир 4: совпал brand_key+name_key+volume — потенциальный дубль, в отчёт */
  | "SUSPECT_DUPLICATE"
  /** тир 5: fuzzy по name_key внутри бренда — в отчёт */
  | "REVIEW_CANDIDATE"
  /** EAN занят товаром другого источника — не трогаем, в отчёт */
  | "EAN_CONFLICT"
  /** ничего не найдено — к импорту */
  | "NEW";

/** Терминальные исходы: импорт не выполняется ни при каких условиях. */
export const BLOCKED_OUTCOMES: ReadonlySet<MatchOutcome> = new Set([
  "SUSPECT_DUPLICATE",
  "REVIEW_CANDIDATE",
  "EAN_CONFLICT",
]);

export interface MatchedProductRef {
  id: string;
  barcode: string;
  brand: string;
  name: string;
  source: string;
  externalId: string | null;
}

export interface MatchResult {
  record: CanonicalImportRecord;
  outcome: MatchOutcome;
  /** Найденный товар (для всех исходов кроме NEW). */
  existing: MatchedProductRef | null;
  /** Уверенность сопоставления: 1.0 для тиров 1–3, similarity для тира 5. */
  confidence: number;
  /** Человекочитаемое обоснование для отчёта. */
  reason: string;
  /** Фактическое состояние записи в БД/ФС (§7.2 partial-state model). */
  state: RecordState;
}

/* ═══════════════════════ Partial-state model (§7.2) ═══════════════════════ */

/**
 * Состояние ОБЯЗАТЕЛЬНОЙ стадии.
 *   done    — артефакт существует и валиден;
 *   missing — артефакта нет, стадию надо выполнить;
 *   na      — стадия неприменима по объективной причине (только ingredients:
 *             пустой/невалидный состав). Ошибка парсинга — это missing, не na.
 */
export type StageState = "done" | "missing" | "na";

export interface RecordState {
  /** public."Product" со связкой (barcode | source+externalId). */
  product: StageState;
  /** NationalCatalogRawProduct по businessUri. */
  raw: StageState;
  /** ≥1 ProductIngredient для productId, либо na при пустом составе. */
  ingredients: StageState;
  /** Необязательная стадия: файл изображения на диске. */
  image: StageState;
  /** Сводное состояние по обязательным стадиям. */
  lifecycle: RecordLifecycle;
}

/**
 * COMPLETE      все обязательные стадии done|na  → пропуск обоснован
 * PARTIAL       часть выполнена                  → дозаполнить недостающее
 * NOT_STARTED   ни одной                         → полный импорт
 * BLOCKED       матчер запретил импорт           → только отчёт
 */
export type RecordLifecycle = "COMPLETE" | "PARTIAL" | "NOT_STARTED" | "BLOCKED";

/** Обязательные стадии в порядке выполнения. */
export const MANDATORY_STAGES = ["product", "raw", "ingredients"] as const;
export type MandatoryStage = (typeof MANDATORY_STAGES)[number];

/* ═══════════════════════════ Леджер ═══════════════════════════ */

/**
 * Строка append-only журнала. ВНИМАНИЕ: журнал — НЕ источник истины.
 * Он сужает множество кандидатов и наполняет отчёт, но решение о пропуске
 * принимается только по факту верификации БД/ФС (см. §7.1).
 */
export interface LedgerLine {
  runId: string;
  ts: string;
  source: string;
  externalId: string;
  ean: string | null;
  outcome: MatchOutcome | "ERROR";
  lifecycle: RecordLifecycle;
  state: RecordState;
  productId: string | null;
  error: string | null;
}

/* ═══════════════════════════ Отчёт ═══════════════════════════ */

export interface MatchStats {
  new: number;
  existsByBarcode: number;
  existsByExternalId: number;
  placeholderUpgrade: number;
  suspectDuplicate: number;
  reviewCandidate: number;
  eanConflict: number;
}

export interface StateStats {
  complete: number;
  partial: number;
  notStarted: number;
  blocked: number;
  /** Чего именно не хватает у PARTIAL-записей. */
  partialByStage: Record<MandatoryStage, number>;
  /**
   * Журнал утверждал COMPLETE, а фактически запись не завершена.
   * При пустом журнале всегда 0 — см. Ledger.isDrift.
   */
  ledgerDrift: number;
  /**
   * Записи, для которых проверка на дубли (тиры 4–5) не выполнена: таймаут
   * батча или отсутствие пригодного ключа бренда. Остаются NEW, но статус
   * не подтверждён — до нуля этот счётчик доводить обязательно.
   */
  duplicateCheckSkipped: number;
}

/**
 * Ручные alias-EAN решения (§15). Отдельная секция отчёта: это единственный
 * путь, которым импорт связывает дополнительный штрихкод с существующим
 * товаром, и он обязан быть виден отдельно от обычного матчинга.
 */
export interface AliasEanStats {
  /** Валидных решений в файле (прошли схему, относятся к этому источнику). */
  confirmed: number;
  /** Создано новых связей ProductIdentifier. */
  created: number;
  /** Связь уже существовала — идемпотентный повтор. */
  alreadyExists: number;
  /** EAN занят другим товаром (как alias либо как Product.barcode). */
  conflict: number;
  /**
   * REVIEW_CANDIDATE / SUSPECT_DUPLICATE, оставшиеся BLOCKED: решения по ним
   * нет. Это норма, а не ошибка — дефолт для тиров 4–5.
   */
  blocked: number;
  /**
   * Решения, которые применить нельзя: не прошли валидацию файла либо
   * получили ALIAS_REJECTED (нет записи во входном файле, товар изменился,
   * EAN разошёлся). Требуют внимания человека.
   */
  invalidDecision: number;
}
