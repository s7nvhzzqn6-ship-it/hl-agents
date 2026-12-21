import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServerConfig, McpServerStatus, McpToolInfo } from "@hl/harness";
import type { McpServerSource, McpServerView, McpToolView } from "@hl/contracts";
import { atomicWriteJson } from "./settings.ts";

/** 仓库自带的示例 MCP server；页面「添加示例」一键创建 */
export const MCP_DEMO_SERVER = fileURLToPath(
  new URL("../../../examples/mcp-demo-server.mjs", import.meta.url),
);

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_KEY = /^[A-Za-z0-9-]+$/;
const MAX_LIST = 64;
const MIN_TIMEOUT = 1_000;
const MAX_TIMEOUT = 120_000;

export type McpServerErrorCode =
  | "INVALID_INPUT"
  | "MCP_CONFIRM_REQUIRED"
  | "MCP_CONFIG_READONLY"
  | "MCP_NOT_FOUND"
  | "MCP_CONFLICT";

export class McpServerError extends Error {
  readonly code: McpServerErrorCode;

  constructor(code: McpServerErrorCode, message: string) {
    super(message);
    this.name = "McpServerError";
    this.code = code;
  }
}

export interface McpManifest {
  schemaVersion: 1;
  servers: McpServerConfig[];
  /** 全局停用的 server；对 config.yaml 与页面配置都生效 */
  disabled: string[];
}

export interface MergedMcpServer {
  config: McpServerConfig;
  source: McpServerSource;
  /** Web 配置覆盖了 config.yaml 的同名条目 */
  overridden: boolean;
  enabled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (!text || text.length > 128 || out.includes(text)) continue;
    out.push(text);
    if (out.length >= MAX_LIST) break;
  }
  return out.length > 0 ? out : undefined;
}

function normalizeMap(
  value: unknown,
  pattern: RegExp,
  label: string,
): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new McpServerError("INVALID_INPUT", `${label} must be a mapping`);
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!pattern.test(key) || key.length > 128) {
      throw new McpServerError("INVALID_INPUT", `${label} key is invalid: ${key}`);
    }
    if (typeof item !== "string" || !item || item.length > 4_096) {
      throw new McpServerError("INVALID_INPUT", `${label}.${key} must be a non-empty string`);
    }
    out[key] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 校验并规范化一条 MCP server 配置；供存储与测试复用 */
export function normalizeMcpServer(raw: unknown): McpServerConfig {
  if (!isRecord(raw)) throw new McpServerError("INVALID_INPUT", "server must be an object");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!NAME.test(name)) {
    throw new McpServerError(
      "INVALID_INPUT",
      "name must match ^[a-z0-9][a-z0-9_-]{0,31}$",
    );
  }
  if (name === "test" || name === "reload" || name === "catalog" || name === "import") {
    throw new McpServerError(
      "INVALID_INPUT",
      'name "test" / "reload" / "catalog" / "import" are reserved',
    );
  }
  const transport = raw.transport === undefined ? "stdio" : raw.transport;
  if (transport !== "stdio" && transport !== "http") {
    throw new McpServerError("INVALID_INPUT", "transport must be stdio or http");
  }

  const timeoutRaw = raw.timeoutMs;
  let timeoutMs: number | undefined;
  if (timeoutRaw !== undefined) {
    if (
      typeof timeoutRaw !== "number" ||
      !Number.isFinite(timeoutRaw) ||
      timeoutRaw < MIN_TIMEOUT ||
      timeoutRaw > MAX_TIMEOUT
    ) {
      throw new McpServerError(
        "INVALID_INPUT",
        `timeoutMs must be between ${MIN_TIMEOUT} and ${MAX_TIMEOUT}`,
      );
    }
    timeoutMs = Math.floor(timeoutRaw);
  }

  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  if (transport === "stdio") {
    if (!command || command.length > 512) {
      throw new McpServerError("INVALID_INPUT", "stdio server requires command");
    }
    if (url) throw new McpServerError("INVALID_INPUT", "stdio server must not set url");
  } else {
    if (!url) throw new McpServerError("INVALID_INPUT", "http server requires url");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new McpServerError("INVALID_INPUT", "url must be a valid http(s) URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new McpServerError("INVALID_INPUT", "url must use http or https");
    }
    if (command) throw new McpServerError("INVALID_INPUT", "http server must not set command");
  }

  const args = Array.isArray(raw.args)
    ? raw.args
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.slice(0, 2_048))
        .slice(0, 128)
    : undefined;
  const env = normalizeMap(raw.env, ENV_KEY, "env");
  const headers = normalizeMap(raw.headers, HEADER_KEY, "headers");
  const allowTools = normalizeList(raw.allowTools);
  const denyTools = normalizeList(raw.denyTools);
  const cwd = typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : undefined;
  if (cwd && !path.isAbsolute(cwd)) {
    throw new McpServerError("INVALID_INPUT", "cwd must be an absolute path");
  }

  return {
    name,
    transport,
    ...(transport === "stdio" ? { command } : {}),
    ...(transport === "stdio" && args && args.length > 0 ? { args } : {}),
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
    ...(transport === "http" ? { url } : {}),
    ...(headers ? { headers } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(allowTools ? { allowTools } : {}),
    ...(denyTools ? { denyTools } : {}),
    ...(raw.allowDestructive === false ? { allowDestructive: false } : {}),
    ...(raw.allowPrivate === true ? { allowPrivate: true } : {}),
  };
}

export interface ParsedServerDocument {
  servers: McpServerConfig[];
  warnings: string[];
}

function collectEntries(raw: Record<string, unknown>): Array<{ name: string; body: Record<string, unknown> }> {
  const out: Array<{ name: string; body: Record<string, unknown> }> = [];
  const pushMapping = (mapping: unknown): void => {
    if (!isRecord(mapping)) return;
    for (const [name, entry] of Object.entries(mapping)) {
      if (isRecord(entry)) out.push({ name, body: entry });
    }
  };
  pushMapping(raw.mcpServers);
  if (isRecord(raw.servers)) pushMapping(raw.servers);
  if (Array.isArray(raw.servers)) {
    for (const entry of raw.servers) {
      if (!isRecord(entry)) continue;
      out.push({ name: typeof entry.name === "string" ? entry.name : "", body: entry });
    }
  }
  if (out.length === 0 && typeof raw.name === "string") out.push({ name: raw.name, body: raw });
  return out;
}

/**
 * 解析一份 MCP 配置文档，兼容：
 * - `{ mcpServers: { name: {...} } }`（Claude Desktop / Cursor / CodeBuddy）
 * - `{ servers: { name: {...} } }` 或 `{ servers: [ {...} ] }`
 * - 单个 server 对象
 */
export function parseServerDocument(raw: unknown): ParsedServerDocument {
  const servers: McpServerConfig[] = [];
  const warnings: string[] = [];
  if (!isRecord(raw)) return { servers, warnings };
  for (const item of collectEntries(raw)) {
    try {
      const body: Record<string, unknown> = { ...item.body, name: item.name };
      // 其它客户端常省略 transport：有 url 且没有 command 视为 http
      if (body.transport === undefined && typeof body.url === "string" && !body.command) {
        body.transport = "http";
      }
      const config = normalizeMcpServer(body);
      if (!servers.some((entry) => entry.name === config.name)) servers.push(config);
    } catch (error) {
      warnings.push(
        (item.name || "?") + ": " + (error instanceof Error ? error.message : String(error)),
      );
    }
  }
  return { servers, warnings };
}

function normalizeManifest(raw: unknown): McpManifest {
  const base: McpManifest = { schemaVersion: 1, servers: [], disabled: [] };
  if (!isRecord(raw)) return base;
  const servers: McpServerConfig[] = [];
  if (Array.isArray(raw.servers)) {
    for (const item of raw.servers) {
      try {
        const config = normalizeMcpServer(item);
        if (!servers.some((entry) => entry.name === config.name)) servers.push(config);
      } catch {
        // 跳过损坏条目，避免一个坏配置阻塞整个页面
      }
    }
  }
  const disabled: string[] = [];
  if (Array.isArray(raw.disabled)) {
    for (const item of raw.disabled) {
      if (typeof item === "string" && NAME.test(item) && !disabled.includes(item)) {
        disabled.push(item);
      }
    }
  }
  return { schemaVersion: 1, servers, disabled };
}

export class McpServerStore {
  /** 数据目录（~/.hl/web） */
  readonly root: string;
  /** 目录化配置：~/.hl/web/mcp.d/*.json */
  readonly dir: string;
  private readonly file: string;
  private manifest: McpManifest | null = null;

  constructor(dataDir: string) {
    this.root = dataDir;
    this.dir = path.join(dataDir, "mcp.d");
    this.file = path.join(dataDir, "mcp.json");
  }

  async load(): Promise<McpManifest> {
    if (this.manifest) return this.manifest;
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      this.manifest = normalizeManifest(raw);
    } catch {
      this.manifest = { schemaVersion: 1, servers: [], disabled: [] };
    }
    return this.manifest;
  }

  async save(): Promise<void> {
    const manifest = await this.load();
    await atomicWriteJson(this.file, manifest);
  }

  /** 读取 mcp.d/*.json；每次现读，丢文件即可生效，无需重启 */
  async listDirServers(): Promise<McpServerConfig[]> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: McpServerConfig[] = [];
    for (const name of files.sort()) {
      if (!name.endsWith(".json")) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(path.join(this.dir, name), "utf8"));
      } catch {
        continue;
      }
      for (const config of parseServerDocument(raw).servers) {
        if (!out.some((entry) => entry.name === config.name)) out.push(config);
      }
    }
    return out;
  }

  /** 新增或编辑 Web 配置；新增默认停用，stdio 变更必须 confirm */
  async upsert(raw: unknown, confirm: boolean): Promise<McpServerConfig> {
    const config = normalizeMcpServer(raw);
    if (config.transport === "stdio" && !confirm) {
      throw new McpServerError(
        "MCP_CONFIRM_REQUIRED",
        "confirm is required before saving a stdio server",
      );
    }
    if (config.cwd) {
      const info = await stat(config.cwd).catch(() => null);
      if (!info?.isDirectory()) {
        throw new McpServerError("INVALID_INPUT", "cwd must be an existing directory");
      }
    }
    const manifest = await this.load();
    const index = manifest.servers.findIndex((entry) => entry.name === config.name);
    if (index >= 0) {
      manifest.servers[index] = config;
    } else {
      manifest.servers.push(config);
      if (!manifest.disabled.includes(config.name)) manifest.disabled.push(config.name);
    }
    await this.save();
    return config;
  }

  /** 只删除页面配置；删除后保持停用，避免 config.yaml 同名条目意外连接 */
  async remove(name: string): Promise<void> {
    const manifest = await this.load();
    const index = manifest.servers.findIndex((entry) => entry.name === name);
    if (index < 0) throw new McpServerError("MCP_NOT_FOUND", "web mcp server not found: " + name);
    manifest.servers.splice(index, 1);
    if (!manifest.disabled.includes(name)) manifest.disabled.push(name);
    await this.save();
  }

  async setEnabled(name: string, enabled: boolean): Promise<void> {
    const manifest = await this.load();
    if (enabled) {
      manifest.disabled = manifest.disabled.filter((entry) => entry !== name);
    } else if (!manifest.disabled.includes(name)) {
      manifest.disabled.push(name);
    }
    await this.save();
  }

  /** 优先级：config.yaml < mcp.d 目录 < 页面配置；同名后者覆盖前者 */
  async merge(fileServers: McpServerConfig[]): Promise<MergedMcpServer[]> {
    const manifest = await this.load();
    const dirServers = await this.listDirServers();
    const merged = new Map<string, MergedMcpServer>();
    const put = (
      config: McpServerConfig,
      source: McpServerSource,
    ): void => {
      merged.set(config.name, {
        config,
        source,
        overridden: merged.has(config.name),
        enabled: !manifest.disabled.includes(config.name),
      });
    };
    for (const config of fileServers) put(config, "config");
    for (const config of dirServers) put(config, "dir");
    for (const config of manifest.servers) put(config, "web");
    return [...merged.values()].sort((a, b) => a.config.name.localeCompare(b.config.name));
  }

  async effective(fileServers: McpServerConfig[]): Promise<McpServerConfig[]> {
    const merged = await this.merge(fileServers);
    return merged.filter((entry) => entry.enabled).map((entry) => entry.config);
  }
}

export function toMcpToolView(server: string, tool: McpToolInfo): McpToolView {
  return {
    name: `mcp.${server}.${tool.name}`,
    rawName: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    risk: tool.destructive ? "destructive" : "write",
  };
}

/** 合并状态与来源，生成页面视图；env/headers 只回 key */
export function buildMcpViews(
  merged: MergedMcpServer[],
  statuses: McpServerStatus[],
  enabledBots: Map<string, number>,
): McpServerView[] {
  const byName = new Map(statuses.map((status) => [status.name, status]));
  return merged.map(({ config, source, overridden, enabled }) => {
    const status = byName.get(config.name);
    const tools = (status?.tools ?? []).map((tool) => toMcpToolView(config.name, tool));
    return {
      name: config.name,
      transport: config.transport === "http" ? "http" : "stdio",
      source,
      enabled,
      overridden,
      state: enabled ? (status?.state ?? "connecting") : "disabled",
      tools,
      toolCount: tools.length,
      ...(status?.lastError ? { lastError: status.lastError } : {}),
      ...(status?.lastConnectedAt ? { lastConnectedAt: status.lastConnectedAt } : {}),
      ...(status?.lastRefreshAt ? { lastRefreshAt: status.lastRefreshAt } : {}),
      enabledBots: enabledBots.get(config.name) ?? 0,
      envKeys: Object.keys(config.env ?? {}),
      headerKeys: Object.keys(config.headers ?? {}),
      command: config.transport === "http" ? undefined : config.command,
      args: config.transport === "http" ? undefined : config.args,
      cwd: config.cwd,
      url: config.url,
      timeoutMs: config.timeoutMs,
      allowTools: config.allowTools,
      denyTools: config.denyTools,
      allowDestructive: config.allowDestructive,
      allowPrivate: config.allowPrivate,
    };
  });
}
