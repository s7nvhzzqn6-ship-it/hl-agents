import type { SqliteDatabase } from "./database.ts";
import type { Migration } from "./migrations.ts";
import { gatewayDmMigrations } from "./dm-migrations.ts";

/**
 * 增量迁移 5：为 SocialStore 的 SQLite 运行时补充基线社交表缺失的状态。
 *
 * 基线已有 friend_groups / friends / friend_requests / blocks，这里只做增量：
 * - friend_groups 增加排序号（order）；
 * - friends 增加好友备注、置顶与自定义排序（联系人偏好按方向存在各自行上）；
 * - friend_requests 增加 updated_at（基线只有 created_at / responded_at）；
 * - 新增 social_privacy 保存隐私设置；
 * - 新增 friend_invites 保存好友邀请（仅保存 token 的 sha256 哈希、过期/次数/撤销/接受者）。
 */
export const socialRuntimeMigration: Migration = {
  version: 5,
  name: "social_runtime_state",
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE friend_groups ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE friends ADD COLUMN remark TEXT;
      ALTER TABLE friends ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE friends ADD COLUMN sort_order REAL;
      ALTER TABLE friend_requests ADD COLUMN updated_at TEXT;

      CREATE INDEX idx_friend_groups_user_order ON friend_groups(user_id, sort_order);
      CREATE INDEX idx_friends_user_status ON friends(user_id, status);
      CREATE INDEX idx_friend_requests_pair
        ON friend_requests(from_user_id, to_user_id, status);

      CREATE TABLE social_privacy (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        searchable_by_handle INTEGER NOT NULL DEFAULT 1,
        request_policy TEXT NOT NULL DEFAULT 'everyone',
        show_online INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE friend_invites (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        max_uses INTEGER NOT NULL,
        used_count INTEGER NOT NULL DEFAULT 0,
        accepted_by_json TEXT,
        revoked_at TEXT
      );
      CREATE INDEX idx_friend_invites_owner ON friend_invites(owner_user_id, created_at);
      CREATE INDEX idx_friend_invites_expires ON friend_invites(expires_at);
    `);
  },
};

/** SocialStore SQLite 运行时所需的完整迁移列表：基线 1 + 账号会话 2 + Host 运行时 3 + DM 运行时 4 + Social 运行时 5。 */
export const gatewaySocialMigrations: readonly Migration[] = Object.freeze([
  ...gatewayDmMigrations,
  socialRuntimeMigration,
]);
