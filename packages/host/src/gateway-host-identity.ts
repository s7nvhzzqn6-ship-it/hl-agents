/**
 * Host 在 Gateway 自动绑定后保存的主机身份（hostId + hostSecret）。
 * 落盘在 Host dataDir/gateway-host.json（0600）；已有环境变量/显式配置时优先使用显式配置。
 */
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson } from "@hl/harness";

export interface GatewayHostIdentity {
  id: string;
  secret: string;
  url?: string;
  ownerUserId?: string;
  name?: string;
  createdAt?: number;
}

const FILE = "gateway-host.json";

export async function loadGatewayHostIdentity(dataDir: string): Promise<GatewayHostIdentity | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(dataDir, FILE), "utf8")) as Partial<GatewayHostIdentity>;
    if (typeof raw.id !== "string" || !raw.id.trim()) return null;
    if (typeof raw.secret !== "string" || !raw.secret.trim()) return null;
    return {
      id: raw.id.trim(),
      secret: raw.secret.trim(),
      ...(typeof raw.url === "string" && raw.url.trim() ? { url: raw.url.trim() } : {}),
      ...(typeof raw.ownerUserId === "string" && raw.ownerUserId.trim() ? { ownerUserId: raw.ownerUserId.trim() } : {}),
      ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
      ...(typeof raw.createdAt === "number" ? { createdAt: raw.createdAt } : {}),
    };
  } catch {
    return null;
  }
}

export async function saveGatewayHostIdentity(dataDir: string, identity: GatewayHostIdentity): Promise<void> {
  await atomicWriteJson(path.join(dataDir, FILE), identity);
}

export async function deleteGatewayHostIdentity(dataDir: string): Promise<void> {
  await rm(path.join(dataDir, FILE), { force: true }).catch(() => undefined);
}
