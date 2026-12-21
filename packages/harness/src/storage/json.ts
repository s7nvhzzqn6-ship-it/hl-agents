import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 原子写 JSON（文件 0600、目录 0700，temp + rename）。
 * 从 host/src/settings.ts 下沉到共享层，供所有领域包复用。
 * 安全语义：敏感配置不得降低权限，故 mode 固定不可省略。
 */
export async function atomicWriteJson(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
  await writeFile(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(temp, file);
}
