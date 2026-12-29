import type { SqliteDatabase } from "./database.ts";
import type { Migration } from "./migrations.ts";
import { gatewayMigrations } from "./sqlite-auth.ts";

/**
 * 增量迁移 3：为 HostStore SQLite 运行时补充基线 hosts 表缺失的在线状态、
 * Bot 摘要，以及用户主电脑映射表（hosts / host_members / host_invites 沿用基线）。
 */
export const hostsRuntimeMigration: Migration = {
  version: 3,
  name: "hosts_runtime_state",
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE hosts ADD COLUMN status TEXT NOT NULL DEFAULT 'online';
      ALTER TABLE hosts ADD COLUMN bots_json TEXT;

      CREATE TABLE host_homes (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX idx_host_homes_host_id ON host_homes(host_id);
    `);
  },
};

/** HostStore SQLite 运行时所需的完整迁移列表：基线 1 + 账号会话 2 + Host 运行时 3。 */
export const gatewayHostMigrations: readonly Migration[] = Object.freeze([
  ...gatewayMigrations,
  hostsRuntimeMigration,
]);
