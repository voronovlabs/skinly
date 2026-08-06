/**
 * Read-only preflight ручных alias-EAN решений.
 *
 *   npm run catalog:alias-preflight -- magnit_cosmetic
 *
 * Показывает, что ИМЕННО будет записано, и ничего не пишет. Использует тот же
 * planAlias(), что и стадия записи, — решение принимается одним куском кода,
 * поэтому preflight не может разойтись с реальным поведением.
 *
 * Exit code 1 — есть отклонённые решения или конфликты.
 */

import { parseArgs } from "node:util";
import { closeDb, getPrisma } from "./lib/db";
import { planAlias, type AliasPlan } from "./lib/identifier";
import { loadManualDecisions, manualDecisionsPath } from "./lib/manual-decisions";
import { getSource } from "./sources/registry";

async function main(): Promise<void> {
  const { positionals } = parseArgs({ allowPositionals: true, options: {} });
  const sourceKey = positionals[0];
  if (!sourceKey) {
    console.log("Использование: npm run catalog:alias-preflight -- <source>");
    return;
  }
  const source = getSource(sourceKey);

  console.log(`\n═══ Alias-EAN preflight: ${source.title} ═══`);
  console.log(`файл решений: ${manualDecisionsPath(sourceKey)}\n`);

  const { byExternalId, invalid } = await loadManualDecisions(sourceKey);

  if (invalid.length > 0) {
    console.log(`⚠ Отклонено валидацией: ${invalid.length}`);
    for (const i of invalid) console.log(`   строка ${i.line}: ${i.reason}`);
    console.log("");
  }
  if (byExternalId.size === 0) {
    console.log("Решений нет — записывать нечего.");
    return;
  }

  // EAN из источника — чтобы поймать устаревший файл решений.
  const eanByExternalId = new Map<string, string>();
  for await (const rec of source.resolve({ log: () => {} })) {
    eanByExternalId.set(rec.externalId, rec.ean);
  }

  const prisma = getPrisma();
  const plans: AliasPlan[] = [];
  for (const [externalId, decision] of byExternalId) {
    // null → planAlias вернёт ALIAS_REJECTED: решение не подтверждено
    // актуальным входным файлом.
    const recordEan = eanByExternalId.get(externalId) ?? null;
    plans.push(await planAlias(prisma, decision, recordEan));
  }

  const icon: Record<string, string> = {
    ALIAS_CREATED: "✓",
    ALIAS_ALREADY_EXISTS: "=",
    EAN_ALIAS_CONFLICT: "✗",
    ALIAS_REJECTED: "✗",
  };

  for (const p of plans) {
    const d = p.decision;
    console.log(`${icon[p.outcome]} ${p.outcome}  externalId=${d.externalId}`);
    console.log(`    ${p.reason}`);
    if (p.conflictWith) {
      console.log(
        `    конфликт с: ${p.conflictWith.id} ${p.conflictWith.barcode} ` +
          `${p.conflictWith.brand} — ${p.conflictWith.name}`,
      );
    }
    if (p.write) {
      console.log(`    БУДЕТ ЗАПИСАНО в ProductIdentifier:`);
      console.log(`      productId   = ${p.write.productId}`);
      console.log(`      type        = ${p.write.type}`);
      console.log(`      value       = ${p.write.value}`);
      console.log(`      source      = ${p.write.source}`);
      console.log(`      confirmedBy = ${p.write.confirmedBy}`);
      console.log(`      confirmedAt = ${p.write.confirmedAt}`);
      console.log(`      note        = ${p.write.note ?? "—"}`);
      console.log(`    НЕ будет изменено: Product.barcode, состав, raw-слой`);
      console.log(`    НЕ будет создано: Product, NationalCatalogRawProduct`);
    }
    console.log("");
  }

  const c = (o: string) => plans.filter((p) => p.outcome === o).length;
  const invalidDecision = c("ALIAS_REJECTED") + invalid.length;

  console.log("─── Сводка (те же счётчики, что в summary.json) ───");
  console.log(`  aliasEan.confirmed       ${byExternalId.size}`);
  console.log(`  aliasEan.created         ${c("ALIAS_CREATED")}   ← будет создано`);
  console.log(`  aliasEan.alreadyExists   ${c("ALIAS_ALREADY_EXISTS")}`);
  console.log(`  aliasEan.conflict        ${c("EAN_ALIAS_CONFLICT")}`);
  console.log(`  aliasEan.invalidDecision ${invalidDecision}`);
  console.log(
    `  aliasEan.blocked         — считается стадией match ` +
      `(REVIEW/SUSPECT без решения)`,
  );
  console.log(`\nЗаписи не производилось.`);

  if (c("EAN_ALIAS_CONFLICT") > 0 || invalidDecision > 0) {
    process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(closeDb);
