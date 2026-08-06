import { getSessionFromAuthorizationHeader } from "@/lib/auth/bearer";
import { isAssistantEnabled } from "@/lib/flags";
import {
  saveMessageFeedback,
  type FeedbackRating,
  type FeedbackReason,
} from "@/lib/db/repositories/conversation";
import {
  apiError,
  apiJson,
  apiPreflight,
  notFound,
  serverError,
  unauthorized,
  validation,
} from "@/lib/api/respond";
import { subjectFromSession } from "../../../shared";

/**
 * POST /api/v1/assistant/messages/:id/feedback — 👍/👎 ответу ассистента
 * (Assistant PR-8).
 *
 * Контракт: rating "up"|"down"; reason optional и ТОЛЬКО для down
 * (для up — игнорируется/очищается repository); один feedback на сообщение,
 * повтор — upsert. Ownership: сообщение должно быть ASSISTANT-сообщением в
 * диалоге текущего subject'а (user ИЛИ guest-владелец); чужое/USER-сообщение
 * → 404. Guest-feedback сохраняется с userId=null. userId из body игнорируется
 * (subject — только из Session).
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const RATINGS: ReadonlySet<string> = new Set(["up", "down"]);
const REASONS: ReadonlySet<string> = new Set(["wrong", "off_topic", "not_helpful"]);
const MAX_MESSAGE_ID_LEN = 64;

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
  if (!session) return unauthorized();
  const { id: messageId } = await ctx.params;
  if (!messageId || messageId.length > MAX_MESSAGE_ID_LEN) {
    return notFound("Message not found");
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return validation("Invalid JSON body");
  }
  const rating = typeof body.rating === "string" ? body.rating : "";
  if (!RATINGS.has(rating)) return validation('rating must be "up" | "down"');
  let reason: FeedbackReason | undefined;
  if (body.reason !== undefined && body.reason !== null) {
    if (typeof body.reason !== "string" || !REASONS.has(body.reason)) {
      return validation('reason must be "wrong" | "off_topic" | "not_helpful"');
    }
    reason = body.reason as FeedbackReason;
  }

  try {
    const feedback = await saveMessageFeedback({
      messageId,
      subject: subjectFromSession(session),
      rating: rating as FeedbackRating,
      reason,
    });
    if (!feedback) return notFound("Message not found");
    return apiJson(
      {
        feedback: {
          messageId: feedback.messageId,
          rating: feedback.rating,
          reason: feedback.reason,
          createdAt: feedback.createdAt.toISOString(),
        },
      },
      { cache: "no-store" },
    );
  } catch (e) {
    console.error("[api/v1/assistant/messages/:id/feedback] POST failed:", e);
    return serverError();
  }
}
