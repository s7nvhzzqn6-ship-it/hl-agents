/**
 * Gateway 用户级 SSE 事件总线：同一账号的手机、电脑、PWA 实时收到好友/私聊/主机事件。
 * 只推送事件元数据；消息正文仍通过受权 API 读取，避免在无关设备泄露。
 */
import type { ServerResponse } from "node:http";
import type { GatewayEvent, GatewayHostEvent } from "@hl/contracts";

/** 主电脑 Host 通过出站 SSE 订阅 Gateway 事件（主 Bot 私聊监听通道） */
export class GatewayHostEvents {
  private readonly clients = new Map<string, Set<ServerResponse>>();

  subscribe(hostId: string, res: ServerResponse): () => void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    let set = this.clients.get(hostId);
    if (!set) {
      set = new Set();
      this.clients.set(hostId, set);
    }
    set.add(res);
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 25_000);
    keepalive.unref?.();
    const cleanup = () => {
      clearInterval(keepalive);
      set?.delete(res);
      if (set && set.size === 0) this.clients.delete(hostId);
    };
    res.on("close", cleanup);
    return cleanup;
  }

  publish(hostId: string, event: GatewayHostEvent): void {
    const set = this.clients.get(hostId);
    if (!set) return;
    const data = JSON.stringify(event);
    for (const res of [...set]) {
      if (res.writableEnded || res.destroyed) {
        set.delete(res);
        continue;
      }
      res.write(`event: ${event.type}\ndata: ${data}\n\n`);
    }
    if (set.size === 0) this.clients.delete(hostId);
  }

  hostOnline(hostId: string): boolean {
    return (this.clients.get(hostId)?.size ?? 0) > 0;
  }

  /** 关闭指定 Host 的事件流（密码重置/凭证吊销时踢下线，Host 重连会收到 401） */
  closeHost(hostId: string): void {
    const set = this.clients.get(hostId);
    if (!set) return;
    for (const res of set) {
      if (!res.writableEnded) res.end();
    }
    this.clients.delete(hostId);
  }

  closeAll(): void {
    for (const set of this.clients.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.end();
      }
    }
    this.clients.clear();
  }
}

export class GatewayEvents {
  private readonly clients = new Map<string, Set<ServerResponse>>();

  subscribe(userId: string, res: ServerResponse): () => void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    let set = this.clients.get(userId);
    if (!set) {
      set = new Set();
      this.clients.set(userId, set);
    }
    set.add(res);
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 25_000);
    keepalive.unref?.();
    const cleanup = () => {
      clearInterval(keepalive);
      set?.delete(res);
      if (set && set.size === 0) this.clients.delete(userId);
    };
    res.on("close", cleanup);
    return cleanup;
  }

  publish(userId: string, event: GatewayEvent): void {
    const set = this.clients.get(userId);
    if (!set) return;
    const data = JSON.stringify(event);
    for (const res of [...set]) {
      if (res.writableEnded || res.destroyed) {
        set.delete(res);
        continue;
      }
      res.write(`event: ${event.type}\ndata: ${data}\n\n`);
    }
    if (set.size === 0) this.clients.delete(userId);
  }

  publishMany(userIds: Iterable<string>, event: GatewayEvent): void {
    for (const userId of new Set(userIds)) this.publish(userId, event);
  }

  /** 用户会话被撤销时关闭其所有 SSE 长连接，避免旧连接继续持有在线态 */
  closeUser(userId: string): void {
    const set = this.clients.get(userId);
    if (!set) return;
    for (const res of set) {
      if (!res.writableEnded) res.end();
    }
    this.clients.delete(userId);
  }

  closeAll(): void {
    for (const set of this.clients.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.end();
      }
    }
    this.clients.clear();
  }

  subscriberCount(userId?: string): number {
    if (userId) return this.clients.get(userId)?.size ?? 0;
    let total = 0;
    for (const set of this.clients.values()) total += set.size;
    return total;
  }
}
