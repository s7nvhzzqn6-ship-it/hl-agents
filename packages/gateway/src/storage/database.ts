import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";

/** Values accepted by prepared statement bindings. Keep aligned with node:sqlite's SQLInputValue. */
export type SqlValue = null | number | bigint | string | Uint8Array;

export interface SqliteDatabaseOptions {
  /** How long SQLite waits for a locked database before failing (milliseconds). */
  busyTimeoutMs?: number;
  /** Enable PRAGMA foreign_keys (default true). */
  foreignKeys?: boolean;
  /** Use WAL journal mode for file-backed databases (default true). In-memory DBs ignore this. */
  wal?: boolean;
}

export interface RunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface HealthCheckResult {
  ok: boolean;
  sqliteVersion?: string;
  journalMode?: string;
  foreignKeys?: boolean;
  error?: string;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;

function toNumber(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}

/**
 * Thin synchronous wrapper around node:sqlite's DatabaseSync.
 *
 * Repository methods are async to keep the interface portable to network databases,
 * but the underlying SQLite driver executes synchronously. `transaction(fn)` therefore
 * expects a synchronous callback; nested calls use SAVEPOINT so a repository method
 * that opens its own transaction can safely run inside an outer transaction.
 */
export class SqliteDatabase {
  readonly path: string;
  private readonly db: DatabaseSync;
  private depth = 0;

  constructor(filePath = ":memory:", options: SqliteDatabaseOptions = {}) {
    if (!filePath || typeof filePath !== "string") {
      throw new Error("SqliteDatabase requires a file path or ':memory:'");
    }
    this.path = filePath;
    const isMemory = filePath === ":memory:" || filePath.startsWith("file::memory:");
    if (!isMemory && !filePath.startsWith("file:")) {
      mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    }

    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    if (!Number.isFinite(busyTimeoutMs) || busyTimeoutMs < 0) {
      throw new Error(`Invalid busyTimeoutMs: ${String(busyTimeoutMs)}`);
    }

    this.db = new DatabaseSync(filePath);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${Math.floor(busyTimeoutMs)}`);
      this.db.exec(`PRAGMA foreign_keys = ${options.foreignKeys === false ? "OFF" : "ON"}`);
      if (!isMemory && options.wal !== false) {
        this.db.exec("PRAGMA journal_mode = WAL");
      }
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get isOpen(): boolean {
    return this.db.isOpen;
  }

  get inTransaction(): boolean {
    return this.db.isTransaction;
  }

  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  /** Run a parameterized statement that returns no rows. */
  run(sql: string, ...params: SqlValue[]): RunResult {
    const result = this.db.prepare(sql).run(...params);
    return {
      changes: toNumber(result.changes),
      lastInsertRowid: toNumber(result.lastInsertRowid),
    };
  }

  /** Run a parameterized query and return the first row, if any. */
  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...params);
    return row as unknown as T | undefined;
  }

  /** Run a parameterized query and return all rows. */
  all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[] {
    return this.db.prepare(sql).all(...params) as unknown as T[];
  }

  /**
   * Execute `fn` atomically. Uses BEGIN IMMEDIATE for the outer transaction and
   * SAVEPOINT for nested calls. Rolls back on throw and rethrows the original error.
   *
   * The callback must be synchronous: awaiting inside would let other operations
   * interleave on the single SQLite connection while the transaction is open.
   */
  transaction<T>(fn: () => T): T {
    if (!this.db.isOpen) {
      throw new Error("Cannot start transaction on a closed SQLite database");
    }
    if (fn.constructor.name === "AsyncFunction") {
      throw new Error("SqliteDatabase.transaction requires a synchronous callback");
    }

    const isOuter = this.depth === 0;
    const savepoint = `hl_sp_${this.depth}`;
    if (isOuter) {
      this.db.exec("BEGIN IMMEDIATE");
    } else {
      this.db.exec(`SAVEPOINT ${savepoint}`);
    }
    this.depth += 1;

    let result: T;
    try {
      result = fn();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new Error("SqliteDatabase.transaction callback must be synchronous (returned a Promise)");
      }
    } catch (error) {
      this.depth -= 1;
      try {
        if (isOuter) {
          this.db.exec("ROLLBACK");
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        }
      } catch {
        // Preserve the original error.
      }
      throw error;
    }

    this.depth -= 1;
    try {
      if (isOuter) {
        this.db.exec("COMMIT");
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
    } catch (error) {
      if (isOuter) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Ignore rollback failures; surface the commit error.
        }
      }
      throw error;
    }
    return result;
  }

  /**
   * Create a standalone, consistent copy of this database at `targetPath` using
   * VACUUM INTO. An existing target file is replaced. Cannot run inside a transaction.
   */
  backupTo(targetPath: string): void {
    if (!targetPath || typeof targetPath !== "string") {
      throw new Error("backupTo requires a non-empty target path");
    }
    if (!this.db.isOpen) {
      throw new Error("Cannot back up a closed SQLite database");
    }
    if (this.depth > 0 || this.db.isTransaction) {
      throw new Error("backupTo cannot run inside a transaction");
    }
    const resolvedTarget = path.resolve(targetPath);
    const isMemorySource = this.path === ":memory:" || this.path.startsWith("file::memory:");
    if (!isMemorySource && resolvedTarget === path.resolve(this.path)) {
      throw new Error("backupTo target must differ from the source database path");
    }
    mkdirSync(path.dirname(resolvedTarget), { recursive: true });
    rmSync(resolvedTarget, { force: true });
    rmSync(`${resolvedTarget}-wal`, { force: true });
    rmSync(`${resolvedTarget}-shm`, { force: true });

    const escaped = resolvedTarget.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  healthCheck(): HealthCheckResult {
    try {
      if (!this.db.isOpen) {
        return { ok: false, error: "Database is closed" };
      }
      const versionRow = this.db.prepare("SELECT sqlite_version() AS version").get() as
        | Record<string, unknown>
        | undefined;
      const journalRow = this.db.prepare("PRAGMA journal_mode").get() as
        | Record<string, unknown>
        | undefined;
      const fkRow = this.db.prepare("PRAGMA foreign_keys").get() as
        | Record<string, unknown>
        | undefined;
      const journalMode = journalRow ? String(journalRow.journal_mode ?? "") : "";
      const foreignKeys = fkRow ? Number(fkRow.foreign_keys) === 1 : false;
      return {
        ok: true,
        sqliteVersion: versionRow ? String(versionRow.version ?? "") : "",
        journalMode,
        foreignKeys,
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}
