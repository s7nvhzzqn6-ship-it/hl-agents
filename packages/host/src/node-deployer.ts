/**
 * SSH 部署通道（M4）：把节点 worker 下发到远端机器并启动。
 * 依赖注入（resolve/exec/fs）以便单元测试用 fake 覆盖，不依赖真实 SSH。
 * 部署形态：远端 HTTP 服务监听指定端口，控制面/调用方通过 服务器IP:端口 直接访问。
 */
import type { ResolvedRemoteConnection, WorkspaceFs } from "@hl/harness";
import { REMOTE_AGENT_WORKER_CODE } from "./remote-agent-worker-bundle.ts";

/** 部署模板快照：worker 写入 template.json，/health 声明，/invoke 按 tools 门禁 */
export interface DeployTemplateSnapshot {
  id: string;
  name: string;
  capabilities: string[];
}

export interface DeployTarget {
  botId: string;
  connectionId: string;
  instanceId: string;
  /** 远端 worker 监听端口 */
  port: number;
  credential: string;
  template?: DeployTemplateSnapshot;
  /** 远端 Agent 的会话参数（模型配置不写盘，每次 /invoke 由控制面传入） */
  agentConfig?: {
    workspace: string; systemPrompt?: string; maxSteps?: number; maxToolCalls?: number;
  };
}

export interface DeployResult {
  ok: boolean;
  botId: string;
  instanceId: string;
  remoteHome: string;
  /** 远端主机地址（来自 SSH 连接配置） */
  remoteHost: string;
  /** 部署后可直接访问的 HTTP 地址 */
  endpoint: string;
  started: boolean;
  error?: string;
}

export interface NodeDeployerDeps {
  resolve: (connectionId: string) => Promise<ResolvedRemoteConnection | undefined>;
  exec: (config: ResolvedRemoteConnection, command: string, cwd?: string) => Promise<{ code: number | null; stdout: string; stderr: string }>;
  fs: (config: ResolvedRemoteConnection) => WorkspaceFs;
  home: (config: ResolvedRemoteConnection) => Promise<string>;
}

const NODE_HOME = ".hl/node";
export const DEFAULT_NODE_PORT = 18789;

/**
 * 下发到远端的自包含 HTTP worker（Node 18+）：
 * - GET /health  健康检查（无需认证）
 * - POST /invoke 认证后执行命令，返回 stdout/stderr
 * 调用方直接用 服务器IP:配置端口 访问，不需要控制面地址、frp 或反向隧道。
 */
const NODE_WORKER_SCRIPT = [
  "import http from \"node:http\";",
  "import { exec } from \"node:child_process\";",
  "import { readFileSync } from \"node:fs\";",
  "const instanceId = process.env.HL_NODE_INSTANCE_ID || \"\";",
  "const credential = process.env.HL_NODE_CREDENTIAL || \"\";",
  "const port = Number(process.env.HL_NODE_PORT || 18789);",
  "if (!instanceId || !credential) {",
  "  console.error(\"missing HL_NODE_INSTANCE_ID or HL_NODE_CREDENTIAL\");",
  "  process.exit(1);",
  "}",
  "let template = null;",
  "try { template = JSON.parse(readFileSync(new URL(\"./template.json\", import.meta.url), \"utf8\")); } catch { template = null; }",
  "const caps = { version: 1, capabilities: Array.isArray(template && template.capabilities) ? template.capabilities : [] };",
  "const toolsEnabled = caps.capabilities.includes(\"tools\");",
  "const base = process.cwd();",
  "function json(res, status, body) {",
  "  res.writeHead(status, { \"content-type\": \"application/json; charset=utf-8\" });",
  "  res.end(JSON.stringify(body));",
  "}",
  "const server = http.createServer((req, res) => {",
  "  const path = (req.url || \"\").split(\"?\")[0];",
  "  if (path === \"/health\" && req.method === \"GET\") {",
  "    json(res, 200, { ok: true, instanceId, template: template ? { id: template.id, name: template.name, capabilities: caps.capabilities } : null, capabilities: caps });",
  "    return;",
  "  }",
  "  if (path === \"/invoke\" && req.method === \"POST\") {",
  "    if (!toolsEnabled) { json(res, 403, { ok: false, error: \"CAPABILITY_DISABLED\", message: \"当前部署模板未启用工具能力\" }); return; }",
  "    const url = new URL(req.url || \"/\", \"http://localhost\");",
  "    const token = (req.headers.authorization || \"\").replace(/^Bearer /i, \"\") || url.searchParams.get(\"token\") || \"\";",
  "    if (token !== credential) {",
  "      json(res, 401, { ok: false, error: \"unauthorized\" });",
  "      return;",
  "    }",
  "    let raw = \"\";",
  "    req.on(\"data\", (chunk) => { raw += chunk; if (raw.length > 1024 * 1024) req.destroy(); });",
  "    req.on(\"end\", () => {",
  "      let input;",
  "      try { input = JSON.parse(raw || \"{}\"); } catch { json(res, 400, { ok: false, error: \"invalid json\" }); return; }",
  "      const command = typeof input.command === \"string\" ? input.command : \"\";",
  "      if (!command) { json(res, 422, { ok: false, error: \"command required\" }); return; }",
  "      exec(command, { cwd: base, timeout: input.timeoutMs && input.timeoutMs > 0 ? Math.min(input.timeoutMs, 600000) : 120000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {",
  "        json(res, err ? 500 : 200, { ok: !err, stdout, stderr, code: err ? (err.code ?? 1) : 0, error: err ? err.message : undefined });",
  "      });",
  "    });",
  "    return;",
  "  }",
  "  json(res, 404, { ok: false, error: \"not found\" });",
  "});",
  "server.on(\"error\", (e) => { console.error(\"listen failed: \" + e.message); process.exit(1); });",
  "server.listen(port, \"0.0.0.0\", () => console.log(\"node listening on \" + port + \" (\" + instanceId + \")\"));",
  "process.on(\"SIGTERM\", () => server.close(() => process.exit(0)));",
  "process.on(\"SIGINT\", () => server.close(() => process.exit(0)));",
  "",
].join("\n");

export class NodeDeployer {
  private readonly deps: NodeDeployerDeps;
  constructor(deps: NodeDeployerDeps) { this.deps = deps; }

  async deploy(target: DeployTarget): Promise<DeployResult> {
    const config = await this.deps.resolve(target.connectionId);
    if (!config) {
      return { ok: false, botId: target.botId, instanceId: target.instanceId, remoteHome: "", remoteHost: "", endpoint: "", started: false, error: "connection not found" };
    }
    try {
      const home = await this.deps.home(config);
      const base = home.replace(/\/$/, "") + "/" + NODE_HOME;
      const fs = this.deps.fs(config);
      await fs.mkdir(base, { recursive: true, mode: 0o700 });
      await fs.writeFile(base + "/node-credential", target.credential, { mode: 0o600 });
      await fs.writeFile(base + "/instance-id", target.instanceId, { mode: 0o600 });
      const useAgent = Boolean(target.agentConfig);
      if (useAgent) {
        await fs.writeFile(base + "/agent-worker.mjs", REMOTE_AGENT_WORKER_CODE, { mode: 0o600 });
        await fs.writeFile(base + "/config.json", JSON.stringify({
          instanceId: target.instanceId,
          credential: target.credential,
          port: target.port,
          workspace: target.agentConfig!.workspace,
          ...(target.agentConfig!.systemPrompt ? { systemPrompt: target.agentConfig!.systemPrompt } : {}),
          ...(target.agentConfig!.maxSteps ? { maxSteps: target.agentConfig!.maxSteps } : {}),
          ...(target.agentConfig!.maxToolCalls ? { maxToolCalls: target.agentConfig!.maxToolCalls } : {}),
        }), { mode: 0o600 });
      } else {
        await fs.writeFile(base + "/node-worker.mjs", NODE_WORKER_SCRIPT, { mode: 0o600 });
      }
      await fs.writeFile(base + "/template.json", JSON.stringify({
        id: target.template?.id ?? "full",
        name: target.template?.name ?? "全功能",
        capabilities: target.template?.capabilities ?? ["tools", "skills", "mcp", "connectors", "codeAgent", "computer", "remoteHost", "learning"],
      }), { mode: 0o600 });
      await fs.writeFile(base + "/launch.sh", this.launchScript(base, target), { mode: 0o700 });
      const probe = await this.deps.exec(config, "node --version");
      if (probe.code !== 0) {
        return { ok: false, botId: target.botId, instanceId: target.instanceId, remoteHome: base, remoteHost: config.host, endpoint: "", started: false, error: "node runtime missing: " + probe.stderr };
      }
      const start = await this.deps.exec(config, "bash " + base + "/launch.sh", base);
      const hostForUrl = config.host.includes(":") && !config.host.startsWith("[") ? "[" + config.host + "]" : config.host;
      const endpoint = "http://" + hostForUrl + ":" + target.port;
      return { ok: start.code === 0, botId: target.botId, instanceId: target.instanceId, remoteHome: base, remoteHost: config.host, endpoint, started: start.code === 0, error: start.code === 0 ? undefined : start.stderr };
    } catch (e) {
      return { ok: false, botId: target.botId, instanceId: target.instanceId, remoteHome: "", remoteHost: config.host, endpoint: "", started: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private launchScript(base: string, target: DeployTarget): string {
    return [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "BASE=" + JSON.stringify(base),
      "cd \"$BASE\"",
      "export HL_NODE_INSTANCE_ID=\"$(cat \"$BASE/instance-id\")\"",
      "export HL_NODE_CREDENTIAL=\"$(cat \"$BASE/node-credential\")\"",
      "export HL_NODE_PORT=" + String(target.port),
      "if [ -f worker.pid ]; then",
      "  OLD_PID=\"$(cat worker.pid)\"",
      "  kill \"$OLD_PID\" 2>/dev/null || true",
      "  for _ in 1 2 3 4 5 6; do",
      "    kill -0 \"$OLD_PID\" 2>/dev/null || break",
      "    sleep 0.2",
      "  done",
      "fi",
      "WORKER=" + JSON.stringify(target.agentConfig ? "agent-worker.mjs" : "node-worker.mjs"),
      "nohup node \"$BASE/$WORKER\" > \"$BASE/worker.log\" 2>&1 &",
      "echo $! > \"$BASE/worker.pid\"",
      "sleep 1",
      "if ! kill -0 \"$(cat worker.pid)\" 2>/dev/null; then echo 'worker failed to start' >&2; cat \"$BASE/worker.log\" >&2; exit 1; fi",
      "echo started",
      "",
    ].join("\n");
  }
}
