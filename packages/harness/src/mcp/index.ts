import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import type { McpServerConfig } from "../config/index.ts";
export type { McpServerConfig };
import { fail, InputError, truncateUtf8 } from "../tools/input.ts";
import { redactSecrets } from "../tools/redact.ts";
import type { VaultBinding, VaultRequestContext, VaultResolveResult, VaultResolver } from "../tools/bash.ts";

const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_VAULT_REFS = 4;
const MAX_ARG_PATH_DEPTH = 4;
const ARG_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_OUTPUT_CHARS = 64 * 1024;

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  destructive?: boolean;
}

export interface McpVaultRef {
  ref: string;
  arg: string;
  prefix?: string;
}

export interface McpManagerOptions {
  logger?: (event: Record<string, unknown>) => void;
  resolveVault?: (
    binding: VaultBinding,
    context: VaultRequestContext,
  ) => Promise<VaultResolveResult>;
}

class McpError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "McpError";
    this.code = code;
  }
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: McpError) => void;
  timer: NodeJS.Timeout;
}

/** 一条 stdio MCP server 连接；请求按连接串行，避免并发交错 */
class McpConnection {
  private child: ChildProcess | null = null;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  private connected = false;
  private readonly config: McpServerConfig;
  private readonly logger?: (event: Record<string, unknown>) => void;

  constructor(
    config: McpServerConfig,
    logger?: (event: Record<string, unknown>) => void,
  ) {
    this.config = config;
    this.logger = logger;
  }

  toolName(tool: string): string {
    return `mcp.${this.config.name}.${tool}`;
  }

  allowsTool(tool: string): boolean {
    const allow = this.config.allowTools;
    const deny = this.config.denyTools;
    if (deny?.includes(tool)) return false;
    if (allow && !allow.includes(tool)) return false;
    return true;
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.request("tools/list", {}, this.timeout());
    const tools = result.tools;
    if (!Array.isArray(tools)) return [];
    const infos: McpToolInfo[] = [];
    for (const raw of tools) {
      if (!raw || typeof raw !== "object") continue;
      const tool = raw as Record<string, unknown>;
      const name = typeof tool.name === "string" ? tool.name : "";
      if (!name || !this.allowsTool(name)) continue;
      const annotations =
        tool.annotations && typeof tool.annotations === "object"
          ? (tool.annotations as Record<string, unknown>)
          : undefined;
      infos.push({
        name,
        description: typeof tool.description === "string" ? tool.description : undefined,
        inputSchema:
          tool.inputSchema && typeof tool.inputSchema === "object"
            ? (tool.inputSchema as Record<string, unknown>)
            : undefined,
        destructive: annotations?.destructiveHint === true,
      });
    }
    return infos;
  }

  callTimeout(): number {
    return this.timeout();
  }

  async callTool(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const result = await this.request(
      "tools/call",
      { name: tool, arguments: args },
      timeoutMs,
      signal,
    );
    return result;
  }

  async close(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.connected = false;
    this.rejectPending(new McpError("MCP_DOWN", "mcp server closed"));
    await new Promise<void>((resolve) => {
      if (!child.exitCode) {
        child.once("exit", resolve);
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already gone
          }
          resolve();
        }, 2_000).unref?.();
      } else {
        resolve();
      }
    });
  }

  private timeout(): number {
    const value = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return Math.min(Math.max(Math.floor(value), 1_000), MAX_TIMEOUT_MS);
  }

  private async ensureConnected(): Promise<void> {
    if (this.connected && this.child) return;
    await this.connect();
  }

  private async connect(): Promise<void> {
    const env: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"]) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
    for (const [key, value] of Object.entries(this.config.env ?? {})) {
      env[key] = value;
    }
    const child = spawn(this.config.command, this.config.args, {
      cwd: this.config.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.connected = false;
    if (!child.stdout || !child.stdin) {
      throw new McpError("MCP_DOWN", "mcp server did not provide stdio");
    }
    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => this.handleLine(line));
    child.stderr?.on("data", () => {
      // stderr 不进入模型上下文，避免注入；日志留待 verbose 模式
    });
    child.on("exit", () => {
      this.connected = false;
      this.rejectPending(new McpError("MCP_DOWN", "mcp server exited"));
    });
    child.on("error", (error) => {
      this.connected = false;
      this.rejectPending(new McpError("MCP_DOWN", error.message));
    });

    try {
      await this.rawRequest(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "hl", version: "0.0.0" },
        },
        this.timeout(),
      );
      this.notify("notifications/initialized");
      this.connected = true;
    } catch (error) {
      this.rejectPending(new McpError("MCP_DOWN", "mcp server failed to initialize"));
      if (error instanceof McpError) throw error;
      throw new McpError("MCP_DOWN", error instanceof Error ? error.message : String(error));
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const id = typeof message.id === "number" ? message.id : Number(message.id);
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (message.error) {
      pending.reject(new McpError("MCP_ERROR", message.error.message || "mcp error"));
      return;
    }
    pending.resolve((message.result ?? {}) as Record<string, unknown>);
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  private send(message: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) {
      throw new McpError("MCP_DOWN", "mcp server is not running");
    }
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private rawRequest(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError("MCP_TIMEOUT", `mcp ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(
          error instanceof McpError
            ? error
            : new McpError("MCP_DOWN", error instanceof Error ? error.message : String(error)),
        );
      }
    });
  }

  private request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const run = this.chain.then(async () => {
      await this.ensureConnected();
      const promise = this.rawRequest(method, params, timeoutMs);
      if (!signal) return promise;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const onAbort = (): void => reject(new McpError("MCP_ABORTED", "mcp call aborted"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          (error) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private rejectPending(error: McpError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function parseVaultRefs(raw: unknown): McpVaultRef[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InputError("vaultRefs must be an array");
  if (raw.length > MAX_VAULT_REFS) {
    throw new InputError("vaultRefs supports at most " + MAX_VAULT_REFS + " entries");
  }
  const refs: McpVaultRef[] = [];
  const paths = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InputError("vaultRefs entries must be objects");
    }
    const value = entry as { ref?: unknown; arg?: unknown; prefix?: unknown };
    if (typeof value.ref !== "string" || !value.ref.startsWith("vault://")) {
      throw new InputError("vaultRefs[].ref must be vault://<id>");
    }
    if (typeof value.arg !== "string" || !value.arg.trim()) {
      throw new InputError("vaultRefs[].arg is required");
    }
    const segments = value.arg.split(".");
    if (segments.length > MAX_ARG_PATH_DEPTH) {
      throw new InputError("vaultRefs[].arg supports at most " + MAX_ARG_PATH_DEPTH + " levels");
    }
    for (const segment of segments) {
      if (!ARG_SEGMENT.test(segment) || segment.toLowerCase() === "__proto__") {
        throw new InputError("vaultRefs[].arg has an invalid path segment: " + segment);
      }
    }
    const path = segments.join(".");
    if (paths.has(path)) throw new InputError("duplicate vault arg path: " + path);
    paths.add(path);
    let prefix: string | undefined;
    if (value.prefix !== undefined) {
      if (typeof value.prefix !== "string" || value.prefix.length > 64) {
        throw new InputError("vaultRefs[].prefix is invalid");
      }
      prefix = value.prefix;
    }
    refs.push({ ref: value.ref, arg: value.arg, ...(prefix ? { prefix } : {}) });
  }
  return refs;
}

function injectArg(args: Record<string, unknown>, path: string[], value: string): void {
  let node: Record<string, unknown> = args;
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index]!;
    const current = node[key];
    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      node[key] = {};
    }
    node = node[key] as Record<string, unknown>;
  }
  node[path[path.length - 1]!] = value;
}

function extendSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const base =
    schema && typeof schema === "object"
      ? { ...schema }
      : ({ type: "object", properties: {} } as Record<string, unknown>);
  const properties =
    base.properties && typeof base.properties === "object" && !Array.isArray(base.properties)
      ? { ...(base.properties as Record<string, unknown>) }
      : {};
  properties.vaultRefs = {
    type: "array",
    description:
      "Inject vault credentials into tool arguments by JSON path. The value never appears in model context.",
    items: {
      type: "object",
      properties: {
        ref: { type: "string" },
        arg: { type: "string", description: "dot-separated argument path" },
        prefix: { type: "string" },
      },
      required: ["ref", "arg"],
      additionalProperties: false,
    },
  };
  return { ...base, properties };
}

function formatContent(result: Record<string, unknown>): string {
  const content = result.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const value = block as Record<string, unknown>;
    if (value.type === "text" && typeof value.text === "string") {
      parts.push(value.text);
    } else if (value.type === "image" && typeof value.mimeType === "string") {
      parts.push(`[image ${value.mimeType}]`);
    } else if (value.type === "resource" && typeof value.uri === "string") {
      parts.push(`[resource ${value.uri}]`);
    } else {
      parts.push(JSON.stringify(value));
    }
  }
  return parts.join("\n");
}

function createMcpTool(
  serverName: string,
  info: McpToolInfo,
  connection: McpConnection,
  resolveVault: VaultResolver | undefined,
  logger?: (event: Record<string, unknown>) => void,
): Tool {
  const toolName = connection.toolName(info.name);
  return {
    name: toolName,
    description: info.description ?? `MCP tool ${toolName} from server ${serverName}.`,
    risk: info.destructive ? "destructive" : "write",
    idempotent: false,
    inputSchema: extendSchema(info.inputSchema),
    run: async (raw, ctx: ToolContext): Promise<ToolResult> => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return fail("INVALID_ARGS", "arguments must be an object");
      }
      const input = raw as Record<string, unknown>;
      const { vaultRefs, ...args } = input;
      let refs: McpVaultRef[];
      try {
        refs = parseVaultRefs(vaultRefs);
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
      const secrets: string[] = [];
      const cloned = structuredClone(args) as Record<string, unknown>;
      if (refs.length > 0) {
        if (!resolveVault) {
          return fail("VAULT_UNAVAILABLE", "credential vault is not available in this runtime");
        }
        for (const ref of refs) {
          const resolved = await resolveVault(
            { ref: ref.ref, arg: ref.arg },
            { purpose: "mcp", target: toolName },
          );
          if (!resolved.ok) return fail(resolved.code, resolved.message);
          if (!resolved.value) {
            return fail("VAULT_EMPTY", "vault item resolved to an empty secret");
          }
          injectArg(cloned, ref.arg.split("."), (ref.prefix ?? "") + resolved.value);
          secrets.push(resolved.value);
        }
      }
      try {
        const result = await connection.callTool(
          info.name,
          cloned,
          connection.callTimeout(),
          ctx.signal,
        );
        const text = redactSecrets(formatContent(result), secrets);
        const clipped = truncateUtf8(text, MAX_OUTPUT_CHARS);
        if (result.isError === true) {
          return {
            ok: false,
            content: clipped.text,
            truncated: clipped.truncated,
            error: { code: "MCP_TOOL_ERROR", message: "mcp tool reported an error", retryable: false },
          };
        }
        return { ok: true, content: clipped.text, truncated: clipped.truncated };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = error instanceof McpError ? error.code : "MCP_ERROR";
        logger?.({
          event: "web.mcp.error",
          server: serverName,
          tool: toolName,
          code,
        });
        return fail(code, message);
      }
    },
  };
}

export class McpManager {
  private readonly connections = new Map<string, McpConnection>();
  private readonly toolInfos = new Map<string, McpToolInfo[]>();
  private readonly configs: McpServerConfig[];
  private readonly options: McpManagerOptions;

  constructor(configs: McpServerConfig[], options: McpManagerOptions = {}) {
    this.configs = configs;
    this.options = options;
  }

  /** 连接全部配置的 server 并缓存工具列表；单个 server 失败不影响其它 server */
  async init(): Promise<void> {
    for (const config of this.configs) {
      if (this.connections.has(config.name)) continue;
      const connection = new McpConnection(config, this.options.logger);
      this.connections.set(config.name, connection);
      try {
        const tools = await connection.listTools();
        this.toolInfos.set(config.name, tools);
        this.options.logger?.({
          event: "web.mcp.ready",
          server: config.name,
          tools: tools.length,
        });
      } catch (error) {
        this.options.logger?.({
          event: "web.mcp.down",
          server: config.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  toolsFor(resolveVault?: VaultResolver): Tool[] {
    const resolver = resolveVault ?? this.options.resolveVault;
    const tools: Tool[] = [];
    for (const [serverName, infos] of this.toolInfos) {
      const connection = this.connections.get(serverName);
      if (!connection) continue;
      for (const info of infos) {
        tools.push(
          createMcpTool(serverName, info, connection, resolver, this.options.logger),
        );
      }
    }
    return tools;
  }

  toolSummaries(): Array<{ name: string; risk: string; description: string }> {
    const summaries: Array<{ name: string; risk: string; description: string }> = [];
    for (const [serverName, infos] of this.toolInfos) {
      for (const info of infos) {
        summaries.push({
          name: `mcp.${serverName}.${info.name}`,
          risk: info.destructive ? "destructive" : "write",
          description: info.description ?? `MCP tool from server ${serverName}.`,
        });
      }
    }
    return summaries;
  }

  async close(): Promise<void> {
    for (const connection of this.connections.values()) {
      await connection.close();
    }
    this.connections.clear();
    this.toolInfos.clear();
  }
}
