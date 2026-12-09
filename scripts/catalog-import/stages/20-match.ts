/**
 * Stage 10 + 20: resolve → проверка существования. ТОЛЬКО ЧТЕНИЕ.
 *
 * Стадия ничего не пишет в Product / NationalCatalogRawProduct / Ingredient.
 * Единственная запись на диск — леджер и файлы отчёта.
 *
 * Порядок для каждой записи:
 *   1. hint = ledger.hint(id)                 ← подсказка, НЕ решение
 *   2. identity = matchIdentity(...)          ← тиры 1–3 по фактам БД
 *   3. state = computeState(...)              ← фактическое состояние БД+ФС
 *   4. drift = ledger.isDrift(hint, state)    ← расхождение журнала с фактом
 *
 * Решение о пропуске принимается по state.lifecycle === "COMPLETE",
 * никогда по леджеру (§7.1).
 */

import type { PrismaClient } from "@prisma/client";
import { hasUsableComposition } from "./60-ingredients";
import { VERIFY_BATCH } from "../config";
import { Ledger } from "../lib/ledger";
import { findDuplicateCandidates, matchIdentity } from "../lib/matcher";
import { emptyMatchStats, emptyStateStats } from "../lib/report";
import { computeState, loadBatchFacts } from "../lib/verify-state";
import { BLOCKED_OUTCOMES } from "../types";
import type {
  CanonicalImportRecord,
  ImportSource,
  MatchResult,
  MatchStats,
  StateStats,
} from "../types";

export interface MatchStageResult {
  results: MatchResult[];
  /** Записи, требующие ручного разбора (BLOCKED-исходы). */
  candidates: MatchResult[];
  match: MatchStats;
  state: StateStats;
  errors: number;
}

export async function runMatchStage(args: {
  prisma: PrismaClient;
  source: ImportSource;
  records: readonly CanonicalImportRecord[];
  ledger: Ledger;
  statementTimeoutMs: number;
  dupBatchSize: number;
  log: (m: string) => void;
}): Promise<MatchStageResult> {
  const { prisma, source, records, ledger, log } = args;

  const match = emptyMatchStats();
  const state = emptyStateStats();
  const results: MatchResult[] = [];
  let errors = 0;

  /* ── тиры 1–3: батчами, 4–5 запросов на VERIFY_BATCH записей ── */

  for (let i = 0; i < records.length; i += VERIFY_BATCH) {
    const batch = records.slice(i, i + VERIFY_BATCH);
    const facts = await loadBatchFacts(prisma, batch, source.placeholderBarcodePrefix);

    for (const record of batch) {
      try {
        const identity = matchIdentity(record, facts, source.placeholderBarcodePrefix);
        const blocked = BLOCKED_OUTCOMES.has(identity.outcome);

        const recState = await computeState(record, facts, identity.existing, {
          blocked,
          hasValidComposition: hasValidComposition(record.compositionRaw),
        });

        results.push({
          record,
          outcome: identity.outcome,
          existing: identity.existing,
          confidence: identity.confidence,
          reason: identity.reason,
          state: recState,
        });

        if (ledger.isDrift(ledger.hint(record.externalId), recState.lifecycle)) {
          state.ledgerDrift++;
        }
      } catch (e) {
        errors++;
        log(`[match] ${record.externalId}: ОШИБКА — ${(e as Error).message}`);
      }
    }

    log(`[match] обработано ${Math.min(i + VERIFY_BATCH, records.length)}/${records.length}`);
  }

  /* ── тиры 4–5: только среди NEW, одним проходом ── */

  const newRecords = results
    .filter((r) => r.outcome === "NEW")
    .map((r) => r.record);

  if (newRecords.length > 0) {
    log(
      `[match] поиск дублей по нормализованному имени: ${newRecords.length} записей, ` +
        `батч ${args.dupBatchSize}, statement_timeout ${args.statementTimeoutMs} мс`,
    );
    const dupes = await findDuplicateCandidates(prisma, newRecords, {
      statementTimeoutMs: args.statementTimeoutMs,
      batchSize: args.dupBatchSize,
      log,
    });

    state.duplicateCheckSkipped = dupes.skipped;
    if (dupes.batches.failed > 0) {
      log(
        `[match] ⚠ не выполнено батчей: ${dupes.batches.failed}/${dupes.batches.total}. ` +
          `${dupes.skipped} записей остаются NEW без проверки на дубли — ` +
          `результат NEW нельзя считать окончательным.`,
      );
    }

    for (const r of results) {
      const d = dupes.matches.get(r.record.externalId);
      if (!d || r.outcome !== "NEW") continue;
      r.outcome = d.outcome;
      r.existing = d.existing;
      r.confidence = d.confidence;
      r.reason = d.reason;
      r.state.lifecycle = "BLOCKED";
    }
  }

  /* ── статистика + леджер ── */

  for (const r of results) {
    bumpMatch(match, r);
    bumpState(state, r);
    await ledger.append({
      source: source.key,
      externalId: r.record.externalId,
      ean: r.record.ean,
      outcome: r.outcome,
      lifecycle: r.state.lifecycle,
      state: r.state,
      productId: r.existing?.id ?? null,
      error: null,
    });
  }

  const candidates = results.filter((r) => BLOCKED_OUTCOMES.has(r.outcome));
  return { results, candidates, match, state, errors };
}

/* ───────── helpers ───────── */

/**
 * Состав считается пригодным, только если похож на список INCI.
 * Маркетинговый текст не должен попадать в Ingredient (в таблице уже
 * 73 440 строк, см. docs/ingredient-dedup-plan.md).
 *
 * Пустой/непригодный состав → ingredients = "na" (обоснованный пропуск),
 * а не "missing".
 */
function hasValidComposition(raw: string | null): boolean {
  // Единый язык-независимый валидатор со стадией 60 (запись Ingredient):
  // match-state и write-state не должны расходиться, а русский/mixed INCI
  // обязан приниматься так же, как английский (см. 60-ingredients.ts).
  return hasUsableComposition(raw);
}

function bumpMatch(s: MatchStats, r: MatchResult): void {
  switch (r.outcome) {
    case "NEW":
      s.new++;
      break;
    case "EXISTS_BY_BARCODE":
      s.existsByBarcode++;
      break;
    case "EXISTS_BY_EXTERNAL_ID":
      s.existsByExternalId++;
      break;
    case "PLACEHOLDER_UPGRADE":
      s.placeholderUpgrade++;
      break;
    case "SUSPECT_DUPLICATE":
      s.suspectDuplicate++;
      break;
    case "REVIEW_CANDIDATE":
      s.reviewCandidate++;
      break;
    case "EAN_CONFLICT":
      s.eanConflict++;
      break;
  }
}

function bumpState(s: StateStats, r: MatchResult): void {
  switch (r.state.lifecycle) {
    case "COMPLETE":
      s.complete++;
      break;
    case "PARTIAL":
      s.partial++;
      if (r.state.product === "missing") s.partialByStage.product++;
      if (r.state.raw === "missing") s.partialByStage.raw++;
      if (r.state.ingredients === "missing") s.partialByStage.ingredients++;
      break;
    case "NOT_STARTED":
      s.notStarted++;
      break;
    case "BLOCKED":
      s.blocked++;
      break;
  }
}
