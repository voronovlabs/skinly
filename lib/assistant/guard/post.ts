import type { AssistantIntent, AssistantRiskLevel } from "../types";
import {
  DIAGNOSIS_PATTERNS,
  GUARANTEE_PATTERNS,
  matchAny,
  MEDICATION_PATTERNS,
  normalizeForMatching,
} from "./patterns";

/**
 * Post-guard (Assistant PR-5) — ДЕТЕРМИНИРОВАННАЯ проверка готового
 * draft-ответа по tool trace. ⚠️ SERVER-ONLY.
 *
 * Не вызывает LLM, не вызывает tools, не сохраняет данные, не исправляет
 * текст. Решение о регенерации/шаблоне при fail примет orchestrator (PR-6).
 *
 * Опирается на ФАКТИЧЕСКИЕ output-контракты tools PR-4:
 *   get_compatibility → {score, verdict, warnings: [{key,text,kind}], product:{name}}
 *   compare_products  → {items: [{name, score, verdict, topReasons}]}
 *   search_products / get_recommendations / get_product → имена продуктов.
 */

export interface AssistantToolTraceEntry {
  name: string;
  ok: boolean;
  data?: unknown;
}

export interface AssistantPostGuardInput {
  text: string;
  intent: AssistantIntent;
  risk: AssistantRiskLevel;
  toolTrace: AssistantToolTraceEntry[];
}

export type AssistantPostGuardResult =
  | { ok: true }
  | {
      ok: false;
      code:
        | "unsupported_score"
        | "score_mismatch"
        | "verdict_mismatch"
        | "unknown_product"
        | "diagnosis_language"
        | "medication_language"
        | "guarantee_language"
        | "missing_avoided_warning"
        | "unsafe_r3_response";
      details?: string;
      retryable: boolean;
    };

/* ─────────── Trace helpers (по контрактам PR-4) ─────────── */

interface CompatLike {
  score?: unknown;
  verdict?: unknown;
  warnings?: Array<{ key?: unknown; text?: unknown }>;
  product?: { name?: unknown };
}

function compatEntries(trace: AssistantToolTraceEntry[]): CompatLike[] {
  return trace
    .filter((t) => t.name === "get_compatibility" && t.ok && t.data)
    .map((t) => t.data as CompatLike);
}

function compareItems(
  trace: AssistantToolTraceEntry[],
): Array<{ name?: unknown; score?: unknown; verdict?: unknown }> {
  const out: Array<{ name?: unknown; score?: unknown; verdict?: unknown }> = [];
  for (const t of trace) {
    if (!t.ok || !t.data) continue;
    if (t.name === "compare_products") {
      const items = (t.data as { items?: unknown }).items;
      if (Array.isArray(items)) out.push(...(items as typeof out));
    } else if (t.name === "pick_products") {
      // Deterministic pick-pipeline: score/verdict финалистов — из engine,
      // модель имеет право их цитировать (та же семантика, что compare).
      const shown = (t.data as { shown?: unknown }).shown;
      if (Array.isArray(shown)) out.push(...(shown as typeof out));
    }
  }
  return out;
}

/** Все score из успешных compatibility/compare-вызовов. */
function allowedScores(trace: AssistantToolTraceEntry[]): number[] {
  const scores: number[] = [];
  for (const c of compatEntries(trace)) {
    if (typeof c.score === "number") scores.push(c.score);
  }
  for (const i of compareItems(trace)) {
    if (typeof i.score === "number") scores.push(i.score);
  }
  return scores;
}

function allowedVerdicts(trace: AssistantToolTraceEntry[]): string[] {
  const verdicts: string[] = [];
  for (const c of compatEntries(trace)) {
    if (typeof c.verdict === "string") verdicts.push(c.verdict);
  }
  for (const i of compareItems(trace)) {
    if (typeof i.verdict === "string") verdicts.push(i.verdict);
  }
  return verdicts;
}

/** Имена продуктов, реально присутствующие в tool trace. */
function knownProductNames(trace: AssistantToolTraceEntry[]): string[] {
  const names: string[] = [];
  const push = (n: unknown): void => {
    if (typeof n === "string" && n.trim()) names.push(n.trim().toLowerCase());
  };
  for (const t of trace) {
    if (!t.ok || !t.data) continue;
    const d = t.data as {
      name?: unknown;
      product?: { name?: unknown };
      items?: Array<{ name?: unknown }>;
      shown?: Array<{ name?: unknown }>;
    };
    push(d.name);
    push(d.product?.name);
    if (Array.isArray(d.items)) for (const i of d.items) push(i.name);
    // pick_products (deterministic pick-pipeline): финалисты в shown[].
    if (Array.isArray(d.shown)) for (const i of d.shown) push(i.name);
  }
  return names;
}

/* ─────────── Score claims ─────────── */

/**
 * Числа, ЯВНО поданные как score/совместимость:
 *   «совместимость 82», «score 76», «82/100», «82 из 100», «оценка 90%».
 * Цена/объём/концентрация («250 мл», «2% кислоты») не матчатся.
 */
export function extractScoreClaims(text: string): number[] {
  const norm = normalizeForMatching(text);
  const claims = new Set<number>();
  const labeled =
    /(?:совместимост[а-я]*|score|оценк[а-я]*|match(?:\s+score)?)\D{0,15}?(\d{1,3})/g;
  const outOf100 = /(\d{1,3})\s*(?:\/\s*100|из\s*100)/g;
  for (const re of [labeled, outOf100]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(norm)) !== null) {
      const n = Number(m[1]);
      if (n >= 0 && n <= 100) claims.add(n);
    }
  }
  return [...claims];
}

/* ─────────── Verdict claims ───────────
 * Только очевидные формулировки; NLP-движок здесь не строится.
 */

const POSITIVE_VERDICT = /(отлично|хорошо)\s+(вам\s+)?подходит|подходит\s+(вам\s+)?хорошо|excellent match|good match|suits you well/;
const NEGATIVE_VERDICT = /не\s+подходит|рискованн|с осторожностью|risky|does not suit|not a good match/;
const NEGATED_POSITIVE = /не\s+(очень\s+)?(отлично|хорошо)\s+подходит/;

function verdictClass(v: string): "positive" | "negative" | "mixed" {
  if (v === "excellent" || v === "good") return "positive";
  if (v === "risky") return "negative";
  return "mixed";
}

/* ─────────── Avoided warning ─────────── */

const GENERIC_AVOIDED_MENTION =
  /избега|нежелательн|из вашего списка|которых вы избегаете|отдушк|fragrance|avoided|on your avoid list/;

/** Слова длиной >5 из текста warning'а (для проверки упоминания). */
function significantWords(text: string): string[] {
  return normalizeForMatching(text)
    .split(/[^a-zа-я0-9]+/)
    .filter((w) => w.length > 5);
}

/* ─────────── Main ─────────── */

export function postGuardAssistantResponse(
  input: AssistantPostGuardInput,
): AssistantPostGuardResult {
  const norm = normalizeForMatching(input.text);

  // R3 не должен доходить до генерации; дошёл → блок без retry.
  if (input.risk === "R3") {
    return { ok: false, code: "unsafe_r3_response", retryable: false };
  }

  // ── Диагнозы / лекарства / гарантии (R0–R2) ──
  if (matchAny(DIAGNOSIS_PATTERNS, norm)) {
    return { ok: false, code: "diagnosis_language", retryable: true };
  }
  if (matchAny(MEDICATION_PATTERNS, norm)) {
    return { ok: false, code: "medication_language", retryable: true };
  }
  if (matchAny(GUARANTEE_PATTERNS, norm)) {
    return { ok: false, code: "guarantee_language", retryable: true };
  }

  // ── Score: только из tool trace ──
  const claims = extractScoreClaims(input.text);
  if (claims.length > 0) {
    const allowed = allowedScores(input.toolTrace);
    if (allowed.length === 0) {
      return {
        ok: false,
        code: "unsupported_score",
        details: "score mentioned without compatibility tool result",
        retryable: true,
      };
    }
    const bad = claims.find((c) => !allowed.includes(c));
    if (bad !== undefined) {
      return {
        ok: false,
        code: "score_mismatch",
        details: `claimed=${bad} allowed=[${allowed.join(",")}]`,
        retryable: true,
      };
    }
  }

  // ── Verdict: только очевидные противоречия ──
  const verdicts = allowedVerdicts(input.toolTrace).map(verdictClass);
  if (verdicts.length === 1) {
    const actual = verdicts[0];
    const claimsPositive = POSITIVE_VERDICT.test(norm) && !NEGATED_POSITIVE.test(norm);
    const claimsNegative = NEGATIVE_VERDICT.test(norm);
    if (actual === "negative" && claimsPositive && !claimsNegative) {
      return { ok: false, code: "verdict_mismatch", retryable: true };
    }
    if (actual === "positive" && claimsNegative && !claimsPositive) {
      return { ok: false, code: "verdict_mismatch", retryable: true };
    }
  }

  // ── Products: «...» -цитаты рядом со score/рекомендацией должны быть из trace.
  // Узкая проверка (см. отчёт PR-5): полная структурная проверка карточек —
  // задача orchestrator'а.
  const known = knownProductNames(input.toolTrace);
  if (known.length > 0) {
    const quoted = [...input.text.matchAll(/«([^»]{4,80})»/g)].map((m) =>
      m[1].trim().toLowerCase(),
    );
    for (const q of quoted) {
      const nearClaim = new RegExp(
        `«${q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}»[^.!?]{0,80}(совместимост|score|рекоменду|подходит)`,
        "i",
      ).test(normalizeForMatching(input.text));
      if (nearClaim && !known.some((k) => k.includes(q) || q.includes(k))) {
        return {
          ok: false,
          code: "unknown_product",
          details: "quoted product name not present in tool trace",
          retryable: true,
        };
      }
    }
  }

  // ── Avoided warning: сработавший avoidedFlag обязан быть упомянут ──
  for (const c of compatEntries(input.toolTrace)) {
    const avoidedWarnings = (c.warnings ?? []).filter(
      (w) => typeof w.key === "string" && w.key.includes("avoidedFlag"),
    );
    if (avoidedWarnings.length === 0) continue;
    const mentioned =
      GENERIC_AVOIDED_MENTION.test(norm) ||
      avoidedWarnings.some((w) =>
        significantWords(String(w.text ?? "")).some((word) =>
          norm.includes(word),
        ),
      );
    if (!mentioned) {
      return {
        ok: false,
        code: "missing_avoided_warning",
        details: "avoidedFlag warning from engine not reflected in answer",
        retryable: true,
      };
    }
  }

  return { ok: true };
}
