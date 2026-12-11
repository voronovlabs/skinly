import { MAX_TOOL_CALLS_PER_ROUND, MAX_TOOL_ROUNDS } from "./config";
import { streamAssistantModel, type GatewayStreamMeta } from "./gateway";
import type {
  GatewayContentBlock,
  GatewayMessage,
  GatewayRequest,
  GatewayStreamEvent,
} from "./gateway-types";
import type { AssistantStreamEvent, AssistantUsage } from "./types";
import type { AssistantToolContext } from "./tools/types";
import { executeAssistantTool, getAssistantTool, toGatewayToolDefinitions } from "./tools/registry";
import type { AssistantToolTraceEntry } from "./guard/post";

/**
 * Ограниченный tool loop (Assistant PR-6). ⚠️ SERVER-ONLY.
 * НЕ автономный agent: максимум MAX_TOOL_ROUNDS (2) tool-раундов, allowlist
 * по intent, дедуп одинаковых вызовов, cap MAX_TOOL_CALLS_PER_ROUND (5).
 *
 * ВЕСЬ текст модели БУФЕРИЗУЕТСЯ (единый безопасный режим PR-6): text_delta
 * пользователю не эмитится до post-guard. Наружу по ходу работы идут только
 * tool_status-события (имя + статус, БЕЗ input и внутренних ошибок).
 * Сырые tool_call-блоки пользователю не стримятся.
 */

export type ModelStreamFn = (
  request: GatewayRequest,
  onMeta?: (meta: GatewayStreamMeta) => void,
) => AsyncGenerator<GatewayStreamEvent>;

export interface ToolLoopArgs {
  messages: GatewayMessage[];
  availableTools: string[];
  toolCtx: AssistantToolContext;
  signal?: AbortSignal;
  /** DI для smoke: подмена основной модели. */
  streamFn?: ModelStreamFn;
  /** Эмит user-safe событий (tool_status) по ходу работы. */
  emit: (event: AssistantStreamEvent) => void;
}

export interface ToolLoopResult {
  /** Полный буферизованный draft-текст (до post-guard). */
  text: string;
  usage: AssistantUsage;
  /** "provider/model" последнего model-вызова. */
  model: string | null;
  toolTrace: AssistantToolTraceEntry[];
}

interface CollectedCall {
  id: string;
  name: string;
  input: unknown;
}

function addUsage(total: AssistantUsage, u: AssistantUsage): void {
  if (u.inputTokens) total.inputTokens = (total.inputTokens ?? 0) + u.inputTokens;
  if (u.outputTokens) total.outputTokens = (total.outputTokens ?? 0) + u.outputTokens;
  if (u.cachedInputTokens) {
    total.cachedInputTokens = (total.cachedInputTokens ?? 0) + u.cachedInputTokens;
  }
  if (u.estimatedCostUsd) {
    total.estimatedCostUsd = (total.estimatedCostUsd ?? 0) + u.estimatedCostUsd;
  }
}

export async function runToolLoop(args: ToolLoopArgs): Promise<ToolLoopResult> {
  const streamFn = args.streamFn ?? streamAssistantModel;
  const messages = [...args.messages];
  const usage: AssistantUsage = {};
  const toolTrace: AssistantToolTraceEntry[] = [];
  let model: string | null = null;
  let text = "";
  let executedToolCalls = 0;

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const isFinalRound = round === MAX_TOOL_ROUNDS;
    if (isFinalRound) {
      messages.push({
        role: "system",
        content:
          "You have all the data you are going to get. Produce the final answer now from the information above; do not request more tools.",
      });
    }

    text = ""; // финальный текст — из последнего model-вызова
    const calls: CollectedCall[] = [];
    let providerState: Extract<GatewayMessage, {role: "assistant"}>["providerState"];
    const stream = streamFn(
      {
        role: "main",
        messages,
        tools: isFinalRound ? undefined : gatewayTools(args),
        signal: args.signal,
      },
      (meta) => {
        model = `${meta.provider}/${meta.model}`;
      },
    );
    for await (const ev of stream) {
      if (ev.type === "text_delta") text += ev.delta; // буфер, НЕ эмитим
      else if (ev.type === "tool_call_end") {
        calls.push({ id: ev.id, name: ev.name, input: ev.input });
      } else if (ev.type === "usage") addUsage(usage, ev.usage);
      else if (ev.type === "continuation") providerState = { provider: ev.provider, items: ev.items };
    }

    if (calls.length === 0 || isFinalRound) break;

    // ── Выполнение tool-раунда ──
    const assistantBlocks: GatewayContentBlock[] = [];
    if (text) assistantBlocks.push({ type: "text", text });
    for (const c of calls) {
      assistantBlocks.push({ type: "tool_call", id: c.id, name: c.name, input: c.input });
    }
    messages.push({ role: "assistant", content: assistantBlocks, providerState });

    // Дедуп одинаковых вызовов (name+input) и cap на round.
    const seen = new Set<string>();
    const unique = calls
      .filter((c) => {
        const key = `${c.name}:${JSON.stringify(c.input)}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, MAX_TOOL_CALLS_PER_ROUND);
    const skipped = calls.filter((c) => !unique.includes(c));

    const results = await Promise.all(
      unique.map(async (c) => {
        if (!args.availableTools.includes(c.name)) {
          return {
            call: c,
            outcome: {
              ok: false as const,
              error: {
                code: "invalid_input" as const,
                message: `Tool "${c.name}" is not available for this request.`,
              },
            },
          };
        }
        args.emit({ type: "tool_status", tool: c.name, status: "running" });
        const outcome = await executeAssistantTool(c.name, c.input, args.toolCtx);
        args.emit({
          type: "tool_status",
          tool: c.name,
          status: outcome.ok ? "done" : "error",
        });
        return { call: c, outcome };
      }),
    );

    for (const { call, outcome } of results) {
      if (!outcome.ok && outcome.error.code === "aborted") {
        throw new DOMException("aborted", "AbortError");
      }
      if (getAssistantTool(call.name)) executedToolCalls += 1;
      toolTrace.push({
        name: call.name,
        ok: outcome.ok,
        data: outcome.ok ? outcome.data : undefined,
      });
      messages.push({
        role: "tool",
        toolCallId: call.id,
        name: call.name,
        content: JSON.stringify(
          outcome.ok ? outcome.data : { error: outcome.error },
        ),
        isError: !outcome.ok,
      });
    }
    // Дубликаты/сверх-cap вызовы: нейтральный ответ, чтобы не потерять id.
    for (const c of skipped) {
      messages.push({
        role: "tool",
        toolCallId: c.id,
        name: c.name,
        content: JSON.stringify({ error: { code: "invalid_input", message: "duplicate or over-limit tool call skipped" } }),
        isError: true,
      });
    }

    if (args.signal?.aborted) throw new DOMException("aborted", "AbortError");
  }

  if (executedToolCalls > 0) {
    usage.toolCalls = (usage.toolCalls ?? 0) + executedToolCalls;
  }
  return { text, usage, model, toolTrace };
}

function gatewayTools(args: ToolLoopArgs) {
  if (args.availableTools.length === 0) return undefined;
  const defs = args.availableTools
    .map((name) => getAssistantTool(name))
    .filter((t): t is NonNullable<typeof t> => t !== null);
  return defs.length ? toGatewayToolDefinitions(defs) : undefined;
}
