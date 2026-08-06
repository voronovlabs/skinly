/**
 * Smoke-тест каркаса lib/assistant (Assistant PR-2): rate limiter, timer,
 * config, feature flag. БД и сеть НЕ требуются — модуль pure.
 *
 * Запуск:
 *   npm run smoke:assistant-core
 */

import {
  checkAssistantRateLimit,
  resetAssistantRateLimitForTests,
} from "@/lib/assistant/rate-limit";
import {
  createAssistantTimer,
  NOOP_ASSISTANT_TIMER,
} from "@/lib/assistant/timing";
import {
  DEFAULT_GUEST_RATE_LIMIT_PER_HOUR,
  DEFAULT_USER_RATE_LIMIT_PER_HOUR,
  RATE_LIMIT_WINDOW_MS,
  readPositiveIntEnv,
} from "@/lib/assistant/config";
import { isAssistantEnabled } from "@/lib/flags";

let passed = 0;
let failed = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

async function main(): Promise<void> {
  console.log("[smoke-assistant-core]");

  /* ─────────── Rate limiter ─────────── */
  resetAssistantRateLimitForTests();
  const t0 = 1_000_000;
  const user = { type: "user", userId: "smoke_u1" } as const;
  const guest = { type: "guest", anonymousId: "smoke_u1" } as const; // тот же id!

  // user: 30 разрешённых, 31-й блокируется.
  let allowedCount = 0;
  let last = checkAssistantRateLimit(user, t0);
  allowedCount += last.allowed ? 1 : 0;
  check(
    "rl: первый запрос — remaining = limit-1",
    last.allowed && last.remaining === DEFAULT_USER_RATE_LIMIT_PER_HOUR - 1,
  );
  for (let i = 1; i < DEFAULT_USER_RATE_LIMIT_PER_HOUR; i++) {
    last = checkAssistantRateLimit(user, t0 + i);
    if (last.allowed) allowedCount += 1;
  }
  check(
    `rl: user получает ровно ${DEFAULT_USER_RATE_LIMIT_PER_HOUR}`,
    allowedCount === DEFAULT_USER_RATE_LIMIT_PER_HOUR && last.remaining === 0,
  );
  const blocked = checkAssistantRateLimit(user, t0 + 100);
  check(
    "rl: 31-й блокируется",
    !blocked.allowed && blocked.remaining === 0 &&
      blocked.resetAt.getTime() === t0 + RATE_LIMIT_WINDOW_MS,
  );

  // guest с тем же строковым id — независимый ключ и лимит 10.
  let guestAllowed = 0;
  let guestLast = checkAssistantRateLimit(guest, t0);
  guestAllowed += guestLast.allowed ? 1 : 0;
  check(
    "rl: guest не пересёкся с user (заблокированным)",
    guestLast.allowed && guestLast.limit === DEFAULT_GUEST_RATE_LIMIT_PER_HOUR,
  );
  for (let i = 1; i <= DEFAULT_GUEST_RATE_LIMIT_PER_HOUR; i++) {
    guestLast = checkAssistantRateLimit(guest, t0 + i);
    if (guestLast.allowed) guestAllowed += 1;
  }
  check(
    `rl: guest получает ровно ${DEFAULT_GUEST_RATE_LIMIT_PER_HOUR}`,
    guestAllowed === DEFAULT_GUEST_RATE_LIMIT_PER_HOUR && !guestLast.allowed,
  );

  // Переход окна сбрасывает лимит.
  const afterWindow = checkAssistantRateLimit(user, t0 + RATE_LIMIT_WINDOW_MS);
  check(
    "rl: после окна лимит сброшен",
    afterWindow.allowed &&
      afterWindow.remaining === DEFAULT_USER_RATE_LIMIT_PER_HOUR - 1,
  );

  // Невалидные id обрабатываются безопасно (throw, значение не в message).
  check(
    "rl: пустой id отклонён",
    throws(() => checkAssistantRateLimit({ type: "user", userId: "  " })),
  );
  check(
    "rl: слишком длинный id отклонён",
    throws(() =>
      checkAssistantRateLimit({
        type: "guest",
        anonymousId: "x".repeat(200),
      }),
    ),
  );

  // Cleanup при переполнении не ломает активные записи.
  resetAssistantRateLimitForTests();
  const active = { type: "user", userId: "smoke_active" } as const;
  checkAssistantRateLimit(active, t0);
  checkAssistantRateLimit(active, t0 + 1);
  for (let i = 0; i < 10_100; i++) {
    checkAssistantRateLimit(
      { type: "guest", anonymousId: `smoke_flood_${i}` },
      t0 + 2,
    );
  }
  const afterFlood = checkAssistantRateLimit(active, t0 + 3);
  // Активная запись либо сохранила счётчик (count=3 → remaining=27), либо в
  // худшем случае была вытеснена как старейшая (remaining=29) — оба исхода
  // безопасны; проверяем, что limiter продолжает работать корректно.
  check(
    "rl: cleanup при переполнении не ломает limiter",
    afterFlood.allowed &&
      (afterFlood.remaining === DEFAULT_USER_RATE_LIMIT_PER_HOUR - 3 ||
        afterFlood.remaining === DEFAULT_USER_RATE_LIMIT_PER_HOUR - 1),
  );
  resetAssistantRateLimitForTests();

  /* ─────────── Timer ─────────── */
  process.env.ASSISTANT_TIMING = "1";
  const timer = createAssistantTimer();
  check("timer: включается по ASSISTANT_TIMING=1", timer.enabled);

  await timer.time("model", async () => {
    await new Promise((r) => setTimeout(r, 5));
  });
  timer.timeSync("guard", () => 42);
  timer.mark("prefetch", 12.5);
  timer.mark("prefetch", Number.NaN); // должен игнорироваться
  timer.mark("prefetch", -5); // должен игнорироваться
  timer.count("tools", 2);

  // Исключение внутри time() не мешает завершению замера.
  let threw = false;
  try {
    await timer.time("tools", async () => {
      throw new Error("boom");
    });
  } catch {
    threw = true;
  }
  const snap = timer.snapshot();
  check("timer: исключение проброшено, замер завершён", threw && snap.stages.tools >= 0);
  check(
    "timer: snapshot содержит этапы, NaN отброшен",
    // setTimeout(5) может проснуться чуть раньше 5 мс — порог намеренно мягкий.
    snap.stages.model > 0 &&
      snap.stages.guard >= 0 &&
      snap.stages.prefetch === 12.5 &&
      snap.counts.tools === 2,
  );
  check(
    "timer: totalMs неотрицателен и все stage-значения ≥ 0",
    snap.totalMs >= 0 && Object.values(snap.stages).every((v) => v >= 0),
  );
  timer.flush("smoke"); // видимая строка — просто убеждаемся, что не бросает

  delete process.env.ASSISTANT_TIMING;
  const noopTimer = createAssistantTimer();
  check(
    "timer: без env — noop",
    !noopTimer.enabled && noopTimer.snapshot().totalMs === 0,
  );
  check("timer: NOOP-инстанс отключён", !NOOP_ASSISTANT_TIMER.enabled);

  /* ─────────── Config / flags ─────────── */
  delete process.env.ASSISTANT_ENABLED;
  check("flag: default false", isAssistantEnabled() === false);
  process.env.ASSISTANT_ENABLED = "1"; // не "true" → тоже false (паттерн flags.ts)
  check('flag: "1" не включает (только "true")', isAssistantEnabled() === false);
  process.env.ASSISTANT_ENABLED = "true";
  check('flag: "true" включает', isAssistantEnabled() === true);
  delete process.env.ASSISTANT_ENABLED;

  process.env.SMOKE_TEST_INT = "abc";
  check("env: невалидный int → fallback", readPositiveIntEnv("SMOKE_TEST_INT", 7) === 7);
  process.env.SMOKE_TEST_INT = "0";
  check("env: ноль отклонён", readPositiveIntEnv("SMOKE_TEST_INT", 7) === 7);
  process.env.SMOKE_TEST_INT = "-5";
  check("env: отрицательное отклонено", readPositiveIntEnv("SMOKE_TEST_INT", 7) === 7);
  process.env.SMOKE_TEST_INT = "50000";
  check("env: выше cap → fallback", readPositiveIntEnv("SMOKE_TEST_INT", 7, 1, 10_000) === 7);
  process.env.SMOKE_TEST_INT = "42";
  check("env: валидное значение принято", readPositiveIntEnv("SMOKE_TEST_INT", 7) === 42);
  delete process.env.SMOKE_TEST_INT;

  console.log(`\n[smoke-assistant-core] passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error("[smoke-assistant-core] fatal:", e);
  process.exitCode = 1;
});
