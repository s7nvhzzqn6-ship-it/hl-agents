import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "@hl/harness";
import {
  checkPluginPermissions,
  type PluginContribution,
  type PluginManifest,
  type TrustPolicy,
} from "@hl/agent-core";
import type { Tool } from "@hl/agent-core";

/**
 * 插件仓库（P2）。
 *
 * 插件 = 一个 JSON manifest + 工具定义，执行通过宿主注入的 executor（与连接器同构，
 * 不执行任意第三方 JS，无沙箱需求）。这与 v1 边界一致：工具级插件、显式信任、
 * 不做开放市场。
 *
 * manifest 文件格式（<dataDir>/plugins/<id>.json）：
 * {
 *   "manifest": { id, version, description, permissions },
 *   "contribution": { tools: [...], promptSection? },
 *   "trusted": boolean
 * }
 */

export interface PluginToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  risk: "read" | "write" | "destructive";
  idempotent: boolean;
  hint?: string;
}

export interface PluginRecord {
  manifest: PluginManifest;
  contribution: {
    tools: PluginToolDefinition[];
    promptSection?: string;
  };
  /** 是否已显式信任；未信任的敏感权限插件不加载 */
  trusted: boolean;
  /** 每 Bot 启用列表；undefined 表示对所有 Bot 启用 */
  enabledFor?: string[];
  /** 加载失败原因；有值时该插件不贡献工具 */
  error?: string;
}

export interface PluginExecutor {
  (input: { pluginId: string; tool: string; args: Record<string, unknown> }): Promise<{
    ok: boolean;
    content: string;
    meta?: Record<string, unknown>;
    error?: { code: string; message: string; retryable: boolean };
  }>;
}

export interface PluginRegistryOptions {
  dataDir: string;
  trustPolicy?: TrustPolicy;
  logger?: (event: Record<string, unknown>) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePluginFile(raw: string): PluginRecord | null {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(doc)) return null;
  const manifest = doc.manifest as PluginManifest | undefined;
  const contribution = doc.contribution as Record<string, unknown> | undefined;
  if (!manifest || typeof manifest.id !== "string" || !contribution) return null;
  const tools = Array.isArray(contribution.tools) ? (contribution.tools as PluginToolDefinition[]) : [];
  return {
    manifest,
    contribution: {
      tools,
      ...(typeof contribution.promptSection === "string" ? { promptSection: contribution.promptSection } : {}),
    },
    trusted: doc.trusted === true,
    ...(Array.isArray(doc.enabledFor) ? { enabledFor: doc.enabledFor as string[] } : {}),
  };
}

export class PluginRegistry {
  private readonly dir: string;
  private readonly trustPolicy: TrustPolicy;
  private readonly logger: PluginRegistryOptions["logger"];
  private readonly executor: PluginExecutor | undefined;
  private records = new Map<string, PluginRecord>();
  private changeListeners = new Set<() => void>();

  constructor(options: PluginRegistryOptions, executor?: PluginExecutor) {
    this.dir = path.join(options.dataDir, "plugins");
    this.trustPolicy = options.trustPolicy ?? {};
    this.logger = options.logger;
    this.executor = executor;
  }

  private async persist(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  /** 原子写：先写临时文件再 rename，避免并发/崩溃留下半截 JSON */
  private async writeRecord(id: string, record: PluginRecord): Promise<void> {
    await this.persist();
    const target = this.fileFor(id);
    const temp = target + ".tmp";
    await writeFile(temp, JSON.stringify(record, null, 2), "utf8");
    await renameWithRetry(temp, target);
  }

  private fileFor(id: string): string {
    // id 来自 URL 参数，必须校验为纯文件名，防止 ../ 路径穿越
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(id)) {
      throw new Error("invalid plugin id: " + id);
    }
    return path.join(this.dir, id + ".json");
  }

  /** 违规是否仅因"未信任"（这类插件可安装，但需显式信任后才可用） */
  private onlyUntrusted(violations: string[]): boolean {
    return violations.length > 0 && violations.every((v) => v.includes("not trusted"));
  }

  /** 用信任策略重新校验一条记录，更新其 error 状态；返回是否可用 */
  private validate(record: PluginRecord): boolean {
    const trustedIds = [
      ...(this.trustPolicy.trustedIds ?? []),
      ...(record.trusted ? [record.manifest.id] : []),
    ];
    const check = checkPluginPermissions(record.manifest, this.toContribution(record), {
      ...this.trustPolicy,
      trustedIds,
    });
    record.error = check.ok ? undefined : check.violations.join("; ");
    if (!check.ok) {
      this.logger?.({ event: "plugin.rejected", id: record.manifest.id, violations: check.violations });
    }
    return check.ok;
  }

  /** 扫描插件目录并加载；坏文件记录 error 而不抛出，避免影响宿主启动 */
  async init(): Promise<void> {
    await this.persist();
    let files: string[] = [];
    try {
      files = (await readdir(this.dir)).filter((f) => f.endsWith(".json"));
    } catch {
      files = [];
    }
    const next = new Map<string, PluginRecord>();
    for (const file of files) {
      let record: PluginRecord | null = null;
      try {
        record = parsePluginFile(await readFile(path.join(this.dir, file), "utf8"));
      } catch (error) {
        this.logger?.({ event: "plugin.parse_failed", file, error: String(error) });
      }
      if (!record) continue;
      this.validate(record);
      next.set(record.manifest.id, record);
    }
    this.records = next;
    this.notify();
  }

  private toContribution(record: PluginRecord): PluginContribution {
    return {
      tools: record.contribution.tools.map((def) => ({
        name: def.name,
        description: def.description,
        inputSchema: def.inputSchema,
        risk: def.risk,
        idempotent: def.idempotent,
        run: async () => ({ ok: false, content: "plugin executor not available", error: { code: "PLUGIN_EXEC_UNAVAILABLE", message: "plugin executor not available", retryable: false } }),
      })),
      promptSection: record.contribution.promptSection,
    };
  }

  /** 安装或更新一个插件；校验通过后落盘并通知 */
  async install(record: PluginRecord): Promise<{ ok: boolean; error?: string; needsTrust?: boolean }> {
    this.validate(record);
    // 仅因未信任被拒的插件允许安装：先落盘，等用户显式 setTrusted 后生效。
    // 其它违规（id/version/工具名越权/数量超限）仍拒绝。
    const trustOnly = this.onlyUntrusted(
      (record.error ?? "").split("; ").filter(Boolean),
    );
    if (record.error && !trustOnly) {
      return { ok: false, error: record.error };
    }
    await this.writeRecord(record.manifest.id, record);
    this.records.set(record.manifest.id, record);
    this.notify();
    return { ok: true, ...(trustOnly ? { needsTrust: true } : {}) };
  }

  /** 卸载插件；删除文件并通知 */
  async uninstall(id: string): Promise<boolean> {
    const file = this.fileFor(id); // 先校验 id，防止路径穿越
    const existed = this.records.delete(id);
    if (!existed) return false;
    await unlink(file).catch(() => undefined);
    this.notify();
    return true;
  }

  /** 设置信任；取消信任后敏感插件会被拒绝加载 */
  async setTrusted(id: string, trusted: boolean): Promise<boolean> {
    this.fileFor(id); // 校验 id 格式，拒绝路径穿越
    const record = this.records.get(id);
    if (!record) return false;
    record.trusted = trusted;
    // 取消/授予信任后必须重新校验：敏感权限在取消信任时应立即失效
    this.validate(record);
    await this.writeRecord(id, record);
    this.notify();
    return true;
  }

  /** 设置插件对某 Bot 的启用状态 */
  async setEnabledFor(id: string, botId: string, enabled: boolean): Promise<boolean> {
    this.fileFor(id); // 校验 id 格式，拒绝路径穿越
    const record = this.records.get(id);
    if (!record) return false;
    const set = new Set(record.enabledFor ?? []);
    if (enabled) set.add(botId);
    else set.delete(botId);
    record.enabledFor = [...set];
    await this.writeRecord(id, record);
    this.notify();
    return true;
  }

  /** 某 Bot 实际可见且可用的插件记录 */
  visibleFor(botId: string): PluginRecord[] {
    const result: PluginRecord[] = [];
    for (const record of this.records.values()) {
      if (record.error) continue;
      if (record.enabledFor && !record.enabledFor.includes(botId)) continue;
      result.push(record);
    }
    return result;
  }

  /** 把某 Bot 的插件工具物化为可注册的 Tool（执行委托给注入的 executor） */
  toolsFor(botId: string): Tool[] {
    const executor = this.executor;
    if (!executor) return [];
    const tools: Tool[] = [];
    for (const record of this.visibleFor(botId)) {
      const pluginId = record.manifest.id;
      for (const def of record.contribution.tools) {
        tools.push({
          name: def.name,
          description: def.description,
          inputSchema: def.inputSchema,
          risk: def.risk,
          idempotent: def.idempotent,
          async run(input: unknown) {
            try {
              const args = (input ?? {}) as Record<string, unknown>;
              const result = await executor({ pluginId, tool: def.name, args });
              return {
                ok: result.ok,
                content: result.content,
                ...(result.meta ? { meta: result.meta } : {}),
                ...(result.error ? { error: result.error } : {}),
              };
            } catch (error) {
              return {
                ok: false,
                content: error instanceof Error ? error.message : String(error),
                error: { code: "PLUGIN_CALL_FAILED", message: "plugin tool failed", retryable: false },
              };
            }
          },
        });
      }
    }
    return tools;
  }

  /** 某 Bot 的插件提示词片段 */
  promptSectionFor(botId: string): string {
    return this.visibleFor(botId)
      .map((r) => r.contribution.promptSection?.trim() ?? "")
      .filter(Boolean)
      .join("\n")
      .slice(0, 4_000);
  }

  list(): PluginRecord[] {
    return [...this.records.values()];
  }

  get(id: string): PluginRecord | undefined {
    return this.records.get(id);
  }

  onChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.changeListeners) {
      try { listener(); } catch (error) { this.logger?.({ event: "plugin.listener_failed", error: String(error) }); }
    }
  }
}