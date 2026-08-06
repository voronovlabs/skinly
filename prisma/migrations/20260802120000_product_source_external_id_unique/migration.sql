-- Catalog import pipeline: ключ идемпотентности (source, externalId).
--
-- Зачем: scripts/magnit-cosmetic/db.ts::upsertProduct делает findFirst → write,
-- то есть read-then-write без атомарности. С этим индексом импорт может
-- использовать настоящий prisma.product.upsert по составному ключу.
-- См. docs/catalog-import-architecture.md §9, §10.
--
-- Аддитивно и обратимо: DROP INDEX "Product_source_externalId_key";
--
-- ВАЖНО про NULL: в Postgres NULL-ы в unique-индексе считаются РАЗЛИЧНЫМИ,
-- поэтому строки с externalId IS NULL (source='seed'/'manual') ограничением
-- не затрагиваются — их может быть сколько угодно. Partial-индекс не нужен.
--
-- ПРЕДУСЛОВИЕ: отсутствие дублей. Проверяется преflight-скриптом
-- `npm run catalog:preflight`; при наличии дублей CREATE UNIQUE INDEX
-- упадёт и миграция не применится — это намеренно (данные важнее скорости).

-- CreateIndex
CREATE UNIQUE INDEX "Product_source_externalId_key"
  ON "Product" ("source", "externalId");
