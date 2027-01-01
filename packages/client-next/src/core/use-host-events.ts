/** Host 级 SSE（/api/events）：全局单连接，按事件类型分发给订阅者。 */
import { useEffect, useRef } from "react";
import type { HostEvent } from "@hl/contracts";
import { openHostStream } from "@hl/client/core";

type HostListener = (event: HostEvent) => void;

const listeners = new Map<string, Set<HostListener>>();
let started = false;
let stopStream: (() => void) | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempt = 0;
let generation = 0;

function scheduleHostStreamReconnect(): void {
  if (!started || reconnectTimer !== null) return;
  const base = Math.min(8_000, 500 * 2 ** reconnectAttempt);
  reconnectAttempt += 1;
  const delay = Math.round(base * (0.8 + Math.random() * 0.4));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (started) connectHostStream();
  }, delay);
}

function connectHostStream(): void {
  const myGeneration = ++generation;
  try {
    stopStream?.();
  } catch {
    // ignore stop errors from a previously broken stream
  }
  try {
    stopStream = openHostStream({
      onOpen: () => {
        if (myGeneration !== generation) return;
        reconnectAttempt = 0;
      },
      onEvent: (event) => {
        if (myGeneration !== generation) return;
        reconnectAttempt = 0;
        for (const listener of listeners.get(event.type) ?? []) listener(event);
        for (const listener of listeners.get("*") ?? []) listener(event);
      },
      onError: () => {
        // 传输断开/中继重建后 SSE 会跟着断，必须自动重连，否则 Bot 列表、
        // Inbox 等 host 级事件在手机端会永久停更。
        if (myGeneration !== generation) return;
        stopStream = null;
        scheduleHostStreamReconnect();
      },
    });
  } catch {
    if (myGeneration !== generation) return;
    stopStream = null;
    scheduleHostStreamReconnect();
  }
}

function ensureStarted(): void {
  if (started) return;
  started = true;
  connectHostStream();
}

function stopIfIdle(): void {
  if (listeners.size > 0) return;
  generation += 1;
  started = false;
  reconnectAttempt = 0;
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopStream?.();
  stopStream = null;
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
