import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const INSTANCE_ID_FILE = "instance-id";

/**
 * 基座实例稳定身份：落盘 <dataDir>/instance-id（UUID，0600）。
 * 多次启动复用同一 id；文件损坏/缺失时重新生成。
 */
export async function loadOrCreateInstanceId(dataDir: string): Promise<string> {
  const file = path.join(dataDir, INSTANCE_ID_FILE);
  try {
    const raw = (await readFile(file, "utf8")).trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(raw)) {
      return raw;
    }
  } catch {
    // 缺失或损坏：重新生成
  }
  const id = randomUUID();
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(file, id + "\n", { mode: 0o600 });
  return id;
}
