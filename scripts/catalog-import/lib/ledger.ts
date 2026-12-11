/**
 * Append-only журнал импорта.
 *
 * ╔══════════════════════════════════════════════════════════════════════╗
 * ║ ЛЕДЖЕР — НЕ ИСТОЧНИК ИСТИНЫ.                                         ║
 * ║ Ground truth = PostgreSQL + файловое хранилище. Леджер лишь          ║
 * ║ журнал наблюдений: он сужает множество кандидатов на проверку и      ║
 * ║ наполняет отчёт. Решение о пропуске записи принимает ТОЛЬКО          ║
 * ║ верификация факта (verify-state.ts).                                 ║
 * ╚══════════════════════════════════════════════════════════════════════╝
 *
 * Леджер расходится с реальностью в обе стороны:
 *   • запись есть, данных нет — процесс упал между INSERT и appendJsonl;
 *     транзакция откатилась; товар удалили вручную; картинку стёрли;
 *     прогон делали тем же файлом на другом окружении (staging → prod);
 *   • записи нет, данные есть — леджер не перенесли; товар пришёл из
 *     другого источника или из старого stage-import.ts.
 *
 * Поэтому API намеренно не предоставляет ничего вида `shouldSkip()`.
 * Есть только `hint()` — подсказка, которую обязан перепроверить вызывающий.
 *
 * См. docs/catalog-import-architecture.md §7.1.
 */

import { appendJsonl, streamJsonl } from "../../magnit-cosmetic/storage";
import type { LedgerLine, RecordLifecycle } from "../types";

export class Ledger {
  /** externalId → последняя строка (append-only, побеждает ПОСЛЕДНЯЯ). */
  private readonly last = new Map<string, LedgerLine>();

  private constructor(
    private readonly file: string,
    private readonly runId: string,
  ) {}

  /**
   * Загружает журнал предыдущих прогонов. Конвенция last-wins — та же, что
   * в scripts/olegon-api/resume.ts::loadLastLines.
   */
  static async load(file: string, runId: string): Promise<Ledger> {
    const ledger = new Ledger(file, runId);
    for await (const { value } of streamJsonl<LedgerLine>(file)) {
      if (value?.externalId) ledger.last.set(value.externalId, value);
    }
    return ledger;
  }

  get size(): number {
    return this.last.size;
  }

  /**
   * ПОДСКАЗКА о прошлом наблюдении. Не основание для пропуска.
   *
   * Корректное использование:
   *   const hint  = ledger.hint(id);          // что мы думали
   *   const state = await verifyState(rec);   // что есть на самом деле
   *   if (state.lifecycle === "COMPLETE") skip();
   *   if (ledger.isDrift(hint, state.lifecycle)) stats.ledgerDrift++;
   */
  hint(externalId: string): LedgerLine | undefined {
    return this.last.get(externalId);
  }

  /**
   * Расхождение журнала с фактом.
   *
   * Drift — это НЕ «состояние отличается от ожидаемого», а «журнал утверждал
   * то, на основании чего мы бы ошибочно пропустили запись, и это оказалось
   * неправдой». Единственный такой случай: журнал говорит COMPLETE, а
   * фактически запись не завершена.
   *
   * Что drift'ом НЕ является (и раньше ошибочно считалось):
   *   • пустой журнал / нет записи по externalId — мы ничего не утверждали.
   *     Первый прогон обязан давать ledgerDrift = 0 при любом состоянии БД;
   *   • существующий Product без raw/ingredients — это штатный PARTIAL
   *     (например, товар давно заведён другим импортёром). Журнал тут ни при
   *     чём;
   *   • журнал говорил PARTIAL, стало COMPLETE — нормальное продвижение,
   *     а не расхождение;
   *   • BLOCKED — решение матчера текущего прогона, журнал на него не влияет.
   *
   * Ненулевой drift означает прерванный прогон (запись в журнал прошла, а
   * транзакция откатилась), ручное удаление данных или запуск тем же
   * журналом на другом окружении.
   */
  isDrift(hint: LedgerLine | undefined, actual: RecordLifecycle): boolean {
    if (!hint) return false;
    return hint.lifecycle === "COMPLETE" && actual !== "COMPLETE";
  }

  /** Дописать наблюдение. Вызывается после КАЖДОЙ обработанной записи. */
  async append(line: Omit<LedgerLine, "runId" | "ts">): Promise<void> {
    const full: LedgerLine = {
      ...line,
      runId: this.runId,
      ts: new Date().toISOString(),
    };
    await appendJsonl(this.file, full);
    this.last.set(full.externalId, full);
  }
}
