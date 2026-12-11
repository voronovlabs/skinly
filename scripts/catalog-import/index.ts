/**
 * CLI source-agnostic импорта каталога.
 *
 * Запуск:
 *   npm run catalog:import -- <source> [--stages resolve,match] [flags]
 *
 * На текущем этапе реализованы ТОЛЬКО read-only стадии resolve + match.
 * Стадии записи (images / product / raw / ingredients / refresh) появятся
 * после проверки dry-run отчёта — см. docs/catalog-import-architecture.md §13.
 *
 * Флаги:
 *   --stages <list>            resolve,match (по умолчанию — обе)
 *   --limit N / --offset N     ограничение выборки
 *   --statement-timeout-ms N   таймаут ОДНОГО запроса поиска дублей
 *                              (дефолт 60000). Ставится через SET LOCAL
 *                              внутри транзакции — глобальные настройки
 *                              PostgreSQL не меняются
 *   --dup-batch-size N         размер батча поиска дублей (дефолт 400)
 *   --print-records            печатать строку по каждой записи (dry-run);
 *                              по умолчанию — если записей ≤ 50
 *   --quiet                    меньше логов
 *
 * Отчёт прогона: reports/catalog-import/<source>-<runId>/
 *   summary.json, report.md, candidates.jsonl (BLOCKED), write-plan.jsonl,
 *   audit.jsonl — по КАЖДОЙ записи: исходные данные, нормализованные поля,
 *   кандидат-дубль, причина, уверенность, предполагаемое действие.
 */

import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { closeDb, getPrisma } from "./lib/db";
import { Ledger } from "./lib/ledger";
import {
  auditConsoleLine,
  emptyAliasEanStats,
  emptyMatchStats,
  emptyStateStats,
  writeAudit,
  writeReport,
} from "./lib/report";
import { loadManualDecisions } from "./lib/manual-decisions";
import { loadAllowlist } from "./lib/allowlist";
import { emptyWriteStats, runWriteStages } from "./stages/write";
import { getSource, SOURCES } from "./sources/registry";
import { runMatchStage } from "./stages/20-match";
import { DUP_BATCH_SIZE, DUP_STATEMENT_TIMEOUT_MS, ledgerPath, reportDir } from "./config";
import type { CanonicalImportRecord } from "./types";

/**
 * `write` = стадии 30–60 одним атомарным юнитом на запись
 * (изображение → Product → raw → ingredients). Разделять их на отдельные
 * проходы нельзя: падение между ними оставляет запись в состоянии PARTIAL.
 */
const WRITE_STAGES = ["write", "alias", "refresh"];

/** Ещё не реализованы — CLI обязан отказать, а не сделать вид, что сработало. */
const UNIMPLEMENTED_STAGES = ["alias", "refresh"];

/**
 * Стадии, которые пишут значения штрихкодов и потому не должны выполняться
 * одновременно.
 *
 * `product` пишет `Product.barcode` (в т.ч. апгрейд плейсхолдера на настоящий
 * EAN), `alias` пишет `ProductIdentifier.value`. Уникальность распределена по
 * двум таблицам, СУБД пересечение не контролирует.
 *
 * Основная защита — транзакционный advisory-лок по EAN в обеих операциях
 * (lib/ean-lock.ts): он корректен и между процессами. Этот запрет — вторая
 * линия: он исключает самый частый способ выстрелить себе в ногу, запустив
 * обе стадии одной командой и получив недетерминированный порядок.
 */
const MUTUALLY_EXCLUSIVE_WRITE_STAGES = ["write", "alias"];

function usage(): void {
  console.log(`
catalog-import — импорт товаров в каталог Skinly

  npm run catalog:import -- <source> [--stages resolve,match] [--limit N]

Источники: ${Object.keys(SOURCES).join(", ")}

Реализованы стадии: resolve, match (только чтение).
Стадии записи (${WRITE_STAGES.join(", ")}) ещё не реализованы —
см. docs/catalog-import-architecture.md §13.
`);
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      stages: { type: "string", default: "resolve,match" },
      limit: { type: "string" },
      offset: { type: "string" },
      "statement-timeout-ms": { type: "string", default: String(DUP_STATEMENT_TIMEOUT_MS) },
      "dup-batch-size": { type: "string", default: String(DUP_BATCH_SIZE) },
      apply: { type: "boolean", default: false },
      allowlist: { type: "string" },
      "image-concurrency": { type: "string", default: "4" },
      quiet: { type: "boolean", default: false },
      "print-records": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });

  if (values.help || positionals.length === 0) {
    usage();
    return;
  }

  const sourceKey = positionals[0];
  const source = getSource(sourceKey);
  const stages = String(values.stages)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  // Стадии, пишущие штрихкоды, нельзя запускать одной командой:
  // порядок был бы недетерминированным, а конкуренция за один EAN — реальной.
  const exclusive = stages.filter((s) => MUTUALLY_EXCLUSIVE_WRITE_STAGES.includes(s));
  if (exclusive.length > 1) {
    console.error(
      `Стадии ${exclusive.join(" и ")} пишут значения штрихкодов и не могут ` +
        `выполняться в одном запуске. Запустите их последовательно, ` +
        `отдельными командами.`,
    );
    process.exitCode = 1;
    return;
  }

  const unimplemented = stages.filter((s) => UNIMPLEMENTED_STAGES.includes(s));
  if (unimplemented.length > 0) {
    console.error(`Стадии (${unimplemented.join(", ")}) ещё не реализованы.`);
    process.exitCode = 1;
    return;
  }

  const wantsWrite = stages.includes("write");
  if (wantsWrite && !values.apply) {
    console.log(
      "⚠ Стадия write запрошена без --apply: будет выполнен DRY-RUN " +
        "(изображения не качаются, в БД ничего не пишется).\n",
    );
  }

  const log = values.quiet ? () => {} : (m: string) => console.log(m);
  const runId = new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID().slice(0, 8);
  const startedAt = new Date();

  log(`\n═══ catalog-import: ${source.title} ═══`);
  // Режим определяется --apply, а не набором стадий: read-only стадии
  // (resolve/match) ничего не пишут в любом случае, но заголовок обязан
  // отражать фактический режим запуска.
  const modeLabel = values.apply ? "APPLY (запись в БД)" : "READ-ONLY (dry-run)";
  log(`run: ${runId}   стадии: ${stages.join(", ")}   режим: ${modeLabel}\n`);

  /* ── Stage 10: resolve ── */

  const records: CanonicalImportRecord[] = [];
  for await (const rec of source.resolve({
    limit: values.limit ? Number(values.limit) : undefined,
    offset: values.offset ? Number(values.offset) : undefined,
    log,
  })) {
    records.push(rec);
  }
  const input = source.stats?.() ?? {
    inputTotal: 0,
    uniqueExternalIds: 0,
    strong: records.length,
    nonStrong: 0,
    orphan: 0,
    invalidEan: 0,
    emitted: records.length,
  };

  if (!stages.includes("match")) {
    log(`\nresolve завершён: ${records.length} записей. Стадия match не запрошена.`);
    return;
  }

  /* ── Stage 20: match (read-only) ── */

  const prisma = getPrisma();
  const ledger = await Ledger.load(ledgerPath(source.key), runId);
  log(`[ledger] прошлых наблюдений: ${ledger.size} (подсказки, не решения)\n`);

  const stage = await runMatchStage({
    prisma,
    source,
    records,
    ledger,
    statementTimeoutMs: Number(values["statement-timeout-ms"]),
    dupBatchSize: Number(values["dup-batch-size"]),
    log,
  });

  /* ── построчный вывод для ручной проверки (dry-run небольшой выборки) ── */

  if (values["print-records"] || stage.results.length <= 50) {
    log(`\n─── Записи (${stage.results.length}) ───`);
    log(`${"действие".padEnd(18)} ${"исход".padEnd(22)} ${"id".padEnd(10)} флаги  brand | name → кандидат`);
    for (const r of stage.results) log(auditConsoleLine(r));
    log("");
  }

  /* ── Stage 30–60: запись ── */

  let write = emptyWriteStats();
  if (wantsWrite) {
    const allowlist = values.allowlist
      ? await loadAllowlist(String(values.allowlist))
      : null;
    write = await runWriteStages({
      prisma,
      results: stage.results,
      allowlist,
      apply: Boolean(values.apply),
      imageConcurrency: Number(values["image-concurrency"]),
      log,
    });
  }

  /* ── alias-EAN: на read-only стадиях только считаем, ничего не пишем ── */

  const aliasEan = emptyAliasEanStats();
  const decisions = await loadManualDecisions(source.key);
  aliasEan.confirmed = decisions.byExternalId.size;
  aliasEan.invalidDecision = decisions.invalid.length;
  aliasEan.blocked = stage.candidates.filter(
    (c) => c.outcome === "REVIEW_CANDIDATE" || c.outcome === "SUSPECT_DUPLICATE",
  ).length;
  if (decisions.invalid.length > 0) {
    log(`[alias] ⚠ отклонено валидацией: ${decisions.invalid.length}`);
    for (const i of decisions.invalid) log(`   строка ${i.line}: ${i.reason}`);
  }
  log(
    `[alias] решений: ${aliasEan.confirmed}, BLOCKED без решения: ${aliasEan.blocked}. ` +
      `Запись alias выполняется стадией alias, здесь только учёт.`,
  );

  /* ── отчёт ── */

  const dir = reportDir(source.key, runId);
  await writeAudit(dir, stage.results);
  await writeReport(
    dir,
    {
      runId,
      source: source.key,
      startedAt: startedAt.toISOString(),
      durationSec: Math.round((Date.now() - startedAt.getTime()) / 1000),
      dryRun: !values.apply,
      input,
      write,
      match: stage.match ?? emptyMatchStats(),
      state: stage.state ?? emptyStateStats(),
      aliasEan,
      errors: { total: stage.errors, byStage: { match: stage.errors } },
      dm: { refreshed: false, skippedReason: "write stages not implemented" },
    },
    stage.candidates,
  );

  log(`\n─────────── Итог (read-only) ───────────`);
  log(`Вход:        strong=${input.strong}  orphan=${input.orphan}  emitted=${input.emitted}`);
  log(`Матчинг:     NEW=${stage.match.new}  exists=${stage.match.existsByBarcode + stage.match.existsByExternalId}` +
      `  placeholder=${stage.match.placeholderUpgrade}`);
  log(`К разбору:   suspect=${stage.match.suspectDuplicate}  review=${stage.match.reviewCandidate}` +
      `  conflict=${stage.match.eanConflict}`);
  log(`Состояние:   complete=${stage.state.complete}  partial=${stage.state.partial}` +
      `  notStarted=${stage.state.notStarted}  blocked=${stage.state.blocked}`);
  if (stage.state.duplicateCheckSkipped > 0) {
    log(
      `⚠ NEW НЕ ОКОНЧАТЕЛЕН: у ${stage.state.duplicateCheckSkipped} записей ` +
        `не выполнена проверка на дубли (тиры 4–5).`,
    );
    // Незавершённая проверка — не успех: сигнализируем вызывающему.
    process.exitCode = 3;
  }
  if (stage.state.ledgerDrift > 0) {
    log(`⚠ Журнал утверждал COMPLETE, факт иной: ${stage.state.ledgerDrift} записей`);
  }
  if (wantsWrite) {
    const w = write;
    log(
      `План:        Product=${w.planned.products} raw=${w.planned.raw} ` +
        `Ingredient=${w.planned.ingredients} ProductIngredient=${w.planned.productIngredients}`,
    );
    log(
      `Факт:        Product=${w.created.products} raw=${w.created.raw} ` +
        `Ingredient=${w.created.ingredients} ProductIngredient=${w.created.productIngredients}` +
        (values.apply ? "" : "   ← DRY-RUN, записи не было"),
    );
    log(
      `Изображения: скачано=${w.images.downloaded} ` +
        `будет скачано=${w.images.would_download} из кэша=${w.images.skipped_existing} ` +
        `нет URL=${w.images.no_image} ошибок=${w.images.failed}`,
    );
    if (w.skippedImageFailed > 0) {
      log(
        `⚠ Пропущено из-за незагруженных изображений: ${w.skippedImageFailed} ` +
          `(останутся NEW, повторный прогон попробует снова)`,
      );
    }
    if (w.raceLost > 0) log(`⚠ Проиграно гонок за EAN: ${w.raceLost}`);
  }
  log(`Ошибок:      ${stage.errors}`);
  log(`\nОтчёт: ${dir}`);
  log(
    values.apply
      ? `\nРежим APPLY. Фактически записано: Product=${write.created.products}, ` +
          `raw=${write.created.raw}, Ingredient=${write.created.ingredients}, ` +
          `ProductIngredient=${write.created.productIngredients}.`
      : `\nЗаписи в Product / raw / Ingredient НЕ производилось (dry-run).`,
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(closeDb);
