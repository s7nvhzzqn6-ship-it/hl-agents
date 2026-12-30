import type { Migration } from "./migrations.ts";
import { pushAuditRuntimeMigration } from "./push-audit-schema.ts";
import { gatewayRoomsMigrations } from "./rooms-migrations.ts";

export { pushAuditRuntimeMigration };

/**
 * PushHub / AuditLog SQLite 运行时所需的完整迁移列表：
 * 基线 1 + 账号会话 2 + Host 3 + DM 4 + Social 5 + Rooms 6 + Push/Audit 7 + 群聊消息扩展 8。
 * 由于群聊消息扩展必须排在 7 之后且不能跳号，`gatewayRoomsMigrations` 已包含迁移 7，
 * 这里直接复用同一套完整迁移列表，避免单独使用 Rooms 后再合并 Push/Audit 时出现乱序。
 */
export const gatewayPushAuditMigrations: readonly Migration[] = Object.freeze([...gatewayRoomsMigrations]);
