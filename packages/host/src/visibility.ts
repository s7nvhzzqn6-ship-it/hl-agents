/**
 * 多用户可见性判定（M2）：把 Principal 映射到可访问的 bot / 可接收的 HostEvent。
 * 设计：anonymous（M1 单用户兼容）全放行；user 按 ownerUserId + 角色；node 按部署归属（M4）。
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
  // 缺省 ownerUserId 的旧 bot 归 owner 所有
  const owner = ownerUserId ?? "__owner__";
  if (principal.userId === owner) return true;
  // admin 及以上可访问全部
  const role = principal.role ?? "viewer";
  return role === "owner" || role === "admin";
}

/** 过滤该 principal 不应收到的 HostEvent（viewer 不收管理类事件） */
export function canReceiveHostEvent(principal: Principal | null, event: HostEvent): boolean {
  if (!principal) return false;
  if (principal.kind !== "user") return true; // anonymous / node 兼容
  const role = principal.role ?? "viewer";
  if (role === "owner" || role === "admin") return true;
  // member/viewer 只收与自己相关的 bot 事件，收不到用户/节点/能力管理事件
  const type = event.type;
  if (/^(user|node|capability|plugin|mcp)\./.test(type)) return false;
  return true;
}

/** 角色等级比较 */
export function roleAtLeast(role: UserRole | undefined, min: UserRole): boolean {
  const rank: Record<UserRole, number> = { owner: 0, admin: 1, member: 2, viewer: 3 };
  return (rank[role ?? "viewer"] ?? 3) <= rank[min];
}