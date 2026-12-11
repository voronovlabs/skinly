# barcode-research — поиск реальных EAN/GTIN через LLM + web search

Отдельный pipeline: для каждого товара LLM-агент с **серверным web search**
Anthropic ищет настоящий EAN/GTIN в открытых интернет-источниках, собирает
evidence (URL/домен/что именно указано на странице), а код валидирует
контрольную сумму и присваивает итоговый статус. БД Skinly не используется,
`normalized-products.jsonl` не изменяется, barcode в Product не пишется.

```
PodrygkaJsonlInput → BarcodeResearchAgent → append-only JSONL
```

Агент не знает, откуда пришёл товар (`BarcodeResearchProduct`) — позже вход
меняется на `DatabaseProductInput` без правки агента.

## Запуск

```bash
# тест (limit=20 по умолчанию; полный проход — только с --all)
ANTHROPIC_API_KEY='<ключ>' npm run podrygka:barcodes:research -- --limit 20

# повторы по статусам
… -- --retry-errors --retry-ambiguous
# один товар
… -- --external-id 269204
# только отчёт по существующему файлу (без запросов)
npm run podrygka:barcodes:research -- --report-only
```

Ключевые флаги: `--concurrency` (default 2), `--max-cost-usd` (default 2, cost
guard перед стартом каждого товара), `--max-tokens-per-product` (default 60k),
`--max-searches`/`--max-fetches` (default 4/4), `--model`, `--dry-run`.

## Файлы

- вход: `data/podrygka/normalized-products.jsonl` (товары с placeholder `pd:`);
- выход: `data/podrygka/barcode-matches.jsonl` — **append-only**, последняя
  строка на externalId побеждает (конвенция olegon-api/stage-barcodes);
- `data/podrygka/barcode-matches-summary.json` — сводка последнего прогона.

Resume включён всегда: strong никогда не повторяется, probable/ambiguous/
not_found/error — только соответствующим `--retry-*`.

## Статусы

- `strong` — точный brand+модель+объём, checksum валиден, barcode подтверждён
  2+ независимыми доменами (правило enforced кодом, не LLM);
- `probable` — совпадение точное, но один хороший источник. Автоматически в
  БД НЕ применять;
- `ambiguous` — 2+ правдоподобных barcode, `selectedBarcode = null`;
- `not_found` — надёжного barcode нет (это нормальный исход, не ошибка);
- `error` — сбой agent/API/network/structured-output.

Главный принцип: **лучше ambiguous/not_found, чем неверный EAN.** Модели
запрещено угадывать/вспоминать штрихкоды: barcode засчитывается только с
URL-evidence, кандидаты без источника отбрасываются пост-валидацией
(`agent.ts`), контрольную сумму (EAN-8/GTIN-12/EAN-13/GTIN-14) проверяет код
(`isValidEan` из farera/barcode-list), checksum-invalid → downgrade.

## Экономия токенов

В prompt уходят только brand/name/volume/category (+externalId) — без
description и ingredients (ingredients — возможный будущий fallback для
ambiguous). Web fetch ограничен 6k токенов контента страницы. Search
escalation: 1 поиск → 1 подтверждающий → 1 запасной, максимум 4.

## Стоимость

Реальный usage провайдера пишется в каждую строку (input/output/cache tokens,
web search/fetch count) + `estimatedCostUsd` по `MODEL_PRICING`
(`config.ts`; цены с platform.claude.com/docs, проверены 2026-08-19:
Haiku 4.5 $1/$5 за MTok, web search $10/1000). `--report-only` печатает
факт + прогноз полного каталога (optimistic/base/pessimistic).

## Provider abstraction

`providers/anthropic.ts` — fetch без SDK (конвенция
lib/assistant/gateway-adapters), non-streaming Messages API + серверные
tools `web_search`/`web_fetch`, `pause_turn` продолжается, 429/5xx —
backoff. Другой вендор = новый файл в `providers/` + ветка в
`createProvider()` (index.ts); агент и стор не меняются.
