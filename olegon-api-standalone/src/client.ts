/**
 * HTTP-клиент официального API barcodes.olegon.ru.
 *
 * Транспорт: native fetch (Node ≥ 20), POST application/x-www-form-urlencoded,
 * AbortController-timeout, последовательные запросы с паузой delayMs.
 * НИКАКОГО Playwright/browser/cookies — API работает по ключу.
 *
 * Запросы ПЛАТНЫЕ:
 *   - retry (--net-retries, default 2) — ТОЛЬКО на чисто сетевые
 *     ошибки/timeout (они не биллингуются);
 *   - HTTP-ошибки, не-JSON (HTML/пустое тело), бизнес-ошибки — НЕ ретраятся;
 *   - HTTP 429 или JSON status 429 → OlegonApiQuotaError: вызывающая сторона
 *     обязана остановить прогон (значение 429 у OlegON неоднозначно: баланс /
 *     ключ / лимит — не классифицируем, просто прекращаем тратить).
 *
 * Ключ: только из аргумента (env OLEGON_API_KEY на вызывающей стороне);
 * никогда не логируется и не сохраняется — все сообщения ошибок и сырые
 * ответы проходят redact().
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  CARD_ENDPOINT,
  DEFAULT_NET_RETRIES,
  NET_RETRY_BACKOFF_MS,
  OLEGON_API_BASE,
  RAW_DEBUG_DIR,
  SAVE_RAW_FIRST,
  SEARCH_ENDPOINT,
} from "./config";
import {
  dedupeCandidates,
  extractBarcodes,
  parseSearchResponse,
  readJsonStatus,
  readTries,
  type DedupedCandidate,
} from "./parse";

export type OlegonApiErrorKind =
  | "network"
  | "timeout"
  | "http"
  | "bad-response"
  | "business"
  | "quota";

export class OlegonApiError extends Error {
  constructor(
    readonly kind: OlegonApiErrorKind,
    message: string,
    readonly httpStatus: number | null = null,
    readonly jsonStatus: number | null = null,
  ) {
    super(message);
    this.name = "OlegonApiError";
  }
}

/** 429 (HTTP или JSON) — прогон надо останавливать немедленно. */
export class OlegonApiQuotaError extends OlegonApiError {
  constructor(httpStatus: number | null, jsonStatus: number | null) {
    super(
      "quota",
      `olegon-status-429 (httpStatus=${httpStatus ?? "—"}, jsonStatus=${jsonStatus ?? "—"}): ` +
        "нет средств / недействительный ключ / лимит — прогон остановлен",
      httpStatus,
      jsonStatus,
    );
    this.name = "OlegonApiQuotaError";
  }
}

export interface OlegonApiClientOptions {
  apiKey: string;
  /** Пауза между любыми двумя запросами, мс. */
  delayMs: number;
  timeoutMs: number;
  log: (msg: string) => void;
  verbose?: boolean;
  /** Повторов на СЕТЕВЫЕ ошибки (не биллингуются). Default DEFAULT_NET_RETRIES. */
  netRetries?: number;
}

export interface SearchOutcome {
  /** Дедуплицированные кандидаты (все варианты названий на id). */
  candidates: DedupedCandidate[];
  /** true — API явно ответил пустой выдачей (не ошибка). */
  empty: boolean;
}

export class OlegonApiClient {
  readonly requests = { search: 0, card: 0 };
  /** Остаток tries из последнего ответа, если API его возвращает. */
  lastTries: number | null = null;

  private lastCallAt = 0;
  private rawSaved: Record<string, number> = {};

  constructor(private readonly opts: OlegonApiClientOptions) {}

  get totalRequests(): number {
    return this.requests.search + this.requests.card;
  }

  /** Убрать ключ из любой строки (defense in depth). */
  private redact(s: string): string {
    return this.opts.apiKey ? s.split(this.opts.apiKey).join("[REDACTED]") : s;
  }

  private async pause(): Promise<void> {
    const elapsed = Date.now() - this.lastCallAt;
    if (elapsed < this.opts.delayMs) {
      await new Promise((r) => setTimeout(r, this.opts.delayMs - elapsed));
    }
    this.lastCallAt = Date.now();
  }

  /** Первые SAVE_RAW_FIRST сырых ответов на endpoint — для сверки схемы. */
  private async saveRaw(endpoint: string, body: string): Promise<void> {
    const n = (this.rawSaved[endpoint] ?? 0) + 1;
    if (n > SAVE_RAW_FIRST) return;
    this.rawSaved[endpoint] = n;
    try {
      await fs.mkdir(RAW_DEBUG_DIR, { recursive: true });
      const file = path.join(RAW_DEBUG_DIR, `${endpoint.replace(/\.php$/, "")}-${n}.json`);
      await fs.writeFile(file, this.redact(body).slice(0, 100_000), "utf-8");
    } catch {
      /* debug-сохранение не должно ронять прогон */
    }
  }

  /**
   * Один платный запрос. Retry — только сетевые ошибки/timeout, 1 повтор.
   * Возвращает распарсенный JSON; все прочие исходы — типизированные ошибки.
   */
  private async call(
    endpoint: string,
    params: Record<string, string>,
    kind: "search" | "card",
  ): Promise<unknown> {
    let lastNetErr: Error | null = null;
    const netRetries = this.opts.netRetries ?? DEFAULT_NET_RETRIES;

    for (let attempt = 0; attempt <= netRetries; attempt++) {
      await this.pause();
      this.requests[kind] += 1;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
      let res: Response;
      let text: string;
      try {
        res = await fetch(`${OLEGON_API_BASE}/${endpoint}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ ...params, l: this.opts.apiKey }).toString(),
          signal: controller.signal,
          redirect: "follow",
        });
        text = await res.text();
      } catch (e) {
        clearTimeout(timer);
        const aborted = e instanceof Error && e.name === "AbortError";
        lastNetErr = new OlegonApiError(
          aborted ? "timeout" : "network",
          this.redact(
            aborted
              ? `timeout ${this.opts.timeoutMs}ms (${endpoint})`
              : `network error (${endpoint}): ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
        if (attempt < netRetries) {
          this.opts.log(
            `  net-fail ${endpoint} (${lastNetErr.message}), повтор ${attempt + 1}/${netRetries} через ${NET_RETRY_BACKOFF_MS}ms`,
          );
          await new Promise((r) => setTimeout(r, NET_RETRY_BACKOFF_MS));
          continue;
        }
        throw lastNetErr;
      } finally {
        clearTimeout(timer);
      }

      await this.saveRaw(endpoint, text);

      if (res.status === 429) throw new OlegonApiQuotaError(res.status, null);

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        // HTML/пустое тело вместо JSON — НЕ ретраим (это не сетевой сбой).
        const preview = this.redact(text.slice(0, 120).replace(/\s+/g, " "));
        throw new OlegonApiError(
          "bad-response",
          `не-JSON ответ (${endpoint}, HTTP ${res.status}, ${text.length} bytes): "${preview}"`,
          res.status,
        );
      }

      const jsonStatus = readJsonStatus(json);
      if (jsonStatus === 429) throw new OlegonApiQuotaError(res.status, jsonStatus);

      const tries = readTries(json);
      if (tries !== null) this.lastTries = tries;

      if (!res.ok) {
        throw new OlegonApiError(
          "http",
          this.redact(`HTTP ${res.status} (${endpoint}, jsonStatus=${jsonStatus ?? "—"})`),
          res.status,
          jsonStatus,
        );
      }
      return json;
    }
    /* недостижимо, но strict-TS требует завершения */
    throw lastNetErr ?? new OlegonApiError("network", `fetch failed (${endpoint})`);
  }

  /**
   * Поиск по названию: POST searchnbyn.php (n=<query>).
   * empty=true — API явно ответил «ничего нет»; бизнес-ошибка бросается.
   */
  async searchByName(query: string): Promise<SearchOutcome> {
    const json = await this.call(SEARCH_ENDPOINT, { n: query }, "search");
    const parsed = parseSearchResponse(json);
    if (parsed.kind === "business-error") {
      throw new OlegonApiError(
        "business",
        this.redact(
          `бизнес-ошибка searchnbyn (jsonStatus=${parsed.jsonStatus ?? "—"}): ${parsed.message ?? "без сообщения"}`,
        ),
        null,
        parsed.jsonStatus,
      );
    }
    const candidates = dedupeCandidates(parsed.candidates);
    if (this.opts.verbose) {
      this.opts.log(
        `  search "${query.slice(0, 60)}" → ${parsed.kind}, кандидатов (дедуп): ${candidates.length}`,
      );
    }
    return { candidates, empty: parsed.kind === "empty" };
  }

  /**
   * Карточка по внутреннему id: POST searchbbyid.php (i=<id>).
   * Возвращает GTIN-подобные строки как есть (валидация — у вызывающего).
   */
  async cardById(id: string): Promise<{ barcodes: string[] }> {
    const json = await this.call(CARD_ENDPOINT, { i: id }, "card");
    const barcodes = extractBarcodes(json);
    if (this.opts.verbose) {
      this.opts.log(`  card i=${id} → GTIN-подобных: ${barcodes.length}`);
    }
    return { barcodes };
  }
}
