import {
  listConversationMessages,
  type ConversationSubject,
} from "@/lib/db/repositories/conversation";
import { listConfirmedFacts } from "@/lib/db/repositories/assistant-fact";
import type { SkinProfileDTO } from "@/lib/api/mappers";
import type { Session } from "@/lib/auth/session";
import { MAX_CONTEXT_MESSAGES } from "./config";
import type { AssistantLocale } from "./types";
import type { GatewayMessage } from "./gateway-types";
import type { AssistantPromptToolResult } from "./prompts/build";
import { resolveProfileForContext } from "./tools/shared/compatibility";
import { parseStoredBlocks } from "./persist";

/**
 * Context builder (Assistant PR-6). ⚠️ SERVER-ONLY.
 *
 * Собирает данные для prompt builder'а PR-5 (он же — финальный
 * sanitization-слой): профиль, последние сообщения диалога, confirmed-факты
 * user'а. Без rolling summary, embeddings и inferred-фактов (MVP).
 */

export interface AssistantBuiltContext {
  profile: SkinProfileDTO | null;
  /** user/assistant text-history, cap MAX_CONTEXT_MESSAGES. */
  history: GatewayMessage[];
  /** confirmed AssistantFact как data-блок промта (только user). */
  memoryToolResult: AssistantPromptToolResult | null;
}

/** Ключи фактов, дублирующие BeautyProfile — в промт не идут. */
const PROFILE_DUPLICATE_KEYS = new Set([
  "skin_type",
  "skintype",
  "sensitivity",
  "goal",
  "concerns",
  "avoided_list",
  "avoidedlist",
]);

const MAX_FACTS_IN_PROMPT = 10;
/** Repo-кламп listConversationMessages (см. ограничение в отчёте PR-6). */
const HISTORY_FETCH_LIMIT = 50;

export async function buildAssistantContext(args: {
  session: Session;
  subject: ConversationSubject;
  conversationId: string;
  locale: AssistantLocale;
  guestProfile: SkinProfileDTO | null;
  /** Текущее сообщение — чтобы не задублировать его в history. */
  currentText: string;
}): Promise<AssistantBuiltContext> {
  const [profile, storedMessages, facts] = await Promise.all([
    resolveProfileForContext({
      session: args.session,
      guestProfile: args.guestProfile,
      locale: args.locale,
    }),
    listConversationMessages(args.conversationId, args.subject, {
      limit: HISTORY_FETCH_LIMIT,
      recent: true,
    }).then(rows => rows.reverse()),
    args.session.type === "user"
      ? listConfirmedFacts(args.session.userId)
      : Promise.resolve([]),
  ]);

  // История: только USER/ASSISTANT text-блоки, последние MAX_CONTEXT_MESSAGES.
  const history: GatewayMessage[] = [];
  for (const m of storedMessages) {
    const text = parseStoredBlocks(m.content)
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    if (!text) continue; // card/actions-блоки в history не нужны
    history.push({
      role: m.role === "USER" ? "user" : "assistant",
      content: [{ type: "text", text }],
    });
  }
  let capped = history.slice(-MAX_CONTEXT_MESSAGES);
  // Не дублируем текущее сообщение (persist мог уже записать его).
  const last = capped[capped.length - 1];
  if (
    last &&
    last.role === "user" &&
    last.content[0]?.type === "text" &&
    last.content[0].text === args.currentText
  ) {
    capped = capped.slice(0, -1);
  }

  // Confirmed-факты (только user); дубли профиля кожи отфильтрованы.
  const factRows = facts
    .filter((f) => !PROFILE_DUPLICATE_KEYS.has(f.key.toLowerCase()))
    .slice(0, MAX_FACTS_IN_PROMPT)
    .map((f) => ({ kind: f.kind, key: f.key, value: f.value }));

  return {
    profile,
    history: capped,
    memoryToolResult:
      factRows.length > 0
        ? { name: "user_memory", ok: true, data: { facts: factRows } }
        : null,
  };
}
