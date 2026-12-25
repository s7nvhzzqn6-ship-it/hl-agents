import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export type StateLogger = (event: Record<string, unknown>) => void;

/**
 * 原子替换文件：Windows 上目标文件被其他进程（读取方、杀毒、索引器）短暂打开时
 * rename 会抛 EPERM/EBUSY，直接失败会让整次保存静默丢失；短暂退避重试即可恢复。
 */
export async function renameWithRetry(from: string, to: string, attempts = 12): Promise<void> {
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

/**
 * 原子写 JSON（文件 0600、目录 0700，temp + rename）。
 * 从 host/src/settings.ts 下沉到共享层，供所有领域包复用。
 * 安全语义：敏感配置不得降低权限，故 mode 固定不可省略。
 */
export async function atomicWriteJson(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  await writeFile(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await renameWithRetry(temp, file);
}

/** 按文件路径串行化写入；每次 persist 立即快照数据，避免异步期间被后续修改污染 */
export class JsonPersistQueue {
  private readonly file: string;
  private readonly logger?: StateLogger;
  private chain: Promise<void> = Promise.resolve();

  constructor(file: string, logger?: StateLogger) {
    this.file = file;
    this.logger = logger;
  }

  persist(data: unknown): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(data)) as unknown;
    const run = this.chain.then(async () => {
      try {
        await atomicWriteJson(this.file, snapshot);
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

export interface JsonLoadResult<T> {
  data: T | null;
  source: "missing" | "file" | "backup";
  quarantinePath?: string;
  backupPath?: string;
}

/** 数据文件损坏且没有可用备份；调用方可选择拒绝启动或降级为空数据 */
export class CorruptStateError extends Error {
  readonly file: string;
  readonly quarantinePath: string;
  constructor(file: string, quarantinePath: string, detail?: string) {
    super(
      `数据文件损坏且没有可用备份：${file}（已隔离到 ${quarantinePath}）${detail ? `：${detail}` : ""}`,
    );
    this.name = "CorruptStateError";
    this.file = file;
    this.quarantinePath = quarantinePath;
  }
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT");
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
 * - 无可用备份：抛 CorruptStateError 阻止服务带着损坏数据启动。
 */
export async function loadJsonState<T>(
  file: string,
  parse: (raw: unknown) => T | null,
  options: { logger?: StateLogger; backupDir?: string } = {},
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
    await atomicWriteJson(file, restored.data);
    options.logger?.({ event: "gateway.data.recovered", file, source: "backup", backupPath: restored.path, quarantinePath });
    return { data: restored.data, source: "backup", quarantinePath, backupPath: restored.path };
  }
  options.logger?.({ event: "gateway.data.corrupt", file, quarantinePath, error: String(parseError ?? "invalid shape") });
  throw new CorruptStateError(file, quarantinePath, parseError ? String(parseError) : undefined);
}
