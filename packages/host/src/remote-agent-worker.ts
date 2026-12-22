/**
 * 远端 Bot 子进程执行器（阶段 2b，下发到远端机器运行）。
 *
 * 由 esbuild 打包成单文件：不再内置 AgentRuntime / Provider / 模型调用，
 * 只提供受控工具执行与工作区 FS RPC。AgentRuntime 留在控制面运行，
 * 模型密钥不下发、不落盘。控制面经节点 agent 的 SSH 隧道以 Bearer 访问。
 *
 * 端点：
 *   GET  /health                  → 能力声明（protocolVersion:2, executor:true, tools[]）
 *   POST /tools/:name             → { tool, input, workspace, timeoutMs?, requestId? } → ToolResult
 *   POST /exec                    → { command, cwd, timeoutMs?, env?, requestId? } → RemoteExecResult
 *   POST /fs                      → NodeFsRequest → NodeFsResult
 */
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  stat,
  lstat,
  realpath,
  rename,
  rm,
  chmod,
  open,
} from "node:fs/promises";
import type { Stats, Dirent } from "node:fs";
import path from "node:path";
import { exec } from "node:child_process";
import type {
  RemoteToolResult,
  RemoteExecRequest,
  RemoteExecResult,
  NodeFsRequest,
  NodeFsResult,
  NodeFsStats,
  NodeFsDirent,
} from "@hl/contracts";

interface WorkerConfig {
  instanceId: string;
  credential: string;
  port: number;
  /** 默认只监听本机；控制面经 SSH 隧道访问。 */
  bind?: string;
  workspace: string;
  /** 允许根目录白名单（POSIX 绝对路径）；工作区必须落在其中一个之内 */
  allowedRoots?: string[];
}

const base = process.cwd();
let config: WorkerConfig;
try {
  config = JSON.parse(await readFile(path.join(base, "config.json"), "utf8")) as WorkerConfig;
} catch (error) {
  console.error("missing or invalid config.json", error);
  process.exit(1);
}

const MAX_BODY = 4 * 1024 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const DEFAULT_TOOL_TIMEOUT = 120_000;
const MAX_TOOL_TIMEOUT = 600_000;

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function authorized(req: http.IncomingMessage): boolean {
  const token = (req.headers.authorization || "").replace(/^Bearer /i, "");
  const expected = Buffer.from(config.credential);
  const actual = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) return null;
  }
  try {
    return JSON.parse(raw || "{}") as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 工作区路径校验：必须在允许根（默认工作区自身）内，且不能指向节点内部目录 ~/.hl/nodes。 */
function safeWorkspace(workspace: unknown): string {
  const value = typeof workspace === "string" && workspace.trim() ? workspace.trim() : config.workspace;
  if (!value.startsWith("/")) throw new Error("workspace must be an absolute POSIX path");
  const roots = config.allowedRoots?.length ? config.allowedRoots : [config.workspace || value];
  const resolved = path.posix.resolve(value);
  const inside = roots.some((root) => {
    const rel = path.posix.relative(path.posix.resolve(root), resolved);
    return rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel));
  });
  if (!inside) throw new Error("workspace outside allowed roots");
  const internal = path.posix.resolve(path.join(base, ".hl", "nodes"));
  const toInternal = path.posix.relative(internal, resolved);
  if (toInternal === "" || (!toInternal.startsWith("..") && !path.posix.isAbsolute(toInternal))) {
    throw new Error("workspace must not point into node internal directory");
  }
  return resolved;
}

/** 工具内路径校验：绝对路径必须在工作区内，防止 /ws 与 /ws-evil 前缀绕过。 */
function safePath(workspace: string, value: unknown): string {
  const rel = typeof value === "string" && value.trim() ? value.trim() : ".";
  const root = path.resolve(workspace);
  const target = path.resolve(root, rel);
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("path outside workspace");
  return target;
}

function clip(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= MAX_OUTPUT) return { text, truncated: false };
  const buf = Buffer.from(text, "utf8").subarray(0, MAX_OUTPUT);
  return { text: buf.toString("utf8"), truncated: true };
}

/** 执行单个受控工具；返回与 agent-core ToolResult 对齐的结构。 */
async function execTool(name: string, input: Record<string, unknown>, workspace: string, signal: AbortSignal): Promise<RemoteToolResult> {
  const fail = (code: string, message: string): RemoteToolResult => ({
    ok: false, content: "", error: { code, message, retryable: false },
  });
  try {
    if (name === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (!command) return fail("INVALID_ARGS", "command is required");
      const result = await new Promise<{ err: Error | null; stdout: string; stderr: string }>((resolve) => {
        exec(command, { cwd: workspace, timeout: DEFAULT_TOOL_TIMEOUT, maxBuffer: MAX_OUTPUT }, (err, stdout, stderr) => {
          resolve({ err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        });
      });
      if (signal.aborted) return fail("ABORTED", "tool execution aborted");
      const c = clip([result.stdout, result.stderr].filter(Boolean).join("\n"));
      if (result.err) {
        return { ok: false, content: c.text, truncated: c.truncated, error: { code: "BASH_FAILED", message: result.err.message, retryable: false } };
      }
      return { ok: true, content: c.text, truncated: c.truncated };
    }
    if (name === "read") {
      const target = safePath(workspace, input.path);
      const content = await readFile(target, "utf8");
      const c = clip(content);
      return { ok: true, content: c.text, truncated: c.truncated };
    }
    if (name === "write") {
      const target = safePath(workspace, input.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, typeof input.content === "string" ? input.content : "");
      return { ok: true, content: "written" };
    }
    if (name === "edit") {
      const target = safePath(workspace, input.path);
      const oldString = typeof input.old_string === "string" ? input.old_string : "";
      const newString = typeof input.new_string === "string" ? input.new_string : "";
      if (!oldString) return fail("INVALID_ARGS", "old_string must not be empty");
      const content = await readFile(target, "utf8");
      const count = content.split(oldString).length - 1;
      if (count === 0) return fail("NOT_FOUND", "old_string not found");
      if (count > 1 && input.replace_all !== true) return fail("AMBIGUOUS_MATCH", `old_string appears ${count} times`);
      const updated = input.replace_all === true ? content.split(oldString).join(newString) : content.replace(oldString, newString);
      await writeFile(target, updated);
      return { ok: true, content: `replaced ${count} occurrence(s)`, meta: { path: String(input.path), count } };
    }
    if (name === "list") {
      const target = safePath(workspace, input.path);
      const entries = await readdir(target, { withFileTypes: true });
      const c = clip(entries.map((e) => (e.isDirectory() ? e.name + "/" : e.name)).join("\n"));
      return { ok: true, content: c.text, truncated: c.truncated };
    }
    return fail("UNKNOWN_TOOL", `unknown tool: ${name}`);
  } catch (error) {
    return fail(error instanceof Error ? error.message.includes("workspace") ? "PATH_OUTSIDE_WORKSPACE" : "EXEC_FAILED" : "EXEC_FAILED", error instanceof Error ? error.message : String(error));
  }
}

const TOOL_NAMES = ["bash", "read", "write", "edit", "list"];

function toFsStats(info: Stats): NodeFsStats {
  return {
    isFile: info.isFile(), isDirectory: info.isDirectory(), isSymbolicLink: info.isSymbolicLink(),
    size: info.size, mode: info.mode ?? 0, mtimeMs: info.mtimeMs ?? 0,
  };
}

function toFsDirent(entry: Dirent): NodeFsDirent {
  return {
    name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory(),
    isSymbolicLink: entry.isSymbolicLink(),
  };
}

/** FS RPC：供控制面的 NodeExecutorWorkspaceFs 调用。 */
async function fsRpc(req: NodeFsRequest, workspace: string): Promise<NodeFsResult> {
  const fail = (code: string, message: string): NodeFsResult => ({ ok: false, error: { code, message } });
  try {
    const target = safePath(workspace, req.path);
    switch (req.op) {
      case "stat": return { ok: true, stats: toFsStats(await stat(target)) };
      case "lstat": return { ok: true, stats: toFsStats(await lstat(target)) };
      case "realpath": return { ok: true, realpath: await realpath(target) };
      case "readFile": return { ok: true, data: Buffer.from(await readFile(target, { encoding: req.encoding ?? "utf8" })).toString("base64") };
      case "readFileBuffer": return { ok: true, data: (await readFile(target)).toString("base64") };
      case "writeFile": {
        await mkdir(path.dirname(target), { recursive: true });
        const payload = req.data ? Buffer.from(req.data, "base64") : Buffer.alloc(0);
        await writeFile(target, payload, req.mode !== undefined ? { mode: req.mode } : undefined);
        return { ok: true };
      }
      case "readdir": {
        const entries = await readdir(target, { withFileTypes: true });
        const filtered = entries.filter((e) => e.name !== "." && e.name !== "..");
        if (req.withFileTypes) return { ok: true, dirents: filtered.map(toFsDirent) };
        return { ok: true, entries: filtered.map((e) => e.name) };
      }
      case "mkdir": {
        const options: { recursive?: boolean; mode?: number } = {};
        if (req.recursive !== undefined) options.recursive = req.recursive;
        if (req.mode !== undefined) options.mode = req.mode;
        await mkdir(target, options);
        return { ok: true };
      }
      case "rename": {
        if (!req.newPath) return fail("INVALID_ARGS", "newPath is required");
        await rename(target, safePath(workspace, req.newPath));
        return { ok: true };
      }
      case "rm": {
        const options: { force?: boolean; recursive?: boolean } = {};
        if (req.force !== undefined) options.force = req.force;
        if (req.recursive !== undefined) options.recursive = req.recursive;
        await rm(target, options);
        return { ok: true };
      }
      case "chmod": await chmod(target, req.mode ?? 0o644); return { ok: true };
      case "isDirectory": return { ok: true, stats: toFsStats(await stat(target)) };
      default: return fail("UNKNOWN_OP", `unknown fs op: ${req.op}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof Error && "code" in error ? String((error as NodeJS.ErrnoException).code) : "FS_FAILED";
    return fail(code, message);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const pathname = url.pathname;

  if (pathname === "/health" && req.method === "GET") {
    json(res, 200, {
      ok: true, instanceId: config.instanceId, protocolVersion: 2, executor: true, tools: TOOL_NAMES,
    });
    return;
  }

  if (!authorized(req)) {
    json(res, 401, { ok: false, error: "unauthorized" });
    return;
  }

  try {
    if (pathname === "/tools/exec" && req.method === "POST") {
      const body = await readBody(req);
      if (!body) { json(res, 413, { ok: false, error: "invalid or oversized payload" }); return; }
      const tool = typeof body.tool === "string" ? body.tool : "";
      if (!TOOL_NAMES.includes(tool)) { json(res, 404, { ok: false, error: "unknown tool" }); return; }
      let workspace: string;
      try { workspace = safeWorkspace(body.workspace); } catch (e) {
        json(res, 422, { ok: false, error: e instanceof Error ? e.message : "invalid workspace" }); return;
      }
      const controller = new AbortController();
      const timeout = Math.min(Number(body.timeoutMs) || DEFAULT_TOOL_TIMEOUT, MAX_TOOL_TIMEOUT);
      const timer = setTimeout(() => controller.abort(), timeout);
      timer.unref?.();
      req.on("close", () => controller.abort());
      try {
        const result = await execTool(tool, (body.input && typeof body.input === "object" ? body.input : {}) as Record<string, unknown>, workspace, controller.signal);
        json(res, 200, result);
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    if (pathname === "/exec" && req.method === "POST") {
      const body = await readBody(req) as RemoteExecRequest | null;
      if (!body || typeof body.command !== "string") { json(res, 422, { ok: false, error: "command required" }); return; }
      let cwd: string;
      try { cwd = safeWorkspace(body.cwd); } catch (e) {
        json(res, 422, { ok: false, error: e instanceof Error ? e.message : "invalid cwd" }); return;
      }
      const timeout = Math.min(Number(body.timeoutMs) || DEFAULT_TOOL_TIMEOUT, MAX_TOOL_TIMEOUT);
      const env = { ...process.env };
      for (const [k, v] of Object.entries(body.env ?? {})) {
        if (/^[A-Z_][A-Z0-9_]*$/.test(k) && typeof v === "string") env[k] = v;
      }
      for (const key of Object.keys(env)) {
        if (/(API_KEY|TOKEN|SECRET|PASSWORD|SSH_AUTH_SOCK)/i.test(key) && !(body.env && key in body.env)) delete env[key];
      }
      const result = await new Promise<RemoteExecResult>((resolve) => {
        exec(body.command, { cwd, timeout, maxBuffer: MAX_OUTPUT, env }, (err, stdout, stderr) => {
          resolve({
            ok: !err,
            code: err && typeof err.code === "number" ? err.code : err ? 1 : 0,
            stdout: String(stdout ?? ""), stderr: String(stderr ?? ""),
            ...(err?.killed ? { timedOut: true } : {}),
            ...(err ? { error: err.message } : {}),
          });
        });
      });
      json(res, 200, result);
      return;
    }

    if (pathname === "/fs" && req.method === "POST") {
      const body = await readBody(req) as NodeFsRequest | null;
      if (!body || typeof body.op !== "string" || typeof body.path !== "string") {
        json(res, 422, { ok: false, error: "op and path required" }); return;
      }
      let workspace: string;
      try { workspace = safeWorkspace(config.workspace); } catch (e) {
        json(res, 422, { ok: false, error: e instanceof Error ? e.message : "invalid workspace" }); return;
      }
      const result = await fsRpc(body, workspace);
      json(res, result.ok ? 200 : 400, result);
      return;
    }
  } catch (error) {
    json(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    return;
  }

  json(res, 404, { ok: false, error: "not found" });
});

server.on("error", (e) => { console.error("listen failed: " + e.message); process.exit(1); });
server.listen(config.port, config.bind ?? "127.0.0.1", () =>
  console.log("executor listening on " + (config.bind ?? "127.0.0.1") + ":" + config.port + " (" + config.instanceId + ")"));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
