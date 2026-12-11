import { getSessionFromAuthorizationHeader } from "@/lib/auth/bearer";
import { isAssistantEnabled } from "@/lib/flags";
import {
  listConfirmedFacts,
  listFacts,
} from "@/lib/db/repositories/assistant-fact";
import {
  apiError,
  apiJson,
  apiPreflight,
  serverError,
  unauthorized,
} from "@/lib/api/respond";
import { factToDTO } from "../shared";

/**
 * GET /api/v1/assistant/facts — память ассистента текущего user'а
 * (Assistant PR-8). Только user (guest память недоступна → 401).
 * Query: confirmedOnly=true → только подтверждённые; default — все
 * (будущий mobile Settings показывает и неподтверждённые).
 * Сортировка updatedAt DESC (repository). userId наружу не идёт.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export function OPTIONS() {
  return apiPreflight();
}

export async function GET(req: Request) {
  if (!isAssistantEnabled()) {
    return apiError("server_error", "Assistant is disabled", 503);
  }
  const session = await getSessionFromAuthorizationHeader(req);
  if (!session || session.type !== "user") return unauthorized();

  try {
    const confirmedOnly =
      new URL(req.url).searchParams.get("confirmedOnly") === "true";
    const rows = confirmedOnly
      ? await listConfirmedFacts(session.userId)
      : await listFacts(session.userId);
    return apiJson({ items: rows.map(factToDTO) }, { cache: "no-store" });
  } catch (e) {
    console.error("[api/v1/assistant/facts] GET failed:", e);
    return serverError();
  }
}
