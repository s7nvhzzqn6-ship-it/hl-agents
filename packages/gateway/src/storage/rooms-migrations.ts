import type { SqliteDatabase } from "./database.ts";
import type { Migration } from "./migrations.ts";
import { pushAuditRuntimeMigration } from "./push-audit-schema.ts";
import { gatewaySocialMigrations } from "./social-migrations.ts";

/**
 * 增量迁移 6：为 SharedRoomStore 的 SQLite 运行时补充共享群聊表。
 *
 * 基线不包含共享群聊表。这里新增：
 * - rooms：房间元数据、回复模式、自动接龙配置、revision / lastSeq 与时间戳；
 * - room_members：用户成员与 Bot 成员（kind 字段区分，保留 joinedSeq / state 等）；
 * - room_invites：用户邀请、请求主人邀请 Bot、群主转交；
 * - room_messages：帖子与系统通知共用的时间线（seq 房间内唯一）；
 * - room_turns：Bot 回合状态、尝试次数、回复 seq、审批等待与待派发标记；
 * - room_reads：每个成员在房间内的已读游标；
 * - room_approvals：当前待处理的 Host 工具审批快照（仅元数据，不含敏感内容）。
 */
export const roomsRuntimeMigration: Migration = {
  version: 6,
  name: "rooms_runtime_state",
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        reply_mode_json TEXT NOT NULL,
        auto_handoff_enabled INTEGER NOT NULL DEFAULT 1,
        auto_handoff_max_turns INTEGER NOT NULL DEFAULT 3,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_rooms_owner_user_id ON rooms(owner_user_id);
      CREATE INDEX idx_rooms_updated_at ON rooms(updated_at);

      CREATE TABLE room_members (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('user', 'bot')),
        user_id TEXT,
        bot_id TEXT,
        bot_name TEXT,
        owner_user_id TEXT,
        home_host_id TEXT,
        nickname TEXT NOT NULL,
        session_id TEXT,
        role TEXT,
        joined_seq INTEGER NOT NULL DEFAULT 0,
        joined_at INTEGER NOT NULL,
        state TEXT NOT NULL,
        respond_to TEXT,
        allow_bot_handoff INTEGER,
        capability_profile TEXT,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_room_members_room_state ON room_members(room_id, state);
      CREATE INDEX idx_room_members_user_id ON room_members(user_id);
      CREATE INDEX idx_room_members_owner_user_id ON room_members(owner_user_id);

      CREATE TABLE room_invites (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        room_id TEXT NOT NULL,
        inviter_user_id TEXT NOT NULL,
        target_user_id TEXT NOT NULL,
        note TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        ask_bot INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_room_invites_room_id ON room_invites(room_id);
      CREATE INDEX idx_room_invites_target_status ON room_invites(target_user_id, status);
      CREATE INDEX idx_room_invites_inviter_user_id ON room_invites(inviter_user_id);

      CREATE TABLE room_messages (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('post', 'notice')),
        seq INTEGER NOT NULL,
        author_user_id TEXT,
        client_post_id TEXT,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        auto_woken_json TEXT,
        auto_used INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        UNIQUE (room_id, seq)
      );
      CREATE INDEX idx_room_messages_room_seq ON room_messages(room_id, seq);
      CREATE INDEX idx_room_messages_client_post ON room_messages(room_id, author_user_id, client_post_id);

      CREATE TABLE room_turns (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        post_id TEXT NOT NULL REFERENCES room_messages(id) ON DELETE CASCADE,
        bot_member_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        home_host_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        nickname TEXT NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        started_at INTEGER,
        ended_at INTEGER,
        error_message TEXT,
        skip_reason TEXT,
        parent_turn_id TEXT,
        attempt INTEGER NOT NULL DEFAULT 1,
        reply_seq INTEGER,
        handoff_stopped INTEGER NOT NULL DEFAULT 0,
        pending_dispatch INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_room_turns_post_id ON room_turns(post_id, sort_order);
      CREATE INDEX idx_room_turns_room_status ON room_turns(room_id, status);
      CREATE INDEX idx_room_turns_owner_user_id ON room_turns(owner_user_id);
      CREATE INDEX idx_room_turns_pending_dispatch ON room_turns(pending_dispatch) WHERE pending_dispatch = 1;

      CREATE TABLE room_reads (
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        last_read_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (room_id, user_id)
      );
      CREATE INDEX idx_room_reads_user_id ON room_reads(user_id);

      CREATE TABLE room_approvals (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        bot_id TEXT NOT NULL,
        bot_name TEXT NOT NULL,
        tool TEXT NOT NULL,
        risk TEXT NOT NULL,
        input TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        host_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        resolved_at INTEGER,
        sort_order INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_room_approvals_room_turn ON room_approvals(room_id, turn_id);
      CREATE INDEX idx_room_approvals_owner_status ON room_approvals(owner_user_id, status);
    `);
  },
};

/** 增量迁移 8：共享群聊消息附件、引用、编辑/撤回与表情回应（版本 7 已被 Push/Audit 迁移占用）。 */
export const roomsMessageExtrasMigration: Migration = {
  version: 8,
  name: "rooms_message_extras",
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE room_messages ADD COLUMN attachments_json TEXT;
      ALTER TABLE room_messages ADD COLUMN reply_to_post_id TEXT;
      ALTER TABLE room_messages ADD COLUMN edited_at INTEGER;
      ALTER TABLE room_messages ADD COLUMN deleted_at INTEGER;
      ALTER TABLE room_messages ADD COLUMN deleted_by_user_id TEXT;
      ALTER TABLE room_messages ADD COLUMN reactions_json TEXT;
    `);
  },
};

/**
 * SharedRoomStore SQLite 运行时所需的完整迁移列表：
 * 基线 1 + 账号会话 2 + Host 3 + DM 4 + Social 5 + Rooms 6 + Push/Audit 7 + 消息扩展 8。
 * 迁移 7 必须一并包含，保证只在 Rooms 场景建库后再次合并完整 Gateway 时不会出现版本乱序。
 */
export const gatewayRoomsMigrations: readonly Migration[] = Object.freeze([
  ...gatewaySocialMigrations,
  roomsRuntimeMigration,
  pushAuditRuntimeMigration,
  roomsMessageExtrasMigration,
]);
