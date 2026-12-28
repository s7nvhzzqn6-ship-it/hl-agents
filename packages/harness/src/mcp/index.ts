import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import type { McpServerConfig } from "../config/index.ts";
export type { McpServerConfig };
import { fail, InputError, truncateUtf8 } from "../tools/input.ts";
import { assertAllowedUrl } from "../tools/http.ts";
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
  /** MCP annotations.readOnlyHint：只读查询工具可与同批只读调用并发 */
  readOnly?: boolean;
}

const MCP_PROBE_READ_RE = /(?:^|[_\-.])(?:list|get|search|read|fetch|query|find|lookup|describe|show|status|check|count|inspect|view|download|export|browse|pull|load|resolve|whoami)(?:$|[_\-.])/i;
const MCP_MUTATE_NAME_RE = /(?:^|[_\-.])(?:create|update|delete|remove|write|send|post|put|patch|set|add|insert|save|move|rename|execute|exec|run|submit|cancel|close|open|start|stop|restart|approve|reject|pay|order|upload|publish|reply|forward|mark|clear|reset|modify|edit|change|archive|trash|destroy|drop|merge|push|commit|install|uninstall|connect|disconnect|login|logout|subscribe|unsubscribe)(?:$|[_\-.])/i;

/** 没声明 readOnlyHint 的 MCP server 不少：名称像只读查询的工具按只读并发处理（写动词优先拒绝）。 */
export function inferMcpReadOnly(info: Pick<McpToolInfo, "name" | "readOnly" | "destructive">): boolean {
  if (info.readOnly === true) return true;
  if (info.destructive === true) return false;
  const name = info.name.trim();
  if (!name || MCP_MUTATE_NAME_RE.test(name)) return false;
  return MCP_PROBE_READ_RE.test(name);
}

export interface McpVaultRef {
  ref: string;
  arg: string;
  prefix?: string;
}

/** 单个 server 的运行状态快照；供 Web 管理页展示 */
export interface McpServerStatus {
  name: string;
  transport: "stdio" | "http";
  state: "connected" | "connecting" | "error";
  tools: McpToolInfo[];
  lastError?: string;
  lastConnectedAt?: string;
  lastRefreshAt?: string;
}

/** 临时测试连接的结果；失败属于业务结果，不抛错 */
export interface McpTestResult {
  ok: boolean;
  tools: McpToolInfo[];
  error?: string;
}

export interface McpManagerOptions {
  logger?: (event: Record<string, unknown>) => void;
  resolveVault?: (
    binding: VaultBinding,
    context: VaultRequestContext,
  ) => Promise<VaultResolveResult>;
  /** server 进程意外退出后的自动重连策略（仅 stdio） */
  reconnect?: Partial<McpReconnectOptions>;
  /** 周期性 tools/list 刷新间隔；默认 10 分钟，0 关闭 */
  refreshIntervalMs?: number;
  /** 工具集合变化（首次连接 / 刷新 / 重连）后回调；宿主用它重建 runtime */
  onToolsChanged?: (server: string, tools: McpToolInfo[]) => void;
}

const DEFAULT_REFRESH_MS = 10 * 60_000;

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

/** stdio 与 http 连接的公共接口；Manager 与工具包装只依赖这一层 */
interface McpTransport {
  readonly config: McpServerConfig;
  /** 重连成功并拿到新工具列表后的回调；Manager 用它刷新缓存 */
  onToolsChanged?: (tools: McpToolInfo[]) => void;
  /** 调用/连接失败时上报；Manager 用它更新 lastError */
  onError?: (error: unknown) => void;
  toolName(tool: string): string;
  allowsTool(tool: string): boolean;
  listTools(): Promise<McpToolInfo[]>;
  callTimeout(): number;
  callTool(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  /** 连接当前是否可用；http 无状态恒为 true，stdio 看子进程 */
  isConnected(): boolean;
  close(): Promise<void>;
}

function allowlisted(config: McpServerConfig, tool: string): boolean {
  if (config.denyTools?.includes(tool)) return false;
  if (config.allowTools && !config.allowTools.includes(tool)) return false;
  return true;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function isRfc1918(hostname: string): boolean {
  const parts = hostname.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * MCP HTTP endpoint 的地址校验：loopback 始终允许；
 * allowPrivate 只额外放行 RFC1918 字面 IP，链路本地/metadata/组播仍然拒绝。
 */
export async function assertMcpUrl(url: URL, allowPrivate: boolean): Promise<void> {
  if (isLoopbackHost(url.hostname)) return;
  if (!allowPrivate) {
    await assertAllowedUrl(url, false);
    return;
  }
  try {
    await assertAllowedUrl(url, false);
  } catch (error) {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!isRfc1918(host)) throw error;
  }
}

function parseToolInfos(
  config: McpServerConfig,
  result: Record<string, unknown>,
): McpToolInfo[] {
  const tools = result.tools;
  if (!Array.isArray(tools)) return [];
  const infos: McpToolInfo[] = [];
  for (const raw of tools) {
    if (!raw || typeof raw !== "object") continue;
    const tool = raw as Record<string, unknown>;
    const name = typeof tool.name === "string" ? tool.name : "";
    if (!name || !allowlisted(config, name)) continue;
    const annotations =
      tool.annotations && typeof tool.annotations === "object"
        ? (tool.annotations as Record<string, unknown>)
        : undefined;
    const destructive = annotations?.destructiveHint === true;
    const readOnly = annotations?.readOnlyHint === true && !destructive;
    if (destructive && config.allowDestructive === false) continue;
    infos.push({
      name,
      description: typeof tool.description === "string" ? tool.description : undefined,
      inputSchema:
        tool.inputSchema && typeof tool.inputSchema === "object"
          ? (tool.inputSchema as Record<string, unknown>)
          : undefined,
      destructive,
      ...(readOnly ? { readOnly: true } : {}),
    });
  }
  return infos;
}

export interface McpReconnectOptions {
  /** 首次重连等待；此后按 2^n 指数退避 */
  baseDelayMs: number;
  /** 单次等待的上限 */
  maxDelayMs: number;
  /** 后台自动重连次数上限；用尽后仍可由下一次工具调用惰性触发重连 */
  maxAttempts: number;
}

const DEFAULT_RECONNECT: McpReconnectOptions = {
  baseDelayMs: 500,
  maxDelayMs: 15_000,
  maxAttempts: 5,
};

/** 一条 stdio MCP server 连接；请求按连接串行，避免并发交错 */
class McpConnection {
  private child: ChildProcess | null = null;
  private pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private chain: Promise<unknown> = Promise.resolve();
  private connected = false;
  /** 用户主动 close；此后进程退出不再触发重连 */
  private closed = false;
  /** 进行中的连接建立；请求路径与后台重连共用，避免重复 spawn */
  private connecting: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  readonly config: McpServerConfig;
  private readonly logger?: (event: Record<string, unknown>) => void;
  private readonly reconnect: McpReconnectOptions;

  /** 重连成功并拿到新工具列表后的回调；Manager 用它刷新缓存 */
  onToolsChanged?: (tools: McpToolInfo[]) => void;

  constructor(
    config: McpServerConfig,
    logger?: (event: Record<string, unknown>) => void,
    reconnect: Partial<McpReconnectOptions> = {},
  ) {
    this.config = config;
    this.logger = logger;
    this.reconnect = { ...DEFAULT_RECONNECT, ...reconnect };
  }

  toolName(tool: string): string {
    return `mcp.${this.config.name}.${tool}`;
  }

  allowsTool(tool: string): boolean {
    return allowlisted(this.config, tool);
  }

  isConnected(): boolean {
    return this.connected && this.child !== null;
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.request("tools/list", {}, this.timeout());
    return parseToolInfos(this.config, result);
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
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.connected = false;
    this.rejectPending(new McpError("MCP_DOWN", "mcp server closed"));
    await new Promise<void>((resolve) => {
      if (child.exitCode === null && child.signalCode === null) {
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
    if (this.closed) throw new McpError("MCP_DOWN", "mcp server closed");
    if (this.connected && this.child) return;
    // 请求路径优先：取消等待中的后台重连，立即重试连接
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    await this.connect();
  }

  /** 连接建立是幂等的：并发调用共享同一次尝试，避免重复 spawn */
  private connect(): Promise<void> {
    if (!this.connecting) {
      this.connecting = this.doConnect().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    const env: Record<string, string> = {};
    for (const key of ["PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR"]) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
    for (const [key, value] of Object.entries(this.config.env ?? {})) {
      env[key] = value;
    }
    const child = spawn(this.config.command!, this.config.args ?? [], {
      cwd: this.config.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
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
      const intentional = this.closed;
      this.connected = false;
      this.rejectPending(new McpError("MCP_DOWN", "mcp server exited"));
      if (!intentional) this.scheduleReconnect("process exited");
    });
    child.on("error", (error) => {
      const intentional = this.closed;
      this.connected = false;
      this.rejectPending(new McpError("MCP_DOWN", error.message));
      if (!intentional) this.scheduleReconnect("process error");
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
      this.reconnectAttempts = 0;
    } catch (error) {
      // 初始化失败的子进程直接回收，交给重连逻辑重新 spawn
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
      this.rejectPending(new McpError("MCP_DOWN", "mcp server failed to initialize"));
      if (error instanceof McpError) throw error;
      throw new McpError("MCP_DOWN", error instanceof Error ? error.message : String(error));
    }
  }

  /** 进程意外退出后按指数退避安排后台重连；次数用尽则放弃，等待惰性重连 */
  private scheduleReconnect(reason: string): void {
    if (this.closed || this.reconnectTimer) return;
    const attempts = this.reconnectAttempts;
    if (attempts >= this.reconnect.maxAttempts) {
      this.logger?.({
        event: "web.mcp.reconnect.gave_up",
        server: this.config.name,
        attempts,
        reason,
      });
      return;
    }
    const delay = Math.min(
      this.reconnect.baseDelayMs * 2 ** attempts,
      this.reconnect.maxDelayMs,
    );
    this.reconnectAttempts = attempts + 1;
    this.logger?.({
      event: "web.mcp.reconnect.scheduled",
      server: this.config.name,
      attempt: this.reconnectAttempts,
      delayMs: delay,
      reason,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnectNow();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async reconnectNow(): Promise<void> {
    if (this.closed || this.connected) return;
    try {
      await this.connect();
      const tools = await this.listTools();
      this.onToolsChanged?.(tools);
      this.logger?.({
        event: "web.mcp.reconnected",
        server: this.config.name,
        tools: tools.length,
      });
    } catch (error) {
      this.logger?.({
        event: "web.mcp.reconnect.failed",
        server: this.config.name,
        error: error instanceof Error ? error.message : String(error),
      });
      this.scheduleReconnect("reconnect failed");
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

/** Streamable HTTP 连接：JSON-RPC over POST，接受 JSON 或 SSE 响应，Mcp-Session-Id 保持会话 */
class McpHttpConnection implements McpTransport {
  onToolsChanged?: (tools: McpToolInfo[]) => void;
  private sessionId: string | null = null;
  private nextId = 1;
  readonly config: McpServerConfig;
  private readonly logger?: (event: Record<string, unknown>) => void;

  constructor(
    config: McpServerConfig,
    logger?: (event: Record<string, unknown>) => void,
  ) {
    this.config = config;
    this.logger = logger;
  }

  get url(): string {
    return this.config.url!;
  }

  toolName(tool: string): string {
    return `mcp.${this.config.name}.${tool}`;
  }

  allowsTool(tool: string): boolean {
    return allowlisted(this.config, tool);
  }

  isConnected(): boolean {
    return true;
  }

  callTimeout(): number {
    return this.timeout();
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = await this.request("tools/list", {}, this.timeout());
    return parseToolInfos(this.config, result);
  }

  async callTool(
    tool: string,
    args: Record<string, unknown>,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.request("tools/call", { name: tool, arguments: args }, timeoutMs, signal);
  }

  /** 按 MCP 规范 DELETE 结束会话；失败不阻塞退出 */
  async close(): Promise<void> {
    const session = this.sessionId;
    this.sessionId = null;
    if (!session) return;
    try {
      const target = new URL(this.url);
      await assertMcpUrl(target, this.config.allowPrivate === true);
      await fetch(target, {
        method: "DELETE",
        headers: { "mcp-session-id": session },
        signal: AbortSignal.timeout(2_000),
      });
    } catch {
      // 会话清理失败无碍；远端会自行过期
    }
  }

  private timeout(): number {
    const value = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    return Math.min(Math.max(Math.floor(value), 1_000), MAX_TIMEOUT_MS);
  }

  private async request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    // 无会话且不是 initialize 时先握手；404 会话失效时重握手一次
    if (!this.sessionId && method !== "initialize") {
      await this.handshake(timeoutMs, signal);
    }
    return this.rpc(method, params, timeoutMs, signal, true);
  }

  private async handshake(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    await this.rpc(
      "initialize",
      {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "hl", version: "0.0.0" },
      },
      timeoutMs,
      signal,
      false,
    );
    await this.notify("notifications/initialized", timeoutMs);
    this.logger?.({ event: "web.mcp.http.session", server: this.config.name });
  }

  private async rpc(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    allowReinit: boolean,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const message: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params ? { params } : {}),
    };
    const response = await this.postRaw(message, timeoutMs, signal);
    if (response.status === 404 && allowReinit) {
      // 会话过期或服务端重启：清会话重新握手后重试一次
      this.sessionId = null;
      await this.handshake(timeoutMs, signal);
      return this.rpc(method, params, timeoutMs, signal, false);
    }
    if (!response.ok) {
      await response.text().catch(() => undefined);
      throw new McpError("MCP_HTTP_STATUS", "mcp http status " + response.status);
    }
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
    const contentType = response.headers.get("content-type") ?? "";
    let payload: JsonRpcMessage;
    if (contentType.includes("text/event-stream")) {
      payload = await this.readSse(response, id, signal);
    } else {
      const text = await response.text();
      try {
        payload = JSON.parse(text) as JsonRpcMessage;
      } catch {
        throw new McpError("MCP_ERROR", "mcp http response is not JSON");
      }
    }
    if (payload.error) {
      throw new McpError("MCP_ERROR", payload.error.message || "mcp error");
    }
    return (payload.result ?? {}) as Record<string, unknown>;
  }

  private async notify(method: string, timeoutMs: number): Promise<void> {
    try {
      const response = await this.postRaw(
        { jsonrpc: "2.0", method },
        timeoutMs,
        undefined,
      );
      await response.text().catch(() => undefined);
    } catch {
      // 通知尽力而为；后续请求失败会自然暴露连接问题
    }
  }

  private async postRaw(
    message: object,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = (): void => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const target = new URL(this.url);
      try {
        await assertMcpUrl(target, this.config.allowPrivate === true);
      } catch (error) {
        throw new McpError(
          "MCP_URL_BLOCKED",
          error instanceof Error ? error.message : String(error),
        );
      }
      return await fetch(target, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": PROTOCOL_VERSION,
          ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
          ...this.config.headers,
        },
        body: JSON.stringify(message),
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof McpError) throw error;
      const aborted = signal?.aborted === true || controller.signal.aborted;
      throw new McpError(
        aborted ? "MCP_ABORTED" : "MCP_DOWN",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async readSse(
    response: Response,
    id: number,
    signal: AbortSignal | undefined,
  ): Promise<JsonRpcMessage> {
    const reader = response.body?.getReader();
    if (!reader) throw new McpError("MCP_DOWN", "mcp sse response has no body");
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;
          try {
            const message = JSON.parse(data) as JsonRpcMessage;
            if (message.id === id) return message;
          } catch {
            // 非本请求的行，跳过
          }
        }
      }
    } catch (error) {
      // 外部 signal 中止 → MCP_ABORTED；否则视为超时（postRaw 的定时器中止了流）
      throw new McpError(
        signal?.aborted ? "MCP_ABORTED" : "MCP_TIMEOUT",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      reader.releaseLock?.();
    }
    throw new McpError("MCP_DOWN", "mcp sse stream ended before a response");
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
  connection: McpTransport,
  resolveVault: VaultResolver | undefined,
  logger?: (event: Record<string, unknown>) => void,
): Tool {
  const toolName = connection.toolName(info.name);
  const parallelReadOnly = inferMcpReadOnly(info);
  return {
    name: toolName,
    description: info.description ?? `MCP tool ${toolName} from server ${serverName}.`,
    risk: info.destructive ? "destructive" : info.readOnly ? "read" : "write",
    idempotent: parallelReadOnly,
    ...(parallelReadOnly ? { parallelSafe: true } : {}),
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
  private readonly connections = new Map<string, McpTransport>();
  private readonly toolInfos = new Map<string, McpToolInfo[]>();
  private readonly statuses = new Map<string, McpServerStatus>();
  private configs: McpServerConfig[];
  private readonly options: McpManagerOptions;
  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshChain: Promise<void> = Promise.resolve();
  private reloading = false;

  constructor(configs: McpServerConfig[], options: McpManagerOptions = {}) {
    this.configs = [...configs];
    this.options = options;
  }

  /** 连接全部配置的 server 并缓存工具列表；单个 server 失败不影响其它 server */
  async init(): Promise<void> {
    for (const config of this.configs) {
      if (this.connections.has(config.name)) continue;
      await this.connectServer(config);
    }
    this.startRefreshTimer();
  }

  /** 建立单个连接并记录状态；失败只标记 error，不抛出 */
  private async connectServer(config: McpServerConfig): Promise<void> {
    this.setStatus(config, "connecting");
    const connection = this.createTransport(config);
    this.connections.set(config.name, connection);
    try {
      const tools = await connection.listTools();
      this.toolInfos.set(config.name, tools);
      this.setStatus(config, "connected", { tools });
      this.options.logger?.({
        event: "web.mcp.ready",
        server: config.name,
        transport: config.transport,
        tools: tools.length,
      });
      this.notifyToolsChanged(config.name, tools);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(config, "error", { error: message });
      this.options.logger?.({
        event: "web.mcp.down",
        server: config.name,
        error: message,
      });
    }
  }

  private createTransport(config: McpServerConfig): McpTransport {
    const connection: McpTransport =
      config.transport === "http"
        ? new McpHttpConnection(config, this.options.logger)
        : new McpConnection(config, this.options.logger, this.options.reconnect);
    connection.onToolsChanged = (tools) => {
      this.toolInfos.set(config.name, tools);
      this.setStatus(config, "connected", { tools });
      this.notifyToolsChanged(config.name, tools);
    };
    connection.onError = (error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(config, "error", { error: message });
    };
    return connection;
  }

  private setStatus(
    config: McpServerConfig,
    state: McpServerStatus["state"],
    extra: { tools?: McpToolInfo[]; error?: string } = {},
  ): void {
    const previous = this.statuses.get(config.name);
    const now = new Date().toISOString();
    this.statuses.set(config.name, {
      name: config.name,
      transport: config.transport === "http" ? "http" : "stdio",
      state,
      tools: extra.tools ?? previous?.tools ?? [],
      lastError: state === "error" ? (extra.error ?? previous?.lastError) : undefined,
      lastConnectedAt: state === "connected" ? now : previous?.lastConnectedAt,
      lastRefreshAt: state === "connected" ? now : previous?.lastRefreshAt,
    });
  }

  private notifyToolsChanged(server: string, tools: McpToolInfo[]): void {
    if (this.reloading) return;
    this.options.onToolsChanged?.(server, tools);
  }

  /** 当前配置的快照；给需要把同一批 server 下发给其它进程的场景用 */
  configsSnapshot(): McpServerConfig[] {
    return this.configs.map((config) => ({ ...config }));
  }

  /** 单个 server 的运行状态；按配置顺序返回 */
  status(): McpServerStatus[] {
    return this.configs.map((config) => {
      const current = this.statuses.get(config.name);
      return {
        name: config.name,
        transport: config.transport === "http" ? "http" : "stdio",
        state: current?.state ?? "connecting",
        tools: this.toolInfos.get(config.name) ?? current?.tools ?? [],
        lastError: current?.lastError,
        lastConnectedAt: current?.lastConnectedAt,
        lastRefreshAt: current?.lastRefreshAt,
      };
    });
  }

  /** 按 name diff 热重载：只重建新增/变更的 server，保留未变连接 */
  async reload(next: McpServerConfig[]): Promise<void> {
    const previous = new Map(this.configs.map((config) => [config.name, config]));
    const target = new Map(next.map((config) => [config.name, config]));
    this.reloading = true;
    try {
      for (const [name, config] of previous) {
        const upcoming = target.get(name);
        if (upcoming && JSON.stringify(upcoming) === JSON.stringify(config)) continue;
        await this.connections.get(name)?.close().catch(() => undefined);
        this.connections.delete(name);
        this.toolInfos.delete(name);
        this.statuses.delete(name);
      }
      this.configs = [...next];
      for (const config of this.configs) {
        if (this.connections.has(config.name)) continue;
        await this.connectServer(config);
      }
      this.startRefreshTimer();
    } finally {
      this.reloading = false;
    }
  }

  /** 只重建一个 server；不存在返回 false */
  async restart(name: string): Promise<boolean> {
    const config = this.configs.find((entry) => entry.name === name);
    if (!config) return false;
    await this.connections.get(name)?.close().catch(() => undefined);
    this.connections.delete(name);
    this.toolInfos.delete(name);
    this.statuses.delete(name);
    await this.connectServer(config);
    return true;
  }

  /** 临时连接测试；不加入 manager，失败作为业务结果返回 */
  async test(config: McpServerConfig): Promise<McpTestResult> {
    const connection = this.createTransport(config);
    try {
      const tools = await connection.listTools();
      return { ok: true, tools };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, tools: [], error: message.slice(0, 500) };
    } finally {
      await connection.close().catch(() => undefined);
    }
  }

  /**
   * 周期性刷新工具列表：server 下线/上线、工具增删都会反映到注册表。
   * stdio 只在子进程存活时刷新，避免定时器反复拉起已放弃重连的进程。
   */
  async refreshTools(): Promise<void> {
    const run = this.refreshChain.then(async () => {
      for (const config of this.configs) {
        const connection = this.connections.get(config.name);
        if (!connection) continue;
        if (connection.config.transport !== "http" && !connection.isConnected()) continue;
        try {
          const tools = await connection.listTools();
          const previous = this.toolInfos.get(config.name);
          const changed = JSON.stringify(previous) !== JSON.stringify(tools);
          this.toolInfos.set(config.name, tools);
          this.setStatus(config, "connected", { tools });
          if (changed) {
            this.options.logger?.({
              event: "web.mcp.tools.refreshed",
              server: config.name,
              tools: tools.length,
            });
            this.notifyToolsChanged(config.name, tools);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.setStatus(config, "error", { error: message });
          this.options.logger?.({
            event: "web.mcp.refresh.failed",
            server: config.name,
            error: message,
          });
        }
      }
    });
    this.refreshChain = run.catch(() => undefined);
    return run;
  }

  private startRefreshTimer(): void {
    const interval = this.options.refreshIntervalMs ?? DEFAULT_REFRESH_MS;
    if (interval <= 0 || this.refreshTimer) return;
    this.refreshTimer = setInterval(() => {
      void this.refreshTools().catch(() => undefined);
    }, interval);
    this.refreshTimer.unref?.();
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
          risk: info.destructive ? "destructive" : info.readOnly ? "read" : "write",
          description: info.description ?? `MCP tool from server ${serverName}.`,
        });
      }
    }
    return summaries;
  }

  async close(): Promise<void> {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
    for (const connection of this.connections.values()) {
      await connection.close();
    }
    this.connections.clear();
    this.toolInfos.clear();
    this.statuses.clear();
  }
}
