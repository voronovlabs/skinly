/**
 * Интеграционный smoke-тест клиента olegon (С СЕТЬЮ, 1 товар).
 *
 * Прогоняет ПОЛНЫЙ production-путь (query-builder → searchn → pre-rank →
 * карточки → классификация) для реального товара Магнит Косметик:
 *   «Дезодорант Old Spice Whitewater стик 50мл»
 * (Хардкод EAN — ТОЛЬКО здесь, в тесте; production-логика его не знает.)
 *
 * PASSED:
 *   - status=matched и barcode=4084500490581; ИЛИ
 *   - status=ambiguous, 4084500490581 присутствует и имеет МАКСИМАЛЬНЫЙ
 *     score (безопасное поведение: два близких EAN честно не разрешаются
 *     автоматически — MATCH_MARGIN и классификатор не ослабляем).
 * FAILED:
 *   - 4084500490581 отсутствует среди кандидатов;
 *   - топ-кандидат — набор/объединённая позиция (bundle);
 *   - топ-кандидат — другой объём;
 *   - matched с другим EAN;
 *   - ошибка транспорта/парсинга.
 *
 * Транспорт — Playwright (headless Chrome, persistent-профиль
 * data/olegon/chrome-profile; создаётся scripts/olegon/bootstrap-session.ts).
 * Запуск:  npx tsx scripts/olegon/integration-check.ts
 * Бюджет: до 3 поисков + до 5 карточек на query, темп 2–3 сек/действие.
 */

import { parseVolume, type ClassifyResult } from "../farera/barcode-list";
import {
  closeOlegonBrowser,
  detectBundleOrMultiProduct,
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
  let bestAmbiguous: ClassifyResult | null = null;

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
      await closeOlegonBrowser();
      if (res.barcode === EXPECTED_EAN) {
        ts(`✓ PASSED: matched ${EXPECTED_EAN} (query ${i + 1}, действий=${http})`);
        process.exit(0);
      }
      ts(`✗ FAILED: matched ${res.barcode}, ожидался ${EXPECTED_EAN}`);
      process.exit(1);
    }
    if (res.status === "ambiguous" && (!bestAmbiguous || res.score > bestAmbiguous.score)) {
      bestAmbiguous = res;
    }
  }
  await closeOlegonBrowser();

  // matched не случился — оцениваем лучший ambiguous (это допустимый исход:
  // классификатор честно не выбирает из двух близких EAN).
  if (!bestAmbiguous) {
    ts(`✗ FAILED: ни matched, ни ambiguous с кандидатами (${EXPECTED_EAN} не найден)`);
    process.exit(1);
  }
  const top = bestAmbiguous.candidates[0];
  const hasExpected = bestAmbiguous.candidates.some((c) => c.barcode === EXPECTED_EAN);
  if (!hasExpected) {
    ts(`✗ FAILED: ambiguous без ${EXPECTED_EAN} среди кандидатов`);
    process.exit(1);
  }
  if (!top || top.barcode !== EXPECTED_EAN) {
    const why = top
      ? detectBundleOrMultiProduct(top.name)
        ? "топ-кандидат — bundle"
        : parseVolume(top.name)?.n !== parseVolume(volume)?.n
          ? "топ-кандидат — другой объём"
          : "топ-кандидат — другой EAN"
      : "нет кандидатов";
    ts(`✗ FAILED: ambiguous, но ${why} (${top?.barcode} score=${top?.score})`);
    process.exit(1);
  }
  ts(
    `✓ PASSED: ambiguous, ${EXPECTED_EAN} присутствует и имеет максимальный score=${top.score} ` +
      `(безопасное поведение классификатора; действий=${http})`,
  );
  process.exit(0);
}

main().catch(async (e) => {
  console.error(e);
  await closeOlegonBrowser().catch(() => undefined);
  process.exit(1);
});
