/**
 * Gateway 用户级事件总线：全局只保留一个 EventSource，由 Provider 建立；
 * 页面与 hooks 通过 useGatewayEvent 订阅，不在组件内各自 new EventSource。
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { GatewayEvent } from "@hl/contracts";

export type IncomingGatewayEvent = GatewayEvent | { type: "gateway.resync"; reason?: string; latestId?: number };
type Listener = (event: IncomingGatewayEvent) => void;

const listeners = new Map<string, Set<Listener>>();
const versionListeners = new Set<() => void>();
const connectionListeners = new Set<() => void>();
let version = 0;
let connection: "idle" | "connected" | "disconnected" = "idle";

export function emitGatewayEvent(event: IncomingGatewayEvent): void {
  version += 1;
  for (const listener of listeners.get(event.type) ?? []) {
    try {
      listener(event);
    } catch (error) {
      console.error("gateway event listener error", error);
    }
  }
  for (const listener of listeners.get("*") ?? []) {
    try {
      listener(event);
    } catch (error) {
      console.error("gateway event listener error", error);
    }
  }
  for (const listener of versionListeners) listener();
}

export function setGatewayConnection(value: "idle" | "connected" | "disconnected"): void {
  if (connection === value) return;
  connection = value;
  for (const listener of connectionListeners) listener();
}

export function getGatewayConnection(): "idle" | "connected" | "disconnected" {
  return connection;
}

function subscribeConnection(listener: () => void): () => void {
  connectionListeners.add(listener);
  return () => connectionListeners.delete(listener);
}

export function useGatewayConnection(): "idle" | "connected" | "disconnected" {
  return useSyncExternalStore(subscribeConnection, getGatewayConnection, () => "idle");
}

function subscribeVersion(listener: () => void): () => void {
  versionListeners.add(listener);
  return () => versionListeners.delete(listener);
}

export function useGatewayEventVersion(): number {
  return useSyncExternalStore(subscribeVersion, () => version, () => 0);
}

/** 订阅某类 Gateway 事件；handler 始终取最新引用，不触发重复订阅。 */
export function useGatewayEvent<TType extends IncomingGatewayEvent["type"]>(
  type: TType | "*",
  handler: (event: TType extends "*" ? IncomingGatewayEvent : Extract<IncomingGatewayEvent, { type: TType }>) => void,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    const listener: Listener = (event) => {
      handlerRef.current(event as TType extends "*" ? IncomingGatewayEvent : Extract<IncomingGatewayEvent, { type: TType }>);
    };
    const bucket = listeners.get(type) ?? new Set<Listener>();
    bucket.add(listener);
    listeners.set(type, bucket);
    return () => {
      bucket.delete(listener);
      if (bucket.size === 0) listeners.delete(type);
    };
  }, [type]);
}
