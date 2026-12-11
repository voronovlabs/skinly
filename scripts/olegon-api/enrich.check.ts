/**
 * Unit-style проверки enrichment'а через официальный API OlegON.
 * Конвенция проекта (query-builder.check.ts): node:assert, без фреймворка,
 * ненулевой exit code при провале. Сетевых запросов НЕТ.
 *
 *   npx tsx scripts/olegon-api/enrich.check.ts
 */

import * as assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isValidEan, type FareraQueryInput } from "../farera/barcode-list";
import { extractShade } from "../farera/olegon";
import { buildOlegonSearchQueries, extractVolume } from "../magnit-cosmetic/query-builder";
import {
  dedupeCandidates,
  extractBarcodes,
  parseSearchResponse,
  readTries,
} from "./parse";
import { loadLastStatus, shouldProcess } from "./resume";
import { breakdownSum, scoreWithBreakdown, selectCardsToOpen } from "./scoring";
import type { OlegonApiMatchLine } from "./types";

let n = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> | void {
  n++;
  const label = `${n}: ${name}`;
  try {
    const r = fn();
    if (r instanceof Promise) {
      return r.then(
        () => console.log(`  ok ${label}`),
        (e) => {
          console.error(`FAIL ${label}`);
          throw e;
        },
      );
    }
    console.log(`  ok ${label}`);
  } catch (e) {
    console.error(`FAIL ${label}`);
    throw e;
  }
}

async function main(): Promise<void> {
  /* ── нормализация названия / поисковый запрос / brand matching ── */

  await check("query: бренд не дублируется, если уже есть в названии", () => {
    const { queries } = buildOlegonSearchQueries(
      "Gillette",
      "Кассеты для бритья Gillette Mach3 Turbo 4шт",
    );
    const hits = queries[0].toLowerCase().split(/\s+/).filter((t) => t === "gillette").length;
    assert.equal(hits, 1, `бренд задвоен в "${queries[0]}"`);
  });

  await check("query: бренд добавляется, если его нет в названии", () => {
    const { queries } = buildOlegonSearchQueries("Vichy", "Шампунь укрепляющий 200мл");
    assert.ok(queries[0].toLowerCase().includes("vichy"), queries[0]);
  });

  await check("query: единицы нормализуются («50мл» → «50 мл»)", () => {
    const { queries } = buildOlegonSearchQueries("Old Spice", "Дезодорант Old Spice Whitewater стик 50мл");
    assert.ok(queries[0].includes("50 мл"), queries[0]);
  });

  /* ── извлечение объёма / веса / количества ── */

  await check("объём: 50мл / 50ml → «50 мл»", () => {
    assert.equal(extractVolume("Крем 50мл"), "50 мл");
    assert.equal(extractVolume("Cream 50ml"), "50 мл");
  });
  await check("вес: 200гр / 200g → «200 г»; 0,2л → «0.2 л»", () => {
    assert.equal(extractVolume("Мыло 200гр"), "200 г");
    assert.equal(extractVolume("Soap 200g"), "200 г");
    assert.equal(extractVolume("Шампунь 0,2л"), "0.2 л");
  });
  await check("количество: 4шт / 4 штук → «4 шт»; нет объёма → null", () => {
    assert.equal(extractVolume("Кассеты 4шт"), "4 шт");
    assert.equal(extractVolume("Кассеты 4 штук"), "4 шт");
    assert.equal(extractVolume("Помада матовая"), null);
  });

  /* ── извлечение оттенка ── */

  await check("оттенок: «тон 03» → «3», «оттенок 1-0» → «1-0»", () => {
    assert.equal(extractShade("Помада тон 03"), "3");
    assert.equal(extractShade("Карандаш оттенок 1-0"), "1-0");
  });
  await check("оттенок: «50 мл» — не оттенок", () => {
    assert.equal(extractShade("Крем для лица 50 мл"), null);
  });

  /* ── scoring + breakdown ── */

  const deo400: FareraQueryInput = {
    brand: "Nivea",
    title: "Дезодорант Nivea спрей 400мл",
    volume: "400 мл",
  };

  await check("scoring: объём 400 мл ≠ 250 мл штрафуется, точный объём выигрывает", () => {
    const exact = scoreWithBreakdown(deo400, "Дезодорант Nivea спрей 400мл");
    const wrong = scoreWithBreakdown(deo400, "Дезодорант Nivea спрей 250мл");
    assert.equal(wrong.volumePenalty, -0.2);
    assert.equal(exact.volumePenalty, 0);
    assert.ok(exact.total > wrong.total, `${exact.total} vs ${wrong.total}`);
  });

  await check("scoring: конфликт форм-фактора (стик vs спрей) штрафуется", () => {
    const b = scoreWithBreakdown(
      { brand: "Old Spice", title: "Дезодорант Old Spice Whitewater стик 50мл", volume: "50 мл" },
      "Дезодорант Old Spice Whitewater спрей 50мл",
    );
    assert.equal(b.formAdjustment, -0.25);
  });

  await check("scoring: конфликт вида (гель для душа vs дезодорант) штрафуется", () => {
    const b = scoreWithBreakdown(deo400, "Гель для душа Nivea 400мл");
    assert.equal(b.kindPenalty, -0.25);
  });

  await check("scoring: кандидат-набор против одиночного товара штрафуется", () => {
    const b = scoreWithBreakdown(deo400, "Набор Nivea дезодорант 400мл + гель 250мл");
    assert.equal(b.bundlePenalty, -0.3);
    assert.ok(b.details.candidateIsBundle);
  });

  await check("scoring: несовпадение оттенка штрафуется", () => {
    const b = scoreWithBreakdown(
      { brand: "Stellary", title: "Помада Stellary тон 03", volume: null },
      "Помада Stellary тон 05",
    );
    assert.equal(b.shadePenalty, -0.35);
  });

  await check("scoring: breakdown сходится с боевым scoreOlegonCandidate (total)", () => {
    const inputs: FareraQueryInput[] = [
      deo400,
      { brand: "Old Spice", title: "Дезодорант Old Spice Whitewater стик 50мл", volume: "50 мл" },
      { brand: "Stellary", title: "Помада Stellary тон 03", volume: null },
      { brand: null, title: "Шампунь укрепляющий 200мл", volume: "200 мл" },
      { brand: "Vichy", title: "Набор Vichy шампунь 200мл + бальзам 150мл", volume: "200 мл" },
    ];
    const cands = [
      "Дезодорант Nivea спрей 400мл",
      "Дезодорант Nivea спрей 250мл",
      "Гель для душа Nivea 400мл",
      "Дезодорант Old Spice Whitewater стик 50мл",
      "Old Spice Whitewater спрей 150мл",
      "Помада Stellary тон 03",
      "Помада Stellary тон 05",
      "Набор Vichy шампунь 200мл + бальзам 150мл",
      "VICHY DERCOS шампунь укрепляющий 200 мл",
    ];
    for (const input of inputs) {
      for (const cand of cands) {
        const b = scoreWithBreakdown(input, cand);
        assert.equal(
          breakdownSum(b),
          b.total,
          `дрейф весов breakdown: input="${input.title}" cand="${cand}" ` +
            `(sum=${breakdownSum(b)}, total=${b.total})`,
        );
      }
    }
  });

  await check("scoring: brand matching влияет на score", () => {
    const withBrand = scoreWithBreakdown(deo400, "Дезодорант Nivea спрей 400мл");
    const otherBrand = scoreWithBreakdown(deo400, "Дезодорант Rexona спрей 400мл");
    assert.ok(withBrand.base > otherBrand.base, `${withBrand.base} vs ${otherBrand.base}`);
  });

  /* ── выбор карточек для открытия (window от лучшего pre-score) ── */

  await check("cards: берутся все в окне 0.1 от лучшего, дальние — нет", () => {
    const ranked = [
      { id: "a", preScore: 0.9 },
      { id: "b", preScore: 0.85 }, // в окне
      { id: "c", preScore: 0.81 }, // в окне (ровно на границе с плавающей точкой)
      { id: "d", preScore: 0.5 },  // вне окна
    ];
    const sel = selectCardsToOpen(ranked, 0.1, 5);
    assert.deepEqual(sel.map((c) => c.id), ["a", "b", "c"]);
  });

  await check("cards: не больше maxCards даже если все в окне", () => {
    const ranked = Array.from({ length: 8 }, (_, i) => ({ id: String(i), preScore: 0.7 }));
    assert.equal(selectCardsToOpen(ranked, 0.1, 5).length, 5);
    assert.equal(selectCardsToOpen(ranked, 0.1, 2).length, 2);
  });

  await check("cards: низкий лучший pre-score не отсекает кандидатов (нет абсолютного порога)", () => {
    const ranked = [
      { id: "a", preScore: 0.1 },
      { id: "b", preScore: 0.05 },
    ];
    assert.deepEqual(selectCardsToOpen(ranked, 0.1, 5).map((c) => c.id), ["a", "b"]);
  });

  await check("cards: вход не обязан быть отсортирован; пустой вход → пусто", () => {
    const sel = selectCardsToOpen(
      [
        { id: "low", preScore: 0.2 },
        { id: "top", preScore: 0.95 },
      ],
      0.1,
      5,
    );
    assert.deepEqual(sel.map((c) => c.id), ["top"]);
    assert.deepEqual(selectCardsToOpen([], 0.1, 5), []);
  });

  /* ── разбор ответа поиска + дедупликация ── */

  await check("parse: массив объектов {id, name}", () => {
    const p = parseSearchResponse([
      { id: 468182, name: "ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ" },
      { id: "468183", name: "OLD SPICE НАБОР" },
    ]);
    assert.equal(p.kind, "candidates");
    assert.deepEqual(
      p.candidates.map((c) => c.id),
      ["468182", "468183"],
    );
  });

  await check("parse: короткие ключи {i, n} тоже распознаются", () => {
    const p = parseSearchResponse([{ i: "12345", n: "Товар" }]);
    assert.equal(p.kind, "candidates");
    assert.equal(p.candidates[0].id, "12345");
    assert.equal(p.candidates[0].name, "Товар");
  });

  await check("parse: объект-обёртка со вложенным массивом", () => {
    const p = parseSearchResponse({
      status: 200,
      tries: 100,
      results: [{ id: 7, name: "A" }],
    });
    assert.equal(p.kind, "candidates");
    assert.equal(p.candidates.length, 1);
  });

  await check("parse: пустая выдача (массив [] и {status:404})", () => {
    assert.equal(parseSearchResponse([]).kind, "empty");
    assert.equal(parseSearchResponse({ status: 404 }).kind, "empty");
  });

  await check("parse: бизнес-ошибка (status != 200/404/429)", () => {
    const p = parseSearchResponse({ status: 500, message: "internal" });
    assert.equal(p.kind, "business-error");
    assert.ok(p.message?.includes("internal"));
  });

  await check("parse: readTries (число и строка)", () => {
    assert.equal(readTries({ status: 200, tries: 2910 }), 2910);
    assert.equal(readTries({ tries: "17" }), 17);
    assert.equal(readTries([1, 2]), null);
  });

  await check("дедуп: один id с разными названиями → все варианты сохранены", () => {
    const d = dedupeCandidates([
      { id: "1", name: "ДЕЗОДОРАНТ OLD SPICE 50МЛ" },
      { id: "1", name: "50МЛ OS ТВ ДЕЗ WHITEWATER" },
      { id: "1", name: "ДЕЗОДОРАНТ OLD SPICE 50МЛ" }, // точный дубль
      { id: "2", name: "Другой товар" },
    ]);
    assert.equal(d.length, 2);
    assert.deepEqual(d[0].names, ["ДЕЗОДОРАНТ OLD SPICE 50МЛ", "50МЛ OS ТВ ДЕЗ WHITEWATER"]);
    assert.deepEqual(d[1].names, ["Другой товар"]);
  });

  /* ── извлечение штрихкодов из карточки ── */

  await check("card: штрихкод достаётся из строки, числа и текста-обрамления", () => {
    assert.deepEqual(extractBarcodes({ barcode: "4084500490581" }), ["4084500490581"]);
    assert.deepEqual(extractBarcodes({ b: 4084500490581 }), ["4084500490581"]);
    assert.deepEqual(extractBarcodes("Товар по штрихкоду: 4084500490581"), ["4084500490581"]);
  });

  await check("card: служебные поля tries/status не принимаются за штрихкод", () => {
    assert.deepEqual(extractBarcodes({ status: 200, tries: 12345678 }), []);
  });

  /* ── валидация EAN (контрольная сумма) ── */

  await check("EAN-13: 4084500490581 валиден, порча последней цифры — нет", () => {
    assert.ok(isValidEan("4084500490581"));
    assert.ok(!isValidEan("4084500490582"));
  });
  await check("EAN-8 / UPC-A / GTIN-14 валидируются", () => {
    assert.ok(isValidEan("73513537")); // EAN-8
    assert.ok(isValidEan("036000291452")); // UPC-A (12)
    assert.ok(isValidEan("10614141543219")); // GTIN-14
  });
  await check("EAN: неверная длина / нецифровые символы отклоняются", () => {
    assert.ok(!isValidEan("123456789")); // 9 цифр
    assert.ok(!isValidEan("40845004905a1"));
    assert.ok(!isValidEan(""));
  });

  /* ── resume ── */

  await check("resume: последняя строка на externalId побеждает; флаги retry", async () => {
    const tmp = path.join(os.tmpdir(), `olegon-api-check-${Date.now()}.jsonl`);
    const line = (externalId: string, status: OlegonApiMatchLine["status"]): string =>
      JSON.stringify({ externalId, status }) + "\n";
    await fs.writeFile(
      tmp,
      line("A", "strong") +
        line("A", "ambiguous") + // A: последняя — ambiguous
        line("B", "strong") +
        line("C", "not_found") +
        line("D", "error") +
        "оборванная строка не роняет чтение\n",
      "utf-8",
    );
    try {
      const last = await loadLastStatus(tmp);
      assert.equal(last.get("A"), "ambiguous");
      assert.equal(last.get("B"), "strong");

      const noFlags = { retryErrors: false, retryNotFound: false, retryAmbiguous: false };
      assert.equal(shouldProcess(undefined, noFlags), true, "новый товар обрабатывается");
      assert.equal(shouldProcess(last.get("B"), noFlags), false, "strong не повторяется");
      assert.equal(shouldProcess(last.get("A"), noFlags), false);
      assert.equal(
        shouldProcess(last.get("A"), { ...noFlags, retryAmbiguous: true }),
        true,
      );
      assert.equal(shouldProcess(last.get("C"), { ...noFlags, retryNotFound: true }), true);
      assert.equal(shouldProcess(last.get("D"), { ...noFlags, retryErrors: true }), true);
      assert.equal(
        shouldProcess(last.get("B"), { retryErrors: true, retryNotFound: true, retryAmbiguous: true }),
        false,
        "strong не повторяется даже со всеми флагами",
      );
    } finally {
      await fs.unlink(tmp).catch(() => undefined);
    }
  });

  console.log(`\nВсе проверки пройдены: ${n}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
