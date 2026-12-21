/**
 * SSH 部署通道（M4）：把节点 worker 下发到远端机器并启动。
 * 依赖注入（resolve/exec/fs）以便单元测试用 fake 覆盖，不依赖真实 SSH。
 * 部署形态：源码 + Node 运行时；下发启动脚本 + 首启配置（instance-id / node-credential 0600）。
 */
import type { ResolvedRemoteConnection, WorkspaceFs } from "@hl/harness";

export interface DeployTarget {
  botId: string;
  connectionId: string;
  instanceId: string;
  controlUrl: string;
  credential: string;
}

export interface DeployResult {
  ok: boolean;
  botId: string;
  instanceId: string;
  remoteHome: string;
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

export class NodeDeployer {
  private readonly deps: NodeDeployerDeps;
  constructor(deps: NodeDeployerDeps) { this.deps = deps; }

  async deploy(target: DeployTarget): Promise<DeployResult> {
    const config = await this.deps.resolve(target.connectionId);
    if (!config) {
      return { ok: false, botId: target.botId, instanceId: target.instanceId, remoteHome: "", started: false, error: "connection not found" };
    }
    try {
      const home = await this.deps.home(config);
      const base = home.replace(/\/$/, "") + "/" + NODE_HOME;
      const fs = this.deps.fs(config);
      await fs.mkdir(base, { recursive: true, mode: 0o700 });
      await fs.writeFile(base + "/node-credential", target.credential, { mode: 0o600 });
      await fs.writeFile(base + "/instance-id", target.instanceId, { mode: 0o600 });
      await fs.writeFile(base + "/launch.sh", this.launchScript(base, target), { mode: 0o700 });
      const probe = await this.deps.exec(config, "node --version");
      if (probe.code !== 0) {
        return { ok: false, botId: target.botId, instanceId: target.instanceId, remoteHome: base, started: false, error: "node runtime missing: " + probe.stderr };
      }
      const start = await this.deps.exec(config, "bash " + base + "/launch.sh", base);
      return { ok: start.code === 0, botId: target.botId, instanceId: target.instanceId, remoteHome: base, started: start.code === 0, error: start.code === 0 ? undefined : start.stderr };
    } catch (e) {
      return { ok: false, botId: target.botId, instanceId: target.instanceId, remoteHome: "", started: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private launchScript(base: string, target: DeployTarget): string {
    return [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "cd " + base,
      "CREDENTIAL=$(cat " + base + "/node-credential)",
      "INSTANCE_ID=$(cat " + base + "/instance-id)",
      "export HL_NODE_CREDENTIAL=$CREDENTIAL",
      "export HL_NODE_INSTANCE_ID=$INSTANCE_ID",
      "export HL_CONTROL_URL=" + JSON.stringify(target.controlUrl),
      "if [ -f worker.pid ]; then kill $(cat worker.pid) 2>/dev/null || true; fi",
      "nohup node artifacts/node-worker.mjs > worker.log 2>&1 &",
      "echo $! > worker.pid",
      "echo started",
      "",
    ].join("\n");
  }
}