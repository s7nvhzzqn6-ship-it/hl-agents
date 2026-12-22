/**
 * SSH 部署通道（M4）：把节点 worker 下发到远端机器并启动。
 * 依赖注入（resolve/exec/fs）以便单元测试用 fake 覆盖，不依赖真实 SSH。
 * 部署形态：远端 HTTP 服务监听指定端口，控制面/调用方通过 服务器IP:端口 直接访问。
 */
import type { ResolvedRemoteConnection, WorkspaceFs } from "@hl/harness";
import { REMOTE_AGENT_WORKER_CODE } from "./remote-agent-worker-bundle.ts";
import { REMOTE_NODE_AGENT_CODE } from "./remote-node-agent-bundle.ts";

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
  /** 同一节点可承载的 Bot 子进程上限 */
  maxBots?: number;
  /** 节点归属租户（禁止跨租户共享节点） */
  ownerUserId?: string;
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
      // 节点 agent 常驻，按 Bot 拉起独立子进程；每个子进程使用同一份 worker bundle。
      await fs.mkdir(base + "/bots", { recursive: true, mode: 0o700 });
      await fs.writeFile(base + "/agent-worker.mjs", REMOTE_AGENT_WORKER_CODE, { mode: 0o600 });
      await fs.writeFile(base + "/node-agent.mjs", REMOTE_NODE_AGENT_CODE, { mode: 0o600 });
      await fs.writeFile(base + "/config.json", JSON.stringify({
        instanceId: target.instanceId,
        credential: target.credential,
        port: target.port,
        bind: "127.0.0.1",
        basePort: target.port,
        maxBots: target.maxBots ?? 20,
      }), { mode: 0o600 });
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
      "WORKER=node-agent.mjs",
      "nohup node \"$BASE/$WORKER\" > \"$BASE/worker.log\" 2>&1 &",
      "echo $! > \"$BASE/worker.pid\"",
      "sleep 1",
      "if ! kill -0 \"$(cat worker.pid)\" 2>/dev/null; then echo 'worker failed to start' >&2; cat \"$BASE/worker.log\" >&2; exit 1; fi",
      "echo started",
      "",
    ].join("\n");
  }
}
