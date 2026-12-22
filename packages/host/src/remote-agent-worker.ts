/**
 * 远端 Agent Worker（下发到远端机器运行）。
 * 由 esbuild 打包成单文件，内置 AgentRuntime + Provider + 基础工具。
 * 协议：POST /invoke { turnId, input, provider } → 返回 { ok, events, text }；
 * GET /health 返回状态与能力。模型配置不写盘，每次由控制面按界面选择传入。
 */
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { exec } from "node:child_process";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";
import { createProvider } from "@hl/ai";
import type { Tool, ToolResult, ToolContext } from "@hl/agent-core";
import type { ProviderConfig } from "@hl/ai";

interface WorkerConfig {
  instanceId: string;
  credential: string;
  port: number;
  /** 默认只监听本机；控制面经 SSH 隧道访问。 */
  bind?: string;
  workspace: string;
  systemPrompt?: string;
  maxSteps?: number;
  maxToolCalls?: number;
}

const base = process.cwd();
let config: WorkerConfig;
try {
  config = JSON.parse(await readFile(path.join(base, "config.json"), "utf8")) as WorkerConfig;
} catch (error) {
  console.error("missing or invalid config.json", error);
  process.exit(1);
}

function tool(name: string, description: string, inputSchema: Record<string, unknown>, risk: "read" | "write", run: (input: never, ctx: ToolContext) => Promise<ToolResult>): Tool {
  return { name, description, inputSchema, risk, idempotent: risk === "read", run: run as Tool["run"] };
}

function safePath(ctx: ToolContext, value: unknown): string {
  const rel = typeof value === "string" ? value : ".";
  const root = path.resolve(ctx.workspace);
  const target = path.resolve(root, rel);
  // path.relative 避免了 /ws 与 /ws-evil 这类前缀绕过。
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("path outside workspace");
  return target;
}

const tools = new ToolRegistry();
tools.register(tool("bash", "在远端工作区执行 shell 命令", { type: "object", properties: { command: { type: "string" } }, required: ["command"] }, "write", async (input: never, ctx) => {
  const command = (input as { command?: string }).command ?? "";
  return await new Promise<ToolResult>((resolve) => {
    exec(command, { cwd: ctx.workspace, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, content: [stdout, stderr].filter(Boolean).join("\n"), ...(err ? { error: { code: "BASH_FAILED", message: err.message, retryable: false } } : {}) });
    });
  });
}));
tools.register(tool("read", "读取远端工作区文件", { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, "read", async (input: never, ctx) => {
  try {
    const content = await readFile(safePath(ctx, (input as { path?: string }).path), "utf8");
    return { ok: true, content };
  } catch (error) {
    return { ok: false, content: "", error: { code: "READ_FAILED", message: error instanceof Error ? error.message : String(error), retryable: false } };
  }
}));
tools.register(tool("write", "写入远端工作区文件", { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] }, "write", async (input: never, ctx) => {
  try {
    const target = safePath(ctx, (input as { path?: string }).path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, (input as { content?: string }).content ?? "");
    return { ok: true, content: "written" };
  } catch (error) {
    return { ok: false, content: "", error: { code: "WRITE_FAILED", message: error instanceof Error ? error.message : String(error), retryable: false } };
  }
}));
tools.register(tool("list", "列出远端工作区目录", { type: "object", properties: { path: { type: "string" } } }, "read", async (input: never, ctx) => {
  try {
    const target = safePath(ctx, (input as { path?: string }).path);
    const entries = await readdir(target, { withFileTypes: true });
    return { ok: true, content: entries.map((e) => (e.isDirectory() ? e.name + "/" : e.name)).join("\n") };
  } catch (error) {
    return { ok: false, content: "", error: { code: "LIST_FAILED", message: error instanceof Error ? error.message : String(error), retryable: false } };
  }
}));

interface Session {
  runtime: AgentRuntime;
  controller: AbortController | null;
}
const sessions = new Map<string, Session>();

function sessionOf(turnId: string, providerConfig: ProviderConfig): Session {
  let session = sessions.get(turnId);
  if (!session) {
    const provider = createProvider(providerConfig);
    session = {
      runtime: new AgentRuntime({
        provider,
        model: providerConfig.model,
        tools,
        systemPrompt: config.systemPrompt ?? "You are a helpful assistant running on a remote host. Use tools when needed.",
        workspace: config.workspace || base,
        maxSteps: config.maxSteps ?? 16,
        maxToolCalls: config.maxToolCalls ?? 32,
      }),
      controller: null,
    };
    sessions.set(turnId, session);
  }
  return session;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const pathname = url.pathname;
  if (pathname === "/health" && req.method === "GET") {
    json(res, 200, { ok: true, instanceId: config.instanceId });
    return;
  }
  if (pathname === "/invoke" && req.method === "POST") {
    // 只接受 Authorization 头：query token 会进入代理/访问日志。
    const token = (req.headers.authorization || "").replace(/^Bearer /i, "");
    const expected = Buffer.from(config.credential);
    const actual = Buffer.from(token);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      json(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    let raw = "";
    const MAX_BODY = 1024 * 1024;
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > MAX_BODY) { json(res, 413, { ok: false, error: "payload too large" }); return; }
    }
    let input: { turnId?: string; input?: string; provider?: ProviderConfig };
    try { input = JSON.parse(raw || "{}"); } catch { json(res, 400, { ok: false, error: "invalid json" }); return; }
    const turnId = input.turnId || "turn-" + Date.now();
    const prompt = input.input || "";
    if (!prompt) { json(res, 422, { ok: false, error: "input required" }); return; }
    if (!input.provider || !input.provider.apiKey) {
      json(res, 422, { ok: false, error: "provider config required" });
      return;
    }
    const session = sessionOf(turnId, input.provider);
    const events: Array<Record<string, unknown>> = [];
    const controller = new AbortController();
    session.controller = controller;
    try {
      for await (const event of session.runtime.run(prompt, controller.signal)) {
        events.push(event as unknown as Record<string, unknown>);
      }
      const text = events.filter((e) => e.type === "text" && typeof e.delta === "string").map((e) => e.delta as string).join("");
      json(res, 200, { ok: true, text, events });
    } catch (error) {
      json(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error), events });
    } finally {
      session.controller = null;
    }
    return;
  }
  json(res, 404, { ok: false, error: "not found" });
});
server.on("error", (e) => { console.error("listen failed: " + e.message); process.exit(1); });
server.listen(config.port, config.bind ?? "127.0.0.1", () => console.log("agent worker listening on " + (config.bind ?? "127.0.0.1") + ":" + config.port + " (" + config.instanceId + ")"));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
