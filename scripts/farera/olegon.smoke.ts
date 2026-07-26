/**
 * Smoke-тест клиента barcodes.olegon.ru (БЕЗ сети).
 *
 * Запуск:  npx tsx scripts/farera/olegon.smoke.ts   (npm run smoke:olegon)
 *
 * Фикстуры — фрагменты РЕАЛЬНЫХ страниц из исследования
 * data/debug/olegon/research/ (10-searchn-results, 12-searchn-empty,
 * 21-card-468182, 06-fetch-no-cookies), не синтетика.
 *
 * Это не unit-фреймворк (vitest — фаза 14); assert + ненулевой exit code.
 */

import { buildOlegonSearchQueries } from "../magnit-cosmetic/query-builder";
import { isValidEan, type FareraQueryInput } from "./barcode-list";
import {
  classifyOlegonCandidates,
  countDistinctVolumes,
  detectBundleOrMultiProduct,
  extractShade,
  looksLikeAntibot,
  MAX_DETAIL_PAGES,
  OlegonAntibotError,
  OlegonInvalidPageError,
  parseOlegonCardHtml,
  parseOlegonSearchPage,
  pickBestCandidateName,
  preRankOlegonResults,
  scoreOlegonCandidate,
} from "./olegon";

let failures = 0;
function check(label: string, cond: boolean, extra?: unknown): void {
  const ok = Boolean(cond);
  if (!ok) failures++;
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok && extra !== undefined) console.log("   got:", JSON.stringify(extra));
}

/* ───────── фикстуры (реальные фрагменты) ───────── */

/** Выдача searchn.php по «ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ» — 1:1
 *  блок из 10-searchn-results.html (5 результатов, id 468182 дважды). */
const SEARCH_RESULTS_HTML = `<!DOCTYPE html><html lang="ru"><head><title>Результаты поиска. Большая энциклопедия товаров</title></head><body>
<h1>Результаты поиска по фразе: ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 50МЛ</h1>
<div id="sresult" class="data"><form method="POST" action="/" class="d-inline"><input type="hidden" name="i" value="19448918"><button type="submit" class="link-button menu_control">П/Н OLD SPICE ДЕЗОДОРАНТ WHITEWATER 50МЛ СТИК/ГЕЛЬ Д/ДУША WHITEWATER 250МЛ 1/6</button></form><br><form method="POST" action="/" class="d-inline"><input type="hidden" name="i" value="468182"><button type="submit" class="link-button menu_control">ДЕЗОДОРАНТ-СТИК "OLD SPICE" WHITEWATER 50МЛ</button></form><br><form method="POST" action="/" class="d-inline"><input type="hidden" name="i" value="468182"><button type="submit" class="link-button menu_control">OLD SPICE ДЕЗОДОРАНТ СТИК WHITEWATER 50МЛ</button></form><br><form method="POST" action="/" class="d-inline"><input type="hidden" name="i" value="1552022"><button type="submit" class="link-button menu_control">П/Н OLD SPICE ТВЕРДЫЙ ДЕЗОДОРАНТ WHITEWATER 50МЛ/ГЕЛЬ ДЛЯ ДУША WHITEWATER 250МЛ 1/6</button></form><br><form method="POST" action="/" class="d-inline"><input type="hidden" name="i" value="1162664"><button type="submit" class="link-button menu_control">ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 65МЛ</button></form></div>
<div id="note" class="data">Выводятся только первые 5 результатов. Уточняйте поиск.</div>
</body></html>`;

/** Пустая выдача — 1:1 блок из 12-searchn-empty.html. */
const SEARCH_EMPTY_HTML = `<!DOCTYPE html><html lang="ru"><head><title>Результаты поиска. Большая энциклопедия товаров</title></head><body>
<h1>Результаты поиска по фразе: ЗЦЩШФЫВАПР0987654321НЕТАКОГО</h1>
<div id="sresult" class="data">Нет таких товаров, уточните запрос.</div>
<div id="note" class="data">Выводятся только первые 5 результатов. Уточняйте поиск.</div>
</body></html>`;

/** Неполная страница: HTTP 200, но ни результатов, ни empty-state
 *  (аналог болезни barcode-list.ru — «пустая форма» вместо выдачи). */
const SEARCH_BROKEN_HTML = `<!DOCTYPE html><html lang="ru"><head><title>Большая энциклопедия товаров. Поиск.</title></head><body>
<h1>Поиск по Энциклопедии:</h1>
<form action="searchn.php" method="POST"><input type="text" name="sn"></form>
</body></html>`;

/** Антибот — начало реального 06-fetch-no-cookies.html. */
const ANTIBOT_HTML = `<!DOCTYPE html><html lang="ru"><head><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Проверка на ботов</title><meta http-equiv="refresh" content="30;URL='https://olegon.ru/likebot.htm?hello=rd'" /></head>
<body><div style="color:#5C7099">Подождите, проверка... </div><canvas id="container" width="200" height="200"></canvas></body></html>`;

/** Карточка i=468182 — реальные блоки из 21-card-468182.html (варианты сокращены). */
const CARD_HTML = `<!DOCTYPE html><html lang="ru"><head><title>4084500490581 - Большая Энциклопедия Товаров</title></head><body>
<div itemscope itemtype="http://schema.org/Question">
<h1 itemprop="name">Товар по штрихкоду: 4084500490581</h1>
<div itemprop="acceptedAnswer" itemscope itemtype="http://schema.org/Answer"><div class="data" itemprop="text">Варианты наименования:<br>ДЕЗОДОРАНТ-СТИК "OLD SPICE" WHITEWATER 50МЛ, OLD SPICE ДЕЗОДОРАНТ СТИК WHITEWATER 50МЛ, ДЕЗОДОРАНТ ОЛД СПАЙС ВАЙТВОТЕР 50МЛ СТИК</div></div>
</div>
<div class="data">Производство: <br>РОССИЯ, ПОЛЬША, ГЕРМАНИЯ</div>
<div class="data">Характеристики товара:<hr>Количество: 1шт., МУЖСКАЯ КОСМЕТИКА</div>
</body></html>`;

/** Карточка без EAN-блока (h1 отсутствует), но с вариантами наименования. */
const CARD_NO_EAN_HTML = `<!DOCTYPE html><html lang="ru"><head><title>Большая Энциклопедия Товаров</title></head><body>
<div class="data" itemprop="text">Варианты наименования:<br>КАКОЙ-ТО ТОВАР БЕЗ ШТРИХКОДА 100МЛ</div>
</body></html>`;

/** Страница, не являющаяся карточкой вовсе. */
const CARD_BROKEN_HTML = `<!DOCTYPE html><html><head><title>Ошибка</title></head><body><p>Что-то пошло не так</p></body></html>`;

/* ───────── 1–3) парсинг выдачи ───────── */

const page = parseOlegonSearchPage(SEARCH_RESULTS_HTML);
check("выдача → kind=results", page.kind === "results", page.kind);
const results = page.kind === "results" ? page.results : [];
check("выдача → 5 результатов (не склеены в один)", results.length === 5, results.length);
check(
  "результат[1]: название извлечено точно",
  results[1]?.name === 'ДЕЗОДОРАНТ-СТИК "OLD SPICE" WHITEWATER 50МЛ',
  results[1]?.name,
);
check("результат[1]: id=468182", results[1]?.id === "468182", results[1]?.id);
check("результат[4]: 65МЛ, id=1162664", results[4]?.id === "1162664", results[4]);
check(
  "позиции 0..4 по порядку выдачи",
  results.every((r, i) => r.position === i),
  results.map((r) => r.position),
);

/* ───────── 4) дедуп карточек по id при pre-rank ───────── */

const input: FareraQueryInput = {
  brand: "Old Spice",
  title: "Дезодорант Old Spice Whitewater стик 50мл",
  volume: "50 мл",
};
const ranked = preRankOlegonResults(input, results);
check("pre-rank: дубль id=468182 схлопнут (5 результатов → 4 карточки)", ranked.length === 4, ranked);
check(
  "pre-rank: топ-1 — карточка 468182 (точный товар), не П/Н-набор",
  ranked[0]?.id === "468182",
  ranked.map((r) => `${r.id}:${r.pre}`),
);

/* ───────── 5–6) карточка ───────── */

const card = parseOlegonCardHtml(CARD_HTML);
check("карточка → EAN 4084500490581 (из явного блока)", card.ean === "4084500490581", card.ean);
check("EAN проходит isValidEan", card.ean != null && isValidEan(card.ean), card.ean);
check("карточка → 3 варианта наименования", card.names.length === 3, card.names);
check(
  "карточка → производство извлечено",
  card.production === "РОССИЯ, ПОЛЬША, ГЕРМАНИЯ",
  card.production,
);
check(
  "карточка → характеристики извлечены",
  /Количество: 1шт/.test(card.characteristics ?? ""),
  card.characteristics,
);

const cardNoEan = parseOlegonCardHtml(CARD_NO_EAN_HTML);
check("карточка без EAN-блока → ean=null (карточку пропустят)", cardNoEan.ean === null, cardNoEan);

let brokenCardThrew: unknown = null;
try {
  parseOlegonCardHtml(CARD_BROKEN_HTML);
} catch (e) {
  brokenCardThrew = e;
}
check(
  "страница-не-карточка → OlegonInvalidPageError (→ error, не not_found)",
  brokenCardThrew instanceof OlegonInvalidPageError,
  String(brokenCardThrew),
);

/* ───────── 7–8) empty-state vs неполная страница vs антибот ───────── */

const empty = parseOlegonSearchPage(SEARCH_EMPTY_HTML);
check("явный empty-state → kind=empty (→ not_found)", empty.kind === "empty", empty);

let brokenThrew: unknown = null;
try {
  parseOlegonSearchPage(SEARCH_BROKEN_HTML);
} catch (e) {
  brokenThrew = e;
}
check(
  "неполная страница (без результатов и empty-state) → OlegonInvalidPageError (→ error)",
  brokenThrew instanceof OlegonInvalidPageError,
  String(brokenThrew),
);

check("антибот-страница распознаётся", looksLikeAntibot(ANTIBOT_HTML), null);
let antibotThrew: unknown = null;
try {
  parseOlegonSearchPage(ANTIBOT_HTML);
} catch (e) {
  antibotThrew = e;
}
check(
  "антибот при парсинге выдачи → OlegonAntibotError (→ error, не not_found)",
  antibotThrew instanceof OlegonAntibotError,
  String(antibotThrew),
);

/* ───────── 9–10) классификация: точный 50мл против 65мл и набора ───────── */

// Реальные EAN и названия из карточек 468182 / 19448918 / 1162664.
const CAND_EXACT = {
  barcode: "4084500490581",
  name: 'ДЕЗОДОРАНТ-СТИК "OLD SPICE" WHITEWATER 50МЛ',
  unit: null,
  rating: null,
};
const CAND_SET = {
  barcode: "8001090953001",
  name: "П/Н OLD SPICE ДЕЗОДОРАНТ WHITEWATER 50МЛ СТИК/ГЕЛЬ Д/ДУША WHITEWATER 250МЛ 1/6",
  unit: null,
  rating: null,
};
const CAND_65ML = {
  barcode: "5000174439984",
  name: "ДЕЗОДОРАНТ OLD SPICE WHITEWATER СТИК 65МЛ",
  unit: null,
  rating: null,
};

check("EAN набора валиден (иначе тест ранжирования слабый)", isValidEan(CAND_SET.barcode));
check("EAN 65мл валиден", isValidEan(CAND_65ML.barcode));

const sExact = scoreOlegonCandidate(input, CAND_EXACT);
const sSet = scoreOlegonCandidate(input, CAND_SET);
const s65 = scoreOlegonCandidate(input, CAND_65ML);
check(
  `точный (${sExact}) > набор (${sSet}) > другой объём (${s65})`,
  sExact > sSet && sSet > s65,
  { sExact, sSet, s65 },
);

const clsVs65 = classifyOlegonCandidates(input, [CAND_EXACT, CAND_65ML]);
check(
  "50мл против 65мл → matched 4084500490581",
  clsVs65.status === "matched" && clsVs65.barcode === "4084500490581",
  clsVs65,
);

const clsVsSet = classifyOlegonCandidates(input, [CAND_SET, CAND_EXACT]);
check(
  "точный товар против П/Н-набора → matched 4084500490581 (набор не выигрывает)",
  clsVsSet.status === "matched" && clsVsSet.barcode === "4084500490581",
  clsVsSet,
);

const clsAll = classifyOlegonCandidates(input, [CAND_SET, CAND_EXACT, CAND_65ML]);
check(
  "все три кандидата → matched 4084500490581",
  clsAll.status === "matched" && clsAll.barcode === "4084500490581",
  { status: clsAll.status, barcode: clsAll.barcode, scores: clsAll.candidates.map((c) => `${c.barcode}:${c.score}`) },
);

/* ───────── 11) одинаково сильные разные EAN → ambiguous ───────── */

const arkoInput: FareraQueryInput = {
  brand: "ARKO",
  title: "ARKO Men Гель для бритья Extra Sensitive 200 мл",
  volume: "200 мл",
};
const clsArko = classifyOlegonCandidates(arkoInput, [
  { barcode: "4084500490581", name: "ARKO MEN ГЕЛЬ ДЛЯ БРИТЬЯ EXTRA SENSITIVE 200МЛ", unit: null, rating: null },
  { barcode: "5000174439984", name: "ARKO MEN ГЕЛЬ ДЛЯ БРИТЬЯ EXTRA SENSITIVE 200МЛ", unit: null, rating: null },
]);
check(
  "несколько одинаково сильных разных EAN → ambiguous (случайный EAN не выбирается)",
  clsArko.status === "ambiguous" && clsArko.barcode === null,
  clsArko,
);

/* ───────── bundle-детектор ───────── */

check(
  "bundle: «П/Н … СТИК/ГЕЛЬ …» → набор",
  detectBundleOrMultiProduct(CAND_SET.name),
);
check(
  "bundle: «НАБОР OLD SPICE WHITEWATER ГЕЛЬ Д/ДУША 250МЛ+ ТВЕРДЫЙ ДЕЗОДОРАНТ 50МЛ» → набор",
  detectBundleOrMultiProduct("НАБОР OLD SPICE WHITEWATER ГЕЛЬ Д/ДУША 250МЛ+ ТВЕРДЫЙ ДЕЗОДОРАНТ 50МЛ"),
);
check(
  "bundle: «ДЕЗОДОРАНТ … 150МЛ ГЕЛЬ+ЛОСЬОН» (плюс, 2 вида) → набор",
  detectBundleOrMultiProduct("АЭРОЗОЛЬ ДЕЗОДОРАНТ OLD SPICE WHITEWATER 150МЛ ГЕЛЬ Д/ДУША+ЛОСЬОН"),
);
check(
  "не-bundle: точный стик 50МЛ — НЕ набор",
  !detectBundleOrMultiProduct(CAND_EXACT.name),
  CAND_EXACT.name,
);
check(
  "не-bundle: «Д/МУЖ», «Д/ДУША»-аббревиатуры сами по себе не набор",
  !detectBundleOrMultiProduct("ДЕЗОДОРАНТ OLD SPICE WHITEWATER Д/МУЖ. 50МЛ"),
);
check(
  "не-bundle: мультипак одного SKU «МЫЛО ТУАЛЕТНОЕ 4ШТ 75Г» — НЕ набор",
  !detectBundleOrMultiProduct("МЫЛО ТУАЛЕТНОЕ ДЕТСКОЕ 4ШТ 75Г"),
);
check(
  "bundle никогда не matched: набор единственным кандидатом → ambiguous",
  classifyOlegonCandidates(input, [CAND_SET]).status === "ambiguous",
  classifyOlegonCandidates(input, [CAND_SET]),
);
const bundleInput: FareraQueryInput = {
  brand: "Old Spice",
  title: "Набор подарочный Old Spice Whitewater гель для душа 250мл + дезодорант 50мл",
  volume: null,
};
check(
  "товар сам набор → кандидат-набор МОЖЕТ быть matched",
  classifyOlegonCandidates(bundleInput, [CAND_SET]).status === "matched",
  classifyOlegonCandidates(bundleInput, [CAND_SET]),
);

/* ───────── живая выдача Old Spice (реальный кейс провала top-3) ───────── */
// В живой выдаче точный товар пришёл ПОД СОКРАЩЁННЫМ названием («50МЛ OS ТВ
// ДЕЗ WHITEWATER» — реальный вариант из карточки 468182) и не попадал в
// top-3; набор и спрей/аэрозоль ранжировались выше.

const LIVE_RESULTS = [
  { name: CAND_SET.name, id: "19448918", url: "", position: 0 },
  { name: "ДЕЗОДОРАНТ-СПРЕЙ OLD SPICE WHITEWATER 125МЛ + ГЕЛЬ Д/ДУША", id: "900001", url: "", position: 1 },
  { name: "АЭРОЗОЛЬ ДЕЗОДОРАНТ OLD SPICE WHITEWATER 150МЛ ГЕЛЬ Д/ДУША+ЛОСЬОН", id: "900002", url: "", position: 2 },
  { name: "50МЛ OS ТВ ДЕЗ WHITEWATER", id: "468182", url: "", position: 3 },
  { name: CAND_65ML.name, id: "1162664", url: "", position: 4 },
];
const liveRanked = preRankOlegonResults(input, LIVE_RESULTS);
const liveTop = liveRanked.slice(0, MAX_DETAIL_PAGES);
check(
  "живая выдача: карточка точного товара (468182) попадает в открываемый top-N",
  liveTop.some((r) => r.id === "468182"),
  liveTop.map((r) => `${r.id}:${r.pre}`),
);
const stickPre = liveRanked.find((r) => r.id === "468182")?.pre ?? 0;
const sprayPre = liveRanked.find((r) => r.id === "900001")?.pre ?? 0;
const aerosolPre = liveRanked.find((r) => r.id === "900002")?.pre ?? 0;
check(
  `живая выдача: сокращённый стик (${stickPre}) выше спрея (${sprayPre}) и аэрозоля (${aerosolPre})`,
  stickPre > sprayPre && stickPre > aerosolPre,
  { stickPre, sprayPre, aerosolPre },
);

// Карточка 468182 (реальные варианты) вытаскивает полный вариант названия.
const bestName = pickBestCandidateName(input, [
  "50МЛ OS ТВ ДЕЗ WHITEWATER",
  'ДЕЗОДОРАНТ-СТИК "OLD SPICE" WHITEWATER 50МЛ',
  "OLD SPICE ДЕЗОДОРАНТ СТИК WHITEWATER 50МЛ",
]);
check(
  "перескоринг по вариантам карточки выбирает полное название стика",
  bestName.name === 'ДЕЗОДОРАНТ-СТИК "OLD SPICE" WHITEWATER 50МЛ' && bestName.score >= 0.9,
  bestName,
);

// Финальная классификация «как после открытия карточек» (лучшие имена):
const liveFinal = classifyOlegonCandidates(input, [
  CAND_SET, // 19448918 → 8001090953001, набор
  { barcode: "5000101186260", name: "ДЕЗОДОРАНТ-СПРЕЙ OLD SPICE WHITEWATER 125МЛ + ГЕЛЬ Д/ДУША", unit: null, rating: null },
  { barcode: "4015600306847", name: "АЭРОЗОЛЬ ДЕЗОДОРАНТ OLD SPICE WHITEWATER 150МЛ ГЕЛЬ Д/ДУША+ЛОСЬОН", unit: null, rating: null },
  { barcode: "4084500490581", name: bestName.name, unit: null, rating: null }, // 468182 после перескоринга
  CAND_65ML, // 1162664 → 5000174439984
]);
check(
  "живая выдача: итоговый matched = 4084500490581 (набор НЕ выигрывает)",
  liveFinal.status === "matched" && liveFinal.barcode === "4084500490581",
  { status: liveFinal.status, barcode: liveFinal.barcode, scores: liveFinal.candidates.map((c) => `${c.barcode}:${c.score}`) },
);

/* ───────── Olegon-запросы: тип и форма сохраняются ───────── */
// Живой кейс: «Old Spice Whitewater 50 мл» (стратегия barcode-list) терял
// «дезодорант»/«стик» → выдача без точного SKU. Olegon-стратегия обязана
// сохранять тип товара и форму выпуска.

const oq = buildOlegonSearchQueries("Old Spice", "Дезодорант Old Spice Whitewater стик 50мл");
check("olegon-запросы: volume=50 мл", oq.volume === "50 мл", oq.volume);
const q1 = oq.queries[0] ?? "";
check(
  'olegon query 1 содержит «Дезодорант», «Old Spice», «Whitewater», «стик», «50 мл»',
  ["Дезодорант", "Old Spice", "Whitewater", "стик", "50 мл"].every((w) =>
    q1.toLowerCase().includes(w.toLowerCase()),
  ),
  oq.queries,
);
check(
  "olegon query 1 — полное название (не «Old Spice Whitewater 50 мл»)",
  q1 === "Дезодорант Old Spice Whitewater стик 50 мл",
  q1,
);
check(
  "olegon fallback-запросы тоже сохраняют форму «стик»",
  oq.queries.slice(1).every((q) => /стик/i.test(q)),
  oq.queries,
);
check(
  "olegon запросов ≤ 3 и все уникальны",
  oq.queries.length <= 3 && new Set(oq.queries.map((q) => q.toLowerCase())).size === oq.queries.length,
  oq.queries,
);

// Бренд добавляется, если его нет в названии; тона сохраняются.
const oq2 = buildOlegonSearchQueries("Palette", "Крем-краска для волос тон 08 светло-русый 110мл");
check(
  "olegon: бренд добавлен, тон сохранён, единицы нормализованы",
  (oq2.queries[0] ?? "").startsWith("Palette") &&
    /тон 08/i.test(oq2.queries[0] ?? "") &&
    /110 мл/.test(oq2.queries[0] ?? ""),
  oq2.queries,
);

/* ───────── бонус: объёмы и тона ───────── */

check("countDistinctVolumes: «50МЛ …/… 250МЛ» → 2", countDistinctVolumes(CAND_SET.name) === 2);
check('extractShade: «тон 08» → "8"', extractShade("Крем-краска тон 08 светлый") === "8");
check('extractShade: «оттенок 1-0» → "1-0"', extractShade("Краска оттенок 1-0 чёрный") === "1-0");
check('extractShade: standalone «3-65» → "3-65"', extractShade("PALETTE КРАСКА 3-65 ТЕМНЫЙ ШОКОЛАД") === "3-65");
check("extractShade: «50-60МЛ» НЕ считается тоном", extractShade("ДЕЗОДОРАНТ В АСС-ТЕ 50-60МЛ") === null);
const shadeInput: FareraQueryInput = {
  brand: "Palette",
  title: "Palette Крем-краска для волос тон 08",
  volume: null,
};
const sShadeSame = scoreOlegonCandidate(shadeInput, {
  barcode: "4084500490581", name: "PALETTE КРЕМ-КРАСКА ТОН 08", unit: null, rating: null,
});
const sShadeDiff = scoreOlegonCandidate(shadeInput, {
  barcode: "5000174439984", name: "PALETTE КРЕМ-КРАСКА ТОН 19", unit: null, rating: null,
});
check(`несовпадение тона штрафуется (${sShadeSame} > ${sShadeDiff})`, sShadeSame > sShadeDiff, {
  sShadeSame,
  sShadeDiff,
});

console.log(failures === 0 ? "\nALL SMOKE CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
