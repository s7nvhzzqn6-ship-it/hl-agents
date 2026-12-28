import { stat, readFile } from "node:fs/promises";
import path from "node:path";
import type { HostEvent, McpCatalogEntry, McpImportResultView, McpImportSourceView, McpServerView, McpTestResultView } from "@hl/contracts";
import type { McpServerConfig } from "@hl/harness";
import { McpManager } from "@hl/harness";
import {
  buildMcpViews,
  MCP_DEMO_SERVER,
  McpServerError,
  McpServerStore,
  normalizeMcpServer,
  parseServerDocument,
  toMcpToolView,
  type MergedMcpServer,
} from "./mcp-servers.ts";
import { mergeCatalog, normalizeCatalog } from "./mcp-catalog.ts";
import type { BotSettings } from "./settings.ts";
import { HttpError } from "@hl/contracts";

interface Ctx {
  mcpServers: McpServerStore;
  mcpFileServers: McpServerConfig[];
  mcp: McpManager;
  mcpImportPaths: Array<{ path: string; label: string }>;
  states: Map<string, { record: { turns: Array<{ status: string }> }; profile: BotSettings }>;
  enabledMcpServersFor(profile: BotSettings): string[];
  rebuildRuntimesFor(botIds: Iterable<string>): Promise<void>;
  botsAffectedByMcp(name?: string): string[];
  broadcastHost(event: HostEvent): void;
  mcpView(): Promise<McpServerView[]>;
}

function mcpEnabledBots(ctx: Ctx, merged: MergedMcpServer[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const state of ctx.states.values()) {
    const allowedServers = new Set(ctx.enabledMcpServersFor(state.profile));
    for (const entry of merged) {
      if (!allowedServers.has(entry.config.name)) continue;
      counts.set(entry.config.name, (counts.get(entry.config.name) ?? 0) + 1);
    }
  }
  return counts;
}

export function hasRunningTurn(ctx: Ctx): boolean {
  for (const state of ctx.states.values()) {
    if (state.record.turns.some((turn) => turn.status === "running")) return true;
  }
  return false;
}

function assertMcpIdle(ctx: Ctx): void {
  if (hasRunningTurn(ctx)) {
    throw new HttpError(409, "TURN_BUSY", "cannot change mcp servers while a turn is running");
  }
}

function mapMcpError(error: unknown): never {
  if (error instanceof McpServerError) {
    const status =
      error.code === "MCP_NOT_FOUND"
        ? 404
        : error.code === "MCP_CONFIG_READONLY"
          ? 403
          : error.code === "MCP_CONFLICT"
            ? 409
            : 422;
    throw new HttpError(status, error.code, error.message);
  }
  throw error;
}

async function reloadMcpUnchecked(
  ctx: Ctx,
  action: "created" | "updated" | "removed" | "toggled" | "restarted" | "refreshed",
  name?: string,
): Promise<void> {
  const effective = await ctx.mcpServers.effective(ctx.mcpFileServers);
  await ctx.mcp.reload(effective);
  // 运行中的 Bot 由 replaceRuntime 自动延迟到 Turn 结束再换 runtime；
  // 这里不因当前 Turn 正在执行而阻塞 MCP 配置保存/连接。
  await ctx.rebuildRuntimesFor(ctx.botsAffectedByMcp(name));
  ctx.broadcastHost({ type: "mcp.changed", id: name, action });
}

export async function reloadMcp(
  ctx: Ctx,
  action: "created" | "updated" | "removed" | "toggled" | "restarted" | "refreshed",
  name?: string,
): Promise<void> {
  assertMcpIdle(ctx);
  await reloadMcpUnchecked(ctx, action, name);
}

export const mcpApi = {
  /** MCP 页面视图：合并 config.yaml 与 Web 配置，附带连接状态与启用 Bot 数 */
  async mcpView(this: Ctx): Promise<McpServerView[]> {
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    return buildMcpViews(merged, this.mcp.status(), mcpEnabledBots(this, merged));
  },

  /** 新增 Web 配置；与 config.yaml 同名时形成覆盖 */
  async mcpCreate(this: Ctx, input: Record<string, unknown>, confirm: unknown): Promise<McpServerView[]> {
    assertMcpIdle(this);
    try {
      await this.mcpServers.upsert(input, confirm === true);
    } catch (error) {
      return mapMcpError(error);
    }
    const name = typeof input.name === "string" ? input.name.trim() : "";
    await reloadMcp(this, "created", name);
    return this.mcpView();
  },

  /** 只编辑 Web 配置；config.yaml 与 mcp.d 条目不可直接编辑 */
  async mcpUpdate(
    this: Ctx,
    name: string,
    input: Record<string, unknown>,
    confirm: unknown,
  ): Promise<McpServerView[]> {
    assertMcpIdle(this);
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    const existing = merged.find((entry) => entry.config.name === name);
    if (!existing) throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
    if (existing.source !== "web") {
      throw new HttpError(
        403,
        "MCP_CONFIG_READONLY",
        existing.source === "dir"
          ? "mcp.d servers are read-only; add a web override instead"
          : "config.yaml servers cannot be edited; add a web override instead",
      );
    }
    const patch: Record<string, unknown> = { ...input, name };
    if (patch.env === undefined) patch.env = existing.config.env;
    if (patch.headers === undefined) patch.headers = existing.config.headers;
    try {
      await this.mcpServers.upsert(patch, confirm === true);
    } catch (error) {
      return mapMcpError(error);
    }
    await reloadMcp(this, "updated", name);
    return this.mcpView();
  },

  async mcpRemove(this: Ctx, name: string): Promise<McpServerView[]> {
    assertMcpIdle(this);
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    const target = merged.find((entry) => entry.config.name === name);
    if (!target) throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
    if (target.source === "config") {
      throw new HttpError(403, "MCP_CONFIG_READONLY", "config.yaml servers cannot be removed");
    }
    if (target.source === "dir") {
      throw new HttpError(403, "MCP_CONFIG_READONLY", "mcp.d servers cannot be removed");
    }
    try {
      await this.mcpServers.remove(name);
    } catch (error) {
      return mapMcpError(error);
    }
    await reloadMcp(this, "removed", name);
    return this.mcpView();
  },

  async mcpSetEnabled(this: Ctx, name: string, enabled: unknown): Promise<McpServerView[]> {
    assertMcpIdle(this);
    if (typeof enabled !== "boolean") {
      throw new HttpError(422, "INVALID_INPUT", "enabled must be a boolean");
    }
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    if (!merged.some((entry) => entry.config.name === name)) {
      throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
    }
    await this.mcpServers.setEnabled(name, enabled);
    await reloadMcp(this, "toggled", name);
    return this.mcpView();
  },

  async mcpTest(this: Ctx, input: unknown): Promise<McpTestResultView> {
    const record = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    let config: McpServerConfig;
    if (
      typeof record.name === "string" &&
      record.transport === undefined &&
      record.command === undefined &&
      record.url === undefined
    ) {
      const merged = await this.mcpServers.merge(this.mcpFileServers);
      const target = merged.find((entry) => entry.config.name === record.name);
      if (!target) {
        throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + record.name);
      }
      config = target.config;
    } else {
      try {
        config = normalizeMcpServer(input);
      } catch (error) {
        return mapMcpError(error);
      }
    }
    const result = await this.mcp.test(config);
    return {
      ok: result.ok,
      tools: result.tools.map((tool) => toMcpToolView(config.name, tool)),
      ...(result.error ? { error: result.error } : {}),
    };
  },

  async mcpRestart(this: Ctx, name: string): Promise<McpServerView[]> {
    assertMcpIdle(this);
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    const target = merged.find((entry) => entry.config.name === name);
    if (!target) throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
    if (!target.enabled) {
      throw new HttpError(409, "MCP_DISABLED", "enable the server before restarting it");
    }
    await this.mcp.restart(name);
    await this.rebuildRuntimesFor(this.botsAffectedByMcp(name));
    this.broadcastHost({ type: "mcp.changed", id: name, action: "restarted" });
    return this.mcpView();
  },

  async mcpReloadAll(this: Ctx): Promise<McpServerView[]> {
    await reloadMcp(this, "refreshed");
    return this.mcpView();
  },

  /**
   * Agent 工具专用：保存/更新 MCP 配置并可立即启停。
   * 不受“当前有 Turn 在运行”阻塞；MCP 连接立即 reload，活跃 runtime 的重建由
   * replaceRuntime 延迟到当前 Turn 结束，返回结果明确告知下一轮对话生效。
   */
  async mcpAgentSave(
    this: Ctx,
    input: Record<string, unknown>,
    options: { enabled?: boolean; confirm?: boolean } = {},
  ): Promise<{ servers: McpServerView[]; name: string; enabled: boolean; applied: boolean }> {
    const requestedName = typeof input.name === "string" ? input.name.trim() : "";
    const before = await this.mcpServers.merge(this.mcpFileServers);
    const existing = before.find((entry) => entry.config.name === requestedName);
    try {
      const saved = await this.mcpServers.upsert(input, options.confirm === true);
      const enabled = options.enabled ?? true;
      await this.mcpServers.setEnabled(saved.name, enabled);
      await reloadMcpUnchecked(this, existing ? "updated" : "created", saved.name);
      return {
        servers: await this.mcpView(),
        name: saved.name,
        enabled,
        applied: true,
      };
    } catch (error) {
      return mapMcpError(error);
    }
  },

  /** Agent 工具专用：启停/重启/删除/重载 MCP server，允许当前 Turn 内调用。 */
  async mcpAgentAction(
    this: Ctx,
    name: string,
    action: "enable" | "disable" | "restart" | "remove" | "reload",
  ): Promise<{
    servers: McpServerView[];
    action: string;
    name?: string;
    applied: boolean;
  }> {
    try {
      if (action === "reload") {
        await reloadMcpUnchecked(this, "refreshed");
        return { servers: await this.mcpView(), action, applied: true };
      }
      const merged = await this.mcpServers.merge(this.mcpFileServers);
      const target = merged.find((entry) => entry.config.name === name);
      if (!target) throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not found: " + name);
      if (action === "enable" || action === "disable") {
        await this.mcpServers.setEnabled(name, action === "enable");
        await reloadMcpUnchecked(this, "toggled", name);
      } else if (action === "remove") {
        if (target.source !== "web") {
          throw new HttpError(
            403,
            "MCP_CONFIG_READONLY",
            target.source === "dir"
              ? "mcp.d servers are read-only; remove the file or add a web override"
              : "config.yaml servers cannot be removed; add a web override or disable it",
          );
        }
        await this.mcpServers.remove(name);
        await reloadMcpUnchecked(this, "removed", name);
      } else if (action === "restart") {
        if (!target.enabled) {
          throw new HttpError(409, "MCP_DISABLED", "enable the server before restarting it");
        }
        const restarted = await this.mcp.restart(name);
        if (!restarted) throw new HttpError(404, "MCP_NOT_FOUND", "mcp server not running: " + name);
        await this.rebuildRuntimesFor(this.botsAffectedByMcp(name));
        this.broadcastHost({ type: "mcp.changed", id: name, action: "restarted" });
      }
      return { servers: await this.mcpView(), action, name, applied: true };
    } catch (error) {
      return mapMcpError(error);
    }
  },

  /** 一键添加仓库自带的示例 server 并启用；无需重启 host */
  async mcpDemoCreate(this: Ctx): Promise<McpServerView[]> {
    assertMcpIdle(this);
    const info = await stat(MCP_DEMO_SERVER).catch(() => null);
    if (!info?.isFile()) {
      throw new HttpError(404, "MCP_DEMO_MISSING", "示例 server 不存在：" + MCP_DEMO_SERVER + "（仅源码仓库提供）");
    }
    try {
      await this.mcpServers.upsert(
        { name: "demo", transport: "stdio", command: process.execPath, args: [MCP_DEMO_SERVER], timeoutMs: 15_000 },
        true,
      );
      await this.mcpServers.setEnabled("demo", true);
    } catch (error) {
      return mapMcpError(error);
    }
    await reloadMcp(this, "created", "demo");
    return this.mcpView();
  },

  /** 预设目录：内置 + <dataDir>/mcp-catalog.json（每次现读，丢文件即生效） */
  async mcpCatalog(this: Ctx): Promise<McpCatalogEntry[]> {
    const file = path.join(this.mcpServers.root, "mcp-catalog.json");
    let user: McpCatalogEntry[] = [];
    try {
      user = normalizeCatalog(JSON.parse(await readFile(file, "utf8")));
    } catch {
      // 没有自定义目录或 JSON 损坏时只用内置
    }
    return mergeCatalog(user);
  },

  /** 预览其它客户端配置里的 MCP server；env/headers 只回 key，不落明文 */
  async mcpImportPreview(this: Ctx): Promise<McpImportSourceView[]> {
    const merged = await this.mcpServers.merge(this.mcpFileServers);
    const existing = new Set(merged.map((entry) => entry.config.name));
    const out: McpImportSourceView[] = [];
    for (const source of this.mcpImportPaths) {
      let text: string;
      try {
        text = await readFile(source.path, "utf8");
      } catch {
        continue;
      }
      let parsed: ReturnType<typeof parseServerDocument>;
      try {
        parsed = parseServerDocument(JSON.parse(text));
      } catch {
        out.push({ path: source.path, label: source.label, servers: [], error: "JSON 解析失败" });
        continue;
      }
      if (parsed.servers.length === 0 && parsed.warnings.length === 0) continue;
      out.push({
        path: source.path,
        label: source.label,
        servers: parsed.servers.map((config) => ({
          name: config.name,
          transport: config.transport === "http" ? "http" : "stdio",
          ...(config.command ? { command: config.command } : {}),
          ...(config.url ? { url: config.url } : {}),
          envKeys: Object.keys(config.env ?? {}),
          headerKeys: Object.keys(config.headers ?? {}),
          exists: existing.has(config.name),
        })),
        ...(parsed.warnings.length > 0 ? { error: parsed.warnings.slice(0, 3).join("; ") } : {}),
      });
    }
    return out;
  },

  /** 把选中的 server 导入为页面配置并启用 */
  async mcpImport(this: Ctx, input: unknown): Promise<McpImportResultView> {
    assertMcpIdle(this);
    const record = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
    const source = this.mcpImportPaths.find((entry) => entry.path === record.path);
    if (!source) throw new HttpError(422, "INVALID_INPUT", "import path is not allowed");
    if (record.confirm !== true) {
      throw new HttpError(422, "MCP_CONFIRM_REQUIRED", "confirm is required to import servers");
    }
    let text: string;
    try {
      text = await readFile(source.path, "utf8");
    } catch {
      throw new HttpError(404, "MCP_IMPORT_NOT_FOUND", "config file not found: " + source.path);
    }
    let parsed: ReturnType<typeof parseServerDocument>;
    try {
      parsed = parseServerDocument(JSON.parse(text));
    } catch {
      throw new HttpError(422, "MCP_IMPORT_INVALID", "config file is not valid JSON");
    }
    const wanted = Array.isArray(record.names)
      ? new Set(record.names.filter((name): name is string => typeof name === "string"))
      : null;
    const imported: string[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    for (const config of parsed.servers) {
      if (wanted && !wanted.has(config.name)) continue;
      try {
        await this.mcpServers.upsert(config, true);
        await this.mcpServers.setEnabled(config.name, true);
        imported.push(config.name);
      } catch (error) {
        skipped.push({ name: config.name, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const warning of parsed.warnings) {
      skipped.push({ name: warning.split(":")[0]?.trim() || "?", reason: warning });
    }
    if (imported.length > 0) await reloadMcp(this, "created", imported[0]);
    return { servers: await this.mcpView(), imported, skipped };
  },
};

export type McpApi = {
  [K in keyof typeof mcpApi]: (...args: Parameters<(typeof mcpApi)[K]>) => ReturnType<(typeof mcpApi)[K]>;
};
