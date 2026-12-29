/**
 * 好友关系、好友请求、拉黑、分组、备注与隐私设置。
 * 全部按全局 userId 存储，属于 Gateway 账号级数据。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import path from "node:path";
import type {
  FriendContactView,
  FriendGroupView,
  FriendInviteSummary,
  FriendInviteView,
  FriendPrivacyView,
  FriendRequestView,
  User,
  UserRole,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { GatewayAccounts } from "./accounts.ts";
import { SqliteDatabase } from "./storage/database.ts";
import { SqliteSocialStore } from "./storage/sqlite-social.ts";
import { JsonPersistQueue, loadJsonState, type GatewayLogger } from "./storage.ts";

interface FriendshipRecord {
  id: string;
  userA: string;
  userB: string;
  createdAt: number;
}

interface FriendRequestRecord {
  id: string;
  fromUserId: string;
  toUserId: string;
  status: "pending" | "accepted" | "rejected" | "cancelled";
  message?: string;
  createdAt: number;
  updatedAt: number;
}

interface BlockRecord {
  userId: string;
  blockedUserId: string;
  createdAt: number;
}

interface FriendGroupRecord {
  id: string;
  ownerUserId: string;
  name: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}

interface FriendContactRecord {
  ownerUserId: string;
  friendUserId: string;
  remark?: string;
  groupId?: string;
  pinned?: boolean;
  order?: number;
  updatedAt: number;
}

interface FriendInviteRecord {
  id: string;
  ownerUserId: string;
  tokenHash: string;
  createdAt: number;
  expiresAt: number;
  maxUses: number;
  usedCount: number;
  acceptedBy?: string[];
  revokedAt?: number;
}

interface SocialState {
  friendships: FriendshipRecord[];
  requests: FriendRequestRecord[];
  blocks: BlockRecord[];
  groups: FriendGroupRecord[];
  contacts: FriendContactRecord[];
  friendInvites: FriendInviteRecord[];
  privacy: Record<string, FriendPrivacyView>;
}

/** 在线状态查询（由 Gateway 在线状态层注入；独立测试/未注入时全部视为离线） */
export interface SocialPresenceProvider {
  isOnline(userId: string): boolean;
}

/** SocialStore 可选 SQLite 运行时配置；未提供 database 时保持 JSON 文件存储。 */
export interface SocialStoreOptions {
  database?: SqliteDatabase;
  logger?: GatewayLogger;
}

const DEFAULT_PRIVACY: FriendPrivacyView = {
  searchableByHandle: true,
  requestPolicy: "everyone",
  showOnline: true,
};

function pairKey(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export class SocialStore {
  private readonly file: string;
  private readonly accounts: GatewayAccounts;
  private readonly writer: JsonPersistQueue;
  private readonly logger?: GatewayLogger;
  private readonly sqlite?: SqliteSocialStore;
  private presence: SocialPresenceProvider = { isOnline: () => false };
  private state: SocialState = {
    friendships: [],
    requests: [],
    blocks: [],
    groups: [],
    contacts: [],
    friendInvites: [],
    privacy: {},
  };

  constructor(
    dataDir: string,
    accounts: GatewayAccounts,
    loggerOrOptions?: GatewayLogger | SocialStoreOptions | SqliteDatabase,
    maybeOptions: SocialStoreOptions | SqliteDatabase | GatewayLogger = {},
  ) {
    let logger: GatewayLogger | undefined;
    let options: SocialStoreOptions = {};
    const consume = (
      value: GatewayLogger | SocialStoreOptions | SqliteDatabase | undefined,
    ): void => {
      if (!value) return;
      if (typeof value === "function") {
        logger = value;
        return;
      }
      if (value instanceof SqliteDatabase) {
        options = { ...options, database: value };
        return;
      }
      if (typeof value === "object") {
        const { logger: optionLogger, ...rest } = value as SocialStoreOptions;
        if (typeof optionLogger === "function") logger = optionLogger;
        options = { ...options, ...rest };
      }
    };
    consume(loggerOrOptions);
    consume(maybeOptions);

    this.file = path.join(dataDir, "gateway-social.json");
    this.accounts = accounts;
    this.logger = logger;
    this.writer = new JsonPersistQueue(this.file, logger);
    if (options.database) {
      this.sqlite = new SqliteSocialStore(options.database, accounts);
    }
  }

  async load(): Promise<void> {
    if (this.sqlite) return this.sqlite.load();
    const loaded = await loadJsonState<Partial<SocialState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<SocialState>) : null),
      { logger: this.logger },
    );
    const raw = loaded.data;
    this.state = {
      friendships: Array.isArray(raw?.friendships) ? raw!.friendships : [],
      requests: Array.isArray(raw?.requests) ? raw!.requests : [],
      blocks: Array.isArray(raw?.blocks) ? raw!.blocks : [],
      groups: Array.isArray(raw?.groups) ? raw!.groups : [],
      contacts: Array.isArray(raw?.contacts) ? raw!.contacts : [],
      friendInvites: Array.isArray(raw?.friendInvites) ? raw!.friendInvites : [],
      privacy: raw?.privacy && typeof raw.privacy === "object" ? raw.privacy : {},
    };
  }

  private async persist(): Promise<void> {
    await this.writer.persist(this.state);
  }

  flush(): Promise<void> {
    if (this.sqlite) return this.sqlite.flush();
    return this.writer.flush();
  }

  /** 注入在线状态查询（Gateway 服务启动时接真实 presence，未注入时默认离线） */
  setPresenceProvider(provider: SocialPresenceProvider): void {
    if (this.sqlite) {
      this.sqlite.setPresenceProvider(provider);
      return;
    }
    this.presence = provider;
  }

  privacyOf(userId: string): FriendPrivacyView {
    if (this.sqlite) return this.sqlite.privacyOf(userId);
    return { ...DEFAULT_PRIVACY, ...(this.state.privacy[userId] ?? {}) };
  }

  async updatePrivacy(userId: string, patch: Partial<FriendPrivacyView>): Promise<FriendPrivacyView> {
    if (this.sqlite) return this.sqlite.updatePrivacy(userId, patch);
    const next: FriendPrivacyView = { ...this.privacyOf(userId) };
    if (typeof patch.searchableByHandle === "boolean") next.searchableByHandle = patch.searchableByHandle;
    if (typeof patch.showOnline === "boolean") next.showOnline = patch.showOnline;
    if (patch.requestPolicy !== undefined) {
      if (!["everyone", "link-only", "nobody"].includes(patch.requestPolicy)) {
        throw new HttpError(422, "INVALID_PRIVACY", "好友请求策略无效");
      }
      next.requestPolicy = patch.requestPolicy;
    }
    this.state.privacy[userId] = next;
    await this.persist();
    return next;
  }

  areFriends(a: string, b: string): boolean {
    if (this.sqlite) return this.sqlite.areFriends(a, b);
    const [x, y] = pairKey(a, b);
    return this.state.friendships.some((entry) => entry.userA === x && entry.userB === y);
  }

  hasBlocked(userId: string, blockedUserId: string): boolean {
    if (this.sqlite) return this.sqlite.hasBlocked(userId, blockedUserId);
    return this.state.blocks.some(
      (entry) => entry.userId === userId && entry.blockedUserId === blockedUserId,
    );
  }

  isBlockedBetween(a: string, b: string): boolean {
    if (this.sqlite) return this.sqlite.isBlockedBetween(a, b);
    return this.hasBlocked(a, b) || this.hasBlocked(b, a);
  }

  /** 按精确 handle 搜索用户；只返回满足对方隐私设置的用户 */
  searchByHandle(actorUserId: string, handle: string): User | null {
    if (this.sqlite) return this.sqlite.searchByHandle(actorUserId, handle);
    const needle = handle.trim().replace(/^@/, "").toLowerCase();
    if (!needle) return null;
    const target = this.accounts.users
      .list()
      .find((user) => user.name.toLowerCase() === needle);
    if (!target || target.id === actorUserId) return null;
    if (this.hasBlocked(target.id, actorUserId) || this.hasBlocked(actorUserId, target.id)) return null;
    if (!this.privacyOf(target.id).searchableByHandle) return null;
    return target;
  }

  private toRequestView(record: FriendRequestRecord): FriendRequestView {
    return {
      id: record.id,
      from: this.accounts.requireUserById(record.fromUserId),
      to: this.accounts.requireUserById(record.toUserId),
      status: record.status,
      ...(record.message ? { message: record.message } : {}),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  listRequests(userId: string): { incoming: FriendRequestView[]; outgoing: FriendRequestView[] } {
    if (this.sqlite) return this.sqlite.listRequests(userId);
    const map = (record: FriendRequestRecord) => this.toRequestView(record);
    return {
      incoming: this.state.requests
        .filter((entry) => entry.toUserId === userId && entry.status === "pending")
        .map(map)
        .sort((a, b) => b.createdAt - a.createdAt),
      outgoing: this.state.requests
        .filter((entry) => entry.fromUserId === userId && entry.status === "pending")
        .map(map)
        .sort((a, b) => b.createdAt - a.createdAt),
    };
  }

  async sendRequest(
    fromUserId: string,
    input: { userId?: string; handle?: string; message?: string },
  ): Promise<{ request: FriendRequestView; autoAccepted?: FriendContactView }> {
    if (this.sqlite) return this.sqlite.sendRequest(fromUserId, input);
    const from = this.accounts.requireUserById(fromUserId);
    let target: User | undefined;
    if (input.userId) {
      target = this.accounts.user(input.userId);
    } else if (input.handle) {
      target = this.searchByHandle(fromUserId, input.handle) ?? undefined;
      if (!target) {
        // 隐私关闭时也不能区分“不存在”和“不可搜索”，统一 404
        throw new HttpError(404, "USER_NOT_FOUND", "未找到可添加的用户");
      }
    }
    if (!target) throw new HttpError(404, "USER_NOT_FOUND", "未找到可添加的用户");
    if (target.id === from.id) throw new HttpError(422, "SELF_FRIEND", "不能添加自己为好友");

    if (this.isBlockedBetween(from.id, target.id)) {
      throw new HttpError(403, "BLOCKED", "无法向该用户发送好友请求");
    }
    if (this.areFriends(from.id, target.id)) {
      throw new HttpError(409, "ALREADY_FRIENDS", "已经是好友");
    }
    const reverse = this.state.requests.find(
      (entry) =>
        entry.status === "pending" && entry.fromUserId === target.id && entry.toUserId === from.id,
    );
    if (reverse) {
      // 对方已经发过请求：直接接受，避免双挂起
      const contact = await this.acceptRequest(from.id, reverse.id);
      return { request: this.toRequestView(reverse), autoAccepted: contact };
    }
    const existing = this.state.requests.find(
      (entry) =>
        entry.status === "pending" && entry.fromUserId === from.id && entry.toUserId === target.id,
    );
    if (existing) {
      throw new HttpError(409, "REQUEST_PENDING", "好友请求已发送，等待对方处理");
    }
    const targetPrivacy = this.privacyOf(target.id);
    if (targetPrivacy.requestPolicy === "nobody") {
      throw new HttpError(403, "FRIEND_REQUESTS_CLOSED", "对方暂不接收好友请求");
    }
    if (targetPrivacy.requestPolicy === "link-only") {
      throw new HttpError(403, "FRIEND_REQUESTS_CLOSED", "对方仅接受好友邀请链接");
    }
    const now = Date.now();
    const message = input.message?.trim().slice(0, 200);
    const record: FriendRequestRecord = {
      id: randomUUID(),
      fromUserId: from.id,
      toUserId: target.id,
      status: "pending",
      ...(message ? { message } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.state.requests.push(record);
    await this.persist();
    return { request: this.toRequestView(record) };
  }

  async acceptRequest(userId: string, requestId: string): Promise<FriendContactView> {
    if (this.sqlite) return this.sqlite.acceptRequest(userId, requestId);
    const record = this.state.requests.find((entry) => entry.id === requestId);
    if (!record) throw new HttpError(404, "REQUEST_NOT_FOUND", "好友请求不存在");
    if (record.toUserId !== userId) throw new HttpError(403, "FORBIDDEN", "只能处理发给自己的好友请求");
    if (record.status !== "pending") throw new HttpError(409, "REQUEST_CLOSED", "好友请求已处理");
    if (this.isBlockedBetween(record.fromUserId, record.toUserId)) {
      throw new HttpError(403, "BLOCKED", "无法接受该好友请求");
    }
    const now = Date.now();
    record.status = "accepted";
    record.updatedAt = now;
    const [userA, userB] = pairKey(record.fromUserId, record.toUserId);
    if (!this.areFriends(userA, userB)) {
      this.state.friendships.push({ id: randomUUID(), userA, userB, createdAt: now });
    }
    // 清理同一对用户的其它 pending 请求
    for (const entry of this.state.requests) {
      if (entry.status !== "pending") continue;
      const [a, b] = pairKey(entry.fromUserId, entry.toUserId);
      if (a === userA && b === userB) {
        entry.status = "cancelled";
        entry.updatedAt = now;
      }
    }
    await this.persist();
    return this.friendView(userId, record.fromUserId);
  }

  async rejectRequest(userId: string, requestId: string): Promise<FriendRequestView> {
    if (this.sqlite) return this.sqlite.rejectRequest(userId, requestId);
    const record = this.state.requests.find((entry) => entry.id === requestId);
    if (!record) throw new HttpError(404, "REQUEST_NOT_FOUND", "好友请求不存在");
    if (record.toUserId !== userId) throw new HttpError(403, "FORBIDDEN", "只能处理发给自己的好友请求");
    if (record.status !== "pending") throw new HttpError(409, "REQUEST_CLOSED", "好友请求已处理");
    record.status = "rejected";
    record.updatedAt = Date.now();
    await this.persist();
    return this.toRequestView(record);
  }

  async cancelRequest(userId: string, requestId: string): Promise<FriendRequestView> {
    if (this.sqlite) return this.sqlite.cancelRequest(userId, requestId);
    const record = this.state.requests.find((entry) => entry.id === requestId);
    if (!record) throw new HttpError(404, "REQUEST_NOT_FOUND", "好友请求不存在");
    if (record.fromUserId !== userId) throw new HttpError(403, "FORBIDDEN", "只能撤回自己的好友请求");
    if (record.status !== "pending") throw new HttpError(409, "REQUEST_CLOSED", "好友请求已处理");
    record.status = "cancelled";
    record.updatedAt = Date.now();
    await this.persist();
    return this.toRequestView(record);
  }

  private contactRecord(ownerUserId: string, friendUserId: string): FriendContactRecord | undefined {
    return this.state.contacts.find(
      (entry) => entry.ownerUserId === ownerUserId && entry.friendUserId === friendUserId,
    );
  }

  private friendView(userId: string, friendUserId: string): FriendContactView {
    const friend = this.accounts.requireUserById(friendUserId);
    const friendship = this.state.friendships.find((entry) => {
      const [a, b] = pairKey(userId, friendUserId);
      return entry.userA === a && entry.userB === b;
    });
    const pref = this.contactRecord(userId, friendUserId);
    return {
      user: friend,
      friendSince: friendship?.createdAt ?? Date.now(),
      ...(pref?.remark ? { remark: pref.remark } : {}),
      ...(pref?.groupId ? { groupId: pref.groupId } : {}),
      ...(pref?.pinned ? { pinned: true } : {}),
      ...(typeof pref?.order === "number" ? { order: pref.order } : {}),
      // 仅当对方允许展示在线状态时才暴露真实在线态；隐藏时恒为 false
      online: this.privacyOf(friendUserId).showOnline && this.presence.isOnline(friendUserId),
    };
  }

  /** 某用户当前好友的 userId 列表（在线状态变更时用于定向推送） */
  friendUserIds(userId: string): string[] {
    if (this.sqlite) return this.sqlite.friendUserIds(userId);
    const ids: string[] = [];
    for (const entry of this.state.friendships) {
      if (entry.userA === userId) ids.push(entry.userB);
      else if (entry.userB === userId) ids.push(entry.userA);
    }
    return ids.filter((id) => this.accounts.user(id) !== undefined);
  }

  listFriends(userId: string): FriendContactView[] {
    if (this.sqlite) return this.sqlite.listFriends(userId);
    return this.friendUserIds(userId)
      .map((id) => this.friendView(userId, id))
      .sort((a, b) => {
        if (a.pinned && !b.pinned) return -1;
        if (!a.pinned && b.pinned) return 1;
        const ao = a.order ?? Number.POSITIVE_INFINITY;
        const bo = b.order ?? Number.POSITIVE_INFINITY;
        if (ao !== bo) return ao - bo;
        return (a.remark ?? a.user.name).localeCompare(b.remark ?? b.user.name, "zh-CN");
      });
  }

  async removeFriend(userId: string, friendUserId: string): Promise<void> {
    if (this.sqlite) return this.sqlite.removeFriend(userId, friendUserId);
    const [a, b] = pairKey(userId, friendUserId);
    const before = this.state.friendships.length;
    this.state.friendships = this.state.friendships.filter(
      (entry) => !(entry.userA === a && entry.userB === b),
    );
    if (this.state.friendships.length === before) {
      throw new HttpError(404, "NOT_FRIENDS", "对方不是你的好友");
    }
    this.state.contacts = this.state.contacts.filter(
      (entry) =>
        !(
          (entry.ownerUserId === userId && entry.friendUserId === friendUserId) ||
          (entry.ownerUserId === friendUserId && entry.friendUserId === userId)
        ),
    );
    await this.persist();
  }

  async blockUser(userId: string, targetUserId: string): Promise<void> {
    if (this.sqlite) return this.sqlite.blockUser(userId, targetUserId);
    if (userId === targetUserId) throw new HttpError(422, "SELF_BLOCK", "不能拉黑自己");
    this.accounts.requireUserById(targetUserId);
    if (!this.hasBlocked(userId, targetUserId)) {
      this.state.blocks.push({ userId, blockedUserId: targetUserId, createdAt: Date.now() });
    }
    // 拉黑同时解除好友关系与待处理请求
    const [a, b] = pairKey(userId, targetUserId);
    this.state.friendships = this.state.friendships.filter(
      (entry) => !(entry.userA === a && entry.userB === b),
    );
    for (const request of this.state.requests) {
      if (request.status !== "pending") continue;
      const [x, y] = pairKey(request.fromUserId, request.toUserId);
      if (x === a && y === b) {
        request.status = "cancelled";
        request.updatedAt = Date.now();
      }
    }
    this.state.contacts = this.state.contacts.filter(
      (entry) =>
        !(
          (entry.ownerUserId === userId && entry.friendUserId === targetUserId) ||
          (entry.ownerUserId === targetUserId && entry.friendUserId === userId)
        ),
    );
    await this.persist();
  }

  async unblockUser(userId: string, targetUserId: string): Promise<void> {
    if (this.sqlite) return this.sqlite.unblockUser(userId, targetUserId);
    this.state.blocks = this.state.blocks.filter(
      (entry) => !(entry.userId === userId && entry.blockedUserId === targetUserId),
    );
    await this.persist();
  }

  listBlocks(userId: string): User[] {
    if (this.sqlite) return this.sqlite.listBlocks(userId);
    return this.state.blocks
      .filter((entry) => entry.userId === userId)
      .map((entry) => this.accounts.user(entry.blockedUserId))
      .filter((user): user is User => Boolean(user));
  }

  listGroups(userId: string): FriendGroupView[] {
    if (this.sqlite) return this.sqlite.listGroups(userId);
    return this.state.groups
      .filter((group) => group.ownerUserId === userId)
      .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt)
      .map((group) => ({
        id: group.id,
        name: group.name,
        order: group.order,
        createdAt: group.createdAt,
        updatedAt: group.updatedAt,
      }));
  }

  private validateGroupName(userId: string, name: string, exceptId?: string): string {
    const value = name.trim();
    if (!value) throw new HttpError(422, "EMPTY_GROUP_NAME", "分组名不能为空");
    if (value.length > 24) throw new HttpError(422, "GROUP_NAME_TOO_LONG", "分组名不能超过 24 个字符");
    const duplicate = this.state.groups.some(
      (group) =>
        group.ownerUserId === userId &&
        group.id !== exceptId &&
        group.name.toLowerCase() === value.toLowerCase(),
    );
    if (duplicate) throw new HttpError(409, "GROUP_EXISTS", "已有同名分组");
    return value;
  }

  async createGroup(userId: string, name: string): Promise<FriendGroupView> {
    if (this.sqlite) return this.sqlite.createGroup(userId, name);
    const value = this.validateGroupName(userId, name);
    const now = Date.now();
    const maxOrder = this.state.groups
      .filter((group) => group.ownerUserId === userId)
      .reduce((max, group) => Math.max(max, group.order), -1);
    const record: FriendGroupRecord = {
      id: randomUUID(),
      ownerUserId: userId,
      name: value,
      order: maxOrder + 1,
      createdAt: now,
      updatedAt: now,
    };
    this.state.groups.push(record);
    await this.persist();
    return {
      id: record.id,
      name: record.name,
      order: record.order,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private ownGroup(userId: string, groupId: string): FriendGroupRecord {
    const group = this.state.groups.find((entry) => entry.id === groupId && entry.ownerUserId === userId);
    if (!group) throw new HttpError(404, "GROUP_NOT_FOUND", "分组不存在");
    return group;
  }

  async renameGroup(userId: string, groupId: string, name: string): Promise<FriendGroupView> {
    if (this.sqlite) return this.sqlite.renameGroup(userId, groupId, name);
    const group = this.ownGroup(userId, groupId);
    const next = this.validateGroupName(userId, name, groupId);
    group.name = next;
    group.updatedAt = Date.now();
    await this.persist();
    return {
      id: group.id,
      name: group.name,
      order: group.order,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
    };
  }

  async deleteGroup(userId: string, groupId: string): Promise<void> {
    if (this.sqlite) return this.sqlite.deleteGroup(userId, groupId);
    this.ownGroup(userId, groupId);
    this.state.groups = this.state.groups.filter((entry) => entry.id !== groupId);
    // 分组里的好友回到“未分组”
    for (const contact of this.state.contacts) {
      if (contact.ownerUserId === userId && contact.groupId === groupId) {
        delete contact.groupId;
        contact.updatedAt = Date.now();
      }
    }
    await this.persist();
  }

  async reorderGroups(userId: string, groupIds: string[]): Promise<FriendGroupView[]> {
    if (this.sqlite) return this.sqlite.reorderGroups(userId, groupIds);
    const own = this.state.groups.filter((group) => group.ownerUserId === userId);
    const ownIds = new Set(own.map((group) => group.id));
    if (groupIds.length !== own.length || groupIds.some((id) => !ownIds.has(id))) {
      throw new HttpError(422, "INVALID_GROUP_ORDER", "分组顺序不完整");
    }
    const now = Date.now();
    for (const [index, id] of groupIds.entries()) {
      const group = own.find((entry) => entry.id === id)!;
      group.order = index;
      group.updatedAt = now;
    }
    await this.persist();
    return this.listGroups(userId);
  }

  async updateContact(
    userId: string,
    friendUserId: string,
    input: {
      remark?: string | null;
      groupId?: string | null;
      pinned?: boolean;
      order?: number | null;
    },
  ): Promise<FriendContactView> {
    if (this.sqlite) return this.sqlite.updateContact(userId, friendUserId, input);
    if (!this.areFriends(userId, friendUserId)) {
      throw new HttpError(404, "NOT_FRIENDS", "对方不是你的好友");
    }
    if (input.groupId) this.ownGroup(userId, input.groupId);
    let record = this.contactRecord(userId, friendUserId);
    if (!record) {
      record = { ownerUserId: userId, friendUserId, updatedAt: Date.now() };
      this.state.contacts.push(record);
    }
    if (input.remark !== undefined) {
      const remark = input.remark?.trim().slice(0, 32);
      if (remark) record.remark = remark;
      else delete record.remark;
    }
    if (input.groupId !== undefined) {
      if (input.groupId) record.groupId = input.groupId;
      else delete record.groupId;
    }
    if (typeof input.pinned === "boolean") {
      if (input.pinned) record.pinned = true;
      else delete record.pinned;
    }
    if (input.order !== undefined) {
      if (typeof input.order === "number" && Number.isFinite(input.order)) record.order = input.order;
      else delete record.order;
    }
    record.updatedAt = Date.now();
    await this.persist();
    return this.friendView(userId, friendUserId);
  }

  /** 创建好友邀请链接（仅 token 本次返回，服务端只保存哈希） */
  async createFriendInvite(
    userId: string,
    input: { expiresInMs?: number; maxUses?: number } = {},
  ): Promise<FriendInviteView> {
    if (this.sqlite) return this.sqlite.createFriendInvite(userId, input);
    this.accounts.requireUserById(userId);
    const now = Date.now();
    // 清理过期/撤销超过 7 天的邀请，避免状态文件无限增长
    const retentionMs = 7 * 24 * 60 * 60 * 1000;
    this.state.friendInvites = this.state.friendInvites.filter((entry) => {
      if (entry.expiresAt <= now - retentionMs) return false;
      if (entry.revokedAt !== undefined && entry.revokedAt <= now - retentionMs) return false;
      return true;
    });
    const activeInvites = this.state.friendInvites.filter(
      (entry) =>
        entry.ownerUserId === userId &&
        entry.revokedAt === undefined &&
        entry.expiresAt > now &&
        entry.usedCount < entry.maxUses,
    ).length;
    if (activeInvites >= 50) {
      throw new HttpError(409, "TOO_MANY_INVITES", "进行中的好友邀请过多，请先撤销部分邀请");
    }
    const ttl = Math.max(5 * 60_000, Math.min(input.expiresInMs ?? 7 * 24 * 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000));
    const maxUsesRaw = input.maxUses ?? 20;
    const maxUses = Number.isFinite(maxUsesRaw) ? Math.max(1, Math.min(Math.floor(maxUsesRaw), 100)) : 20;
    const token = randomBytes(24).toString("hex");
    const record: FriendInviteRecord = {
      id: "finv-" + randomUUID(),
      ownerUserId: userId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
      createdAt: now,
      expiresAt: now + ttl,
      maxUses,
      usedCount: 0,
    };
    this.state.friendInvites.push(record);
    await this.persist();
    return {
      id: record.id,
      token,
      expiresAt: record.expiresAt,
      maxUses: record.maxUses,
      createdAt: record.createdAt,
    };
  }

  private friendInviteSummary(record: FriendInviteRecord): FriendInviteSummary {
    const now = Date.now();
    const status: FriendInviteSummary["status"] = record.revokedAt
      ? "revoked"
      : record.usedCount >= record.maxUses
        ? "used"
        : record.expiresAt <= now
          ? "expired"
          : "pending";
    return {
      id: record.id,
      createdBy: record.ownerUserId,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      maxUses: record.maxUses,
      usedCount: record.usedCount,
      status,
      ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
    };
  }

  listFriendInvites(userId: string): FriendInviteSummary[] {
    if (this.sqlite) return this.sqlite.listFriendInvites(userId);
    return this.state.friendInvites
      .filter((entry) => entry.ownerUserId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((entry) => this.friendInviteSummary(entry));
  }

  async revokeFriendInvite(userId: string, inviteId: string): Promise<FriendInviteSummary> {
    if (this.sqlite) return this.sqlite.revokeFriendInvite(userId, inviteId);
    const invite = this.state.friendInvites.find(
      (entry) => entry.id === inviteId && entry.ownerUserId === userId,
    );
    if (!invite) throw new HttpError(404, "INVITE_NOT_FOUND", "好友邀请不存在");
    if (invite.revokedAt) throw new HttpError(409, "INVITE_REVOKED", "邀请已撤销");
    if (invite.usedCount >= invite.maxUses) throw new HttpError(409, "INVITE_USED", "邀请已用完，无法撤销");
    if (invite.expiresAt <= Date.now()) throw new HttpError(409, "INVITE_EXPIRED", "邀请已过期");
    invite.revokedAt = Date.now();
    await this.persist();
    return this.friendInviteSummary(invite);
  }

  /** 接受好友邀请链接：绕过 requestPolicy=link-only 的直接请求限制，但仍受拉黑与 nobody 限制 */
  async acceptFriendInvite(userId: string, token: string): Promise<FriendContactView> {
    if (this.sqlite) return this.sqlite.acceptFriendInvite(userId, token);
    const value = token.trim();
    if (!value || value.length > 256) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请链接无效");
    const tokenHash = createHash("sha256").update(value).digest("hex");
    const invite = this.state.friendInvites.find((entry) => entry.tokenHash === tokenHash);
    if (!invite) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请链接无效");
    if (invite.revokedAt) throw new HttpError(409, "INVITE_REVOKED", "邀请已撤销");
    if (invite.expiresAt <= Date.now()) throw new HttpError(410, "INVITE_EXPIRED", "邀请已过期");
    const owner = this.accounts.requireUserById(invite.ownerUserId);
    if (owner.id === userId) throw new HttpError(422, "SELF_FRIEND", "不能添加自己为好友");
    if (this.isBlockedBetween(userId, owner.id)) {
      throw new HttpError(403, "BLOCKED", "无法添加该用户为好友");
    }
    if (this.privacyOf(owner.id).requestPolicy === "nobody") {
      throw new HttpError(403, "FRIEND_REQUESTS_CLOSED", "对方暂不接收好友请求");
    }
    if (this.areFriends(userId, owner.id)) {
      return this.friendView(userId, owner.id);
    }
    invite.acceptedBy = invite.acceptedBy ?? [];
    if (!invite.acceptedBy.includes(userId)) {
      if (invite.usedCount >= invite.maxUses) {
        throw new HttpError(409, "INVITE_USED", "邀请链接已用完");
      }
      invite.acceptedBy.push(userId);
      invite.usedCount += 1;
    }
    const now = Date.now();
    const [userA, userB] = pairKey(userId, owner.id);
    if (!this.areFriends(userA, userB)) {
      this.state.friendships.push({ id: randomUUID(), userA, userB, createdAt: now });
    }
    for (const entry of this.state.requests) {
      if (entry.status !== "pending") continue;
      const [a, b] = pairKey(entry.fromUserId, entry.toUserId);
      if (a === userA && b === userB) {
        entry.status = "accepted";
        entry.updatedAt = now;
      }
    }
    await this.persist();
    return this.friendView(userId, owner.id);
  }

  /** 删除用户时清理所有社交关系（账号删除调用） */
  async cleanupUser(userId: string): Promise<void> {
    if (this.sqlite) return this.sqlite.cleanupUser(userId);
    this.state.friendships = this.state.friendships.filter(
      (entry) => entry.userA !== userId && entry.userB !== userId,
    );
    this.state.requests = this.state.requests.filter(
      (entry) => entry.fromUserId !== userId && entry.toUserId !== userId,
    );
    this.state.blocks = this.state.blocks.filter(
      (entry) => entry.userId !== userId && entry.blockedUserId !== userId,
    );
    this.state.groups = this.state.groups.filter((entry) => entry.ownerUserId !== userId);
    this.state.contacts = this.state.contacts.filter(
      (entry) => entry.ownerUserId !== userId && entry.friendUserId !== userId,
    );
    this.state.friendInvites = this.state.friendInvites
      .filter((entry) => entry.ownerUserId !== userId)
      .map((entry) => ({
        ...entry,
        ...(entry.acceptedBy ? { acceptedBy: entry.acceptedBy.filter((id) => id !== userId) } : {}),
      }));
    delete this.state.privacy[userId];
    await this.persist();
  }
}

export type { UserRole };
