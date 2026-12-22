/**
 * 控制面节点注册与凭证管理（M3）。
 * - 节点凭证：控制面只存 SHA-256 哈希，明文仅在部署时经 SSH 写入节点；
 * - 部署信息：下发 HTTP worker 后额外保存 endpoint 与调用用凭证（供 /health 探活与 /invoke Bearer 认证）；
 * - 在线状态：由控制面通过 /health 实时探测（旧长轮询注册/任务队列已移除）。
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson } from "@hl/harness";

export interface BotProcessRecord {
  botId: string;
  workspace: string;
  templateId?: string;
  templateVersion?: number;
  status: "starting" | "running" | "stopped" | "crashed" | "unknown";
  pid?: number;
  port?: number;
  lastError?: string;
  updatedAt: number;
}

interface NodeTokenRecord {
  instanceId: string;
  tokenHash: string;
  createdAt: number;
  revokedAt?: number;
  /** 部署到远端后记录的访问信息，供列表展示与在线探测 */
  endpoint?: string;
  port?: number;
  remoteHost?: string;
  remoteHome?: string;
  /** 调用远端 /invoke 用的凭证明文（仅内存；落盘时加密） */
  invokeCredential?: string;
  /** 落盘密文（AES-256-GCM）；明文不写 node-tokens.json */
  invokeCredentialEnc?: { iv: string; tag: string; ciphertext: string };
  /** 部署时使用的 SSH 连接 id；用于在同一台服务器浏览远端目录 */
  connectionId?: string;
  /** 远端实例在界面选择的模型名 */
  modelName?: string;
  /** 部署模板快照 */
  deployTemplateId?: string;
  deployTemplateName?: string;
  deployTemplateCapabilities?: string[];
  /** 节点归属租户（本轮禁止跨租户共享节点） */
  ownerUserId?: string;
  /** 节点 agent 版本/协议版本/状态 */
  agentVersion?: string;
  protocolVersion?: number;
  status?: "active" | "maintenance" | "draining";
  /** 节点可编辑元数据（阶段 2c） */
  name?: string;
  description?: string;
  labels?: string[];
  /** 每节点最大 Bot 数 / 每 Bot 资源上限 */
  maxBots?: number;
  maxMemoryMb?: number;
  /** 允许的工作区根目录（POSIX 绝对路径）；策略下发到节点执行器 */
  allowedRoots?: string[];
  /** 维护/升级历史（最近 N 条） */
  upgradeHistory?: Array<{ at: number; from?: string; to: string; ok: boolean }>;
  /** 一个节点可承载多个 Bot，每个 Bot 一个独立子进程 */
  bots?: Record<string, BotProcessRecord>;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class NodeRegistry {
  private readonly tokenFile: string;
  private readonly keyFile: string;
  private key?: Buffer;
  private readonly tokens = new Map<string, NodeTokenRecord>();

  constructor(dataDir: string) {
    this.tokenFile = path.join(dataDir, "node-tokens.json");
    this.keyFile = path.join(dataDir, "node-credentials.key");
  }

  async load(): Promise<void> {
    this.key = await this.loadOrCreateKey();
    try {
      const raw = JSON.parse(await readFile(this.tokenFile, "utf8")) as NodeTokenRecord[];
      this.tokens.clear();
      for (const t of raw) {
        if (!t || !t.instanceId || !t.tokenHash) continue;
        if (t.invokeCredentialEnc) {
          try { t.invokeCredential = this.decrypt(t.invokeCredentialEnc); } catch { /* 密钥变更：凭证失效 */ }
          delete t.invokeCredentialEnc;
        }
        this.tokens.set(t.instanceId, t);
      }
    } catch { /* 无文件：空 */ }
  }

  private async loadOrCreateKey(): Promise<Buffer> {
    try {
      const raw = await readFile(this.keyFile);
      if (raw.length === 32) return raw;
      throw new Error("node credential key has invalid length");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(path.dirname(this.keyFile), { recursive: true, mode: 0o700 });
    const created = randomBytes(32);
    try {
      await writeFile(this.keyFile, created, { mode: 0o600, flag: "wx" });
      return created;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const raw = await readFile(this.keyFile);
      if (raw.length !== 32) throw new Error("node credential key has invalid length");
      return raw;
    }
  }

  private encrypt(value: string): { iv: string; tag: string; ciphertext: string } {
    if (!this.key) throw new Error("node credential key not loaded");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") };
  }

  private decrypt(payload: { iv: string; tag: string; ciphertext: string }): string {
    if (!this.key) throw new Error("node credential key not loaded");
    const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(payload.iv, "base64"));
    decipher.setAuthTag(Buffer.from(payload.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(payload.ciphertext, "base64")), decipher.final()]).toString("utf8");
  }

  private async persist(): Promise<void> {
    const records = [...this.tokens.values()].map((record) => {
      if (!record.invokeCredential) return record;
      const { invokeCredential, ...rest } = record;
      return { ...rest, invokeCredentialEnc: this.encrypt(invokeCredential) };
    });
    await atomicWriteJson(this.tokenFile, records);
  }

  /** 签发节点凭证：返回明文（仅部署时交给节点），控制面只存哈希 */
  async issueToken(instanceId: string): Promise<string> {
    const token = randomBytes(32).toString("hex");
    const old = this.tokens.get(instanceId);
    // 轮换凭证时保留部署元数据，否则已部署实例会从列表中消失、路由失效。
    const record: NodeTokenRecord = {
      ...(old ?? {}),
      instanceId,
      tokenHash: sha256(token),
      createdAt: old?.createdAt ?? Date.now(),
    };
    delete record.revokedAt;
    this.tokens.set(instanceId, record);
    await this.persist();
    return token;
  }

  /** 校验节点凭证（常量时间比对哈希） */
  verifyToken(instanceId: string, token: string | undefined): boolean {
    if (!token) return false;
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return false;
    const a = Buffer.from(sha256(token));
    const b = Buffer.from(record.tokenHash);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** 部署成功后登记远端访问信息 */
  async setDeployment(instanceId: string, info: {
    endpoint: string;
    port: number;
    remoteHost: string;
    remoteHome: string;
    invokeCredential: string;
    connectionId?: string;
    modelName?: string;
    deployTemplateId?: string;
    deployTemplateName?: string;
    deployTemplateCapabilities?: string[];
  }): Promise<void> {
    const record = this.tokens.get(instanceId);
    if (!record) return;
    Object.assign(record, info);
    await this.persist();
  }

  /** 远端实例的模型随 Bot 设置/Bot 设置页改动即时同步，供 /invoke 按新模型解析配置 */
  async setModelName(instanceId: string, modelName: string): Promise<void> {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return;
    record.modelName = modelName;
    await this.persist();
  }

  /** 部署前快照旧记录；失败时 restore 恢复，避免误撤原可用实例 */
  snapshot(instanceId: string): NodeTokenRecord | undefined {
    const record = this.tokens.get(instanceId);
    return record ? { ...record, ...(record.deployTemplateCapabilities ? { deployTemplateCapabilities: [...record.deployTemplateCapabilities] } : {}) } : undefined;
  }

  async restore(snapshot: NodeTokenRecord | undefined): Promise<void> {
    if (!snapshot) return;
    this.tokens.set(snapshot.instanceId, { ...snapshot });
    await this.persist();
  }

  /** 撤销节点凭证：同时清掉远端部署信息与调用凭证，避免已撤销实例继续被路由或调用 */
  async revokeToken(instanceId: string): Promise<boolean> {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return false;
    record.revokedAt = Date.now();
    delete record.endpoint;
    delete record.port;
    delete record.remoteHost;
    delete record.remoteHome;
    delete record.invokeCredential;
    delete record.connectionId;
    delete record.modelName;
    delete record.deployTemplateId;
    delete record.deployTemplateName;
    delete record.deployTemplateCapabilities;
    await this.persist();
    return true;
  }

  /** 是否已知实例（仅未撤销凭证；旧长轮询注册状态已移除） */
  hasInstance(instanceId: string): boolean {
    const token = this.tokens.get(instanceId);
    return Boolean(token && !token.revokedAt);
  }

  /** 是否存在未撤销的节点凭证 */
  hasActiveToken(instanceId: string): boolean {
    const record = this.tokens.get(instanceId);
    return Boolean(record && !record.revokedAt);
  }

  /** 部署信息（供列表展示访问地址与在线探测） */
  getDeployment(instanceId: string): {
    endpoint?: string; port?: number; remoteHost?: string; remoteHome?: string; invokeCredential?: string;
    connectionId?: string; modelName?: string;
    deployTemplateId?: string; deployTemplateName?: string; deployTemplateCapabilities?: string[];
    ownerUserId?: string; agentVersion?: string; protocolVersion?: number; status?: string;
    name?: string; description?: string; labels?: string[]; maxBots?: number; maxMemoryMb?: number;
    allowedRoots?: string[]; upgradeHistory?: Array<{ at: number; from?: string; to: string; ok: boolean }>;
    bots?: Record<string, BotProcessRecord>;
  } {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return {};
    return {
      ...(record.endpoint ? { endpoint: record.endpoint } : {}),
      ...(record.port ? { port: record.port } : {}),
      ...(record.remoteHost ? { remoteHost: record.remoteHost } : {}),
      ...(record.remoteHome ? { remoteHome: record.remoteHome } : {}),
      ...(record.invokeCredential ? { invokeCredential: record.invokeCredential } : {}),
      ...(record.connectionId ? { connectionId: record.connectionId } : {}),
      ...(record.modelName ? { modelName: record.modelName } : {}),
      ...(record.deployTemplateId ? { deployTemplateId: record.deployTemplateId } : {}),
      ...(record.deployTemplateName ? { deployTemplateName: record.deployTemplateName } : {}),
      ...(record.deployTemplateCapabilities ? { deployTemplateCapabilities: [...record.deployTemplateCapabilities] } : {}),
      ...(record.ownerUserId ? { ownerUserId: record.ownerUserId } : {}),
      ...(record.agentVersion ? { agentVersion: record.agentVersion } : {}),
      ...(record.protocolVersion !== undefined ? { protocolVersion: record.protocolVersion } : {}),
      ...(record.status ? { status: record.status } : {}),
      ...(record.name ? { name: record.name } : {}),
      ...(record.description ? { description: record.description } : {}),
      ...(record.labels ? { labels: [...record.labels] } : {}),
      ...(record.maxBots !== undefined ? { maxBots: record.maxBots } : {}),
      ...(record.maxMemoryMb !== undefined ? { maxMemoryMb: record.maxMemoryMb } : {}),
      ...(record.allowedRoots ? { allowedRoots: [...record.allowedRoots] } : {}),
      ...(record.upgradeHistory ? { upgradeHistory: [...record.upgradeHistory] } : {}),
      ...(record.bots ? { bots: { ...record.bots } } : {}),
    };
  }

  /** 节点归属校验：节点必须属于当前用户（匿名 owner 兼容） */
  canAccess(instanceId: string, ownerUserId?: string): boolean {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return false;
    if (!ownerUserId) return true; // anonymous owner
    return record.ownerUserId === undefined || record.ownerUserId === ownerUserId;
  }

  /** 设置节点属性（租户归属/版本/状态/元数据/配额/维护模式）。返回变更前的字段快照，供审计。 */
  async setNodeMeta(instanceId: string, meta: {
    ownerUserId?: string; agentVersion?: string; protocolVersion?: number;
    status?: "active" | "maintenance" | "draining";
    name?: string; description?: string; labels?: string[];
    maxBots?: number; maxMemoryMb?: number; allowedRoots?: string[];
  }): Promise<Record<string, unknown>> {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return {};
    const before: Record<string, unknown> = {};
    for (const key of Object.keys(meta) as Array<keyof typeof meta>) {
      before[key] = (record as unknown as Record<string, unknown>)[key];
    }
    Object.assign(record, meta);
    await this.persist();
    return before;
  }

  /** 追加升级历史（保留最近 20 条）。 */
  async recordUpgrade(instanceId: string, entry: { from?: string; to: string; ok: boolean }): Promise<void> {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return;
    record.upgradeHistory = [...(record.upgradeHistory ?? []), { ...entry, at: Date.now() }].slice(-20);
    await this.persist();
  }

  /**
   * 轮换节点调用凭证（阶段 2c）：生成新凭证并替换内存值，旧凭证立即失效。
   * 返回明文供控制面经 SSH 下发到节点 agent；节点侧需双凭证过渡时由 agent 自行处理。
   */
  async rotateCredential(instanceId: string): Promise<string | null> {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return null;
    const next = randomBytes(32).toString("hex");
    record.invokeCredential = next;
    await this.persist();
    return next;
  }

  /** 更新节点上某个 Bot 子进程记录 */
  async upsertBot(instanceId: string, bot: BotProcessRecord): Promise<void> {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return;
    record.bots = { ...(record.bots ?? {}), [bot.botId]: bot };
    await this.persist();
  }

  async removeBot(instanceId: string, botId: string): Promise<void> {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return;
    const bots = { ...(record.bots ?? {}) };
    delete bots[botId];
    record.bots = bots;
    await this.persist();
  }

  listBots(instanceId: string): BotProcessRecord[] {
    const record = this.tokens.get(instanceId);
    if (!record || record.revokedAt) return [];
    return Object.values(record.bots ?? {});
  }

  /** 已接入实例列表：未撤销凭证，供绑定远端 Bot 选择 */
  listInstances(): Array<{ instanceId: string; online: boolean; endpoint?: string; port?: number; remoteHost?: string; connectionId?: string; modelName?: string; deployTemplateId?: string; deployTemplateName?: string }> {
    const ids = new Set<string>();
    for (const [id, token] of this.tokens) if (!token.revokedAt) ids.add(id);
    return [...ids].sort().map((instanceId) => {
      const deployment = this.getDeployment(instanceId);
      return {
        instanceId,
        online: false, // 实际在线状态由 server 通过 /health 探测后覆盖
        ...(deployment.endpoint ? { endpoint: deployment.endpoint } : {}),
        ...(deployment.port ? { port: deployment.port } : {}),
        ...(deployment.remoteHost ? { remoteHost: deployment.remoteHost } : {}),
        ...(deployment.connectionId ? { connectionId: deployment.connectionId } : {}),
        ...(deployment.modelName ? { modelName: deployment.modelName } : {}),
        ...(deployment.deployTemplateId ? { deployTemplateId: deployment.deployTemplateId } : {}),
        ...(deployment.deployTemplateName ? { deployTemplateName: deployment.deployTemplateName } : {}),
      };
    });
  }

}
