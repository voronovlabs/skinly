/**
 * Валидация штрихкодов КОДОМ (LLM за математику не отвечает).
 * Контрольная сумма — общий isValidEan из farera/barcode-list
 * (GS1 mod-10, поддерживает EAN-8 / GTIN-12(UPC-A) / EAN-13 / GTIN-14).
 */

export { isValidEan } from "../farera/barcode-list";

/** Убирает пробелы/дефисы; null, если после очистки это не 8–14 цифр. */
export function normalizeBarcode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[\s-]/g, "");
  if (!/^\d{8,14}$/.test(digits)) return null;
  return digits;
}

export function gtinFormat(code: string): string | null {
  switch (code.length) {
    case 8:
      return "EAN-8";
    case 12:
      return "GTIN-12/UPC-A";
    case 13:
      return "EAN-13";
    case 14:
      return "GTIN-14";
    default:
      return null;
  }
}
