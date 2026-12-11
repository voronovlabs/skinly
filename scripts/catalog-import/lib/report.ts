/**
 * Отчёт стадий: summary.json (машиночитаемый) + candidates.jsonl (ручной
 * разбор) + report.md (человекочитаемый).
 *
 * Конвенция — summary.json существующих пайплайнов (data/<source>/summary.json).
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import type {
  AliasEanStats,
  MatchResult,
  MatchStats,
  ResolveStats,
  StateStats,
} from "../types";
import type { WriteStats } from "../stages/write";

export interface RunReport {
  runId: string;
  source: string;
  startedAt: string;
  durationSec: number;
  dryRun: boolean;
  input: ResolveStats;
  match: MatchStats;
  state: StateStats;
  aliasEan: AliasEanStats;
  write: WriteStats;
  errors: { total: number; byStage: Record<string, number> };
  dm: { refreshed: boolean; skippedReason: string | null };
}

export function emptyAliasEanStats(): AliasEanStats {
  return {
    confirmed: 0,
    created: 0,
    alreadyExists: 0,
    conflict: 0,
    blocked: 0,
    invalidDecision: 0,
  };
}

export function emptyMatchStats(): MatchStats {
  return {
    new: 0,
    existsByBarcode: 0,
    existsByExternalId: 0,
    placeholderUpgrade: 0,
    suspectDuplicate: 0,
    reviewCandidate: 0,
    eanConflict: 0,
  };
}

export function emptyStateStats(): StateStats {
  return {
    complete: 0,
    partial: 0,
    notStarted: 0,
    blocked: 0,
    partialByStage: { product: 0, raw: 0, ingredients: 0 },
    ledgerDrift: 0,
    duplicateCheckSkipped: 0,
  };
}

export async function writeReport(
  dir: string,
  report: RunReport,
  candidates: readonly MatchResult[],
): Promise<void> {
  await fs.mkdir(dir, { recursive: true });

  await fs.writeFile(
    path.join(dir, "summary.json"),
    JSON.stringify(report, null, 2),
    "utf-8",
  );

  const lines = candidates.map((c) =>
    JSON.stringify({
      externalId: c.record.externalId,
      ean: c.record.ean,
      outcome: c.outcome,
      confidence: c.confidence,
      reason: c.reason,
      incoming: { brand: c.record.brand, name: c.record.name },
      existing: c.existing,
    }),
  );
  await fs.writeFile(
    path.join(dir, "candidates.jsonl"),
    lines.length ? lines.join("\n") + "\n" : "",
    "utf-8",
  );

  // Машиночитаемый план — для сверки и для diff между прогонами.
  const planLines = report.write.plan.map((p) => JSON.stringify(p));
  await fs.writeFile(
    path.join(dir, "write-plan.jsonl"),
    planLines.length ? planLines.join("\n") + "\n" : "",
    "utf-8",
  );

  await fs.writeFile(path.join(dir, "report.md"), renderMarkdown(report, candidates), "utf-8");
}

/* ═══════════════════════════ audit.jsonl ═══════════════════════════ */

/**
 * Предполагаемое действие импорта в терминах ручной проверки. Считается ИЗ
 * outcome + state, чтобы аудит читался без знания внутренней модели.
 */
export type PlannedAction =
  | "CREATE"             // NEW, ничего в БД нет → будет создан Product/raw/ingredients
  | "COMPLETE_PARTIAL"   // наш товар уже есть, но не все стадии (raw/ingredients) выполнены
  | "MATCH_EXISTING"     // товар уже импортирован (тиры 1–3), делать нечего
  | "POSSIBLE_DUPLICATE" // тиры 4–5: похож на существующий, требует ручного решения
  | "SKIP"               // EAN_CONFLICT и прочие блокирующие исходы
  | "ERROR";

export function plannedAction(r: MatchResult): PlannedAction {
  switch (r.outcome) {
    case "NEW":
      return r.state.lifecycle === "PARTIAL" ? "COMPLETE_PARTIAL" : "CREATE";
    case "EXISTS_BY_BARCODE":
    case "EXISTS_BY_EXTERNAL_ID":
    case "PLACEHOLDER_UPGRADE":
      return r.state.lifecycle === "PARTIAL" ? "COMPLETE_PARTIAL" : "MATCH_EXISTING";
    case "SUSPECT_DUPLICATE":
    case "REVIEW_CANDIDATE":
      return "POSSIBLE_DUPLICATE";
    case "EAN_CONFLICT":
      return "SKIP";
    default:
      return "ERROR";
  }
}

/** Строка audit.jsonl: всё, что нужно для ручной проверки одной записи. */
export function auditLine(r: MatchResult): Record<string, unknown> {
  const rec = r.record;
  return {
    source: rec.sourceKey,
    externalId: rec.externalId,
    ean: rec.eanIsPlaceholder ? null : rec.ean,
    placeholderBarcode: rec.eanIsPlaceholder ? rec.ean : null,
    pageUrl: rec.pageUrl,
    normalized: {
      brand: rec.brand,
      name: rec.name,
      category: rec.category,
      categoryHint: rec.categoryHint,
      breadcrumbs: rec.breadcrumbs,
      hasDescription: !!rec.descriptionRu,
      descriptionLen: rec.descriptionRu?.length ?? 0,
      hasIngredients: !!rec.compositionRaw,
      ingredientsLen: rec.compositionRaw?.length ?? 0,
      ingredientsPreview: rec.compositionRaw ? rec.compositionRaw.slice(0, 160) : null,
      imageUrl: rec.sourceImageUrl,
      emoji: rec.emoji,
    },
    raw: rec.raw,
    dedup: {
      outcome: r.outcome,
      confidence: r.confidence,
      reason: r.reason,
      candidate: r.existing,
    },
    state: r.state,
    plannedAction: plannedAction(r),
  };
}

/**
 * audit.jsonl — по ВСЕМ записям прогона (candidates.jsonl — только BLOCKED).
 * Нужен для ручной проверки качества до массового импорта: исходные данные
 * источника, нормализованные поля, кандидат-дубль, причина, уверенность,
 * предполагаемое действие.
 */
export async function writeAudit(dir: string, results: readonly MatchResult[]): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "audit.jsonl");
  const lines = results.map((r) => JSON.stringify(auditLine(r)));
  await fs.writeFile(file, lines.length ? lines.join("\n") + "\n" : "", "utf-8");
  return file;
}

/** Компактная строка для консоли dry-run (одна на запись). */
export function auditConsoleLine(r: MatchResult): string {
  const rec = r.record;
  const flags = [
    rec.compositionRaw ? "inci✓" : "inci✗",
    rec.descriptionRu ? "desc✓" : "desc✗",
    rec.sourceImageUrl ? "img✓" : "img✗",
  ].join(" ");
  const cand = r.existing
    ? ` → [${r.existing.source}] ${r.existing.brand} | ${r.existing.name.slice(0, 50)} (${r.existing.barcode})`
    : "";
  return (
    `${plannedAction(r).padEnd(18)} ${r.outcome.padEnd(22)} ${rec.externalId.padEnd(10)} ` +
    `${flags}  ${rec.brand} | ${rec.name.slice(0, 70)}${cand}` +
    (r.outcome === "REVIEW_CANDIDATE" ? ` sim=${r.confidence.toFixed(2)}` : "")
  );
}

function renderMarkdown(r: RunReport, candidates: readonly MatchResult[]): string {
  const L: string[] = [];
  L.push(`# Импорт каталога — ${r.source}`);
  L.push("");
  L.push(`**Run:** \`${r.runId}\`  ·  **Начат:** ${r.startedAt}  ·  ` +
    `**Длительность:** ${r.durationSec} с  ·  ` +
    `**Режим:** ${r.dryRun ? "DRY-RUN (записи нет)" : "APPLY"}`);
  L.push("");

  L.push("## Вход");
  L.push("");
  L.push("| Метрика | Значение |");
  L.push("|---|---|");
  L.push(`| Строк во входном файле | ${r.input.inputTotal} |`);
  L.push(`| Уникальных externalId (last-wins) | ${r.input.uniqueExternalIds} |`);
  L.push(`| status = strong | ${r.input.strong} |`);
  L.push(`| Прочие статусы (не импортируем) | ${r.input.nonStrong} |`);
  L.push(`| Невалидный EAN (checksum) | ${r.input.invalidEan} |`);
  L.push(`| Осиротевшие (нет контента) | ${r.input.orphan} |`);
  L.push(`| Отдано в pipeline | ${r.input.emitted} |`);
  L.push("");

  L.push("## Матчинг");
  L.push("");
  L.push("| Исход | Кол-во | Действие |");
  L.push("|---|---|---|");
  L.push(`| NEW | ${r.match.new} | импорт |`);
  L.push(`| EXISTS_BY_BARCODE | ${r.match.existsByBarcode} | пропуск |`);
  L.push(`| EXISTS_BY_EXTERNAL_ID | ${r.match.existsByExternalId} | пропуск / дозаполнение |`);
  L.push(`| PLACEHOLDER_UPGRADE | ${r.match.placeholderUpgrade} | апгрейд баркода |`);
  L.push(`| SUSPECT_DUPLICATE | ${r.match.suspectDuplicate} | **только отчёт** |`);
  L.push(`| REVIEW_CANDIDATE | ${r.match.reviewCandidate} | **только отчёт** |`);
  L.push(`| EAN_CONFLICT | ${r.match.eanConflict} | **только отчёт** |`);
  L.push("");

  L.push("## Состояние записей (partial-state model)");
  L.push("");
  L.push("| Состояние | Кол-во |");
  L.push("|---|---|");
  L.push(`| COMPLETE | ${r.state.complete} |`);
  L.push(`| PARTIAL | ${r.state.partial} |`);
  L.push(`| NOT_STARTED | ${r.state.notStarted} |`);
  L.push(`| BLOCKED | ${r.state.blocked} |`);
  L.push("");
  if (r.state.partial > 0) {
    L.push("Чего не хватает у PARTIAL-записей:");
    L.push("");
    L.push(`- product: ${r.state.partialByStage.product}`);
    L.push(`- raw: ${r.state.partialByStage.raw}`);
    L.push(`- ingredients: ${r.state.partialByStage.ingredients}`);
    L.push("");
    L.push("> ⚠️ Stage 70 (refresh DM) заблокирован, пока есть PARTIAL-записи.");
    L.push("> Снять гейт осознанно можно флагом `--allow-partial-refresh`.");
    L.push("");
  }
  if (r.state.duplicateCheckSkipped > 0) {
    L.push(
      `> ⚠️ **NEW не окончателен: у ${r.state.duplicateCheckSkipped} записей ` +
        `не выполнена проверка на дубли (тиры 4–5).** Причина — таймаут батча ` +
        `или отсутствие пригодного ключа бренда. Эти записи числятся NEW, но ` +
        `среди них могут быть SUSPECT_DUPLICATE / REVIEW_CANDIDATE. ` +
        `Повторите прогон с бо́льшим \`--statement-timeout-ms\` и меньшим ` +
        `\`--dup-batch-size\`, пока счётчик не станет нулевым.`,
    );
    L.push("");
  }
  if (r.state.ledgerDrift > 0) {
    L.push(
      `> ⚠️ **Расхождение журнала с БД: ${r.state.ledgerDrift} записей.** ` +
        `Журнал утверждал COMPLETE, фактически запись не завершена. Обычная ` +
        `причина — прерванный прогон (строка в журнал записалась, транзакция ` +
        `откатилась) или запуск тем же журналом на другом окружении. ` +
        `На корректность не влияет: решения принимаются по факту, не по журналу.`,
    );
    L.push("");
  }

  if (r.write.eligible > 0 || r.write.skippedNotNew > 0) {
    L.push(`## Импорт (стадии 30–60)${r.dryRun ? " — DRY-RUN, записи не было" : ""}`);
    L.push("");
    if (r.dryRun) {
      L.push(
        "> Колонка **Факт** пуста, потому что запись не выполнялась. " +
          "**План** — это то, что произойдёт при `--apply`; числа получены " +
          "реальным вызовом `dm.norm_ingredients` и выборкой из БД.",
      );
      L.push("");
    }
    L.push("| Метрика | План | Факт (записано) |");
    L.push("|---|---:|---:|");
    L.push(`| Product | ${r.write.planned.products} | ${r.write.created.products} |`);
    L.push(`| Raw-записей | ${r.write.planned.raw} | ${r.write.created.raw} |`);
    L.push(
      `| Ingredient (новых) | ${r.write.planned.ingredients} | ${r.write.created.ingredients} |`,
    );
    L.push(
      `| ProductIngredient | ${r.write.planned.productIngredients} | ` +
        `${r.write.created.productIngredients} |`,
    );
    L.push("");
    L.push("| Отбор | Значение |");
    L.push("|---|---|");
    L.push(`| К импорту (NEW ∩ allowlist) | ${r.write.eligible} |`);
    L.push(`| Пропущено: не NEW | ${r.write.skippedNotNew} |`);
    L.push(`| Пропущено: вне allowlist | ${r.write.skippedNotAllowlisted} |`);
    L.push(`| **Пропущено: не скачалось изображение** | ${r.write.skippedImageFailed} |`);
    L.push(`| **Пропущено: EAN дублируется во входе** | ${r.write.duplicateEanInInput} |`);
    L.push(`| Ingredient уже есть в каталоге | ${r.write.ingredientsExisting} |`);
    L.push(`| Без пригодного состава (na) | ${r.write.ingredientsNa} |`);
    L.push(`| Изображений скачано (файл записан) | ${r.write.images.downloaded} |`);
    L.push(`| Изображений будет скачано (dry-run) | ${r.write.images.would_download} |`);
    L.push(`| Изображений из кэша | ${r.write.images.skipped_existing} |`);
    L.push(`| Товаров без изображения | ${r.write.images.no_image} |`);
    L.push(`| Изображений с ошибкой | ${r.write.images.failed} |`);
    L.push(`| Проиграно гонок за EAN | ${r.write.raceLost} |`);
    L.push(`| Ошибок записи | ${r.write.errors} |`);
    L.push("");
    L.push(
      "> Существующие товары не изменялись: стадия работает только на " +
        "исходе NEW, режим INSERT-only.",
    );
    if (r.write.skippedImageFailed > 0) {
      L.push(
        `> ⚠️ **${r.write.skippedImageFailed} записей пропущено целиком:** у товара ` +
          `есть URL изображения, но скачать его не удалось. Product, raw и ` +
          `ingredients для них НЕ создавались — намеренно. Иначе товар навсегда ` +
          `остался бы без картинки: следующий прогон увидел бы его как ` +
          `EXISTS_BY_BARCODE и не вернулся к нему. Сейчас они остаются NEW, и ` +
          `повторный запуск снова попробует загрузку.`,
      );
      L.push("");
    }
    if (r.write.duplicateEanInInput > 0) {
      L.push(
        `> ⚠️ **${r.write.duplicateEanInInput} записей делят EAN с другими записями ` +
          `входного файла.** Импортирована первая по каждому штрихкоду. Это не ` +
          `конкуренция процессов, а качество матчинга: источник EAN присвоил один ` +
          `штрихкод разным товарам. Смотрите колонку «EAN забрал» в построчном ` +
          `плане — там указано, какая запись получила штрихкод.`,
      );
      L.push("");
    }
    if (r.write.images.no_image > 0) {
      L.push(
        `> ${r.write.images.no_image} товаров без URL изображения — импорт не ` +
          `блокируется, возвращаться к ним не за чем. В рекомендации они не ` +
          `попадут (гейт \`image_url IS NOT NULL\`).`,
      );
      L.push("");
    }

    if (r.write.plan.length > 0) {
      L.push(`### Построчный план (${r.write.plan.length})`);
      L.push("");
      L.push(
        "| externalId | EAN | Категория | Изображение | INCI-токенов | Новых Ingredient | Уже есть | Связей | Пропуск | EAN забрал |",
      );
      L.push("|---|---|---|---|---:|---:|---:|---:|---|---|");
      for (const p of r.write.plan) {
        L.push(
          `| ${p.externalId} | ${p.ean} | ${p.category} | ${p.imageStatus} | ` +
            `${p.inciTokens} | ${p.newIngredients} | ${p.existingIngredients} | ` +
            `${p.plannedLinks} | ${p.skipped ?? "—"} | ${p.eanTakenBy ?? "—"} |`,
        );
      }
      L.push("");
      L.push(
        "Числа получены реальным вызовом `dm.norm_ingredients` и выборкой " +
          "`Ingredient` из БД — при `--apply` они не изменятся. Строки с " +
          "непустым «Пропуск» импортированы не будут.",
      );
      L.push("");
    }
  }

  L.push("## Alias-EAN (ручные решения)");
  L.push("");
  L.push("| Счётчик | Значение | Смысл |");
  L.push("|---|---|---|");
  L.push(`| \`aliasEan.confirmed\` | ${r.aliasEan.confirmed} | валидных решений в файле |`);
  L.push(`| \`aliasEan.created\` | ${r.aliasEan.created} | создано связей ProductIdentifier |`);
  L.push(`| \`aliasEan.alreadyExists\` | ${r.aliasEan.alreadyExists} | связь была — идемпотентный повтор |`);
  L.push(`| \`aliasEan.conflict\` | ${r.aliasEan.conflict} | EAN занят другим товаром, не тронуто |`);
  L.push(`| \`aliasEan.blocked\` | ${r.aliasEan.blocked} | REVIEW/SUSPECT без решения — норма |`);
  L.push(`| \`aliasEan.invalidDecision\` | ${r.aliasEan.invalidDecision} | решение применить нельзя |`);
  L.push("");
  if (r.aliasEan.invalidDecision > 0) {
    L.push(
      `> ⚠️ **${r.aliasEan.invalidDecision} решений не применены.** Причины: не ` +
        `прошли валидацию файла, либо записи нет среди strong-товаров источника, ` +
        `либо целевой товар изменился. Разберите \`candidates.jsonl\` и обновите ` +
        `файл ручных решений.`,
    );
    L.push("");
  }
  if (r.aliasEan.conflict > 0) {
    L.push(
      `> ⚠️ **${r.aliasEan.conflict} конфликтов alias-EAN.** Штрихкод уже указывает ` +
        `на другой товар. Ничего не изменено — требуется ручной разбор.`,
    );
    L.push("");
  }

  L.push("## Ошибки");
  L.push("");
  L.push(`Всего: ${r.errors.total}`);
  if (r.errors.total > 0) {
    L.push("");
    for (const [stage, n] of Object.entries(r.errors.byStage)) {
      if (n > 0) L.push(`- ${stage}: ${n}`);
    }
  }
  L.push("");

  const groups: Array<[string, string]> = [
    ["EAN_CONFLICT", "Конфликты EAN"],
    ["SUSPECT_DUPLICATE", "Вероятные дубли (не смёржены)"],
    ["REVIEW_CANDIDATE", "Кандидаты на ручную проверку"],
  ];
  for (const [outcome, title] of groups) {
    const items = candidates.filter((c) => c.outcome === outcome).slice(0, 20);
    if (items.length === 0) continue;
    L.push(`## ${title} (первые ${items.length})`);
    L.push("");
    L.push("| externalId | Входящий товар | Существующий | conf |");
    L.push("|---|---|---|---|");
    for (const c of items) {
      const inc = `${c.record.brand} — ${c.record.name}`.slice(0, 70);
      const ex = c.existing
        ? `${c.existing.brand} — ${c.existing.name}`.slice(0, 70) +
          ` (${c.existing.barcode})`
        : "—";
      L.push(`| ${c.record.externalId} | ${inc} | ${ex} | ${c.confidence.toFixed(2)} |`);
    }
    L.push("");
  }

  return L.join("\n");
}
