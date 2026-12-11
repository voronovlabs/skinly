import { getSessionFromAuthorizationHeader } from "@/lib/auth/bearer";
import { isAssistantEnabled } from "@/lib/flags";
import {
  deleteConversationForSubject,
  findConversationForSubject,
  listConversationMessages,
} from "@/lib/db/repositories/conversation";
import {
  apiError,
  apiJson,
  apiPreflight,
  notFound,
  serverError,
  unauthorized,
} from "@/lib/api/respond";
import {
  conversationToDTO,
  messageToDTO,
  readCursor,
  readLimit,
  subjectFromSession,
} from "../../shared";

/**
 * /api/v1/assistant/conversations/:id (Assistant PR-7).
 *
 * GET    → диалог + сообщения (только id/role/content/createdAt;
 *          usage/model/promptVersion — внутренние, наружу не идут)
 * DELETE → удалить диалог (messages/feedback — каскадом БД) → {ok:true}
 *
 * Ownership — repository-scoped запрос; чужой диалог неотличим от
 * несуществующего → 404 (не 403).
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DEFAULT_MESSAGES_LIMIT = 50;

export function OPTIONS() {
  return apiPreflight();
}

export async function GET(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  if (!isAssistantEnabled()) {
    return apiError("server_error", "Assistant is disabled", 503);
  }
  const session = await getSessionFromAuthorizationHeader(req);
  if (!session) return unauthorized();
  const { id } = await ctx.params;
  const subject = subjectFromSession(session);

  try {
    const conversation = await findConversationForSubject(id, subject);
    if (!conversation) return notFound("Conversation not found");
    const url = new URL(req.url);
    const rows = await listConversationMessages(id, subject, {
      limit: readLimit(url) ?? DEFAULT_MESSAGES_LIMIT,
      cursor: readCursor(url),
    });
    const messages = rows
      .map(messageToDTO)
      .filter((m): m is NonNullable<typeof m> => m !== null);
    return apiJson(
      {
        conversation: conversationToDTO(conversation),
        messages,
        nextCursor:
          rows.length > 0 && rows.length === (readLimit(url) ?? DEFAULT_MESSAGES_LIMIT)
            ? rows[rows.length - 1].id
            : null,
      },
      { cache: "no-store" },
    );
  } catch (e) {
    console.error("[api/v1/assistant/conversations/:id] GET failed:", e);
    return serverError();
  }
}

export async function DELETE(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  if (!isAssistantEnabled()) {
    return apiError("server_error", "Assistant is disabled", 503);
  }
  const session = await getSessionFromAuthorizationHeader(req);
  if (!session) return unauthorized();
  const { id } = await ctx.params;

  try {
    const deleted = await deleteConversationForSubject(
      id,
      subjectFromSession(session),
    );
    if (!deleted) return notFound("Conversation not found");
    return apiJson({ ok: true }, { cache: "no-store" });
  } catch (e) {
    console.error("[api/v1/assistant/conversations/:id] DELETE failed:", e);
    return serverError();
  }
}
