/**
 * 个人站点的登录/账号元数据存储：仅保存域名、账号与 Vault 引用，不保存明文密码。
 * 浏览器会话 Cookie 由 BrowserRuntime profile 持久化；这里负责"去哪个站、用哪个账号、密码在哪"。
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { BrowserSiteAccountInput, BrowserSiteAccountView } from "@hl/contracts";
import { atomicWriteJson, loadJsonState } from "@hl/harness";

interface SiteAccountRecord extends BrowserSiteAccountView {}

function normalizeDomain(raw: string): string {
  const value = raw.trim().toLowerCase();
  if (!value) throw new Error("domain is required");
  let host = value;
  if (/^https?:\/\//i.test(value)) {
    try {
      host = new URL(value).hostname;
    } catch {
      throw new Error("invalid domain");
    }
  }
  host = host.replace(/^www\./, "").replace(/\.$/, "");
  if (!host || host.length > 253 || !/^[a-z0-9.-]+$/.test(host) || host.startsWith(".") || host.includes("..")) {
    throw new Error("invalid domain");
  }
  return host;
}

function normalizeVaultRef(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("vault://")) throw new Error(`${field} 必须使用 vault:// 引用`);
  if (trimmed.length > 300) throw new Error(`${field} too long`);
  return trimmed;
}

function normalizeLoginUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

export class BrowserSiteAccountStore {
  private readonly file: string;
  private readonly dataDir: string;
  private accounts: SiteAccountRecord[] | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, "browser-site-accounts.json");
  }

  private async loadIfNeeded(): Promise<SiteAccountRecord[]> {
    if (this.accounts) return this.accounts;
    const loaded = await loadJsonState<SiteAccountRecord[]>(
      this.file,
      (raw) => (Array.isArray(raw) ? (raw as SiteAccountRecord[]) : null),
    );
    this.accounts = loaded.data ?? [];
    return this.accounts;
  }

  private persist(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(this.accounts ?? [])) as unknown;
    const run = this.writeChain.then(async () => {
      await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      await atomicWriteJson(this.file, snapshot);
    });
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  async list(botId?: string): Promise<BrowserSiteAccountView[]> {
    const all = await this.loadIfNeeded();
    return all
      .filter((entry) => !botId || entry.botId === botId)
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async upsert(input: BrowserSiteAccountInput & { id?: string }): Promise<BrowserSiteAccountView> {
    const all = await this.loadIfNeeded();
    const now = Date.now();
    const existing = input.id ? all.find((entry) => entry.id === input.id) : undefined;
    if (input.id && !existing) throw new Error("site account not found");
    const domain = input.domain !== undefined
      ? normalizeDomain(input.domain)
      : existing!.domain;
    const botId = (input.botId ?? existing?.botId ?? "main").trim() || "main";
    const siteName = (input.siteName ?? existing?.siteName ?? domain).trim().slice(0, 80) || domain;
    const loginUrl = input.loginUrl !== undefined ? normalizeLoginUrl(input.loginUrl) : existing?.loginUrl;
    const username = input.username !== undefined
      ? input.username.trim().slice(0, 200) || undefined
      : existing?.username;
    const passwordRef = input.passwordRef !== undefined
      ? normalizeVaultRef(input.passwordRef, "passwordRef")
      : existing?.passwordRef;
    const totpRef = input.totpRef !== undefined
      ? normalizeVaultRef(input.totpRef, "totpRef")
      : existing?.totpRef;
    const notes = input.notes !== undefined
      ? input.notes.trim().slice(0, 500) || undefined
      : existing?.notes;
    const duplicate = all.find(
      (entry) =>
        entry.id !== existing?.id &&
        entry.botId === botId &&
        entry.domain === domain &&
        (entry.username ?? "") === (username ?? ""),
    );
    if (duplicate) throw new Error("该 Bot 下已存在相同站点与账号");
    const record: SiteAccountRecord = {
      id: existing?.id ?? "sacc-" + randomUUID(),
      botId,
      domain,
      siteName,
      ...(loginUrl ? { loginUrl } : {}),
      ...(username ? { username } : {}),
      ...(passwordRef ? { passwordRef } : {}),
      ...(totpRef ? { totpRef } : {}),
      ...(notes ? { notes } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.lastLoginAt ? { lastLoginAt: existing.lastLoginAt } : {}),
    };
    if (existing) {
      const index = all.findIndex((entry) => entry.id === existing.id);
      all[index] = record;
    } else {
      all.push(record);
    }
    await this.persist();
    return record;
  }

  async remove(botId: string, id: string): Promise<boolean> {
    const all = await this.loadIfNeeded();
    const next = all.filter((entry) => !(entry.id === id && entry.botId === botId));
    if (next.length === all.length) return false;
    this.accounts = next;
    await this.persist();
    return true;
  }
}
