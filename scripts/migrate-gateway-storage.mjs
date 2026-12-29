#!/usr/bin/env node
/**
 * 将 Gateway 的 JSON 状态文件导入 SQLite 基线存储。
 *
 * 用法：
 *   node --import ./scripts/workspace-ts-loader.mjs scripts/migrate-gateway-storage.mjs [选项]
 *   node --import ./scripts/workspace-ts-loader.mjs scripts/migrate-gateway-storage.mjs --data-dir ./data --dry-run
 *
 * 选项：
 *   --data-dir <dir>  Gateway 数据目录（默认 HL_GATEWAY_DATA 或 ~/.hl/gateway）
 *   --db <path>       SQLite 文件路径（默认 <dataDir>/gateway.sqlite）
 *   --dry-run         在事务中演练并回滚，不写入数据库/schema（不创建新数据库文件）
 *   --backup          迁移前把 dataDir 下 JSON（以及已存在的 SQLite）复制到
 *                     <dataDir>/backups/pre-sqlite-<timestamp>/
 *   --help, -h        显示帮助
 *
 * 只读取 JSON 源文件，绝不修改它们。stdout 输出 JSON 报告；错误/备份信息输出到 stderr。
 * 有 errors 时退出码为 1。
 */
import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteDatabase } from "../packages/gateway/src/storage/database.ts";
import {
  backupGatewayJsonFiles,
  importGatewayJsonToSqlite,
} from "../packages/gateway/src/storage/import-json.ts";

const HELP = [
  "用法: node --import ./scripts/workspace-ts-loader.mjs scripts/migrate-gateway-storage.mjs [选项]",
  "  --data-dir <dir>  Gateway 数据目录（默认 HL_GATEWAY_DATA 或 ~/.hl/gateway）",
  "  --db <path>       SQLite 数据库路径（默认 <dataDir>/gateway.sqlite）",
  "  --dry-run         演练导入并在事务结束时回滚，不写入数据",
  "  --backup          迁移前备份 JSON 与已有 SQLite 到 <dataDir>/backups/pre-sqlite-<timestamp>/",
  "  --help, -h        显示帮助",
].join("\n");

function parseArgs(argv) {
  const options = {
    dataDir: process.env.HL_GATEWAY_DATA || path.join(os.homedir(), ".hl", "gateway"),
    dbPath: null,
    dryRun: false,
    backup: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`参数 ${arg} 缺少值`);
      i += 1;
      return value;
    };
    switch (arg) {
      case "--data-dir":
        options.dataDir = path.resolve(next());
        break;
      case "--db":
        options.dbPath = path.resolve(next());
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--backup":
        options.backup = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  if (!options.dbPath) {
    options.dbPath = path.join(options.dataDir, "gateway.sqlite");
  }
  return options;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(HELP);
    return;
  }
  if (!existsSync(options.dataDir) || !statSync(options.dataDir).isDirectory()) {
    throw new Error(`Gateway 数据目录不存在: ${options.dataDir}`);
  }

  if (options.backup) {
    if (options.dryRun) {
      console.error("dry-run 模式不执行备份（未写入任何文件）");
    } else {
      const backup = backupGatewayJsonFiles({ dataDir: options.dataDir, dbPath: options.dbPath });
      console.error(
        `已备份 ${backup.files.length} 个 JSON 文件${backup.sqliteBackup ? " 与现有 SQLite" : ""} 到 ${backup.backupDir}`,
      );
    }
  }

  let db;
  let inMemory = false;
  if (options.dryRun && !existsSync(options.dbPath)) {
    db = new SqliteDatabase(":memory:");
    inMemory = true;
  } else {
    db = new SqliteDatabase(options.dbPath);
  }

  try {
    const report = importGatewayJsonToSqlite({
      dataDir: options.dataDir,
      db,
      dryRun: options.dryRun,
    });
    console.log(JSON.stringify(report, null, 2));
    if (inMemory) {
      console.error("dry-run: 数据库文件不存在，使用内存数据库演练（未创建文件）");
    }
    for (const error of report.errors) {
      console.error(`错误: ${error}`);
    }
    if (report.errors.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
