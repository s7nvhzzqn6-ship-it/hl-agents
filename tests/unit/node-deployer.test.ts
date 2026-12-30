import { test } from "vitest";
import assert from "node:assert/strict";
import { NodeDeployer, type NodeDeployerDeps } from "../../packages/host/src/node-deployer.ts";
import { REMOTE_AGENT_WORKER_CODE } from "../../packages/host/src/remote-agent-worker-bundle.ts";
import type { WorkspaceFs } from "@hl/harness";

function fakeFs(writes: Array<{ path: string; data: string; mode?: number }>) {
  return {
    mkdir: async () => {},
    writeFile: async (p: string, data: string | Buffer, opts?: { mode?: number }) => {
      writes.push({ path: p, data: String(data), mode: opts?.mode });
    },
  } as unknown as WorkspaceFs;
}

function deps(overrides: Partial<NodeDeployerDeps> = {}, writes: Array<{ path: string; data: string; mode?: number }> = []): NodeDeployerDeps {
  return {
    resolve: async () => ({ id: "c1", host: "1.2.3.4", port: 22, user: "root", auth: "password" as const }),
    exec: async (_c, cmd) => cmd === "node --version" ? { code: 0, stdout: "v20", stderr: "" } : { code: 0, stdout: "started", stderr: "" },
    fs: () => fakeFs(writes),
    home: async () => "/home/root",
    ...overrides,
  };
}

test("SSH 部署：下发凭证/实例身份/HTTP worker 并启动", async () => {
  const writes: Array<{ path: string; data: string; mode?: number }> = [];
  const execs: string[] = [];
  const d = deps({ exec: async (_c, cmd) => { execs.push(cmd); return { code: 0, stdout: "ok", stderr: "" }; } }, writes);
  const deployer = new NodeDeployer(d);
  const result = await deployer.deploy({ botId: "b1", connectionId: "c1", instanceId: "node-1", port: 18789, credential: "secret-token" });
  assert.equal(result.ok, true);
  assert.equal(result.started, true);
  assert.equal(result.remoteHome, "/home/root/.hl/node");
  assert.equal(result.remoteHost, "1.2.3.4");
  assert.equal(result.endpoint, "http://1.2.3.4:18789");
  const cred = writes.find((w) => w.path.endsWith("node-credential"));
  assert.equal(cred?.data, "secret-token");
  assert.equal(cred?.mode, 0o600);
  const nodeAgent = writes.find((w) => w.path.endsWith("node-agent.mjs"));
  assert.ok(nodeAgent?.data.includes("/health"));
  assert.ok(nodeAgent?.data.includes("/v1/"));
  assert.ok(nodeAgent?.data.includes("server.listen"));
  assert.equal(nodeAgent?.mode, 0o600);
  const worker = writes.find((w) => w.path.endsWith("agent-worker.mjs"));
  assert.ok(worker?.data.includes("/tools/exec"));
  const cfg = writes.find((w) => w.path.endsWith("config.json"));
  assert.ok(cfg?.data.includes("\"basePort\":18789"));
  assert.ok(cfg?.data.includes("\"bind\":\"127.0.0.1\""));
  const launch = writes.find((w) => w.path.endsWith("launch.sh"));
  assert.ok(launch?.data.includes("HL_NODE_PORT=18789"));
  assert.ok(launch?.data.includes("node-agent.mjs"));
  assert.ok(launch?.data.includes("OLD_PID"));
  assert.ok(!launch?.data.includes("HL_CONTROL_URL"));
  assert.ok(execs.some((e) => e.includes("node --version")));
  assert.ok(execs.some((e) => e.includes("launch.sh")));
});

test("远端执行器：内联产物只含工具/FS RPC，不含模型运行时", () => {
  assert.ok(!REMOTE_AGENT_WORKER_CODE.includes("AgentRuntime"), "执行器不应内置 AgentRuntime");
  assert.ok(!REMOTE_AGENT_WORKER_CODE.includes("createProvider"), "执行器不应内置模型 Provider");
  assert.ok(!REMOTE_AGENT_WORKER_CODE.includes("/invoke"), "旧的 /invoke 模型调用端点应移除");
  assert.ok(REMOTE_AGENT_WORKER_CODE.includes("/tools/exec"));
  assert.ok(REMOTE_AGENT_WORKER_CODE.includes("/exec"));
  assert.ok(REMOTE_AGENT_WORKER_CODE.includes("/fs"));
  for (const tool of ["bash", "read", "write", "edit", "list"]) {
    assert.ok(REMOTE_AGENT_WORKER_CODE.includes(tool), "执行器应支持工具: " + tool);
  }
  assert.ok(REMOTE_AGENT_WORKER_CODE.length > 10_000);
});

test("SSH 部署：Agent 模式写入 agent-worker.mjs 与 config.json", async () => {
  const writes: Array<{ path: string; data: string; mode?: number }> = [];
  const d = deps({}, writes);
  const result = await new NodeDeployer(d).deploy({
    botId: "b1", connectionId: "c1", instanceId: "node-agent", port: 18789, credential: "t",
    agentConfig: { workspace: "" },
  });
  assert.equal(result.ok, true);
  const agent = writes.find((w) => w.path.endsWith("agent-worker.mjs"));
  assert.ok(agent?.data.includes("/tools/exec"));
  const cfg = writes.find((w) => w.path.endsWith("config.json"));
  assert.ok(cfg?.data.includes("instanceId"));
  assert.ok(!cfg?.data.includes("apiKey"), "模型配置不应写盘");
  assert.equal(cfg?.mode, 0o600);
});

test("SSH 部署：连接不存在时失败", async () => {
  const d = deps({ resolve: async () => undefined });
  const result = await new NodeDeployer(d).deploy({ botId: "b1", connectionId: "missing", instanceId: "n", port: 18789, credential: "t" });
  assert.equal(result.ok, false);
  assert.equal(result.error, "connection not found");
});

test("SSH 部署：远端缺 Node 运行时时失败", async () => {
  const d = deps({ exec: async (_c, cmd) => cmd === "node --version" ? { code: 127, stdout: "", stderr: "not found" } : { code: 0, stdout: "", stderr: "" } });
  const result = await new NodeDeployer(d).deploy({ botId: "b1", connectionId: "c1", instanceId: "n", port: 18789, credential: "t" });
  assert.equal(result.ok, false);
  assert.ok(result.error?.includes("node runtime missing"));
  assert.equal(result.started, false);
});
