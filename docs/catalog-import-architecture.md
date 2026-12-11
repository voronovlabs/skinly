# Catalog Import Pipeline — архитектура

**Статус:** design doc, к реализации. Кода нет.
**Дата:** 2026-08-02
**Контекст:** импорт товаров Магнит Косметик с настоящими EAN (OlegON), с
требованием переиспользовать механизм для любых будущих источников
(Золотое Яблоко, Лэтуаль, Ozon, …).

---

## 0. TL;DR

Строим **один source-agnostic pipeline** `scripts/catalog-import/`, который
принимает любой источник через тонкий adapter и выполняет 7 идемпотентных
стадий. Магнит + OlegON — первый adapter, а не отдельный скрипт.

Принятые решения:

| # | Решение |
|---|---|
| 1 | **Dual-write**: `public."Product"` (поиск/сканер/карточка) + `NationalCatalogRawProduct` (DM-слой → рекомендации). Фильтр в `20_dm_products.sql` расширяем на `source IN (...)`. |
| 2 | **Дедуп по 5 тирам**. Тиры 1–3 (barcode / source+externalId / `mc:`-плейсхолдер) — автоматические. Тиры 4–5 (name_key, fuzzy) — **только в отчёт**, никогда не мержим автоматически. |
| 3 | **Без таблицы-леджера**. Идемпотентность выводится из состояния БД; append-only JSONL-леджер даёт resume и отчёт. Ноль новых таблиц. |
| 4 | **Одна Prisma-миграция**: `@@unique([source, externalId])` на `Product` — делает upsert атомарным. |

Главная находка аудита вынесена в §2.3: **товар, вставленный только в
`public."Product"`, никогда не попадёт в рекомендации.** Это структурная
особенность, а не задержка refresh. Сегодня так невидимы все
caretobeauty-товары.

---

## 1. Аудит существующей архитектуры

### 1.1 Что уже есть и переиспользуется как есть

| Модуль | Файл | Что даёт |
|---|---|---|
| Streaming JSONL + атомарная запись | `scripts/magnit-cosmetic/storage.ts` | `streamJsonl`, `AtomicJsonlWriter`, `appendJsonl`, `readJsonlKeys`. Уже импортируется кросс-источниково из `scripts/olegon-api/enrich-magnit.ts`. |
| Семантика resume | `scripts/olegon-api/resume.ts` | `loadLastStatus`, `loadLastLines`, `shouldProcess`. Чистые функции, кодифицируют конвенцию append-only + last-wins. |
| Product-writer с merge-правилами | `scripts/magnit-cosmetic/db.ts::upsertProduct` | Самый аккуратный writer в репозитории: barcode никогда не затирается, `Unknown`/`OTHER` не понижают качество, локализованные картинки уважаются. |
| Загрузка изображений | `scripts/magnit-cosmetic/stage-images.ts` | sha256-адресация `ab/cd/<hash>.<ext>`, skip-existing, атомарный `.part`→`rename`, retry, failed-jsonl. Совместима с `scripts/migrate-product-images.ts`. |
| Нормализация staging | `scripts/normalize/normalize-core.ts` | `normalizeSource(prisma, {targetTable, selectRaw})` — уже source-agnostic. Новый источник = один `selectRaw`. |
| SQL-нормализаторы | `sql/dm/10_dm_functions.sql` | `dm.norm_ingredients`, `dm.norm_brand`, `dm.brand_key`, `dm.norm_name`, `dm.name_key`, `dm.extract_volume`, `dm.is_valid_ean`, `dm.quality_score`. **Единственный источник правды** для inci-ключей. |
| Provider-chain для INCI | `scripts/enrich/ingredients/` | `IngredientProvider` интерфейс + `resolveIngredients` + `isLikelyInci`. Добавить источник = добавить провайдер. |
| DB-хелпер для скриптов | `scripts/inn-skin/storage.ts` | `getPrisma`, `closeDb`, `ensureSchema(sqlFile)`. |
| Bounded matching | `scripts/merge-caretobeauty.ts::buildProductKeys` | Temp-таблица ключей `Product` + `SET LOCAL statement_timeout` внутри `$transaction`. Приём для тира 4/5. |

### 1.2 Что дублируется и подлежит консолидации

- **Резолв «строка INCI → `Ingredient` + `ProductIngredient`» — 4 копии:**
  `import-caretobeauty-ingredients.ts`, `import-manual-ingredients.ts`,
  `import-aderma-ingredients.ts` (батчевые, идентичны) и построчная версия
  в `normalize-national-catalog.ts`. → выносим в общий модуль.
- **Нормализатор INCI — 3 реализации:** SQL `dm.norm_ingredients` (канон),
  TS-двойник в `normalize-national-catalog.ts:100-115`, TS-порты
  `dm.norm_ingredient_alias` в `audit-ingredient-duplicates.ts` и
  `merge-ingredient-duplicates.ts`. → канон = SQL.
- **Маппер категорий — 3 реализации:** `magnit-cosmetic/categories.ts`,
  `normalize-core.ts::CATEGORY_CASE` (SQL), `normalize-national-catalog.ts::detectCategory`.
  → канон = `CATEGORY_CASE`.
- **`stripSegmentLabels`** (срезает `Active Ingredients:`, `May Contain:`,
  `Step N …:`) существует только в `import-manual-ingredients.ts:107` —
  единственная корректная предобработка перед `dm.norm_ingredients`.
  → повысить до общего кода.

### 1.3 Чего нет

- **Ни одного write-хелпера для каталога в `lib/`.** Весь catalog-write живёт
  в `scripts/`. Grep по `lib/` и `app/` на `prisma.product.create|update|upsert`
  даёт ноль. Это ожидаемо и правильно: импорт — offline-процесс.
- **`stage-import.ts` не пишет ингредиенты.** `rawComposition` протаскивается
  через JSONL и отбрасывается на вставке. Это главный функциональный пробел.
- **Нет автоматического refresh DM-вьюх.** Ни cron, ни npm-скрипта, ни записи
  в `docker-compose.yml`/`deploy/`. Только документированный ручной порядок в
  `sql/dm/34_reco_candidates.sql:110-113`.
- **Нет `@@unique([source, externalId])`** — `upsertProduct` делает
  read-then-write и не race-safe (шапка `db.ts` сама это признаёт).

---

## 2. Данные на входе

### 2.1 Файлы

| Файл | Строк | Роль |
|---|---|---|
| `olegon-api-standalone/data/out/magnit-cosmetic-olegon-matches.jsonl` | 2133 | **Источник правды по EAN.** Append-only, last-wins по `externalId`. |
| `data/magnit-cosmetic/normalized-products.jsonl` | 2801 | **Источник правды по контенту** (brand, name, category, imageUrl, rawComposition, sourceUrl, breadcrumbs). Хардлинк на `olegon-api-standalone/data/normalized-products.jsonl`. |

Производные `strong.jsonl` / `ambiguous.jsonl` / `errors.jsonl` — точные
подмножества matches, **не используются**.

### 2.2 Числа текущего среза

- 2133 строки, 2119 уникальных `externalId` (14 дублей — последняя строка
  побеждает, семантика `resume.ts`).
- `status`: `strong` **615**, `ambiguous` 1494, `error` 24 (→ 10 после дедупа).
- `selectedBarcode IS NOT NULL` ровно у 615 = ровно у `strong`.
- 2114 из 2119 `externalId` находятся в `normalized-products.jsonl`;
  **5 «сирот»** из более раннего входного файла → должны попасть в отчёт как
  `orphan`, не в ошибки.
- 687 из 2801 товаров ещё не обработаны OlegON → следующий прогон даст ~500 EAN.
- Последний прогон остановлен circuit-breaker'ом (5 ошибок подряд).

### 2.3 Ключ соединения

Везде — голый `externalId` (`"1000000023"`). Префикс `mc:` встречается
**только** в поле `barcode` (`normalized-products.jsonl`) и
`product.barcode` (`matches.jsonl`). Константа —
`scripts/magnit-cosmetic/config.ts:36 BARCODE_PREFIX`.

`join(matches[status=strong].externalId, normalized.externalId)` →
всё, что нужно для импорта. Цены нет ни в одном файле; объём/производитель
есть только в raw-скрейпе (~111 из 2801) и в нормализованный слой не попали.

---

## 3. Ключевая находка: два независимых каталога

```
                       ┌─────────────────────────────┐
scrape/import ────────▶│ public."Product"            │──▶ поиск (pg_trgm)
                       │ + Ingredient                │──▶ сканер (findUnique barcode)
                       │ + ProductIngredient         │──▶ /product/[barcode]
                       └─────────────────────────────┘──▶ legacy compatibility
                                                             (in-code KB)

                       ┌─────────────────────────────┐
scrape ───────────────▶│ NationalCatalogRawProduct   │
                       │   WHERE source =            │
                       │   'national_catalog'  ◀──── ЖЁСТКИЙ ФИЛЬТР
                       └──────────────┬──────────────┘
                                      ▼ MV refresh
                       ┌─────────────────────────────┐
                       │ dm.dm_products              │
                       │ dm.product_ingredient_...   │──▶ DM compatibility
                       │ dm.product_canonical        │──▶ РЕКОМЕНДАЦИИ
                       │ dm.reco_profile_feed        │    (единственный источник)
                       └─────────────────────────────┘
```

Доказательства:

- `sql/dm/20_dm_products.sql:41` — `FROM "NationalCatalogRawProduct" r WHERE r.source = 'national_catalog'`.
- `lib/db/repositories/dm-recommendations.ts` — все шесть запросов
  (`getRecoSeed:108`, `getRecoSeedCandidates:150,168`,
  `getRecoProfileCandidates:208,220`, `getRecoDebugCounts:236`) читают
  исключительно `dm.*`. Ни одной ссылки на `"Product"`.
- `lib/recommendations/service.ts:33-38` — вызывает только эти репозитории
  плюс `getDmCompatibilityInputs` (тоже DM-only).

**Следствие:** `scripts/import-caretobeauty-products.ts` пишет только в
`public."Product"` — все эти товары сегодня невидимы для рекомендаций.
Новый pipeline эту ошибку не повторяет.

**Решение:** dual-write. `NationalCatalogRawProduct` уже де-факто generic —
`source String`, `payload Json`, `sourceUrl String @unique`. Пишем магнит с
`source = 'magnit_cosmetic'` и меняем один `WHERE` в
`sql/dm/20_dm_products.sql` на `r.source = ANY($SOURCES)`.
Prisma-миграция не требуется, таблица не переименовывается (правило
«минимум миграций»).

---

## 4. Целевая архитектура

### 4.1 Структура

```
scripts/catalog-import/
├── index.ts               CLI: catalog-import <source> [stage] [flags]
├── types.ts               CanonicalImportRecord, ImportSource, StageStats, LedgerLine
├── sources/
│   ├── registry.ts        SOURCES: Record<string, ImportSource>
│   ├── magnit-olegon.ts   ← первый adapter (join matches × normalized)
│   └── README.md          как добавить источник (чек-лист из 4 пунктов)
├── stages/
│   ├── 10-resolve.ts      adapter → CanonicalImportRecord[] (+ фильтр status)
│   ├── 20-match.ts        5-тировая проверка существования
│   ├── 30-images.ts       скачивание/кэш изображений
│   ├── 40-product.ts      upsert public."Product"
│   ├── 50-raw.ts          upsert NationalCatalogRawProduct (DM-контракт)
│   ├── 60-ingredients.ts  Ingredient + ProductIngredient
│   └── 70-refresh.ts      ANALYZE + refresh DM MV
├── lib/
│   ├── ledger.ts          append-only JSONL + last-wins (обёртка resume.ts)
│   ├── ingredient-writer.ts  ЕДИНЫЙ резолвер INCI → Ingredient/ProductIngredient
│   ├── matcher.ts         тиры 1..5 + buildProductKeys (temp-таблица)
│   └── report.ts          агрегация статистики → summary.json + Markdown
└── README.md
```

### 4.2 Контракт источника

Один интерфейс. Всё, что специфично для Магнита/ЗЯ/Лэтуаль/Ozon, живёт
в одном файле в `sources/`.

```ts
interface ImportSource {
  key: string;                 // 'magnit_cosmetic' → Product.source
  externalIdPrefix?: string;   // 'mc:' — плейсхолдер-баркод, если был
  dataDir: string;             // где искать входные файлы
  // Отдаёт готовые к импорту записи. Ленивый async-итератор:
  // источник любого размера (10 / 500 / 5000) обрабатывается потоково.
  resolve(opts: ResolveOpts): AsyncIterable<CanonicalImportRecord>;
}

interface CanonicalImportRecord {
  sourceKey: string;
  externalId: string;          // голый id источника
  ean: string;                 // ВАЛИДНЫЙ EAN — записи без него не доходят сюда
  brand: string;
  name: string;
  category: string | null;     // сырая подсказка, маппится через CATEGORY_CASE
  descriptionRu: string | null;
  compositionRaw: string | null;
  sourceImageUrl: string | null;
  sourceUrl: string;           // уникален в рамках источника → ключ raw-таблицы
  breadcrumbs: string[];
  emoji: string | null;
  confidence: number;          // score матчинга EAN (для отчёта и гейтов)
  raw: unknown;                // исходная запись, кладётся в payload
}
```

**Добавление нового источника = 4 шага, pipeline не меняется:**

1. Написать `sources/<name>.ts` с `resolve()`.
2. Зарегистрировать в `sources/registry.ts`.
3. Добавить `source` в список DM-фильтра в `sql/dm/20_dm_products.sql`.
4. При необходимости — добавить breadcrumb-строки источника в
   `CATEGORY_CASE` / DM-маппинг категорий.

### 4.3 Adapter магнита (`sources/magnit-olegon.ts`)

```
1. Пройти matches.jsonl потоком → Map<externalId, lastLine>   (last-wins)
2. Оставить только status === 'strong' && isValidEan(selectedBarcode)
3. Пройти normalized-products.jsonl потоком
     если externalId есть в Map → yield CanonicalImportRecord
4. Остаток Map (нет в normalized) → yield как orphan-события в леджер
```

Оба файла читаются `streamJsonl` — память O(число strong), а не O(размера файла).
`isValidEan` берём из `scripts/magnit-cosmetic/normalize.ts` (или `dm.is_valid_ean`).

---

## 5. Стадии

Стадии независимы и запускаются как по отдельности, так и цепочкой
(`catalog-import magnit_cosmetic all`). Каждая читает состояние из БД/ФС,
пишет строку в леджер и может быть прервана в любой момент.

### Stage 10 — resolve

Adapter → поток `CanonicalImportRecord`. Отсекает всё, что не `strong`.
Счётчики: `inputTotal`, `strong`, `nonStrong`, `orphan`, `invalidEan`.

### Stage 20 — match (проверка существования)

Пять тиров, по порядку, первый сработавший побеждает:

| Тир | Проверка | Результат | Действие |
|---|---|---|---|
| 1 | `Product.barcode = ean` (unique index) | `EXISTS_BY_BARCODE` | не импортировать; при `--enrich` дописать недостающие поля/состав |
| 2 | `Product.source = X AND externalId = Y` | `EXISTS_BY_EXTERNAL_ID` | повторный прогон того же источника → update по merge-правилам |
| 3 | `Product.barcode = '<prefix><externalId>'` | `PLACEHOLDER_UPGRADE` | **апгрейд плейсхолдера на настоящий EAN** (после проверки, что EAN свободен) |
| 4 | `brand_key + name_key + volume` совпали | `SUSPECT_DUPLICATE` | **не импортировать, только в отчёт** |
| 5 | `similarity(name_key) >= 0.60` внутри того же `brand_key` | `REVIEW_CANDIDATE` | **только в отчёт** |
| — | ничего не совпало | `NEW` | импортировать |

Отдельный терминальный статус: `EAN_CONFLICT` — EAN уже занят товаром с
другим `source`/`externalId`. Не вставляем, не перезаписываем, пишем в отчёт.

**Реализация тиров 4–5** (переработана после statement timeout на каталоге
63 тыс. товаров в первом production dry-run):

Причина отказа — `dm.brand_key(p.brand)` в `WHERE` по всей таблице `Product`.
Внутри `brand_key` → `norm_brand` → `is_garbage_brand` с несколькими
`regexp_replace` на строку; 63 тыс. вызовов не укладывались в таймаут.

Что сделано:

1. **Дешёвый предфильтр бренда.** Кандидаты отбираются по
   `regexp_replace(translate(lower(brand),'ё','е'),'[^a-zа-я0-9]+','','g')` —
   один regexp на строку. Точные `dm.*`-ключи считаются только на выживших.
   Корректность: равенство `dm.brand_key` **влечёт** равенство дешёвого
   ключа (`norm_brand` отличается от исходной строки лишь удалением `™®©«»"`
   и схлопыванием пробелов — всё это дешёвый ключ удаляет тоже), значит
   предфильтр даёт надмножество. Проверено на 166 реальных брендах:
   0 нарушений инварианта, 0 пустых ключей.
2. **Батчи.** Вход режется по `--dup-batch-size` (дефолт 400); каждый батч —
   отдельная короткая транзакция с одним проходом по `Product`. 612 записей →
   2 батча, 5000 → 13. Длинных транзакций не возникает.
3. **Индексы на temp-таблице кандидатов**: btree по `bk` и GIN-триграммный по
   `nk`, плюс `ANALYZE`. Без них `LATERAL` вырождался в полный перебор.
4. **Индексируемый fuzzy.** Вместо `similarity(a,b) >= порог` используется
   оператор `%`, порог задаётся `SET LOCAL pg_trgm.similarity_threshold`.
5. **`AS MATERIALIZED`** на CTE входных записей — иначе PostgreSQL
   инлайнил бы её и пересканировал `Product` на каждую входную строку.
6. **Таймаут только локальный.** `SET LOCAL statement_timeout` действует лишь
   в рамках транзакции батча; глобальные настройки PostgreSQL не меняются.
   Дефолт поднят с 30 с до 60 с, флаг `--statement-timeout-ms`.

Отказ отдельного батча не роняет стадию (тиры 4–5 — advisory): его записи
попадают в счётчик `state.duplicateCheckSkipped`, остаются `NEW`, и отчёт
явно помечает, что **NEW не окончателен**. Процесс завершается с
exit code 3. Счётчик обязан быть доведён до нуля перед write-стадиями.

Ключи считаются теми же функциями `dm.brand_key` / `dm.name_key` /
`dm.extract_volume`, что и весь каталог, — иначе ключи разъедутся.

Тир 3 — не теоретический: `scripts/magnit-cosmetic/stage-import.ts` мог уже
залить товары с `mc:<externalId>`. Проверить фактическое состояние БД
перед первым прогоном (`SELECT count(*) FROM "Product" WHERE barcode LIKE 'mc:%'`).

### Stage 30 — images

Переиспользуем схему `stage-images.ts` / `migrate-product-images.ts` без изменений:

- **Хранение:** `$SKINLY_STORAGE_DIR ?? ./storage/product-images`,
  разложение `<sha256(url)[0:2]>/<[2:4]>/<sha256(url)>.<ext>`.
  На проде — бинд `/opt/skinly-storage/product-images`
  (`docker-compose.yml:111`), отдаётся Caddy (`deploy/product-images.Caddyfile`),
  не Next.js.
- **Именование:** ключ — **sha256 исходного URL**, не externalId. Это и есть
  кэш: один и тот же URL никогда не качается дважды — ни в повторном
  прогоне, ни между источниками.
- **Skip:** `findExisting(url)` проверяет все известные расширения; файл
  ≥ `IMAGE_MIN_BYTES` (100 байт) = «уже есть» → `skipped++`, без HTTP.
- **Атомарность:** запись в `.part` → `rename`. Прерывание не оставляет
  битых файлов, которые пройдут skip-проверку.
- **Ошибки:** append в `<source>-images-failed.jsonl`; запись сохраняет
  внешний URL, поэтому следующий прогон повторит попытку автоматически.
- **Публичный URL:** `${SKINLY_PUBLIC_BASE_URL}/product-images/<rel>`.

Отличие от текущей реализации: делаем ограниченный пул параллелизма
(`--concurrency`, дефолт 4) вместо строго последовательной загрузки —
2801 картинка × 150 мс задержки = ~7 минут только на sleep.

### Stage 40 — product

`upsertProduct` из `scripts/magnit-cosmetic/db.ts` — переносим в
`catalog-import/lib/` без изменения merge-правил (они уже правильные):

- barcode меняется **только** `<prefix><externalId>` → настоящий EAN, после
  проверки занятости; настоящий barcode не перезаписывается никогда;
- `brand = "Unknown"` не затирает известный бренд;
- `category = OTHER` не понижает более точную (кроме `--force`);
- локализованный `imageUrl` (`/product-images/…`) не затирается внешним;
- `sourceImageUrl` заполняется, но не обнуляется;
- `descriptionEn` не трогается.

После миграции `@@unique([source, externalId])` заменяем `findFirst`+write на
настоящий `prisma.product.upsert` → операция становится атомарной.

Категория: маппинг из `breadcrumbs` через **единый** `CATEGORY_CASE`,
а не через `magnit-cosmetic/categories.ts`.

### Stage 50 — raw (DM dual-write)

`prisma.nationalCatalogRawProduct.upsert({ where: { sourceUrl } })` —
`sourceUrl` уже `@unique`, поэтому upsert атомарен и идемпотентен из коробки.

#### Бизнес-ключ raw-записи: детерминированный URI, а не URL страницы

`sourceUrl` — единственный уникальный ключ таблицы, то есть **бизнес-ключ
идемпотентности**. Если он нестабилен, повторный прогон создаст дубль
вместо обновления. URL страницы товара для этой роли не годится:

- у Магнита URL вида
  `https://cosmetic.magnit.ru/product/1000000023-gillette_mach3_turbo_aloe_kassety_4_sht_prokter_4_20`
  содержит **slug**, который меняется при переименовании товара
  в карточке ритейлера;
- встречаются UTM-хвосты, разные схемы (`http`/`https`), `www`,
  завершающий слэш, процентное кодирование кириллицы;
- у части источников (агрегаторы, выгрузки, API без веб-карточки)
  публичного URL нет вообще.

**Правило: `sourceUrl` = детерминированный внутренний URI, вычисляемый из
`(sourceKey, externalId)` и ничего больше.**

```
businessUri(record) = `${sourceKey}://product/${externalId}`
```

Примеры:

```
magnit_cosmetic://product/1000000023
caretobeauty://product/5391520946851
goldapple://product/19000158851
national_catalog://product/<id>          ← существующие записи НЕ трогаем
```

Свойства: стабилен при любом переименовании товара, не зависит от
доступности сайта, одинаково работает для источников без веб-карточки,
и однозначно обратим (`externalId` извлекается из URI).

Реальный URL страницы **не теряется** — он кладётся в
`payload.sourceUrl` (для отладки, для провайдеров INCI-обогащения и для
ручной проверки) и, если понадобится, может быть перезаписан при
следующем прогоне без последствий для идемпотентности.

Ограничения и следствия:

- `businessUri` формирует **общий код pipeline**, а не adapter — adapter
  отдаёт только `sourceKey` и `externalId`. Это исключает расхождение
  форматов между источниками.
- `externalId` обязан быть стабильным идентификатором источника. Если у
  источника его нет (встречается у выгрузок без id), adapter обязан
  вычислить детерминированный суррогат — `sha1(brand_key|name_key|volume)` —
  и явно пометить запись `externalIdSynthetic: true`, чтобы это было видно
  в отчёте. Использовать порядковый номер строки файла запрещено: он
  меняется между выгрузками.
- Существующие записи `national_catalog` мигрировать **не нужно**: у них
  свой `sourceUrl`, DM читает их по тем же правилам, коллизий с новой
  схемой нет (разные префиксы).
- В `20_dm_products.sql` `raw_source_url` используется только как
  справочное поле — переход на URI ничего в DM не ломает.

`payload` **обязан** соответствовать контракту, который читает
`sql/dm/20_dm_products.sql`:

| Ключ payload | Куда идёт в DM |
|---|---|
| `title` | `product_name_normalized`, `volume` |
| `brand` | `brand_normalized`, `brand_key` |
| `imageUrl` | `image_url` (+10 к `quality_score`) |
| `compositionRaw` | `ingredients_normalized` (+15 к `quality_score`) |
| `categoryPath[]` | `categoryPath->>1` → `lvl2` → категория |

Плюс `barcode` (колонка), `source = '<sourceKey>'`, `scrapedAt`.

⚠️ **`categoryPath[1]`** (второй элемент) — у магнита breadcrumbs вида
`["Уход","Мужчинам","Для бритья"]` дают `lvl2 = "мужчинам"`, что не входит в
`CASE` и схлопнется в `'Прочее'` → товар отсечётся гейтом
`category <> 'Прочее'` в `reco_profile_feed`. Решения: (а) расширить `CASE`
в `20_dm_products.sql` магнитовскими значениями lvl2, либо (б) адаптеру
подкладывать в `categoryPath` нормализованный путь так, чтобы `[1]` попадал
в известный словарь. **Рекомендация — (а)**: маппинг остаётся в DM, как
предписывает `docs/dm-layer-design.md` («чистка живёт в DM, не в парсере»).

### Stage 60 — ingredients

Единый writer (`lib/ingredient-writer.ts`), собранный из четырёх текущих копий:

```
compositionRaw
  → stripSegmentLabels()          (из import-manual-ingredients.ts:107)
  → SELECT dm.norm_ingredients($1) (SQL — единый источник правды по inci-ключам)
  → токены длиной 2..200, дедуп с сохранением порядка
  → prisma.ingredient.findMany({ where: { inci: { in: batch } } })  чанк 1000
  → недостающие: createMany({ skipDuplicates: true }, displayNameRu/En = titleCase)
  → перечитать id
  → preload существующих связей в Set<"productId|ingredientId">      чанк 500
  → createMany ProductIngredient({ position: i + 1, skipDuplicates: true })
```

Идемпотентность гарантирована на уровне схемы: `Ingredient.inci @unique`,
`ProductIngredient @@id([productId, ingredientId])`. Повторный прогон даёт
created = 0. Дополнительно (как в `normalize-national-catalog.ts`) чиним
`position`, если он изменился, — батчевые импортёры этого не делают.

Валидация: `isLikelyInci()` из `scripts/caretobeauty/parser.ts:206`, чтобы
маркетинговый текст не попадал в `Ingredient`. У магнита `rawComposition`
заполнен у 2762 из 2801 — качество разное, гейт обязателен, иначе засорим
таблицу `Ingredient` (в ней уже 73 440 строк, см. `docs/ingredient-dedup-plan.md`).

### Stage 70 — refresh

```sql
ANALYZE "Product";                              -- планировщик pg_trgm после bulk
SELECT dm.refresh_dm_products();
SELECT dm.refresh_product_ingredient_features();
SELECT dm.refresh_reco_candidates();            -- product_canonical + reco_profile_feed
```

Порядок обязателен (`sql/dm/34_reco_candidates.sql:110-113`). Все три —
`REFRESH MATERIALIZED VIEW CONCURRENTLY`, приложение не блокируется.

Выносим в `npm run catalog:refresh-dm`. Сегодня в репозитории нет ни одного
автоматического вызова этих функций — это отдельный баг, который стадия
закрывает.

---

## 6. Что обновить после импорта — полный чек-лист

Работает **сразу**, без действий:

| Механизм | Почему |
|---|---|
| Сканер | `app/actions/products.ts:21-43` → `findUnique({ barcode })` по unique-индексу |
| Карточка `/product/[barcode]` | `page.tsx:63-85`, `findUnique` по `id` или `barcode` |
| Поиск | `lib/db/repositories/product.ts` — GIN/pg_trgm индексы обновляются на INSERT |
| Legacy compatibility | движок читает только `Ingredient.inci` (`adapters.ts:220-224`), KB в коде |
| Избранное / история / отзывы | обычные FK на `Product.id` |

Требует явных действий:

| Механизм | Что сделать |
|---|---|
| **Рекомендации** | Stage 50 (raw dual-write) + Stage 70 (refresh трёх MV) + расширенный `WHERE source` в `20_dm_products.sql` |
| **DM compatibility** (`USE_DM_COMPATIBILITY=1`) | то же самое; иначе `resolve-compatibility.ts:70-78` тихо падает на legacy-путь |
| Планировщик Postgres | `ANALYZE "Product"` после bulk-вставки — иначе Bitmap Index Scan → Seq Scan (задокументированная регрессия 3.2 с) |
| Reco-кэш в памяти | `lib/recommendations/cache.ts` — TTL 10 мин, либо рестарт web |
| Compat-кэш в памяти | `lib/compatibility/compat-cache.ts` — TTL 10 мин, либо рестарт |
| Мемо `hasRecoMvs` | `dm-recommendations.ts:30-59` — мемоизируется на процесс навсегда; **если MV создавались при живом сервере — рестарт обязателен** |
| CDN/edge | `lib/api/respond.ts:27` — `s-maxage=60, swr=300`, ≤6 мин |

Гейты, которым товар должен удовлетворять, чтобы попасть в `reco_profile_feed`
(`sql/dm/34_reco_candidates.sql:88-94`, дублируются в
`dm-recommendations.ts:61-69` — при изменении править оба места):

- валидный EAN;
- `image_url` не NULL и не матчит `1x1|placeholder|no[-_]image|default`;
- `brand_normalized` не NULL;
- `category <> 'Прочее'`;
- `quality_score >= 50`;
- `recognized_ratio >= 0.3`;
- дополнительно — попасть в top-500 по `(quality_score, recognized_ratio)`.

Для товара Магнита с настоящим EAN, брендом, именем, картинкой, составом и
распознанной категорией `quality_score = 100`. Реальный риск —
`recognized_ratio >= 0.3`: он зависит от покрытия `dm.ingredient_aliases`
(~46 канонических ингредиентов). Ожидаемо часть товаров отсечётся. Это
измеряется на dry-run и лечится расширением
`lib/compatibility/ingredients.ts` + `sql/dm/31_seed_ingredient_aliases.sql`
(источник правды именно в таком порядке — `31_seed…sql:4-5`).

---

## 7. Идемпотентность и resume

Идемпотентность **не полагается на леджер** — она следует из ограничений БД
и адресации файлов. Леджер только ускоряет и даёт отчёт.

| Сущность | Гарантия |
|---|---|
| Product | `barcode @unique` + `@@unique([source, externalId])` + upsert с merge-правилами |
| Ingredient | `inci @unique` + `createMany({ skipDuplicates: true })` |
| ProductIngredient | `@@id([productId, ingredientId])` + `skipDuplicates` |
| Raw-запись | `sourceUrl @unique`, где `sourceUrl` = детерминированный `businessUri` (Stage 50) + `upsert` |
| Изображение | имя = sha256 исходного URL; существующий файл ≥100 байт = skip |
| Внешние идентификаторы | `source + externalId`; при необходимости пула EAN — `scrape.external_product_identifiers` с `UNIQUE (source, ean)` |

**Леджер** — `data/catalog-import/<source>/ledger.jsonl`, append-only,
одна строка на запись:

```json
{"runId":"…","ts":"…","source":"magnit_cosmetic","externalId":"1000000023",
 "ean":"3014260274917","stage":"product","outcome":"created",
 "productId":"c…","imageStatus":"downloaded","ingredients":{"created":3,"linked":12},
 "error":null}
```

Семантика чтения — `loadLastStatus` из `scripts/olegon-api/resume.ts`:
последняя строка по ключу побеждает.

### 7.1 Леджер не является основанием для пропуска

**Правило: ground truth — только PostgreSQL и файловое хранилище.
Леджер — журнал наблюдений, а не источник истины.**

Леджер может расходиться с реальностью в обе стороны:

- запись есть, а данных нет — процесс упал между `INSERT` и `appendJsonl`;
  БД откатилась; кто-то удалил товар вручную; картинку стёрли с диска;
  прогон делался на другом окружении (staging → prod) тем же файлом;
- записи нет, а данные есть — леджер потеряли/не перенесли, товар пришёл
  из другого источника или из старого `stage-import.ts`.

Поэтому запрещено: `if (ledger.has(externalId)) continue;`

Допустимо: леджер сужает **множество кандидатов на проверку** и наполняет
отчёт, но решение о пропуске принимает только верификация факта.

```
для каждой записи:
  hint = ledger.get(externalId)              // подсказка, не решение

  // Обязательная верификация в БД — выполняется ВСЕГДА
  state = verifyState(record)                // §7.2, батчами
  //   → { product: found|missing, raw: found|missing,
  //        ingredients: linked|missing|n/a, image: present|missing|n/a }

  if (state.complete) → outcome = 'already_complete'   // пропуск обоснован
  else                → доделать недостающие стадии

  if (hint === 'created' && !state.complete)
      → LEDGER_DRIFT: в отчёт, обработать как незавершённую запись
```

`verifyState` не делает N запросов на N товаров: перед батчем (500 записей)
одним `findMany` подтягиваем `Product` по `barcode IN (...)` и по
`(source, externalId)`, одним — `NationalCatalogRawProduct` по
`sourceUrl IN (...)`, одним — `ProductIngredient` по `productId IN (...)`.
Стоимость проверки — 3–4 запроса на 500 записей, дешевле любого риска
рассинхронизации.

Проверка изображения — `stat()` файла по sha256-пути (см. Stage 30),
а не строка леджера. Файл < `IMAGE_MIN_BYTES` считается отсутствующим.

**Что считается drift'ом.** Drift — не «состояние отличается от ожидаемого»,
а «журнал утверждал то, из-за чего мы бы ошибочно пропустили запись, и это
оказалось неправдой». Единственный такой случай: журнал говорит `COMPLETE`,
а фактически запись не завершена.

Drift'ом **не** является:

- пустой журнал или отсутствие записи по `externalId` — мы ничего не
  утверждали. **Первый прогон обязан давать `ledgerDrift = 0` при любом
  состоянии БД**;
- существующий `Product` без `raw` / `ingredients` — это штатный `PARTIAL`
  (товар давно заведён другим импортёром). Журнал тут ни при чём;
- журнал говорил `PARTIAL`, стало `COMPLETE` — нормальное продвижение;
- `BLOCKED` — решение матчера текущего прогона.

Ненулевой `ledgerDrift` означает прерванный прогон (строка в журнал
записалась, транзакция откатилась), ручное удаление данных или запуск тем же
журналом на другом окружении.

Флаги `--retry-errors`, `--retry-suspects`, `--force` влияют только на то,
что делать с уже верифицированным состоянием, и не отключают верификацию.

### 7.2 Partial-state model для dual-write

Импорт одной записи — это несколько независимых записей в разные места.
Между ними процесс может умереть. Поэтому у записи есть не два состояния
(«есть»/«нет»), а решётка состояний по обязательным стадиям.

**Обязательные стадии (mandatory):**

| Стадия | Артефакт | Критерий выполненности |
|---|---|---|
| 40 product | `public."Product"` | строка с `barcode = ean` **и** `source`/`externalId` записи |
| 50 raw | `NationalCatalogRawProduct` | строка с `sourceUrl = businessUri` (§ Stage 50) и непустым `payload` |
| 60 ingredients | `ProductIngredient` | ≥1 связь для `productId` **либо** обоснованный `n/a` |

**Необязательные (optional):** 30 images. Отсутствие картинки не блокирует
импорт — товар просто не пройдёт reco-гейт `image_url IS NOT NULL` и будет
учтён в отчёте.

`ingredients = n/a` допустим **только** когда `compositionRaw` пуст или
не прошёл `isLikelyInci` — этот факт фиксируется в леджере как
`ingredients: "na_no_composition"` и считается терминальным. Ошибка парсинга
или падение записи `n/a` **не** даёт: это `missing`.

Терминальные состояния записи:

```
COMPLETE      product ✓  raw ✓  ingredients ✓|n/a     → пропуск при следующем прогоне
PARTIAL       выполнена часть обязательных стадий     → дозаполнить недостающее
NOT_STARTED   ни одной                                → полный импорт
BLOCKED       ean_conflict / suspect_duplicate / …    → не импортировать, в отчёт
```

`PARTIAL` — нормальное, ожидаемое состояние после прерывания, а не ошибка.
Следующий прогон доделывает **только недостающие стадии**: если `Product`
уже есть, а `raw` нет — выполняется Stage 50 и Stage 60, Stage 40
возвращает `unchanged`.

**Гейт Stage 70.** Refresh DM-вьюх запрещён, если по итогам прогона остались
записи в состоянии `PARTIAL`:

```
if (stats.partial > 0 && !flags.allowPartialRefresh) {
  → Stage 70 НЕ выполняется
  → exit code 2
  → в отчёт: сколько PARTIAL, по каким стадиям, команда для дозапуска
}
```

Обоснование: `dm.dm_products` строится из raw, а `product_ingredient_features`
— из `ingredients_normalized` того же raw. Refresh на полпути публикует в
рекомендации товары с неполными данными; из-за гейтов
(`quality_score >= 50`, `recognized_ratio >= 0.3`) они либо исчезнут при
следующем refresh, либо попадут в ленту с пустым составом. И то и другое —
нестабильная выдача для пользователя.

Флаг `--allow-partial-refresh` существует для отладки и для случая, когда
остаток `PARTIAL` объяснён и принят осознанно. В отчёт при этом пишется
явное предупреждение.

`BLOCKED`-записи гейт не блокируют — они по определению не должны попасть
в каталог.

**Отказоустойчивость:**

- нет глобальной транзакции — по конвенции `normalize-national-catalog.ts`
  («upsert'ы атомарны сами по себе и идемпотентны при retry»);
- транзакция только внутри одной записи, где нужна связность
  Product + Ingredient + ProductIngredient;
- per-record `try/catch` → `errors++`, запись в леджер, продолжаем;
- **circuit breaker**: N ошибок подряд (дефолт 10) останавливает стадию с
  ненулевым exit code — приём из `stage-barcodes.ts` (`CONSECUTIVE_ERROR_LIMIT`);
- SIGINT/SIGTERM → дописать леджер, закрыть Prisma, exit — следующий запуск
  продолжит с той же точки.

**Инкрементальность по объёму.** Входной файл читается потоком, состояние —
`Map<externalId, …>` только по `strong`-записям. 10 / 500 / 5000 товаров
обрабатываются одинаково; ручная подготовка данных не нужна: просто заново
кладём обновлённый `magnit-cosmetic-olegon-matches.jsonl` и запускаем ту же
команду. Новые `strong`-записи обработаются, старые — пропустятся по леджеру.

---

## 8. Отчёт

Три артефакта в `reports/catalog-import/<source>-<runId>/`:

1. **`summary.json`** — машиночитаемый, по конвенции `data/*/summary.json`:

```
input.total                 строк во входном файле
input.uniqueExternalIds     после last-wins дедупа
input.strong                status === 'strong'
input.nonStrong             ambiguous / error / not_found
input.orphan                strong, но нет в normalized-products.jsonl
input.invalidEan            strong с невалидным EAN

match.new                   к импорту
match.existsByBarcode
match.existsByExternalId
match.placeholderUpgrade
match.suspectDuplicate      тир 4 — только отчёт
match.reviewCandidate       тир 5 — только отчёт
match.eanConflict

write.productsCreated
write.productsUpdated
write.productsUnchanged
write.rawUpserted
write.ingredientsCreated
write.ingredientsExisting
write.productIngredientsCreated
write.productIngredientsExisting

images.downloaded
images.skippedExisting       уже были в кэше
images.alreadyLocal
images.noImage
images.failed

state.complete               product ✓ raw ✓ ingredients ✓|n/a
state.partial                выполнена часть обязательных стадий
state.partialByStage         { product, raw, ingredients } — чего не хватает
state.blocked                ean_conflict / suspect_duplicate / review
state.ledgerDrift            леджер расходится с фактом в БД/ФС

errors.total
errors.byStage               { resolve, match, image, product, raw, ingredients }

dm.refreshed                 true/false + длительность каждой MV
dm.skippedReason             'partial_records' если Stage 70 заблокирован гейтом
duration.sec  |  runId  |  startedAt  |  dryRun
```

2. **`candidates.jsonl`** — все `SUSPECT_DUPLICATE` / `REVIEW_CANDIDATE` /
   `EAN_CONFLICT` с обеими сторонами сравнения и confidence, для ручного разбора.

3. **`report.md`** — человекочитаемая сводка + топ-20 примеров каждой
   категории + предупреждения (сколько товаров не пройдёт reco-гейты и почему).

---

## 9. Новые и изменяемые файлы

**Новые:**

```
scripts/catalog-import/**                       (см. §4.1)
sql/dm/20_dm_products.sql                       ← изменяется, не новый
docs/catalog-import-architecture.md             (этот документ)
prisma/migrations/<ts>_product_source_external_id_unique/
```

**Изменяемые:**

| Файл | Изменение |
|---|---|
| `prisma/schema.prisma` | `@@unique([source, externalId])` на `Product` |
| `sql/dm/20_dm_products.sql` | `WHERE r.source = ANY(...)` + магнитовские lvl2 в `CASE` |
| `package.json` | `catalog:import`, `catalog:refresh-dm`, `catalog:report` |
| `CLAUDE.md` | новая фаза в roadmap |

**Переносимые (без изменения логики):**

`magnit-cosmetic/db.ts::upsertProduct`, `magnit-cosmetic/storage.ts`,
`olegon-api/resume.ts` → в `catalog-import/lib/`. Старые пути оставляем
re-export'ами, чтобы не ломать существующие скрипты.

**Депрекация:** `scripts/magnit-cosmetic/stage-import.ts` и
`scripts/magnit-cosmetic/stage-images.ts` заменяются стадиями 30/40 нового
pipeline. Удалять не сразу — пометить в README и оставить на один релиз.

---

## 10. Что НЕ нужно

- ❌ Новые таблицы. `NationalCatalogRawProduct` уже generic;
  `scrape.external_product_identifiers` уже есть на случай пула EAN.
- ❌ Таблица-леджер в Postgres. Идемпотентность выводится из состояния БД.
- ❌ Переименование `NationalCatalogRawProduct` → `RawProduct`.
  Косметика, стоит миграции + правки скрейперов + `20_dm_products.sql`.
- ❌ Колонки `Product.volume` / `price` / `slug` / `normalized_name`.
  Ключи считаются on-the-fly функциями `dm.*`; цены в источнике нет вообще.
- ❌ Новые MV. Четырёх существующих достаточно.
- ❌ Отдельный API/endpoint для импорта. Offline-скрипт, как весь остальной ingest.
- ❌ Изменения в `lib/compatibility/*` (движок), auth, guest mode, demo store,
  сканере, UI. Импорт их не касается.
- ❌ Триггеры в Postgres. В проекте их нет ни одного — refresh делается явно.

**Единственная миграция:** `@@unique([source, externalId])` на `Product`,
аддитивная. Перед применением — проверка на существующие дубли:

```sql
SELECT source, "externalId", count(*) FROM "Product"
WHERE "externalId" IS NOT NULL GROUP BY 1,2 HAVING count(*) > 1;
```

Если дубли есть — сначала разобрать, потом мигрировать.

---

## 11. Риски

| # | Риск | Вероятность | Митигация |
|---|---|---|---|
| R1 | `categoryPath[1]` магнита не попадает в DM-словарь → `'Прочее'` → товары отсечены от рекомендаций | **ПОДТВЕРЖДЁН: 0 / 612** | блокирующий, см. §11.1 |
| R2 | `recognized_ratio < 0.3` из-за узкой `dm.ingredient_aliases` (~46 записей) | **высокая** | измеряется только после Stage 60; расширять `lib/compatibility/ingredients.ts` + `31_seed_ingredient_aliases.sql` итеративно |
| R3 | Загрязнение `Ingredient` маркетинговым текстом (уже 73 440 строк) | средняя | `isLikelyInci` + `stripSegmentLabels` до `dm.norm_ingredients`; порог токенов 2..200. **Измерено: 81.2 % составов проходят гейт, см. §11.2** |
| R4 | EAN-конфликт: тот же EAN у товара из другого источника | средняя | статус `EAN_CONFLICT`, не вставлять, в отчёт; ручной разбор |
| R5 | Ложные дубли по name_key (разный объём одной линейки) | средняя | тиры 4/5 **никогда не мержат** автоматически |
| R6 | В БД уже лежат `mc:`-товары от старого `stage-import.ts` | средняя | тир 3 = целенаправленный апгрейд плейсхолдера; проверить `WHERE barcode LIKE 'mc:%'` до запуска |
| R7 | Расширение `WHERE source` в `20_dm_products.sql` меняет состав рекомендаций для всех пользователей | средняя | сначала `REFRESH` в staging; сравнить `getRecoDebugCounts` до/после; выкатывать вместе с рестартом web |
| R8 | `dm.norm_ingredients` не существует (DM-слой не применён на окружении) | низкая | preflight-проверка как в `import-manual-ingredients.ts` — fatal exit с командой psql |
| R9 | Мемоизация `hasRecoMvs` — сервер не увидит новые MV | низкая | рестарт web после Stage 70 (в runbook) |
| R10 | 5 «сирот» и 14 дублей externalId во входе | низкая | last-wins + отдельный счётчик `orphan`, не ошибка |
| R11 | Обрыв на середине bulk-загрузки картинок | низкая | `.part`→`rename` + sha256-адресация + failed-jsonl; повтор бесплатен |
| R12 | Долгий `REFRESH` на растущем каталоге | низкая | `CONCURRENTLY` (уже так); при росте — вынести в ночной pg_cron |

### 11.1 R1 подтверждён замером: 0 из 612 категорий распознаётся

Прогон `catalog:import magnit_cosmetic --stages resolve` на текущих данных
даёт 612 записей (615 strong − 3 осиротевших, невалидных EAN нет).
Сверка `breadcrumbs[1]` со словарём `lvl2` из `sql/dm/20_dm_products.sql`:

```
распознано: 0 / 612 (0.0 %)

топ значений categoryPath[1] у Магнита:
  105  гигиена            43  лицо              27  глаза
   84  для лица           42  бальзамы и уход   25  стайлинг
   55  мужчинам           42  для тела          22  брови
   46  шампуни            38  губы              12  уход
                          37  окрашивание        4  маникюр и педикюр
                          30  женщинам
```

Словари **полностью не пересекаются**: у national_catalog lvl2 — это
товарные группы ОКПД-стиля («средства и аксессуары для волос»,
«косметические и туалетные средства»), у Магнита — навигационные рубрики
интернет-магазина.

Следствие: без правки `CASE` **все 612 товаров** получат `category = 'Прочее'`,
потеряют 5 баллов `quality_score` и будут отсечены гейтом
`p.category <> 'Прочее'` в `dm.reco_profile_feed`. В рекомендации не попадёт
ни один.

**Устранено** правкой `sql/dm/20_dm_products.sql` (см. §11.3). После неё
распознаётся **595 / 612 (97.2 %)**:

```
214 Лицо   155 Волосы   57 Очищение   47 Парфюм   47 Тело
 31 Полость рта   26 Бритьё и депиляция   18 Дезодоранты   17 Прочее
```

Оставшиеся 17 — осознанно вне витрины: женская гигиена (11),
маникюр/педикюр (4), детская косметика и парфюмерия (2). Для них нет
категории в словаре DM, и к уходу за кожей они не относятся.

### 11.2 R3 измерен: 81.2 % составов проходят гейт качества

```
всего записей:            612
проходят isLikelyInci:    497 (81.2 %)  → ingredients = done
отклонено:                115
  ├ пустой состав:          3   корректный na
  ├ кириллица (не INCI):   49   корректный na («Комплекс пивных дрожжей,
  │                             вытяжка красного перца…»)
  └ латиница:              66   ← вероятные ложноотрицательные
```

**Диагноз оказался другим, чем предполагалось изначально.** Гипотеза «мешает
ведущая сегментная метка» подтвердилась лишь частично. Разбор причин отказа
по 66 латинским записям:

```
25  содержит «;»          ← ЛЕГАЛЬНЫЙ разделитель INCI (dm.norm_ingredients
                            режет по [,;/]), но isLikelyInci считает его
                            признаком маркетинговой фразы
19  больше одной точки    ← «C12-15 alkyl benzoate», «0.5 %», сокращения
15  слово «hydrated»      ← ЛОЖНОЕ срабатывание APP_WORDS на реальном
                            ингредиенте «hydrated silica» (зубные пасты)
 4  меньше 3 запятых      ← короткие, но настоящие составы
 3  слишком короткие
```

Корень в том, что `isLikelyInci` (`scripts/caretobeauty/parser.ts:206`)
писался для **враждебного окружения** — извлечения состава из HTML-страницы,
где рядом лежат маркетинг и инструкции. Там строгость оправдана. У нас вход
принципиально иной: выделенное поле `rawComposition` структурированного
источника. Применять к нему детектор прозы — ошибка выбора инструмента.

**Решение (реализовано в Stage 60):** собственный валидатор
`hasUsableComposition` под структурированный вход. Задача та же — не пустить
в `Ingredient` маркетинг, — но критерии соответствуют формату поля:
латиница преобладает над кириллицей, ≥3 токенов по `[,;/]`, средняя длина
токена ≤4 слов (проза длиннее), есть INCI-маркер, нет маркеров прозы.
`isLikelyInci` остаётся там, где уместен, — на HTML-пути.

Замер после правки: **538 / 612 (87.9 %)**, прирост **+41**. Отклонено 74:
68 кириллических описаний («Комплекс пивных дрожжей, вытяжка красного
перца»), 3 пустых, 3 прочих. Ложных отказов при ручной проверке остатка не
обнаружено.

Известное ограничение: составы, записанные кириллической транслитерацией
INCI, отклоняются. Отличить их от русскоязычного маркетингового описания без
словаря невозможно, поэтому выбран безопасный вариант.

### 11.3 Изменение `20_dm_products.sql` — что именно сделано

Три правки, все обратимые:

1. **Список источников вынесен в CTE `src`.** Было
   `WHERE r.source = 'national_catalog'`, стало `JOIN src ON src.source = r.source`,
   где `src` — `VALUES ('national_catalog'), ('magnit_cosmetic')`.
   Добавление источника = одна строка.
2. **Маппинг категорий стал ветвящимся по источнику.** Ветка
   `national_catalog` скопирована дословно — для существующих товаров
   витрина не меняется ни на одну строку. Ветка `magnit_cosmetic` читает
   `lvl1/lvl2/lvl3` (у Магнита осмысленная категория в третьей крошке).
3. **Исправлен захардкоженный `source`.** В финальном `SELECT` стояло
   `'national_catalog' AS source` — теперь реальный источник строки.

Плюс `dm.norm_cat_level(text)` в `10_dm_functions.sql` — нормализация уровня
пути (lower + ё→е + схлопывание + `''` → NULL), вынесена из заинлайненного
выражения, чтобы все три уровня нормализовались одинаково.

**Микро-изменение поведения:** `dm.norm_ws` внутри `norm_cat_level`
дополнительно схлопывает nbsp (`chr(160)`), чего прежнее inline-выражение
`regexp_replace(…, '\s+', …)` не делало. Эффект односторонний — категория с
неразрывным пробелом теперь может распознаться, тогда как раньше падала в
`'Прочее'`. Ухудшить результат это не может.

**Схлопывание по business_key.** Товар с тем же валидным EAN из разных
источников даёт один `business_key = 'bc:<ean>'` и остаётся одной строкой:
побеждает больший `quality_score`, при равенстве — более свежий `scrapedAt`.
Это значит, что часть магнитовских товаров не добавит новых строк, а
**вытеснит** существующие (и наоборот). Поведение осознанное — один
физический товар = одна витрина, — но масштаб пересечения измеряется только
на реальной БД (см. §11.4).

### 11.4 Прогноз прохождения reco-гейтов

Посчитано офлайн на 612 товарах: воспроизведены `dm.is_valid_ean`,
`dm.is_garbage_brand`, `dm.norm_name`, `dm.norm_ingredients`,
`dm.norm_ingredient_alias`, `dm.quality_score`, новый маппинг категорий и
словарь из `31_seed_ingredient_aliases.sql` (481 алиас).

| Гейт `dm.reco_profile_feed` | Не проходят |
|---|---|
| `barcode IS NOT NULL` | 0 |
| `image_url` не placeholder | 0 |
| `brand_normalized IS NOT NULL` | 0 |
| `category <> 'Прочее'` | 17 |
| `quality_score >= 50` | 0 |
| `recognized_ratio >= 0.3` | 50 |
| **Проходят все гейты** | **558 / 612 (91.2 %)** |

`quality_score`: 586 товаров — 100 баллов, 16 — 95, 9 — 85, 1 — 80.
Ни один не опускается ниже 50, потому что валидный EAN (+30), бренд (+20) и
имя (+20) есть у всех.

`recognized_ratio`: медиана 0.59, среднее 0.56. R2 оказался мягче
опасений — в seed 481 алиас, а не ~46 (46 — это число канонических
ингредиентов, у каждого несколько алиасов). Топ нераспознанных токенов —
готовый список на расширение `31_seed_ingredient_aliases.sql`:
`butylphenyl methylpropional` (42), `talc` (40), `palmitic acid` (37),
`dimethiconol` (31), `steareth` (30), `triethoxycaprylylsilane` (30),
`paraffin` (29), `hydrogen peroxide` (28), `polybutene` (28),
`sodium salicylate` (27).

**Оговорка о точности.** Это прогноз по входным данным, а не замер витрины.
Он не учитывает: (а) схлопывание по `business_key` с существующим каталогом,
(б) `LIMIT 500` в `dm.reco_profile_feed` — в профильную ленту попадёт только
топ-500 по `(quality_score, recognized_ratio)` по **всему** каталогу, а не
только по новым товарам. Оба эффекта измеряются только на реальной БД.

---

## 12. Как сделать процесс максимально безопасным

1. **Dry-run по умолчанию.** Флаг `--apply` обязателен для любой записи —
   конвенция всех import-скриптов проекта (`import-caretobeauty-products.ts`,
   `import-manual-ingredients.ts`, `merge-*.ts`).
2. **Стадии раздельно.** Сначала `resolve` + `match` (только чтение) →
   изучить отчёт → потом `images` → `product` → `raw` → `ingredients`.
3. **Preflight-проверки** до записи: наличие `dm.norm_ingredients`,
   доступность `SKINLY_STORAGE_DIR` на запись, отсутствие дублей
   `(source, externalId)`, применённость миграций.
4. **`--limit N` на первый боевой прогон** — 20 товаров, ручная проверка
   карточек и рекомендаций, потом полный.
5. **Никаких DELETE и никакого затирания.** Pipeline только создаёт и
   дополняет. Ни один существующий barcode, бренд, категория или
   локализованная картинка не может быть ухудшен (merge-правила `db.ts`).
6. **Тиры 4/5 не мержат.** Соответствует политике `merge-caretobeauty.ts` и
   `merge-inn-skin.ts`, где `--apply` явно запрещён.
7. **Бэкап перед первым прогоном** (`pg_dump` таблиц `Product`,
   `Ingredient`, `ProductIngredient`, `NationalCatalogRawProduct`).
8. **Circuit breaker** на N ошибок подряд.
9. **Изменение `20_dm_products.sql` — отдельный, обратимый шаг.** Откат =
   вернуть `WHERE r.source = 'national_catalog'` и сделать refresh.

---

## 13. План внедрения

| Шаг | Что | Проверка |
|---|---|---|
| 1 | Preflight-аудит БД: сколько `mc:%`, сколько дублей `(source, externalId)`, применён ли DM-слой | SQL-отчёт |
| 2 | Миграция `@@unique([source, externalId])` | `prisma migrate deploy` |
| 3 | Каркас `scripts/catalog-import/` + `types.ts` + `sources/registry.ts` | `npm run type-check` |
| 4 | Adapter `magnit-olegon.ts` + Stage 10 | dry-run: 615 strong, 5 orphan |
| 5 | Stage 20 (matcher, 5 тиров) — **только чтение** | отчёт: new / exists / suspect; ручная проверка 20 примеров |
| 6 | Расширить `20_dm_products.sql` (source-фильтр + lvl2 магнита), проверить распределение категорий на staging | `getRecoDebugCounts` до/после |
| 7 | Stage 30 (images) на `--limit 20`, затем полностью | файлы на диске, `images.failed` |
| 8 | Stage 40 + 50 на `--limit 20` → карточка товара, сканер, поиск | вручную в UI |
| 9 | Stage 60 (ingredients) на тех же 20 → compatibility-скор | сравнить с `bench:compat` |
| 10 | Stage 70 refresh + рестарт web → проверить рекомендации | `bench:reco`, `audit:compat` |
| 11 | Полный прогон 615 товаров с `--apply` | `report.md` |
| 12 | Через несколько дней — те же команды на обновлённом файле (+500) | повторный прогон, `created` только по новым |

### 13.1 Unique-миграция: применение и откат

**Применение**

```bash
# 1. Предусловие: убедиться, что дублей нет (миграция иначе упадёт)
psql "$DATABASE_URL" -c "SELECT \"source\", \"externalId\", count(*) \
  FROM \"Product\" WHERE \"externalId\" IS NOT NULL \
  GROUP BY 1,2 HAVING count(*) > 1;"
#    ожидается: (0 rows)

# 2. Бэкап затрагиваемых таблиц
pg_dump "$DATABASE_URL" -t '"Product"' -t '"Ingredient"' \
  -t '"ProductIngredient"' -t '"NationalCatalogRawProduct"' \
  -Fc -f backup-before-unique-$(date +%Y%m%d).dump

# 3. Применить (prod — через tools-контейнер)
docker compose --profile tools run --rm tools npx prisma migrate deploy
#    локально: npx prisma migrate deploy

# 4. Проверить
psql "$DATABASE_URL" -c "\di \"Product_source_externalId_key\""
npm run catalog:preflight     # должен показать индекс как ok
```

**Откат**

```bash
# Индекс аддитивный — снимается одной командой, данные не затрагиваются
psql "$DATABASE_URL" -c 'DROP INDEX IF EXISTS "Product_source_externalId_key";'

# Убрать запись из истории миграций, иначе migrate deploy будет считать её применённой
psql "$DATABASE_URL" -c "DELETE FROM _prisma_migrations \
  WHERE migration_name = '20260802120000_product_source_external_id_unique';"

# Вернуть schema.prisma: убрать строку @@unique([source, externalId], …) из model Product
npx prisma generate
```

Откат безопасен в любой момент: индекс ничего не переписывает, а
`upsertProduct` до сих пор работает через `findFirst` → write и от индекса
не зависит (он лишь делает операцию атомарной).

### 13.2 Изменение DM-слоя: применение и откат

```bash
# Применение (порядок обязателен)
psql "$DATABASE_URL" -f sql/dm/10_dm_functions.sql     # + dm.norm_cat_level
psql "$DATABASE_URL" -f sql/dm/20_dm_products.sql      # пересоздаёт MV
psql "$DATABASE_URL" -f sql/dm/32_product_ingredient_features.sql
psql "$DATABASE_URL" -f sql/dm/34_reco_candidates.sql
docker compose restart web                             # сбросить мемо hasRecoMvs

# Откат: вернуть файл из git и переприменить
git checkout HEAD~1 -- sql/dm/20_dm_products.sql sql/dm/10_dm_functions.sql
psql "$DATABASE_URL" -f sql/dm/20_dm_products.sql
psql "$DATABASE_URL" -f sql/dm/32_product_ingredient_features.sql
psql "$DATABASE_URL" -f sql/dm/34_reco_candidates.sql
```

⚠️ `20_dm_products.sql` начинается с `DROP MATERIALIZED VIEW IF EXISTS`, то
есть на время пересборки витрина недоступна, а зависимые MV придётся
пересоздать (`32`, `34`). Выполнять в окно низкого трафика. Пока
`NationalCatalogRawProduct` не содержит записей `magnit_cosmetic`, изменение
DM-слоя **не меняет выдачу**: новый источник просто не даёт строк.

### 13.3 Команды pipeline

```bash
# dry-run, только анализ
npm run catalog:import -- magnit_cosmetic --stages resolve,match

# импорт
npm run catalog:import -- magnit_cosmetic --stages all --apply --limit 20
npm run catalog:import -- magnit_cosmetic --stages all --apply

# после импорта
npm run catalog:refresh-dm
docker compose restart web
```

---

## 14. Приложение: связанные документы

- `docs/dm-layer-design.md` — архитектура DM (Silver) слоя, business_key,
  правило «чистка живёт в DM, не в парсере».
- `docs/recommender-audit.md` — основа канонического слоя ингредиентов.
- `docs/ingredient-dedup-plan.md` — 73 440 `Ingredient` / 1.12 M связей,
  почему важен гейт качества на вставке.
- `docs/barcode-pipeline-plan.md` — план получения EAN для 2127 товаров Магнита.
- `scripts/magnit-cosmetic/README.md` — текущий 5-стадийный pipeline.
