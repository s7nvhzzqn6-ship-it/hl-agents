/**
 * 检查点存储：会话级工作区文件快照与恢复。
 *
 * 设计：
 *  - 工作区文件通过 WorkspaceFs 访问（本地 fs / SFTP 远端统一），快照本体存宿主数据目录（本地 fs）。
 *  - 敏感文件（.env / 密钥 / vault 等）按文件名与目录黑名单跳过；文件内容经 redactSecrets 脱敏。
 *  - 快照带 schemaVersion 与 manifest，旧数据 normalize 兜底；清理只保留最近 N 个。
 *  - 恢复只写回快照中记录的文件，不删除快照之后新增的文件（避免误删用户新产物）。
 */
import * as nodeFs from "node:fs/promises";
import * as nodePath from "node:path";
import type { WorkspaceFs } from "../remote/types.ts";
import { redactSecrets } from "../tools/redact.ts";
import {
  CHECKPOINT_SCHEMA_VERSION,
  type CheckpointRecord,
  type CheckpointRestoreView,
  type CheckpointView,
} from "@hl/contracts";

/** 文件名/目录黑名单：这些文件绝不进快照（凭证明文风险） */
const SENSITIVE_NAMES = new Set([
  ".env", ".env.local", ".env.production", ".env.development", ".npmrc", ".pypirc",
  ".netrc", "id_rsa", "id_ed25519", "credentials.json", "service-account.json",
]);
const SENSITIVE_SUFFIXES = [".key", ".pem", ".pfx", ".p12", ".crt"];
const SKIP_DIRS = new Set([".git", "node_modules", ".hl", "vault", ".vault"]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const KEEP_LATEST = 10;

export interface CheckpointStoreOptions {
  dataDir: string;
  fs: WorkspaceFs;
  workspaceRoot: string;
}

function isSensitive(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/);
  for (const part of parts) {
    if (SKIP_DIRS.has(part)) return true;
    if (SENSITIVE_NAMES.has(part)) return true;
    if (SENSITIVE_SUFFIXES.some((suffix) => part.toLowerCase().endsWith(suffix))) return true;
  }
  if (parts.some((part) => part.startsWith(".env."))) return true;
  return false;
}

function toView(record: CheckpointRecord): CheckpointView {
  return {
    id: record.id, botId: record.botId, turnIndex: record.turnIndex,
    createdAt: record.createdAt, fileCount: record.fileCount, bytes: record.bytes,
    remote: record.remote, source: record.source,
  };
}

function normalizeRecord(value: unknown): CheckpointRecord | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) return null;
  if (typeof raw.id !== "string" || typeof raw.botId !== "string") return null;
  if (typeof raw.turnIndex !== "number" || !raw.files || typeof raw.files !== "object") return null;
  return {
    id: raw.id, botId: raw.botId, turnIndex: raw.turnIndex,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString(),
    fileCount: typeof raw.fileCount === "number" ? raw.fileCount : 0,
    bytes: typeof raw.bytes === "number" ? raw.bytes : 0,
    remote: raw.remote === true,
    source: raw.source === "manual" ? "manual" : "turn",
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    files: raw.files as Record<string, string>,
  };
}

export class CheckpointStore {
  private readonly root: string;
  private readonly options: CheckpointStoreOptions;
  constructor(options: CheckpointStoreOptions) {
    this.options = options;
    this.root = nodePath.join(options.dataDir, "checkpoints");
  }
  private botDir(botId: string): string { return nodePath.join(this.root, botId); }
  private cpDir(botId: string, id: string): string { return nodePath.join(this.botDir(botId), id); }

  private async listFiles(rel = ""): Promise<string[]> {
    const { fs, workspaceRoot } = this.options;
    const out: string[] = [];
    const dir = rel ? nodePath.posix.join(workspaceRoot, rel) : workspaceRoot;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return out; }
    for (const entry of entries) {
      const childRel = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (isSensitive(childRel)) continue;
        out.push(...(await this.listFiles(childRel)));
      } else if (entry.isFile()) {
        if (isSensitive(childRel)) continue;
        out.push(childRel);
      }
    }
    return out;
  }

  async create(botId: string, turnIndex: number, source: "manual" | "turn" = "turn"): Promise<CheckpointView> {
    const id = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
    const dir = this.cpDir(botId, id);
    const filesDir = nodePath.join(dir, "files");
    await nodeFs.mkdir(filesDir, { recursive: true });
    const files: Record<string, string> = {};
    let bytes = 0;
    const relFiles = await this.listFiles();
    for (const rel of relFiles) {
      try {
        const abs = nodePath.posix.join(this.options.workspaceRoot, rel);
        const stat = await this.options.fs.stat(abs);
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES || bytes + stat.size > MAX_TOTAL_BYTES) continue;
        const raw = await this.options.fs.readFile(abs, "utf8");
        const safe = redactSecrets(raw);
        const storedName = rel.replace(/[\\/]/g, "__");
        await nodeFs.writeFile(nodePath.join(filesDir, storedName), safe, "utf8");
        files[rel] = storedName;
        bytes += Buffer.byteLength(safe, "utf8");
      } catch { /* 跳过读失败的文件 */ }
    }
    const record: CheckpointRecord = {
      id, botId, turnIndex,
      createdAt: new Date().toISOString(),
      fileCount: Object.keys(files).length, bytes,
      remote: this.options.fs.kind === "remote", source,
      schemaVersion: CHECKPOINT_SCHEMA_VERSION, files,
    };
    await nodeFs.writeFile(nodePath.join(dir, "manifest.json"), JSON.stringify(record, null, 2), "utf8");
    await this.cleanup(botId);
    return toView(record);
  }

  async list(botId: string): Promise<CheckpointView[]> {
    let ids: string[];
    try { ids = await nodeFs.readdir(this.botDir(botId)); } catch { return []; }
    const views: CheckpointView[] = [];
    for (const id of ids) {
      try {
        const text = await nodeFs.readFile(nodePath.join(this.cpDir(botId, id), "manifest.json"), "utf8");
        const record = normalizeRecord(JSON.parse(text));
        if (record && record.botId === botId) views.push(toView(record));
      } catch { /* 损坏/旧版本记录跳过 */ }
    }
    views.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return views;
  }

  async restore(botId: string, id: string): Promise<CheckpointRestoreView> {
    const dir = this.cpDir(botId, id);
    let record: CheckpointRecord | null = null;
    try {
      record = normalizeRecord(JSON.parse(await nodeFs.readFile(nodePath.join(dir, "manifest.json"), "utf8")));
    } catch { record = null; }
    if (!record) return { ok: false, checkpointId: id, turnIndex: -1, restoredFiles: 0, skippedFiles: 0 };
    let restored = 0; let skipped = 0;
    for (const [rel, storedName] of Object.entries(record.files)) {
      try {
        const content = await nodeFs.readFile(nodePath.join(dir, "files", storedName), "utf8");
        const abs = nodePath.posix.join(this.options.workspaceRoot, rel);
        await this.options.fs.writeFile(abs, content);
        restored += 1;
      } catch { skipped += 1; }
    }
    return { ok: true, checkpointId: id, turnIndex: record.turnIndex, restoredFiles: restored, skippedFiles: skipped };
  }

  private async cleanup(botId: string): Promise<void> {
    const views = await this.list(botId);
    if (views.length <= KEEP_LATEST) return;
    for (const stale of views.slice(KEEP_LATEST)) {
      await nodeFs.rm(this.cpDir(botId, stale.id), { recursive: true, force: true });
    }
  }
}