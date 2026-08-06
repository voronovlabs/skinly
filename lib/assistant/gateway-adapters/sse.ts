/**
 * Минимальный SSE-парсер поверх fetch Response (Assistant PR-3).
 *
 * Общий для обоих адаптеров — чтобы не дублировать разбор `event:`/`data:`
 * и буферизацию чанков. Никакой vendor-логики: только транспорт.
 *
 * Поддерживает: multi-line data, комментарии (`:`), CRLF/LF, разрыв события
 * по пустой строке. Игнорирует поля id/retry (не нужны для API вендоров).
 */

export interface SseEvent {
  /** Значение `event:` (Anthropic шлёт, OpenAI — нет). */
  event?: string;
  data: string;
}

export async function* parseSseResponse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flush = (): SseEvent | null => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return null;
    }
    const ev: SseEvent = { event: eventName, data: dataLines.join("\n") };
    eventName = undefined;
    dataLines = [];
    return ev;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        let line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);

        if (line === "") {
          const ev = flush();
          if (ev) yield ev;
          continue;
        }
        if (line.startsWith(":")) continue; // комментарий/heartbeat
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
          continue;
        }
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
          continue;
        }
        // Неизвестные поля (id:, retry:) игнорируем.
      }
    }
    // Событие без завершающей пустой строки на EOF.
    const tail = flush();
    if (tail) yield tail;
  } finally {
    reader.releaseLock();
  }
}
