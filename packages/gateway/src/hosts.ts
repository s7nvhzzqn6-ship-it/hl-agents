/**
 * Gateway 主机注册、成员、邀请、主电脑归属与唯一桌面控制用户。
 * 共享电脑强隔离的运行时在 Host/桌面端实现；Gateway 负责身份、成员关系与权限事实。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { GatewayHostView, HostBotSummary, HostInviteSummary, HostInviteView, HostMemberRole, User } from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import { atomicWriteJson } from "@hl/harness";
import type { GatewayAccounts } from "./accounts.ts";

export type { HostBotSummary };

function sanitizeBots(value: unknown): HostBotSummary[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: HostBotSummary[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.id !== "string" || !record.id.trim() || typeof record.name !== "string") continue;
    out.push({
      id: record.id.trim().slice(0, 128),
      name: record.name.trim().slice(0, 80),
      ...(record.primary === true ? { primary: true } : {}),
      ...(typeof record.group === "string" && record.group.trim()
        ? { group: record.group.trim().slice(0, 60) }
        : {}),
      ...(typeof record.phase === "string" ? { phase: record.phase.slice(0, 32) } : {}),
    });
    if (out.length >= 100) break;
  }
  return out;
}

interface HostRecord {
  id: string;
  ownerUserId: string;
  name: string;
  platform: string;
  version?: string;
  endpoint?: string;
  status: "online" | "offline";
  desktopControlUserId: string;
  secretHash: string;
  /** 最近心跳上报的 Bot 摘要（只用于 Gateway 概览/日常门户展示） */
  bots?: HostBotSummary[];
  createdAt: number;
  lastSeenAt?: number;
}

interface HostMemberRecord {
  hostId: string;
  userId: string;
  role: HostMemberRole;
  createdAt: number;
}

interface HostInviteRecord {
  id: string;
  tokenHash: string;
  hostId: string;
  role: Exclude<HostMemberRole, "owner">;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  usedAt?: number;
  usedBy?: string;
  revokedAt?: number;
}

interface HostState {
  hosts: HostRecord[];
  members: HostMemberRecord[];
  invites: HostInviteRecord[];
  homes: Record<string, string>;
}

const ROLE_RANK: Record<HostMemberRole, number> = {
  owner: 0,
  admin: 1,
  member: 2,
  viewer: 3,
};

function hashSecret(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isHostRole(value: unknown): value is HostMemberRole {
  return value === "owner" || value === "admin" || value === "member" || value === "viewer";
}

export class HostStore {
  private readonly file: string;
  private readonly accounts: GatewayAccounts;
  private state: HostState = { hosts: [], members: [], invites: [], homes: {} };

  constructor(dataDir: string, accounts: GatewayAccounts) {
    this.file = path.join(dataDir, "gateway-hosts.json");
    this.accounts = accounts;
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Partial<HostState>;
      const rawInvites = Array.isArray(raw.invites) ? (raw.invites as Partial<HostInviteRecord>[]) : [];
      let migrated = false;
      const invites: HostInviteRecord[] = [];
      for (const entry of rawInvites) {
        if (!entry || typeof entry.tokenHash !== "string" || !entry.tokenHash) continue;
        const id = typeof entry.id === "string" && entry.id
          ? entry.id
          : "inv-" + entry.tokenHash.slice(0, 16);
        if (typeof entry.id !== "string" || !entry.id) migrated = true;
        invites.push({
          ...(entry as HostInviteRecord),
          id,
        });
      }
      this.state = {
        hosts: Array.isArray(raw.hosts) ? raw.hosts : [],
        members: Array.isArray(raw.members) ? raw.members : [],
        invites,
        homes: raw.homes && typeof raw.homes === "object" ? raw.homes : {},
      };
      if (migrated) await this.persist();
    } catch {
      this.state = { hosts: [], members: [], invites: [], homes: {} };
    }
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, this.state);
  }

  private memberOf(hostId: string, userId: string): HostMemberRecord | undefined {
    return this.state.members.find((entry) => entry.hostId === hostId && entry.userId === userId);
  }

  private requireMember(hostId: string, userId: string, minRole: HostMemberRole = "viewer"): HostMemberRecord {
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
    const member = this.memberOf(hostId, userId);
    if (!member) throw new HttpError(403, "FORBIDDEN", "不是该主机成员");
    if (ROLE_RANK[member.role] > ROLE_RANK[minRole]) {
      throw new HttpError(403, "FORBIDDEN", "权限不足");
    }
    return member;
  }

  private view(host: HostRecord, userId: string, role: HostMemberRole): GatewayHostView {
    return {
      id: host.id,
      ownerUserId: host.ownerUserId,
      name: host.name,
      platform: host.platform,
      ...(host.version ? { version: host.version } : {}),
      ...(host.endpoint ? { endpoint: host.endpoint } : {}),
      status: host.status,
      desktopControlUserId: host.desktopControlUserId,
      createdAt: host.createdAt,
      ...(typeof host.lastSeenAt === "number" ? { lastSeenAt: host.lastSeenAt } : {}),
      role,
      isHome: this.state.homes[userId] === host.id,
      members: this.state.members
        .filter((entry) => entry.hostId === host.id)
        .map((entry) => ({
          userId: entry.userId,
          name: this.accounts.user(entry.userId)?.name ?? entry.userId,
          role: entry.role,
        })),
      bots: host.bots ?? [],
    };
  }

  listHosts(userId: string): GatewayHostView[] {
    const out: GatewayHostView[] = [];
    for (const host of this.state.hosts) {
      const member = this.memberOf(host.id, userId);
      if (member) out.push(this.view(host, userId, member.role));
    }
    return out.sort((a, b) => {
      if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
  }

  getHostView(userId: string, hostId: string): GatewayHostView {
    const member = this.requireMember(hostId, userId, "viewer");
    const host = this.state.hosts.find((entry) => entry.id === hostId)!;
    return this.view(host, userId, member.role);
  }

  /** 用户日常登录：查看自己作为 owner 的 Host 及其上报的 Bot 摘要 */
  botsForUser(userId: string): Array<{
    id: string;
    name: string;
    platform: string;
    status: "online" | "offline";
    isHome: boolean;
    endpoint?: string;
    bots: HostBotSummary[];
  }> {
    return this.state.hosts
      .filter((host) => host.ownerUserId === userId)
      .map((host) => ({
        id: host.id,
        name: host.name,
        platform: host.platform,
        status: host.status,
        isHome: this.state.homes[userId] === host.id,
        ...(host.endpoint ? { endpoint: host.endpoint } : {}),
        bots: host.bots ?? [],
      }));
  }

  /** 管理员控制台：查看所有主机与成员（不暴露 secretHash） */
  adminList(): Array<{
    id: string;
    ownerUserId: string;
    name: string;
    platform: string;
    version?: string;
    endpoint?: string;
    status: "online" | "offline";
    desktopControlUserId: string;
    createdAt: number;
    lastSeenAt?: number;
    bots: HostBotSummary[];
    members: Array<{ userId: string; name: string; role: HostMemberRole }>;
  }> {
    return this.state.hosts.map((host) => ({
      id: host.id,
      ownerUserId: host.ownerUserId,
      name: host.name,
      platform: host.platform,
      ...(host.version ? { version: host.version } : {}),
      ...(host.endpoint ? { endpoint: host.endpoint } : {}),
      status: host.status,
      desktopControlUserId: host.desktopControlUserId,
      createdAt: host.createdAt,
      ...(typeof host.lastSeenAt === "number" ? { lastSeenAt: host.lastSeenAt } : {}),
      bots: host.bots ?? [],
      members: this.state.members
        .filter((entry) => entry.hostId === host.id)
        .map((entry) => ({
          userId: entry.userId,
          name: this.accounts.user(entry.userId)?.name ?? entry.userId,
          role: entry.role,
        })),
    }));
  }

  /** 某 Host 的所有者 userId（在线状态与主电脑语义判定用） */
  ownerOfHost(hostId: string): string | undefined {
    return this.state.hosts.find((entry) => entry.id === hostId)?.ownerUserId;
  }

  /** 以该 Host 为主电脑的全部用户（Host 上下线时逐一重算这些用户的在线态） */
  usersWithHomeHost(hostId: string): string[] {
    const out: string[] = [];
    for (const [userId, homeHostId] of Object.entries(this.state.homes)) {
      if (homeHostId === hostId) out.push(userId);
    }
    return out;
  }

  homeHostId(userId: string): string | undefined {
    const hostId = this.state.homes[userId];
    if (!hostId) return undefined;
    if (!this.memberOf(hostId, userId)) return undefined;
    return hostId;
  }

  /** 注册一台主机；每个系统账号一个 Host 实例。返回一次性的 hostSecret 供后续隧道认证 */
  async registerHost(
    userId: string,
    input: {
      id?: string;
      name: string;
      platform?: string;
      version?: string;
      endpoint?: string;
      makeHome?: boolean;
    },
  ): Promise<{ host: GatewayHostView; hostSecret: string }> {
    const name = input.name?.trim();
    if (!name) throw new HttpError(422, "INVALID_HOST_NAME", "主机名称不能为空");
    if (name.length > 60) throw new HttpError(422, "INVALID_HOST_NAME", "主机名称过长");
    const id = input.id?.trim() || "host-" + randomUUID();
    if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(id)) {
      throw new HttpError(422, "INVALID_HOST_ID", "主机 ID 需为 3-64 位字母、数字、下划线、点或短横线");
    }
    if (this.state.hosts.some((entry) => entry.id === id)) {
      throw new HttpError(409, "HOST_EXISTS", "主机 ID 已存在");
    }
    const now = Date.now();
    const hostSecret = randomBytes(32).toString("hex");
    const record: HostRecord = {
      id,
      ownerUserId: userId,
      name,
      platform: input.platform?.trim().slice(0, 32) || "unknown",
      ...(input.version ? { version: input.version.trim().slice(0, 32) } : {}),
      ...(input.endpoint ? { endpoint: input.endpoint.trim() } : {}),
      status: "online",
      desktopControlUserId: userId,
      secretHash: hashSecret(hostSecret),
      createdAt: now,
      lastSeenAt: now,
    };
    this.state.hosts.push(record);
    this.state.members.push({ hostId: id, userId, role: "owner", createdAt: now });
    // 用户还没有主电脑时，第一台注册的 Host 自动成为主电脑；已有主电脑时不自动改
    if (!this.homeHostId(userId) || input.makeHome === true) {
      this.state.homes[userId] = id;
    }
    await this.persist();
    return { host: this.view(record, userId, "owner"), hostSecret };
  }

  async invite(
    actorUserId: string,
    hostId: string,
    input: { role?: unknown; expiresInMs?: number },
  ): Promise<HostInviteView> {
    const member = this.requireMember(hostId, actorUserId, "admin");
    const role = input.role ?? "member";
    if (role !== "admin" && role !== "member" && role !== "viewer") {
      throw new HttpError(422, "INVALID_ROLE", "邀请角色只能是 admin / member / viewer");
    }
    const ttl = Math.max(60_000, Math.min(input.expiresInMs ?? 24 * 60 * 60 * 1000, 14 * 24 * 60 * 60 * 1000));
    const token = randomBytes(24).toString("hex");
    const now = Date.now();
    const record: HostInviteRecord = {
      id: "inv-" + randomUUID(),
      tokenHash: hashSecret(token),
      hostId,
      role,
      createdBy: member.userId,
      createdAt: now,
      expiresAt: now + ttl,
    };
    this.state.invites.push(record);
    await this.persist();
    return {
      id: record.id,
      token,
      hostId,
      role,
      expiresAt: record.expiresAt,
      createdAt: record.createdAt,
    };
  }

  private inviteSummary(record: HostInviteRecord): HostInviteSummary {
    const now = Date.now();
    const status: HostInviteSummary["status"] = record.usedAt
      ? "used"
      : record.revokedAt
        ? "revoked"
        : record.expiresAt <= now
          ? "expired"
          : "pending";
    const createdByName = this.accounts.user(record.createdBy)?.name;
    return {
      id: record.id,
      hostId: record.hostId,
      role: record.role,
      createdBy: record.createdBy,
      ...(createdByName ? { createdByName } : {}),
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      status,
      ...(record.usedAt ? { usedAt: record.usedAt } : {}),
      ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
    };
  }

  /** 查看主机邀请记录（不返回一次性 token / hash） */
  async listInvites(actorUserId: string, hostId: string): Promise<HostInviteSummary[]> {
    this.requireMember(hostId, actorUserId, "admin");
    return this.state.invites
      .filter((entry) => entry.hostId === hostId)
      .map((entry) => this.inviteSummary(entry))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 撤销尚未使用的邀请 */
  async revokeInvite(actorUserId: string, inviteId: string): Promise<HostInviteSummary> {
    const invite = this.state.invites.find((entry) => entry.id === inviteId);
    if (!invite) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请不存在");
    this.requireMember(invite.hostId, actorUserId, "admin");
    if (invite.usedAt) throw new HttpError(409, "INVITE_USED", "邀请已使用，无法撤销");
    if (invite.revokedAt) throw new HttpError(409, "INVITE_REVOKED", "邀请已撤销");
    if (invite.expiresAt <= Date.now()) throw new HttpError(409, "INVITE_EXPIRED", "邀请已过期");
    invite.revokedAt = Date.now();
    await this.persist();
    return this.inviteSummary(invite);
  }

  /** 接受邀请加入共享 Host；只有用户还没有主电脑时才把该 Host 设为主电脑 */
  async acceptInvite(userId: string, token: string): Promise<GatewayHostView> {
    const tokenHash = hashSecret(token);
    const invite = this.state.invites.find((entry) => entry.tokenHash === tokenHash);
    if (!invite) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请不存在");
    if (invite.usedAt || invite.revokedAt) throw new HttpError(409, "INVITE_USED", "邀请已使用或已撤销");
    if (invite.expiresAt <= Date.now()) throw new HttpError(410, "INVITE_EXPIRED", "邀请已过期");
    const host = this.state.hosts.find((entry) => entry.id === invite.hostId);
    if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
    if (this.memberOf(host.id, userId)) {
      throw new HttpError(409, "ALREADY_MEMBER", "已经是该主机成员");
    }
    const now = Date.now();
    invite.usedAt = now;
    invite.usedBy = userId;
    this.state.members.push({ hostId: host.id, userId, role: invite.role, createdAt: now });
    if (!this.homeHostId(userId)) {
      this.state.homes[userId] = host.id;
    }
    await this.persist();
    return this.view(host, userId, invite.role);
  }

  async updateMemberRole(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
    role: unknown,
  ): Promise<GatewayHostView> {
    if (!isHostRole(role) || role === "owner") {
      throw new HttpError(422, "INVALID_ROLE", "成员角色只能是 admin / member / viewer");
    }
    const actor = this.requireMember(hostId, actorUserId, "admin");
    const target = this.memberOf(hostId, targetUserId);
    if (!target) throw new HttpError(404, "MEMBER_NOT_FOUND", "成员不存在");
    if (target.role === "owner") throw new HttpError(403, "OWNER_IMMUTABLE", "不能修改主机所有者角色");
    if (actor.role !== "owner" && ROLE_RANK[target.role] < ROLE_RANK[actor.role]) {
      throw new HttpError(403, "FORBIDDEN", "不能修改同级或更高权限成员");
    }
    target.role = role;
    await this.persist();
    return this.getHostView(actorUserId, hostId);
  }

  async removeMember(actorUserId: string, hostId: string, targetUserId: string): Promise<void> {
    const actor = this.requireMember(hostId, actorUserId, "admin");
    const target = this.memberOf(hostId, targetUserId);
    if (!target) throw new HttpError(404, "MEMBER_NOT_FOUND", "成员不存在");
    if (target.role === "owner") throw new HttpError(403, "OWNER_IMMUTABLE", "不能移除主机所有者");
    if (actor.role !== "owner" && ROLE_RANK[target.role] < ROLE_RANK[actor.role]) {
      throw new HttpError(403, "FORBIDDEN", "不能移除同级或更高权限成员");
    }
    if (this.state.homes[targetUserId] === hostId) {
      throw new HttpError(409, "HOME_HOST_REQUIRES_MIGRATION", "该成员的主电脑在此主机，请先迁移主电脑");
    }
    const host = this.state.hosts.find((entry) => entry.id === hostId)!;
    if (host.desktopControlUserId === targetUserId) {
      // 桌面控制用户被移除时回落到主机所有者
      host.desktopControlUserId = host.ownerUserId;
    }
    this.state.members = this.state.members.filter(
      (entry) => !(entry.hostId === hostId && entry.userId === targetUserId),
    );
    await this.persist();
  }

  /** 每台 Host 只能有一个桌面控制用户，默认 owner；仅 owner 可变更 */
  async setDesktopControlUser(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
  ): Promise<GatewayHostView> {
    const actor = this.requireMember(hostId, actorUserId, "viewer");
    if (actor.role !== "owner") throw new HttpError(403, "FORBIDDEN", "只有主机所有者可指定桌面控制用户");
    const target = this.memberOf(hostId, targetUserId);
    if (!target) throw new HttpError(404, "MEMBER_NOT_FOUND", "目标用户不是该主机成员");
    const host = this.state.hosts.find((entry) => entry.id === hostId)!;
    host.desktopControlUserId = targetUserId;
    await this.persist();
    return this.view(host, actorUserId, actor.role);
  }

  async updateHost(
    actorUserId: string,
    hostId: string,
    input: { name?: string; endpoint?: string; version?: string; status?: "online" | "offline" },
  ): Promise<GatewayHostView> {
    const actor = this.requireMember(hostId, actorUserId, "admin");
    const host = this.state.hosts.find((entry) => entry.id === hostId)!;
    if (input.name !== undefined) {
      const name = input.name.trim();
      if (!name || name.length > 60) throw new HttpError(422, "INVALID_HOST_NAME", "主机名称无效");
      host.name = name;
    }
    if (input.endpoint !== undefined) {
      const endpoint = input.endpoint.trim();
      host.endpoint = endpoint || undefined;
    }
    if (input.version !== undefined) host.version = input.version.trim().slice(0, 32) || undefined;
    if (input.status === "online" || input.status === "offline") host.status = input.status;
    host.lastSeenAt = Date.now();
    await this.persist();
    return this.view(host, actorUserId, actor.role);
  }

  verifyHostSecret(hostId: string, hostSecret: string): { id: string; ownerUserId: string } {
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host || host.secretHash !== hashSecret(hostSecret)) {
      throw new HttpError(401, "INVALID_HOST_SECRET", "主机凭证无效");
    }
    return { id: host.id, ownerUserId: host.ownerUserId };
  }

  /** Host 自检信息（出站心跳/Desktop 控制运行时校验使用） */
  hostSelf(hostId: string): {
    id: string;
    name: string;
    platform: string;
    ownerUserId: string;
    desktopControlUserId: string;
    status: "online" | "offline";
    version?: string;
    endpoint?: string;
    lastSeenAt?: number;
  } | null {
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) return null;
    return {
      id: host.id,
      name: host.name,
      platform: host.platform,
      ownerUserId: host.ownerUserId,
      desktopControlUserId: host.desktopControlUserId,
      status: host.status,
      ...(host.version ? { version: host.version } : {}),
      ...(host.endpoint ? { endpoint: host.endpoint } : {}),
      ...(typeof host.lastSeenAt === "number" ? { lastSeenAt: host.lastSeenAt } : {}),
    };
  }

  /**
   * 吊销某用户作为 owner 的所有 Host 凭证（重置密码时调用）。
   * 使用随机未知 secret 覆盖 hash，让旧 Host 心跳/隧道立刻 401；Host 下一次登录需走 rotate-secret 重新领取。
   */
  async revokeHostSecretsForUser(userId: string): Promise<string[]> {
    const ids: string[] = [];
    for (const host of this.state.hosts) {
      if (host.ownerUserId !== userId) continue;
      host.secretHash = hashSecret(randomBytes(32).toString("hex"));
      host.status = "offline";
      host.lastSeenAt = Date.now();
      ids.push(host.id);
    }
    if (ids.length > 0) await this.persist();
    return ids;
  }

  /** 用户重新登录 Host 后，为原 hostId 轮换并领取新的 hostSecret，保留主机归属/成员/主电脑映射。 */
  async rotateHostSecret(
    userId: string,
    hostId: string,
  ): Promise<{ host: GatewayHostView; hostSecret: string }> {
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
    const member = this.memberOf(hostId, userId);
    if (!member || member.role !== "owner") {
      throw new HttpError(403, "FORBIDDEN", "只有主机所有者可以重新领取主机凭证");
    }
    const hostSecret = randomBytes(32).toString("hex");
    host.secretHash = hashSecret(hostSecret);
    host.status = "offline";
    host.lastSeenAt = Date.now();
    await this.persist();
    return { host: this.view(host, userId, "owner"), hostSecret };
  }

  /** 用户移除自己的 Host（解绑/清理旧主机；会同时清理成员、邀请与主电脑映射） */
  async removeHost(userId: string, hostId: string): Promise<void> {
    const member = this.memberOf(hostId, userId);
    if (!member) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
    if (member.role !== "owner") throw new HttpError(403, "FORBIDDEN", "只有主机所有者可以移除主机");
    this.state.hosts = this.state.hosts.filter((entry) => entry.id !== hostId);
    this.state.members = this.state.members.filter((entry) => entry.hostId !== hostId);
    this.state.invites = this.state.invites.filter((entry) => entry.hostId !== hostId);
    for (const [uid, hid] of Object.entries(this.state.homes)) {
      if (hid === hostId) delete this.state.homes[uid];
    }
    await this.persist();
  }

  /** 隧道连接/断开时更新在线状态（Host 主动出站 WS 的真实连接状态） */
  async setPresence(hostId: string, online: boolean): Promise<void> {
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) return;
    const next = online ? "online" : "offline";
    if (host.status === next) return;
    host.status = next;
    host.lastSeenAt = Date.now();
    await this.persist();
  }

  /** Host 是否就是该用户的主电脑 */
  isHomeHost(userId: string, hostId: string): boolean {
    return this.homeHostId(userId) === hostId;
  }

  /** 由 Host 隧道使用 hostSecret 更新在线状态 */
  async heartbeat(
    hostId: string,
    hostSecret: string,
    status: "online" | "offline" = "online",
    bots?: unknown,
    endpoint?: unknown,
  ): Promise<void> {
    const host = this.verifyHostSecret(hostId, hostSecret) && this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) throw new HttpError(401, "INVALID_HOST_SECRET", "主机凭证无效");
    host.status = status;
    host.lastSeenAt = Date.now();
    const sanitized = sanitizeBots(bots);
    if (sanitized !== undefined) host.bots = sanitized;
    if (typeof endpoint === "string") {
      const value = endpoint.trim().replace(/\/$/, "");
      if (!value) delete host.endpoint;
      else if (/^https?:\/\//i.test(value) && value.length <= 500) host.endpoint = value;
    }
    await this.persist();
  }

  /** 邀请好友直接加入 Host 的便捷封装（仍返回一次性 token） */
  async inviteByUserId(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
    role: Exclude<HostMemberRole, "owner">,
  ): Promise<{ invite: HostInviteView; target: User }> {
    const invite = await this.invite(actorUserId, hostId, { role });
    return { invite, target: this.accounts.requireUserById(targetUserId) };
  }

  async cleanupUser(userId: string): Promise<void> {
    // 删除账号时移除其成员关系；其作为 owner 的主机需先转移/删除（这里只清理非 owner 成员）
    this.state.members = this.state.members.filter((entry) => {
      if (entry.userId !== userId) return true;
      if (entry.role === "owner") return true;
      return false;
    });
    delete this.state.homes[userId];
    await this.persist();
  }
}
