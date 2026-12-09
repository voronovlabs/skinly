-- Additive only. No production migration is executed by the development task.
CREATE TABLE "AssistantGeneration" (
 "id" TEXT NOT NULL PRIMARY KEY, "subjectKey" TEXT NOT NULL, "userId" TEXT,
 "conversationId" TEXT NOT NULL, "clientMessageId" TEXT NOT NULL,
 "assistantMessageId" TEXT, "status" TEXT NOT NULL DEFAULT 'running',
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "finishedAt" TIMESTAMP(3), "leaseUntil" TIMESTAMP(3) NOT NULL,
 CONSTRAINT "AssistantGeneration_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "AssistantGeneration_subjectKey_createdAt_idx" ON "AssistantGeneration"("subjectKey","createdAt");
CREATE INDEX "AssistantGeneration_conversationId_clientMessageId_createdAt_idx" ON "AssistantGeneration"("conversationId","clientMessageId","createdAt");
CREATE INDEX "AssistantGeneration_conversationId_status_leaseUntil_idx" ON "AssistantGeneration"("conversationId","status","leaseUntil");
CREATE TABLE "AssistantModelCall" (
 "id" TEXT NOT NULL PRIMARY KEY, "generationId" TEXT NOT NULL,
 "provider" TEXT NOT NULL, "model" TEXT NOT NULL, "role" TEXT NOT NULL, "attempt" INTEGER NOT NULL,
 "status" TEXT NOT NULL DEFAULT 'reserved', "providerResponseId" TEXT, "errorCode" TEXT,
 "inputTokens" INTEGER, "outputTokens" INTEGER, "cachedInputTokens" INTEGER,
 "cacheWriteInputTokens" INTEGER, "cacheWrite12hInputTokens" INTEGER, "reasoningTokens" INTEGER,
 "reservedNanoUsd" BIGINT NOT NULL, "chargedNanoUsd" BIGINT NOT NULL,
 "estimatedCostNanoUsd" BIGINT, "pricingVersion" TEXT NOT NULL,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "finishedAt" TIMESTAMP(3),
 CONSTRAINT "AssistantModelCall_generationId_fkey" FOREIGN KEY ("generationId") REFERENCES "AssistantGeneration"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
 CONSTRAINT "AssistantModelCall_cost_nonnegative" CHECK ("chargedNanoUsd">=0 AND "reservedNanoUsd">=0)
);
CREATE INDEX "AssistantModelCall_createdAt_idx" ON "AssistantModelCall"("createdAt");
CREATE INDEX "AssistantModelCall_generationId_idx" ON "AssistantModelCall"("generationId");
-- Preserve already consumed daily quota at cutover; no invented historical costs.
INSERT INTO "AssistantGeneration"("id","subjectKey","userId","conversationId","clientMessageId","status","createdAt","finishedAt","leaseUntil")
SELECT 'legacy:'||m.id, 'user:'||c."userId", c."userId", c.id, COALESCE(m."clientMessageId",m.id),
 'legacy',m."createdAt",m."createdAt",m."createdAt"
FROM "AssistantMessage" m JOIN "Conversation" c ON c.id=m."conversationId"
WHERE m.role='USER' AND c."userId" IS NOT NULL;
