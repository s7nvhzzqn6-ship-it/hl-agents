import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "@hl/harness";
import {
  checkPluginPermissions,
  type PluginContribution,
  type PluginManifest,
  type PluginUiContribution,
  type TrustPolicy,
} from "@hl/agent-core";
import type { Tool } from "@hl/agent-core";
import type {
  PluginKind,
  PluginRuntimeStatus,
  PluginStoppedReason,
  PluginUiMode,
  PluginUiView,
} from "@hl/contracts";

/**
 * 插件仓库（P2）。
 *
 * 插件 = 一个 JSON manifest + 工具定义，执行通过宿主注入的 executor（与连接器同构，
 * 不执行任意第三方 JS，无沙箱需求）。这与 v1 边界一致：工具级插件、显式信任、
 * 不做开放市场。
 *
 * v2 起支持：
 * - 内置插件（registerBuiltin，由宿主提供 manifest 与运行时）；
 * - 外置目录插件（externalPluginsDir/<id>/plugin.json）；
 * - 信任与启用状态持久化到 <dataDir>/plugins/state.json。
 *
 * 旧 manifest 文件格式（<dataDir>/plugins/<id>.json）保持不变：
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
  /** 插件来源；缺省视为 legacy（v1 工具级插件） */
  kind?: PluginKind;
  /** v2 UI 贡献视图 */
  ui?: PluginUiView;
  /** 插件 UI 允许调用的 RPC 方法白名单 */
  uiApi?: string[];
  /** 全局停用（v2 内置/外置插件）；停用后不贡献工具、不可打开、进程停止 */
  disabled?: boolean;
  /** 运行时状态（由宿主插件服务更新） */
  runtime?: {
    status: PluginRuntimeStatus;
    error?: string;
    stoppedReason?: PluginStoppedReason;
    pid?: number;
    rssMb?: number;
    lastActivityAt?: number;
    idleTimeoutMs?: number;
  };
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
  /** 外置插件目录；缺省为 <dataDir 的父目录>/plugins */
  externalPluginsDir?: string;
  trustPolicy?: TrustPolicy;
  logger?: (event: Record<string, unknown>) => void;
}

/** 宿主管理器只依赖的插件门面（PluginRegistry / PluginService 均满足） */
export interface PluginFacade {
  init(): Promise<void>;
  close?(): Promise<void>;
  onChanged(listener: () => void): () => void;
  list(): PluginRecord[];
  get(id: string): PluginRecord | undefined;
  install(record: PluginRecord): Promise<{ ok: boolean; error?: string; needsTrust?: boolean }>;
  uninstall(id: string): Promise<boolean>;
  setTrusted(id: string, trusted: boolean): Promise<boolean>;
  setEnabledFor(id: string, botId: string, enabled: boolean): Promise<boolean>;
  visibleFor(botId: string): PluginRecord[];
  toolsFor(botId: string): Tool[];
  promptSectionFor(botId: string): string;
  rpc?(id: string, method: string, params: unknown): Promise<unknown>;
  restart?(id: string): Promise<void>;
  logs?(id: string): string[];
  readUiAsset?(id: string, relPath: string): Promise<{ content: Buffer; contentType: string } | null>;
  setDisabled?(id: string, disabled: boolean): Promise<boolean>;
  stop?(id: string): Promise<void>;
  lease?(
    id: string,
    action: "acquire" | "renew" | "release",
    leaseId?: string,
  ): Promise<{ leaseId?: string; ttlMs?: number; ok?: boolean }>;
  refreshStats?(): Promise<void>;
}

interface PluginStateEntry {
  trusted?: boolean;
  enabledFor?: string[];
  disabled?: boolean;
}

type PluginStateMap = Record<string, PluginStateEntry>;

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function pluginKind(record: PluginRecord): PluginKind {
  return record.kind ?? "legacy";
}

/** 将 manifest 的 ui 贡献归一化为对外视图；未指定 mode 时按来源取默认值 */
export function pluginUiView(ui: PluginUiContribution, defaultMode: PluginUiMode): PluginUiView {
  return {
    mode: ui.mode ?? defaultMode,
    ...(ui.entry !== undefined ? { entry: ui.entry } : {}),
    ...(ui.title !== undefined ? { title: ui.title } : {}),
  };
}

function isPathLikeRuntimeArg(arg: string): boolean {
  if (!arg) return false;
  if (arg.startsWith("-") && !arg.includes("/") && !arg.includes("\\")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg)) return false;
  if (path.isAbsolute(arg) || /^[A-Za-z]:[\\/]/.test(arg)) return true;
  if (arg.startsWith(".") || arg.includes("/") || arg.includes("\\")) return true;
  return /\.[A-Za-z0-9]{1,10}$/.test(arg);
}

/**
 * 解析外置插件 runtime.args：路径形态参数相对插件目录解析，
 * 解析结果不得越出插件目录（越界时返回 escaped）。
 */
export function resolveExternalRuntimeArgs(
  pluginDir: string,
  args: readonly string[] | undefined,
): { resolved: string[]; escaped?: string } {
  const root = path.resolve(pluginDir);
  const resolved: string[] = [];
  for (const arg of args ?? []) {
    if (!isPathLikeRuntimeArg(arg)) {
      resolved.push(arg);
      continue;
    }
    const abs = path.resolve(root, arg);
    const rel = path.relative(root, abs);
    const inside = rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
    if (!inside) return { resolved, escaped: arg };
    resolved.push(abs);
  }
  return { resolved };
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

export class PluginRegistry implements PluginFacade {
  private readonly dir: string;
  private readonly externalDir: string;
  private readonly trustPolicy: TrustPolicy;
  private readonly logger: PluginRegistryOptions["logger"];
  private readonly executor: PluginExecutor | undefined;
  private records = new Map<string, PluginRecord>();
  private builtins = new Map<string, PluginRecord>();
  private state: PluginStateMap = {};
  private initialized = false;
  private changeListeners = new Set<() => void>();

  constructor(options: PluginRegistryOptions, executor?: PluginExecutor) {
    this.dir = path.join(options.dataDir, "plugins");
    this.externalDir = options.externalPluginsDir ?? path.join(path.dirname(options.dataDir), "plugins");
    this.trustPolicy = options.trustPolicy ?? {};
    this.logger = options.logger;
    this.executor = executor;
  }

  private async persist(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  /** 原子写：先写临时文件再 rename，避免并发/崩溃留下半截 JSON */
  private async writeJsonAtomic(target: string, payload: unknown): Promise<void> {
    await this.persist();
    const temp = target + ".tmp";
    await writeFile(temp, JSON.stringify(payload, null, 2), "utf8");
    await renameWithRetry(temp, target);
  }

  private async writeRecord(id: string, record: PluginRecord): Promise<void> {
    await this.writeJsonAtomic(this.fileFor(id), record);
  }

  private async saveState(): Promise<void> {
    await this.writeJsonAtomic(path.join(this.dir, "state.json"), this.state);
  }

  private async loadState(): Promise<PluginStateMap> {
    const file = path.join(this.dir, "state.json");
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        this.logger?.({ event: "plugin.state_read_failed", file, error: String(error) });
      }
      return {};
    }
    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch (error) {
      this.logger?.({ event: "plugin.state_parse_failed", file, error: String(error) });
      return {};
    }
    if (!isRecord(doc)) return {};
    const state: PluginStateMap = {};
    for (const [id, entry] of Object.entries(doc)) {
      if (!isRecord(entry)) continue;
      const normalized: PluginStateEntry = {};
      if (typeof entry.trusted === "boolean") normalized.trusted = entry.trusted;
      if (Array.isArray(entry.enabledFor) && entry.enabledFor.every((v) => typeof v === "string")) {
        normalized.enabledFor = entry.enabledFor as string[];
      }
      if (typeof entry.disabled === "boolean") normalized.disabled = entry.disabled;
      state[id] = normalized;
    }
    return state;
  }

  private fileFor(id: string): string {
    // id 来自 URL 参数，必须校验为纯文件名，防止 ../ 路径穿越
    if (!PLUGIN_ID_PATTERN.test(id)) {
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
    const kind = pluginKind(record);
    let violations = check.violations.filter((violation) => {
      // v1 旧插件原先不限制工具名长度（如单字符 "t"），保持向后兼容
      if (kind !== "legacy" || !violation.startsWith("invalid tool name: ")) return true;
      return !/^[a-z][a-z0-9_]{0,63}$/.test(violation.slice("invalid tool name: ".length));
    });
    if (kind === "external") {
      // 外置目录插件未显式信任时一律不可用（即使没有声明敏感权限）
      violations = violations.filter((violation) => !violation.includes("not trusted"));
      if (!record.trusted) violations.push("plugin not trusted");
      const pluginDir = path.join(this.externalDir, record.manifest.id);
      const resolution = resolveExternalRuntimeArgs(pluginDir, record.manifest.runtime?.args);
      if (resolution.escaped !== undefined) {
        violations.push("runtime arg escapes plugin directory: " + resolution.escaped);
      }
    }
    record.error = violations.length > 0 ? violations.join("; ") : undefined;
    if (violations.length > 0) {
      this.logger?.({ event: "plugin.rejected", id: record.manifest.id, violations });
    }
    return violations.length === 0;
  }

  /** 重新校验全部记录并处理跨插件工具重名；后加载者被标记错误并禁用 */
  private revalidateAll(): void {
    for (const record of this.records.values()) this.validate(record);
    this.applyDuplicateErrors(this.records.values());
  }

  private applyDuplicateErrors(records: Iterable<PluginRecord>): void {
    const seen = new Map<string, string>();
    for (const record of records) {
      if (record.error) continue;
      let duplicate: string | undefined;
      for (const tool of record.contribution.tools) {
        if (seen.has(tool.name)) {
          duplicate = tool.name;
          break;
        }
      }
      if (duplicate !== undefined) {
        record.error = "duplicate tool name: " + duplicate;
        this.logger?.({
          event: "plugin.duplicate_tool",
          id: record.manifest.id,
          tool: duplicate,
          other: seen.get(duplicate),
        });
        continue;
      }
      for (const tool of record.contribution.tools) seen.set(tool.name, record.manifest.id);
    }
  }

  private buildBuiltinRecord(builtin: PluginRecord): PluginRecord {
    const saved = this.state[builtin.manifest.id];
    const record: PluginRecord = {
      ...builtin,
      kind: "builtin",
      trusted: true,
    };
    if (saved && Array.isArray(saved.enabledFor)) record.enabledFor = [...saved.enabledFor];
    else delete record.enabledFor;
    if (saved && typeof saved.disabled === "boolean") record.disabled = saved.disabled;
    else delete record.disabled;
    return record;
  }

  /** 注册内置插件（须在 init 前调用；init 时统一校验与装配） */
  registerBuiltin(record: PluginRecord): void {
    const builtin: PluginRecord = {
      ...record,
      kind: "builtin",
      trusted: true,
    };
    this.builtins.set(builtin.manifest.id, builtin);
    if (this.initialized) {
      const next = this.buildBuiltinRecord(builtin);
      this.validate(next);
      this.records.set(next.manifest.id, next);
      this.applyDuplicateErrors(this.records.values());
      this.notify();
    }
  }

  private async scanExternal(next: Map<string, PluginRecord>): Promise<void> {
    let entries;
    try {
      entries = await readdir(this.externalDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      if (!PLUGIN_ID_PATTERN.test(id)) {
        this.logger?.({ event: "plugin.external_skipped", dir: id, reason: "invalid plugin id" });
        continue;
      }
      const pluginDir = path.join(this.externalDir, id);
      const manifestPath = path.join(pluginDir, "plugin.json");
      let raw: string;
      try {
        raw = await readFile(manifestPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        this.logger?.({ event: "plugin.external_skipped", dir: id, reason: String(error) });
        continue;
      }
      let doc: unknown;
      try {
        doc = JSON.parse(raw);
      } catch (error) {
        this.logger?.({ event: "plugin.parse_failed", file: manifestPath, error: String(error) });
        continue;
      }
      if (
        !isRecord(doc) ||
        doc.schemaVersion !== 2 ||
        typeof doc.id !== "string" ||
        typeof doc.version !== "string" ||
        typeof doc.description !== "string" ||
        typeof doc.runtime !== "object" ||
        doc.runtime === null ||
        !isRecord(doc.runtime) ||
        typeof doc.runtime.command !== "string" ||
        !doc.runtime.command.trim() ||
        !Array.isArray(doc.permissions) ||
        doc.permissions.some((permission) => !isRecord(permission) || typeof permission.kind !== "string") ||
        (doc.contributes !== undefined && !isRecord(doc.contributes))
      ) {
        this.logger?.({ event: "plugin.external_skipped", dir: id, reason: "invalid manifest" });
        continue;
      }
      if (doc.id !== id) {
        this.logger?.({ event: "plugin.external_skipped", dir: id, reason: "id mismatch" });
        continue;
      }
      const contributes = doc.contributes as Record<string, unknown> | undefined;
      if (
        contributes &&
        ((contributes.tools !== undefined &&
          (!Array.isArray(contributes.tools) ||
            contributes.tools.some((tool) => !isRecord(tool) || typeof tool.name !== "string"))) ||
          (contributes.ui !== undefined && !isRecord(contributes.ui)) ||
          (contributes.uiApi !== undefined &&
            (!Array.isArray(contributes.uiApi) || contributes.uiApi.some((method) => typeof method !== "string"))))
      ) {
        this.logger?.({ event: "plugin.external_skipped", dir: id, reason: "invalid contributes" });
        continue;
      }
      const runtime = doc.runtime as Record<string, unknown>;
      if (runtime.args !== undefined && (!Array.isArray(runtime.args) || runtime.args.some((arg) => typeof arg !== "string"))) {
        this.logger?.({ event: "plugin.external_skipped", dir: id, reason: "invalid runtime args" });
        continue;
      }
      const manifest = doc as unknown as PluginManifest;
      const saved = this.state[id];
      const tools = Array.isArray(contributes?.tools)
        ? (contributes.tools as PluginToolDefinition[])
        : [];
      const uiContribution = contributes?.ui as PluginUiContribution | undefined;
      const record: PluginRecord = {
        manifest,
        contribution: {
          tools,
          ...(typeof contributes?.promptSection === "string" ? { promptSection: contributes.promptSection } : {}),
        },
        trusted: saved?.trusted === true,
        ...(saved && Array.isArray(saved.enabledFor) ? { enabledFor: [...saved.enabledFor] } : {}),
        ...(saved && typeof saved.disabled === "boolean" ? { disabled: saved.disabled } : {}),
        kind: "external",
        ...(uiContribution ? { ui: pluginUiView(uiContribution, "iframe") } : {}),
        ...(Array.isArray(contributes?.uiApi) ? { uiApi: [...(contributes.uiApi as string[])] } : {}),
      };
      this.validate(record);
      next.set(id, record);
    }
  }

  /** 扫描插件目录并加载；坏文件记录 error 而不抛出，避免影响宿主启动 */
  async init(): Promise<void> {
    await this.persist();
    this.state = await this.loadState();
    const next = new Map<string, PluginRecord>();
    for (const builtin of this.builtins.values()) {
      const record = this.buildBuiltinRecord(builtin);
      this.validate(record);
      next.set(record.manifest.id, record);
    }
    let files: string[] = [];
    try {
      files = (await readdir(this.dir)).filter((f) => f.endsWith(".json") && f !== "state.json").sort();
    } catch {
      files = [];
    }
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
    await this.scanExternal(next);
    this.applyDuplicateErrors(next.values());
    this.records = next;
    this.initialized = true;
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
    const nextRecord: PluginRecord = { ...record, kind: record.kind ?? "legacy" };
    this.validate(nextRecord);
    if (!nextRecord.error) {
      const existingSeen = new Map<string, string>();
      for (const existing of this.records.values()) {
        if (existing.manifest.id === nextRecord.manifest.id || existing.error) continue;
        for (const tool of existing.contribution.tools) existingSeen.set(tool.name, existing.manifest.id);
      }
      const duplicate = nextRecord.contribution.tools.find((tool) => existingSeen.has(tool.name));
      if (duplicate) nextRecord.error = "duplicate tool name: " + duplicate.name;
    }
    // 仅因未信任被拒的插件允许安装：先落盘，等用户显式 setTrusted 后生效。
    // 其它违规（id/version/工具名越权/数量超限）仍拒绝。
    const trustOnly = this.onlyUntrusted(
      (nextRecord.error ?? "").split("; ").filter(Boolean),
    );
    if (nextRecord.error && !trustOnly) {
      return { ok: false, error: nextRecord.error };
    }
    await this.writeRecord(nextRecord.manifest.id, nextRecord);
    this.records.set(nextRecord.manifest.id, nextRecord);
    this.applyDuplicateErrors(this.records.values());
    this.notify();
    return { ok: true, ...(trustOnly ? { needsTrust: true } : {}) };
  }

  /** 卸载插件；删除文件并通知 */
  async uninstall(id: string): Promise<boolean> {
    const file = this.fileFor(id); // 先校验 id，防止路径穿越
    const record = this.records.get(id);
    if (!record) return false;
    if (pluginKind(record) !== "legacy") return false;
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
    const kind = pluginKind(record);
    if (kind === "builtin") {
      record.trusted = true;
      return true;
    }
    record.trusted = trusted;
    if (kind === "external") {
      const entry = (this.state[id] ??= {});
      entry.trusted = trusted;
      this.revalidateAll();
      await this.saveState();
    } else {
      this.revalidateAll();
      await this.writeRecord(id, record);
    }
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
    const kind = pluginKind(record);
    if (kind === "external" || kind === "builtin") {
      const entry = (this.state[id] ??= {});
      entry.enabledFor = [...record.enabledFor];
      await this.saveState();
    } else {
      await this.writeRecord(id, record);
    }
    this.notify();
    return true;
  }

  /** 全局启用/停用（仅 v2 内置/外置插件；legacy 返回 false） */
  async setDisabled(id: string, disabled: boolean): Promise<boolean> {
    this.fileFor(id); // 校验 id 格式，拒绝路径穿越
    const record = this.records.get(id);
    if (!record) return false;
    const kind = pluginKind(record);
    if (kind !== "builtin" && kind !== "external") return false;
    record.disabled = disabled;
    const entry = (this.state[id] ??= {});
    entry.disabled = disabled;
    await this.saveState();
    this.notify();
    return true;
  }

  /** 某 Bot 实际可见且可用的插件记录 */
  visibleFor(botId: string): PluginRecord[] {
    const result: PluginRecord[] = [];
    for (const record of this.records.values()) {
      if (record.error) continue;
      if (record.disabled === true) continue;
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
