import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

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
