import type { SqliteDatabase } from "./database.ts";
import type { Migration } from "./migrations.ts";
import { gatewayRoomsMigrations } from "./rooms-migrations.ts";

/**
 * 增量迁移 7：为 PushHub / AuditLog SQLite 运行时补充持久化表。
 *
 * - push_vapid：单行 VAPID 配置（公钥/私钥/subject），避免重启时重新生成密钥；
 * - push_subscriptions：Web Push 设备订阅（endpoint 唯一，订阅密钥放在 JSON 中）；
 * - audit_log：管理员审计日志（保留最近 N 条由运行时按 maxEntries 裁剪）。
 */
export const pushAuditRuntimeMigration: Migration = {
  version: 7,
  name: "push_audit_runtime_state",
  up(db: SqliteDatabase): void {
    db.exec(`
      CREATE TABLE push_vapid (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        public_key TEXT NOT NULL,
        private_key TEXT NOT NULL,
        subject TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        subscription_json TEXT NOT NULL,
        user_agent TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_push_subscriptions_user_id ON push_subscriptions(user_id);

      CREATE TABLE audit_log (
        id TEXT PRIMARY KEY,
        action TEXT NOT NULL,
        actor_user_id TEXT,
        actor_name TEXT,
        target_type TEXT,
        target_id TEXT,
        ip TEXT,
        detail_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_audit_log_created_at ON audit_log(created_at, id);
    `);
  },
};

/**
 * PushHub / AuditLog SQLite 运行时所需的完整迁移列表：基线 1 + 账号会话 2 +
 * Host 运行时 3 + DM 运行时 4 + Social 运行时 5 + Rooms 运行时 6 +
 * Push/Audit 运行时 7。
 */
export const gatewayPushAuditMigrations: readonly Migration[] = Object.freeze([
  ...gatewayRoomsMigrations,
  pushAuditRuntimeMigration,
]);
