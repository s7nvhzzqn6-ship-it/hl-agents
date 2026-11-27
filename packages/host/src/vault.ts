import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { VaultItemView } from "@hl/protocol";
import { assertNoSecret } from "./secrets.ts";

const SAFE_ID = /^cred-[A-Za-z0-9-]+$/;
const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const MAX_ALLOWED_HOSTS = 20;
const MAX_HOST_LENGTH = 253;

/** 归一化 allowlist：小写、去重、限制数量；非法条目直接拒绝 */
export function normalizeAllowedHosts(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("allowedHosts must be an array");
  if (value.length > MAX_ALLOWED_HOSTS) {
    throw new Error("allowedHosts supports at most " + MAX_ALLOWED_HOSTS + " entries");
  }
  const hosts: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw new Error("allowedHosts entries must be strings");
    const host = raw.trim().toLowerCase();
    if (!host || !HOST_PATTERN.test(host) || host.length > MAX_HOST_LENGTH) {
      throw new Error("allowedHosts entry is not a hostname or *.suffix pattern: " + raw);
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

/** 目标主机是否命中 allowlist：精确相等或通配后缀 */
export function hostAllowed(
  host: string,
  allowedHosts: readonly string[],
): boolean {
  if (allowedHosts.length === 0) return true;
  const target = host.toLowerCase().replace(/^\[|\]$/g, "");
  return allowedHosts.some((pattern) =>
    pattern.startsWith("*.")
      ? target.endsWith(pattern.slice(1)) && target.length > pattern.length
      : target === pattern,
  );
}
const MAX_LABEL = 200;
const MAX_SECRET = 4_096;

interface VaultItemFile extends VaultItemView {
  schemaVersion: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

/**
 * 凭证保险库：secret 用 AES-256-GCM 加密落盘，API/记忆只使用 vault://<id> 引用。
 * 不提供读取明文的 HTTP 接口；未来由工具在执行边界内解析引用。
 */
export class CredentialVault {
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, "vault");
  }

  async put(input: {
    label: string;
    secret: string;
    ownerBotId?: string;
    allowedHosts?: string[];
  }): Promise<VaultItemView> {
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!label || label.length > MAX_LABEL) {
      throw new Error("label must be 1.." + MAX_LABEL + " characters");
    }
    assertNoSecret(label, "vault label");
    if (typeof input.secret !== "string" || input.secret.length === 0) {
      throw new Error("secret is required");
    }
    if (input.secret.length > MAX_SECRET) {
      throw new Error("secret exceeds " + MAX_SECRET + " characters");
    }
    const ownerBotId =
      typeof input.ownerBotId === "string" && input.ownerBotId.trim()
        ? input.ownerBotId.trim()
        : undefined;
    const allowedHosts = normalizeAllowedHosts(input.allowedHosts);
    const id = "cred-" + randomUUID();
    const ref = "vault://" + id;
    const now = new Date().toISOString();
    const key = await this.key();
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(input.secret, "utf8"),
      cipher.final(),
    ]);
    const item: VaultItemFile = {
      schemaVersion: 1,
      id,
      ref,
      label,
      ...(ownerBotId ? { ownerBotId } : {}),
      ...(allowedHosts.length ? { allowedHosts } : {}),
      createdAt: now,
      updatedAt: now,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    await mkdir(this.itemsDir(), { recursive: true, mode: 0o700 });
    const file = this.file(id);
    const temp = file + "." + process.pid + ".tmp";
    await writeFile(temp, JSON.stringify(item, null, 2), { mode: 0o600 });
    await rename(temp, file);
    return this.view(item);
  }

  async list(): Promise<VaultItemView[]> {
    let names: string[];
    try {
      names = (await readdir(this.itemsDir())).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
    const items: VaultItemView[] = [];
    for (const name of names) {
      try {
        const item = JSON.parse(await readFile(path.join(this.itemsDir(), name), "utf8")) as VaultItemFile;
        if (this.valid(item)) items.push(this.view(item));
      } catch {
        // 跳过损坏条目
      }
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return items;
  }

  async get(refOrId: string): Promise<VaultItemView | null> {
    const id = this.parseId(refOrId);
    if (!id) return null;
    try {
      const item = JSON.parse(await readFile(this.file(id), "utf8")) as VaultItemFile;
      return this.valid(item) ? this.view(item) : null;
    } catch {
      return null;
    }
  }

  /** 仅供宿主工具在执行边界内使用；不得通过 API 暴露 */
  async resolve(refOrId: string): Promise<string | null> {
    const id = this.parseId(refOrId);
    if (!id) return null;
    try {
      const item = JSON.parse(await readFile(this.file(id), "utf8")) as VaultItemFile;
      if (!this.valid(item)) return null;
      const key = await this.key();
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(item.iv, "base64"));
      decipher.setAuthTag(Buffer.from(item.tag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(item.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      return null;
    }
  }

  async remove(refOrId: string): Promise<boolean> {
    const id = this.parseId(refOrId);
    if (!id) return false;
    try {
      await rm(this.file(id));
      return true;
    } catch {
      return false;
    }
  }

  private parseId(refOrId: string): string | null {
    const id = refOrId.startsWith("vault://") ? refOrId.slice("vault://".length) : refOrId;
    return SAFE_ID.test(id) ? id : null;
  }

  private view(item: VaultItemFile): VaultItemView {
    return {
      id: item.id,
      ref: item.ref,
      label: item.label,
      ...(item.ownerBotId ? { ownerBotId: item.ownerBotId } : {}),
      ...(item.allowedHosts?.length ? { allowedHosts: item.allowedHosts } : {}),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  private valid(item: VaultItemFile): boolean {
    return (
      item?.schemaVersion === 1 &&
      SAFE_ID.test(item.id) &&
      item.ref === "vault://" + item.id &&
      typeof item.label === "string" &&
      typeof item.iv === "string" &&
      typeof item.tag === "string" &&
      typeof item.ciphertext === "string" &&
      typeof item.createdAt === "string" &&
      typeof item.updatedAt === "string" &&
      (item.allowedHosts === undefined ||
        (Array.isArray(item.allowedHosts) &&
          item.allowedHosts.every((host) => HOST_PATTERN.test(host))))
    );
  }

  private itemsDir(): string {
    return path.join(this.root, "items");
  }

  private file(id: string): string {
    return path.join(this.itemsDir(), id + ".json");
  }

  private async key(): Promise<Buffer> {
    const file = path.join(this.root, "key");
    try {
      const raw = await readFile(file);
      if (raw.length === 32) return raw;
      throw new Error("vault key has an invalid length");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const created = randomBytes(32);
    try {
      await writeFile(file, created, { mode: 0o600, flag: "wx" });
      return created;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const raw = await readFile(file);
      if (raw.length !== 32) throw new Error("vault key has an invalid length");
      return raw;
    }
  }
}
