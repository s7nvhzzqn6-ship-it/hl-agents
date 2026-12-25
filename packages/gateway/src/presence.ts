/**
 * 用户在线状态：由在线设备实时上报的持久连接推导，不依赖额外心跳。
 * - 用户任一设备连着 Gateway 用户事件流（/api/events）→ 在线；
 * - 或该用户的主电脑 Host 事件通道（/api/host/events）在线（主 Bot 可达）→ 在线。
 * 是否向好友展示由用户隐私设置 showOnline 决定；变化时只向好友推送 friend.presence。
 */
import type { GatewayEvents, GatewayHostEvents } from "./events.ts";
import type { HostStore } from "./hosts.ts";
import type { SocialStore } from "./social.ts";
import type { HostTunnelHub } from "./tunnel.ts";

export interface GatewayPresenceDeps {
  events: GatewayEvents;
  hostEvents: GatewayHostEvents;
  hosts: HostStore;
  tunnel: HostTunnelHub;
  social: SocialStore;
  /** 心跳有效期（默认与 HostStore 一致；测试可注入更短值） */
  hostHeartbeatTimeoutMs?: number;
}

export class GatewayPresence {
  private readonly deps: GatewayPresenceDeps;
  /** 上次向好友广播的可见在线态（默认 false），用于只广播真实变化 */
  private readonly lastBroadcast = new Map<string, boolean>();

  constructor(deps: GatewayPresenceDeps) {
    this.deps = deps;
  }

  /** 原始在线态（不受隐私设置影响；仅 Gateway 内部与工具判定使用） */
  isOnline(userId: string): boolean {
    if (this.deps.events.subscriberCount(userId) > 0) return true;
    const homeHostId = this.deps.hosts.homeHostId(userId);
    if (!homeHostId) return false;
    if (!this.deps.hosts.isHeartbeatFresh(homeHostId, Date.now(), this.deps.hostHeartbeatTimeoutMs)) return false;
    return this.deps.hostEvents.hostOnline(homeHostId) || this.deps.tunnel.has(homeHostId);
  }

  /** 对好友可见的在线态：关闭展示时恒为 false */
  visibleOnline(userId: string): boolean {
    return this.deps.social.privacyOf(userId).showOnline && this.isOnline(userId);
  }

  /** 重新评估某用户并向其好友广播变化（连接变化、隐私切换后调用） */
  evaluate(userId: string): void {
    const next = this.visibleOnline(userId);
    const previous = this.lastBroadcast.get(userId) ?? false;
    if (next === previous) return;
    this.lastBroadcast.set(userId, next);
    const event = { type: "friend.presence" as const, userId, online: next };
    for (const friendId of this.deps.social.friendUserIds(userId)) {
      this.deps.events.publish(friendId, event);
    }
  }

  /** 某个 Host 上下线：重算以它为主电脑的用户（及 Host 所有者）的在线态 */
  evaluateHost(hostId: string): void {
    const users = new Set<string>(this.deps.hosts.usersWithHomeHost(hostId));
    const owner = this.deps.hosts.ownerOfHost(hostId);
    if (owner) users.add(owner);
    for (const userId of users) this.evaluate(userId);
  }
}
