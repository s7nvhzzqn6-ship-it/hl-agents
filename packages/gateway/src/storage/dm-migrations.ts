import type { SqliteDatabase } from "./database.ts";
import type { Migration } from "./migrations.ts";
import { gatewayHostMigrations } from "./host-migrations.ts";

/**
 * 增量迁移 4：为 DM 运行时补充基线 dm_conversations 缺失的参与者偏好 JSON
 * （静音/归档/隐藏/Bot 授权/冷却/每日上限），并补充 Bot 回复与已读清理索引。
 *
 * 基线 dm_messages 上的 client_message_id 唯一索引仅按 conversation_id 去重，
 * 比 JSON DmStore 的幂等键（同一会话 + 同一发送者 + clientMessageId）更严格；
 * 这里替换为按发送者作用域的唯一索引，保留更精确的幂等语义。
 */
export const dmRuntimeMigration: Migration = {
  version: 4,
  name: "dm_runtime_state",
  up(db: SqliteDatabase): void {
    db.exec(`
      ALTER TABLE dm_conversations ADD COLUMN prefs_json TEXT;

      DROP INDEX IF EXISTS idx_dm_messages_client_message_id;
      CREATE UNIQUE INDEX idx_dm_messages_client_message_id
        ON dm_messages(
          conversation_id,
          sender_type,
          COALESCE(sender_user_id, ''),
          COALESCE(sender_bot_id, ''),
          client_message_id
        )
        WHERE client_message_id IS NOT NULL;

      CREATE INDEX idx_dm_messages_bot_reply
        ON dm_messages(conversation_id, sender_type, on_behalf_of_user_id, created_at);
      CREATE INDEX idx_dm_conversations_updated_at ON dm_conversations(updated_at);
      CREATE INDEX idx_dm_reads_user_id ON dm_reads(user_id);
    `);
  },
};

/** DmStore SQLite 运行时所需的完整迁移列表：基线 1 + 账号会话 2 + Host 运行时 3 + DM 运行时 4。 */
export const gatewayDmMigrations: readonly Migration[] = Object.freeze([
  ...gatewayHostMigrations,
  dmRuntimeMigration,
]);
