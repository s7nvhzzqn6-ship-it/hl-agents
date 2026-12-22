import type {
  RemoteConnection,
  RemoteConnectionTestResult,
  RemoteConnectionView,
} from "@hl/contracts";
import {
  getRemoteConnections,
  type ResolvedRemoteConnection,
} from "@hl/harness";

/** vault 解析能力：把 vault:// 引用解析成明文；失败返回错误码 */
export type RemoteVaultResolver = (
  ref: string,
) => Promise<{ ok: true; value: string } | { ok: false; code: string; message: string }>;

/**
 * 远端连接注册表（host 侧唯一权威）。
 * - 连接配置随 GlobalSettings 落盘（凭证以 vault:// 引用存放）
 * - 需要时把引用解析成内存中的 ResolvedRemoteConnection（明文不落盘、不进视图）
 * - 持有共享的 RemoteConnectionManager（SSH 长连接复用）
 */
export class RemoteRegistry {
  private connections: RemoteConnection[] = [];
  private readonly vault: RemoteVaultResolver;
  private readonly save: (connections: RemoteConnection[]) => Promise<void>;
  constructor(
    vault: RemoteVaultResolver,
    save: (connections: RemoteConnection[]) => Promise<void>,
  ) {
    this.vault = vault;
    this.save = save;
  }

  /** 载入已保存的连接（由 manager.init 调用） */
  load(connections: RemoteConnection[] | undefined): void {
    this.connections = Array.isArray(connections)
      ? connections.map((c) => ({ ...c }))
      : [];
  }

  /** 导出落盘结构（只含 vault 引用，无明文） */
  toPersisted(): RemoteConnection[] {
    return this.connections.map((c) => ({ ...c }));
  }

  list(): RemoteConnection[] {
    return this.connections.map((c) => ({ ...c }));
  }

  /** 给前端的视图：绝不回显凭证 */
  views(): RemoteConnectionView[] {
    return this.connections.map((c) => ({
      id: c.id,
      name: c.name,
      host: c.host,
      port: c.port,
      user: c.user,
      auth: c.auth,
      hasCredential: Boolean(c.credentialRef?.trim()),
      hasPassphrase: Boolean(c.passphraseRef?.trim()),
      ...(c.credentialRef?.trim() ? { credentialRef: c.credentialRef.trim() } : {}),
      ...(c.passphraseRef?.trim() ? { passphraseRef: c.passphraseRef.trim() } : {}),
      ...(c.timeoutSeconds !== undefined ? { timeoutSeconds: c.timeoutSeconds } : {}),
      ...(c.hostFingerprint ? { hostFingerprint: c.hostFingerprint } : {}),
    }));
  }

  get(id: string | undefined): RemoteConnection | undefined {
    if (!id) return undefined;
    return this.connections.find((c) => c.id === id);
  }

  /** 解析凭证为可用的连接配置（明文只在内存） */
  async resolve(id: string | undefined): Promise<ResolvedRemoteConnection | undefined> {
    const config = this.get(id);
    if (!config) return undefined;
    const base: ResolvedRemoteConnection = {
      id: config.id,
      host: config.host,
      port: config.port,
      user: config.user,
      auth: config.auth,
      ...(config.timeoutSeconds !== undefined ? { timeoutSeconds: config.timeoutSeconds } : {}),
      ...(config.hostFingerprint ? { hostFingerprint: config.hostFingerprint } : {}),
    };
    const credentialHint = (detail: string) =>
      `远端连接「${config.name}」的凭证已失效（${detail}）。请到「全局设置 → 远端主机 (SSH)」编辑该连接，重新选择保管库中的密码/私钥后保存。`;
    if (config.auth === "password" && config.credentialRef) {
      const secret = await this.vault(config.credentialRef);
      if (!secret.ok) throw new Error(credentialHint(`密码 ${secret.message}`));
      base.password = secret.value;
    } else if (config.auth === "privateKey" && config.credentialRef) {
      const secret = await this.vault(config.credentialRef);
      if (!secret.ok) throw new Error(credentialHint(`私钥 ${secret.message}`));
      base.privateKey = secret.value;
      if (config.passphraseRef) {
        const pass = await this.vault(config.passphraseRef);
        if (!pass.ok) throw new Error(credentialHint(`私钥口令 ${pass.message}`));
        base.passphrase = pass.value;
      }
    }
    return base;
  }

  /** 新增或更新连接；返回保存后的配置 */
  async upsert(input: RemoteConnection): Promise<RemoteConnection> {
    const sanitized = sanitize(input);
    const next = this.connections.slice();
    const index = next.findIndex((c) => c.id === sanitized.id);
    if (index >= 0) next[index] = sanitized;
    else next.push(sanitized);
    // 先落盘再改内存：保存失败时内存保持原样，避免与磁盘分叉
    await this.save(next);
    this.connections = next;
    return { ...sanitized };
  }

  async remove(id: string): Promise<boolean> {
    const next = this.connections.filter((c) => c.id !== id);
    if (next.length === this.connections.length) return false;
    await this.save(next);
    this.connections = next;
    try {
      // 断开并清理可能存在的长连接
      getRemoteConnections().closeConnection(id);
    } catch {
      // ignore
    }
    return true;
  }

  async test(input: RemoteConnection): Promise<RemoteConnectionTestResult> {
    // 测试用传入的配置（可能是尚未保存、带新凭证的表单值）
    const config = sanitize(input);
    try {
      const resolved = await this.resolveInline(config);
      return await getRemoteConnections().probe(resolved);
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }

  private async resolveInline(config: RemoteConnection): Promise<ResolvedRemoteConnection> {
    const base: ResolvedRemoteConnection = {
      id: config.id,
      host: config.host,
      port: config.port,
      user: config.user,
      auth: config.auth,
      ...(config.timeoutSeconds !== undefined ? { timeoutSeconds: config.timeoutSeconds } : {}),
      ...(config.hostFingerprint ? { hostFingerprint: config.hostFingerprint } : {}),
    };
    if (config.auth === "password" && config.credentialRef) {
      const secret = await this.vault(config.credentialRef);
      if (!secret.ok) throw new Error(secret.message);
      base.password = secret.value;
    } else if (config.auth === "privateKey" && config.credentialRef) {
      const secret = await this.vault(config.credentialRef);
      if (!secret.ok) throw new Error(secret.message);
      base.privateKey = secret.value;
      if (config.passphraseRef) {
        const pass = await this.vault(config.passphraseRef);
        if (!pass.ok) throw new Error(pass.message);
        base.passphrase = pass.value;
      }
    }
    return base;
  }
}

function sanitize(input: RemoteConnection): RemoteConnection {
  return {
    id: String(input.id ?? "").trim(),
    name: String(input.name ?? "").trim(),
    host: String(input.host ?? "").trim(),
    port: clampPort(input.port),
    user: String(input.user ?? "").trim(),
    auth: input.auth === "privateKey" || input.auth === "agent" ? input.auth : "password",
    ...(input.credentialRef?.trim() ? { credentialRef: input.credentialRef.trim() } : {}),
    ...(input.passphraseRef?.trim() ? { passphraseRef: input.passphraseRef.trim() } : {}),
    ...(typeof input.timeoutSeconds === "number" && input.timeoutSeconds > 0
      ? { timeoutSeconds: Math.min(300, Math.max(1, Math.trunc(input.timeoutSeconds))) }
      : {}),
    ...(typeof input.hostFingerprint === "string" && /^[a-f0-9]{64}$/i.test(input.hostFingerprint.trim())
      ? { hostFingerprint: input.hostFingerprint.trim().toLowerCase() }
      : {}),
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    updatedAt: Date.now(),
  };
}

function clampPort(value: unknown): number {
  const port = typeof value === "number" ? Math.trunc(value) : Number(value);
  return Number.isFinite(port) && port > 0 && port <= 65535 ? port : 22;
}
