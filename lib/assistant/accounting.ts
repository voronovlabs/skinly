import { prisma } from "@/lib/prisma";
import type { ConversationSubject } from "@/lib/db/repositories/conversation";
import { AssistantGatewayError, type ResolvedGatewayRequest } from "./gateway-types";
import type { AssistantUsage } from "./types";
import { monthlyBudgetNanoUsd, PRICING_VERSION, reserveCost, usageCost } from "./pricing";

export function quotaSubject(subject: ConversationSubject): string {
  return subject.type === "user" ? `user:${subject.userId}` : `guest:${subject.anonymousId}`;
}
export async function countDailyAttempts(userId: string, since: Date): Promise<number> {
  return prisma.assistantGeneration.count({ where: { subjectKey: `user:${userId}`, createdAt: { gte: since, lt: new Date(since.getTime() + 86_400_000) } } });
}
export async function beginGeneration(args: { subject: ConversationSubject; conversationId: string; clientMessageId: string; limit: number; now?: Date }) {
  const subjectKey = quotaSubject(args.subject);
  return prisma.$transaction(async tx => {
    // Preserve production hotfix: advisory-lock SELECT returns void, use executeRaw.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`assistant-daily:${subjectKey}`}, 0))`;
    const now = args.now ?? new Date();
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const owner = args.subject.type === "user" ? { userId: args.subject.userId, anonymousId: null } : { userId: null, anonymousId: args.subject.anonymousId };
    if (!await tx.conversation.findFirst({ where: { id: args.conversationId, ...owner }, select: { id: true } })) return { kind: "not_found" as const };
    const completed = await tx.assistantGeneration.findFirst({ where: { subjectKey, conversationId: args.conversationId, clientMessageId: args.clientMessageId, status: "completed" }, orderBy: { createdAt: "desc" } });
    if (completed?.assistantMessageId) return { kind: "replay" as const, messageId: completed.assistantMessageId };
    if (await tx.assistantGeneration.findFirst({ where: { subjectKey, conversationId: args.conversationId, status: "running", leaseUntil: { gt: now } }, select: { id: true } })) return { kind: "busy" as const };
    const used = await tx.assistantGeneration.count({ where: { subjectKey, createdAt: { gte: since, lt: new Date(since.getTime() + 86_400_000) } } });
    if (used >= args.limit) return { kind: "daily_limit" as const, used, limit: args.limit };
    const row = await tx.assistantGeneration.create({ data: { subjectKey, userId: args.subject.type === "user" ? args.subject.userId : null, conversationId: args.conversationId, clientMessageId: args.clientMessageId, createdAt: now, leaseUntil: new Date(now.getTime() + 300_000) } });
    return { kind: "reserved" as const, id: row.id };
  });
}
export async function finishGeneration(id: string, assistantMessageId?: string): Promise<void> {
  await prisma.assistantGeneration.updateMany({ where: { id, status: "running" }, data: { status: assistantMessageId ? "completed" : "failed", assistantMessageId, finishedAt: new Date() } });
}
export async function reserveModelCall(generationId: string, req: ResolvedGatewayRequest, role: string, attempt: number) {
  const reserved = reserveCost(req);
  return prisma.$transaction(async tx => {
    // Global lock, not month-specific: also serialize settlement with reservations.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('assistant-monthly-budget', 0))`;
    const now = new Date();
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const generation = await tx.assistantGeneration.findFirst({ where: { id: generationId, status: "running", leaseUntil: { gt: now } } });
    if (!generation || await tx.assistantModelCall.count({ where: { generationId } }) >= 12) {
      throw new AssistantGatewayError({ code: "invalid_config", message: "[assistant-billing] missing or exhausted reservation", retryable: false });
    }
    const sum = await tx.assistantModelCall.aggregate({ where: { createdAt: { gte: month } }, _sum: { chargedNanoUsd: true } });
    if ((sum._sum.chargedNanoUsd ?? 0n) + reserved > monthlyBudgetNanoUsd()) {
      throw new AssistantGatewayError({ code: "budget_exceeded", message: "[assistant-billing] monthly budget reached", retryable: false });
    }
    return tx.assistantModelCall.create({ data: { generationId, provider: req.provider, model: req.model, role, attempt, reservedNanoUsd: reserved, chargedNanoUsd: reserved, pricingVersion: PRICING_VERSION, createdAt: now } });
  });
}
export async function settleModelCall(id: string, model: string, usage: AssistantUsage | undefined, responseId: string | undefined, error: AssistantGatewayError | undefined): Promise<void> {
  let cost: bigint | null = null;
  if (usage) {
    try { cost = usageCost(model, usage); } catch { /* malformed usage stays reserved */ }
  }
  const rejected = !usage && error?.requestRejected === true;
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('assistant-monthly-budget', 0))`;
    // Settlement is final. Historical unknown holds require a separate, explicitly
    // verified billing reconciliation; a new classifier must never erase them.
    const existing = await tx.assistantModelCall.findUniqueOrThrow({ where: { id }, select: { finishedAt: true } });
    if (existing.finishedAt !== null) return;
    await tx.assistantModelCall.update({ where: { id }, data: {
      status: rejected ? "rejected" : cost === null ? "unknown" : error ? "failed_with_usage" : "completed",
      providerResponseId: responseId, errorCode: error?.providerCode ?? error?.code,
      ...(cost !== null ? { inputTokens: usage!.inputTokens, outputTokens: usage!.outputTokens, cachedInputTokens: usage!.cachedInputTokens ?? 0, cacheWriteInputTokens: usage!.cacheWriteInputTokens ?? 0, cacheWrite12hInputTokens: usage!.cacheWrite12hInputTokens ?? 0, reasoningTokens: usage!.reasoningTokens ?? 0, estimatedCostNanoUsd: cost, chargedNanoUsd: cost } : rejected ? { estimatedCostNanoUsd: 0n, chargedNanoUsd: 0n } : {}),
      finishedAt: new Date(),
    } });
  });
}
export async function generationUsage(generationId: string): Promise<AssistantUsage | null> {
  const calls = await prisma.assistantModelCall.findMany({ where: { generationId } });
  if (!calls.length) return null; // mock-injected models or deterministic safety template
  const sum = (key: "inputTokens"|"outputTokens"|"cachedInputTokens"|"cacheWriteInputTokens"|"cacheWrite12hInputTokens"|"reasoningTokens") => calls.reduce((n,c) => n+(c[key] ?? 0),0);
  return { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), cachedInputTokens: sum("cachedInputTokens"), cacheWriteInputTokens: sum("cacheWriteInputTokens"), cacheWrite12hInputTokens: sum("cacheWrite12hInputTokens"), reasoningTokens: sum("reasoningTokens"), estimatedCostUsd: Number(calls.reduce((n,c)=>n+(c.estimatedCostNanoUsd ?? 0n),0n))/1e9, unknownUsageCalls: calls.filter(c=>c.estimatedCostNanoUsd === null).length };
}
