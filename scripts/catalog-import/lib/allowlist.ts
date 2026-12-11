/**
 * Allowlist: явный список externalId, разрешённых к импорту.
 *
 * Формат — текстовый файл, один externalId на строку. Пустые строки и строки,
 * начинающиеся с `#`, игнорируются, поэтому список можно комментировать.
 *
 * Зачем отдельный механизм, а не --limit N: --limit берёт первые N в порядке
 * файла источника, то есть набор меняется при любом изменении входных данных.
 * Тестовый прогон должен быть воспроизводимым и проверяться поштучно.
 */

import { promises as fs } from "node:fs";

export async function loadAllowlist(file: string): Promise<Set<string>> {
  const raw = await fs.readFile(file, "utf-8");
  const ids = new Set<string>();
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    // Допускаем «id  # комментарий».
    ids.add(t.split(/\s+/)[0]);
  }
  if (ids.size === 0) {
    throw new Error(`allowlist ${file}: не найдено ни одного externalId`);
  }
  return ids;
}
