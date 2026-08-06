/**
 * Timing-инструментация assistant-пайплайна (Assistant PR-2).
 *
 * Копия модели lib/compatibility/timing.ts (SERVER-ONLY по использованию, но
 * модуль pure — из side-effects только чтение env-флага):
 *   - включается ТОЛЬКО через env ASSISTANT_TIMING=1; выключено → zero-cost noop;
 *   - этапы кумулятивны по label; count — объёмные метрики; note — meta;
 *   - flush печатает одну строку на запрос.
 *
 * Отличие от CompatTimer: добавлен snapshot() — сериализуемый снимок для
 * тестов и будущей записи в AssistantMessage.usage/латентность.
 *
 * ⚠️ В note/flush НЕЛЬЗЯ передавать ПДн (тексты сообщений, email, id
 * пользователей) — только технические метки (intent, счётчики, cache hit).
 *
 * Формат лога:
 *   [assistant-timing] <scope> total=812.4ms guard=1.2ms intent=140.1ms ...
 *     | n: tools=2 blocks=3 | meta
 */

export interface AssistantTimerSnapshot {
  totalMs: number;
  stages: Record<string, number>;
  counts: Record<string, number>;
}

export interface AssistantTimer {
  readonly enabled: boolean;
  time<T>(label: string, fn: () => Promise<T>): Promise<T>;
  timeSync<T>(label: string, fn: () => T): T;
  /** Записать уже измеренную длительность (мс). NaN/Infinity игнорируются. */
  mark(label: string, ms: number): void;
  /** Объёмная метрика (число tool-вызовов, блоков, токенов и т.п.). */
  count(label: string, n: number): void;
  /** Meta-строка (intent, cache hit/miss …) — БЕЗ ПДн. */
  note(meta: string): void;
  /** Сериализуемый снимок (для тестов / usage). */
  snapshot(): AssistantTimerSnapshot;
  /** Одна строка лога: total + этапы + counts + meta. */
  flush(scope?: string): void;
}

const NOOP: AssistantTimer = {
  enabled: false,
  time: (_l, fn) => fn(),
  timeSync: (_l, fn) => fn(),
  mark: () => {},
  count: () => {},
  note: () => {},
  snapshot: () => ({ totalMs: 0, stages: {}, counts: {} }),
  flush: () => {},
};

class EnabledAssistantTimer implements AssistantTimer {
  readonly enabled = true;
  private readonly startedAt = performance.now();
  /** Кумулятивно по label (tool-loop зовёт этап N раз → одна строка). */
  private readonly stages = new Map<string, number>();
  private readonly counts = new Map<string, number>();
  private metas: string[] = [];

  private add(label: string, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.stages.set(label, (this.stages.get(label) ?? 0) + ms);
  }

  async time<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      this.add(label, performance.now() - t0);
    }
  }

  timeSync<T>(label: string, fn: () => T): T {
    const t0 = performance.now();
    try {
      return fn();
    } finally {
      this.add(label, performance.now() - t0);
    }
  }

  mark(label: string, ms: number): void {
    this.add(label, ms);
  }

  count(label: string, n: number): void {
    if (!Number.isFinite(n)) return;
    this.counts.set(label, (this.counts.get(label) ?? 0) + n);
  }

  note(meta: string): void {
    // Дедуп + мягкий cap (как в CompatTimer).
    if (this.metas.length >= 10 || this.metas.includes(meta)) return;
    this.metas.push(meta);
  }

  snapshot(): AssistantTimerSnapshot {
    return {
      totalMs: Math.max(0, performance.now() - this.startedAt),
      stages: Object.fromEntries(this.stages),
      counts: Object.fromEntries(this.counts),
    };
  }

  flush(scope = "assistant"): void {
    const total = performance.now() - this.startedAt;
    const stages = [...this.stages]
      .map(([l, ms]) => `${l}=${ms.toFixed(1)}ms`)
      .join(" ");
    const counts = this.counts.size
      ? ` | n: ${[...this.counts].map(([l, n]) => `${l}=${n}`).join(" ")}`
      : "";
    const meta = this.metas.length ? ` | ${this.metas.join(" ")}` : "";
    // eslint-disable-next-line no-console
    console.log(
      `[assistant-timing] ${scope} total=${total.toFixed(1)}ms ${stages}${counts}${meta}`,
    );
  }
}

export function createAssistantTimer(): AssistantTimer {
  return process.env.ASSISTANT_TIMING === "1" ? new EnabledAssistantTimer() : NOOP;
}

/** Noop-инстанс для дефолтных параметров (не аллоцируем на каждый вызов). */
export const NOOP_ASSISTANT_TIMER: AssistantTimer = NOOP;
