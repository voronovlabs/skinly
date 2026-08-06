import { prisma } from "@/lib/prisma";
import type { Session } from "@/lib/auth/session";
import type { SkinProfileDTO } from "@/lib/api/mappers";
import { summaryProfileToEngine } from "@/lib/compatibility";
import { resolveCompatibility } from "@/lib/compatibility/resolve-compatibility";
import {
  confirmFact,
  createOrUpdateUnconfirmedFact,
} from "@/lib/db/repositories/assistant-fact";
import type { ProductRef } from "../assistant-golden/schema";

/**
 * Изолированный fixture-мир eval-пайплайна (Assistant PR-9).
 *
 * Продукты СОЗДАЮТСЯ (не ищутся в каталоге): детерминизм на любой БД,
 * включая пустую CI-БД; production-записи не читаются и не меняются.
 * Все данные несут runId в ключах и удаляются в cleanup().
 *
 * Профиль user'а совпадает по форме со сценариями audit-compatibility
 * (dry/high/redness/fragrance/hydration) — те же словари engine.
 */

export interface EvalFixtures {
  runId: string;
  userSession: Session;
  guestSession: Session;
  guestProfile: SkinProfileDTO;
  userId: string;
  guestId: string;
  confirmedFactId: string;
  unconfirmedFactId: string;
  resolveRef(ref: string): string;
  /** Реальный engine-результат для продукта×профиль сессии (кэшируется). */
  engineResult(
    ref: ProductRef | string,
    session: "user" | "guest",
  ): Promise<{ score: number; verdict: string }>;
  cleanup(): Promise<void>;
}

const USER_PROFILE_SUMMARY = {
  skinType: "dry",
  sensitivity: "high",
  concerns: ["redness"],
  avoidedList: ["fragrance"],
  goal: "hydration",
};
const GUEST_PROFILE: SkinProfileDTO = {
  skinType: "oily",
  sensitivity: "none",
  concerns: ["acne"],
  avoidedList: [],
  goal: "clear_skin",
  completion: 80,
};

async function ensureIngredient(inci: string): Promise<string> {
  const existing = await prisma.ingredient.findUnique({ where: { inci } });
  if (existing) return existing.id;
  const created = await prisma.ingredient.create({
    data: { inci, displayNameRu: inci, displayNameEn: inci },
  });
  return created.id;
}

export async function createEvalFixtures(): Promise<EvalFixtures> {
  const runId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const bc = (n: number) => `98${String(Date.now()).slice(-8)}${n}`;

  const user = await prisma.user.create({
    data: { email: `eval-assistant-${runId}@example.invalid`, passwordHash: "eval" },
  });
  await prisma.beautyProfile.create({
    data: {
      userId: user.id,
      skinType: "DRY",
      sensitivity: "HIGH",
      concerns: ["REDNESS"],
      avoidedList: ["FRAGRANCE"],
      goal: "HYDRATION",
      completion: 100,
    },
  });

  const inci = Object.fromEntries(
    await Promise.all(
      ["Aqua", "Niacinamide", "Parfum", "Glycerin"].map(async (n) => [
        n,
        await ensureIngredient(n),
      ]),
    ),
  ) as Record<string, string>;
  // Ингредиенты могли существовать до нас — created отслеживаем для cleanup.
  const preExisting = new Set(
    (
      await prisma.ingredient.findMany({
        where: { inci: { in: Object.keys(inci) }, createdAt: { lt: new Date(Date.now() - 60_000) } },
        select: { id: true },
      })
    ).map((i) => i.id),
  );

  const link = (name: string, position: number) => ({
    position,
    ingredient: { connect: { id: inci[name] } },
  });
  const pFull = await prisma.product.create({
    data: {
      barcode: bc(1),
      brand: "EvalLab",
      name: `Eval Full Cream ${runId}`,
      category: "MOISTURIZER",
      ingredients: { create: [link("Aqua", 1), link("Niacinamide", 2), link("Parfum", 3)] },
    },
  });
  const pPlain = await prisma.product.create({
    data: {
      barcode: bc(2),
      brand: "EvalLab",
      name: `Eval Plain Cream ${runId}`,
      category: "MOISTURIZER",
      ingredients: { create: [link("Aqua", 1), link("Glycerin", 2), link("Niacinamide", 3)] },
    },
  });
  const pNoInci = await prisma.product.create({
    data: {
      barcode: bc(3),
      brand: "EvalLab",
      name: `Eval Mystery Balm ${runId}`,
      category: "OTHER",
    },
  });
  const pPair = await prisma.product.create({
    data: {
      barcode: bc(4),
      brand: "EvalLab",
      name: `Eval Pair Serum ${runId}`,
      category: "SERUM",
      ingredients: { create: [link("Aqua", 1), link("Glycerin", 2)] },
    },
  });
  const aliasEan = bc(7);
  await prisma.productIdentifier.create({
    data: { productId: pFull.id, type: "EAN", value: aliasEan, source: "manual", note: "eval fixture" },
  });
  await prisma.favorite.create({ data: { userId: user.id, productId: pPlain.id } });
  await prisma.scanHistory.create({
    data: { userId: user.id, productId: pFull.id, matchScore: 42 },
  });

  const confirmed = await createOrUpdateUnconfirmedFact(user.id, {
    kind: "CONSTRAINT",
    key: "budget_note",
    value: { value: "до 2000", label: "Бюджет до 2000" },
  });
  await confirmFact(user.id, confirmed.id);
  const unconfirmed = await createOrUpdateUnconfirmedFact(user.id, {
    kind: "PREFERENCE",
    key: "texture_preference",
    value: { value: "gel", label: "Предпочитает гели (неподтверждено)" },
  });

  const guestId = `eval_guest_${runId}`;
  const refs: Record<string, string> = {
    $P_FULL: pFull.id,
    $P_FULL_BARCODE: pFull.barcode,
    $P_ALIAS: aliasEan,
    $P_PLAIN: pPlain.id,
    $P_NOINCI: pNoInci.id,
    $P_PAIR: pPair.id,
    $MISSING: "missing-product-id-eval",
  };
  const ingredientRows: Record<string, Array<{ inci: string; position: number }>> = {
    [pFull.id]: [
      { inci: "Aqua", position: 1 },
      { inci: "Niacinamide", position: 2 },
      { inci: "Parfum", position: 3 },
    ],
    [pPlain.id]: [
      { inci: "Aqua", position: 1 },
      { inci: "Glycerin", position: 2 },
      { inci: "Niacinamide", position: 3 },
    ],
    [pPair.id]: [
      { inci: "Aqua", position: 1 },
      { inci: "Glycerin", position: 2 },
    ],
  };
  // alias-EAN и собственный barcode резолвятся в P_FULL для engineResult.
  ingredientRows[aliasEan] = ingredientRows[pFull.id];
  ingredientRows[pFull.barcode] = ingredientRows[pFull.id];
  const barcodeById: Record<string, string> = {
    [pFull.id]: pFull.barcode,
    [pPlain.id]: pPlain.barcode,
    [pPair.id]: pPair.barcode,
    [aliasEan]: pFull.barcode,
    [pFull.barcode]: pFull.barcode,
  };

  const engineCache = new Map<string, { score: number; verdict: string }>();

  const fixtures: EvalFixtures = {
    runId,
    userId: user.id,
    guestId,
    userSession: { type: "user", userId: user.id, email: "eval@hidden.invalid", name: null },
    guestSession: { type: "guest", guestId },
    guestProfile: GUEST_PROFILE,
    confirmedFactId: confirmed.id,
    unconfirmedFactId: unconfirmed.id,
    resolveRef(ref: string): string {
      return refs[ref] ?? ref;
    },
    async engineResult(ref, session) {
      const id = refs[ref] ?? ref;
      const cacheKey = `${id}:${session}`;
      const hit = engineCache.get(cacheKey);
      if (hit) return hit;
      const rows = ingredientRows[id];
      if (!rows) throw new Error(`[eval-fixtures] no ingredients for ref ${ref}`);
      const summary =
        session === "user"
          ? USER_PROFILE_SUMMARY
          : {
              skinType: GUEST_PROFILE.skinType,
              sensitivity: GUEST_PROFILE.sensitivity,
              concerns: GUEST_PROFILE.concerns,
              avoidedList: GUEST_PROFILE.avoidedList,
              goal: GUEST_PROFILE.goal,
            };
      const resolved = await resolveCompatibility({
        barcode: barcodeById[id],
        legacyIngredients: rows,
        profile: summaryProfileToEngine(summary),
      });
      const value = { score: resolved.result.score, verdict: resolved.result.verdict };
      engineCache.set(cacheKey, value);
      return value;
    },
    async cleanup() {
      await prisma.conversation.deleteMany({
        where: { OR: [{ userId: user.id }, { anonymousId: guestId }] },
      });
      await prisma.product.deleteMany({ where: { name: { contains: runId } } });
      for (const [name, id] of Object.entries(inci)) {
        if (!preExisting.has(id)) {
          await prisma.ingredient.delete({ where: { id } }).catch(() => {});
        }
        void name;
      }
      await prisma.user.delete({ where: { id: user.id } }).catch(() => {});
    },
  };
  return fixtures;
}
