// SSE 在浏览器运行；用轻量全局访问避免在无 DOM 的 root tsconfig 下引用 window 类型。
const browserGlobal = globalThis as unknown as { window?: { dispatchEvent: (e: unknown) => void }; Event?: new (type: string) => unknown };

import type { HostEvent, ServerEvent } from "@hl/contracts";
import { resolveClientTransport } from "./transport-bridge.ts";
import type { ClientTransportSseStream } from "./transport-bridge.ts";

const HOST_EVENT_TYPES: ReadonlySet<HostEvent["type"]> = new Set([
  "bot.changed",
  "inbox.changed",
  "proactive.changed",
  "proactive.notification",
  "work.changed",
  "proposal.changed",
  "memory.changed",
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
  "matter.changed",
  "action.changed",
  "bot.proposal.changed",
  "profile.changed",
  "room.changed",
  "room.timeline",
  "room.turn.delta",
  "room.approval",
]);

/** 用同一个 SSE 读取循环消费 data: 块，并在请求失败时广播 401 重新登录事件。 */
async function readSse(
  response: Response,
  label: string,
  onOpen: (() => void) | undefined,
  onData: (data: string) => void,
): Promise<void> {
  if (!response.ok || !response.body) {
    if (response.status === 401 && browserGlobal.window && browserGlobal.Event) {
      browserGlobal.window.dispatchEvent(new browserGlobal.Event("hl:auth-required"));
    }
    throw new Error(`${label} connection failed: ` + response.status);
  }
  onOpen?.();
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
      if (data) onData(data);
      index = buffer.indexOf("\n\n");
    }
  }
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

function startSseRequest(
  url: string,
  label: string,
  handlers: { onOpen?: () => void; onError?: (error: unknown) => void },
  onData: (data: string) => void,
): () => void {
  const controller = new AbortController();
  let activeStream: ClientTransportSseStream | null = null;
  let transportOpened = false;
  const closeTransportStream = (): void => {
    const stream = activeStream;
    activeStream = null;
    if (!stream) return;
    try {
      stream.close();
    } catch {
      // ignore close errors during teardown
    }
  };
  const runNative = async (): Promise<void> => {
    const response = await fetch(url, {
      signal: controller.signal,
      credentials: "same-origin",
      headers: { Accept: "text/event-stream" },
    });
    await readSse(response, label, handlers.onOpen, onData);
    if (!controller.signal.aborted) throw new Error(`${label} disconnected`);
  };
  const runTransport = async (
    bridge: NonNullable<ReturnType<typeof resolveClientTransport>>,
  ): Promise<void> => {
    const stream = await bridge.openSse({
      path: url,
      method: "GET",
      headers: { Accept: "text/event-stream" },
      signal: controller.signal,
      withCredentials: true,
    });
    if (controller.signal.aborted) {
      try {
        stream.close();
      } catch {
        // ignore close errors during teardown
      }
      return;
    }
    activeStream = stream;
    transportOpened = true;
    handlers.onOpen?.();
    try {
      for await (const event of stream) {
        if (controller.signal.aborted) return;
        if (event.data) onData(event.data);
      }
    } finally {
      if (activeStream === stream) activeStream = null;
    }
    if (!controller.signal.aborted) throw new Error(`${label} disconnected`);
  };
  const run = async (): Promise<void> => {
    const bridge = resolveClientTransport(url);
    if (bridge) {
      try {
        await runTransport(bridge);
        return;
      } catch (error) {
        if (controller.signal.aborted) return;
        // If the transport never opened the stream, fall back to native fetch
        // so turning on the flag cannot brick SSE. Once opened, preserve the
        // existing disconnect -> onError/reconnect semantics.
        if (transportOpened) throw error;
        // fall through to native fetch
      }
    }
    await runNative();
  };
  void run().catch((error) => {
    if (!controller.signal.aborted) handlers.onError?.(error);
  });
  return () => {
    controller.abort();
    closeTransportStream();
  };
}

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
  const params = new URLSearchParams();
  if (after !== undefined) params.set("after", String(after));
  if (includeHost) params.set("host", "1");
  const query = params.toString() ? "?" + params.toString() : "";
  return startSseRequest(
    "/api/bots/" + encodeURIComponent(botId) + "/events" + query,
    "SSE",
    handlers,
    (data) => {
      const parsed = parseJson(data) as ServerEvent | HostEvent | null;
      if (!parsed) return;
      if (HOST_EVENT_TYPES.has(parsed.type as HostEvent["type"])) {
        handlers.onHostEvent?.(parsed as HostEvent);
      } else {
        handlers.onEvent(parsed as ServerEvent);
      }
    },
  );
}

export interface HostStreamHandlers {
  onEvent: (event: HostEvent) => void;
  onError?: (error: unknown) => void;
  onOpen?: () => void;
}

export function openHostStream(handlers: HostStreamHandlers): () => void {
  return startSseRequest(
    "/api/events",
    "host SSE",
    { onError: handlers.onError, onOpen: handlers.onOpen },
    (data) => {
      const parsed = parseJson(data);
      if (parsed) handlers.onEvent(parsed as HostEvent);
    },
  );
}
