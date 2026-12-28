import type { HostEvent } from "@hl/contracts";

export type RoomHostEvent = Extract<
  HostEvent,
  { type: "room.changed" | "room.timeline" | "room.turn.delta" | "room.approval" }
>;

const listeners = new Set<(event: HostEvent) => void>();

export function emitRoomHostEvent(event: HostEvent): void {
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch {
      // 单个订阅者异常不影响其他订阅者
    }
  }
}

export function subscribeRoomHostEvents(listener: (event: HostEvent) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isRoomTimelineEvent(event: HostEvent, roomId?: string): boolean {
  return (
    event.type === "room.timeline" &&
    (roomId === undefined || event.roomId === roomId || event.roomId === "__resync__")
  );
}
