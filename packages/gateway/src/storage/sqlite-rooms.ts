/**
 * SQLite 版 SharedRoomStore 运行时适配器。
 *
 * 通过持久化后端把 SharedRoomStore 的内存状态（房间、用户/Bot 成员、邀请、
 * 帖子/通知时间线、Bot 回合与审批快照、已读游标）同步到迁移 6 新增的表中。
 * 公开方法全部委托给共享的 SharedRoomStore 核心逻辑，因此返回结构、错误码、
 * 排序与权限校验与 JSON 版保持完全一致；多行状态变化在单个事务中原子写入。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type {
  SharedBotCapability,
  SharedBotRespondTo,
  SharedMyBotOption,
  SharedRoomApprovalView,
  SharedRoomCreateInput,
  SharedRoomAttachmentView,
  SharedRoomHostTurnReport,
  SharedRoomInviteView,
  SharedRoomPostView,
  SharedRoomSearchHit,
  SharedRoomSummary,
  SharedRoomTimelineView,
  SharedRoomUpdateInput,
  SharedRoomView,
} from "@hl/contracts";
import type {
  BotMember,
  InviteRecord,
  MemberRecord,
  NoticeRecord,
  PostRecord,
  RoomRecord,
  SharedRoomApprovalSnapshot,
  SharedRoomDeps,
  SharedRoomPersistence,
  SharedRoomState,
  TurnRecord,
  UserMember,
} from "../rooms.ts";
import { SharedRoomStore } from "../rooms.ts";
import type { SqliteDatabase } from "./database.ts";
import { MigrationRunner } from "./migrations.ts";
import { gatewayRoomsMigrations } from "./rooms-migrations.ts";

// ---------------------------------------------------------------------------
// 通用解析辅助
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function optionalTimestampMs(value: unknown): number | undefined {
  const parsed = parseTimestampMs(value);
  return parsed === null ? undefined : parsed;
}

function finiteNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  if (typeof value === "string" && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return fallback;
}

function integerNumber(value: unknown, fallback: number): number {
  const num = finiteNumber(value, fallback);
  return Math.trunc(num);
}

function booleanValue(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "bigint") return Number(value) !== 0;
  if (typeof value === "string") {
    if (value === "1" || value.toLowerCase() === "true") return true;
    if (value === "0" || value.toLowerCase() === "false") return false;
  }
  return fallback;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function parseReplyMode(raw: unknown): RoomRecord["replyMode"] {
  if (typeof raw !== "string" || !raw) return { kind: "mentions" };
  try {
    const parsed = JSON.parse(raw) as unknown;
    return normalizeReplyMode(parsed);
  } catch {
    return { kind: "mentions" };
  }
}

function normalizeReplyMode(value: unknown): RoomRecord["replyMode"] {
  if (isRecord(value)) {
    if (value.kind === "mentions") return { kind: "mentions" };
    if (value.kind === "all") return { kind: "all" };
    if (value.kind === "bot" && typeof value.botMemberId === "string" && value.botMemberId) {
      return { kind: "bot", botMemberId: value.botMemberId };
    }
  }
  return { kind: "mentions" };
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// 行类型与写入/读取
// ---------------------------------------------------------------------------

interface RoomRow {
  id: string;
  name: string;
  owner_user_id: string;
  revision: number | bigint;
  reply_mode_json: string;
  auto_handoff_enabled: number | bigint;
  auto_handoff_max_turns: number | bigint;
  created_at: number | bigint;
  updated_at: number | bigint;
  last_seq: number | bigint;
}

interface MemberRow {
  id: string;
  room_id: string;
  kind: string;
  user_id: string | null;
  bot_id: string | null;
  bot_name: string | null;
  owner_user_id: string | null;
  home_host_id: string | null;
  nickname: string;
  session_id: string | null;
  role: string | null;
  joined_seq: number | bigint;
  joined_at: number | bigint;
  state: string;
  respond_to: string | null;
  allow_bot_handoff: number | bigint | null;
  capability_profile: string | null;
}

interface InviteRow {
  id: string;
  kind: string;
  room_id: string;
  inviter_user_id: string;
  target_user_id: string;
  note: string | null;
  status: string;
  created_at: number | bigint;
  expires_at: number | bigint;
  ask_bot: number | bigint;
}

interface MessageRow {
  id: string;
  room_id: string;
  kind: string;
  seq: number | bigint;
  author_user_id: string | null;
  client_post_id: string | null;
  text: string;
  created_at: number | bigint;
  auto_woken_json: string | null;
  auto_used: number | bigint;
  attachments_json?: string | null;
  reply_to_post_id?: string | null;
  edited_at?: number | bigint | null;
  deleted_at?: number | bigint | null;
  deleted_by_user_id?: string | null;
  reactions_json?: string | null;
}

function parseAttachmentsJson(raw: unknown): SharedRoomAttachmentView[] | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const result: SharedRoomAttachmentView[] = [];
    for (const item of parsed) {
      const entry = isRecord(item) ? item : null;
      const id = entry ? nonEmptyString(entry.id) : null;
      const name = entry ? nonEmptyString(entry.name) : null;
      const mime = entry ? nonEmptyString(entry.mime) : null;
      if (!entry || !id || !name || !mime) continue;
      const kind = entry.kind === "image" || entry.kind === "video" ? entry.kind : "file";
      const width = typeof entry.width === "number" && Number.isFinite(entry.width) ? Math.round(entry.width) : undefined;
      const height = typeof entry.height === "number" && Number.isFinite(entry.height) ? Math.round(entry.height) : undefined;
      const durationMs =
        typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) ? Math.round(entry.durationMs) : undefined;
      result.push({
        id,
        name,
        mime,
        size: Math.max(0, Math.round(finiteNumber(entry.size, 0))),
        kind,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    }
    return result.length > 0 ? result : undefined;
  } catch {
    return undefined;
  }
}

function parseReactionsJson(raw: unknown): Record<string, string[]> | undefined {
  const parsed = parseJsonObject(raw);
  const result: Record<string, string[]> = {};
  for (const [emoji, value] of Object.entries(parsed)) {
    if (!Array.isArray(value)) continue;
    const ids = value.filter((item): item is string => typeof item === "string" && item.length > 0);
    if (ids.length > 0) result[emoji] = ids;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

interface TurnRow {
  id: string;
  room_id: string;
  post_id: string;
  bot_member_id: string;
  bot_id: string;
  owner_user_id: string;
  home_host_id: string;
  session_id: string;
  nickname: string;
  trigger: string;
  status: string;
  text: string;
  created_at: number | bigint;
  started_at: number | bigint | null;
  ended_at: number | bigint | null;
  error_message: string | null;
  skip_reason: string | null;
  parent_turn_id: string | null;
  attempt: number | bigint;
  reply_seq: number | bigint | null;
  handoff_stopped: number | bigint;
}

function mapTurnRow(row: TurnRow, postId: string): TurnRecord {
  const startedAt = optionalTimestampMs(row.started_at);
  const endedAt = optionalTimestampMs(row.ended_at);
  const replySeqRaw = row.reply_seq === null || row.reply_seq === undefined ? undefined : Number(row.reply_seq);
  return {
    id: String(row.id),
    postId,
    botMemberId: String(row.bot_member_id),
    botId: String(row.bot_id),
    ownerUserId: String(row.owner_user_id),
    homeHostId: String(row.home_host_id),
    sessionId: String(row.session_id),
    nickname: String(row.nickname),
    trigger: String(row.trigger) as TurnRecord["trigger"],
    status: String(row.status) as TurnRecord["status"],
    text: String(row.text ?? ""),
    createdAt: optionalTimestampMs(row.created_at) ?? 0,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
    ...(row.skip_reason ? { skipReason: String(row.skip_reason) as TurnRecord["skipReason"] } : {}),
    ...(row.parent_turn_id ? { parentTurnId: String(row.parent_turn_id) } : {}),
    attempt: Math.max(1, integerNumber(row.attempt, 1)),
    ...(replySeqRaw !== undefined && Number.isFinite(replySeqRaw) ? { replySeq: replySeqRaw } : {}),
    ...(booleanValue(row.handoff_stopped) ? { handoffStopped: true } : {}),
  };
}

function mapMemberRow(row: MemberRow): MemberRecord | null {
  if (row.kind === "user") {
    const userId = row.user_id ? String(row.user_id) : "";
    if (!userId) return null;
    const state = row.state === "left" || row.state === "removed" ? row.state : "active";
    const member: UserMember = {
      id: String(row.id),
      kind: "user",
      userId,
      nickname: String(row.nickname),
      role: row.role === "owner" ? "owner" : "member",
      joinedSeq: integerNumber(row.joined_seq, 0),
      joinedAt: optionalTimestampMs(row.joined_at) ?? 0,
      state,
    };
    return member;
  }
  if (row.kind === "bot") {
    const botId = row.bot_id ? String(row.bot_id) : "";
    const ownerUserId = row.owner_user_id ? String(row.owner_user_id) : "";
    const homeHostId = row.home_host_id ? String(row.home_host_id) : "";
    if (!botId || !ownerUserId) return null;
    const member: BotMember = {
      id: String(row.id),
      kind: "bot",
      botId,
      botName: row.bot_name ? String(row.bot_name) : botId,
      ownerUserId,
      homeHostId,
      nickname: String(row.nickname),
      sessionId: row.session_id ? String(row.session_id) : "",
      joinedSeq: integerNumber(row.joined_seq, 0),
      joinedAt: optionalTimestampMs(row.joined_at) ?? 0,
      respondTo: row.respond_to === "room_rules" ? "room_rules" : "mention_only",
      allowBotHandoff: booleanValue(row.allow_bot_handoff, false),
      capabilityProfile: row.capability_profile === "full" ? "full" : "safe",
      state: row.state === "removed" ? "removed" : "active",
    };
    return member;
  }
  return null;
}

function mapInviteRow(row: InviteRow): InviteRecord | null {
  const kind = String(row.kind);
  const status = String(row.status);
  if (kind !== "user_invite" && kind !== "bot_request" && kind !== "owner_transfer") return null;
  if (
    status !== "pending" &&
    status !== "accepted" &&
    status !== "declined" &&
    status !== "revoked" &&
    status !== "expired"
  ) {
    return null;
  }
  return {
    id: String(row.id),
    kind,
    roomId: String(row.room_id),
    inviterUserId: String(row.inviter_user_id),
    targetUserId: String(row.target_user_id),
    ...(row.note ? { note: String(row.note) } : {}),
    status,
    createdAt: optionalTimestampMs(row.created_at) ?? 0,
    expiresAt: optionalTimestampMs(row.expires_at) ?? 0,
    ...(booleanValue(row.ask_bot) ? { askBot: true } : {}),
  };
}

export function loadRoomsState(db: SqliteDatabase): SharedRoomState {
  const roomRows = db.all<RoomRow>(
    "SELECT id, name, owner_user_id, revision, reply_mode_json, auto_handoff_enabled, auto_handoff_max_turns, created_at, updated_at, last_seq FROM rooms ORDER BY sort_order ASC, rowid ASC",
  );
  const rooms: RoomRecord[] = [];
  for (const roomRow of roomRows) {
    const roomId = String(roomRow.id);
    const members: MemberRecord[] = [];
    const memberRows = db.all<MemberRow>(
      "SELECT id, room_id, kind, user_id, bot_id, bot_name, owner_user_id, home_host_id, nickname, session_id, role, joined_seq, joined_at, state, respond_to, allow_bot_handoff, capability_profile FROM room_members WHERE room_id = ? ORDER BY sort_order ASC, rowid ASC",
      roomId,
    );
    for (const memberRow of memberRows) {
      const member = mapMemberRow(memberRow);
      if (member) members.push(member);
    }

    const posts: PostRecord[] = [];
    const notices: NoticeRecord[] = [];
    const messageRows = db.all<MessageRow>(
      "SELECT id, room_id, kind, seq, author_user_id, client_post_id, text, created_at, auto_woken_json, auto_used, attachments_json, reply_to_post_id, edited_at, deleted_at, deleted_by_user_id, reactions_json FROM room_messages WHERE room_id = ? ORDER BY sort_order ASC, rowid ASC",
      roomId,
    );
    for (const messageRow of messageRows) {
      if (messageRow.kind === "notice") {
        notices.push({
          id: String(messageRow.id),
          seq: integerNumber(messageRow.seq, 0),
          text: String(messageRow.text),
          createdAt: optionalTimestampMs(messageRow.created_at) ?? 0,
        });
        continue;
      }
      if (messageRow.kind !== "post") continue;
      const postId = String(messageRow.id);
      const turns: TurnRecord[] = [];
      const turnRows = db.all<TurnRow>(
        "SELECT id, room_id, post_id, bot_member_id, bot_id, owner_user_id, home_host_id, session_id, nickname, trigger, status, text, created_at, started_at, ended_at, error_message, skip_reason, parent_turn_id, attempt, reply_seq, handoff_stopped FROM room_turns WHERE post_id = ? ORDER BY sort_order ASC, rowid ASC",
        postId,
      );
      for (const turnRow of turnRows) turns.push(mapTurnRow(turnRow, postId));
      const attachments = parseAttachmentsJson(messageRow.attachments_json);
      const editedAt = optionalTimestampMs(messageRow.edited_at);
      const deletedAt = optionalTimestampMs(messageRow.deleted_at);
      const reactions = parseReactionsJson(messageRow.reactions_json);
      posts.push({
        id: postId,
        clientPostId: messageRow.client_post_id ? String(messageRow.client_post_id) : "",
        seq: integerNumber(messageRow.seq, 0),
        authorUserId: messageRow.author_user_id ? String(messageRow.author_user_id) : "",
        text: String(messageRow.text),
        createdAt: optionalTimestampMs(messageRow.created_at) ?? 0,
        turns,
        autoWoken: parseStringArray(messageRow.auto_woken_json),
        autoUsed: integerNumber(messageRow.auto_used, 0),
        ...(attachments ? { attachments } : {}),
        ...(messageRow.reply_to_post_id ? { replyToPostId: String(messageRow.reply_to_post_id) } : {}),
        ...(editedAt !== undefined ? { editedAt } : {}),
        ...(deletedAt !== undefined ? { deletedAt } : {}),
        ...(messageRow.deleted_by_user_id ? { deletedByUserId: String(messageRow.deleted_by_user_id) } : {}),
        ...(reactions ? { reactions } : {}),
      });
    }

    const reads: Record<string, number> = {};
    const readRows = db.all<{ user_id: string; last_read_seq: number | bigint }>(
      "SELECT user_id, last_read_seq FROM room_reads WHERE room_id = ? ORDER BY rowid ASC",
      roomId,
    );
    for (const readRow of readRows) reads[String(readRow.user_id)] = integerNumber(readRow.last_read_seq, 0);

    rooms.push({
      id: roomId,
      name: String(roomRow.name),
      ownerUserId: String(roomRow.owner_user_id),
      revision: Math.max(1, integerNumber(roomRow.revision, 1)),
      members,
      replyMode: parseReplyMode(roomRow.reply_mode_json),
      autoHandoff: {
        enabled: booleanValue(roomRow.auto_handoff_enabled, true),
        maxAutoTurns: integerNumber(roomRow.auto_handoff_max_turns, 3),
      },
      createdAt: optionalTimestampMs(roomRow.created_at) ?? 0,
      updatedAt: optionalTimestampMs(roomRow.updated_at) ?? 0,
      lastSeq: integerNumber(roomRow.last_seq, 0),
      posts,
      notices,
      reads,
    });
  }

  const invites: InviteRecord[] = [];
  const inviteRows = db.all<InviteRow>(
    "SELECT id, kind, room_id, inviter_user_id, target_user_id, note, status, created_at, expires_at, ask_bot FROM room_invites ORDER BY sort_order ASC, rowid ASC",
  );
  for (const inviteRow of inviteRows) {
    const invite = mapInviteRow(inviteRow);
    if (invite) invites.push(invite);
  }
  return { rooms, invites };
}

export function writeRoomsState(
  db: SqliteDatabase,
  state: SharedRoomState,
  approvals: SharedRoomApprovalSnapshot[],
): void {
  db.transaction(() => {
    db.run("DELETE FROM room_approvals");
    db.run("DELETE FROM room_turns");
    db.run("DELETE FROM room_messages");
    db.run("DELETE FROM room_reads");
    db.run("DELETE FROM room_members");
    db.run("DELETE FROM room_invites");
    db.run("DELETE FROM rooms");

    let roomOrder = 0;
    const roomIds = new Set<string>();
    for (const room of state.rooms) {
      roomIds.add(room.id);
      db.run(
        "INSERT INTO rooms (id, name, owner_user_id, revision, reply_mode_json, auto_handoff_enabled, auto_handoff_max_turns, created_at, updated_at, last_seq, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        room.id,
        room.name,
        room.ownerUserId,
        room.revision,
        JSON.stringify(room.replyMode),
        room.autoHandoff.enabled ? 1 : 0,
        room.autoHandoff.maxAutoTurns,
        room.createdAt,
        room.updatedAt,
        room.lastSeq,
        roomOrder,
      );
      roomOrder += 1;

      let memberOrder = 0;
      for (const member of room.members) {
        if (member.kind === "user") {
          db.run(
            "INSERT INTO room_members (id, room_id, kind, user_id, bot_id, bot_name, owner_user_id, home_host_id, nickname, session_id, role, joined_seq, joined_at, state, respond_to, allow_bot_handoff, capability_profile, sort_order) VALUES (?, ?, 'user', ?, NULL, NULL, NULL, NULL, ?, NULL, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
            member.id,
            room.id,
            member.userId,
            member.nickname,
            member.role,
            member.joinedSeq,
            member.joinedAt,
            member.state,
            memberOrder,
          );
        } else {
          db.run(
            "INSERT INTO room_members (id, room_id, kind, user_id, bot_id, bot_name, owner_user_id, home_host_id, nickname, session_id, role, joined_seq, joined_at, state, respond_to, allow_bot_handoff, capability_profile, sort_order) VALUES (?, ?, 'bot', NULL, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)",
            member.id,
            room.id,
            member.botId,
            member.botName,
            member.ownerUserId,
            member.homeHostId,
            member.nickname,
            member.sessionId,
            member.joinedSeq,
            member.joinedAt,
            member.state,
            member.respondTo,
            member.allowBotHandoff ? 1 : 0,
            member.capabilityProfile,
            memberOrder,
          );
        }
        memberOrder += 1;
      }
      writeRoomMessages(db, room);
      for (const [userId, seq] of Object.entries(room.reads ?? {})) {
        db.run(
          "INSERT INTO room_reads (room_id, user_id, last_read_seq) VALUES (?, ?, ?)",
          room.id,
          userId,
          Number.isFinite(seq) ? Math.trunc(seq) : 0,
        );
      }
    }
    writeRoomInvites(db, state.invites);
    writeRoomApprovals(db, approvals, roomIds);
  });
}

function writeRoomMessages(db: SqliteDatabase, room: RoomRecord): void {
  let postOrder = 0;
  for (const post of room.posts) {
    insertPostMessage(db, room.id, post, postOrder);
    postOrder += 1;
    insertPostTurns(db, room.id, post);
  }
  let noticeOrder = 0;
  for (const notice of room.notices) {
    insertNoticeMessage(db, room.id, notice, noticeOrder);
    noticeOrder += 1;
  }
}

const MESSAGE_INSERT_SQL =
  "INSERT INTO room_messages (id, room_id, kind, seq, author_user_id, client_post_id, text, created_at, auto_woken_json, auto_used, sort_order, attachments_json, reply_to_post_id, edited_at, deleted_at, deleted_by_user_id, reactions_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

function insertPostMessage(db: SqliteDatabase, roomId: string, post: PostRecord, order: number): void {
  db.run(
    MESSAGE_INSERT_SQL,
    post.id,
    roomId,
    "post",
    post.seq,
    post.authorUserId,
    post.clientPostId,
    post.text,
    post.createdAt,
    JSON.stringify(post.autoWoken ?? []),
    post.autoUsed ?? 0,
    order,
    post.attachments && post.attachments.length > 0 ? JSON.stringify(post.attachments) : null,
    post.replyToPostId ?? null,
    post.editedAt ?? null,
    post.deletedAt ?? null,
    post.deletedByUserId ?? null,
    post.reactions && Object.keys(post.reactions).length > 0 ? JSON.stringify(post.reactions) : null,
  );
}

function insertNoticeMessage(db: SqliteDatabase, roomId: string, notice: NoticeRecord, order: number): void {
  db.run(
    MESSAGE_INSERT_SQL,
    notice.id,
    roomId,
    "notice",
    notice.seq,
    null,
    null,
    notice.text,
    notice.createdAt,
    null,
    0,
    order,
    null,
    null,
    null,
    null,
    null,
    null,
  );
}

const TURN_COLUMNS =
  "id, room_id, post_id, bot_member_id, bot_id, owner_user_id, home_host_id, " +
  "session_id, nickname, trigger, status, text, created_at, started_at, ended_at, " +
  "error_message, skip_reason, parent_turn_id, attempt, reply_seq, handoff_stopped, " +
  "pending_dispatch, sort_order";
const TURN_PLACEHOLDERS = Array(23).fill("?").join(", ");
const TURN_INSERT_SQL = "INSERT INTO room_turns (" + TURN_COLUMNS + ") VALUES (" + TURN_PLACEHOLDERS + ")";

function insertPostTurns(db: SqliteDatabase, roomId: string, post: PostRecord): void {
  let order = 0;
  for (const turn of post.turns) {
    db.run(
      TURN_INSERT_SQL,
      turn.id,
      roomId,
      post.id,
      turn.botMemberId,
      turn.botId,
      turn.ownerUserId,
      turn.homeHostId,
      turn.sessionId,
      turn.nickname,
      turn.trigger,
      turn.status,
      turn.text,
      turn.createdAt,
      turn.startedAt ?? null,
      turn.endedAt ?? null,
      turn.errorMessage ?? null,
      turn.skipReason ?? null,
      turn.parentTurnId ?? null,
      turn.attempt,
      turn.replySeq ?? null,
      turn.handoffStopped ? 1 : 0,
      turn.status === "queued" ? 1 : 0,
      order,
    );
    order += 1;
  }
}

const INVITE_INSERT_SQL =
  "INSERT INTO room_invites (id, kind, room_id, inviter_user_id, target_user_id, note, status, created_at, expires_at, ask_bot, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

function writeRoomInvites(db: SqliteDatabase, invites: InviteRecord[]): void {
  let order = 0;
  for (const invite of invites) {
    db.run(
      INVITE_INSERT_SQL,
      invite.id,
      invite.kind,
      invite.roomId,
      invite.inviterUserId,
      invite.targetUserId,
      invite.note ?? null,
      invite.status,
      invite.createdAt,
      invite.expiresAt,
      invite.askBot ? 1 : 0,
      order,
    );
    order += 1;
  }
}

function placeholders(count: number): string {
  return Array(count).fill("?").join(", ");
}

const APPROVAL_INSERT_SQL =
  "INSERT INTO room_approvals (id, room_id, turn_id, bot_id, bot_name, tool, risk, " +
  "input, created_at, expires_at, host_id, owner_user_id, status, sort_order) VALUES (" +
  placeholders(14) + ")";

function writeRoomApprovals(
  db: SqliteDatabase,
  approvals: SharedRoomApprovalSnapshot[],
  roomIds: Set<string>,
): void {
  let order = 0;
  for (const approval of approvals) {
    const view = approval.view;
    if (!roomIds.has(view.roomId)) continue;
    db.run(
      APPROVAL_INSERT_SQL,
      view.id,
      view.roomId,
      view.turnId,
      view.botId,
      view.botName,
      view.tool,
      view.risk,
      view.input,
      view.createdAt,
      view.expiresAt,
      approval.hostId,
      approval.ownerUserId,
      "pending",
      order,
    );
    order += 1;
  }
}

export function createSqliteRoomsPersistence(db: SqliteDatabase): SharedRoomPersistence {
  return {
    load(): SharedRoomState {
      return loadRoomsState(db);
    },
    save(state: SharedRoomState, approvals: SharedRoomApprovalSnapshot[]): void {
      writeRoomsState(db, state, approvals);
    },
  };
}

export class SqliteRoomsStore {
  private readonly core: SharedRoomStore;

  constructor(db: SqliteDatabase, deps: SharedRoomDeps) {
    new MigrationRunner(db, gatewayRoomsMigrations).migrate();
    const cleanDeps: SharedRoomDeps = { ...deps };
    delete cleanDeps.database;
    this.core = new SharedRoomStore(cleanDeps, {
      persistence: createSqliteRoomsPersistence(db),
    });
    this.core.loadSyncFromPersistence();
  }

  async load(): Promise<void> {
    await this.core.load();
  }

  async flush(): Promise<void> {
    await this.core.flush();
  }

  shutdown(): void {
    this.core.shutdown();
  }

  roomView(
    room: Parameters<SharedRoomStore["roomView"]>[0],
    viewerId: string,
  ): SharedRoomView {
    return this.core.roomView(room, viewerId);
  }

  viewRoom(userId: string, roomId: string): SharedRoomView {
    return this.core.viewRoom(userId, roomId);
  }

  summary(
    room: Parameters<SharedRoomStore["summary"]>[0],
    userId: string,
  ): SharedRoomSummary | null {
    return this.core.summary(room, userId);
  }

  listSummaries(userId: string): SharedRoomSummary[] {
    return this.core.listSummaries(userId);
  }

  timeline(
    userId: string,
    roomId: string,
    beforeSeq?: number,
    limit = 30,
  ): SharedRoomTimelineView {
    return this.core.timeline(userId, roomId, beforeSeq, limit);
  }

  listInvites(userId: string): { incoming: SharedRoomInviteView[]; outgoing: SharedRoomInviteView[] } {
    return this.core.listInvites(userId);
  }

  createRoom(actorId: string, input: SharedRoomCreateInput): SharedRoomView {
    return this.core.createRoom(actorId, input);
  }

  inviteUsers(
    actorId: string,
    roomId: string,
    targetUserIds: string[],
    askBot = false,
    note?: string,
  ): SharedRoomInviteView[] {
    return this.core.inviteUsers(actorId, roomId, targetUserIds, askBot, note);
  }

  requestBotInvite(
    actorId: string,
    roomId: string,
    targetUserId: string,
    note?: string,
  ): SharedRoomInviteView {
    return this.core.requestBotInvite(actorId, roomId, targetUserId, note);
  }

  acceptInvite(
    userId: string,
    inviteId: string,
  ): SharedRoomView | { room: SharedRoomView; botRequest: SharedRoomInviteView } {
    return this.core.acceptInvite(userId, inviteId);
  }

  declineInvite(userId: string, inviteId: string): void {
    this.core.declineInvite(userId, inviteId);
  }

  revokeInvite(actorId: string, inviteId: string): void {
    this.core.revokeInvite(actorId, inviteId);
  }

  myBots(userId: string, roomId?: string): SharedMyBotOption[] {
    return this.core.myBots(userId, roomId);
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
    return this.core.inviteOwnBot(userId, roomId, botId, options);
  }

  updateBotSettings(
    userId: string,
    roomId: string,
    botMemberId: string,
    input: {
      nickname?: string;
      respondTo?: SharedBotRespondTo;
      allowBotHandoff?: boolean;
      capabilityProfile?: SharedBotCapability;
    },
  ): SharedRoomView {
    return this.core.updateBotSettings(userId, roomId, botMemberId, input);
  }

  stopTurn(actorId: string, roomId: string, turnId: string): SharedRoomView {
    return this.core.stopTurn(actorId, roomId, turnId);
  }

  retryTurn(actorId: string, roomId: string, turnId: string): SharedRoomView {
    return this.core.retryTurn(actorId, roomId, turnId);
  }

  removeBot(actorId: string, roomId: string, botMemberId: string): void {
    this.core.removeBot(actorId, roomId, botMemberId);
  }

  importTimeline(actorId: string, roomId: string, input: { items?: unknown }): SharedRoomView {
    return this.core.importTimeline(actorId, roomId, input);
  }

  removeUser(ownerId: string, roomId: string, targetUserId: string): void {
    this.core.removeUser(ownerId, roomId, targetUserId);
  }

  leaveRoom(userId: string, roomId: string): void {
    this.core.leaveRoom(userId, roomId);
  }

  requestTransfer(ownerId: string, roomId: string, targetUserId: string): SharedRoomInviteView {
    return this.core.requestTransfer(ownerId, roomId, targetUserId);
  }

  transferOwner(ownerId: string, roomId: string, targetUserId: string): void {
    this.core.transferOwner(ownerId, roomId, targetUserId);
  }

  dissolveRoom(ownerId: string, roomId: string): void {
    this.core.dissolveRoom(ownerId, roomId);
  }

  updateRoom(actorId: string, roomId: string, input: SharedRoomUpdateInput): SharedRoomView {
    return this.core.updateRoom(actorId, roomId, input);
  }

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
    return this.core.postMessage(actorId, roomId, input);
  }

  editMessage(actorId: string, roomId: string, postId: string, rawText: string): SharedRoomPostView {
    return this.core.editMessage(actorId, roomId, postId, rawText);
  }

  deleteMessage(actorId: string, roomId: string, postId: string): SharedRoomPostView {
    return this.core.deleteMessage(actorId, roomId, postId);
  }

  reactMessage(actorId: string, roomId: string, postId: string, rawEmoji: string): SharedRoomPostView {
    return this.core.reactMessage(actorId, roomId, postId, rawEmoji);
  }

  typing(actorId: string, roomId: string): void {
    this.core.typing(actorId, roomId);
  }

  searchMessages(
    actorId: string,
    rawQuery: string,
    options: { roomId?: string; limit?: number } = {},
  ): SharedRoomSearchHit[] {
    return this.core.searchMessages(actorId, rawQuery, options);
  }

  redispatchPending(): void {
    this.core.redispatchPending();
  }

  read(actorId: string, roomId: string, throughSeq: number): SharedRoomView {
    return this.core.read(actorId, roomId, throughSeq);
  }

  reportFromHost(hostId: string, ownerUserId: string, report: SharedRoomHostTurnReport): void {
    this.core.reportFromHost(hostId, ownerUserId, report);
  }

  createApprovalFromHost(
    hostId: string,
    ownerUserId: string,
    input: { roomId: string; turnId: string; botId: string; tool: string; risk: string; input: string },
  ): Promise<boolean> {
    return this.core.createApprovalFromHost(hostId, ownerUserId, input);
  }

  resolveApproval(userId: string, approvalId: string, approved: boolean): void {
    this.core.resolveApproval(userId, approvalId, approved);
  }

  pendingApprovalViews(userId: string): SharedRoomApprovalView[] {
    return this.core.pendingApprovalViews(userId);
  }
}

// ---------------------------------------------------------------------------
// 旧 JSON gateway-rooms.json → SQLite 的导入（仅在共享群聊表全部为空时执行）
// ---------------------------------------------------------------------------

export interface LegacyRoomsImportResult {
  rooms: number;
  members: number;
  bots: number;
  invites: number;
  messages: number;
  turns: number;
  skipped: number;
}

interface LegacyIdSets {
  rooms: Set<string>;
  members: Set<string>;
  messages: Set<string>;
  turns: Set<string>;
  invites: Set<string>;
}

function emptyImportResult(): LegacyRoomsImportResult {
  return { rooms: 0, members: 0, bots: 0, invites: 0, messages: 0, turns: 0, skipped: 0 };
}

function parseLegacyMember(entry: unknown, ids: LegacyIdSets): MemberRecord | null {
  if (!isRecord(entry)) return null;
  const id = nonEmptyString(entry.id);
  const kind = entry.kind;
  if (!id || ids.members.has(id)) return null;
  const nickname = typeof entry.nickname === "string" ? entry.nickname : "";
  const joinedSeq = integerNumber(entry.joinedSeq, 0);
  const joinedAt = parseTimestampMs(entry.joinedAt) ?? 0;
  if (kind === "user") {
    const userId = nonEmptyString(entry.userId);
    if (!userId) return null;
    const state = entry.state === "left" || entry.state === "removed" ? entry.state : "active";
    ids.members.add(id);
    return {
      id,
      kind: "user",
      userId,
      nickname: nickname || userId,
      role: entry.role === "owner" ? "owner" : "member",
      joinedSeq,
      joinedAt,
      state,
    };
  }
  if (kind === "bot") {
    const botId = nonEmptyString(entry.botId);
    const ownerUserId = nonEmptyString(entry.ownerUserId);
    if (!botId || !ownerUserId) return null;
    ids.members.add(id);
    return {
      id,
      kind: "bot",
      botId,
      botName: typeof entry.botName === "string" && entry.botName ? entry.botName : botId,
      ownerUserId,
      homeHostId: typeof entry.homeHostId === "string" ? entry.homeHostId : "",
      nickname: nickname || botId,
      sessionId: typeof entry.sessionId === "string" ? entry.sessionId : "",
      joinedSeq,
      joinedAt,
      respondTo: entry.respondTo === "room_rules" ? "room_rules" : "mention_only",
      allowBotHandoff: entry.allowBotHandoff === true,
      capabilityProfile: entry.capabilityProfile === "full" ? "full" : "safe",
      state: entry.state === "removed" ? "removed" : "active",
    };
  }
  return null;
}

const TURN_TRIGGERS = ["mention", "default", "all", "handoff"] as const;
const TURN_STATUSES = [
  "queued",
  "running",
  "waiting_approval",
  "done",
  "failed",
  "stopped",
  "skipped",
  "interrupted",
] as const;

function parseLegacyTurn(entry: unknown, postId: string, ids: LegacyIdSets): TurnRecord | null {
  if (!isRecord(entry)) return null;
  const id = nonEmptyString(entry.id);
  const botMemberId = nonEmptyString(entry.botMemberId);
  const botId = nonEmptyString(entry.botId);
  const ownerUserId = nonEmptyString(entry.ownerUserId);
  if (!id || !botMemberId || !botId || !ownerUserId || ids.turns.has(id)) return null;
  const trigger = TURN_TRIGGERS.find((value) => value === entry.trigger);
  const status = TURN_STATUSES.find((value) => value === entry.status);
  if (!trigger || !status) return null;
  const createdAt = parseTimestampMs(entry.createdAt);
  if (createdAt === null) return null;
  const startedAt = optionalTimestampMs(entry.startedAt);
  const endedAt = optionalTimestampMs(entry.endedAt);
  const skipReason =
    entry.skipReason === "offline" || entry.skipReason === "owner_left" || entry.skipReason === "not_allowed"
      ? entry.skipReason
      : undefined;
  const replySeqRaw = parseTimestampMs(entry.replySeq);
  ids.turns.add(id);
  return {
    id,
    postId,
    botMemberId,
    botId,
    ownerUserId,
    homeHostId: typeof entry.homeHostId === "string" ? entry.homeHostId : "",
    sessionId: typeof entry.sessionId === "string" ? entry.sessionId : "",
    nickname: typeof entry.nickname === "string" ? entry.nickname : botId,
    trigger,
    status,
    text: typeof entry.text === "string" ? entry.text : "",
    createdAt,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(typeof entry.errorMessage === "string" ? { errorMessage: entry.errorMessage } : {}),
    ...(skipReason ? { skipReason } : {}),
    ...(nonEmptyString(entry.parentTurnId) ? { parentTurnId: String(entry.parentTurnId) } : {}),
    attempt: Math.max(1, integerNumber(entry.attempt, 1)),
    ...(replySeqRaw !== null ? { replySeq: Math.trunc(replySeqRaw) } : {}),
    ...(entry.handoffStopped === true ? { handoffStopped: true } : {}),
  };
}

interface LegacyRoomParse {
  room: RoomRecord;
  members: number;
  bots: number;
  messages: number;
  turns: number;
  skipped: number;
}

function parseLegacyPost(
  entry: unknown,
  ids: LegacyIdSets,
  seenSeq: Set<number>,
): { post: PostRecord; turns: number; skipped: number } | null {
  if (!isRecord(entry)) return null;
  const id = nonEmptyString(entry.id);
  const authorUserId = nonEmptyString(entry.authorUserId);
  const seq = parseTimestampMs(entry.seq);
  const createdAt = parseTimestampMs(entry.createdAt);
  const text = typeof entry.text === "string" ? entry.text : null;
  if (!id || !authorUserId || seq === null || createdAt === null || text === null || ids.messages.has(id)) return null;
  if (seenSeq.has(seq)) return null;
  const turns: TurnRecord[] = [];
  let skipped = 0;
  const rawTurns = Array.isArray(entry.turns) ? entry.turns : [];
  for (const rawTurn of rawTurns) {
    const turn = parseLegacyTurn(rawTurn, id, ids);
    if (turn) turns.push(turn);
    else skipped += 1;
  }
  ids.messages.add(id);
  seenSeq.add(seq);
  const autoWoken = Array.isArray(entry.autoWoken)
    ? entry.autoWoken.filter((item): item is string => typeof item === "string")
    : [];
  return {
    post: {
      id,
      clientPostId: typeof entry.clientPostId === "string" ? entry.clientPostId : "",
      seq: Math.trunc(seq),
      authorUserId,
      text,
      createdAt,
      turns,
      autoWoken,
      autoUsed: Math.max(0, integerNumber(entry.autoUsed, 0)),
    },
    turns: turns.length,
    skipped,
  };
}

function parseLegacyNotice(
  entry: unknown,
  ids: LegacyIdSets,
  seenSeq: Set<number>,
): NoticeRecord | null {
  if (!isRecord(entry)) return null;
  const id = nonEmptyString(entry.id);
  const seq = parseTimestampMs(entry.seq);
  const createdAt = parseTimestampMs(entry.createdAt);
  const text = typeof entry.text === "string" ? entry.text : null;
  if (!id || seq === null || createdAt === null || text === null || ids.messages.has(id)) return null;
  if (seenSeq.has(seq)) return null;
  ids.messages.add(id);
  seenSeq.add(seq);
  return { id, seq: Math.trunc(seq), text, createdAt };
}

function parseLegacyRoom(entry: unknown, ids: LegacyIdSets): LegacyRoomParse | null {
  if (!isRecord(entry)) return null;
  const id = nonEmptyString(entry.id);
  const name = nonEmptyString(entry.name);
  const ownerUserId = nonEmptyString(entry.ownerUserId);
  if (!id || !name || !ownerUserId || ids.rooms.has(id)) return null;
  const createdAt = parseTimestampMs(entry.createdAt) ?? 0;
  const updatedAt = parseTimestampMs(entry.updatedAt) ?? createdAt;
  const rawAuto = isRecord(entry.autoHandoff) ? entry.autoHandoff : null;
  const maxAutoTurnsRaw = rawAuto ? integerNumber(rawAuto.maxAutoTurns, 3) : 3;
  const maxAutoTurns = maxAutoTurnsRaw > 0 ? maxAutoTurnsRaw : 3;
  let skipped = 0;
  const members: MemberRecord[] = [];
  let memberCount = 0;
  let botCount = 0;
  if (hasOwn(entry, "members") && !Array.isArray(entry.members)) skipped += 1;
  for (const rawMember of Array.isArray(entry.members) ? entry.members : []) {
    const member = parseLegacyMember(rawMember, ids);
    if (!member) {
      skipped += 1;
      continue;
    }
    members.push(member);
    if (member.kind === "user") memberCount += 1;
    else botCount += 1;
  }
  const seenSeq = new Set<number>();
  const posts: PostRecord[] = [];
  let messageCount = 0;
  let turnCount = 0;
  if (hasOwn(entry, "posts") && !Array.isArray(entry.posts)) skipped += 1;
  for (const rawPost of Array.isArray(entry.posts) ? entry.posts : []) {
    const parsed = parseLegacyPost(rawPost, ids, seenSeq);
    if (!parsed) {
      skipped += 1;
      continue;
    }
    posts.push(parsed.post);
    messageCount += 1;
    turnCount += parsed.turns;
    skipped += parsed.skipped;
  }
  const notices: NoticeRecord[] = [];
  if (hasOwn(entry, "notices") && !Array.isArray(entry.notices)) skipped += 1;
  for (const rawNotice of Array.isArray(entry.notices) ? entry.notices : []) {
    const notice = parseLegacyNotice(rawNotice, ids, seenSeq);
    if (!notice) {
      skipped += 1;
      continue;
    }
    notices.push(notice);
    messageCount += 1;
  }
  const reads: Record<string, number> = {};
  if (isRecord(entry.reads)) {
    for (const [userId, value] of Object.entries(entry.reads)) {
      if (!userId) continue;
      reads[userId] = Math.max(0, integerNumber(value, 0));
    }
  }
  ids.rooms.add(id);
  const maxSeq = Math.max(0, ...seenSeq);
  const rawLastSeq = parseTimestampMs(entry.lastSeq);
  const lastSeq = Math.max(rawLastSeq === null ? maxSeq : Math.trunc(rawLastSeq), maxSeq);
  return {
    room: {
      id,
      name,
      ownerUserId,
      revision: Math.max(1, integerNumber(entry.revision, 1)),
      members,
      replyMode: normalizeReplyMode(entry.replyMode),
      autoHandoff: {
        enabled: rawAuto ? booleanValue(rawAuto.enabled, true) : true,
        maxAutoTurns,
      },
      createdAt,
      updatedAt,
      lastSeq,
      posts,
      notices,
      reads,
    },
    members: memberCount,
    bots: botCount,
    messages: messageCount,
    turns: turnCount,
    skipped,
  };
}

const INVITE_KINDS = ["user_invite", "bot_request", "owner_transfer"] as const;
const INVITE_STATUSES = ["pending", "accepted", "declined", "revoked", "expired"] as const;

function parseLegacyInvite(entry: unknown, ids: LegacyIdSets): InviteRecord | null {
  if (!isRecord(entry)) return null;
  const id = nonEmptyString(entry.id);
  const kind = INVITE_KINDS.find((value) => value === entry.kind);
  const status = INVITE_STATUSES.find((value) => value === entry.status);
  const roomId = nonEmptyString(entry.roomId);
  const inviterUserId = nonEmptyString(entry.inviterUserId);
  const targetUserId = nonEmptyString(entry.targetUserId);
  const createdAt = parseTimestampMs(entry.createdAt);
  const expiresAt = parseTimestampMs(entry.expiresAt);
  if (
    !id || !kind || !status || !roomId || !inviterUserId || !targetUserId ||
    createdAt === null || expiresAt === null || ids.invites.has(id)
  ) {
    return null;
  }
  ids.invites.add(id);
  const note = typeof entry.note === "string" && entry.note ? entry.note : undefined;
  return {
    id,
    kind,
    roomId,
    inviterUserId,
    targetUserId,
    ...(note ? { note } : {}),
    status,
    createdAt,
    expiresAt,
    ...(entry.askBot === true ? { askBot: true } : {}),
  };
}

export function importLegacyRoomsJsonIfNeeded(options: {
  dataDir: string;
  db: SqliteDatabase;
}): LegacyRoomsImportResult | null {
  const { dataDir, db } = options;
  const file = path.join(dataDir, "gateway-rooms.json");
  if (!existsSync(file)) return null;
  new MigrationRunner(db, gatewayRoomsMigrations).migrate();
  const tables = [
    "rooms",
    "room_members",
    "room_invites",
    "room_messages",
    "room_turns",
    "room_reads",
    "room_approvals",
  ];
  let existingRows = 0;
  for (const table of tables) {
    const row = db.get<{ count: number | bigint }>("SELECT COUNT(*) AS count FROM " + table);
    existingRows += Number(row?.count ?? 0);
  }
  if (existingRows > 0) return null;
  const result = emptyImportResult();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    result.skipped += 1;
    return result;
  }
  if (!isRecord(raw)) {
    result.skipped += 1;
    return result;
  }
  const state: SharedRoomState = { rooms: [], invites: [] };
  const ids: LegacyIdSets = {
    rooms: new Set(),
    members: new Set(),
    messages: new Set(),
    turns: new Set(),
    invites: new Set(),
  };
  if (hasOwn(raw, "rooms") && !Array.isArray(raw.rooms)) result.skipped += 1;
  for (const entry of Array.isArray(raw.rooms) ? raw.rooms : []) {
    const parsed = parseLegacyRoom(entry, ids);
    if (!parsed) {
      result.skipped += 1;
      continue;
    }
    state.rooms.push(parsed.room);
    result.rooms += 1;
    result.members += parsed.members;
    result.bots += parsed.bots;
    result.messages += parsed.messages;
    result.turns += parsed.turns;
    result.skipped += parsed.skipped;
  }
  if (hasOwn(raw, "invites") && !Array.isArray(raw.invites)) result.skipped += 1;
  for (const entry of Array.isArray(raw.invites) ? raw.invites : []) {
    const invite = parseLegacyInvite(entry, ids);
    if (!invite) {
      result.skipped += 1;
      continue;
    }
    state.invites.push(invite);
    result.invites += 1;
  }
  if (state.rooms.length > 0 || state.invites.length > 0) {
    try {
      writeRoomsState(db, state, []);
    } catch {
      return { ...emptyImportResult(), skipped: Math.max(1, result.skipped) };
    }
  }
  return result;
}
