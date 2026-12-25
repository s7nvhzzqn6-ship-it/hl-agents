/**
 * Gateway 用户级 SSE 事件总线：同一账号的手机、电脑、PWA 实时收到好友/私聊/主机事件。
 * 只推送事件元数据；消息正文仍通过受权 API 读取，避免在无关设备泄露。
 */
import type { ServerResponse } from "node:http";
import type { GatewayEvent, GatewayHostEvent } from "@hl/contracts";

export interface GatewayEventsOptions {
  /** 某个用户的订阅连接数在 0 ↔ 非 0 之间变化时回调（在线状态判定用） */
  onChange?: (userId: string) => void;
}

export interface GatewayHostEventsOptions {
  /** 某个 Host 的事件通道连接数在 0 ↔ 非 0 之间变化时回调（主电脑在线状态判定用） */
  onChange?: (hostId: string) => void;
}

/** 主电脑 Host 通过出站 SSE 订阅 Gateway 事件（主 Bot 私聊监听通道） */
export class GatewayHostEvents {
  private readonly clients = new Map<string, Set<ServerResponse>>();
  private readonly onChange?: (hostId: string) => void;

  constructor(options: GatewayHostEventsOptions = {}) {
    this.onChange = options.onChange;
  }

  private notify(hostId: string): void {
    try {
      this.onChange?.(hostId);
    } catch {
      // 在线状态回调异常不影响事件通道
    }
  }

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
    this.notify(hostId);
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 25_000);
    keepalive.unref?.();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepalive);
      set?.delete(res);
      if (set && set.size === 0) this.clients.delete(hostId);
      this.notify(hostId);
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

  connectionCount(): number {
    let total = 0;
    for (const set of this.clients.values()) total += set.size;
    return total;
  }

  /** 关闭指定 Host 的事件流（密码重置/凭证吊销时踢下线，Host 重连会收到 401） */
  closeHost(hostId: string): void {
    const set = this.clients.get(hostId);
    if (!set) return;
    for (const res of set) {
      if (!res.writableEnded) res.end();
    }
    this.clients.delete(hostId);
    this.notify(hostId);
  }

  closeAll(): void {
    const hostIds = [...this.clients.keys()];
    for (const set of this.clients.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.end();
      }
    }
    this.clients.clear();
    for (const hostId of hostIds) this.notify(hostId);
  }
}

export class GatewayEvents {
  private readonly clients = new Map<string, Set<ServerResponse>>();
  private readonly replay = new Map<string, Array<{ id: number; event: GatewayEvent }>>();
  private readonly maxReplay: number;
  private readonly maxReplayTotal: number;
  private replayTotal = 0;
  private readonly onChange?: (userId: string) => void;
  private sequence = 0;

  constructor(options: GatewayEventsOptions = {}) {
    this.onChange = options.onChange;
    const parsed = Number(process.env.HL_GATEWAY_SSE_REPLAY_SIZE || 200);
    this.maxReplay = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 200;
    const parsedTotal = Number(process.env.HL_GATEWAY_SSE_REPLAY_TOTAL || 5000);
    this.maxReplayTotal = Number.isFinite(parsedTotal) && parsedTotal > 0 ? Math.floor(parsedTotal) : 5000;
  }

  private notify(userId: string): void {
    try {
      this.onChange?.(userId);
    } catch {
      // 在线状态回调异常不影响事件通道
    }
  }

  private formatEvent(id: number, event: GatewayEvent): string {
    return `id: ${id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  }

  private parseLastEventId(value: string | number | undefined): number | undefined {
    if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
    if (typeof value !== "string" || !value.trim()) return undefined;
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
  }

  /**
   * 订阅用户事件流。携带 Last-Event-ID 时先补发该位置之后的缓存事件；
   * 如果缓存已无法覆盖（事件太旧或服务重启导致序列断层），先推送 gateway.resync 提示客户端主动拉取一次状态。
   */
  subscribe(userId: string, res: ServerResponse, lastEventId?: string | number): () => void {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    const lastId = this.parseLastEventId(lastEventId);
    if (lastId !== undefined) {
      const buffer = this.replay.get(userId) ?? [];
      if (lastId > this.sequence) {
        res.write(`event: gateway.resync\ndata: ${JSON.stringify({ reason: "unknown_sequence", latestId: this.sequence })}\n\n`);
      } else {
        const oldest = buffer[0]?.id;
        if (oldest !== undefined && oldest > lastId + 1) {
          res.write(`event: gateway.resync\ndata: ${JSON.stringify({ reason: "history_unavailable", latestId: this.sequence })}\n\n`);
        }
        for (const item of buffer) {
          if (item.id > lastId) res.write(this.formatEvent(item.id, item.event));
        }
      }
    }
    let set = this.clients.get(userId);
    if (!set) {
      set = new Set();
      this.clients.set(userId, set);
    }
    set.add(res);
    this.notify(userId);
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 25_000);
    keepalive.unref?.();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepalive);
      set?.delete(res);
      if (set && set.size === 0) this.clients.delete(userId);
      this.notify(userId);
    };
    res.on("close", cleanup);
    return cleanup;
  }

  publish(userId: string, event: GatewayEvent): void {
    this.sequence += 1;
    const id = this.sequence;
    // 重新插入以维持 LRU 顺序：最近有事件的用户排在 Map 末尾，内存超限时先淘汰最久未活跃用户的旧事件
    const buffer = this.replay.get(userId) ?? [];
    this.replay.delete(userId);
    buffer.push({ id, event });
    this.replayTotal += 1;
    if (buffer.length > this.maxReplay) {
      const removed = buffer.splice(0, buffer.length - this.maxReplay).length;
      this.replayTotal -= removed;
    }
    this.replay.set(userId, buffer);
    this.trimReplay();
    const set = this.clients.get(userId);
    if (!set) return;
    for (const res of [...set]) {
      if (res.writableEnded || res.destroyed) {
        set.delete(res);
        continue;
      }
      res.write(this.formatEvent(id, event));
    }
    if (set.size === 0) this.clients.delete(userId);
  }

  publishMany(userIds: Iterable<string>, event: GatewayEvent): void {
    for (const userId of new Set(userIds)) this.publish(userId, event);
  }

  /** 全局补发缓存超过上限时，从最久未活跃用户的旧事件开始淘汰 */
  private trimReplay(): void {
    while (this.replayTotal > this.maxReplayTotal) {
      const oldest = this.replay.entries().next().value as
        | [string, Array<{ id: number; event: GatewayEvent }>]
        | undefined;
      if (!oldest) break;
      const [oldestUser, oldestBuffer] = oldest;
      oldestBuffer.shift();
      this.replayTotal -= 1;
      if (oldestBuffer.length === 0) this.replay.delete(oldestUser);
    }
  }

  /** 删除用户时清理其事件补发缓存 */
  clearReplay(userId: string): void {
    const buffer = this.replay.get(userId);
    if (buffer) this.replayTotal -= buffer.length;
    this.replay.delete(userId);
  }

  /** 用户会话被撤销时关闭其所有 SSE 长连接，避免旧连接继续持有在线态 */
  closeUser(userId: string): void {
    const set = this.clients.get(userId);
    if (!set) return;
    for (const res of set) {
      if (!res.writableEnded) res.end();
    }
    this.clients.delete(userId);
    this.notify(userId);
  }

  closeAll(): void {
    const userIds = [...this.clients.keys()];
    for (const set of this.clients.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.end();
      }
    }
    this.clients.clear();
    for (const userId of userIds) this.notify(userId);
  }

  subscriberCount(userId?: string): number {
    if (userId) return this.clients.get(userId)?.size ?? 0;
    let total = 0;
    for (const set of this.clients.values()) total += set.size;
    return total;
  }

  /** 按用户统计当前用户事件流订阅数（管理指标诊断在线态残留用） */
  subscriberCounts(): Record<string, number> {
    // 无原型对象：避免 userId 恰好是 __proto__ 等特殊 key 时污染原型
    const counts = Object.create(null) as Record<string, number>;
    for (const [userId, set] of this.clients) {
      if (set.size > 0) counts[userId] = set.size;
    }
    return counts;
  }
}
