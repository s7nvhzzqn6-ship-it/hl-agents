import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile, appendFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";

interface AgentConfig {
  instanceId: string; credential: string; port: number; bind?: string; basePort: number;
  maxBots: number; maintenance?: boolean; draining?: boolean;
  allowedRoots?: string[]; maxMemoryMb?: number;
  /** 双凭证过渡：新凭证生效，旧凭证保留到 TTL 过期 */
  previousCredential?: string; credentialRotatedAt?: number;
}
interface ChildState {
  process: ChildProcess | null;
  pid: number | null;
  port: number;
  workspace: string;
  /** 该 Bot 子进程自己的调用凭证；节点代理转发时使用，与节点 agent 凭证分离 */
  credential: string;
  status: "starting" | "running" | "stopped" | "crashed" | "unknown";
  restarts: number;
  lastError?: string;
}
const base = process.cwd();
const config: AgentConfig = JSON.parse(await readFile(path.join(base, "config.json"), "utf8"));
const botsRoot = path.join(base, "bots");
const children = new Map<string, ChildState>();
function json(res: http.ServerResponse, status: number, body: unknown): void { res.writeHead(status, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); }
function matchesToken(a: Buffer, b: string): boolean { const bb = Buffer.from(b); return a.length === bb.length && timingSafeEqual(a, bb); }
function authorized(req: http.IncomingMessage): boolean {
  const a = Buffer.from((req.headers.authorization || "").replace(/^Bearer /i, ""));
  if (matchesToken(a, config.credential)) return true;
  // 双凭证过渡：轮换后 5 分钟内旧凭证仍有效，零停机。
  if (config.previousCredential && config.credentialRotatedAt && Date.now() - config.credentialRotatedAt < 300_000) {
    return matchesToken(a, config.previousCredential);
  }
  return false;
}
async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> { let raw = ""; for await (const chunk of req) { raw += chunk; if (raw.length > 4194304) throw new Error("payload too large"); } return JSON.parse(raw || "{}") as Record<string, unknown>; }
function botDir(id: string): string { if (!/^[A-Za-z0-9._:-]+$/.test(id) || id === "." || id === "..") throw new Error("invalid botId"); return path.join(botsRoot, id); }
function pidFile(id: string): string { return path.join(botDir(id), "worker.pid"); }
function portFor(_id: string): number {
  const used = new Set([...children.values()].map((state) => state.port));
  let port = config.basePort + 1;
  while (used.has(port)) port += 1;
  if (port > 65535) throw new Error("no free bot port");
  return port;
}
function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function checkHealth(port: number, timeoutMs = 500): Promise<boolean> {
  try {
    const r = await fetch("http://127.0.0.1:" + port + "/health", { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch { return false; }
}
async function startChild(id: string, state: ChildState): Promise<void> {
  const dir = botDir(id);
  const child = spawn(process.execPath, [path.join(base, "agent-worker.mjs")], { cwd: dir, env: { ...process.env, HL_NODE_INSTANCE_ID: config.instanceId + ":" + id }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  state.process = child;
  state.pid = child.pid ?? null;
  state.status = "starting";
  if (state.pid) await writeFile(pidFile(id), String(state.pid), { mode: 0o600 }).catch(() => undefined);
  child.stdout?.on("data", (c) => void appendFile(path.join(dir, "worker.log"), c));
  child.stderr?.on("data", (c) => void appendFile(path.join(dir, "worker.log"), c));
  child.on("exit", () => {
    if (state.process !== child) return;
    state.process = null;
    state.pid = null;
    void rm(pidFile(id), { force: true }).catch(() => undefined);
    if (state.status === "stopped") return;
    state.status = "crashed"; state.lastError = "child exited";
    if (state.restarts < 5) { state.restarts += 1; setTimeout(() => { if (state.status !== "stopped") void startChild(id, state).catch(() => undefined); }, Math.min(30000, 500 * state.restarts)); }
  });
  for (let i = 0; i < 25; i += 1) {
    await new Promise((r) => setTimeout(r, 200));
    if (await checkHealth(state.port)) { state.status = "running"; state.lastError = undefined; return; }
  }
  state.status = "crashed"; state.lastError = "health check failed"; throw new Error(state.lastError);
}
/** 启动时接管上一次 node agent 留下的 Bot 子进程（detached 进程仍监听原端口）。 */
async function adoptExistingChildren(): Promise<void> {
  let entries;
  try { entries = await readdir(botsRoot, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    if (!/^[A-Za-z0-9._:-]+$/.test(id) || id === "." || id === "..") continue;
    try {
      const dir = botDir(id);
      const raw = JSON.parse(await readFile(path.join(dir, "config.json"), "utf8")) as Record<string, unknown>;
      const port = Number(raw.port);
      const workspace = typeof raw.workspace === "string" ? raw.workspace : "";
      const credential = typeof raw.credential === "string" && raw.credential ? raw.credential : config.credential;
      if (!Number.isInteger(port) || port <= 0 || !workspace.startsWith("/")) continue;
      const pidText = await readFile(pidFile(id), "utf8").catch(() => "");
      const pidValue = Number(pidText.trim());
      const pid = Number.isInteger(pidValue) && pidValue > 0 ? pidValue : null;
      const healthy = await checkHealth(port, 700);
      children.set(id, healthy
        ? { process: null, pid, port, workspace, credential, status: "running", restarts: 0 }
        : { process: null, pid, port, workspace, credential, status: "crashed", restarts: 0, lastError: "adopted child not running" });
    } catch { /* 跳过损坏的 Bot 目录 */ }
  }
}
function stopChild(id: string, state: ChildState): void {
  state.status = "stopped";
  const pid = state.pid ?? state.process?.pid ?? null;
  state.process = null;
  state.pid = null;
  if (pid) {
    try { process.kill(-pid, "SIGTERM"); } catch { try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ } }
  }
  void rm(pidFile(id), { force: true }).catch(() => undefined);
}
async function stopChildAndWait(id: string, state: ChildState): Promise<void> {
  const pid = state.pid ?? state.process?.pid ?? null;
  stopChild(id, state);
  if (!pid) return;
  for (let i = 0; i < 40; i += 1) {
    if (!isProcessAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ } }
  await new Promise((r) => setTimeout(r, 100));
}
async function ensureChild(id: string, input: Record<string, unknown>): Promise<ChildState> {
  const existing = children.get(id);
  if (!existing && config.maintenance) throw new Error("node is in maintenance mode");
  if (!existing && config.draining) throw new Error("node is draining; new bots are not accepted");
  if (!existing && children.size >= config.maxBots) throw new Error("node bot limit reached");
  const workspace = String(input.workspace ?? "");
  if (!workspace.startsWith("/")) throw new Error("workspace must be absolute POSIX path");
  // 工作区必须在允许根目录内（策略下发）；默认允许 base 之外的任意绝对路径。
  if (config.allowedRoots?.length) {
    const inside = config.allowedRoots.some((root) => {
      const rel = path.posix.relative(path.posix.resolve(root), path.posix.resolve(workspace));
      return rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel));
    });
    if (!inside) throw new Error("workspace outside allowed roots");
  }
  const port = existing?.port ?? portFor(id);
  const dir = botDir(id);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const credential =
    typeof input.credential === "string" && input.credential.trim()
      ? input.credential.trim()
      : existing?.credential ?? config.credential;
  const nextConfig = JSON.stringify({
    instanceId: config.instanceId + ":" + id,
    credential,
    port,
    bind: "127.0.0.1",
    workspace,
    ...(config.allowedRoots?.length ? { allowedRoots: config.allowedRoots } : {}),
    ...(input.systemPrompt ? { systemPrompt: String(input.systemPrompt) } : {}),
    ...(input.maxSteps ? { maxSteps: Number(input.maxSteps) } : {}),
    ...(input.maxToolCalls ? { maxToolCalls: Number(input.maxToolCalls) } : {}),
  });
  const previousConfig = await readFile(path.join(dir, "config.json"), "utf8").catch(() => null);
  const configChanged = previousConfig !== nextConfig;
  await writeFile(path.join(dir, "config.json"), nextConfig, { mode: 0o600 });
  await writeFile(path.join(dir, "template.json"), JSON.stringify(input.template ?? { id: "full", capabilities: ["tools"] }), { mode: 0o600 });
  const state: ChildState = existing ?? { process: null, pid: null, port, workspace, credential, status: "starting", restarts: 0 };
  const wasRunning = state.status === "running" || state.status === "starting";
  state.workspace = workspace; state.credential = credential; state.port = port;
  children.set(id, state);
  if (existing && wasRunning && !configChanged) {
    if (state.process) state.status = "running";
    else if (state.pid && isProcessAlive(state.pid) && await checkHealth(port, 700)) state.status = "running";
    else {
      await stopChildAndWait(id, state);
      state.restarts = 0;
      await startChild(id, state);
    }
    return state;
  }
  if (state.pid && isProcessAlive(state.pid)) await stopChildAndWait(id, state);
  else if (state.process) await stopChildAndWait(id, state);
  state.restarts = 0;
  state.lastError = undefined;
  await startChild(id, state);
  return state;
}
/** 把执行器子端点（tools/exec、exec、fs）转发到目标 Bot 子进程。 */
async function proxyExecutor(id: string, sub: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const state = children.get(id);
  if (!state || state.status !== "running") { json(res, 503, { ok: false, error: "BOT_NOT_RUNNING" }); return; }
  const body = await readBody(req);
  const r = await fetch("http://127.0.0.1:" + state.port + "/" + sub, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + (state.credential || config.credential) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Number(process.env.HL_NODE_INVOKE_TIMEOUT_MS) || 120000),
  });
  const text = await r.text();
  res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
  res.end(text);
}
await adoptExistingChildren();
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url || "/", "http://localhost").pathname;
  if (pathname === "/health" && req.method === "GET") { json(res, 200, { ok: true, instanceId: config.instanceId, version: process.env.HL_NODE_VERSION ?? "0.0.0", protocolVersion: 2, maintenance: Boolean(config.maintenance), draining: Boolean(config.draining), bots: [...children.entries()].map(([id, s]) => ({ botId: id, status: s.status, port: s.port, pid: s.pid ?? s.process?.pid ?? null, restarts: s.restarts, lastError: s.lastError })) }); return; }
  if (!authorized(req)) { json(res, 401, { ok: false, error: "unauthorized" }); return; }
  try {
    if (pathname === "/v1/config" && req.method === "PATCH") {
      const b = await readBody(req);
      if (typeof b.maintenance === "boolean") config.maintenance = b.maintenance;
      if (typeof b.draining === "boolean") config.draining = b.draining;
      if (typeof b.maxBots === "number" && b.maxBots > 0) config.maxBots = Math.min(200, Math.floor(b.maxBots));
      if (typeof b.maxMemoryMb === "number" && b.maxMemoryMb > 0) config.maxMemoryMb = Math.floor(b.maxMemoryMb);
      if (Array.isArray(b.allowedRoots) && b.allowedRoots.every((r) => typeof r === "string" && r.startsWith("/"))) config.allowedRoots = b.allowedRoots as string[];
      // 凭证轮换：新凭证替换，旧凭证保留 5 分钟过渡。
      if (typeof b.credential === "string" && b.credential && b.credential !== config.credential) {
        config.previousCredential = config.credential;
        config.credential = b.credential;
        config.credentialRotatedAt = Date.now();
      }
      await writeFile(path.join(base, "config.json"), JSON.stringify(config), { mode: 0o600 });
      json(res, 200, { ok: true, maintenance: Boolean(config.maintenance), draining: Boolean(config.draining), maxBots: config.maxBots, allowedRoots: config.allowedRoots ?? [] });
      return;
    }
    if (pathname === "/v1/state" && req.method === "GET") {
      // desired state 汇总，供控制面 reconcile 对比实际进程状态。
      json(res, 200, {
        ok: true, instanceId: config.instanceId, protocolVersion: 2,
        maintenance: Boolean(config.maintenance), draining: Boolean(config.draining),
        maxBots: config.maxBots, allowedRoots: config.allowedRoots ?? [],
        credentialRotatedAt: config.credentialRotatedAt ?? null,
        bots: [...children.entries()].map(([id, s]) => ({ botId: id, status: s.status, port: s.port, workspace: s.workspace, restarts: s.restarts, lastError: s.lastError, pid: s.pid ?? s.process?.pid ?? null })),
      });
      return;
    }
    const m = pathname.match(/^\/v1\/bots\/([A-Za-z0-9._:-]+)(?:\/(ensure|start|stop|restart|remove|health|logs|tools\/exec|exec|fs))?$/);
    if (m) {
      const id = m[1]; const action = m[2] ?? "health"; const state = children.get(id);
      if (action === "ensure") { const next = await ensureChild(id, await readBody(req)); json(res, 200, { ok: true, botId: id, status: next.status, port: next.port }); return; }
      if (action === "start") {
        if (!state) { json(res, 404, { ok: false, error: "BOT_NOT_FOUND" }); return; }
        if (state.status === "running" && await checkHealth(state.port, 500)) { json(res, 200, { ok: true, status: "running" }); return; }
        if (state.pid && isProcessAlive(state.pid)) await stopChildAndWait(id, state);
        state.restarts = 0;
        await startChild(id, state);
        json(res, 200, { ok: true, status: state.status }); return;
      }
      if (action === "stop" || action === "remove") {
        if (state) await stopChildAndWait(id, state);
        if (action === "remove") { children.delete(id); await rm(botDir(id), { recursive: true, force: true }).catch(() => undefined); }
        json(res, 200, { ok: true }); return;
      }
      if (action === "restart") {
        if (!state) { json(res, 404, { ok: false, error: "BOT_NOT_FOUND" }); return; }
        await stopChildAndWait(id, state);
        state.restarts = 0;
        await startChild(id, state);
        json(res, 200, { ok: true, status: state.status }); return;
      }
      if (action === "tools/exec" || action === "exec" || action === "fs") { await proxyExecutor(id, action, req, res); return; }
      if (action === "logs") { const text = await readFile(path.join(botDir(id), "worker.log"), "utf8").catch(() => ""); json(res, 200, { ok: true, tail: text.slice(-65536) }); return; }
      json(res, 200, { ok: true, botId: id, status: state?.status ?? "unknown", port: state?.port, restarts: state?.restarts, lastError: state?.lastError }); return;
    }
  } catch (error) { json(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) }); return; }
  json(res, 404, { ok: false, error: "not found" });
});
server.listen(config.port, config.bind ?? "127.0.0.1", () => console.log("node agent listening on " + config.port));
// 重启 / 升级 node agent 时不杀已拉起的 Bot 子进程：它们以独立进程组 detached 运行，
// 新 agent 启动时通过 adoptExistingChildren 重新发现并接管。
process.on("SIGTERM", () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); });
process.on("SIGINT", () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500).unref(); });
