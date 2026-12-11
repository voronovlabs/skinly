/**
 * Логгер в стиле остальных скриптов проекта (см. scripts/magnit-cosmetic/logger.ts).
 */

let debugEnabled = false;

export function setDebug(v: boolean): void {
  debugEnabled = v;
}

export function ts(msg: string): void {
  const t = new Date().toISOString().slice(11, 19);
  console.log(`[${t}] ${msg}`);
}

export function log(msg: string): void {
  console.log(msg);
}

export function debug(msg: string): void {
  if (debugEnabled) ts(`[debug] ${msg}`);
}
