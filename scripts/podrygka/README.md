# Подружка (podrygka.ru) — парсер и импорт

**Статус: 2026-08-15, этап dry-run.** Штрихкоды (EAN) этот пайплайн не ищет —
отдельный этап (как `magnit:barcodes` / OlegON у Магнита).

## Транспорт

| Что | Как | Результат |
|---|---|---|
| Discovery | `https://www.podrygka.ru/sitemap.xml` → `sitemap_products.xml` | полный список URL карточек; в URL числовой артикул `…/266214-<slug>/` = «Артикул» в характеристиках = `externalId` |
| Fetch | обычный HTTP GET карточки (Bitrix, SSR) | HTML с секциями «Описание», «Способ применения», «Состав», «Характеристики», хлебные крошки, галерея |
| API / JSON-LD | нет | — |
| Playwright | не нужен | — |
| Изображение | `/upload/resized/iblock/<dir>/<hash>.jpg/760x760.webp` → оригинал `/upload/iblock/<dir>/<hash>.jpg` | скачивает стадия images catalog-import (sha256-хранилище) |

Листинги категорий (`?PAGEN_1=N`) закрыты в robots.txt и не используются:
sitemap полнее, а товар из нескольких категорий там встречается один раз.

## Пайплайн

```
ЭТАП 1  scrape        sitemap → HTTP-карточки (~1 запрос / 1.2–1.8 с, retry с backoff,
                      429 → Retry-After) → data/raw/podrygka-products.jsonl (append-only,
                      единственный источник истины; ни нормализации, ни БД)
        retry-failed  повтор карточек из data/podrygka/failed-products.jsonl
ЭТАП 2  normalize     raw JSONL → data/podrygka/normalized-products.jsonl
                      (+ skipped-products.jsonl; без БД). barcode = pd:<externalId>
ЭТАП 3+ catalog-import podrygka   DEDUPLICATE + IMPORT: scripts/catalog-import
                      (адаптер sources/podrygka.ts). По умолчанию read-only (dry-run);
                      запись — только `--stages resolve,match,write --apply`.
```

### Resume и ошибки

- Resume этапа 1 — из самого JSONL: `externalId`, уже присутствующий в
  `podrygka-products.jsonl` (или в `not-found-products.jsonl`), повторно не
  скачивается. `--refetch` — осознанная перекачка (запись дописывается в
  конец, этап 2 берёт последнюю).
- Ошибки карточек не тормозят проход: `failed-products.jsonl` + `retry-failed`.
  8 сетевых ошибок подряд → останов (перезапуск продолжит с места).
- 404/410 → `not-found-products.jsonl` (не ретраится).
- Производные файлы переписываются атомарно (`.part` → `rename`).
- Список sitemap кэшируется в `data/podrygka/sitemap-products.json`
  (`--refresh-sitemap`).

### Дедупликация (catalog-import, `lib/matcher.ts`)

| Тир | Исход | Для Подружки |
|---|---|---|
| свой товар | `EXISTS_BY_EXTERNAL_ID` | найден по `pd:<id>` либо `source+externalId` (в т.ч. если ему уже присвоили настоящий EAN) → повторный запуск ничего не создаёт |
| 4 | `SUSPECT_DUPLICATE` | `dm.brand_key + dm.name_key + dm.extract_volume(name)` совпали с товаром другого источника — **только отчёт**, не мержится |
| 5 | `REVIEW_CANDIDATE` | pg_trgm similarity ≥ 0.6 по name_key внутри бренда — **только отчёт** |
| — | `NEW` | создаётся `Product` (barcode `pd:<id>`, source `podrygka`) + `NationalCatalogRawProduct` + `Ingredient/ProductIngredient` |

Тиры 1/3 (по EAN) для источника без штрихкодов неприменимы
(`CanonicalImportRecord.eanIsPlaceholder`).

### Что даёт dry-run

`reports/catalog-import/podrygka-<run>/`:
`audit.jsonl` (по каждой записи: исходные данные Podrygka, нормализованные поля,
кандидат-дубль, причина, уверенность, `plannedAction` =
CREATE / COMPLETE_PARTIAL / MATCH_EXISTING / POSSIBLE_DUPLICATE / SKIP),
`candidates.jsonl` (только POSSIBLE_DUPLICATE), `summary.json`, `report.md`,
`write-plan.jsonl`. В консоли — строка на запись (`inci✓/✗ desc✓/✗ img✓/✗`).

## Команды

```bash
# офлайн-проверка парсера на HTML-фикстурах (data/podrygka/fixtures/*.html)
npm run podrygka:check-parser

# этап 1: репрезентативная выборка 20 карточек (round-robin по подкатегориям)
npm run podrygka:scrape -- --limit 20 --sample
npm run podrygka:scrape -- --limit 50 --path-prefix ukhod/litso
npm run podrygka:scrape -- --product-url "https://www.podrygka.ru/catalog/.../266214-.../"
npm run podrygka:scrape -- --all            # весь каталог (только с разрешения)
npm run podrygka:retry-failed

# этап 2
npm run podrygka:normalize -- --verbose

# dry-run одной командой: scrape --sample --limit N → normalize → catalog:import (read-only)
npm run podrygka:dry-run -- --limit 20
npm run podrygka:dry-run -- --limit 20 --skip-scrape     # уже скачано

# то же по шагам
npm run catalog:import -- podrygka --limit 20                          # resolve+match, read-only
npm run catalog:import -- podrygka --limit 20 --stages resolve,match,write   # + план записи, без --apply = dry-run
npm run catalog:import -- podrygka --stages resolve,match,write --apply      # запись (после проверки!)
```

После записи — `npm run catalog:dm-refresh` (источник `podrygka` добавлен в
`sql/dm/20_dm_products.sql`, иначе товары не попадут в рекомендации).

## Что здесь лежит

`config.ts` (URL, лимиты, пути), `fetcher.ts` (HTTP + rate-limit + retry),
`discovery.ts` (sitemap, канонизация URL, выборка), `parser.ts` (карточка →
`RawPodrygkaProduct`: JSON-LD → DOM → линеаризованный текст), `normalize.ts`
(`pd:<id>`, бренд, описание, состав как есть, категория через
`magnit-cosmetic/categories.ts`), `stage-scrape.ts`, `stage-normalize.ts`,
`storage.ts` (реэкспорт `magnit-cosmetic/storage.ts`), `index.ts` (CLI).
