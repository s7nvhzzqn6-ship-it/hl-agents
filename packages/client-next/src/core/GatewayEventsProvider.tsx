import { useEffect } from "react";
import { emitGatewayEvent, setGatewayConnection } from "./gateway-events.ts";

const EVENT_NAMES = [
  "friend.request",
  "friend.accepted",
  "friend.removed",
  "friend.blocked",
  "friend.presence",
  "dm.message",
  "dm.read",
  "dm.bot_draft",
  "host.invited",
  "host.member.changed",
  "room.invite",
  "room.changed",
  "room.timeline",
  "room.turn",
  "room.turn.delta",
  "room.typing",
  "room.approval",
  "gateway.resync",
] as const;

export { useGatewayConnection } from "./gateway-events.ts";

/** 整个应用唯一的 Gateway 用户级 SSE 连接。 */
export function GatewayEventsProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    let source: EventSource | null = null;
    try {
      source = new EventSource("/gateway-api/api/events");
    } catch {
      setGatewayConnection("disconnected");
      return;
    }
    const onEvent = (event: MessageEvent<string>) => {
      try {
        const parsed = JSON.parse(event.data) as { type?: string };
        if (!parsed || typeof parsed !== "object") return;
        emitGatewayEvent(parsed as Parameters<typeof emitGatewayEvent>[0]);
      } catch {
        // 忽略无法解析的事件
      }
    };
    source.onopen = () => setGatewayConnection("connected");
    source.onerror = () => setGatewayConnection("disconnected");
    for (const name of EVENT_NAMES) source.addEventListener(name, onEvent as EventListener);
    return () => {
      source?.close();
      setGatewayConnection("idle");
    };
  }, []);
  return <>{children}</>;
}
