/**
 * 控制面节点注册与凭证管理（M3）。
 * - 节点凭证：控制面只存 SHA-256 哈希，明文仅在部署时经 SSH 写入节点；
 * - 部署信息：下发 HTTP worker 后额外保存 endpoint 与调用用凭证（供 /health 探活与 /invoke Bearer 认证）；
 * - 注册状态：NodeHello 握手后登记能力/在线状态/心跳；
 * - 任务队列：poll 拉取待下发任务，result 回投结果。
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { NodeHello, NodeResult, NodeTask } from "@hl/fabric";
import { atomicWriteJson } from "@hl/harness";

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
  /** 调用远端 /invoke 用的凭证明文（部署时生成，非握手凭证的替代） */
  invokeCredential?: string;
  /** 部署时使用的 SSH 连接 id；用于在同一台服务器浏览远端目录 */
  connectionId?: string;
  /** 远端实例在界面选择的模型名 */
  modelName?: string;
  /** 部署模板快照 */
  deployTemplateId?: string;
  deployTemplateName?: string;
  deployTemplateCapabilities?: string[];
}

interface RegisteredNode {
  instanceId: string;
  capabilities: NodeHello["capabilities"];
  lastSeen: number;
  online: boolean;
}

const HEARTBEAT_TIMEOUT_MS = 60_000;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class NodeRegistry {
  private readonly tokenFile: string;
  private readonly tokens = new Map<string, NodeTokenRecord>();
  private readonly nodes = new Map<string, RegisteredNode>();
  private readonly tasks = new Map<string, NodeTask[]>();
  private readonly results = new Map<string, NodeResult[]>();
  private readonly cursor = new Map<string, number>();

  constructor(dataDir: string) {
    this.tokenFile = path.join(dataDir, "node-tokens.json");
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.tokenFile, "utf8")) as NodeTokenRecord[];
      this.tokens.clear();
      for (const t of raw) if (t && t.instanceId && t.tokenHash) this.tokens.set(t.instanceId, t);
    } catch { /* 无文件：空 */ }
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.tokenFile, [...this.tokens.values()]);
  }

  /** 签发节点凭证：返回明文（仅部署时交给节点），控制面只存哈希 */
  async issueToken(instanceId: string): Promise<string> {
    const token = randomBytes(32).toString("hex");
    const old = this.tokens.get(instanceId);
    const record: NodeTokenRecord = { instanceId, tokenHash: sha256(token), createdAt: Date.now() };
    if (old) record.createdAt = old.createdAt;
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

  /** 握手：校验凭证后登记节点 */
  hello(hello: NodeHello): boolean {
    if (!this.verifyToken(hello.instanceId, hello.credential)) return false;
    this.nodes.set(hello.instanceId, {
      instanceId: hello.instanceId,
      capabilities: hello.capabilities,
      lastSeen: Date.now(),
      online: true,
    });
    if (!this.tasks.has(hello.instanceId)) this.tasks.set(hello.instanceId, []);
    if (!this.results.has(hello.instanceId)) this.results.set(hello.instanceId, []);
    return true;
  }

  /** 心跳：刷新在线状态 */
  heartbeat(instanceId: string): void {
    const node = this.nodes.get(instanceId);
    if (node) { node.lastSeen = Date.now(); node.online = true; }
  }

  /** 判定节点是否在线（心跳超时即离线） */
  isOnline(instanceId: string): boolean {
    const node = this.nodes.get(instanceId);
    return Boolean(node && node.online && Date.now() - node.lastSeen < HEARTBEAT_TIMEOUT_MS);
  }

  /** 是否已知实例（未撤销凭证或已注册节点） */
  hasInstance(instanceId: string): boolean {
    const token = this.tokens.get(instanceId);
    return Boolean((token && !token.revokedAt) || this.nodes.has(instanceId));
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
    };
  }

  /** 已接入实例列表：未撤销凭证与已注册节点合并，供绑定远端 Bot 选择 */
  listInstances(): Array<{ instanceId: string; online: boolean; endpoint?: string; port?: number; remoteHost?: string; connectionId?: string; modelName?: string; deployTemplateId?: string; deployTemplateName?: string }> {
    const ids = new Set<string>();
    for (const [id, token] of this.tokens) if (!token.revokedAt) ids.add(id);
    for (const id of this.nodes.keys()) ids.add(id);
    return [...ids].sort().map((instanceId) => {
      const deployment = this.getDeployment(instanceId);
      return {
        instanceId,
        online: this.isOnline(instanceId),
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

  listNodes(): Array<{ instanceId: string; online: boolean; capabilities: NodeHello["capabilities"]; lastSeen: number }> {
    return [...this.nodes.values()].map((n) => ({
      instanceId: n.instanceId,
      online: this.isOnline(n.instanceId),
      capabilities: n.capabilities,
      lastSeen: n.lastSeen,
    }));
  }

  /** 下发任务到节点队列 */
  enqueueTask(instanceId: string, task: NodeTask): void {
    if (!this.tasks.has(instanceId)) this.tasks.set(instanceId, []);
    this.tasks.get(instanceId)!.push(task);
  }

  /** poll：从游标之后拉取任务（长轮询由上层 Transport 处理） */
  pollTasks(instanceId: string, after: number): { tasks: NodeTask[]; nextCursor: number } {
    const all = this.tasks.get(instanceId) ?? [];
    const tasks = all.slice(this.cursor.get(instanceId) ?? 0);
    const nextCursor = (this.cursor.get(instanceId) ?? 0) + tasks.length;
    this.cursor.set(instanceId, nextCursor);
    this.heartbeat(instanceId);
    return { tasks, nextCursor };
  }

  /** 回投结果 */
  submitResult(result: NodeResult): void {
    if (!this.results.has(result.taskId)) this.results.set(result.taskId, []);
    this.results.get(result.taskId)!.push(result);
  }

  getResults(taskId: string): NodeResult[] {
    return this.results.get(taskId) ?? [];
  }
}
