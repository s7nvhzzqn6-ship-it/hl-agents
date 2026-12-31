import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  HttpError,
  type HostEvent,
  type PluginLeaseResult,
  type PluginRuntimeStatus,
  type PluginStoppedReason,
} from "@hl/contracts";
import {
  PluginRegistry,
  pluginKind,
  pluginUiView,
  resolveExternalRuntimeArgs,
  type PluginExecutor,
  type PluginFacade,
  type PluginRecord,
} from "@hl/domain-bots";
import { PluginSupervisor, PluginSupervisorError } from "./supervisor.ts";
import type { PluginSupervisorOptions, SupervisedPluginSpec } from "./supervisor.ts";
import type { BuiltinPluginDescriptor } from "./builtin.ts";

export interface PluginServiceOptions {
  dataDir: string;
  /** 外置插件目录；缺省为 <dataDir 父目录>/plugins */
  externalPluginsDir?: string;
  logger?: (event: Record<string, unknown>) => void;
  onHostEvent?: (event: HostEvent) => void;
  supervisorOptions?: Partial<PluginSupervisorOptions>;
  /** 旧版（legacy）工具级插件沿用原连接器执行器 */
  legacyExecutor?: PluginExecutor;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function contentTypeFor(file: string): string {
  return MIME_BY_EXT[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

function pathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

const execFileAsync = promisify(execFile);
const RSS_CACHE_TTL_MS = 5_000;

function kbToMb(raw: string): number | undefined {
  const kb = Number(raw.replace(/[^\d.]/g, ""));
  if (!Number.isFinite(kb) || kb < 0) return undefined;
  return Math.round(kb / 1024);
}

async function readProcessRssMb(pid: number): Promise<number | undefined> {
  try {
    if (process.platform === "linux") {
      const raw = await readFile(`/proc/${pid}/status`, "utf8");
      const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(raw);
      if (!match) return undefined;
      return kbToMb(match[1]!);
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-p", String(pid)], {
        timeout: 2_000,
      });
      return kbToMb(stdout.trim());
    }
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "tasklist",
        ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        { timeout: 2_000, windowsHide: true },
      );
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim() || line.startsWith("INFO:")) continue;
        const fields = line.match(/"([^"]*)"/g);
        if (!fields || fields.length < 5) continue;
        const memory = fields[4]!.replace(/"/g, "").trim();
        if (!memory.endsWith("K")) continue;
        return kbToMb(memory);
      }
      return undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** 宿主插件服务：仓库（声明/状态）+ Supervisor（进程运行时）的装配层 */
export class PluginService implements PluginFacade {
  private readonly options: PluginServiceOptions;
  private readonly registry: PluginRegistry;
  private readonly supervisor: PluginSupervisor;
  private readonly externalDir: string;
  private readonly builtins = new Map<string, BuiltinPluginDescriptor>();
  private readonly registeredSpecs = new Map<string, SupervisedPluginSpec>();
  private readonly legacyExecutor: PluginExecutor | undefined;
  private readonly rssCache = new Map<number, { at: number; rssMb?: number }>();
  private syncChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: PluginServiceOptions) {
    this.options = options;
    this.externalDir = options.externalPluginsDir ?? path.join(path.dirname(options.dataDir), "plugins");
    this.legacyExecutor = options.legacyExecutor;
    this.registry = new PluginRegistry(
      {
        dataDir: options.dataDir,
        externalPluginsDir: this.externalDir,
        logger: options.logger,
      },
      async (input) => this.executePluginTool(input),
    );
    this.registry.onChanged(() => {
      void this.syncSupervisor();
    });
    this.supervisor = new PluginSupervisor({
      pluginDataRoot: path.join(options.dataDir, "plugin-data"),
      logger: options.logger,
      ...options.supervisorOptions,
      onEvent: (pluginId, event) => {
        this.options.onHostEvent?.({ type: "plugin.event", pluginId, event });
      },
      onStatus: (pluginId, status, error) => {
        this.applyRuntimeStatus(pluginId, status, error);
      },
    });
  }

  private supervisorStats(pluginId: string): {
    status: PluginRuntimeStatus;
    error?: string;
    stoppedReason?: PluginStoppedReason;
    pid?: number;
    lastActivityAt?: number;
    idleTimeoutMs: number;
  } | undefined {
    if (!this.supervisor.has(pluginId)) return undefined;
    try {
      return this.supervisor.stats(pluginId);
    } catch {
      return undefined;
    }
  }

  private runtimeFromStats(
    status: PluginRuntimeStatus,
    stats?: {
      status: PluginRuntimeStatus;
      error?: string;
      stoppedReason?: PluginStoppedReason;
      pid?: number;
      lastActivityAt?: number;
      idleTimeoutMs: number;
    },
    error?: string,
  ): NonNullable<PluginRecord["runtime"]> {
    const resolvedError = error ?? stats?.error;
    return {
      status,
      ...(resolvedError ? { error: resolvedError } : {}),
      ...(stats?.stoppedReason ? { stoppedReason: stats.stoppedReason } : {}),
      ...(stats?.pid !== undefined ? { pid: stats.pid } : {}),
      ...(stats?.lastActivityAt !== undefined ? { lastActivityAt: stats.lastActivityAt } : {}),
      ...(stats?.idleTimeoutMs !== undefined ? { idleTimeoutMs: stats.idleTimeoutMs } : {}),
    };
  }

  private applyRuntimeStatus(pluginId: string, status: PluginRuntimeStatus, error?: string): void {
    const record = this.registry.get(pluginId);
    if (record) {
      const stats = this.supervisorStats(pluginId);
      record.runtime = this.runtimeFromStats(status, stats, error);
    }
    this.options.onHostEvent?.({
      type: "plugin.status",
      pluginId,
      status,
      ...(error ? { error } : {}),
    });
  }

  private async executePluginTool(input: {
    pluginId: string;
    tool: string;
    args: Record<string, unknown>;
  }): Promise<{
    ok: boolean;
    content: string;
    meta?: Record<string, unknown>;
    error?: { code: string; message: string; retryable: boolean };
  }> {
    const record = this.registry.get(input.pluginId);
    const kind = record ? pluginKind(record) : "legacy";
    if (record?.disabled === true) {
      return {
        ok: false,
        content: "插件已停用",
        error: { code: "PLUGIN_DISABLED", message: "插件已停用", retryable: false },
      };
    }
    if (kind === "builtin" || kind === "external") {
      if (!record || !record.trusted || record.error) {
        return {
          ok: false,
          content: "plugin is not trusted or failed validation",
          error: {
            code: "PLUGIN_NOT_TRUSTED",
            message: record?.error ?? "plugin is not trusted",
            retryable: false,
          },
        };
      }
      try {
        return await this.supervisor.callTool(input.pluginId, input.tool, input.args);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof PluginSupervisorError ? error.code : "PLUGIN_CRASHED";
        const retryable = error instanceof PluginSupervisorError ? error.retryable : false;
        return {
          ok: false,
          content: message,
          error: { code, message, retryable },
        };
      }
    }
    if (this.legacyExecutor) {
      return await this.legacyExecutor(input);
    }
    return {
      ok: false,
      content: `plugin ${input.pluginId}.${input.tool} has no executor in this runtime`,
      error: { code: "PLUGIN_EXEC_UNAVAILABLE", message: "no executor", retryable: false },
    };
  }

  registerBuiltins(descriptors: BuiltinPluginDescriptor[]): void {
    for (const descriptor of descriptors) {
      this.builtins.set(descriptor.manifest.id, descriptor);
    }
  }

  async init(): Promise<void> {
    for (const descriptor of this.builtins.values()) {
      const manifest = descriptor.manifest;
      const contributes = manifest.contributes;
      const tools = Array.isArray(contributes?.tools) ? [...contributes.tools] : [];
      const ui = contributes?.ui ? pluginUiView(contributes.ui, "component") : undefined;
      this.registry.registerBuiltin({
        manifest,
        contribution: {
          tools,
          ...(typeof contributes?.promptSection === "string"
            ? { promptSection: contributes.promptSection }
            : {}),
        },
        trusted: true,
        kind: "builtin",
        ...(ui ? { ui } : {}),
        uiApi: Array.isArray(contributes?.uiApi) ? [...contributes.uiApi] : [],
      });
    }
    await this.registry.init();
    await this.syncSupervisor();
  }

  private buildSupervisorSpec(record: PluginRecord): SupervisedPluginSpec | undefined {
    const kind = pluginKind(record);
    const id = record.manifest.id;
    const allowedTools = record.contribution.tools.map((tool) => tool.name);
    const allowedUiApi = [...(record.uiApi ?? [])];
    const timeouts = record.manifest.timeouts;
    const common = {
      id,
      allowedTools,
      allowedUiApi,
      ...(timeouts?.toolMs !== undefined ? { toolTimeoutMs: timeouts.toolMs } : {}),
      ...(timeouts?.uiMs !== undefined ? { uiTimeoutMs: timeouts.uiMs } : {}),
    };
    if (kind === "builtin") {
      const descriptor = this.builtins.get(id);
      if (!descriptor) return undefined;
      let runtime: ReturnType<BuiltinPluginDescriptor["resolveRuntime"]>;
      try {
        runtime = descriptor.resolveRuntime();
      } catch (error) {
        this.options.logger?.({
          event: "plugin.runtime_resolve_failed",
          id,
          error: String(error),
        });
        return undefined;
      }
      if (!runtime || typeof runtime.command !== "string" || !runtime.command) return undefined;
      return {
        ...common,
        command: runtime.command,
        ...(runtime.args ? { args: runtime.args } : {}),
        ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
        ...(runtime.env ? { env: runtime.env } : {}),
      };
    }
    if (kind === "external") {
      const runtime = record.manifest.runtime;
      if (!runtime || typeof runtime.command !== "string" || !runtime.command.trim()) return undefined;
      const pluginDir = path.join(this.externalDir, id);
      const resolution = resolveExternalRuntimeArgs(pluginDir, runtime.args);
      if (resolution.escaped !== undefined) return undefined;
      return {
        ...common,
        command: runtime.command,
        args: resolution.resolved,
        cwd: pluginDir,
      };
    }
    return undefined;
  }

  /** 按当前仓库记录同步 Supervisor 注册（仅 trust && !error 的 builtin/external） */
  private syncSupervisor(): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.closed) return;
      const desired = new Map<string, SupervisedPluginSpec>();
      for (const record of this.registry.list()) {
        const kind = pluginKind(record);
        if (kind !== "builtin" && kind !== "external") continue;
        if (record.disabled === true) continue;
        if (!record.trusted || record.error) continue;
        const spec = this.buildSupervisorSpec(record);
        if (spec) desired.set(record.manifest.id, spec);
      }
      const stale: string[] = [];
      for (const [id, oldSpec] of this.registeredSpecs) {
        const nextSpec = desired.get(id);
        if (!nextSpec || JSON.stringify(nextSpec) !== JSON.stringify(oldSpec)) stale.push(id);
      }
      for (const id of stale) {
        this.registeredSpecs.delete(id);
        try {
          await this.supervisor.unregister(id);
        } catch (error) {
          this.options.logger?.({ event: "plugin.unregister_failed", id, error: String(error) });
        }
      }
      for (const [id, spec] of desired) {
        if (this.registeredSpecs.has(id)) continue;
        try {
          this.supervisor.register(spec);
          this.registeredSpecs.set(id, spec);
        } catch (error) {
          this.options.logger?.({ event: "plugin.register_failed", id, error: String(error) });
        }
      }
    };
    const next = this.syncChain.then(run, run);
    this.syncChain = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.supervisor.shutdownAll();
  }

  onChanged(listener: () => void): () => void {
    return this.registry.onChanged(listener);
  }

  list(): PluginRecord[] {
    return this.registry.list();
  }

  get(id: string): PluginRecord | undefined {
    return this.registry.get(id);
  }

  async install(record: PluginRecord): Promise<{ ok: boolean; error?: string; needsTrust?: boolean }> {
    const result = await this.registry.install(record);
    if (result.ok) await this.syncSupervisor();
    return result;
  }

  async uninstall(id: string): Promise<boolean> {
    const record = this.registry.get(id);
    if (record && pluginKind(record) !== "legacy") return false;
    const ok = await this.registry.uninstall(id);
    if (ok) await this.syncSupervisor();
    return ok;
  }

  async setTrusted(id: string, trusted: boolean): Promise<boolean> {
    const ok = await this.registry.setTrusted(id, trusted);
    if (ok) await this.syncSupervisor();
    return ok;
  }

  async setEnabledFor(id: string, botId: string, enabled: boolean): Promise<boolean> {
    const ok = await this.registry.setEnabledFor(id, botId, enabled);
    if (ok) await this.syncSupervisor();
    return ok;
  }

  async setDisabled(id: string, disabled: boolean): Promise<boolean> {
    const record = this.registry.get(id);
    if (!record) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    const kind = pluginKind(record);
    if (kind === "legacy") {
      throw new HttpError(409, "PLUGIN_NOT_V2", "legacy plugin cannot be disabled");
    }
    const ok = await this.registry.setDisabled(id, disabled);
    if (!ok) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    await this.syncSupervisor();
    return true;
  }

  async stop(id: string): Promise<void> {
    const record = this.registry.get(id);
    if (!record) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    if (record.disabled === true) {
      throw new HttpError(403, "PLUGIN_DISABLED", "插件已停用");
    }
    if (this.supervisor.has(id)) {
      await this.supervisor.stop(id, "manual");
      const stats = this.supervisorStats(id);
      record.runtime = this.runtimeFromStats("stopped", stats);
      return;
    }
    record.runtime = {
      ...(record.runtime ?? { status: "stopped" }),
      status: "stopped",
      stoppedReason: "manual",
    };
  }

  async lease(
    id: string,
    action: "acquire" | "renew" | "release",
    leaseId?: string,
  ): Promise<PluginLeaseResult | { ok: true }> {
    const record = this.registry.get(id);
    if (!record) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    const kind = pluginKind(record);
    if (kind === "legacy") {
      throw new HttpError(409, "PLUGIN_NOT_V2", "legacy plugin has no lease");
    }
    if (record.disabled === true) {
      throw new HttpError(403, "PLUGIN_DISABLED", "插件已停用");
    }
    if (!record.trusted || record.error) {
      throw new HttpError(403, "PLUGIN_NOT_TRUSTED", "plugin is not trusted");
    }
    if (action === "acquire") {
      if (!this.supervisor.has(id)) await this.syncSupervisor();
      try {
        const lease = this.supervisor.acquireLease(id);
        return { leaseId: lease.leaseId, ttlMs: lease.ttlMs };
      } catch (error) {
        if (error instanceof PluginSupervisorError && error.code === "PLUGIN_UNKNOWN") {
          throw new HttpError(409, "PLUGIN_UNAVAILABLE", "plugin runtime is not registered");
        }
        throw error;
      }
    }
    if (action === "renew") {
      if (typeof leaseId !== "string" || !leaseId) {
        throw new HttpError(404, "PLUGIN_LEASE_EXPIRED", "插件会话已过期");
      }
      const ok = this.supervisor.has(id) ? this.supervisor.renewLease(id, leaseId) : false;
      if (!ok) throw new HttpError(404, "PLUGIN_LEASE_EXPIRED", "插件会话已过期");
      return { ok: true };
    }
    if (action === "release") {
      if (typeof leaseId === "string" && leaseId && this.supervisor.has(id)) {
        this.supervisor.releaseLease(id, leaseId);
      }
      return { ok: true };
    }
    throw new HttpError(400, "INVALID_LEASE_ACTION", "invalid lease action");
  }

  private async readRssCached(pid: number): Promise<number | undefined> {
    const now = Date.now();
    const cached = this.rssCache.get(pid);
    if (cached && now - cached.at < RSS_CACHE_TTL_MS) return cached.rssMb;
    const rssMb = await readProcessRssMb(pid);
    this.rssCache.set(pid, { at: Date.now(), rssMb });
    if (this.rssCache.size > 64) {
      const cutoff = Date.now() - RSS_CACHE_TTL_MS;
      for (const [key, entry] of this.rssCache) {
        if (entry.at < cutoff) this.rssCache.delete(key);
      }
    }
    return rssMb;
  }

  async refreshStats(): Promise<void> {
    const records = this.registry.list().filter((record) => {
      const kind = pluginKind(record);
      return (kind === "builtin" || kind === "external") && this.supervisor.has(record.manifest.id);
    });
    await Promise.all(
      records.map(async (record) => {
        const initial = this.supervisorStats(record.manifest.id);
        if (!initial) return;
        const running = initial.status !== "stopped" && initial.status !== "failed";
        const rssMb =
          running && initial.pid !== undefined ? await this.readRssCached(initial.pid) : undefined;
        // 异步读取 RSS 期间状态可能已变化：重新读取最新 stats，避免旧快照覆盖新状态
        const stats = this.supervisorStats(record.manifest.id) ?? initial;
        const runtime = this.runtimeFromStats(stats.status, stats);
        if (
          rssMb !== undefined &&
          stats.pid !== undefined &&
          stats.pid === initial.pid &&
          stats.status !== "stopped" &&
          stats.status !== "failed"
        ) {
          runtime.rssMb = rssMb;
        }
        record.runtime = runtime;
      }),
    );
  }

  visibleFor(botId: string): PluginRecord[] {
    return this.registry.visibleFor(botId);
  }

  toolsFor(botId: string): import("@hl/agent-core").Tool[] {
    return this.registry.toolsFor(botId);
  }

  promptSectionFor(botId: string): string {
    return this.registry.promptSectionFor(botId);
  }

  private async callSupervisorUi(id: string, method: string, params: unknown): Promise<unknown> {
    try {
      return await this.supervisor.callUi(id, method, params);
    } catch (error) {
      if (error instanceof PluginSupervisorError) {
        let status = 503;
        if (error.code === "PLUGIN_METHOD_NOT_ALLOWED" || error.code === "PLUGIN_NOT_TRUSTED") status = 403;
        else if (error.code === "PLUGIN_UNKNOWN") status = 404;
        else if (error.code === "PLUGIN_UI_ERROR") status = 400;
        else if (error.code === "SMART_HOME_VERSION_CONFLICT") status = 409;
        else if (error.code.endsWith("_NOT_FOUND")) status = 404;
        else if (error.code.startsWith("SMART_HOME_")) status = 400;
        throw new HttpError(status, error.code, error.message);
      }
      throw error;
    }
  }

  async rpc(id: string, method: string, params: unknown): Promise<unknown> {
    const record = this.registry.get(id);
    if (!record) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    if (record.disabled === true) {
      throw new HttpError(403, "PLUGIN_DISABLED", "插件已停用");
    }
    if (!record.trusted || record.error) {
      throw new HttpError(403, "PLUGIN_NOT_TRUSTED", "plugin is not trusted");
    }
    const allowedUiApi = record.uiApi ?? [];
    if (typeof method !== "string" || !method || !allowedUiApi.includes(method)) {
      throw new HttpError(403, "PLUGIN_METHOD_NOT_ALLOWED", "method not allowed");
    }
    return await this.callSupervisorUi(id, method, params);
  }

  async restart(id: string): Promise<void> {
    const record = this.registry.get(id);
    if (!record) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    if (record.disabled === true) {
      throw new HttpError(403, "PLUGIN_DISABLED", "插件已停用");
    }
    const kind = pluginKind(record);
    if (kind === "legacy") {
      throw new HttpError(409, "PLUGIN_NOT_V2", "legacy plugin cannot be restarted");
    }
    if (!record.trusted || record.error) {
      throw new HttpError(403, "PLUGIN_NOT_TRUSTED", "plugin is not trusted");
    }
    await this.syncSupervisor();
    if (!this.registeredSpecs.has(id)) {
      throw new HttpError(503, "PLUGIN_UNAVAILABLE", "plugin runtime is not registered");
    }
    try {
      await this.supervisor.restart(id);
    } catch (error) {
      if (error instanceof PluginSupervisorError) {
        let status = 503;
        if (error.code === "PLUGIN_UNKNOWN") status = 404;
        else if (error.code === "PLUGIN_METHOD_NOT_ALLOWED" || error.code === "PLUGIN_NOT_TRUSTED") status = 403;
        else if (error.code === "PLUGIN_UI_ERROR") status = 400;
        throw new HttpError(status, error.code, error.message);
      }
      throw error;
    }
  }

  logs(id: string): string[] {
    const record = this.registry.get(id);
    if (!record) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    return this.supervisor.getLogs(id);
  }

  async readUiAsset(
    id: string,
    relPath: string,
  ): Promise<{ content: Buffer; contentType: string } | null> {
    const record = this.registry.get(id);
    if (!record) throw new HttpError(404, "PLUGIN_NOT_FOUND", "plugin not found");
    if (record.disabled === true) {
      throw new HttpError(403, "PLUGIN_DISABLED", "插件已停用");
    }
    if (!record.trusted || record.error) {
      throw new HttpError(403, "PLUGIN_NOT_TRUSTED", "plugin is not trusted");
    }
    if (!record.ui || record.ui.mode !== "iframe") return null;
    const kind = pluginKind(record);
    let baseDir: string;
    if (kind === "builtin") {
      const descriptor = this.builtins.get(id);
      if (!descriptor?.staticUiDir) return null;
      baseDir = path.resolve(descriptor.staticUiDir);
    } else if (kind === "external") {
      const pluginDir = path.resolve(this.externalDir, id);
      const entry = record.ui.entry ?? "ui/index.html";
      const entryPath = path.resolve(pluginDir, entry);
      if (!pathInside(pluginDir, entryPath)) {
        throw new HttpError(403, "PLUGIN_PATH_FORBIDDEN", "path not allowed");
      }
      baseDir = path.dirname(entryPath);
    } else {
      return null;
    }
    const raw = relPath ?? "";
    if (
      raw.includes("\0") ||
      raw.includes("\\") ||
      path.isAbsolute(raw) ||
      raw.startsWith("/") ||
      /^[A-Za-z]:/.test(raw)
    ) {
      throw new HttpError(403, "PLUGIN_PATH_FORBIDDEN", "path not allowed");
    }
    const segments = raw === "" ? ["index.html"] : raw.split("/");
    const safeSegments: string[] = [];
    for (const segment of segments) {
      if (!segment || segment === ".") continue;
      let decodedSegment = segment;
      try {
        decodedSegment = decodeURIComponent(segment);
      } catch {
        // 非法转义按字面文件名处理，后续仍会做目录内校验
      }
      if (
        segment === ".." ||
        decodedSegment === ".." ||
        decodedSegment.includes("/") ||
        decodedSegment.includes("\\")
      ) {
        throw new HttpError(403, "PLUGIN_PATH_FORBIDDEN", "path not allowed");
      }
      safeSegments.push(segment);
    }
    if (safeSegments.length === 0) safeSegments.push("index.html");
    const target = path.resolve(baseDir, ...safeSegments);
    if (!pathInside(baseDir, target)) {
      throw new HttpError(403, "PLUGIN_PATH_FORBIDDEN", "path not allowed");
    }
    let content: Buffer;
    try {
      content = await readFile(target);
    } catch {
      return null;
    }
    return { content, contentType: contentTypeFor(target) };
  }
}
