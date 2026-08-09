import type {
  AssistantLocale,
  AssistantStreamError,
  AssistantStreamEvent,
} from "@/lib/assistant/types";
import { AssistantOrchestratorError } from "@/lib/assistant/orchestrator";

/**
 * SSE-сериализация доменных AssistantStreamEvent (Assistant PR-7).
 * ⚠️ SERVER-ONLY. НЕ route-файл (Next регистрирует только route.ts).
 *
 * Формат:
 *   event: <type>\n
 *   data: <JSON payload без поля type>\n\n
 *
 * Heartbeat — SSE-комментарий `: ping` (не является AssistantStreamEvent,
 * клиентские парсеры обязаны игнорировать комментарии по спецификации SSE).
 *
 * Ошибки ПОСЛЕ открытия стрима: HTTP-статус менять нельзя → событие `error`
 * с безопасным внешним кодом (AssistantStreamError из PR-2) и закрытие.
 * Наружу НИКОГДА: stack, cause, provider message, tool input.
 */

const encoder = new TextEncoder();

function encodeEvent(event: AssistantStreamEvent): Uint8Array {
  const { type, ...payload } = event;
  // JSON.stringify не содержит raw newlines — данные безопасны для SSE.
  return encoder.encode(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
}

const HEARTBEAT = encoder.encode(": ping\n\n");

/** Дефолтный интервал heartbeat; env-override — только для smoke-тестов. */
function heartbeatMs(): number {
  const raw = Number(process.env.ASSISTANT_SSE_HEARTBEAT_MS);
  return Number.isFinite(raw) && raw >= 20 ? raw : 12_000;
}

/** Orchestrator-ошибка → безопасное внешнее SSE-событие error. */
export function orchestratorErrorToStreamError(
  e: unknown,
  locale: AssistantLocale,
): AssistantStreamError {
  const message =
    locale === "en"
      ? "The assistant is temporarily unavailable. Please try again."
      : "Ассистент временно недоступен. Попробуйте ещё раз.";
  if (e instanceof AssistantOrchestratorError) {
    switch (e.code) {
      case "conversation_not_found":
      case "invalid_input":
        return {
          code: "invalid_input",
          message:
            locale === "en"
              ? "The request could not be processed."
              : "Не удалось обработать запрос.",
          retryable: false,
        };
      case "model_unavailable":
        return { code: "model_unavailable", message, retryable: true };
      case "daily_limit":
        // Гонка на границе суточного лимита (обычный путь — HTTP 429 до SSE).
        return {
          code: "daily_limit",
          message:
            locale === "en"
              ? "The daily assistant limit is reached. New requests will be available tomorrow."
              : "Лимит запросов на сегодня исчерпан. Новые запросы будут доступны завтра.",
          retryable: false,
        };
      case "aborted":
        // Клиент сам оборвал соединение; событие, скорее всего, не доедет.
        return { code: "internal_error", message, retryable: true };
      default:
        return { code: "internal_error", message, retryable: true };
    }
  }
  return { code: "internal_error", message, retryable: true };
}

export interface AssistantSseOptions {
  locale: AssistantLocale;
  /** Вызывается при cancel() потока (client abort) — прервать orchestrator. */
  onCancel: () => void;
}

/**
 * AsyncIterable<AssistantStreamEvent> → ReadableStream<Uint8Array> (SSE).
 * Закрывается после message_end/окончания генератора; ошибки → event:error;
 * cancel() → onCancel() + завершение генератора; таймер heartbeat всегда
 * снимается (close/error/cancel) — утечек интервалов нет.
 */
export function assistantEventsToSseStream(
  events: AsyncGenerator<AssistantStreamEvent>,
  opts: AssistantSseOptions,
): ReadableStream<Uint8Array> {
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let closed = false;

  const cleanup = (): void => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const safeEnqueue = (chunk: Uint8Array): void => {
        if (closed) return;
        try {
          controller.enqueue(chunk);
        } catch {
          closed = true; // поток уже закрыт потребителем
        }
      };
      heartbeat = setInterval(() => safeEnqueue(HEARTBEAT), heartbeatMs());

      void (async () => {
        try {
          for await (const ev of events) {
            safeEnqueue(encodeEvent(ev));
            if (closed) break;
          }
        } catch (e) {
          safeEnqueue(
            encodeEvent({
              type: "error",
              error: orchestratorErrorToStreamError(e, opts.locale),
            }),
          );
        } finally {
          cleanup();
          if (!closed) {
            closed = true;
            try {
              controller.close();
            } catch {
              /* уже закрыт */
            }
          }
        }
      })();
    },
    cancel() {
      closed = true;
      cleanup();
      opts.onCancel();
      // Дочитывать генератор не нужно: onCancel абортит orchestrator,
      // finally-ветка pump-цикла завершится сама.
      void events.return(undefined).catch(() => {});
    },
  });
}
