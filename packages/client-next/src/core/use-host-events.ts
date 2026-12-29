/** Host 级 SSE（/api/events）：全局单连接，按事件类型分发给订阅者。 */
import { useEffect, useRef } from "react";
import type { HostEvent } from "@hl/contracts";
import { openHostStream } from "@hl/client/core";

type HostListener = (event: HostEvent) => void;

const listeners = new Map<string, Set<HostListener>>();
let started = false;
let stopStream: (() => void) | null = null;

function ensureStarted(): void {
  if (started) return;
  started = true;
  stopStream = openHostStream({
    onEvent: (event) => {
      for (const listener of listeners.get(event.type) ?? []) listener(event);
      for (const listener of listeners.get("*") ?? []) listener(event);
    },
    onError: () => {
      // openHostStream 断开后由调用方/下次订阅重连；简单重连由 hook 清理时重置
    },
  });
}

function stopIfIdle(): void {
  if (listeners.size > 0) return;
  stopStream?.();
  stopStream = null;
  started = false;
}

/** 应用外壳挂载一次，保证 Host 事件流全局唯一。 */
export function useHostEvents(): void {
  useEffect(() => {
    ensureStarted();
    return () => stopIfIdle();
  }, []);
}

export function useHostEvent<TType extends HostEvent["type"]>(
  type: TType | "*",
  handler: (event: TType extends "*" ? HostEvent : Extract<HostEvent, { type: TType }>) => void,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    ensureStarted();
    const listener: HostListener = (event) => {
      handlerRef.current(event as TType extends "*" ? HostEvent : Extract<HostEvent, { type: TType }>);
    };
    const bucket = listeners.get(type) ?? new Set<HostListener>();
    bucket.add(listener);
    listeners.set(type, bucket);
    return () => {
      bucket.delete(listener);
      if (bucket.size === 0) listeners.delete(type);
      stopIfIdle();
    };
  }, [type]);
}
