#!/usr/bin/env node
/**
 * 从 Gateway 数据快照恢复 JSON 文件。
 *
 * 用法：
 *   node scripts/restore-gateway-backup.mjs --data-dir /var/lib/hl-gateway --backup latest
 *   node scripts/restore-gateway-backup.mjs --data-dir /var/lib/hl-gateway --list
 *
 * 默认数据目录取 HL_GATEWAY_DATA 或 ~/.hl/gateway。
 * 恢复前会把当前 JSON 复制到 <dataDir>/pre-restore-<时间戳>/ 作为安全副本；
 * 对 manifest 中带 sha256 的条目会先校验再写入，任一校验失败则整体中止。
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

function parseArgs(argv) {
  const options = {
    dataDir: process.env.HL_GATEWAY_DATA || path.join(os.homedir(), ".hl", "gateway"),
    backup: "latest",
    listOnly: false,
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
      case "--backup":
        options.backup = next();
        break;
      case "--latest":
        options.backup = "latest";
        break;
      case "--list":
        options.listOnly = true;
        break;
      case "--help":
      case "-h":
        console.log(
          [
            "用法: node scripts/restore-gateway-backup.mjs [选项]",
            "  --data-dir <dir>      Gateway 数据目录（默认 HL_GATEWAY_DATA 或 ~/.hl/gateway）",
            "  --list                列出可用备份",
            "  --backup <id|latest>  要恢复的备份目录（默认 latest）",
          ].join("\n"),
        );
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

async function listBackups(backupRoot) {
  let names;
  try {
    names = await readdir(backupRoot);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names.sort().reverse()) {
    const dir = path.join(backupRoot, name);
    try {
      const info = await stat(dir);
      if (!info.isDirectory()) continue;
      let manifest = null;
      try {
        manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
      } catch {
        manifest = null;
      }
      out.push({ id: name, dir, manifest });
    } catch {
      // ignore
    }
  }
  return out;
}

async function atomicWrite(file, data) {
  const temp = `${file}.${process.pid}.restore.tmp`;
  await writeFile(temp, data, { mode: 0o600 });
  // Windows 上目标文件被短暂打开时 rename 会抛 EPERM/EBUSY，退避重试
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temp, file);
      return;
    } catch (error) {
      const code = error && typeof error === "object" ? error.code : undefined;
      if (!["EPERM", "EBUSY", "EACCES"].includes(code) || attempt >= 11) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, 10 * (attempt + 1))));
    }
  }
}

function manifestEntries(manifest) {
  if (!manifest || typeof manifest !== "object") return [];
  if (Array.isArray(manifest.entries)) return manifest.entries;
  if (Array.isArray(manifest.files)) return manifest.files.map((name) => ({ name }));
  return [];
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const backupRoot = path.join(options.dataDir, "backups");
  const backups = await listBackups(backupRoot);
  if (options.listOnly) {
    if (backups.length === 0) {
      console.log("没有可用备份");
      return;
    }
    for (const backup of backups) {
      const manifest = backup.manifest;
      console.log(
        `${backup.id}\t${manifest?.reason ?? "unknown"}\t${manifest?.createdAt ?? ""}\t${(manifest?.files ?? []).length} files`,
      );
    }
    return;
  }
  if (backups.length === 0) throw new Error(`没有可用备份：${backupRoot}`);
  // latest 只从 manifest 完整且至少有一个文件的备份里选，避免选中备份中断留下的空目录
  const usable = backups.filter((backup) => manifestEntries(backup.manifest).length > 0);
  const selected = options.backup === "latest"
    ? usable[0]
    : backups.find((backup) => backup.id === options.backup);
  if (!selected) {
    throw new Error(
      options.backup === "latest"
        ? `没有可用备份（最新目录缺少有效 manifest）：${backupRoot}`
        : `找不到备份：${options.backup}`,
    );
  }
  const manifest = selected.manifest;
  const entries = manifestEntries(manifest);
  if (entries.length === 0) throw new Error(`备份 manifest 为空：${selected.dir}`);

  const verified = [];
  for (const entry of entries) {
    if (!entry || typeof entry.name !== "string") continue;
    if (!entry.name.endsWith(".json") || entry.name.includes("/") || entry.name.includes("\\")) continue;
    const source = path.join(selected.dir, entry.name);
    const data = await readFile(source);
    if (typeof entry.sha256 === "string") {
      const actual = createHash("sha256").update(data).digest("hex");
      if (actual !== entry.sha256) {
        throw new Error(`备份文件校验失败：${entry.name}（期望 ${entry.sha256}，实际 ${actual}）`);
      }
    }
    if (typeof entry.size === "number" && data.length !== entry.size) {
      throw new Error(`备份文件大小不符：${entry.name}`);
    }
    verified.push({ name: entry.name, data });
  }
  if (verified.length === 0) throw new Error(`备份中没有可恢复的 JSON 文件：${selected.dir}`);

  const safetyDir = path.join(options.dataDir, `pre-restore-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  await mkdir(safetyDir, { recursive: true, mode: 0o700 });
  let currentNames = [];
  try {
    currentNames = (await readdir(options.dataDir)).filter((name) => name.endsWith(".json"));
  } catch {
    // dataDir 全新时无需安全副本
  }
  for (const name of currentNames) {
    await copyFile(path.join(options.dataDir, name), path.join(safetyDir, name)).catch(() => undefined);
  }
  for (const item of verified) {
    await atomicWrite(path.join(options.dataDir, item.name), item.data);
  }
  console.log(`已从备份 ${selected.id} 恢复 ${verified.length} 个文件：${verified.map((item) => item.name).join(", ")}`);
  console.log(`恢复前的数据副本：${safetyDir}`);
  console.log("请重启服务：systemctl restart hl-gateway");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
