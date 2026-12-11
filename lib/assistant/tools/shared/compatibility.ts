import { getBeautyProfileByUserId } from "@/lib/db/repositories/beauty-profile";
import {
  dbBeautyProfileToSkinProfile,
  type SkinProfileDTO,
} from "@/lib/api/mappers";
import {
  summaryProfileToEngine,
  type SkinProfileSummaryLike,
} from "@/lib/compatibility";
import { resolveCompatibility } from "@/lib/compatibility/resolve-compatibility";
import {
  formatRuleHits,
  type FormattedReason,
} from "@/lib/compatibility/format-reasons";
import {
  compatCacheGet,
  compatCacheKey,
  compatCacheSet,
  profileFingerprint,
} from "@/lib/compatibility/compat-cache";
import type { AssistantLocale } from "../../types";
import type { AssistantToolContext } from "../types";
import { loadProductIngredients, type AssistantProductCore } from "./product";

/**
 * Общий compatibility-glue для tools (Assistant PR-4). ⚠️ SERVER-ONLY.
 *
 * Вызывает РОВНО тот же путь, что `GET /api/v1/products/:id/compatibility`:
 * профиль → summaryProfileToEngine → resolveCompatibility (DM-путь с legacy
 * fallback, флаг USE_DM_COMPATIBILITY) → formatRuleHits(locale). Ни scoring,
 * ни verdict, ни причины здесь НЕ вычисляются и не модифицируются.
 *
 * Route сознательно не рефакторился (см. shared/product.ts) — glue-код
 * продублирован осознанно и помечен ссылкой на route как источник истины.
 *
 * Кэш: тот же compat-cache (in-memory TTL), собственный префикс ключа
 * "assistant-tool" — DTO tool'а отличается от route-DTO.
 */

/** Профиль контекста: user → BeautyProfile из БД; guest → guestProfile. */
export async function resolveProfileForContext(
  ctx: AssistantToolContext,
): Promise<SkinProfileDTO | null> {
  if (ctx.session.type === "user") {
    const row = await getBeautyProfileByUserId(ctx.session.userId);
    return dbBeautyProfileToSkinProfile(row);
  }
  return ctx.guestProfile;
}

/**
 * «Фактически пустой» профиль — engine вернул бы sentinel score 0
 * (копия критерия isProfileEffectivelyEmpty из lib/recommendations/service.ts;
 * сам сервис не менялся — функция приватная и short).
 */
export function isProfileUsable(p: SkinProfileDTO | null): p is SkinProfileDTO {
  if (!p) return false;
  return Boolean(
    p.skinType ||
      p.sensitivity ||
      p.goal ||
      p.concerns.length > 0 ||
      p.avoidedList.length > 0,
  );
}

export function dtoToSummary(p: SkinProfileDTO): SkinProfileSummaryLike {
  return {
    skinType: p.skinType,
    sensitivity: p.sensitivity,
    goal: p.goal,
    concerns: p.concerns,
    avoidedList: p.avoidedList,
  };
}

export interface AssistantCompatibilityResult {
  score: number;
  verdict: string;
  lowConfidence: boolean;
  source: "dm" | "legacy";
  reasons: FormattedReason[];
  positives: FormattedReason[];
  warnings: FormattedReason[];
}

/**
 * Оценка одного продукта. Предусловия (профиль непустой, состав есть)
 * проверяет вызывающий tool — здесь только вызов engine-пути.
 */
export async function evaluateCompatibilityForAssistant(
  product: AssistantProductCore,
  profile: SkinProfileDTO,
  locale: AssistantLocale,
): Promise<AssistantCompatibilityResult> {
  const summary = dtoToSummary(profile);
  const cacheKey = compatCacheKey(
    `assistant-tool:${product.barcode}`,
    locale,
    profileFingerprint(summary),
  );
  const cached = compatCacheGet<AssistantCompatibilityResult>(cacheKey);
  if (cached) return cached;

  const legacyIngredients = (await loadProductIngredients(product.id)).map(
    (i) => ({ inci: i.inci, position: i.position }),
  );
  const resolved = await resolveCompatibility({
    barcode: product.barcode,
    legacyIngredients,
    profile: summaryProfileToEngine(summary),
  });

  const result: AssistantCompatibilityResult = {
    score: resolved.result.score,
    verdict: resolved.result.verdict,
    lowConfidence: resolved.result.lowConfidence,
    source: resolved.source,
    reasons: formatRuleHits(resolved.result.reasons, locale),
    positives: formatRuleHits(resolved.result.positives, locale),
    warnings: formatRuleHits(resolved.result.warnings, locale),
  };
  compatCacheSet(cacheKey, result);
  return result;
}
