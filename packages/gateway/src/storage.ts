/**
 * Gateway JSON 状态文件读写：
 * - 加载时校验结构；损坏文件先隔离为 `.corrupt-<timestamp>`，再尝试从最近备份恢复；无可用备份则失败退出，避免静默清空数据。
 * - 写入按 Store 串行排队并做原子替换（Windows 下对短暂 EPERM/EBUSY 重试），避免旧快照覆盖新快照。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export type GatewayLogger = (event: Record<string, unknown>) => void;

export interface JsonLoadResult<T> {
  data: T | null;
  source: "missing" | "file" | "backup";
  quarantinePath?: string;
  backupPath?: string;
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT");
}

async function renameWithRetry(from: string, to: string, attempts = 12): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (!code || !RENAME_RETRY_CODES.has(code)) throw error;
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(200, 10 * (attempt + 1))));
    }
  }
  throw lastError;
}

export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await renameWithRetry(temp, file);
}

/** 按文件路径串行化写入；每次 persist 立即快照数据，避免异步期间被后续修改污染 */
export class JsonPersistQueue {
  private readonly file: string;
  private readonly logger?: GatewayLogger;
  private chain: Promise<void> = Promise.resolve();

  constructor(file: string, logger?: GatewayLogger) {
    this.file = file;
    this.logger = logger;
  }

  persist(data: unknown): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(data)) as unknown;
    const run = this.chain.then(async () => {
      try {
        await writeJsonAtomic(this.file, snapshot);
      } catch (error) {
        this.logger?.({ event: "gateway.persist.failed", file: this.file, error: String(error) });
        throw error;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** 等待队列中所有已提交写盘完成（服务优雅关闭/测试清理用） */
  flush(): Promise<void> {
    return this.chain;
  }
}

function backupsRoot(file: string, backupDir?: string): string | undefined {
  if (backupDir) return backupDir;
  const dataDir = path.dirname(file);
  const base = path.basename(file);
  if (!base.endsWith(".json") || base.includes(".corrupt-")) return undefined;
  return path.join(dataDir, "backups");
}

async function findLatestBackup<T>(
  file: string,
  parse: (raw: unknown) => T | null,
  backupDir?: string,
): Promise<{ data: T; path: string } | null> {
  const root = backupsRoot(file, backupDir);
  if (!root) return null;
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return null;
  }
  const name = path.basename(file);
  for (const dir of entries.sort((a, b) => b.localeCompare(a))) {
    const candidate = path.join(root, dir, name);
    try {
      const raw = JSON.parse(await readFile(candidate, "utf8")) as unknown;
      const data = parse(raw);
      if (data !== null) return { data, path: candidate };
    } catch {
      // 继续查找更早的备份
    }
  }
  return null;
}

/**
 * 读取 JSON 状态文件：
 * - 文件不存在：返回 null（由调用方按首次启动初始化）；
 * - 内容损坏或结构不合法：隔离原文件并尝试从备份恢复；恢复成功会同步写回正式文件；
 * - 无可用备份：抛错阻止服务带着损坏数据启动。
 */
export async function loadJsonState<T>(
  file: string,
  parse: (raw: unknown) => T | null,
  options: { logger?: GatewayLogger; backupDir?: string } = {},
): Promise<JsonLoadResult<T>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return { data: null, source: "missing" };
    throw error;
  }
  let parseError: unknown;
  try {
    const raw = JSON.parse(text) as unknown;
    const data = parse(raw);
    if (data !== null) return { data, source: "file" };
  } catch (error) {
    parseError = error;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const quarantinePath = `${file}.corrupt-${stamp}`;
  await renameWithRetry(file, quarantinePath).catch(() => undefined);
  const restored = await findLatestBackup(file, parse, options.backupDir);
  if (restored) {
    await writeJsonAtomic(file, restored.data);
    options.logger?.({
      event: "gateway.data.recovered",
      file,
      source: "backup",
      backupPath: restored.path,
      quarantinePath,
    });
    return { data: restored.data, source: "backup", quarantinePath, backupPath: restored.path };
  }
  options.logger?.({
    event: "gateway.data.corrupt",
    file,
    quarantinePath,
    error: String(parseError ?? "invalid shape"),
  });
  throw new Error(
    `Gateway 数据文件损坏且没有可用备份：${file}（已隔离到 ${quarantinePath}）${parseError ? `：${String(parseError)}` : ""}`,
  );
}
