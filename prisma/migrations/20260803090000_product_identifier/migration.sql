-- Дополнительные идентификаторы товара (alias-EAN, артикулы ритейлеров).
--
-- Зачем: у одного физического товара бывает несколько EAN. Product.barcode
-- остаётся единственным ПЕРВИЧНЫМ идентификатором и этой миграцией не
-- изменяется — таблица только накапливает дополнительные значения.
--
-- Полностью аддитивно: новая таблица + новый enum, ни одна существующая
-- таблица не меняется, данные не переписываются.
--
-- См. docs/catalog-import-architecture.md §15.

-- CreateEnum
CREATE TYPE "ProductIdentifierType" AS ENUM ('EAN', 'ARTICLE', 'SKU', 'OTHER');

-- CreateTable
CREATE TABLE "ProductIdentifier" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "type" "ProductIdentifierType" NOT NULL DEFAULT 'EAN',
    "value" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "confirmedBy" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductIdentifier_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
-- Глобальный ключ: один EAN не может указывать на два разных товара.
-- Именно это ограничение даёт статус EAN_ALIAS_CONFLICT при импорте.
CREATE UNIQUE INDEX "ProductIdentifier_type_value_key"
  ON "ProductIdentifier" ("type", "value");

-- CreateIndex
CREATE INDEX "ProductIdentifier_productId_idx" ON "ProductIdentifier" ("productId");

-- CreateIndex
-- Для lookup-фолбэка сканера/карточки: поиск товара по alias-значению.
CREATE INDEX "ProductIdentifier_value_idx" ON "ProductIdentifier" ("value");

-- AddForeignKey
ALTER TABLE "ProductIdentifier"
  ADD CONSTRAINT "ProductIdentifier_productId_fkey"
  FOREIGN KEY ("productId") REFERENCES "Product"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- ПРИМЕЧАНИЕ. Пересечение ProductIdentifier.value с Product.barcode СУБД не
-- контролирует (разные таблицы, триггеров в проекте нет). Проверку выполняет
-- код записи: scripts/catalog-import/lib/identifier.ts и
-- `npm run catalog:alias-preflight`.
