/**
 * Smoke-тест model gateway (Assistant PR-3).
 *
 * OFFLINE-режим (по умолчанию, БЕЗ сети и API-ключей): поднимает локальный
 * HTTP mock-сервер, эмулирующий Anthropic Messages API и OpenAI-compatible
 * chat/completions (реальные fetch + SSE-парсеры прогоняются целиком).
 * Сценарий выбирается именем модели (mock-text / mock-tool / …).
 *
 * LIVE-режим (опционально): ASSISTANT_GATEWAY_LIVE=1 + настроенные env
 * провайдера → короткий реальный запрос «Ответь одним словом: готово».
 * Ключ и промт в вывод не попадают.
 *
 * Запуск:
 *   npm run smoke:assistant-gateway
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  completeAssistantModel,
  streamAssistantModel,
  type GatewayStreamMeta,
} from "@/lib/assistant/gateway";
import {
  isAssistantGatewayError,
  type GatewayStreamEvent,
} from "@/lib/assistant/gateway-types";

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

/* ─────────── Mock server ─────────── */

const SECRET_KEY = "secret-key-123-do-not-leak";
const attempts = new Map<string, number>(); // счётчик попыток по сценарию

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

function sse(res: http.ServerResponse): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
  });
}

async function writeChunks(
  res: http.ServerResponse,
  chunks: string[],
  delayMs = 3,
): Promise<void> {
  for (const c of chunks) {
    res.write(c);
    await sleep(delayMs);
  }
  res.end();
}

const aEvent = (type: string, payload: Record<string, unknown>): string =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;

const oChunk = (payload: Record<string, unknown>): string =>
  `data: ${JSON.stringify(payload)}\n\n`;

async function handleAnthropic(
  scenario: string,
  res: http.ServerResponse,
): Promise<void> {
  const n = (attempts.get(scenario) ?? 0) + 1;
  attempts.set(scenario, n);

  if (scenario === "mock-429-then-ok" && n === 1) {
    res.writeHead(429, { "retry-after": "0" });
    res.end(JSON.stringify({ error: { type: "rate_limit_error" } }));
    return;
  }
  if (scenario === "mock-503") {
    res.writeHead(503);
    res.end(JSON.stringify({ error: { type: "overloaded_error" } }));
    return;
  }
  if (scenario === "mock-401") {
    res.writeHead(401);
    res.end(JSON.stringify({ error: { type: "authentication_error" } }));
    return;
  }
  if (scenario === "mock-slow-first-token") {
    sse(res);
    await sleep(600); // дольше first-token таймаута теста
    await writeChunks(res, [
      aEvent("message_start", { message: { usage: { input_tokens: 5 } } }),
      aEvent("content_block_start", { index: 0, content_block: { type: "text" } }),
      aEvent("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "поздно" },
      }),
      aEvent("message_stop", {}),
    ]);
    return;
  }
  if (scenario === "mock-fail-mid-stream") {
    sse(res);
    res.write(
      aEvent("message_start", { message: { usage: { input_tokens: 4 } } }) +
        aEvent("content_block_start", {
          index: 0,
          content_block: { type: "text" },
        }) +
        aEvent("content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: "начало ответа" },
        }),
    );
    await sleep(30);
    res.destroy(); // обрыв соединения посреди стрима
    return;
  }
  if (scenario === "mock-bad-tool-json") {
    sse(res);
    await writeChunks(res, [
      aEvent("message_start", { message: { usage: { input_tokens: 3 } } }),
      aEvent("content_block_start", {
        index: 0,
        content_block: { type: "tool_use", id: "tc_bad", name: "broken_tool" },
      }),
      aEvent("content_block_delta", {
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"query": "unclosed' },
      }),
      aEvent("content_block_stop", { index: 0 }),
    ]);
    return;
  }
  if (scenario === "mock-tool") {
    sse(res);
    await writeChunks(res, [
      aEvent("message_start", { message: { usage: { input_tokens: 12 } } }),
      aEvent("content_block_start", { index: 0, content_block: { type: "text" } }),
      aEvent("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text: "Проверяю…" },
      }),
      aEvent("content_block_stop", { index: 0 }),
      aEvent("content_block_start", {
        index: 1,
        content_block: { type: "tool_use", id: "tc_1", name: "get_compatibility" },
      }),
      aEvent("content_block_delta", {
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"idOrBar' },
      }),
      aEvent("content_block_delta", {
        index: 1,
        delta: { type: "input_json_delta", partial_json: 'code": "460123"}' },
      }),
      aEvent("content_block_stop", { index: 1 }),
      aEvent("message_delta", {
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 21 },
      }),
      aEvent("message_stop", {}),
    ]);
    return;
  }
  // mock-text (default) — обычный текстовый стрим.
  sse(res);
  await writeChunks(res, [
    aEvent("message_start", { message: { usage: { input_tokens: 10 } } }),
    aEvent("content_block_start", { index: 0, content_block: { type: "text" } }),
    aEvent("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: "Привет" },
    }),
    aEvent("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: ", мир" },
    }),
    aEvent("content_block_stop", { index: 0 }),
    aEvent("message_delta", {
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 7 },
    }),
    aEvent("message_stop", {}),
  ]);
}

async function handleOpenAi(
  scenario: string,
  res: http.ServerResponse,
): Promise<void> {
  if (scenario === "mock-tool") {
    sse(res);
    await writeChunks(res, [
      oChunk({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_9",
                  function: { name: "search_products", arguments: "" },
                },
              ],
            },
          },
        ],
      }),
      oChunk({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: '{"que' } },
              ],
            },
          },
        ],
      }),
      oChunk({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: 'ry": "spf"}' } },
              ],
            },
          },
        ],
      }),
      oChunk({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
      oChunk({ choices: [], usage: { prompt_tokens: 15, completion_tokens: 9 } }),
      "data: [DONE]\n\n",
    ]);
    return;
  }
  // mock-text (default).
  sse(res);
  await writeChunks(res, [
    oChunk({ choices: [{ delta: { role: "assistant", content: "" } }] }),
    oChunk({ choices: [{ delta: { content: "Здрав" } }] }),
    oChunk({ choices: [{ delta: { content: "ствуй" } }] }),
    oChunk({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    oChunk({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 4 } }),
    "data: [DONE]\n\n",
  ]);
}

function startMockServer(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      void (async () => {
        try {
          const parsed = JSON.parse(body || "{}") as { model?: string };
          const scenario = parsed.model ?? "mock-text";
          if (req.url?.endsWith("/v1/messages")) {
            await handleAnthropic(scenario, res);
          } else if (req.url?.endsWith("/chat/completions")) {
            await handleOpenAi(scenario, res);
          } else {
            res.writeHead(404).end();
          }
        } catch {
          res.writeHead(500).end();
        }
      })();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

/* ─────────── Env helpers ─────────── */

function setEnv(base: string, overrides: Record<string, string | undefined>): void {
  const defaults: Record<string, string | undefined> = {
    ASSISTANT_MAIN_PROVIDER: "anthropic",
    ASSISTANT_MAIN_MODEL: "mock-text",
    ASSISTANT_SMALL_PROVIDER: "openai-compatible",
    ASSISTANT_SMALL_MODEL: "mock-text",
    ASSISTANT_FALLBACK_PROVIDER: undefined,
    ASSISTANT_FALLBACK_MODEL: undefined,
    ANTHROPIC_API_KEY: SECRET_KEY,
    ANTHROPIC_BASE_URL: base,
    OPENAI_COMPATIBLE_API_KEY: SECRET_KEY,
    OPENAI_COMPATIBLE_BASE_URL: `${base}/v1`,
    ASSISTANT_MODEL_FIRST_TOKEN_TIMEOUT_MS: undefined,
    ASSISTANT_MODEL_TOTAL_TIMEOUT_MS: undefined,
  };
  for (const [k, v] of Object.entries({ ...defaults, ...overrides })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function collect(
  role: "main" | "small",
  onMeta?: (m: GatewayStreamMeta) => void,
): Promise<GatewayStreamEvent[]> {
  const events: GatewayStreamEvent[] = [];
  for await (const ev of streamAssistantModel(
    { role, messages: [{ role: "user", content: [{ type: "text", text: "тест" }] }] },
    onMeta,
  )) {
    events.push(ev);
  }
  return events;
}

const text = (events: GatewayStreamEvent[]): string =>
  events
    .filter((e): e is Extract<GatewayStreamEvent, { type: "text_delta" }> => e.type === "text_delta")
    .map((e) => e.delta)
    .join("");

/* ─────────── Offline tests ─────────── */

async function offline(): Promise<void> {
  const server = await startMockServer();
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  console.log(`[smoke-assistant-gateway] offline mock on :${port}`);

  try {
    // 1. Anthropic text stream (+5. usage, +6. finish reason).
    setEnv(base, {});
    let events = await collect("main");
    const usage1 = events.find((e) => e.type === "usage");
    const finish1 = events.find((e) => e.type === "finish");
    check("1. anthropic text stream", text(events) === "Привет, мир");
    check(
      "5a. anthropic usage",
      usage1?.type === "usage" &&
        usage1.usage.inputTokens === 10 &&
        usage1.usage.outputTokens === 7,
    );
    check("6a. anthropic finish=stop", finish1?.type === "finish" && finish1.reason === "stop");

    // 2. Anthropic tool call с JSON input delta.
    setEnv(base, { ASSISTANT_MAIN_MODEL: "mock-tool" });
    events = await collect("main");
    const start2 = events.find((e) => e.type === "tool_call_start");
    const end2 = events.find((e) => e.type === "tool_call_end");
    const finish2 = events.find((e) => e.type === "finish");
    check(
      "2. anthropic tool call собран из delta",
      start2?.type === "tool_call_start" &&
        start2.name === "get_compatibility" &&
        end2?.type === "tool_call_end" &&
        end2.id === "tc_1" &&
        JSON.stringify(end2.input) === '{"idOrBarcode":"460123"}',
    );
    check("6b. anthropic finish=tool_calls", finish2?.type === "finish" && finish2.reason === "tool_calls");

    // 3. OpenAI-compatible text stream (роль small).
    setEnv(base, {});
    events = await collect("small");
    const usage3 = events.find((e) => e.type === "usage");
    check("3. openai text stream", text(events) === "Здравствуй");
    check(
      "5b. openai usage (include_usage)",
      usage3?.type === "usage" &&
        usage3.usage.inputTokens === 8 &&
        usage3.usage.outputTokens === 4,
    );

    // 4. OpenAI tool call с fragmented arguments.
    setEnv(base, { ASSISTANT_SMALL_MODEL: "mock-tool" });
    events = await collect("small");
    const end4 = events.find((e) => e.type === "tool_call_end");
    const deltas4 = events.filter((e) => e.type === "tool_call_delta");
    check(
      "4. openai tool args из фрагментов",
      end4?.type === "tool_call_end" &&
        end4.id === "call_9" &&
        end4.name === "search_products" &&
        JSON.stringify(end4.input) === '{"query":"spf"}' &&
        deltas4.length === 2,
    );

    // 7. HTTP 429 → ровно один retry того же провайдера.
    attempts.clear();
    setEnv(base, { ASSISTANT_MAIN_MODEL: "mock-429-then-ok" });
    let meta7: GatewayStreamMeta | null = null;
    events = await collect("main", (m) => (meta7 = m));
    check(
      "7. 429 → один retry → успех",
      text(events).length > 0 &&
        attempts.get("mock-429-then-ok") === 2 &&
        (meta7 as GatewayStreamMeta | null)?.attempts === 2 &&
        (meta7 as GatewayStreamMeta | null)?.fallbackUsed === false,
    );

    // 8. primary 503 (persistent) → fallback provider.
    attempts.clear();
    setEnv(base, {
      ASSISTANT_MAIN_MODEL: "mock-503",
      ASSISTANT_FALLBACK_PROVIDER: "openai-compatible",
      ASSISTANT_FALLBACK_MODEL: "mock-text",
    });
    let meta8: GatewayStreamMeta | null = null;
    events = await collect("main", (m) => (meta8 = m));
    check(
      "8. 503 → fallback provider",
      text(events) === "Здравствуй" &&
        (meta8 as GatewayStreamMeta | null)?.provider === "openai-compatible" &&
        (meta8 as GatewayStreamMeta | null)?.fallbackUsed === true &&
        attempts.get("mock-503") === 2, // primary + retry, затем fallback
    );

    // 9. Ошибка ПОСЛЕ первого text_delta → НЕТ fallback, ошибка наружу.
    setEnv(base, {
      ASSISTANT_MAIN_MODEL: "mock-fail-mid-stream",
      ASSISTANT_FALLBACK_PROVIDER: "openai-compatible",
      ASSISTANT_FALLBACK_MODEL: "mock-text",
    });
    let received9 = "";
    let error9: unknown = null;
    try {
      for await (const ev of streamAssistantModel({
        role: "main",
        messages: [{ role: "user", content: [{ type: "text", text: "т" }] }],
      })) {
        if (ev.type === "text_delta") received9 += ev.delta;
      }
    } catch (e) {
      error9 = e;
    }
    check(
      "9. обрыв после delta → ошибка без fallback",
      received9 === "начало ответа" &&
        isAssistantGatewayError(error9) &&
        error9.code === "provider_unavailable",
    );

    // 10. Timeout до первого токена (retry тоже таймаутится).
    attempts.clear();
    setEnv(base, {
      ASSISTANT_MAIN_MODEL: "mock-slow-first-token",
      ASSISTANT_MODEL_FIRST_TOKEN_TIMEOUT_MS: "150",
    });
    let error10: unknown = null;
    try {
      await collect("main");
    } catch (e) {
      error10 = e;
    }
    check(
      "10. first-token timeout",
      isAssistantGatewayError(error10) &&
        error10.code === "timeout" &&
        attempts.get("mock-slow-first-token") === 2, // primary + retry
    );

    // 11. Внешний AbortSignal → code aborted, без retry.
    attempts.clear();
    setEnv(base, { ASSISTANT_MAIN_MODEL: "mock-slow-first-token" });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    let error11: unknown = null;
    try {
      for await (const _ of streamAssistantModel({
        role: "main",
        messages: [{ role: "user", content: [{ type: "text", text: "т" }] }],
        signal: controller.signal,
      })) {
        void _;
      }
    } catch (e) {
      error11 = e;
    }
    check(
      "11. внешний abort",
      isAssistantGatewayError(error11) &&
        error11.code === "aborted" &&
        attempts.get("mock-slow-first-token") === 1,
    );

    // 12. Invalid JSON tool arguments → invalid_response, БЕЗ retry.
    attempts.clear();
    setEnv(base, { ASSISTANT_MAIN_MODEL: "mock-bad-tool-json" });
    let error12: unknown = null;
    try {
      await collect("main");
    } catch (e) {
      error12 = e;
    }
    check(
      "12. invalid tool JSON → invalid_response",
      isAssistantGatewayError(error12) && error12.code === "invalid_response",
    );

    // 13. API key не утекает в ошибку (401).
    setEnv(base, { ASSISTANT_MAIN_MODEL: "mock-401" });
    let error13: unknown = null;
    try {
      await collect("main");
    } catch (e) {
      error13 = e;
    }
    const serialized13 =
      error13 instanceof Error
        ? `${error13.message} ${JSON.stringify({ ...error13 })}`
        : String(error13);
    check(
      "13. ключ не попадает в ошибку",
      isAssistantGatewayError(error13) &&
        error13.code === "unauthorized" &&
        !serialized13.includes(SECRET_KEY) &&
        error13.providerCode === "authentication_error",
    );

    // 14. complete() собирает стрим (текст + tool_call + usage + metadata).
    setEnv(base, { ASSISTANT_MAIN_MODEL: "mock-tool" });
    const completion = await completeAssistantModel({
      role: "main",
      messages: [{ role: "user", content: [{ type: "text", text: "т" }] }],
    });
    const toolBlock = completion.content.find((b) => b.type === "tool_call");
    const textBlock = completion.content.find((b) => b.type === "text");
    check(
      "14. complete() собирает stream",
      textBlock?.type === "text" &&
        textBlock.text === "Проверяю…" &&
        toolBlock?.type === "tool_call" &&
        toolBlock.name === "get_compatibility" &&
        completion.finishReason === "tool_calls" &&
        completion.usage.inputTokens === 12 &&
        completion.provider === "anthropic" &&
        completion.model === "mock-tool" &&
        completion.metadata?.attempts === 1 &&
        completion.metadata?.fallbackUsed === false,
    );
  } finally {
    server.close();
  }
}

/* ─────────── Optional live mode ─────────── */

async function live(): Promise<void> {
  if (process.env.ASSISTANT_GATEWAY_LIVE !== "1") {
    console.log("\n[live] пропущен (ASSISTANT_GATEWAY_LIVE != 1)");
    return;
  }
  console.log("\n[live] короткий реальный запрос…");
  const t0 = performance.now();
  const completion = await completeAssistantModel({
    role: "main",
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "Ответь одним словом: готово" }],
      },
    ],
    maxOutputTokens: 32,
  });
  const answer = completion.content
    .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  check("live: непустой текст", answer.length > 0);
  console.log(
    `[live] provider=${completion.provider} model=${completion.model} ` +
      `latency=${(performance.now() - t0).toFixed(0)}ms ` +
      `tokens=${completion.usage.inputTokens ?? "?"}/${completion.usage.outputTokens ?? "?"} ` +
      `answerChars=${answer.length}`,
  );
}

async function main(): Promise<void> {
  console.log("[smoke-assistant-gateway]");

  const envKeys = [
    "ASSISTANT_MAIN_PROVIDER",
    "ASSISTANT_MAIN_MODEL",
    "ASSISTANT_SMALL_PROVIDER",
    "ASSISTANT_SMALL_MODEL",
    "ASSISTANT_FALLBACK_PROVIDER",
    "ASSISTANT_FALLBACK_MODEL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_BASE_URL",
    "OPENAI_COMPATIBLE_API_KEY",
    "OPENAI_COMPATIBLE_BASE_URL",
    "ASSISTANT_MODEL_FIRST_TOKEN_TIMEOUT_MS",
    "ASSISTANT_MODEL_TOTAL_TIMEOUT_MS",
  ] as const;

  const originalEnv = Object.fromEntries(
    envKeys.map((key) => [key, process.env[key]]),
  ) as Record<(typeof envKeys)[number], string | undefined>;

  await offline();

  for (const key of envKeys) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  await live();
  console.log(`\n[smoke-assistant-gateway] passed=${passed} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(
    "[smoke-assistant-gateway] fatal:",
    e instanceof Error ? `${e.name}: ${e.message}` : e,
  );
  process.exitCode = 1;
});
