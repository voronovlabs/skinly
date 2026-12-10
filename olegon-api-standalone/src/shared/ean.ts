/**
 * Валидация GTIN (копия isValidEan из scripts/farera/barcode-list.ts Skinly).
 */

/**
 * Валидный ли GTIN (EAN-8 / EAN-13 / GTIN-14) по контрольной сумме.
 * EAN-12 (UPC-A) тоже принимаем как валидный GTIN.
 */
export function isValidEan(code: string): boolean {
  if (!/^\d+$/.test(code)) return false;
  if (![8, 12, 13, 14].includes(code.length)) return false;
  const digits = code.split("").map(Number);
  const check = digits.pop()!;
  let sum = 0;
  // Вес 3/1, начиная с крайней правой цифры данных.
  for (let i = digits.length - 1, pos = 1; i >= 0; i--, pos++) {
    sum += digits[i] * (pos % 2 === 1 ? 3 : 1);
  }
  const computed = (10 - (sum % 10)) % 10;
  return computed === check;
}
