import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export interface BackupBundle {
  schemaVersion: 1;
  createdAt: string;
  files: Array<{
    root: "web" | "bots" | "skills";
    path: string;
    data: string;
  }>;
}

export interface BackupRoots {
  dataDir: string;
  botsDir: string;
  skillsDir: string;
}

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

const SKIP_NAMES = new Set([
  "node_modules",
  ".cache",
  "tmp",
  "logs",
  "host.lock",
  "admin-token",
]);
const MAX_BACKUP_BYTES = 200 * 1024 * 1024;

function pendingFile(roots: BackupRoots): string {
  return path.join(path.dirname(roots.dataDir), "restore-pending.json");
}

function safeRelative(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new BackupError("invalid backup path");
  }
  const normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.split("/").some((part) => part === "..")) {
    throw new BackupError("backup path escapes root");
  }
  return normalized;
}

async function walk(
  dir: string,
  base: string,
  rootName: BackupBundle["files"][number]["root"],
  files: BackupBundle["files"],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_NAMES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // 只跳过 bots/<id>/learning；技能或知识库里同名的子目录仍然要备份。
      const relativeDir = path.relative(base, dir).replaceAll("\\", "/");
      if (
        rootName === "bots" &&
        entry.name === "learning" &&
        relativeDir.split("/").filter(Boolean).length === 1
      ) {
        continue;
      }
      await walk(full, base, rootName, files);
      continue;
    }
    if (!entry.isFile()) continue;
    const relative = path.relative(base, full).replaceAll("\\", "/");
    const data = await readFile(full);
    files.push({ root: rootName, path: relative, data: data.toString("base64") });
  }
}

export async function createBackup(roots: BackupRoots): Promise<BackupBundle> {
  const files: BackupBundle["files"] = [];
  await walk(roots.dataDir, roots.dataDir, "web", files);
  await walk(roots.botsDir, roots.botsDir, "bots", files);
  await walk(roots.skillsDir, roots.skillsDir, "skills", files);
  const size = files.reduce((sum, file) => sum + Buffer.byteLength(file.data, "base64"), 0);
  if (size > MAX_BACKUP_BYTES) {
    throw new BackupError("backup exceeds 200 MB");
  }
  return { schemaVersion: 1, createdAt: new Date().toISOString(), files };
}

export function validateBackup(value: unknown): BackupBundle {
  if (!value || typeof value !== "object") throw new BackupError("invalid backup");
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== 1 || !Array.isArray(raw.files)) {
    throw new BackupError("unsupported backup schema");
  }
  if (raw.files.length > 200_000) throw new BackupError("too many backup files");
  const files: BackupBundle["files"] = [];
  for (const item of raw.files) {
    if (!item || typeof item !== "object") throw new BackupError("invalid backup file");
    const entry = item as Record<string, unknown>;
    const root = entry.root;
    if (root !== "web" && root !== "bots" && root !== "skills") {
      throw new BackupError("invalid backup root");
    }
    if (typeof entry.data !== "string") throw new BackupError("invalid backup data");
    files.push({
      root,
      path: safeRelative(entry.path),
      data: entry.data,
    });
  }
  return {
    schemaVersion: 1,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
    files,
  };
}

/** 导入先落待恢复文件；下次 host 启动时在 store 初始化前应用。 */
export async function stageRestore(bundle: unknown, roots: BackupRoots): Promise<void> {
  const validated = validateBackup(bundle);
  const file = pendingFile(roots);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(validated), { mode: 0o600 });
}

function rootPath(roots: BackupRoots, root: BackupBundle["files"][number]["root"]): string {
  if (root === "web") return roots.dataDir;
  if (root === "bots") return roots.botsDir;
  return roots.skillsDir;
}

/** 在 host 启动、获取 host.lock 之前调用。成功应用后返回 true。 */
export async function applyPendingRestore(roots: BackupRoots): Promise<boolean> {
  const file = pendingFile(roots);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return false;
  }
  const bundle = validateBackup(JSON.parse(raw) as unknown);
  for (const entry of bundle.files) {
    const root = rootPath(roots, entry.root);
    const target = path.resolve(root, entry.path);
    const relative = path.relative(root, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new BackupError("backup path escapes root");
    }
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, Buffer.from(entry.data, "base64"), { mode: 0o600 });
  }
  await rename(file, file + ".applied-" + Date.now());
  return true;
}
