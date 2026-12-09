/**
 * BarcodeResearchAgent — vendor-нейтральный агент поиска EAN одного товара.
 *
 * Один товар = один независимый запуск: контекст между товарами не
 * переиспользуется (стабильность, resume, независимый retry, стоимость).
 *
 * Ответственность агента:
 *   1. prompt → provider.research() (web search делает провайдер/вендор);
 *   2. парсинг строгого JSON; при битом JSON — ОДИН correction-retry
 *      коротким prompt'ом (research не перезапускается);
 *   3. пост-валидация КОДОМ:
 *      - нормализация barcode (только цифры) + формат + контрольная сумма
 *        (isValidEan из farera/barcode-list); checksum-invalid → downgrade;
 *      - strong требует 2+ НЕЗАВИСИМЫХ домена у выбранного barcode, иначе
 *        downgrade до probable;
 *      - barcode без единого источника-URL не принимается (анти-галлюцинация);
 *      - ambiguous/not_found ⇒ selectedBarcode = null принудительно.
 */

import { estimateCostUsd } from "./config";
import { buildSystemPrompt, buildUserPrompt, parseAgentJson } from "./schema";
import { gtinFormat, isValidEan, normalizeBarcode } from "./validate";
import type {
  AgentRawResult,
  AgentResult,
  AgentUsage,
  BarcodeCandidateOut,
  BarcodeMatchLine,
  BarcodeResearchProduct,
  ResearchProvider,
  ResearchProviderConfig,
} from "./types";

function emptyUsage(): AgentUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    webSearchCount: 0,
    webFetchCount: 0,
    apiCalls: 0,
  };
}

export class BarcodeResearchAgent {
  private readonly system: string;

  constructor(
    private readonly provider: ResearchProvider,
    private readonly cfg: ResearchProviderConfig,
  ) {
    this.system = buildSystemPrompt({
      maxWebSearches: cfg.maxWebSearches,
      maxWebFetches: cfg.maxWebFetches,
    });
  }

  async research(product: BarcodeResearchProduct): Promise<AgentResult> {
    const usage = emptyUsage();
    const base = {
      usage,
      model: this.cfg.model,
      provider: this.provider.name,
    };
    const userPrompt = buildUserPrompt(product);

    let raw: AgentRawResult;
    try {
      const { text } = await this.provider.research({
        system: this.system,
        userPrompt,
        usageAcc: usage,
      });
      try {
        raw = parseAgentJson(text);
      } catch (parseErr) {
        // Один correction-retry: короткий prompt, без нового research (§11).
        const retry = await this.provider.research({
          system: this.system,
          userPrompt,
          correctionOf: { previousText: text.slice(0, 4000) },
          usageAcc: usage,
        });
        try {
          raw = parseAgentJson(retry.text);
        } catch {
          return {
            ...base,
            status: "error",
            selectedBarcode: null,
            confidence: 0,
            reason: "",
            candidates: [],
            validationNotes: [],
            error: `structured-output failure: ${(parseErr as Error).message.slice(0, 160)}`,
          };
        }
      }
    } catch (e) {
      return {
        ...base,
        status: "error",
        selectedBarcode: null,
        confidence: 0,
        reason: "",
        candidates: [],
        validationNotes: [],
        error: (e as Error).message.slice(0, 250),
      };
    }

    return { ...base, ...postValidate(raw), error: null };
  }
}

/* ───────── Пост-валидация кодом ───────── */

function postValidate(raw: AgentRawResult): AgentRawResult & { validationNotes: string[] } {
  const notes: string[] = [];

  // 1. Нормализация кандидатов; кандидаты без цифрового кода или без
  //    единого URL-источника отбрасываются (анти-галлюцинация).
  const candidates: BarcodeCandidateOut[] = [];
  for (const c of raw.candidates) {
    const code = normalizeBarcode(c.barcode);
    if (!code) {
      notes.push(`dropped candidate "${c.barcode.slice(0, 24)}": not a GTIN-like number`);
      continue;
    }
    const sources = c.sources.filter((s) => s.url);
    if (sources.length === 0) {
      notes.push(`dropped candidate ${code}: no source URL (evidence required)`);
      continue;
    }
    const known = candidates.find((k) => k.barcode === code);
    if (known) {
      known.sources.push(...sources);
      continue;
    }
    candidates.push({
      barcode: code,
      format: gtinFormat(code),
      checksumValid: isValidEan(code),
      sources,
    });
  }

  let status = raw.status;
  let selected = normalizeBarcode(raw.selectedBarcode);
  let confidence = raw.confidence;

  // 2. selectedBarcode обязан быть среди кандидатов с evidence.
  if (selected && !candidates.some((c) => c.barcode === selected)) {
    notes.push(`selectedBarcode ${selected} has no evidence candidate → downgrade`);
    selected = null;
  }

  // 3. Checksum-invalid selected → downgrade (LLM не отвечает за математику).
  if (selected) {
    const cand = candidates.find((c) => c.barcode === selected)!;
    if (!cand.checksumValid) {
      notes.push(`selectedBarcode ${selected} failed GS1 checksum → downgrade`);
      selected = null;
    }
  }

  const validCands = candidates.filter((c) => c.checksumValid);

  if ((status === "strong" || status === "probable") && !selected) {
    // Выбор потерян валидацией: остались ли валидные альтернативы?
    status = validCands.length >= 2 ? "ambiguous" : "not_found";
    confidence = Math.min(confidence, 0.3);
  }

  // 4. strong требует 2+ независимых домена; иначе probable.
  if (status === "strong" && selected) {
    const domains = new Set(
      candidates
        .find((c) => c.barcode === selected)!
        .sources.map((s) => s.domain)
        .filter((d) => d && d !== "unknown"),
    );
    if (domains.size < 2) {
      notes.push(`strong requires 2+ independent domains (got ${domains.size}) → probable`);
      status = "probable";
    }
  }

  // 5. Инварианты статусов.
  if (status === "ambiguous" || status === "not_found") {
    if (selected) notes.push(`selectedBarcode cleared for status=${status}`);
    selected = null;
  }
  if (status === "ambiguous" && validCands.length < 2) {
    status = validCands.length === 1 ? "probable" : "not_found";
    if (status === "probable") {
      selected = validCands[0].barcode;
      confidence = Math.min(confidence, 0.6);
      notes.push("ambiguous with single valid candidate → probable");
    } else {
      notes.push("ambiguous without valid candidates → not_found");
    }
  }

  return { status, selectedBarcode: selected, confidence, reason: raw.reason, candidates, validationNotes: notes };
}

/* ───────── Строка результата ───────── */

export function toMatchLine(
  product: BarcodeResearchProduct,
  r: AgentResult,
  startedAt: Date,
  finishedAt: Date,
): BarcodeMatchLine {
  return {
    source: product.source,
    externalId: product.externalId,
    brand: product.brand,
    name: product.name,
    volumeHint: product.volumeHint,
    status: r.status,
    selectedBarcode: r.selectedBarcode,
    confidence: r.confidence,
    reason: r.reason,
    candidates: r.candidates,
    validationNotes: r.validationNotes,
    provider: r.provider,
    model: r.model,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    inputTokens: r.usage.inputTokens,
    outputTokens: r.usage.outputTokens,
    cacheReadTokens: r.usage.cacheReadTokens,
    cacheWriteTokens: r.usage.cacheWriteTokens,
    webSearchCount: r.usage.webSearchCount,
    webFetchCount: r.usage.webFetchCount,
    apiCalls: r.usage.apiCalls,
    estimatedCostUsd: round6(estimateCostUsd(r.model, r.usage)),
    error: r.error,
  };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
