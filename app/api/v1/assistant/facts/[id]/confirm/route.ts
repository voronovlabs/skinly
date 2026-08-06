import { getSessionFromAuthorizationHeader } from "@/lib/auth/bearer";
import { isAssistantEnabled } from "@/lib/flags";
import {
  confirmFact,
  findFactForUser,
} from "@/lib/db/repositories/assistant-fact";
import {
  apiError,
  apiJson,
  apiPreflight,
  notFound,
  serverError,
  unauthorized,
} from "@/lib/api/respond";
import { factToDTO } from "../../../shared";

/**
 * POST /api/v1/assistant/facts/:id/confirm — явное подтверждение факта
 * пользователем (Assistant PR-8). ЕДИНСТВЕННЫЙ способ активировать факт:
 * LLM создаёт только confirmed=false, в промт идут только подтверждённые.
 *
 * Только user (guest → 401). Ownership — userId в repository-запросе;
 * чужой/несуществующий → 404. Повторный confirm идемпотентен.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_FACT_ID_LEN = 64;

export function OPTIONS() {
  return apiPreflight();
}

export async function POST(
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
    // updateMany(id+userId) → true и для уже подтверждённого (идемпотентно).
    const confirmed = await confirmFact(session.userId, id);
    if (!confirmed) return notFound("Fact not found");
    const fact = await findFactForUser(session.userId, id);
    if (!fact) return notFound("Fact not found");
    return apiJson({ fact: factToDTO(fact) }, { cache: "no-store" });
  } catch (e) {
    console.error("[api/v1/assistant/facts/:id/confirm] POST failed:", e);
    return serverError();
  }
}
