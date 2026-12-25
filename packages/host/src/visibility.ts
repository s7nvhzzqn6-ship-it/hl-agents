/**
 * 多用户可见性判定（M2）：把 Principal 映射到可访问的 bot / 可接收的 HostEvent。
 * 设计：anonymous（M1 单用户兼容）全放行；user 严格按 ownerUserId 隔离（每个用户只看自己的 bot）；
 * 缺省 ownerUserId 的旧 bot 归 owner 角色的历史数据；node 按部署归属（M4）。
 */
import type { HostEvent, Principal, UserRole } from "@hl/contracts";

/** 判定 principal 是否可访问某 bot */
export function canAccessBot(
  ownerUserId: string | undefined,
  principal: Principal | null,
): boolean {
  if (!principal) return false;
  if (principal.kind === "anonymous") return true; // M1 单用户兼容
  if (principal.kind === "node") return true; // M4 按部署归属细化，先放行
  if (principal.globalAdmin) return true; // 全局 admin 从管理后台进入任意电脑时拥有全部 Bot 访问权
  if (!principal.userId) return false;
  // 缺省 ownerUserId 的旧 bot 属于 owner 角色的历史数据（单用户时期遗留）
  if (!ownerUserId || ownerUserId === "__owner__") return principal.role === "owner";
  // 每个用户只能访问自己名下的 bot；owner/admin 也不例外
  return principal.userId === ownerUserId;
}

/** 从 HostEvent 提取归属 Bot（不能明确归属的事件返回 undefined） */
function hostEventBotId(event: HostEvent): string | undefined {
  if ("botId" in event && typeof event.botId === "string") return event.botId;
  if (
    (event.type === "bot.changed" ||
      event.type === "inbox.changed" ||
      event.type === "proactive.changed") &&
    typeof event.id === "string"
  ) {
    return event.id;
  }
  return undefined;
}

/**
 * 过滤该 principal 不应收到的 HostEvent。
 * member/viewer 只接收明确归属到自己可见 Bot 的事件；管理类与归属不明的事件一律丢弃。
 */
export function canReceiveHostEvent(
  principal: Principal | null,
  event: HostEvent,
  visibleBotIds?: Set<string>,
): boolean {
  if (!principal) return false;
  if (principal.kind !== "user") return true; // anonymous / node 兼容
  const role = principal.role ?? "viewer";
  if (role === "owner" || role === "admin") return true;
  const type = event.type;
  if (/^(user|node|capability|plugin|mcp|vault|skill|connector|proposal|code_agent\.install)/.test(type)) return false;
  const botId = hostEventBotId(event);
  return Boolean(botId && visibleBotIds?.has(botId));
}

/** 角色等级比较 */
export function roleAtLeast(role: UserRole | undefined, min: UserRole): boolean {
  const rank: Record<UserRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };
  return (rank[role ?? "viewer"] ?? 3) <= rank[min];
}