// SSE 在浏览器运行；用轻量全局访问避免在无 DOM 的 root tsconfig 下引用 window 类型。
const browserGlobal = globalThis as unknown as { window?: { dispatchEvent: (e: unknown) => void }; Event?: new (type: string) => unknown };

import type { HostEvent, ServerEvent } from "@hl/contracts";

const HOST_EVENT_TYPES: ReadonlySet<HostEvent["type"]> = new Set([
  "bot.changed",
  "inbox.changed",
  "proactive.changed",
  "proactive.notification",
  "work.changed",
  "proposal.changed",
  "vault.changed",
  "scheduled.changed",
  "workflow.changed",
  "approval.requested",
  "approval.resolved",
  "code_agent.update",
  "code_agent.install",
  "code_agent.attach_event",
  "skill.changed",
  "mcp.changed",
  "connector.changed",
  "connector.notify",
  "plugin.changed",
  "task.changed",
]);

export interface StreamHandlers {
  onOpen?: () => void;
  onEvent: (event: ServerEvent) => void;
  /** 同一个连接里顺带下发的 host 级事件（Bot 列表 / Inbox 变化） */
  onHostEvent?: (event: HostEvent) => void;
  onError?: (error: unknown) => void;
}

export function openConversationStream(
  botId: string,
  after: number | undefined,
  handlers: StreamHandlers,
  includeHost = false,
): () => void {
  const controller = new AbortController();
  const run = async (): Promise<void> => {
    const params = new URLSearchParams();
    if (after !== undefined) params.set("after", String(after));
    if (includeHost) params.set("host", "1");
    const query = params.toString() ? "?" + params.toString() : "";
    const response = await fetch(
      "/api/bots/" + encodeURIComponent(botId) + "/events" + query,
      {
        signal: controller.signal,
        credentials: "same-origin",
        headers: { Accept: "text/event-stream" },
      },
    );
    if (!response.ok || !response.body) {
      if (response.status === 401 && browserGlobal.window && browserGlobal.Event) {
        browserGlobal.window.dispatchEvent(new browserGlobal.Event("hl:auth-required"));
      }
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
            const parsed = JSON.parse(data) as ServerEvent | HostEvent;
            if (HOST_EVENT_TYPES.has(parsed.type as HostEvent["type"])) {
              handlers.onHostEvent?.(parsed as HostEvent);
            } else {
              handlers.onEvent(parsed as ServerEvent);
            }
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
      if (response.status === 401 && browserGlobal.window && browserGlobal.Event) {
        browserGlobal.window.dispatchEvent(new browserGlobal.Event("hl:auth-required"));
      }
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
