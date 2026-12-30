/**
 * Gateway 共享群聊（多人 + 各自主人邀请自己的 Bot）。
 * Gateway 只保存房间/成员/邀请/文字时间线/回合状态；Bot 在主人主电脑的 Host 上执行，经 host 通道取任务并回传结果。
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  GatewayEvent,
  SharedBotCapability,
  SharedBotRespondTo,
  SharedRoomApprovalView,
  SharedRoomAttachmentView,
  SharedRoomCreateInput,
  SharedRoomHostTurnReport,
  SharedRoomInviteView,
  SharedRoomMemberView,
  SharedRoomPostView,
  SharedRoomReactionView,
  SharedRoomReplyMode,
  SharedRoomSearchHit,
  SharedRoomSummary,
  SharedRoomTimelineView,
  SharedRoomTurnJob,
  SharedRoomTurnStatus,
  SharedRoomTurnView,
  SharedRoomView,
  SharedRoomUpdateInput,
  SharedMyBotOption,
  User,
} from "@hl/contracts";
import { HttpError } from "@hl/contracts";
import type { GatewayPushPayload } from "./push.ts";
import { SqliteDatabase } from "./storage/database.ts";
import { SqliteRoomsStore } from "./storage/sqlite-rooms.ts";

export interface SharedRoomDeps {
  dataDir: string;
  /** 可选：提供后使用 SQLite 运行时存储；未提供时保持 JSON 文件存储。 */
  database?: SqliteDatabase;
  accounts: { requireUserById(id: string): User };
  social: { areFriends(a: string, b: string): boolean; isBlockedBetween(a: string, b: string): boolean };
  hosts: { homeHostId(userId: string): string | undefined; verifyHostSecret(hostId: string, secret: string): { id: string; ownerUserId: string } };
  events: {
    publish(userId: string, event: GatewayEvent): void;
    publishMany(userIds: Iterable<string>, event: GatewayEvent): void;
    /** 当前用户 SSE 订阅数；用于仅在离线/未打开页面时发送 Web Push */
    subscriberCount?(userId: string): number;
  };
  hostEvents: { publish(hostId: string, event: import("@hl/contracts").GatewayHostEvent): void };
  /** 离线 Web Push（共享群聊消息/提及/邀请/审批/回复） */
  push?: { notifyUsers(userIds: readonly string[], payload: GatewayPushPayload): Promise<{ sent: number; failed: number }> };
  isUserOnline(userId: string): boolean;
  isHostOnline(hostId: string): boolean;
  /** 该用户主电脑上当前在线的 Bot（来自 Host 心跳；只允许主人自己的 Bot 入群） */
  myBots(userId: string): Array<SharedMyBotOption & { homeHostId: string }>;
  logger?: (event: Record<string, unknown>) => void;
}

export interface SharedRoomStoreOptions {
  database?: SqliteDatabase;
  /** 内部持久化后端（由 SqliteRoomsStore 注入），外部调用方不需要设置。 */
  persistence?: SharedRoomPersistence;
}

export interface SharedRoomState {
  rooms: RoomRecord[];
  invites: InviteRecord[];
}

export interface SharedRoomApprovalSnapshot {
  view: SharedRoomApprovalView;
  hostId: string;
  ownerUserId: string;
}

export interface SharedRoomPersistence {
  load(): SharedRoomState | Promise<SharedRoomState>;
  save(state: SharedRoomState, approvals: SharedRoomApprovalSnapshot[]): void | Promise<void>;
}

export type UserMember = {
  id: string;
  kind: "user";
  userId: string;
  nickname: string;
  role: "owner" | "member";
  joinedSeq: number;
  joinedAt: number;
  state: "active" | "left" | "removed";
};

export type BotMember = {
  id: string;
  kind: "bot";
  botId: string;
  botName: string;
  ownerUserId: string;
  homeHostId: string;
  nickname: string;
  sessionId: string;
  joinedSeq: number;
  joinedAt: number;
  respondTo: SharedBotRespondTo;
  allowBotHandoff: boolean;
  capabilityProfile: SharedBotCapability;
  state: "active" | "removed";
};

export type MemberRecord = UserMember | BotMember;

export type TurnRecord = {
  id: string;
  postId: string;
  botMemberId: string;
  botId: string;
  ownerUserId: string;
  homeHostId: string;
  sessionId: string;
  nickname: string;
  trigger: SharedRoomTurnView["trigger"];
  status: SharedRoomTurnStatus;
  text: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  errorMessage?: string;
  skipReason?: "offline" | "owner_left" | "not_allowed";
  parentTurnId?: string;
  attempt: number;
  replySeq?: number;
  handoffStopped?: boolean;
};

export type PostRecord = {
  id: string;
  clientPostId: string;
  seq: number;
  authorUserId: string;
  text: string;
  createdAt: number;
  turns: TurnRecord[];
  autoWoken: string[];
  autoUsed: number;
  attachments?: SharedRoomAttachmentView[];
  replyToPostId?: string;
  editedAt?: number;
  deletedAt?: number;
  deletedByUserId?: string;
  /** emoji → 点过该表情回应的用户 id 列表 */
  reactions?: Record<string, string[]>;
};

export type NoticeRecord = { id: string; seq: number; text: string; createdAt: number };

export type InviteRecord = {
  id: string;
  kind: SharedRoomInviteView["kind"];
  roomId: string;
  inviterUserId: string;
  targetUserId: string;
  note?: string;
  status: SharedRoomInviteView["status"];
  createdAt: number;
  expiresAt: number;
  askBot?: boolean;
};

export type RoomRecord = {
  id: string;
  name: string;
  ownerUserId: string;
  revision: number;
  members: MemberRecord[];
  replyMode: SharedRoomReplyMode;
  autoHandoff: { enabled: boolean; maxAutoTurns: number };
  createdAt: number;
  updatedAt: number;
  lastSeq: number;
  posts: PostRecord[];
  notices: NoticeRecord[];
  reads: Record<string, number>;
};

type PendingApproval = {
  view: SharedRoomApprovalView;
  resolve: (approved: boolean) => void;
  timer: NodeJS.Timeout;
  hostId: string;
  ownerUserId: string;
};

const INVITE_TTL_MS = 7 * 24 * 3600_000;
const APPROVAL_TTL_MS = 120_000;
const MAX_USERS = 30;
const MAX_BOTS = 32;

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function normalizeAttachment(raw: unknown): SharedRoomAttachmentView | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  const mime = typeof entry.mime === "string" ? entry.mime.trim().toLowerCase() : "";
  if (!id || !name || !mime) return null;
  const size = typeof entry.size === "number" && Number.isFinite(entry.size) && entry.size >= 0 ? Math.round(entry.size) : 0;
  const kind = entry.kind === "image" || entry.kind === "video" ? entry.kind : "file";
  const width = typeof entry.width === "number" && Number.isFinite(entry.width) && entry.width > 0 ? Math.round(entry.width) : undefined;
  const height = typeof entry.height === "number" && Number.isFinite(entry.height) && entry.height > 0 ? Math.round(entry.height) : undefined;
  const durationMs =
    typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs > 0
      ? Math.round(entry.durationMs)
      : undefined;
  return {
    id,
    name: clip(name, 120),
    mime: clip(mime, 100),
    size,
    kind,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function searchSnippet(text: string, queryLower: string): string {
  const plain = text.replace(/\s+/g, " ").trim();
  const index = plain.toLowerCase().indexOf(queryLower);
  if (index < 0) return clip(plain, 120);
  const start = Math.max(0, index - 32);
  const end = Math.min(plain.length, index + queryLower.length + 64);
  return `${start > 0 ? "…" : ""}${plain.slice(start, end)}${end < plain.length ? "…" : ""}`;
}

function parseMentionTokens(text: string, nicknames: Array<{ nickname: string; kind: "user" | "bot"; id: string }>): { all: boolean; ids: string[] } {
  const ids: string[] = [];
  let all = false;
  const sorted = [...nicknames].sort((a, b) => b.nickname.length - a.nickname.length);
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "@") continue;
    const prev = i > 0 ? text[i - 1]! : "";
    if (/[A-Za-z0-9._%+-]/.test(prev)) continue;
    const rest = text.slice(i + 1);
    if (/^(所有人|everyone|all)(?![A-Za-z0-9_])/i.test(rest)) {
      all = true;
      continue;
    }
    for (const entry of sorted) {
      if (!rest.toLowerCase().startsWith(entry.nickname.toLowerCase())) continue;
      const after = rest[entry.nickname.length];
      if (after && /[A-Za-z0-9_]/.test(after)) continue;
      if (!ids.includes(entry.id)) ids.push(entry.id);
      i += entry.nickname.length;
      break;
    }
  }
  return { all, ids };
}

export class SharedRoomStore {
  private readonly deps: SharedRoomDeps;
  private state: SharedRoomState = { rooms: [], invites: [] };
  private readonly file: string;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly stoppedTurns = new Set<string>();
  private readonly persistence?: SharedRoomPersistence;
  private readonly sqlite?: SqliteRoomsStore;

  constructor(
    deps: SharedRoomDeps,
    optionsOrDatabase?: SharedRoomStoreOptions | SqliteDatabase,
    maybeOptions?: SharedRoomStoreOptions | SqliteDatabase,
  ) {
    this.deps = deps;
    this.file = path.join(deps.dataDir, "gateway-rooms.json");
    let options: SharedRoomStoreOptions = {};
    const consume = (value: SharedRoomStoreOptions | SqliteDatabase | undefined): void => {
      if (!value) return;
      if (value instanceof SqliteDatabase) {
        options = { ...options, database: value };
        return;
      }
      if (typeof value === "object") options = { ...options, ...value };
    };
    consume(optionsOrDatabase);
    consume(maybeOptions);
    const database = options.database ?? deps.database;
    if (options.persistence) {
      this.persistence = options.persistence;
    } else if (database) {
      const { database: _ignoredDatabase, ...cleanDeps } = deps;
      this.sqlite = new SqliteRoomsStore(database, cleanDeps);
    }
  }

  async load(): Promise<void> {
    if (this.sqlite) {
      await this.sqlite.load();
      return;
    }
    if (this.persistence) {
      const loaded = await this.persistence.load();
      this.state = {
        rooms: Array.isArray(loaded?.rooms) ? loaded.rooms : [],
        invites: Array.isArray(loaded?.invites) ? loaded.invites : [],
      };
      return;
    }
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as { rooms?: RoomRecord[]; invites?: InviteRecord[] };
      this.state = { rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [], invites: Array.isArray(parsed.invites) ? parsed.invites : [] };
    } catch {
      this.state = { rooms: [], invites: [] };
    }
  }

  /** SQLite 运行时在构造期间同步装载持久化状态；JSON 路径不使用。 */
  loadSyncFromPersistence(): void {
    if (!this.persistence) throw new Error("SharedRoomStore has no synchronous persistence backend");
    const loaded = this.persistence.load();
    if (loaded && typeof (loaded as PromiseLike<unknown>).then === "function") {
      throw new Error("SharedRoomStore persistence load must be synchronous");
    }
    const state = loaded as SharedRoomState;
    this.state = {
      rooms: Array.isArray(state?.rooms) ? state.rooms : [],
      invites: Array.isArray(state?.invites) ? state.invites : [],
    };
  }

  private persist(): Promise<void> {
    if (this.persistence) {
      const approvals: SharedRoomApprovalSnapshot[] = [...this.pendingApprovals.values()].map((entry) => ({
        view: entry.view,
        hostId: entry.hostId,
        ownerUserId: entry.ownerUserId,
      }));
      const result = this.persistence.save(this.state, approvals);
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        const chained = Promise.resolve(result);
        this.writeChain = this.writeChain.catch(() => undefined).then(() => chained);
        return this.writeChain;
      }
      return Promise.resolve();
    }
    const data = JSON.stringify(this.state);
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        const { writeFile, mkdir } = await import("node:fs/promises");
        await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        await writeFile(this.file, data, { mode: 0o600 });
      });
    return this.writeChain;
  }

  private userName(userId: string): string {
    try {
      const user = this.deps.accounts.requireUserById(userId);
      return user.name || (user as unknown as { username?: string }).username || userId;
    } catch {
      return userId;
    }
  }

  private room(roomId: string): RoomRecord {
    const room = this.state.rooms.find((entry) => entry.id === roomId);
    if (!room) throw new HttpError(404, "ROOM_NOT_FOUND", "群聊不存在");
    return room;
  }

  private activeUser(room: RoomRecord, userId: string): UserMember | undefined {
    return room.members.find((m): m is UserMember => m.kind === "user" && m.userId === userId && m.state === "active");
  }

  private requireUserMember(roomId: string, userId: string): { room: RoomRecord; member: UserMember } {
    const room = this.room(roomId);
    const member = this.activeUser(room, userId);
    if (!member) throw new HttpError(403, "NOT_ROOM_MEMBER", "你不是该群聊成员");
    return { room, member };
  }

  private botOnline(member: BotMember, room: RoomRecord): boolean {
    if (member.state !== "active") return false;
    const owner = this.activeUser(room, member.ownerUserId);
    if (!owner) return false;
    return this.deps.isHostOnline(member.homeHostId);
  }

  private requireOwner(roomId: string, userId: string): RoomRecord {
    const { room } = this.requireUserMember(roomId, userId);
    if (room.ownerUserId !== userId) throw new HttpError(403, "NOT_ROOM_OWNER", "只有群主可以执行此操作");
    return room;
  }

  // ── 视图 ────────────────────────────────────────────────────────────────

  private turnView(room: RoomRecord, turn: TurnRecord, viewerId: string): SharedRoomTurnView {
    const botMember = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === turn.botMemberId);
    const owner = botMember ? this.userName(botMember.ownerUserId) : this.userName(turn.ownerUserId);
    const isMine = turn.ownerUserId === viewerId;
    const viewerIsOwner = room.ownerUserId === viewerId;
    const approvalPending = [...this.pendingApprovals.values()].some((entry) => entry.view.turnId === turn.id);
    const canStop = (approvalPending || turn.status === "queued" || turn.status === "running") && (viewerIsOwner || isMine);
    const canRetry = isMine && (turn.status === "failed" || turn.status === "interrupted" || turn.status === "stopped" || turn.status === "skipped");
    return {
      id: turn.id,
      postId: turn.postId,
      botMemberId: turn.botMemberId,
      botId: turn.botId,
      botName: botMember?.botName ?? turn.botId,
      ownerUserId: turn.ownerUserId,
      ownerName: owner,
      nickname: turn.nickname,
      isMine,
      trigger: turn.trigger,
      status: approvalPending ? "waiting_approval" : turn.status,
      text: turn.text,
      createdAt: turn.createdAt,
      ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
      ...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {}),
      // 错误细节只给 Bot 主人；其他成员只看到“等待主人处理/重试”等状态
      ...(turn.errorMessage && isMine ? { errorMessage: turn.errorMessage } : {}),
      ...(turn.skipReason ? { skipReason: turn.skipReason } : {}),
      ...(approvalPending && !isMine ? { approvalWaitingForOwner: true } : {}),
      ...(approvalPending && isMine ? { approvalWaitingForOwner: false } : {}),
      ...(canStop ? { canStop: true } : {}),
      ...(canRetry ? { canRetry: true } : {}),
      ...(turn.handoffStopped ? { handoffStopped: true } : {}),
    };
  }

  private postView(room: RoomRecord, post: PostRecord, viewerId: string): SharedRoomPostView {
    const deleted = post.deletedAt !== undefined;
    const replyTarget = post.replyToPostId ? room.posts.find((entry) => entry.id === post.replyToPostId) : undefined;
    const replyTo = replyTarget
      ? {
          id: replyTarget.id,
          seq: replyTarget.seq,
          authorName: this.userName(replyTarget.authorUserId),
          text: replyTarget.deletedAt !== undefined ? "消息已撤回" : clip(replyTarget.text, 160),
          ...(replyTarget.deletedAt !== undefined ? { deleted: true } : {}),
        }
      : undefined;
    const reactions: SharedRoomReactionView[] = [];
    if (!deleted && post.reactions) {
      for (const [emoji, ids] of Object.entries(post.reactions)) {
        if (!ids || ids.length === 0) continue;
        reactions.push({
          emoji,
          userIds: [...ids],
          names: ids.map((id) => this.userName(id)),
          mine: ids.includes(viewerId),
        });
      }
    }
    const canEdit = !deleted && post.authorUserId === viewerId;
    const canDelete = !deleted && (post.authorUserId === viewerId || room.ownerUserId === viewerId);
    return {
      id: post.id,
      seq: post.seq,
      author: {
        kind: "user",
        userId: post.authorUserId,
        name: this.userName(post.authorUserId),
        isOwner: room.ownerUserId === post.authorUserId,
        isMe: post.authorUserId === viewerId,
      },
      text: deleted ? "" : post.text,
      createdAt: post.createdAt,
      turns: deleted ? [] : post.turns.map((turn) => this.turnView(room, turn, viewerId)),
      ...(!deleted && post.attachments && post.attachments.length > 0
        ? { attachments: post.attachments.map((attachment) => ({ ...attachment })) }
        : {}),
      ...(replyTo ? { replyTo } : {}),
      ...(!deleted && post.editedAt !== undefined ? { editedAt: post.editedAt } : {}),
      ...(deleted ? { deleted: true } : {}),
      ...(canEdit ? { canEdit: true } : {}),
      ...(canDelete ? { canDelete: true } : {}),
      ...(reactions.length > 0 ? { reactions } : {}),
    };
  }

  /** 仅自己的 Bot 成员才返回 homeHostId，避免向其他成员泄露主人主机标识 */
  private memberView(room: RoomRecord, member: MemberRecord, viewerId: string): SharedRoomMemberView {
    if (member.kind === "user") {
      return {
        id: member.id,
        kind: "user",
        userId: member.userId,
        nickname: member.nickname,
        role: member.role,
        joinedSeq: member.joinedSeq,
        online: this.deps.isUserOnline(member.userId),
        isMe: member.userId === viewerId,
      };
    }
    const botMember = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === member.id);
    void botMember;
    return {
      id: member.id,
      kind: "bot",
      botId: member.botId,
      ownerUserId: member.ownerUserId,
      ownerName: this.userName(member.ownerUserId),
      ...(member.ownerUserId === viewerId ? { homeHostId: member.homeHostId } : {}),
      nickname: member.nickname,
      joinedSeq: member.joinedSeq,
      online: this.botOnline(member, room),
      isMine: member.ownerUserId === viewerId,
      respondTo: member.respondTo,
      allowBotHandoff: member.allowBotHandoff,
      capabilityProfile: member.capabilityProfile,
    };
  }

  roomView(room: RoomRecord, viewerId: string): SharedRoomView {
    if (this.sqlite) return this.sqlite.roomView(room, viewerId);
    const me = this.activeUser(room, viewerId);
    if (!me) throw new HttpError(403, "NOT_ROOM_MEMBER", "你不是该群聊成员");
    const members = room.members.filter((m) => m.state === "active").map((m) => this.memberView(room, m, viewerId));
    return {
      id: room.id,
      name: room.name,
      ownerUserId: room.ownerUserId,
      ownerName: this.userName(room.ownerUserId),
      revision: room.revision,
      members,
      replyMode: room.replyMode,
      autoHandoff: { ...room.autoHandoff },
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      myJoinedSeq: me.joinedSeq,
      myRole: me.role,
      lastReadSeq: room.reads[viewerId] ?? 0,
      lastSeq: room.lastSeq,
      readStates: room.members
        .filter((m): m is UserMember => m.kind === "user" && m.state === "active")
        .map((m) => ({ userId: m.userId, name: this.userName(m.userId), lastReadSeq: room.reads[m.userId] ?? 0 })),
    };
  }

  private roomEntries(
    room: RoomRecord,
    joinedSeq: number,
  ): Array<{ seq: number; kind: "post" | "notice"; post?: PostRecord; notice?: NoticeRecord }> {
    const entries: Array<{ seq: number; kind: "post" | "notice"; post?: PostRecord; notice?: NoticeRecord }> = [];
    for (const notice of room.notices) {
      if (notice.seq >= joinedSeq) entries.push({ seq: notice.seq, kind: "notice", notice });
    }
    for (const post of room.posts) {
      if (post.seq >= joinedSeq) entries.push({ seq: post.seq, kind: "post", post });
    }
    entries.sort((a, b) => a.seq - b.seq);
    return entries;
  }

  viewRoom(userId: string, roomId: string): SharedRoomView {
    if (this.sqlite) return this.sqlite.viewRoom(userId, roomId);
    return this.roomView(this.room(roomId), userId);
  }

  summary(room: RoomRecord, userId: string): SharedRoomSummary | null {
    if (this.sqlite) return this.sqlite.summary(room, userId);
    const me = this.activeUser(room, userId);
    if (!me) return null;
    const activeUsers = room.members.filter((m): m is UserMember => m.kind === "user" && m.state === "active");
    const botMembers = room.members.filter((m): m is BotMember => m.kind === "bot" && m.state === "active");
    const readSeq = room.reads[userId] ?? 0;
    let unread = 0;
    let running = 0;
    let myApprovals = 0;
    let myErrors = 0;
    let otherApprovalOwner: string | undefined;
    let workingName: string | undefined;
    let lastMessage: SharedRoomSummary["lastMessage"];
    const approvalTurns = new Set([...this.pendingApprovals.values()].map((entry) => entry.view.turnId));
    const entries = this.roomEntries(room, me.joinedSeq);
    for (const entry of entries) {
      if (entry.kind === "post" && entry.post) {
        const isMineAuthor = entry.post.authorUserId === userId;
        if (!isMineAuthor && entry.seq > readSeq) unread += 1;
        lastMessage = {
          authorName: this.userName(entry.post.authorUserId),
          text: clip(
            entry.post.text.replace(/\s+/g, " ").trim() ||
              (entry.post.attachments?.length ? "[附件]" : "（无文字内容）"),
            80,
          ),
          at: entry.post.createdAt,
        };
        for (const turn of entry.post.turns) {
          if (turn.status !== "done" || turn.replySeq === undefined || turn.replySeq < me.joinedSeq) continue;
          if (turn.ownerUserId !== userId && turn.replySeq > readSeq) unread += 1;
          const at = turn.endedAt ?? turn.replySeq;
          if (!lastMessage || at >= lastMessage.at) {
            lastMessage = {
              authorName: turn.nickname,
              text: clip(turn.text.replace(/\s+/g, " ").trim() || "（无文字内容）", 80),
              at,
            };
          }
        }
      }
    }
    for (const post of room.posts) {
      if (post.seq < me.joinedSeq) continue;
      // 只按每个 Bot 在帖子里的最新一次尝试计算状态，重试成功后不再显示旧失败
      const latest = new Map<string, TurnRecord>();
      for (const turn of post.turns) {
        const prev = latest.get(turn.botMemberId);
        if (!prev || turn.createdAt >= prev.createdAt) latest.set(turn.botMemberId, turn);
      }
      for (const turn of latest.values()) {
        if (turn.status === "running" || turn.status === "queued") {
          running += 1;
          workingName = workingName ?? turn.nickname;
        }
        if (approvalTurns.has(turn.id)) {
          if (turn.ownerUserId === userId) myApprovals += 1;
          else otherApprovalOwner = otherApprovalOwner ?? this.userName(turn.ownerUserId);
        }
        if ((turn.status === "failed" || turn.status === "interrupted" || turn.status === "skipped") && turn.ownerUserId === userId) myErrors += 1;
      }
    }
    let primaryStatus: SharedRoomSummary["primaryStatus"] = "idle";
    let statusText: string | undefined;
    if (myApprovals > 0) {
      primaryStatus = "approval";
      statusText = "等待你批准";
    } else if (otherApprovalOwner) {
      primaryStatus = "approval";
      statusText = `等待${otherApprovalOwner}批准`;
    } else if (myErrors > 0) {
      primaryStatus = "error";
      statusText = "你的 Bot 执行失败";
    } else if (running > 0) {
      primaryStatus = "working";
      statusText = running > 1 ? `${running} 个 Bot 处理中` : `${workingName ?? "Bot"} 正在处理`;
    }
    let lastActivityAt = room.updatedAt;
    for (const post of room.posts) {
      lastActivityAt = Math.max(lastActivityAt, post.createdAt);
      for (const turn of post.turns) lastActivityAt = Math.max(lastActivityAt, turn.replySeq ? lastActivityAt : turn.endedAt ?? turn.createdAt);
    }
    return {
      id: room.id,
      name: room.name,
      ownerUserId: room.ownerUserId,
      ownerName: this.userName(room.ownerUserId),
      memberCount: activeUsers.length,
      botCount: botMembers.length,
      unreadCount: unread,
      needsYouCount: myApprovals + myErrors,
      primaryStatus,
      ...(statusText ? { statusText } : {}),
      ...(lastMessage ? { lastMessage } : {}),
      lastActivityAt,
      myRole: me.role,
    };
  }

  listSummaries(userId: string): SharedRoomSummary[] {
    if (this.sqlite) return this.sqlite.listSummaries(userId);
    return this.state.rooms
      .map((room) => this.summary(room, userId))
      .filter((item): item is SharedRoomSummary => Boolean(item))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  timeline(userId: string, roomId: string, beforeSeq?: number, limit = 30): SharedRoomTimelineView {
    if (this.sqlite) return this.sqlite.timeline(userId, roomId, beforeSeq, limit);
    const { room, member } = this.requireUserMember(roomId, userId);
    const entries = this.roomEntries(room, member.joinedSeq).filter((entry) => beforeSeq === undefined || entry.seq < beforeSeq);
    const page = entries.slice(-Math.min(Math.max(limit, 1), 60));
    const hasMore = entries.length > page.length;
    const items: SharedRoomTimelineView["items"] = [];
    for (const entry of page) {
      if (entry.kind === "post" && entry.post) items.push({ kind: "post", post: this.postView(room, entry.post, userId) });
      else if (entry.kind === "notice" && entry.notice) items.push({ kind: "notice", notice: { ...entry.notice } });
    }
    const approvals = [...this.pendingApprovals.values()]
      .filter((entry) => entry.view.roomId === roomId && entry.ownerUserId === userId)
      .map((entry) => entry.view);
    return {
      room: this.roomView(room, userId),
      items,
      hasMore,
      ...(page[0] ? { oldestSeq: page[0].seq } : {}),
      lastSeq: room.lastSeq,
      pendingApprovalForMe: approvals.length > 0,
      approvalsForMe: approvals,
      now: Date.now(),
    };
  }

  private notifyRoom(room: RoomRecord, event: GatewayEvent | ((userId: string) => GatewayEvent)): void {
    const userIds = room.members.filter((m): m is UserMember => m.kind === "user" && m.state === "active").map((m) => m.userId);
    for (const userId of userIds) {
      const payload = typeof event === "function" ? event(userId) : event;
      this.deps.events.publish(userId, payload);
    }
  }

  private broadcastSummaries(room: RoomRecord): void {
    for (const member of room.members) {
      if (member.kind !== "user" || member.state !== "active") continue;
      const summary = this.summary(room, member.userId);
      if (summary) this.deps.events.publish(member.userId, { type: "room.changed", roomId: room.id, room: summary });
    }
  }

  private broadcastTimeline(room: RoomRecord): void {
    this.notifyRoom(room, { type: "room.timeline", roomId: room.id, seq: room.lastSeq });
    this.broadcastSummaries(room);
  }

  private activeRoomUserIds(room: RoomRecord): string[] {
    return room.members
      .filter((m): m is UserMember => m.kind === "user" && m.state === "active")
      .map((m) => m.userId);
  }

  /** 仅向当前没有 SSE 订阅的用户发 Web Push；在线页面由 SSE 刷新即可。 */
  private notifyRoomPush(userIds: readonly string[], payload: GatewayPushPayload): void {
    if (!this.deps.push || userIds.length === 0) return;
    const unique = [...new Set(userIds)];
    const subscriberCount = this.deps.events.subscriberCount;
    const targets = subscriberCount
      ? unique.filter((userId) => this.deps.events.subscriberCount?.(userId) === 0)
      : unique;
    if (targets.length === 0) return;
    void this.deps.push.notifyUsers(targets, payload).catch(() => undefined);
  }

  private notifyRoomInvitePush(
    targetUserId: string,
    room: Pick<RoomRecord, "id" | "name">,
    invite: SharedRoomInviteView,
  ): void {
    const inviterName = this.userName(invite.inviterUserId);
    const title =
      invite.kind === "owner_transfer"
        ? "hl · 群主转交"
        : invite.kind === "bot_request"
          ? "hl · 群聊 Bot 邀请"
          : "hl · 群聊邀请";
    const body =
      invite.kind === "owner_transfer"
        ? `${inviterName} 想把群聊「${room.name}」的群主转交给你`
        : invite.kind === "bot_request"
          ? `${inviterName} 请你在「${room.name}」带上自己的 Bot`
          : `${inviterName} 邀请你加入群聊「${room.name}」`;
    this.notifyRoomPush([targetUserId], {
      title,
      body,
      url: `/connections?tab=invites`,
      tag: `shared-room-invite-${invite.id}`,
    });
  }

  private notifyRoomPostPush(
    room: RoomRecord,
    post: PostRecord,
    actorUserId: string,
    mentions: { all: boolean; ids: string[] },
  ): void {
    const recipients = this.activeRoomUserIds(room).filter((userId) => userId !== actorUserId);
    if (recipients.length === 0) return;
    const authorName = this.userName(actorUserId);
    const plain = post.text.replace(/\s+/g, " ").trim();
    const firstAttachment = post.attachments?.[0];
    const attachmentLabel = firstAttachment
      ? `${firstAttachment.kind === "image" ? "[图片]" : firstAttachment.kind === "video" ? "[视频]" : "[附件]"} ${firstAttachment.name}`
      : "";
    const preview = clip(plain || attachmentLabel || "（无文字内容）", 120);
    const url = `/rooms/shared/${room.id}`;
    const tag = `shared-room-${room.id}`;
    if (mentions.all) {
      this.notifyRoomPush(recipients, {
        title: "hl · 群聊提及",
        body: `${authorName} 在「${room.name}」@所有人：${preview}`,
        url,
        tag,
      });
      return;
    }
    const mentionedUserIds = new Set(
      mentions.ids
        .map((memberId) => room.members.find((m): m is UserMember => m.kind === "user" && m.id === memberId && m.state === "active"))
        .filter((member): member is UserMember => Boolean(member))
        .map((member) => member.userId),
    );
    const mentioned = recipients.filter((userId) => mentionedUserIds.has(userId));
    const others = recipients.filter((userId) => !mentionedUserIds.has(userId));
    if (mentioned.length > 0) {
      this.notifyRoomPush(mentioned, {
        title: "hl · 群聊提及",
        body: `${authorName} 在「${room.name}」提到了你：${preview}`,
        url,
        tag,
      });
    }
    if (others.length > 0) {
      this.notifyRoomPush(others, {
        title: "hl · 群聊消息",
        body: `${authorName} 在「${room.name}」：${preview}`,
        url,
        tag,
      });
    }
  }

  private addNotice(room: RoomRecord, text: string, at = Date.now()): NoticeRecord {
    const notice: NoticeRecord = { id: "rn-" + randomUUID(), seq: ++room.lastSeq, text, createdAt: at };
    room.notices.push(notice);
    room.updatedAt = at;
    return notice;
  }

  // ── 邀请 ────────────────────────────────────────────────────────────────

  private inviteView(record: InviteRecord, room?: RoomRecord): SharedRoomInviteView {
    const targetRoom = room ?? this.room(record.roomId);
    return {
      id: record.id,
      kind: record.kind,
      roomId: record.roomId,
      roomName: targetRoom.name,
      inviterUserId: record.inviterUserId,
      inviterName: this.userName(record.inviterUserId),
      targetUserId: record.targetUserId,
      targetName: this.userName(record.targetUserId),
      ...(record.note ? { note: record.note } : {}),
      status: record.status,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ...(record.askBot ? { askBot: true } : {}),
    };
  }

  private expireInvites(): void {
    const now = Date.now();
    for (const invite of this.state.invites) {
      if (invite.status === "pending" && invite.expiresAt <= now) invite.status = "expired";
    }
  }

  listInvites(userId: string): { incoming: SharedRoomInviteView[]; outgoing: SharedRoomInviteView[] } {
    if (this.sqlite) return this.sqlite.listInvites(userId);
    this.expireInvites();
    const incoming: SharedRoomInviteView[] = [];
    const outgoing: SharedRoomInviteView[] = [];
    for (const invite of this.state.invites) {
      if (invite.status !== "pending") continue;
      let room: RoomRecord;
      try {
        room = this.room(invite.roomId);
      } catch {
        continue;
      }
      if (invite.targetUserId === userId) incoming.push(this.inviteView(invite, room));
      if (invite.inviterUserId === userId) outgoing.push(this.inviteView(invite, room));
    }
    incoming.sort((a, b) => b.createdAt - a.createdAt);
    outgoing.sort((a, b) => b.createdAt - a.createdAt);
    return { incoming, outgoing };
  }

  createRoom(actorId: string, input: SharedRoomCreateInput): SharedRoomView {
    if (this.sqlite) return this.sqlite.createRoom(actorId, input);
    const name = String(input.name ?? "").replace(/\s+/g, " ").trim();
    if (!name || [...name].length > 48) throw new HttpError(422, "INVALID_ROOM", "群聊名称不能为空且不超过 48 个字符");
    const now = Date.now();
    const room: RoomRecord = {
      id: "sroom-" + randomUUID(),
      name,
      ownerUserId: actorId,
      revision: 1,
      members: [{
        id: "u:" + randomUUID(),
        kind: "user",
        userId: actorId,
        nickname: this.userName(actorId).slice(0, 24),
        role: "owner",
        joinedSeq: 0,
        joinedAt: now,
        state: "active",
      }],
      replyMode: { kind: "mentions" },
      autoHandoff: { enabled: true, maxAutoTurns: 3 },
      createdAt: now,
      updatedAt: now,
      lastSeq: 0,
      posts: [],
      notices: [],
      reads: {},
    };
    this.state.rooms.push(room);
    // 自己的 Bot 由主人直接邀请（仅允许主电脑在线心跳里的 Bot）
    try {
      for (const botId of new Set(input.botIds ?? [])) this.inviteOwnBot(actorId, room.id, botId, { sinceCreate: true });
    } catch (error) {
      this.state.rooms = this.state.rooms.filter((entry) => entry.id !== room.id);
      throw error;
    }
    const bots = room.members.filter((m): m is BotMember => m.kind === "bot" && m.state === "active");
    const defaultBot = bots.find((b) => b.botId === input.defaultBotId) ?? bots[0];
    if (input.replyMode === "mentions") room.replyMode = { kind: "mentions" };
    else if (input.replyMode === "all" && bots.length > 0) room.replyMode = { kind: "all" };
    else if (defaultBot) {
      defaultBot.respondTo = "room_rules";
      room.replyMode = { kind: "bot", botMemberId: defaultBot.id };
    }
    room.updatedAt = now;
    this.persist().catch(() => undefined);
    this.broadcastSummaries(room);
    return this.roomView(room, actorId);
  }

  inviteUsers(actorId: string, roomId: string, targetUserIds: string[], askBot = false, note?: string): SharedRoomInviteView[] {
    if (this.sqlite) return this.sqlite.inviteUsers(actorId, roomId, targetUserIds, askBot, note);
    const room = this.requireOwner(roomId, actorId);
    const created: SharedRoomInviteView[] = [];
    const now = Date.now();
    for (const targetUserId of [...new Set(targetUserIds)]) {
      if (!targetUserId || targetUserId === actorId) continue;
      if (!this.deps.social.areFriends(actorId, targetUserId)) throw new HttpError(403, "NOT_FRIENDS", "只能邀请好友加入群聊");
      if (this.deps.social.isBlockedBetween(actorId, targetUserId)) throw new HttpError(403, "BLOCKED", "对方已被拉黑，无法邀请");
      if (this.activeUser(room, targetUserId)) continue;
      const existing = this.state.invites.find((i) => i.roomId === roomId && i.kind === "user_invite" && i.targetUserId === targetUserId && i.status === "pending" && i.expiresAt > now);
      if (existing) {
        created.push(this.inviteView(existing, room));
        continue;
      }
      if (room.members.filter((m) => m.kind === "user" && m.state === "active").length >= MAX_USERS) throw new HttpError(409, "ROOM_FULL", "群成员已满");
      const invite: InviteRecord = {
        id: "rinv-" + randomUUID(),
        kind: "user_invite",
        roomId,
        inviterUserId: actorId,
        targetUserId,
        ...(askBot ? { askBot: true } : {}),
        ...(note ? { note: note.slice(0, 200) } : {}),
        status: "pending",
        createdAt: now,
        expiresAt: now + INVITE_TTL_MS,
      };
      this.state.invites.push(invite);
      const view = this.inviteView(invite, room);
      this.deps.events.publish(targetUserId, { type: "room.invite", invite: view });
      this.notifyRoomInvitePush(targetUserId, room, view);
      created.push(view);
    }
    void this.persist();
    return created;
  }

  requestBotInvite(actorId: string, roomId: string, targetUserId: string, note?: string): SharedRoomInviteView {
    if (this.sqlite) return this.sqlite.requestBotInvite(actorId, roomId, targetUserId, note);
    const { room } = this.requireUserMember(roomId, actorId);
    if (!this.activeUser(room, targetUserId)) throw new HttpError(422, "INVALID_INPUT", "只能请群内成员邀请 TA 的 Bot");
    const now = Date.now();
    const invite: InviteRecord = {
      id: "rinv-" + randomUUID(),
      kind: "bot_request",
      roomId,
      inviterUserId: actorId,
      targetUserId,
      ...(note ? { note: note.slice(0, 200) } : {}),
      status: "pending",
      createdAt: now,
      expiresAt: now + INVITE_TTL_MS,
    };
    this.state.invites.push(invite);
    const view = this.inviteView(invite, room);
    this.deps.events.publish(targetUserId, { type: "room.invite", invite: view });
    this.notifyRoomInvitePush(targetUserId, room, view);
    void this.persist();
    return view;
  }

  acceptInvite(userId: string, inviteId: string): SharedRoomView | { room: SharedRoomView; botRequest: SharedRoomInviteView } {
    if (this.sqlite) return this.sqlite.acceptInvite(userId, inviteId);
    this.expireInvites();
    const invite = this.state.invites.find((entry) => entry.id === inviteId);
    if (!invite || invite.status !== "pending") throw new HttpError(404, "INVITE_NOT_FOUND", "邀请不存在或已失效");
    if (invite.targetUserId !== userId) throw new HttpError(403, "FORBIDDEN", "这不是给你的邀请");
    const room = this.room(invite.roomId);
    const now = Date.now();
    if (invite.kind === "owner_transfer") {
      if (room.ownerUserId !== invite.inviterUserId) throw new HttpError(409, "TRANSFER_STALE", "群主已变化，请刷新后重试");
      invite.status = "accepted";
      const target = this.activeUser(room, userId);
      if (!target) throw new HttpError(403, "NOT_ROOM_MEMBER", "你不是该群聊成员");
      const previous = this.activeUser(room, room.ownerUserId);
      if (previous) previous.role = "member";
      target.role = "owner";
      room.ownerUserId = userId;
      room.revision += 1;
      room.updatedAt = now;
      this.addNotice(room, `${this.userName(invite.inviterUserId)} 把群主转交给了 ${this.userName(userId)}`, now);
      void this.persist();
      this.broadcastTimeline(room);
      return this.roomView(room, userId);
    }
    if (invite.kind === "user_invite") {
      invite.status = "accepted";
      if (!this.activeUser(room, userId)) {
        const notice = this.addNotice(room, `${this.userName(userId)} 加入了群聊`, now);
        room.members.push({
          id: "u:" + randomUUID(),
          kind: "user",
          userId,
          nickname: this.userName(userId).slice(0, 24),
          role: "member",
          joinedSeq: notice.seq,
          joinedAt: now,
          state: "active",
        });
        room.reads[userId] = notice.seq;
        room.revision += 1;
      }
      let botRequest: SharedRoomInviteView | undefined;
      if (invite.askBot) {
        const record: InviteRecord = {
          id: "rinv-" + randomUUID(),
          kind: "bot_request",
          roomId: room.id,
          inviterUserId: invite.inviterUserId,
          targetUserId: userId,
          note: "请选择要带入群聊的 Bot",
          status: "pending",
          createdAt: now,
          expiresAt: now + INVITE_TTL_MS,
        };
        this.state.invites.push(record);
        botRequest = this.inviteView(record, room);
        this.deps.events.publish(userId, { type: "room.invite", invite: botRequest });
        this.notifyRoomInvitePush(userId, room, botRequest);
      }
      void this.persist();
      this.broadcastTimeline(room);
      const view = this.roomView(room, userId);
      return botRequest ? { room: view, botRequest } : view;
    }
    // bot_request 本身不产生成员，只是提示主人去邀请自己的 Bot
    invite.status = "accepted";
    void this.persist();
    return this.roomView(room, userId);
  }

  declineInvite(userId: string, inviteId: string): void {
    if (this.sqlite) return this.sqlite.declineInvite(userId, inviteId);
    const invite = this.state.invites.find((entry) => entry.id === inviteId);
    if (!invite || invite.targetUserId !== userId) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请不存在");
    if (invite.status === "pending") invite.status = "declined";
    void this.persist();
  }

  revokeInvite(actorId: string, inviteId: string): void {
    if (this.sqlite) return this.sqlite.revokeInvite(actorId, inviteId);
    const invite = this.state.invites.find((entry) => entry.id === inviteId);
    if (!invite) throw new HttpError(404, "INVITE_NOT_FOUND", "邀请不存在");
    if (invite.inviterUserId !== actorId) throw new HttpError(403, "FORBIDDEN", "只能撤回自己发出的邀请");
    if (invite.status === "pending") invite.status = "revoked";
    void this.persist();
  }

  // ── Bot 成员 ────────────────────────────────────────────────────────────

  myBots(userId: string, roomId?: string): SharedMyBotOption[] {
    if (this.sqlite) return this.sqlite.myBots(userId, roomId);
    const room = roomId ? this.room(roomId) : undefined;
    return this.deps.myBots(userId).map((bot) => ({
      botId: bot.botId,
      name: bot.name,
      ...(bot.purpose ? { purpose: bot.purpose } : {}),
      online: bot.online,
      alreadyInRoom: Boolean(room?.members.some((m) => m.kind === "bot" && m.botId === bot.botId && m.ownerUserId === userId && m.state === "active")),
    }));
  }

  inviteOwnBot(
    userId: string,
    roomId: string,
    botId: string,
    options: {
      nickname?: string;
      respondTo?: SharedBotRespondTo;
      allowBotHandoff?: boolean;
      capabilityProfile?: SharedBotCapability;
      sinceCreate?: boolean;
    } = {},
  ): SharedRoomView {
    if (this.sqlite) return this.sqlite.inviteOwnBot(userId, roomId, botId, options);
    const { room, member: me } = this.requireUserMember(roomId, userId);
    const bots = this.deps.myBots(userId);
    const bot = bots.find((entry) => entry.botId === botId);
    if (!bot) throw new HttpError(403, "BOT_NOT_OWNED", "只能邀请你主电脑上的自己的 Bot");
    if (!bot.online) throw new HttpError(409, "BOT_OFFLINE", "你的主电脑或 Bot 当前离线，上线后再邀请");
    if (!this.deps.hosts.homeHostId(userId)) throw new HttpError(409, "NO_HOME_HOST", "尚未绑定主电脑");
    if (room.members.some((m) => m.kind === "bot" && m.botId === botId && m.ownerUserId === userId && m.state === "active")) {
      throw new HttpError(409, "BOT_ALREADY_IN_ROOM", "这个 Bot 已经在群聊中");
    }
    if (room.members.filter((m) => m.kind === "bot" && m.state === "active").length >= MAX_BOTS) throw new HttpError(409, "ROOM_FULL", "群 Bot 数量已满");
    const nickname = (options.nickname ?? bot.name).replace(/\s+/g, " ").trim().slice(0, 24) || bot.name.slice(0, 24);
    if (room.members.some((m) => m.kind === "bot" && m.state === "active" && m.nickname.toLowerCase() === nickname.toLowerCase())) {
      throw new HttpError(422, "NICKNAME_TAKEN", "群内 Bot 称呼重复，请换一个");
    }
    const now = Date.now();
    const ownerIsOwner = room.ownerUserId === userId;
    let joinedSeq: number;
    if (options.sinceCreate) {
      joinedSeq = room.lastSeq;
    } else {
      const notice = this.addNotice(room, `${this.userName(userId)} 邀请 Bot「${nickname}」加入了群聊`, now);
      joinedSeq = notice.seq;
    }
    const homeHostId = bot.homeHostId ?? this.deps.hosts.homeHostId(userId);
    if (!homeHostId) throw new HttpError(409, "NO_HOME_HOST", "尚未绑定主电脑");
    const record: BotMember = {
      id: "b:" + randomUUID(),
      kind: "bot",
      botId,
      botName: bot.name,
      ownerUserId: userId,
      homeHostId,
      nickname,
      sessionId: "srs-" + randomUUID(),
      joinedSeq,
      joinedAt: now,
      respondTo: options.respondTo ?? (ownerIsOwner ? "room_rules" : "mention_only"),
      allowBotHandoff: options.allowBotHandoff ?? ownerIsOwner,
      capabilityProfile: options.capabilityProfile ?? (ownerIsOwner ? "full" : "safe"),
      state: "active",
    };
    room.members.push(record);
    room.revision += 1;
    room.updatedAt = now;
    if (!options.sinceCreate) {
      // 首选默认回答者若缺失，且这是群主自己的按规则 Bot，自动设为默认
      const hasDefault = room.replyMode.kind === "bot" && room.members.some((m) => m.id === (room.replyMode as { botMemberId: string }).botMemberId && m.kind === "bot" && m.state === "active");
      if (!hasDefault && record.respondTo === "room_rules" && room.replyMode.kind !== "mentions") {
        room.replyMode = { kind: "bot", botMemberId: record.id };
      }
      void this.persist();
      this.broadcastTimeline(room);
    } else {
      void this.persist();
    }
    void me;
    return this.roomView(room, userId);
  }

  updateBotSettings(
    userId: string,
    roomId: string,
    botMemberId: string,
    input: { nickname?: string; respondTo?: SharedBotRespondTo; allowBotHandoff?: boolean; capabilityProfile?: SharedBotCapability },
  ): SharedRoomView {
    if (this.sqlite) return this.sqlite.updateBotSettings(userId, roomId, botMemberId, input);
    const { room } = this.requireUserMember(roomId, userId);
    const bot = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === botMemberId && m.state === "active");
    if (!bot) throw new HttpError(404, "BOT_MEMBER_NOT_FOUND", "Bot 不在群聊中");
    if (bot.ownerUserId !== userId) throw new HttpError(403, "NOT_BOT_OWNER", "只有 Bot 主人可以修改其群内设置");
    const now = Date.now();
    let noticeText: string | null = null;
    if (input.nickname !== undefined) {
      const nickname = input.nickname.replace(/\s+/g, " ").trim().slice(0, 24);
      if (!nickname) throw new HttpError(422, "INVALID_INPUT", "群内称呼不能为空");
      if (room.members.some((m) => m.kind === "bot" && m.state === "active" && m.id !== bot.id && m.nickname.toLowerCase() === nickname.toLowerCase())) {
        throw new HttpError(422, "NICKNAME_TAKEN", "群内 Bot 称呼重复");
      }
      if (nickname !== bot.nickname) noticeText = `「${bot.nickname}」改名为「${nickname}」`;
      bot.nickname = nickname;
    }
    if (input.respondTo === "mention_only" || input.respondTo === "room_rules") {
      if (input.respondTo !== bot.respondTo) noticeText = `${bot.nickname} 改为${input.respondTo === "mention_only" ? "仅被 @ 时回答" : "按群默认规则回答"}`;
      bot.respondTo = input.respondTo;
      if (bot.respondTo === "mention_only") bot.allowBotHandoff = false;
    }
    if (typeof input.allowBotHandoff === "boolean" && bot.respondTo === "room_rules") bot.allowBotHandoff = input.allowBotHandoff;
    if (input.capabilityProfile === "safe" || input.capabilityProfile === "full") bot.capabilityProfile = input.capabilityProfile;
    if (room.replyMode.kind === "bot" && room.replyMode.botMemberId === bot.id && bot.respondTo !== "room_rules") {
      room.replyMode = { kind: "mentions" };
      noticeText = `${bot.nickname} 改为仅被 @ 时回答，群默认规则改为仅 @ Bot`;
    }
    room.updatedAt = now;
    if (noticeText) {
      this.addNotice(room, noticeText, now);
      this.broadcastTimeline(room);
    } else {
      this.broadcastSummaries(room);
    }
    void this.persist();
    return this.roomView(room, userId);
  }

  stopTurn(actorId: string, roomId: string, turnId: string): SharedRoomView {
    if (this.sqlite) return this.sqlite.stopTurn(actorId, roomId, turnId);
    const { room } = this.requireUserMember(roomId, actorId);
    const found = this.findTurn(room, turnId);
    if (!found) throw new HttpError(404, "TURN_NOT_FOUND", "回合不存在");
    const { post, turn } = found;
    if (turn.ownerUserId !== actorId && room.ownerUserId !== actorId) throw new HttpError(403, "FORBIDDEN", "只有群主或 Bot 主人可以停止该回合");
    const pending = [...this.pendingApprovals.values()].filter((entry) => entry.view.turnId === turnId);
    if (turn.status === "queued" || turn.status === "running" || turn.status === "waiting_approval" || pending.length > 0) {
      this.stoppedTurns.add(turnId);
      for (const entry of pending) {
        entry.resolve(false);
        clearTimeout(entry.timer);
        this.pendingApprovals.delete(entry.view.id);
        this.deps.events.publish(entry.ownerUserId, { type: "room.approval", roomId, approvalId: entry.view.id, resolved: true, approved: false });
      }
      // 排队中的回合也可能已被 Host 领取，一律发送 stop，Host 侧幂等处理
      this.deps.hostEvents.publish(turn.homeHostId, { type: "room.turn.stop", roomId, turnId, botMemberId: turn.botMemberId, reason: "user_stop" });
      turn.status = "stopped";
      turn.endedAt = Date.now();
      turn.postId = post.id;
      this.broadcastTurn(room, post, turn);
      this.broadcastTimeline(room);
      void this.persist();
    }
    return this.roomView(room, actorId);
  }

  retryTurn(actorId: string, roomId: string, turnId: string): SharedRoomView {
    if (this.sqlite) return this.sqlite.retryTurn(actorId, roomId, turnId);
    const { room } = this.requireUserMember(roomId, actorId);
    const found = this.findTurn(room, turnId);
    if (!found) throw new HttpError(404, "TURN_NOT_FOUND", "回合不存在");
    const { post, turn } = found;
    if (turn.ownerUserId !== actorId) throw new HttpError(403, "NOT_BOT_OWNER", "只有 Bot 主人可以重试");
    if (!["failed", "interrupted", "stopped", "skipped"].includes(turn.status)) throw new HttpError(409, "TURN_NOT_RETRYABLE", "该回合当前不可重试");
    const bot = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === turn.botMemberId && m.state === "active");
    if (!bot) throw new HttpError(409, "BOT_NOT_IN_ROOM", "Bot 已不在群聊中");
    const offline = !this.botOnline(bot, room);
    const next: TurnRecord = {
      id: "rt-" + randomUUID(),
      postId: post.id,
      botMemberId: bot.id,
      botId: bot.botId,
      ownerUserId: bot.ownerUserId,
      homeHostId: bot.homeHostId,
      sessionId: bot.sessionId,
      nickname: bot.nickname,
      trigger: turn.trigger,
      status: offline ? "skipped" : "queued",
      ...(offline ? { skipReason: "offline" as const, endedAt: Date.now() } : {}),
      text: "",
      createdAt: Date.now(),
      attempt: turn.attempt + 1,
      ...(turn.parentTurnId ? { parentTurnId: turn.parentTurnId } : {}),
    };
    post.turns.push(next);
    if (!offline) this.dispatchTurn(room, post, next, bot);
    this.broadcastTurn(room, post, next);
    this.broadcastTimeline(room);
    void this.persist();
    return this.roomView(room, actorId);
  }

  removeBot(actorId: string, roomId: string, botMemberId: string): void {
    if (this.sqlite) return this.sqlite.removeBot(actorId, roomId, botMemberId);
    const { room } = this.requireUserMember(roomId, actorId);
    const bot = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === botMemberId && m.state === "active");
    if (!bot) throw new HttpError(404, "BOT_MEMBER_NOT_FOUND", "Bot 不在群聊中");
    if (room.ownerUserId !== actorId && bot.ownerUserId !== actorId) throw new HttpError(403, "FORBIDDEN", "只有群主或 Bot 主人可以移除该 Bot");
    this.removeBotInternal(room, bot, `${this.userName(actorId)} 将 ${bot.nickname} 移出了群聊`);
  }

  private removeBotInternal(room: RoomRecord, bot: BotMember, noticeText: string): void {
    bot.state = "removed";
    for (const post of room.posts) {
      for (const turn of post.turns) {
        if (turn.botMemberId !== bot.id) continue;
        if (turn.status === "queued" || turn.status === "waiting_approval") {
          this.stoppedTurns.add(turn.id);
          this.deps.hostEvents.publish(bot.homeHostId, { type: "room.turn.stop", roomId: room.id, turnId: turn.id, botMemberId: bot.id, reason: "bot_removed" });
          turn.status = "stopped";
          turn.endedAt = Date.now();
          turn.handoffStopped = true;
        } else if (turn.status === "running") {
          this.stoppedTurns.add(turn.id);
          this.deps.hostEvents.publish(bot.homeHostId, { type: "room.turn.stop", roomId: room.id, turnId: turn.id, botMemberId: bot.id, reason: "bot_removed" });
          turn.status = "stopped";
          turn.endedAt = Date.now();
          turn.handoffStopped = true;
        }
      }
    }
    for (const entry of [...this.pendingApprovals.values()]) {
      if (entry.view.botId !== bot.botId || entry.view.roomId !== room.id) continue;
      clearTimeout(entry.timer);
      pendingResolve(entry);
      this.deps.events.publish(entry.ownerUserId, { type: "room.approval", roomId: room.id, approvalId: entry.view.id, resolved: true, approved: false });
    }
    this.deps.hostEvents.publish(bot.homeHostId, { type: "room.membership.changed", roomId: room.id, botMemberId: bot.id, sessionId: bot.sessionId, action: "removed" });
    if (room.replyMode.kind === "bot" && room.replyMode.botMemberId === bot.id) room.replyMode = { kind: "mentions" };
    room.revision += 1;
    this.addNotice(room, noticeText);
    this.persist().catch(() => undefined);
    this.broadcastTimeline(room);
  }

  /** 仅用于本地群聊升级：导入到刚创建的空群，保留文字时间线与已完成 Bot 回复，不派发回合。 */
  importTimeline(actorId: string, roomId: string, input: { items?: unknown }): SharedRoomView {
    if (this.sqlite) return this.sqlite.importTimeline(actorId, roomId, input);
    const room = this.requireOwner(roomId, actorId);
    if (room.posts.length > 0 || room.notices.length > 0 || room.lastSeq > 0) {
      throw new HttpError(409, "ROOM_NOT_EMPTY", "只能导入到刚创建的空共享群聊");
    }
    const rawItems = Array.isArray(input?.items) ? input.items.slice(0, 500) : [];
    const bots = room.members.filter((m): m is BotMember => m.kind === "bot" && m.state === "active");
    const now = Date.now();
    for (const raw of rawItems) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const at = typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : now;
      if (item.kind === "notice") {
        const text = String(item.text ?? "").trim();
        if (text) this.addNotice(room, clip(text, 200), at);
        continue;
      }
      if (item.kind !== "post") continue;
      const text = String(item.text ?? "").trim();
      if (!text) continue;
      const post: PostRecord = {
        id: "sp-" + randomUUID(),
        clientPostId: "import-" + randomUUID(),
        seq: ++room.lastSeq,
        authorUserId: actorId,
        text: clip(text, 10_000),
        createdAt: at,
        turns: [],
        autoWoken: [],
        autoUsed: 0,
      };
      const replies = Array.isArray(item.replies) ? item.replies.slice(0, 20) : [];
      for (const rawReply of replies) {
        if (!rawReply || typeof rawReply !== "object") continue;
        const reply = rawReply as Record<string, unknown>;
        const bot = bots.find((entry) => entry.botId === String(reply.botId ?? ""));
        const replyText = String(reply.text ?? "").trim();
        if (!bot || !replyText) continue;
        const replyAt =
          typeof reply.createdAt === "number" && Number.isFinite(reply.createdAt) ? reply.createdAt : at;
        post.turns.push({
          id: "st-" + randomUUID(),
          postId: post.id,
          botMemberId: bot.id,
          botId: bot.botId,
          ownerUserId: bot.ownerUserId,
          homeHostId: bot.homeHostId,
          sessionId: bot.sessionId,
          nickname: bot.nickname,
          trigger: "default",
          status: "done",
          text: clip(replyText, 10_000),
          createdAt: replyAt,
          startedAt: replyAt,
          endedAt: replyAt,
          attempt: 1,
          replySeq: ++room.lastSeq,
        });
      }
      room.posts.push(post);
    }
    room.updatedAt = now;
    room.reads[actorId] = room.lastSeq;
    void this.persist();
    this.broadcastTimeline(room);
    return this.roomView(room, actorId);
  }

  private findTurn(room: RoomRecord, turnId: string): { post: PostRecord; turn: TurnRecord } | null {
    for (const post of room.posts) {
      const turn = post.turns.find((entry) => entry.id === turnId);
      if (turn) return { post, turn };
    }
    return null;
  }

  // ── 用户成员管理 ────────────────────────────────────────────────────────

  removeUser(ownerId: string, roomId: string, targetUserId: string): void {
    if (this.sqlite) return this.sqlite.removeUser(ownerId, roomId, targetUserId);
    const room = this.requireOwner(roomId, ownerId);
    if (targetUserId === ownerId) throw new HttpError(422, "INVALID_INPUT", "群主不能移除自己，请转交群主或解散群聊");
    const target = this.activeUser(room, targetUserId);
    if (!target) throw new HttpError(404, "MEMBER_NOT_FOUND", "成员不在群聊中");
    target.state = "removed";
    const now = Date.now();
    for (const bot of room.members.filter((m): m is BotMember => m.kind === "bot" && m.ownerUserId === targetUserId && m.state === "active")) {
      bot.state = "removed";
      this.cancelBotTurns(room, bot, "owner_removed");
      this.deps.hostEvents.publish(bot.homeHostId, { type: "room.membership.changed", roomId, botMemberId: bot.id, sessionId: bot.sessionId, action: "removed" });
    }
    if (room.replyMode.kind === "bot") {
      const defaultBot = room.members.find((m) => m.kind === "bot" && m.id === (room.replyMode as { botMemberId: string }).botMemberId && m.state === "active");
      if (!defaultBot) room.replyMode = { kind: "mentions" };
    }
    this.addNotice(room, `${this.userName(ownerId)} 将 ${this.userName(targetUserId)} 移出了群聊`, now);
    room.revision += 1;
    this.persist().catch(() => undefined);
    this.deps.events.publish(targetUserId, { type: "room.changed", roomId, removed: true });
    this.broadcastTimeline(room);
  }

  leaveRoom(userId: string, roomId: string): void {
    if (this.sqlite) return this.sqlite.leaveRoom(userId, roomId);
    const { room } = this.requireUserMember(roomId, userId);
    if (room.ownerUserId === userId) throw new HttpError(409, "OWNER_CANNOT_LEAVE", "群主请先转交群主或解散群聊");
    const me = this.activeUser(room, userId)!;
    me.state = "left";
    for (const bot of room.members.filter((m): m is BotMember => m.kind === "bot" && m.ownerUserId === userId && m.state === "active")) {
      bot.state = "removed";
      this.cancelBotTurns(room, bot, "owner_left");
      this.deps.hostEvents.publish(bot.homeHostId, { type: "room.membership.changed", roomId, botMemberId: bot.id, sessionId: bot.sessionId, action: "removed" });
    }
    if (room.replyMode.kind === "bot" && this.botOwner(room, room.replyMode.botMemberId) === userId) room.replyMode = { kind: "mentions" };
    this.addNotice(room, `${this.userName(userId)} 退出了群聊`);
    room.revision += 1;
    this.persist().catch(() => undefined);
    this.deps.events.publish(userId, { type: "room.changed", roomId, removed: true });
    this.broadcastTimeline(room);
  }

  requestTransfer(ownerId: string, roomId: string, targetUserId: string): SharedRoomInviteView {
    if (this.sqlite) return this.sqlite.requestTransfer(ownerId, roomId, targetUserId);
    const room = this.requireOwner(roomId, ownerId);
    if (targetUserId === ownerId) throw new HttpError(422, "INVALID_INPUT", "不能转交给自己");
    const target = this.activeUser(room, targetUserId);
    if (!target) throw new HttpError(422, "INVALID_INPUT", "只能转交给群内用户成员");
    const now = Date.now();
    for (const invite of this.state.invites) {
      if (invite.roomId === roomId && invite.kind === "owner_transfer" && invite.status === "pending") invite.status = "revoked";
    }
    const invite: InviteRecord = {
      id: "rinv-" + randomUUID(),
      kind: "owner_transfer",
      roomId,
      inviterUserId: ownerId,
      targetUserId,
      status: "pending",
      createdAt: now,
      expiresAt: now + INVITE_TTL_MS,
    };
    this.state.invites.push(invite);
    const view = this.inviteView(invite, room);
    this.deps.events.publish(targetUserId, { type: "room.invite", invite: view });
    this.notifyRoomInvitePush(targetUserId, room, view);
    void this.persist();
    return view;
  }

  transferOwner(ownerId: string, roomId: string, targetUserId: string): void {
    if (this.sqlite) return this.sqlite.transferOwner(ownerId, roomId, targetUserId);
    this.requestTransfer(ownerId, roomId, targetUserId);
  }

  dissolveRoom(ownerId: string, roomId: string): void {
    if (this.sqlite) return this.sqlite.dissolveRoom(ownerId, roomId);
    const room = this.requireOwner(roomId, ownerId);
    for (const post of room.posts) {
      for (const turn of post.turns) {
        if (turn.status === "queued" || turn.status === "running") {
          this.stoppedTurns.add(turn.id);
          if (turn.status === "running") this.deps.hostEvents.publish(turn.homeHostId, { type: "room.turn.stop", roomId, turnId: turn.id, botMemberId: turn.botMemberId, reason: "room_removed" });
          turn.status = "stopped";
          turn.endedAt = Date.now();
        }
      }
    }
    for (const entry of [...this.pendingApprovals.values()]) {
      if (entry.view.roomId !== roomId) continue;
      clearTimeout(entry.timer);
      this.pendingApprovals.delete(entry.view.id);
      entry.resolve(false);
      this.deps.events.publish(entry.ownerUserId, { type: "room.approval", roomId, approvalId: entry.view.id, resolved: true, approved: false });
    }
    for (const bot of room.members.filter((m): m is BotMember => m.kind === "bot" && m.state === "active")) {
      this.deps.hostEvents.publish(bot.homeHostId, { type: "room.membership.changed", roomId, botMemberId: bot.id, sessionId: bot.sessionId, action: "room_removed" });
    }
    for (const member of room.members) {
      if (member.kind === "user" && member.state === "active") {
        this.deps.events.publish(member.userId, { type: "room.changed", roomId, removed: true });
      }
    }
    this.state.rooms = this.state.rooms.filter((entry) => entry.id !== roomId);
    this.persist().catch(() => undefined);
  }

  updateRoom(actorId: string, roomId: string, input: SharedRoomUpdateInput): SharedRoomView {
    if (this.sqlite) return this.sqlite.updateRoom(actorId, roomId, input);
    const room = this.requireOwner(roomId, actorId);
    if (input.revision !== room.revision) throw new HttpError(409, "ROOM_REVISION_CONFLICT", "群设置已变化，请刷新后重试");
    if (input.name !== undefined) {
      const name = String(input.name).replace(/\s+/g, " ").trim();
      if (!name) throw new HttpError(422, "INVALID_ROOM", "群聊名称不能为空");
      room.name = name.slice(0, 48);
    }
    if (input.replyMode) {
      const mode = input.replyMode;
      if (mode.kind === "mentions") room.replyMode = { kind: "mentions" };
      else if (mode.kind === "all") {
        if (!room.members.some((m) => m.kind === "bot" && m.state === "active" && m.respondTo === "room_rules")) throw new HttpError(422, "INVALID_ROOM", "没有允许按群规则回答的 Bot");
        room.replyMode = { kind: "all" };
      } else if (mode.kind === "bot") {
        const bot = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === mode.botMemberId && m.state === "active");
        if (!bot) throw new HttpError(422, "INVALID_ROOM", "默认回答的 Bot 不在群聊中");
        if (bot.respondTo !== "room_rules") throw new HttpError(422, "INVALID_ROOM", "该 Bot 仅被 @ 时回答，不能设为默认回答者");
        room.replyMode = { kind: "bot", botMemberId: bot.id };
      }
    }
    if (input.autoHandoff) {
      const max = Number(input.autoHandoff.maxAutoTurns);
      if (![2, 3, 5].includes(max)) throw new HttpError(422, "INVALID_INPUT", "自动接龙次数只支持 2 / 3 / 5");
      room.autoHandoff = { enabled: input.autoHandoff.enabled === true, maxAutoTurns: max };
    }
    room.revision += 1;
    room.updatedAt = Date.now();
    this.persist().catch(() => undefined);
    this.broadcastTimeline(room);
    return this.roomView(room, actorId);
  }

  private botOwner(room: RoomRecord, botMemberId: string): string | undefined {
    const bot = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === botMemberId && m.state === "active");
    return bot?.ownerUserId;
  }

  private cancelBotTurns(room: RoomRecord, bot: BotMember, reason: string): void {
    for (const post of room.posts) {
      for (const turn of post.turns) {
        if (turn.botMemberId !== bot.id) continue;
        if (turn.status === "queued" || turn.status === "waiting_approval") {
          this.stoppedTurns.add(turn.id);
          this.deps.hostEvents.publish(bot.homeHostId, { type: "room.turn.stop", roomId: room.id, turnId: turn.id, botMemberId: bot.id, reason });
          turn.status = "stopped";
          turn.endedAt = Date.now();
          turn.handoffStopped = true;
        } else if (turn.status === "running") {
          this.stoppedTurns.add(turn.id);
          this.deps.hostEvents.publish(bot.homeHostId, { type: "room.turn.stop", roomId: room.id, turnId: turn.id, botMemberId: bot.id, reason });
          turn.status = "stopped";
          turn.endedAt = Date.now();
          turn.handoffStopped = true;
        }
      }
    }
    for (const entry of [...this.pendingApprovals.values()]) {
      if (entry.view.botId !== bot.botId || entry.ownerUserId !== bot.ownerUserId || entry.view.roomId !== room.id) continue;
      clearTimeout(entry.timer);
      this.pendingApprovals.delete(entry.view.id);
      entry.resolve(false);
      this.deps.events.publish(entry.ownerUserId, { type: "room.approval", roomId: room.id, approvalId: entry.view.id, resolved: true, approved: false });
    }
  }

  // ── 发帖与回合调度 ──────────────────────────────────────────────────────

  postMessage(
    actorId: string,
    roomId: string,
    input: {
      clientPostId?: string;
      text?: string;
      attachments?: SharedRoomAttachmentView[];
      replyToPostId?: string;
      mentionIds?: string[];
    },
  ): { room: SharedRoomView; post: SharedRoomPostView; reused?: boolean } {
    if (this.sqlite) return this.sqlite.postMessage(actorId, roomId, input);
    const { room } = this.requireUserMember(roomId, actorId);
    const text = String(input.text ?? "").trim();
    const attachments = Array.isArray(input.attachments)
      ? input.attachments
          .slice(0, 10)
          .map((entry) => normalizeAttachment(entry))
          .filter((entry): entry is SharedRoomAttachmentView => Boolean(entry))
      : [];
    if ((!text && attachments.length === 0) || text.length > 10_000) {
      throw new HttpError(422, "INVALID_INPUT", "消息长度需在 1..10000 字之间");
    }
    const clientPostId = String(input.clientPostId ?? "").trim().slice(0, 100) || "cp-" + randomUUID();
    const existing = room.posts.find((post) => post.authorUserId === actorId && post.clientPostId === clientPostId);
    if (existing) return { room: this.roomView(room, actorId), post: this.postView(room, existing, actorId), reused: true };
    const bots = room.members.filter((m): m is BotMember => m.kind === "bot" && m.state === "active");
    const mentionRoster = [
      ...room.members.filter((m): m is UserMember => m.kind === "user" && m.state === "active").map((m) => ({ nickname: m.nickname, kind: "user" as const, id: m.id })),
      ...bots.map((m) => ({ nickname: m.nickname, kind: "bot" as const, id: m.id })),
    ];
    const mentions = parseMentionTokens(text, mentionRoster);
    const validMentionIds = new Set(mentionRoster.map((entry) => entry.id));
    for (const rawId of Array.isArray(input.mentionIds) ? input.mentionIds.slice(0, 50) : []) {
      if (typeof rawId === "string" && validMentionIds.has(rawId) && !mentions.ids.includes(rawId)) {
        mentions.ids.push(rawId);
      }
    }
    if (room.replyMode.kind === "mentions" && !mentions.all && mentions.ids.length === 0) {
      throw new HttpError(422, "MENTION_REQUIRED", "这个群设置为仅被 @ 时回答，请先 @ 一位成员或 Bot");
    }
    let replyToPostId: string | undefined;
    if (typeof input.replyToPostId === "string" && input.replyToPostId.trim()) {
      const target = room.posts.find((entry) => entry.id === input.replyToPostId);
      if (!target) throw new HttpError(404, "POST_NOT_FOUND", "引用的消息不存在");
      if (target.deletedAt !== undefined) throw new HttpError(409, "POST_DELETED", "引用的消息已撤回");
      replyToPostId = target.id;
    }
    const now = Date.now();
    const post: PostRecord = {
      id: "sp-" + randomUUID(),
      clientPostId,
      seq: ++room.lastSeq,
      authorUserId: actorId,
      text,
      createdAt: now,
      turns: [],
      autoWoken: [],
      autoUsed: 0,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(replyToPostId ? { replyToPostId } : {}),
    };
    room.posts.push(post);
    room.updatedAt = now;
    const botMentioned = mentions.ids.filter((id) => bots.some((b) => b.id === id));
    let targets: BotMember[] = [];
    if (botMentioned.length > 0) {
      targets = bots.filter((b) => botMentioned.includes(b.id));
    } else if (!mentions.all) {
      const mode = room.replyMode;
      if (mode.kind === "bot") {
        const def = bots.find((b) => b.id === mode.botMemberId && b.respondTo === "room_rules");
        if (def) targets = [def];
      } else if (mode.kind === "all") {
        targets = bots.filter((b) => b.respondTo === "room_rules");
      }
    }
    const initial = new Set(targets.map((b) => b.id));
    for (const bot of targets) {
      const trigger: TurnRecord["trigger"] = botMentioned.includes(bot.id) ? "mention" : room.replyMode.kind === "all" ? "all" : "default";
      const turn: TurnRecord = {
        id: "st-" + randomUUID(),
        postId: post.id,
        botMemberId: bot.id,
        botId: bot.botId,
        ownerUserId: bot.ownerUserId,
        homeHostId: bot.homeHostId,
        sessionId: bot.sessionId,
        nickname: bot.nickname,
        trigger,
        status: "queued",
        text: "",
        createdAt: now,
        attempt: 1,
      };
      post.turns.push(turn);
      if (!this.botOnline(bot, room)) {
        turn.status = "skipped";
        turn.skipReason = "offline";
        turn.endedAt = now;
      } else {
        this.dispatchTurn(room, post, turn, bot);
      }
      initial.add(bot.id);
    }
    post.autoWoken = [...initial];
    void this.persist();
    this.broadcastTimeline(room);
    this.notifyRoomPostPush(room, post, actorId, mentions);
    return { room: this.roomView(room, actorId), post: this.postView(room, post, actorId) };
  }

  editMessage(actorId: string, roomId: string, postId: string, rawText: string): SharedRoomPostView {
    if (this.sqlite) return this.sqlite.editMessage(actorId, roomId, postId, rawText);
    const { room } = this.requireUserMember(roomId, actorId);
    const post = room.posts.find((entry) => entry.id === postId);
    if (!post) throw new HttpError(404, "POST_NOT_FOUND", "消息不存在");
    if (post.deletedAt !== undefined) throw new HttpError(409, "POST_DELETED", "消息已撤回，不能编辑");
    if (post.authorUserId !== actorId) throw new HttpError(403, "FORBIDDEN", "只能编辑自己的消息");
    const text = String(rawText ?? "").trim();
    if (!text || text.length > 10_000) throw new HttpError(422, "INVALID_INPUT", "消息长度需在 1..10000 字之间");
    post.text = text;
    post.editedAt = Date.now();
    room.updatedAt = post.editedAt;
    void this.persist();
    this.broadcastTimeline(room);
    return this.postView(room, post, actorId);
  }

  deleteMessage(actorId: string, roomId: string, postId: string): SharedRoomPostView {
    if (this.sqlite) return this.sqlite.deleteMessage(actorId, roomId, postId);
    const { room } = this.requireUserMember(roomId, actorId);
    const post = room.posts.find((entry) => entry.id === postId);
    if (!post) throw new HttpError(404, "POST_NOT_FOUND", "消息不存在");
    if (post.authorUserId !== actorId && room.ownerUserId !== actorId) {
      throw new HttpError(403, "FORBIDDEN", "只有发送者或群主可以撤回消息");
    }
    if (post.deletedAt !== undefined) return this.postView(room, post, actorId);
    const now = Date.now();
    post.deletedAt = now;
    post.deletedByUserId = actorId;
    for (const turn of post.turns) {
      if (turn.status === "queued" || turn.status === "running" || turn.status === "waiting_approval") {
        this.stoppedTurns.add(turn.id);
        this.deps.hostEvents.publish(turn.homeHostId, {
          type: "room.turn.stop",
          roomId: room.id,
          turnId: turn.id,
          botMemberId: turn.botMemberId,
          reason: "post_deleted",
        });
        turn.status = "stopped";
        turn.endedAt = now;
      }
    }
    for (const entry of [...this.pendingApprovals.values()]) {
      if (!post.turns.some((turn) => turn.id === entry.view.turnId)) continue;
      clearTimeout(entry.timer);
      pendingResolve(entry);
      this.deps.events.publish(entry.ownerUserId, {
        type: "room.approval",
        roomId: room.id,
        approvalId: entry.view.id,
        resolved: true,
        approved: false,
      });
    }
    room.updatedAt = now;
    void this.persist();
    this.broadcastTimeline(room);
    return this.postView(room, post, actorId);
  }

  reactMessage(actorId: string, roomId: string, postId: string, rawEmoji: string): SharedRoomPostView {
    if (this.sqlite) return this.sqlite.reactMessage(actorId, roomId, postId, rawEmoji);
    const { room } = this.requireUserMember(roomId, actorId);
    const post = room.posts.find((entry) => entry.id === postId);
    if (!post) throw new HttpError(404, "POST_NOT_FOUND", "消息不存在");
    if (post.deletedAt !== undefined) throw new HttpError(409, "POST_DELETED", "消息已撤回");
    const emoji = String(rawEmoji ?? "").trim();
    if (!emoji || emoji.length > 16 || /\s/.test(emoji)) {
      throw new HttpError(422, "INVALID_EMOJI", "表情回应不合法");
    }
    const reactions = post.reactions ?? {};
    const current = reactions[emoji] ?? [];
    const next = current.includes(actorId) ? current.filter((id) => id !== actorId) : [...current, actorId];
    if (next.length > 0) reactions[emoji] = next;
    else delete reactions[emoji];
    if (Object.keys(reactions).length > 0) post.reactions = reactions;
    else delete post.reactions;
    void this.persist();
    this.broadcastTimeline(room);
    return this.postView(room, post, actorId);
  }

  typing(actorId: string, roomId: string): void {
    if (this.sqlite) return this.sqlite.typing(actorId, roomId);
    const { room } = this.requireUserMember(roomId, actorId);
    const payload: GatewayEvent = {
      type: "room.typing",
      roomId: room.id,
      userId: actorId,
      name: this.userName(actorId),
      at: Date.now(),
    };
    for (const member of room.members) {
      if (member.kind !== "user" || member.state !== "active" || member.userId === actorId) continue;
      this.deps.events.publish(member.userId, payload);
    }
  }

  searchMessages(
    actorId: string,
    rawQuery: string,
    options: { roomId?: string; limit?: number } = {},
  ): SharedRoomSearchHit[] {
    if (this.sqlite) return this.sqlite.searchMessages(actorId, rawQuery, options);
    const query = String(rawQuery ?? "").trim().slice(0, 100);
    if (!query) return [];
    const queryLower = query.toLowerCase();
    const rooms = options.roomId
      ? [this.requireUserMember(options.roomId, actorId).room]
      : this.state.rooms.filter((room) => Boolean(this.activeUser(room, actorId)));
    const limitRaw = Number(options.limit ?? 50);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 100) : 50;
    const hits: SharedRoomSearchHit[] = [];
    for (const room of rooms) {
      const me = this.activeUser(room, actorId);
      if (!me) continue;
      for (const post of room.posts) {
        if (post.seq < me.joinedSeq || post.deletedAt !== undefined) continue;
        if (post.text.toLowerCase().includes(queryLower)) {
          hits.push({
            roomId: room.id,
            roomName: room.name,
            postId: post.id,
            seq: post.seq,
            kind: "post",
            authorName: this.userName(post.authorUserId),
            text: clip(post.text, 300),
            snippet: searchSnippet(post.text, queryLower),
            createdAt: post.createdAt,
          });
        }
        for (const turn of post.turns) {
          if (turn.status !== "done" || !turn.text.toLowerCase().includes(queryLower)) continue;
          const createdAt = turn.endedAt ?? turn.createdAt;
          hits.push({
            roomId: room.id,
            roomName: room.name,
            postId: post.id,
            seq: turn.replySeq ?? post.seq,
            kind: "reply",
            authorName: turn.nickname,
            text: clip(turn.text, 300),
            snippet: searchSnippet(turn.text, queryLower),
            createdAt,
          });
        }
      }
    }
    hits.sort((a, b) => b.createdAt - a.createdAt);
    return hits.slice(0, limit);
  }

  private transcriptFor(room: RoomRecord, bot: BotMember, currentPost: PostRecord): string {
    const lines: string[] = [];
    for (const notice of room.notices) {
      if (notice.seq >= bot.joinedSeq && notice.seq < currentPost.seq) lines.push(`[系统] ${notice.text}`);
    }
    const prior = room.posts.filter((post) => post.seq >= bot.joinedSeq && post.seq < currentPost.seq);
    type Line = { seq: number; text: string };
    const entries: Line[] = [];
    for (const post of prior) {
      entries.push({ seq: post.seq, text: `[${this.userName(post.authorUserId)}] ${clip(post.text, 1200)}` });
      for (const turn of post.turns) {
        if (turn.status === "done" && turn.replySeq !== undefined && turn.replySeq < currentPost.seq) {
          entries.push({ seq: turn.replySeq, text: `[${turn.nickname}（其他 Bot）] ${clip(turn.text, 1200)}` });
        }
      }
    }
    entries.sort((a, b) => a.seq - b.seq);
    lines.push(...entries.slice(-40).map((entry) => entry.text));
    lines.push(`[${this.userName(currentPost.authorUserId)}] ${clip(currentPost.text, 4000)}`);
    return lines.join("\n");
  }

  private dispatchTurn(room: RoomRecord, post: PostRecord, turn: TurnRecord, bot: BotMember): void {
    turn.status = "queued";
    const users = room.members.filter((m): m is UserMember => m.kind === "user" && m.state === "active");
    const job: SharedRoomTurnJob = {
      roomId: room.id,
      roomName: room.name,
      revision: room.revision,
      turnId: turn.id,
      attempt: turn.attempt,
      botId: turn.botId,
      botMemberId: turn.botMemberId,
      sessionId: turn.sessionId,
      ownerUserId: turn.ownerUserId,
      trigger: turn.trigger,
      rootPostId: post.id,
      rootSeq: post.seq,
      capabilityProfile: bot.capabilityProfile,
      promptText: post.text,
      transcript: this.transcriptFor(room, bot, post),
      participants: users.map((u) => this.userName(u.userId)).join("、"),
    };
    this.deps.hostEvents.publish(turn.homeHostId, { type: "room.turn.requested", job });
  }

  /** 启动/重连时补发仍在排队但未送达的回合（Host 端按 turnId 幂等）。 */
  redispatchPending(): void {
    if (this.sqlite) return this.sqlite.redispatchPending();
    for (const room of this.state.rooms) {
      for (const post of room.posts) {
        for (const turn of post.turns) {
          if (turn.status !== "queued") continue;
          const bot = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === turn.botMemberId && m.state === "active");
          if (!bot) continue;
          this.dispatchTurn(room, post, { ...turn }, bot);
        }
      }
    }
  }

  read(actorId: string, roomId: string, throughSeq: number): SharedRoomView {
    if (this.sqlite) return this.sqlite.read(actorId, roomId, throughSeq);
    const { room, member } = this.requireUserMember(roomId, actorId);
    const next = Math.min(Math.max(0, Math.floor(Number(throughSeq) || 0)), room.lastSeq);
    if (next > (room.reads[actorId] ?? 0) && next >= member.joinedSeq) {
      room.reads[actorId] = next;
      void this.persist();
      this.broadcastSummaries(room);
    }
    return this.roomView(room, actorId);
  }

  // ── Host 上报与审批 ────────────────────────────────────────────────────

  reportFromHost(hostId: string, ownerUserId: string, report: SharedRoomHostTurnReport): void {
    if (this.sqlite) return this.sqlite.reportFromHost(hostId, ownerUserId, report);
    const room = this.room(report.roomId);
    const found = this.findTurn(room, report.turnId);
    if (!found) throw new HttpError(404, "TURN_NOT_FOUND", "回合不存在");
    const { post, turn } = found;
    if (turn.homeHostId !== hostId || turn.ownerUserId !== ownerUserId) throw new HttpError(403, "FORBIDDEN", "Host 或 Bot 主人不匹配");
    if (this.stoppedTurns.has(turn.id)) return;
    const now = Date.now();
    if (report.status === "started") {
      if (turn.status !== "queued" && turn.status !== "running") return;
      turn.status = "running";
      turn.startedAt = now;
      this.persist().catch(() => undefined);
      this.broadcastTurn(room, post, turn);
      return;
    }
    if (report.status === "delta") {
      if (!report.delta || (turn.status !== "running" && turn.status !== "queued")) return;
      const wasQueued = turn.status === "queued";
      turn.status = "running";
      turn.startedAt = turn.startedAt ?? now;
      if (wasQueued) this.persist().catch(() => undefined);
      if (this.roomBelongs(room, turn)) {
        this.notifyRoom(room, { type: "room.turn.delta", roomId: room.id, turnId: turn.id, delta: report.delta });
      }
      return;
    }
    if (report.status === "waiting_approval") {
      turn.status = "waiting_approval";
      this.persist().catch(() => undefined);
      this.broadcastTurn(room, post, turn);
      return;
    }
    if (report.status === "completed") {
      if (turn.status === "stopped") return;
      turn.status = "done";
      turn.text = (report.text ?? "").trim() || "（无文字回复）";
      turn.endedAt = now;
      turn.replySeq = ++room.lastSeq;
      room.updatedAt = now;
      this.stoppedTurns.delete(turn.id);
      this.persist().catch(() => undefined);
      this.broadcastTurn(room, post, turn);
      this.broadcastTimeline(room);
      this.notifyRoomPush(this.activeRoomUserIds(room), {
        title: "hl · 群聊回复",
        body: `${turn.nickname} 在「${room.name}」：${clip(turn.text.replace(/\s+/g, " "), 120)}`,
        url: `/rooms/shared/${room.id}`,
        tag: `shared-room-${room.id}`,
      });
      this.commitHandoffs(room, post, turn);
      return;
    }
    if (report.status === "failed" || report.status === "interrupted" || report.status === "stopped") {
      turn.status = report.status;
      turn.endedAt = now;
      turn.errorMessage = report.errorMessage?.slice(0, 300);
      this.stoppedTurns.delete(turn.id);
      this.persist().catch(() => undefined);
      this.broadcastTurn(room, post, turn);
      this.broadcastTimeline(room);
    }
  }

  private roomBelongs(room: RoomRecord, turn: TurnRecord): boolean {
    return room.posts.some((post) => post.id === turn.postId);
  }

  private broadcastTurn(room: RoomRecord, post: PostRecord, turn: TurnRecord): void {
    for (const member of room.members) {
      if (member.kind !== "user" || member.state !== "active") continue;
      this.deps.events.publish(member.userId, { type: "room.turn", roomId: room.id, postId: post.id, turn: this.turnView(room, turn, member.userId) });
    }
    this.broadcastSummaries(room);
  }

  private commitHandoffs(room: RoomRecord, post: PostRecord, source: TurnRecord): void {
    if (!room.autoHandoff.enabled) return;
    const bots = room.members.filter((m): m is BotMember => m.kind === "bot" && m.state === "active");
    const roster = bots.map((m) => ({ nickname: m.nickname, kind: "bot" as const, id: m.id }));
    const mentions = parseMentionTokens(source.text, roster);
    for (const botMemberId of mentions.ids) {
      const bot = bots.find((b) => b.id === botMemberId);
      if (!bot || bot.id === source.botMemberId || !bot.allowBotHandoff || bot.respondTo !== "room_rules") continue;
      if (post.autoWoken.includes(bot.id)) continue;
      if (post.autoUsed >= room.autoHandoff.maxAutoTurns) break;
      if (!this.botOnline(bot, room)) {
        // 离线目标：不重放积压，只记录一次 skipped/offline
        if (!post.turns.some((t) => t.botMemberId === bot.id && t.trigger === "handoff")) {
          post.autoWoken.push(bot.id);
          const skipped: TurnRecord = {
            id: "st-" + randomUUID(),
            postId: post.id,
            botMemberId: bot.id,
            botId: bot.botId,
            ownerUserId: bot.ownerUserId,
            homeHostId: bot.homeHostId,
            sessionId: bot.sessionId,
            nickname: bot.nickname,
            trigger: "handoff",
            status: "skipped",
            skipReason: "offline",
            text: "",
            createdAt: Date.now(),
            parentTurnId: source.id,
            attempt: 1,
          };
          post.turns.push(skipped);
          this.broadcastTurn(room, post, skipped);
        }
        continue;
      }
      post.autoWoken.push(bot.id);
      post.autoUsed += 1;
      const next: TurnRecord = {
        id: "st-" + randomUUID(),
        postId: post.id,
        botMemberId: bot.id,
        botId: bot.botId,
        ownerUserId: bot.ownerUserId,
        homeHostId: bot.homeHostId,
        sessionId: bot.sessionId,
        nickname: bot.nickname,
        trigger: "handoff",
        status: "queued",
        text: "",
        createdAt: Date.now(),
        parentTurnId: source.id,
        attempt: 1,
      };
      post.turns.push(next);
      this.dispatchTurn(room, post, next, bot);
      this.broadcastTurn(room, post, next);
    }
  }

  createApprovalFromHost(
    hostId: string,
    ownerUserId: string,
    input: { roomId: string; turnId: string; botId: string; tool: string; risk: string; input: string },
  ): Promise<boolean> {
    if (this.sqlite) return this.sqlite.createApprovalFromHost(hostId, ownerUserId, input);
    const room = this.room(input.roomId);
    const found = this.findTurn(room, input.turnId);
    if (!found) throw new HttpError(404, "TURN_NOT_FOUND", "回合不存在");
    const { post, turn } = found;
    if (turn.homeHostId !== hostId || turn.ownerUserId !== ownerUserId) throw new HttpError(403, "FORBIDDEN", "Host 或 Bot 主人不匹配");
    if (this.stoppedTurns.has(turn.id)) return Promise.resolve(false);
    const botMember = room.members.find((m): m is BotMember => m.kind === "bot" && m.id === turn.botMemberId && m.state === "active");
    if (!botMember || turn.status === "stopped" || turn.status === "done" || turn.status === "failed") return Promise.resolve(false);
    // 同一回合已有待审批时复用（避免重复弹窗）
    const existing = [...this.pendingApprovals.values()].find((entry) => entry.view.turnId === turn.id);
    if (existing) return new Promise<boolean>((resolve) => {
      const original = existing.resolve;
      existing.resolve = (approved) => {
        original(approved);
        resolve(approved);
      };
    });
    const approval: SharedRoomApprovalView = {
      id: "sra-" + randomUUID(),
      roomId: room.id,
      turnId: turn.id,
      botId: turn.botId,
      botName: turn.nickname,
      tool: input.tool,
      risk: input.risk,
      input: clip(String(input.input ?? "{}"), 3000),
      createdAt: Date.now(),
      expiresAt: Date.now() + APPROVAL_TTL_MS,
    };
    turn.status = "waiting_approval";
    this.broadcastTurn(room, post, turn);
    this.deps.events.publish(ownerUserId, { type: "room.approval", roomId: room.id, approval });
    this.notifyRoomPush([ownerUserId], {
      title: "hl · 群聊待批准",
      body: `${approval.botName} 在「${room.name}」请求执行：${approval.tool}`,
      url: `/rooms/shared/${room.id}`,
      tag: `shared-room-approval-${approval.id}`,
    });
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (approved: boolean): void => {
        if (settled) return;
        settled = true;
        const current = this.pendingApprovals.get(approval.id);
        if (current) clearTimeout(current.timer);
        this.pendingApprovals.delete(approval.id);
        resolve(approved);
      };
      const timer = setTimeout(() => {
        finish(false);
        this.deps.events.publish(ownerUserId, { type: "room.approval", roomId: room.id, approvalId: approval.id, resolved: true, approved: false });
        const live = this.findTurn(room, turn.id);
        if (live && live.turn.status === "waiting_approval") {
          live.turn.status = "running";
          this.persist().catch(() => undefined);
          this.broadcastTurn(room, live.post, live.turn);
        } else {
          this.persist().catch(() => undefined);
        }
      }, APPROVAL_TTL_MS);
      timer.unref?.();
      this.pendingApprovals.set(approval.id, { view: approval, resolve: finish, timer, hostId, ownerUserId });
      this.persist().catch(() => undefined);
    });
  }

  resolveApproval(userId: string, approvalId: string, approved: boolean): void {
    if (this.sqlite) return this.sqlite.resolveApproval(userId, approvalId, approved);
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) throw new HttpError(404, "APPROVAL_NOT_FOUND", "审批不存在或已处理");
    if (pending.ownerUserId !== userId) throw new HttpError(403, "NOT_BOT_OWNER", "只有 Bot 主人可以处理该审批");
    const room = this.room(pending.view.roomId);
    const found = this.findTurn(room, pending.view.turnId);
    clearTimeout(pending.timer);
    this.pendingApprovals.delete(approvalId);
    pending.resolve(approved);
    this.deps.events.publish(userId, { type: "room.approval", roomId: room.id, approvalId, resolved: true, approved });
    if (found && found.turn.status === "waiting_approval") {
      found.turn.status = "running";
      this.broadcastTurn(room, found.post, found.turn);
    }
    this.persist().catch(() => undefined);
  }

  pendingApprovalViews(userId: string): SharedRoomApprovalView[] {
    if (this.sqlite) return this.sqlite.pendingApprovalViews(userId);
    return [...this.pendingApprovals.values()].filter((entry) => entry.ownerUserId === userId).map((entry) => entry.view);
  }

  async flush(): Promise<void> {
    if (this.sqlite) {
      await this.sqlite.flush();
      return;
    }
    this.shutdown();
    await this.writeChain.catch(() => undefined);
  }

  shutdown(): void {
    if (this.sqlite) {
      this.sqlite.shutdown();
      return;
    }
    for (const entry of this.pendingApprovals.values()) {
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
    this.pendingApprovals.clear();
    if (this.persistence) {
      // 清除 SQLite 中尚未处理的审批快照；同步保存，flush 会等待 writeChain。
      this.persist().catch(() => undefined);
    }
  }
}

function pendingResolve(entry: PendingApproval): void {
  entry.resolve(false);
}

export function sharedRoomUser(userName: (id: string) => string, userId: string): string {
  return userName(userId);
}
