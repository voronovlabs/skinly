/**
 * Хранение данных пайплайна: потоковый JSONL. Реализация общая с
 * scripts/magnit-cosmetic/storage.ts (streamJsonl / readJsonlKeys /
 * appendJsonl / AtomicJsonlWriter / saveJson) — она уже используется
 * кросс-источниково (catalog-import, olegon-api). Здесь только пути Подружки.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { PATHS } from "./config";

export {
  AtomicJsonlWriter,
  appendJsonl,
  readJsonlKeys,
  saveJson,
  streamJsonl,
} from "../magnit-cosmetic/storage";

export async function saveDebugHtml(externalId: string, html: string): Promise<void> {
  const file = path.join(PATHS.debugDir, `${externalId}.html`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, html, "utf-8");
}
