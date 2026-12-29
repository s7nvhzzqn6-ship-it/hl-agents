import type { SqliteDatabase } from "./database.ts";

export interface Migration {
  version: number;
  name: string;
  up(db: SqliteDatabase): void;
}

const INITIAL_SCHEMA_SQL = `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL DEFAULT 'user',
  password_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  user_agent TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_sessions_user_id ON sessions(user_id);
CREATE INDEX idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE hosts (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  version TEXT,
  endpoint TEXT,
  secret_hash TEXT,
  desktop_control_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  last_heartbeat_at TEXT
);
CREATE INDEX idx_hosts_owner_user_id ON hosts(owner_user_id);
CREATE INDEX idx_hosts_desktop_control_user_id ON hosts(desktop_control_user_id);

CREATE TABLE host_members (
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (host_id, user_id)
);
CREATE INDEX idx_host_members_user_id ON host_members(user_id);

CREATE TABLE host_invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  used_at TEXT,
  used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TEXT
);
CREATE INDEX idx_host_invites_host_id ON host_invites(host_id);
CREATE INDEX idx_host_invites_created_by ON host_invites(created_by);

CREATE TABLE friend_groups (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, name)
);
CREATE INDEX idx_friend_groups_user_id ON friend_groups(user_id);

CREATE TABLE friends (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id TEXT REFERENCES friend_groups(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'accepted',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, friend_user_id),
  CHECK (user_id <> friend_user_id)
);
CREATE INDEX idx_friends_friend_user_id ON friends(friend_user_id);
CREATE INDEX idx_friends_group_id ON friends(group_id);

CREATE TABLE friend_requests (
  id TEXT PRIMARY KEY,
  from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  responded_at TEXT,
  CHECK (from_user_id <> to_user_id)
);
CREATE INDEX idx_friend_requests_to_user ON friend_requests(to_user_id, status);
CREATE INDEX idx_friend_requests_from_user ON friend_requests(from_user_id, status);

CREATE TABLE blocks (
  blocker_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (blocker_user_id, blocked_user_id),
  CHECK (blocker_user_id <> blocked_user_id)
);
CREATE INDEX idx_blocks_blocked_user_id ON blocks(blocked_user_id);

CREATE TABLE dm_conversations (
  id TEXT PRIMARY KEY,
  user_a TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (user_a, user_b),
  CHECK (user_a <> user_b)
);
CREATE INDEX idx_dm_conversations_user_a ON dm_conversations(user_a);
CREATE INDEX idx_dm_conversations_user_b ON dm_conversations(user_b);

CREATE TABLE dm_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES dm_conversations(id) ON DELETE CASCADE,
  sender_type TEXT NOT NULL,
  sender_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  sender_bot_id TEXT,
  on_behalf_of_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  content TEXT NOT NULL,
  client_message_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_dm_messages_conversation_time ON dm_messages(conversation_id, created_at, id);
CREATE UNIQUE INDEX idx_dm_messages_client_message_id
  ON dm_messages(conversation_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
CREATE INDEX idx_dm_messages_sender_user_id ON dm_messages(sender_user_id);

CREATE TABLE dm_reads (
  conversation_id TEXT NOT NULL REFERENCES dm_conversations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_message_id TEXT,
  read_at TEXT NOT NULL,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE outbox_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  dispatched_at TEXT
);
CREATE INDEX idx_outbox_events_pending ON outbox_events(seq) WHERE dispatched_at IS NULL;
`;

export const initialSchemaMigration: Migration = {
  version: 1,
  name: "initial_enterprise_baseline",
  up(db: SqliteDatabase): void {
    db.exec(INITIAL_SCHEMA_SQL);
  },
};

export const baselineMigrations: readonly Migration[] = Object.freeze([initialSchemaMigration]);

interface AppliedMigrationRow {
  version: number | bigint;
  name: string;
  applied_at: string;
}

interface SchemaMigrationRecord {
  version: number;
  name: string;
  appliedAt: string;
}

export class MigrationRunner {
  private readonly db: SqliteDatabase;
  private readonly migrations: readonly Migration[];

  constructor(db: SqliteDatabase, migrations: readonly Migration[] = baselineMigrations) {
    this.db = db;
    const sorted = [...migrations].sort((a, b) => a.version - b.version);
    const seen = new Set<number>();
    for (const migration of sorted) {
      if (!Number.isInteger(migration.version) || migration.version <= 0) {
        throw new Error(`Invalid migration version: ${String(migration.version)} (${migration.name})`);
      }
      if (!migration.name) {
        throw new Error(`Migration ${migration.version} is missing a name`);
      }
      if (seen.has(migration.version)) {
        throw new Error(`Duplicate migration version: ${migration.version}`);
      }
      seen.add(migration.version);
    }
    this.migrations = Object.freeze(sorted);
  }

  /** Create the schema_migrations bookkeeping table if it does not exist. */
  ensureTable(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      )
    `);
  }

  applied(): SchemaMigrationRecord[] {
    this.ensureTable();
    const rows = this.db.all<AppliedMigrationRow>(
      "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC",
    );
    return rows.map((row) => ({
      version: Number(row.version),
      name: String(row.name),
      appliedAt: String(row.applied_at),
    }));
  }

  pending(): Migration[] {
    const appliedVersions = new Set(this.applied().map((row) => row.version));
    return this.migrations.filter((migration) => !appliedVersions.has(migration.version));
  }

  /**
   * Apply pending migrations in ascending version order, each inside its own
   * transaction. Returns the versions applied by this call.
   */
  migrate(): number[] {
    this.ensureTable();
    const appliedRows = this.applied();
    const appliedByVersion = new Map<number, SchemaMigrationRecord>();
    let maxApplied = 0;
    for (const row of appliedRows) {
      appliedByVersion.set(row.version, row);
      if (row.version > maxApplied) maxApplied = row.version;
    }

    const appliedNow: number[] = [];
    for (const migration of this.migrations) {
      const existing = appliedByVersion.get(migration.version);
      if (existing) {
        if (existing.name !== migration.name) {
          throw new Error(
            `Migration ${migration.version} name mismatch: database has "${existing.name}", code has "${migration.name}"`,
          );
        }
        continue;
      }
      if (migration.version < maxApplied) {
        throw new Error(
          `Migration ${migration.version} (${migration.name}) is out of order: higher version ${maxApplied} is already applied`,
        );
      }

      const appliedAt = new Date().toISOString();
      this.db.transaction(() => {
        migration.up(this.db);
        this.db.run(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
          migration.version,
          migration.name,
          appliedAt,
        );
      });
      appliedByVersion.set(migration.version, {
        version: migration.version,
        name: migration.name,
        appliedAt,
      });
      if (migration.version > maxApplied) maxApplied = migration.version;
      appliedNow.push(migration.version);
    }
    return appliedNow;
  }
}

export function migrateBaseline(db: SqliteDatabase): number[] {
  return new MigrationRunner(db).migrate();
}
