import type { HostEvent, ServerEvent } from "@hl/web/protocol";

export interface StreamHandlers {
  onOpen?: () => void;
  onEvent: (event: ServerEvent) => void;
  onError?: (error: unknown) => void;
}

export function openConversationStream(
  botId: string,
  after: number | undefined,
  handlers: StreamHandlers,
): () => void {
  const controller = new AbortController();
  const run = async (): Promise<void> => {
    const query = after === undefined ? "" : "?after=" + after;
    const response = await fetch(
      "/api/bots/" + encodeURIComponent(botId) + "/events" + query,
      {
        signal: controller.signal,
        credentials: "same-origin",
        headers: { Accept: "text/event-stream" },
      },
    );
    if (!response.ok || !response.body) {
      throw new Error("SSE connection failed: " + response.status);
    }
    handlers.onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = chunk
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) {
          try {
            handlers.onEvent(JSON.parse(data) as ServerEvent);
          } catch {
            // ignore malformed event
          }
        }
        index = buffer.indexOf("\n\n");
      }
    }
    if (!controller.signal.aborted) throw new Error("SSE disconnected");
  };
  void run().catch((error) => {
    if (!controller.signal.aborted) handlers.onError?.(error);
  });
  return () => controller.abort();
}

export interface HostStreamHandlers {
  onEvent: (event: HostEvent) => void;
  onError?: (error: unknown) => void;
}

export function openHostStream(handlers: HostStreamHandlers): () => void {
  const controller = new AbortController();
  const run = async (): Promise<void> => {
    const response = await fetch("/api/events", {
      signal: controller.signal,
      credentials: "same-origin",
      headers: { Accept: "text/event-stream" },
    });
    if (!response.ok || !response.body) {
      throw new Error("host SSE connection failed: " + response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const data = chunk
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) {
          try {
            handlers.onEvent(JSON.parse(data) as HostEvent);
          } catch {
            // ignore malformed event
          }
        }
        index = buffer.indexOf("\n\n");
      }
    }
    if (!controller.signal.aborted) throw new Error("host SSE disconnected");
  };
  void run().catch((error) => {
    if (!controller.signal.aborted) handlers.onError?.(error);
  });
  return () => controller.abort();
}
