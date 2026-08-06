import type { SkinProfileDTO } from "@/lib/api/mappers";
import {
  defineAssistantTool,
  toolError,
  toolOk,
} from "./types";
import { assertNoUnknownKeys, requireObject } from "./validation";
import { resolveProfileForContext } from "./shared/compatibility";

/**
 * get_user_profile — профиль кожи текущего subject'а (Assistant PR-4).
 * user → repositories/beauty-profile + существующий mapper (lowercase DTO);
 * guest → context.guestProfile как есть.
 * Не возвращает: userId, email, имя, даты — только поля SkinProfileDTO.
 */

export interface GetUserProfileOutput {
  skinType: SkinProfileDTO["skinType"];
  sensitivity: SkinProfileDTO["sensitivity"];
  concerns: SkinProfileDTO["concerns"];
  avoidedList: SkinProfileDTO["avoidedList"];
  goal: SkinProfileDTO["goal"];
  completion: number;
}

export const getUserProfileTool = defineAssistantTool<
  Record<string, never>,
  GetUserProfileOutput
>({
  name: "get_user_profile",
  description:
    "Get the current user's skin profile: skin type, sensitivity, concerns, avoided ingredients, skincare goal. Call before personalized advice.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  guestAllowed: true,
  validateInput(input) {
    const obj = requireObject(input ?? {});
    assertNoUnknownKeys(obj, []);
    return {};
  },
  async execute(ctx) {
    const profile = await resolveProfileForContext(ctx);
    if (!profile) {
      return toolError(
        "not_found",
        "Skin profile is not filled in yet. Suggest completing onboarding.",
      );
    }
    return toolOk({
      skinType: profile.skinType,
      sensitivity: profile.sensitivity,
      concerns: profile.concerns,
      avoidedList: profile.avoidedList,
      goal: profile.goal,
      completion: profile.completion,
    });
  },
});
