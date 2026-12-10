# olegon-api-enrich (standalone)

Автономный CLI для поиска EAN-штрихкодов каталога «Магнит Косметик» через
официальный платный API [barcodes.olegon.ru](https://olegon.ru/showthread.php?t=26421).
Не зависит от репозитория Skinly — всё нужное лежит в `src/shared/`
(копии боевых утилит Skinly: EAN-валидация, скоринг, query-builder, JSONL).

## Установка и запуск

```bash
npm install

# входной каталог (2801 товар) кладём в data/
mkdir -p data
cp /path/to/normalized-products.jsonl data/

# план без единого API-запроса
npm run enrich -- --dry-run --limit 20

# тест на 5 товарах (запросы ПЛАТНЫЕ, только с VPS)
OLEGON_API_KEY='КЛЮЧ' npm run enrich -- --limit 5

# ещё 20, без повтора уже обработанных
OLEGON_API_KEY='КЛЮЧ' npm run enrich -- --limit 20 --resume

# полный проход (без --all запрещён)
OLEGON_API_KEY='КЛЮЧ' npm run enrich -- --all --resume
```

Юнит-проверки (без сети): `npm run check`. Type-check: `npm run type-check`.

## Вход

`data/normalized-products.jsonl` — JSONL, используются поля `barcode`
(`mc:<id>` — обрабатывается; настоящий EAN — пропускается), `brand`, `name`,
`externalId`.

## Выход (`data/out/`)

- `magnit-cosmetic-olegon-matches.jsonl` — основной append-only результат
  (последняя строка на externalId побеждает);
- `…-strong.jsonl` / `…-ambiguous.jsonl` / `…-not-found.jsonl` /
  `…-errors.jsonl` / `…-summary.json` — перегенерируются в конце прогона.

Первые 3 сырых ответа каждого endpoint'а сохраняются в `data/debug/api-enrich/`
для сверки реальной схемы API.

## Card-стратегия (экономия попыток)

Поиск стоит 1 попытку, карточка — 2. Карточка не влияет на score (только
даёт EAN), поэтому итог симулируется сразу после search:

- симуляция = matched → открывается **одна** карточка победителя (+fallback
  до `--max-cards`, если карточка без валидного EAN);
- симуляция = ambiguous → **0 карточек**; исключение — twin-check
  (`--twin-cards`, default 2): топ-кандидаты с идентичными SKU-сигнатурами
  (объём/оттенок/вид/форма) — вероятные дубликаты одной карточки, их EAN
  могут схлопнуться в strong; при расхождении EAN — ранний стоп;
- симуляция = not_found → 0 карточек.

Карточки кэшируются в `data/cache/cards.json` (персистентно — повторные
прогоны и `--retry-*` не платят за уже открытые карточки). Поле `cardPlan`
в каждой строке результата (`winner` / `twin` / `none`) — для аудита.
Целевая стоимость: ~1 search + 0.5–1 card на товар (было ~1 + 1.9).

## CLI-параметры

`--input`, `--output`, `--limit` (default 10), `--offset`, `--resume`, `--all`,
`--delay-ms` (2000), `--timeout-ms` (20000), `--retry-errors`,
`--retry-not-found`, `--retry-ambiguous`, `--dry-run`, `--verbose`,
`--fallback-search` (до 3 запросов на товар), `--min-score`,
`--max-cards` (5), `--twin-cards` (2; 0 — выключить twin-check),
`--net-retries` (2; только сетевые ошибки, не биллингуются).

## Безопасность и стоимость

- Ключ — ТОЛЬКО через env `OLEGON_API_KEY`; не логируется и не сохраняется.
- Каждый запрос платный: ~1 поиск + до 5 карточек на товар; retry — один и
  только на сетевые ошибки; 429 немедленно останавливает прогон.
- Ctrl+C — корректная остановка (производные файлы дописываются).
- Для offline-теста транспорта есть override `OLEGON_API_BASE_URL`
  (mock-сервер).

## Синхронизация с Skinly

`src/shared/scoring-core.ts` и `src/shared/query-builder.ts` — копии
`scripts/farera/{barcode-list,olegon}.ts` (pure-часть) и
`scripts/magnit-cosmetic/query-builder.ts` (Olegon-стратегия). При изменении
оригиналов копии синхронизируются вручную; `npm run check` ловит дрейф весов
скоринга. Единственное намеренное отличие от копии Skinly: `extractShade`
дополнительно распознаёт алфавитно-цифровые тона («3.N», «N4», «R3») — см.
комментарий в scoring-core.ts.
