import { listScansByUser } from "@/lib/db/repositories/scan-history";
import { defineAssistantTool, toolError, toolOk } from "./types";
import {
  assertNoUnknownKeys,
  normalizeLimit,
  optionalPositiveInt,
  requireObject,
} from "./validation";

/**
 * get_scan_history — история сканирований пользователя (Assistant PR-4).
 * guestAllowed: false (история guest'а — в MMKV устройства).
 * matchScore — сохранённый снепшот engine из ScanHistory; НЕ пересчитывается.
 * Даты — date-only (YYYY-MM-DD), без точного времени.
 */

const MAX_HISTORY_LIMIT = 20;
const DEFAULT_HISTORY_LIMIT = 10;
const MAX_SINCE_DAYS = 90;

interface GetScanHistoryInput {
  limit: number;
  sinceDays?: number;
}

export interface GetScanHistoryOutput {
  items: Array<{
    productId: string;
    barcode: string;
    name: string;
    brand: string;
    scannedDate: string;
    /** Снепшот engine на момент скана; 0 = score не был посчитан. */
    matchScore: number;
  }>;
  count: number;
}

export const getScanHistoryTool = defineAssistantTool<
  GetScanHistoryInput,
  GetScanHistoryOutput
>({
  name: "get_scan_history",
  description:
    "List products the signed-in user recently scanned or viewed, with the compatibility score snapshot from that moment. Not available for guests.",
  inputSchema: {
    type: "object",
    properties: {
      limit: { type: "integer", minimum: 1, maximum: 20 },
      sinceDays: {
        type: "integer",
        description: "Only scans within the last N days",
        minimum: 1,
        maximum: 90,
      },
    },
    additionalProperties: false,
  },
  guestAllowed: false,
  validateInput(input) {
    const obj = requireObject(input ?? {});
    assertNoUnknownKeys(obj, ["limit", "sinceDays"]);
    return {
      limit: normalizeLimit(
        optionalPositiveInt(obj, "limit", { min: 1, max: MAX_HISTORY_LIMIT }),
        DEFAULT_HISTORY_LIMIT,
        MAX_HISTORY_LIMIT,
      ),
      sinceDays: optionalPositiveInt(obj, "sinceDays", {
        min: 1,
        max: MAX_SINCE_DAYS,
      }),
    };
  },
  async execute(ctx, input) {
    if (ctx.session.type !== "user") {
      return toolError("unauthorized", "Scan history is available to signed-in users only.");
    }
    const rows = await listScansByUser(ctx.session.userId, {
      limit: input.limit,
    });
    const cutoff =
      input.sinceDays !== undefined
        ? Date.now() - input.sinceDays * 24 * 60 * 60 * 1000
        : null;
    const items = rows
      .filter((r) => cutoff === null || r.scannedAt.getTime() >= cutoff)
      .map((r) => ({
        productId: r.product.id,
        barcode: r.product.barcode,
        name: r.product.name,
        brand: r.product.brand,
        scannedDate: r.scannedAt.toISOString().slice(0, 10),
        matchScore: r.matchScore,
      }));
    return toolOk({ items, count: items.length });
  },
});
