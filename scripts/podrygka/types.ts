/**
 * Типы скрейпера Подружки. Формы совпадают с scripts/magnit-cosmetic/types.ts,
 * чтобы нормализованный JSONL читался адаптером catalog-import одинаково.
 */

import type { ProductCategory } from "@prisma/client";

/** Пары «ключ → значение» из блока «Характеристики» карточки. */
export type PodrygkaCharacteristics = Record<string, string>;

/** Сырой товар, как распарсен со страницы (до нормализации). */
export interface RawPodrygkaProduct {
  /** Числовой ID из URL (`/catalog/.../266214-slug/`) — он же «Артикул». */
  externalId: string;
  /** Канонический URL карточки (без query/fragment). */
  url: string;
  slug: string;
  name: string | null;
  /** Бренд со страницы (ссылка `?brand=` / характеристика «Бренд»), как есть. */
  brand: string | null;
  /** Хлебные крошки без «Главная»/«Каталог», напр. ["Уход", "Лицо", "Кремы"]. */
  breadcrumbs: string[];
  /** Сегменты пути URL (`ukhod/litso/kremy`) — техническая рубрикация. */
  pathCategories: string[];
  description: string | null;
  /** Сырой текст блока «Состав» (INCI, RU или EN). В Product НЕ пишется. */
  composition: string | null;
  /** «Способ применения», если есть на карточке. */
  usage: string | null;
  characteristics: PodrygkaCharacteristics;
  /** URL основного изображения в максимально доступном качестве. */
  imageUrl: string | null;
  /** Остальные изображения галереи (оригиналы), без основного. */
  additionalImageUrls: string[];
  /** gtin из JSON-LD/микроразметки, если сайт вдруг отдал (обычно нет). */
  gtin: string | null;
  scrapedAt: string;
}

/** Нормализованный товар — 1:1 поля Prisma `Product` + служебные. */
export interface NormalizedPodrygkaProduct {
  barcode: string;
  brand: string;
  name: string;
  category: ProductCategory;
  emoji: string | null;
  imageUrl: string | null;
  descriptionRu: string | null;
  descriptionEn: null;
  source: string;
  externalId: string;
  /** Исходный URL изображения (= imageUrl до локализации). */
  sourceImageUrl: string | null;
  /** Не пишется в Product — сырьё для стадии ingredients catalog-import. */
  rawComposition: string | null;
  /** Не пишется в Product — для отчёта/отладки. */
  sourceUrl: string;
  breadcrumbs: string[];
  /** Служебные поля для аудита (в Product не пишутся). */
  country: string | null;
  manufacturer: string | null;
  volumeHint: string | null;
}

export interface SkippedProduct {
  externalId: string;
  url: string;
  reason: string;
  detail?: string;
}

export interface FailedProduct {
  externalId: string;
  url: string;
  error: string;
  failedAt: string;
}

export interface NotFoundProduct {
  externalId: string;
  url: string;
  status: number;
  notFoundAt: string;
}
