/**
 * Реестр источников импорта.
 *
 * Добавление нового источника (Золотое Яблоко, Лэтуаль, Ozon, …):
 *   1. sources/<name>.ts — реализовать ImportSource.resolve();
 *   2. зарегистрировать здесь;
 *   3. добавить ключ в фильтр source в sql/dm/20_dm_products.sql
 *      (иначе товары не попадут в DM-слой и в рекомендации);
 *   4. при необходимости — расширить маппинг категорий (lvl2) там же.
 *
 * Стадии pipeline при этом НЕ меняются.
 */

import type { ImportSource } from "../types";
import { magnitOlegonSource } from "./magnit-olegon";
import { podrygkaSource } from "./podrygka";

export const SOURCES: Readonly<Record<string, ImportSource>> = {
  [magnitOlegonSource.key]: magnitOlegonSource,
  [podrygkaSource.key]: podrygkaSource,
};

export function getSource(key: string): ImportSource {
  const s = SOURCES[key];
  if (!s) {
    throw new Error(
      `Неизвестный источник "${key}". Доступны: ${Object.keys(SOURCES).join(", ")}`,
    );
  }
  return s;
}
