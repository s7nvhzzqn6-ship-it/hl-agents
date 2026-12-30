/**
 * Gateway 主机注册、成员、邀请、主电脑归属与唯一桌面控制用户。
 * 共享电脑强隔离的运行时在 Host/桌面端实现；Gateway 负责身份、成员关系与权限事实。
 */
import { randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import type {
  GatewayHostView,
  HostBotSummary,
  HostInviteSummary,
  HostInviteView,
  HostMemberRole,
  HostTransportCapabilityView,
  User,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { GatewayAccounts } from "./accounts.ts";
import type { SqliteDatabase } from "./storage/database.ts";
import {
  HOST_HEARTBEAT_TIMEOUT_MS,
  hashSecret,
  isHostRole,
  ROLE_RANK,
  sanitizeBots,
  sanitizeHostTransportCapability,
  SqliteHostStore,
  type HostInviteRecord,
  type HostMemberRecord,
  type HostRecord,
} from "./storage/sqlite-hosts.ts";
import { JsonPersistQueue, loadJsonState, type GatewayLogger } from "./storage.ts";

export type { HostBotSummary };
export { HOST_HEARTBEAT_TIMEOUT_MS };

/** HostStore 可选 SQLite 运行时配置；未提供 database 时保持 JSON 文件存储。 */
export interface HostStoreOptions {
  database?: SqliteDatabase;
  maxHostsPerUser?: number;
}

interface HostState {
  hosts: HostRecord[];
  members: HostMemberRecord[];
  invites: HostInviteRecord[];
  homes: Record<string, string>;
}

export class HostStore {
  private readonly file: string;
  private readonly accounts: GatewayAccounts;
  private readonly writer: JsonPersistQueue;
  private readonly logger?: GatewayLogger;
  private readonly sqlite?: SqliteHostStore;
  private readonly maxHostsPerUser?: number;
  private state: HostState = { hosts: [], members: [], invites: [], homes: {} };
  /** 最近一次心跳上报的 Host 传输能力（内存态：重启后由 Host 下一次心跳补回，避免额外迁移） */
  private readonly hostTransport = new Map<string, HostTransportCapabilityView>();

  constructor(
    dataDir: string,
    accounts: GatewayAccounts,
    loggerOrOptions?: GatewayLogger | HostStoreOptions,
    maybeOptions: HostStoreOptions = {},
  ) {
    const logger = typeof loggerOrOptions === "function" ? loggerOrOptions : undefined;
    const options =
      typeof loggerOrOptions === "function" || loggerOrOptions === undefined
        ? maybeOptions
        : loggerOrOptions;
    this.file = path.join(dataDir, "gateway-hosts.json");
    this.accounts = accounts;
    this.logger = logger;
    this.writer = new JsonPersistQueue(this.file, logger);
    const maxHosts = options.maxHostsPerUser;
    this.maxHostsPerUser =
      maxHosts !== undefined && Number.isFinite(maxHosts) && maxHosts > 0
        ? Math.floor(maxHosts)
        : undefined;
    if (options.database) {
      const sqliteOptions =
        this.maxHostsPerUser !== undefined ? { maxHostsPerUser: this.maxHostsPerUser } : {};
      this.sqlite = new SqliteHostStore(options.database, accounts, sqliteOptions);
    }
  }

  async load(): Promise<void> {
    if (this.sqlite) return this.sqlite.load();
    const loaded = await loadJsonState<Partial<HostState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<HostState>) : null),
      { logger: this.logger },
    );
    const raw = loaded.data;
    if (!raw) {
      this.state = { hosts: [], members: [], invites: [], homes: {} };
      return;
    }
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
  }

  private async persist(): Promise<void> {
    await this.writer.persist(this.state);
  }

  flush(): Promise<void> {
    if (this.sqlite) return this.sqlite.flush();
    return this.writer.flush();
  }

  private memberOf(hostId: string, userId: string): HostMemberRecord | undefined {
    return this.state.members.find((entry) => entry.hostId === hostId && entry.userId === userId);
  }

  private withTransport<T extends { id: string }>(
    host: T,
  ): T & { transport?: HostTransportCapabilityView } {
    const transport = this.hostTransport.get(host.id);
    return transport ? { ...host, transport } : host;
  }

  private rememberTransport(hostId: string, input: unknown): void {
    if (input === undefined) return;
    const transport = sanitizeHostTransportCapability(input);
    if (transport) this.hostTransport.set(hostId, transport);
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
    if (this.sqlite) return this.sqlite.listHosts(userId).map((host) => this.withTransport(host));
    const out: GatewayHostView[] = [];
    for (const host of this.state.hosts) {
      const member = this.memberOf(host.id, userId);
      if (member) out.push(this.withTransport(this.view(host, userId, member.role)));
    }
    return out.sort((a, b) => {
      if (a.isHome !== b.isHome) return a.isHome ? -1 : 1;
      return b.createdAt - a.createdAt;
    });
  }

  getHostView(userId: string, hostId: string): GatewayHostView {
    if (this.sqlite) return this.withTransport(this.sqlite.getHostView(userId, hostId));
    const member = this.requireMember(hostId, userId, "viewer");
    const host = this.state.hosts.find((entry) => entry.id === hostId)!;
    return this.withTransport(this.view(host, userId, member.role));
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
    transport?: HostTransportCapabilityView;
  }> {
    if (this.sqlite) return this.sqlite.botsForUser(userId).map((host) => this.withTransport(host));
    return this.state.hosts
      .filter((host) => host.ownerUserId === userId)
      .map((host) =>
        this.withTransport({
          id: host.id,
          name: host.name,
          platform: host.platform,
          status: host.status,
          isHome: this.state.homes[userId] === host.id,
          ...(host.endpoint ? { endpoint: host.endpoint } : {}),
          bots: host.bots ?? [],
        }),
      );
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
    transport?: HostTransportCapabilityView;
  }> {
    if (this.sqlite) return this.sqlite.adminList().map((host) => this.withTransport(host));
    return this.state.hosts.map((host) =>
      this.withTransport({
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
      }),
    );
  }

  /** 某 Host 的所有者 userId（在线状态与主电脑语义判定用） */
  ownerOfHost(hostId: string): string | undefined {
    if (this.sqlite) return this.sqlite.ownerOfHost(hostId);
    return this.state.hosts.find((entry) => entry.id === hostId)?.ownerUserId;
  }

  /** 用户作为 owner 持有的 Host 数量（注册配额用） */
  ownedHostCount(userId: string): number {
    if (this.sqlite) return this.sqlite.ownedHostCount(userId);
    return this.state.hosts.filter((entry) => entry.ownerUserId === userId).length;
  }

  /** 可接收某 Host 通知的成员 userId（含 owner，去重） */
  memberUserIds(hostId: string): string[] {
    if (this.sqlite) return this.sqlite.memberUserIds(hostId);
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) return [];
    const ids = new Set<string>([host.ownerUserId]);
    for (const member of this.state.members) {
      if (member.hostId === hostId) ids.add(member.userId);
    }
    return [...ids];
  }

  /** 以该 Host 为主电脑的全部用户（Host 上下线时逐一重算这些用户的在线态） */
  usersWithHomeHost(hostId: string): string[] {
    if (this.sqlite) return this.sqlite.usersWithHomeHost(hostId);
    const out: string[] = [];
    for (const [userId, homeHostId] of Object.entries(this.state.homes)) {
      if (homeHostId === hostId) out.push(userId);
    }
    return out;
  }

  homeHostId(userId: string): string | undefined {
    if (this.sqlite) return this.sqlite.homeHostId(userId);
    const hostId = this.state.homes[userId];
    if (!hostId) return undefined;
    if (!this.memberOf(hostId, userId)) return undefined;
    return hostId;
  }

  /** 把当前用户可访问的某台 Host 设为新的主电脑（homeHostId） */
  async setHomeHost(userId: string, hostId: string): Promise<GatewayHostView> {
    if (this.sqlite) return this.sqlite.setHomeHost(userId, hostId);
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
    const member = this.memberOf(hostId, userId);
    if (!member) throw new HttpError(403, "FORBIDDEN", "不是该主机成员");
    this.state.homes[userId] = hostId;
    await this.persist();
    return this.view(host, userId, member.role);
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
    if (this.sqlite) return this.sqlite.registerHost(userId, input);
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
    if (this.maxHostsPerUser !== undefined && this.ownedHostCount(userId) >= this.maxHostsPerUser) {
      throw new HttpError(409, "HOST_LIMIT_REACHED", `每个账号最多可注册 ${this.maxHostsPerUser} 台电脑`);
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
    if (this.sqlite) return this.sqlite.invite(actorUserId, hostId, input);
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
    if (this.sqlite) return this.sqlite.listInvites(actorUserId, hostId);
    this.requireMember(hostId, actorUserId, "admin");
    return this.state.invites
      .filter((entry) => entry.hostId === hostId)
      .map((entry) => this.inviteSummary(entry))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 撤销尚未使用的邀请 */
  async revokeInvite(actorUserId: string, inviteId: string): Promise<HostInviteSummary> {
    if (this.sqlite) return this.sqlite.revokeInvite(actorUserId, inviteId);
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
    if (this.sqlite) return this.sqlite.acceptInvite(userId, token);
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
    if (this.sqlite) return this.sqlite.updateMemberRole(actorUserId, hostId, targetUserId, role);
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
    if (this.sqlite) return this.sqlite.removeMember(actorUserId, hostId, targetUserId);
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
    if (this.sqlite) return this.sqlite.setDesktopControlUser(actorUserId, hostId, targetUserId);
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
    if (this.sqlite) return this.sqlite.updateHost(actorUserId, hostId, input);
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
    if (this.sqlite) return this.sqlite.verifyHostSecret(hostId, hostSecret);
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
    /** 可访问该 Host 的全部账号（owner + 成员），Host 侧用于校验本机登录账号是否属于这台电脑 */
    memberUserIds: string[];
    status: "online" | "offline";
    version?: string;
    endpoint?: string;
    lastSeenAt?: number;
  } | null {
    if (this.sqlite) return this.sqlite.hostSelf(hostId);
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) return null;
    return {
      id: host.id,
      name: host.name,
      platform: host.platform,
      ownerUserId: host.ownerUserId,
      desktopControlUserId: host.desktopControlUserId,
      memberUserIds: this.memberUserIds(hostId),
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
    if (this.sqlite) return this.sqlite.revokeHostSecretsForUser(userId);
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
    if (this.sqlite) return this.sqlite.rotateHostSecret(userId, hostId);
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
  async removeHost(userId: string, hostId: string): Promise<string> {
    if (this.sqlite) {
      const removed = await this.sqlite.removeHost(userId, hostId);
      this.hostTransport.delete(removed);
      return removed;
    }
    const member = this.memberOf(hostId, userId);
    if (!member) throw new HttpError(404, "HOST_NOT_FOUND", "主机不存在");
    if (member.role !== "owner") throw new HttpError(403, "FORBIDDEN", "只有主机所有者可以移除主机");
    this.state.hosts = this.state.hosts.filter((entry) => entry.id !== hostId);
    this.state.members = this.state.members.filter((entry) => entry.hostId !== hostId);
    this.state.invites = this.state.invites.filter((entry) => entry.hostId !== hostId);
    for (const [uid, hid] of Object.entries(this.state.homes)) {
      if (hid === hostId) delete this.state.homes[uid];
    }
    this.hostTransport.delete(hostId);
    await this.persist();
    return hostId;
  }

  /** 心跳时间戳：旧数据缺失 lastHeartbeatAt 时退回到 lastSeenAt，便于升级后平滑过期 */
  private heartbeatTimestamp(host: HostRecord): number | undefined {
    const value = host.lastHeartbeatAt ?? host.lastSeenAt;
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  }

  /** 心跳是否仍在有效期内（调用方还需结合实时隧道判断是否可访问） */
  isHeartbeatFresh(hostId: string, now = Date.now(), timeoutMs = HOST_HEARTBEAT_TIMEOUT_MS): boolean {
    if (this.sqlite) return this.sqlite.isHeartbeatFresh(hostId, now, timeoutMs);
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) return false;
    const last = this.heartbeatTimestamp(host);
    return last !== undefined && now - last <= timeoutMs;
  }

  /** 把心跳超时的 online 记录落盘为 offline；返回本次过期的 Host（不覆盖 lastSeenAt，保留最后在线时间） */
  async expireStaleHosts(now = Date.now(), timeoutMs = HOST_HEARTBEAT_TIMEOUT_MS): Promise<string[]> {
    if (this.sqlite) return this.sqlite.expireStaleHosts(now, timeoutMs);
    const expired: string[] = [];
    for (const host of this.state.hosts) {
      if (host.status !== "online") continue;
      const last = this.heartbeatTimestamp(host);
      if (last !== undefined && now - last <= timeoutMs) continue;
      host.status = "offline";
      expired.push(host.id);
    }
    if (expired.length > 0) await this.persist();
    return expired;
  }

  /** 隧道连接/断开时更新在线状态（Host 主动出站 WS 的真实连接状态） */
  async setPresence(hostId: string, online: boolean): Promise<void> {
    if (this.sqlite) return this.sqlite.setPresence(hostId, online);
    const host = this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) return;
    const next = online ? "online" : "offline";
    if (online) host.lastHeartbeatAt = Date.now();
    if (host.status === next) {
      if (online) await this.persist();
      return;
    }
    host.status = next;
    host.lastSeenAt = Date.now();
    await this.persist();
  }

  /** Host 是否就是该用户的主电脑 */
  isHomeHost(userId: string, hostId: string): boolean {
    if (this.sqlite) return this.sqlite.isHomeHost(userId, hostId);
    return this.homeHostId(userId) === hostId;
  }

  /**
   * 由 Host 隧道/事件流使用 hostSecret 上报心跳：
   * 只刷新存活时间、Bot 摘要与 endpoint；是否在线由隧道实时连接 + 心跳有效期共同决定，
   * 不再让单独一次 HTTP 心跳覆盖离线状态。
   */
  async heartbeat(
    hostId: string,
    hostSecret: string,
    bots?: unknown,
    endpoint?: unknown,
    transport?: unknown,
  ): Promise<void> {
    if (this.sqlite) {
      await this.sqlite.heartbeat(hostId, hostSecret, bots, endpoint);
      this.rememberTransport(hostId, transport);
      return;
    }
    const host = this.verifyHostSecret(hostId, hostSecret) && this.state.hosts.find((entry) => entry.id === hostId);
    if (!host) throw new HttpError(401, "INVALID_HOST_SECRET", "主机凭证无效");
    const now = Date.now();
    host.lastHeartbeatAt = now;
    host.lastSeenAt = now;
    const sanitized = sanitizeBots(bots);
    if (sanitized !== undefined) host.bots = sanitized;
    if (typeof endpoint === "string") {
      const value = endpoint.trim().replace(/\/$/, "");
      if (!value) delete host.endpoint;
      else if (/^https?:\/\//i.test(value) && value.length <= 500) host.endpoint = value;
    }
    this.rememberTransport(hostId, transport);
    await this.persist();
  }

  /** 邀请好友直接加入 Host 的便捷封装（仍返回一次性 token） */
  async inviteByUserId(
    actorUserId: string,
    hostId: string,
    targetUserId: string,
    role: Exclude<HostMemberRole, "owner">,
  ): Promise<{ invite: HostInviteView; target: User }> {
    if (this.sqlite) return this.sqlite.inviteByUserId(actorUserId, hostId, targetUserId, role);
    const invite = await this.invite(actorUserId, hostId, { role });
    return { invite, target: this.accounts.requireUserById(targetUserId) };
  }

  /**
   * 删除用户时清理 Host 相关数据：
   * - 删除该用户作为 owner 的全部 Host（连同成员、邀请、home 映射）；
   * - 从其他共享 Host 移除该用户成员关系，并回退其桌面控制权；
   * - 返回用于断开隧道/入口连接的 Host ID 列表。
   */
  async cleanupUser(
    userId: string,
  ): Promise<{ deletedHostIds: string[]; touchedHostIds: string[]; affectedUserIds: string[] }> {
    if (this.sqlite) {
      const result = await this.sqlite.cleanupUser(userId);
      for (const id of result.deletedHostIds) this.hostTransport.delete(id);
      return result;
    }
    const deletedHostIds = this.state.hosts
      .filter((entry) => entry.ownerUserId === userId)
      .map((entry) => entry.id);
    const deletedSet = new Set(deletedHostIds);
    const leftHostIds = this.state.members
      .filter((entry) => entry.userId === userId && !deletedSet.has(entry.hostId))
      .map((entry) => entry.hostId);
    const touchedHostIds = [...new Set([...deletedHostIds, ...leftHostIds])];
    // 主电脑被删除的其他用户：清理后需要重算在线态，否则好友侧可能残留 online
    const affectedUserIds = new Set<string>();
    let changed = false;
    if (deletedSet.size > 0) {
      this.state.hosts = this.state.hosts.filter((entry) => !deletedSet.has(entry.id));
      this.state.members = this.state.members.filter((entry) => !deletedSet.has(entry.hostId));
      this.state.invites = this.state.invites.filter((entry) => !deletedSet.has(entry.hostId));
      for (const [uid, hid] of Object.entries(this.state.homes)) {
        if (!deletedSet.has(hid)) continue;
        if (uid !== userId) affectedUserIds.add(uid);
        delete this.state.homes[uid];
        changed = true;
      }
      changed = true;
    }
    const membersBefore = this.state.members.length;
    this.state.members = this.state.members.filter((entry) => entry.userId !== userId);
    if (this.state.members.length !== membersBefore) changed = true;
    for (const host of this.state.hosts) {
      if (host.desktopControlUserId === userId) {
        host.desktopControlUserId = host.ownerUserId;
        changed = true;
      }
    }
    if (this.state.homes[userId] !== undefined) {
      delete this.state.homes[userId];
      changed = true;
    }
    for (const id of deletedHostIds) this.hostTransport.delete(id);
    if (changed) await this.persist();
    return { deletedHostIds, touchedHostIds, affectedUserIds: [...affectedUserIds] };
  }
}
