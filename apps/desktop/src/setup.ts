import { mkdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureWorkspace, loadConfig, renameWithRetry } from "@hl/harness";

export interface SetupInput {
  provider?: unknown;
  model?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  workspace?: unknown;
}

const PROVIDERS = new Set([
  "deepseek",
  "openai",
  "qwen",
  "kimi",
  "mimo",
  "claude",
  "google",
]);

export function setupConfigPath(): string {
  if (process.env.HL_DESKTOP_CONFIG) return process.env.HL_DESKTOP_CONFIG;
  const home = process.env.HL_HOME ?? path.join(os.homedir(), ".hl");
  return path.join(home, "config.yaml");
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("请填写" + label);
  return value.trim();
}

/** 写入用户配置；先写临时文件并用 loadConfig 验证，成功后原子替换。 */
export async function saveSetupConfig(input: SetupInput): Promise<string> {
  const kind = typeof input.provider === "string" ? input.provider.trim() : "";
  if (!PROVIDERS.has(kind)) throw new Error("不支持的模型供应商");
  const model = text(input.model, "模型 ID");
  const baseUrl = text(input.baseUrl, "接口地址");
  const apiKey =
    typeof input.apiKey === "string"
      ? input.apiKey.trim()
      : input.apiKey === undefined || input.apiKey === null
        ? ""
        : text(input.apiKey, "API Key");
  const workspace = path.resolve(
    text(input.workspace, "工作目录").replace(/^~(?=$|[\\/])/, os.homedir()),
  );
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const target = setupConfigPath();
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = target + ".tmp-" + process.pid;
  const body = [
    "provider:",
    "  kind: " + JSON.stringify(kind),
    "  base_url: " + JSON.stringify(baseUrl),
    "  model: " + JSON.stringify(model),
    ...(apiKey ? ["  api_key: " + JSON.stringify(apiKey)] : []),
    "workspace: " + JSON.stringify(workspace),
    "max_steps: 16",
    "",
  ].join("\n");
  await writeFile(temp, body, { mode: 0o600 });
  try {
    const config = await loadConfig({
      path: temp,
      cwd: path.dirname(target),
      allowMissingApiKey: true,
    });
    await ensureWorkspace(config);
    await renameWithRetry(temp, target);
    return target;
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}
