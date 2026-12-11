import { getSessionFromAuthorizationHeader } from "@/lib/auth/bearer";
import { isAssistantEnabled } from "@/lib/flags";
import { deleteFact } from "@/lib/db/repositories/assistant-fact";
import {
  apiError,
  apiJson,
  apiPreflight,
  notFound,
  serverError,
  unauthorized,
} from "@/lib/api/respond";

/**
 * DELETE /api/v1/assistant/facts/:id — удалить факт памяти (Assistant PR-8).
 * Только user; ownership через userId в repository (deleteMany id+userId);
 * чужой/несуществующий → 404. BeautyProfile не затрагивается; confirmed и
 * unconfirmed удаляются одинаково.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_FACT_ID_LEN = 64;

export function OPTIONS() {
  return apiPreflight();
}

export async function DELETE(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  if (!isAssistantEnabled()) {
    return apiError("server_error", "Assistant is disabled", 503);
  }
  const session = await getSessionFromAuthorizationHeader(req);
  if (!session || session.type !== "user") return unauthorized();
  const { id } = await ctx.params;
  if (!id || id.length > MAX_FACT_ID_LEN) return notFound("Fact not found");

  try {
    const deleted = await deleteFact(session.userId, id);
    if (!deleted) return notFound("Fact not found");
    return apiJson({ ok: true }, { cache: "no-store" });
  } catch (e) {
    console.error("[api/v1/assistant/facts/:id] DELETE failed:", e);
    return serverError();
  }
}
