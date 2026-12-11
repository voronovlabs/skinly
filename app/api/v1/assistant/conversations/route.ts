import { getSessionFromAuthorizationHeader } from "@/lib/auth/bearer";
import { isAssistantEnabled } from "@/lib/flags";
import {
  createConversation,
  listConversationsForSubject,
} from "@/lib/db/repositories/conversation";
import {
  apiError,
  apiJson,
  apiPreflight,
  serverError,
  unauthorized,
  validation,
} from "@/lib/api/respond";
import {
  conversationToDTO,
  readCursor,
  readLimit,
  subjectFromSession,
} from "../shared";

/**
 * /api/v1/assistant/conversations (Assistant PR-7).
 *
 * POST → создать диалог `{title?}` → { conversation }
 * GET  → список диалогов subject'а (updatedAt DESC) → { items, nextCursor }
 *
 * Auth: Bearer (user | guest). Флаг ASSISTANT_ENABLED=false → 503 с кодом
 * "server_error" — в ApiErrorCode нет service_unavailable, расширять
 * mobile-контракт ради него не стали: клиент маппит по HTTP-статусу.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Совпадает с MAX_TITLE_LEN repository (приватная константа). */
const MAX_TITLE_LEN = 80;
const DEFAULT_LIST_LIMIT = 20;

export function OPTIONS() {
  return apiPreflight();
}

function disabled() {
  return apiError("server_error", "Assistant is disabled", 503);
}

export async function POST(req: Request) {
  if (!isAssistantEnabled()) return disabled();
  const session = await getSessionFromAuthorizationHeader(req);
  if (!session) return unauthorized();

  let title: string | undefined;
  try {
    const raw = await req.text();
    if (raw) {
      const body = JSON.parse(raw) as { title?: unknown };
      if (body.title !== undefined && body.title !== null) {
        if (typeof body.title !== "string") return validation("title must be a string");
        title = body.title.trim().slice(0, MAX_TITLE_LEN) || undefined;
      }
    }
  } catch {
    return validation("Invalid JSON body");
  }

  try {
    const conversation = await createConversation(subjectFromSession(session), {
      title,
    });
    return apiJson(
      { conversation: conversationToDTO(conversation) },
      { cache: "no-store", status: 201 },
    );
  } catch (e) {
    console.error("[api/v1/assistant/conversations] POST failed:", e);
    return serverError();
  }
}

export async function GET(req: Request) {
  if (!isAssistantEnabled()) return disabled();
  const session = await getSessionFromAuthorizationHeader(req);
  if (!session) return unauthorized();

  const url = new URL(req.url);
  const limit = readLimit(url) ?? DEFAULT_LIST_LIMIT;
  try {
    const rows = await listConversationsForSubject(subjectFromSession(session), {
      limit,
      cursor: readCursor(url),
    });
    return apiJson(
      {
        items: rows.map(conversationToDTO),
        // Repo отдаёт ровно limit строк: возможна одна лишняя пустая страница.
        nextCursor: rows.length === limit ? rows[rows.length - 1].id : null,
      },
      { cache: "no-store" },
    );
  } catch (e) {
    console.error("[api/v1/assistant/conversations] GET failed:", e);
    return serverError();
  }
}
