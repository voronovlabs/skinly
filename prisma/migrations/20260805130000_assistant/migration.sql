-- Assistant PR-1: изолированный слой хранения диалогов AI Assistant.
-- Только аддитивный DDL: CREATE TYPE / CREATE TABLE / CREATE INDEX /
-- ADD CONSTRAINT. Существующие таблицы и данные не затрагиваются.
--
-- ⚠️ SQL написан вручную в конвенциях Prisma (сверено с phase6_domain /
-- user_product_event) и проверен применением на чистый PostgreSQL 17.
-- CHECK constraint "Conversation_owner_check" — ручное дополнение: Prisma
-- schema не поддерживает CHECK декларативно (см. комментарий в schema.prisma).

-- CreateEnum
CREATE TYPE "AssistantRole" AS ENUM ('USER', 'ASSISTANT');

-- CreateEnum
CREATE TYPE "AssistantFactKind" AS ENUM ('PREFERENCE', 'ALLERGY', 'CONSTRAINT', 'OTHER');

-- CreateTable
CREATE TABLE "Conversation" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "anonymousId" TEXT,
    "title" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantMessage" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "role" "AssistantRole" NOT NULL,
    "content" JSONB NOT NULL,
    "clientMessageId" TEXT,
    "intent" TEXT,
    "risk" TEXT,
    "model" TEXT,
    "promptVersion" TEXT,
    "usage" JSONB,
    "latencyMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AssistantMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantMessageFeedback" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "userId" TEXT,
    "rating" TEXT NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AssistantMessageFeedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AssistantFact" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "AssistantFactKind" NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB NOT NULL,
    "confirmed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssistantFact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Conversation_userId_updatedAt_idx" ON "Conversation"("userId", "updatedAt" DESC);

-- CreateIndex
CREATE INDEX "Conversation_anonymousId_updatedAt_idx" ON "Conversation"("anonymousId", "updatedAt" DESC);

-- CreateIndex
-- NULL-ы (ASSISTANT-сообщения без clientMessageId) в Postgres считаются
-- различными → уникальность действует только на реальные клиентские id
-- в пределах одного диалога.
CREATE UNIQUE INDEX "AssistantMessage_conversationId_clientMessageId_key" ON "AssistantMessage"("conversationId", "clientMessageId");

-- CreateIndex
CREATE INDEX "AssistantMessage_conversationId_createdAt_idx" ON "AssistantMessage"("conversationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AssistantMessageFeedback_messageId_key" ON "AssistantMessageFeedback"("messageId");

-- CreateIndex
CREATE INDEX "AssistantMessageFeedback_rating_createdAt_idx" ON "AssistantMessageFeedback"("rating", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "AssistantFact_userId_kind_key_key" ON "AssistantFact"("userId", "kind", "key");

-- CreateIndex
CREATE INDEX "AssistantFact_userId_confirmed_idx" ON "AssistantFact"("userId", "confirmed");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantMessage" ADD CONSTRAINT "AssistantMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantMessageFeedback" ADD CONSTRAINT "AssistantMessageFeedback_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "AssistantMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantMessageFeedback" ADD CONSTRAINT "AssistantMessageFeedback_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AssistantFact" ADD CONSTRAINT "AssistantFact_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Manual (не генерируется Prisma): инвариант «ровно один владелец диалога».
-- Дублирует проверку в lib/db/repositories/conversation.ts на уровне БД.
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_owner_check" CHECK (
    ("userId" IS NOT NULL AND "anonymousId" IS NULL) OR
    ("userId" IS NULL AND "anonymousId" IS NOT NULL)
);
