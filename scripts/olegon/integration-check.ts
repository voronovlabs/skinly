/**
 * Интеграционный smoke-тест клиента olegon (С СЕТЬЮ, 1 товар).
 *
 * Прогоняет ПОЛНЫЙ production-путь (query-builder → searchn → pre-rank →
 * карточки → классификация) для реального товара Магнит Косметик:
 *   «Дезодорант Old Spice Whitewater стик 50мл»
 * и проверяет, что клиент находит EAN 4084500490581.
 * (Хардкод EAN — ТОЛЬКО здесь, в тесте; production-логика его не знает.)
 *
 * Требует data/olegon/session.json (npx tsx scripts/olegon/bootstrap-session.ts).
 * Запуск:  npx tsx scripts/olegon/integration-check.ts
 * HTTP-бюджет: 1 поиск + до 4 карточек, темп 2–3 сек/запрос.
 */

import {
  searchOlegonAndClassify,
  type OlegonCard,
} from "../farera/olegon";
import { buildOlegonSearchQueries } from "../magnit-cosmetic/query-builder";

const BRAND = "Old Spice";
const NAME = "Дезодорант Old Spice Whitewater стик 50мл";
const EXPECTED_EAN = "4084500490581"; // только для проверки в тесте

function ts(msg: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
}

async function main(): Promise<void> {
  // Та же multi-query стратегия, что использует stage-barcodes для olegon.
  const { queries, volume } = buildOlegonSearchQueries(BRAND, NAME);
  ts(`товар: "${NAME}" volume=${volume ?? "—"}`);
  queries.forEach((q, i) => ts(`  query ${i + 1}/${queries.length}: "${q}"`));

  let http = 0;
  const cardCache = new Map<string, OlegonCard>();
  for (let i = 0; i < queries.length; i++) {
    const q = queries[i];
    ts(`try ${i + 1}/${queries.length} query="${q}"`);
    const res = await searchOlegonAndClassify(
      { brand: BRAND, title: NAME, volume },
      q,
      ts,
      { cardCache, onHttp: () => http++ },
    );
    ts(`итог query ${i + 1}: status=${res.status} barcode=${res.barcode} score=${res.score} HTTP=${http}`);
    for (const c of res.candidates) {
      ts(`  кандидат ${c.barcode} score=${c.score} "${c.name.slice(0, 80)}"`);
    }
    if (res.status === "matched") {
      if (res.barcode === EXPECTED_EAN) {
        ts(`✓ PASSED: найден ожидаемый EAN ${EXPECTED_EAN} (query ${i + 1}, HTTP=${http})`);
        process.exit(0);
      }
      ts(`✗ FAILED: matched ${res.barcode}, ожидался ${EXPECTED_EAN}`);
      process.exit(1);
    }
  }
  ts(`✗ FAILED: ни один query не дал matched ${EXPECTED_EAN}`);
  process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
