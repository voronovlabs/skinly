/**
 * Извлечение бренда Podrygka и очистка названия.
 *
 * На карточках podrygka.ru бренд в заголовке выделен обратными кавычками:
 *   «Крем для лица `ARTS` ESSENTIAL CARE … 50 мл»
 * Первый токен в кавычках = бренд (устойчивое соглашение сайта, проверено на
 * 40 карточках). Это надёжнее, чем текст ссылки «все товары бренда», которая
 * у части карточек (ARTS) показывает СЛУЖЕБНУЮ подпись, а не имя бренда.
 *
 * Никакого угадывания брендов LLM — только детерминированные правила:
 * бэктик-токен из заголовка, характеристика «Бренд», ссылка бренда (с
 * фильтром служебных подписей).
 */

/** Служебные подписи ссылок — НИКОГДА не бренд. */
const UI_BRAND_PHRASES: RegExp[] = [
  /^все товары( бренда| марки)?$/i,
  /^перейти к бренду$/i,
  /^смотреть все( товары)?$/i,
  /^показать все( товары)?$/i,
  /^товары бренда$/i,
  /^каталог бренда$/i,
  /^все бренды$/i,
  /^к бренду$/i,
  /^бренд$/i,
];

export function isUiBrandPhrase(s: string | null | undefined): boolean {
  const t = (s ?? "").trim();
  if (!t) return false;
  return UI_BRAND_PHRASES.some((re) => re.test(t));
}

/** Первый токен в обратных кавычках из заголовка — кандидат-бренд. */
export function brandFromTitle(name: string | null | undefined): string | null {
  const m = (name ?? "").match(/`([^`]+)`/);
  if (!m) return null;
  const t = m[1].replace(/\s+/g, " ").trim();
  return t.length > 0 && t.length <= 60 ? t : null;
}

/** Убирает обратные кавычки из названия и схлопывает пробелы. */
export function cleanTitleBackticks(name: string | null | undefined): string {
  return (name ?? "").replace(/`/g, " ").replace(/\s+/g, " ").trim();
}
