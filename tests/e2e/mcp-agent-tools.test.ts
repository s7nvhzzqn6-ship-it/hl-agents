import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";

const fixture = path.resolve("tests/fixtures/mcp-echo-server.mjs");

function systemOf(request: CompletionRequest): string {
  return request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
}

function toolNames(request: CompletionRequest): string[] {
  return request.tools.map((tool) => tool.name);
}

class McpInstallProvider implements Provider {
  readonly id = "mcp-install-script";
  /** 每轮请求的工具名，供断言管理工具与安装后的 MCP 工具可见性 */
  readonly toolSnapshots: string[][] = [];
  private installedRequested = false;
  private echoRequested = false;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = systemOf(request);
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (!system.includes("## 主助手职责")) {
      yield { type: "text", delta: "ok" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const names = toolNames(request);
    this.toolSnapshots.push(names);
    if (!this.installedRequested) {
      this.installedRequested = true;
      yield {
        type: "tool_call",
        call: {
          id: "call_mcp_save",
          name: "mcp_save",
          arguments: JSON.stringify({
            name: "echoagent",
            transport: "stdio",
            command: process.execPath,
            args: [fixture],
            timeoutMs: 5_000,
            confirm: true,
            enabled: true,
          }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    if (!names.includes("mcp.echoagent.echo")) {
      // 当前任务仍绑定旧 runtime，新 MCP 工具下一轮对话才出现；此时直接结束本轮。
      yield { type: "text", delta: "已安装 echoagent MCP。" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (!this.echoRequested) {
      this.echoRequested = true;
      yield {
        type: "tool_call",
        call: {
          id: "call_mcp_echo",
          name: "mcp.echoagent.echo",
          arguments: JSON.stringify({ text: "ping" }),
        },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    const toolResult = request.messages.find(
      (message) => message.role === "tool" && message.content.includes("ping"),
    );
    yield {
      type: "text",
      delta: toolResult ? "MCP 工具返回 ping。" : "MCP 工具没有返回结果。",
    };
    yield { type: "done", stopReason: "end" };
  }
}

async function waitForTurnCount(
  server: RunningWebServer,
  headers: Record<string, string>,
  count: number,
): Promise<{ turns: Array<Record<string, any>> }> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await fetch(server.url + "/api/bots/main/conversation", { headers });
    const snapshot = (await response.json()) as { turns: Array<Record<string, any>> };
    const last = snapshot.turns[snapshot.turns.length - 1];
    if (snapshot.turns.length >= count && last && last.status !== "running") {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return snapshot;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("turn did not finish");
}

async function sendTurn(
  server: RunningWebServer,
  headers: Record<string, string>,
  input: string,
  clientTurnId: string,
): Promise<void> {
  const response = await fetch(server.url + "/api/bots/main/turns", {
    method: "POST",
    headers,
    body: JSON.stringify({ input, clientTurnId }),
  });
  assert.equal(response.status, 202);
}

test("web mcp: agent 通过管理工具安装 MCP，当前轮不阻塞保存且下一轮工具生效", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-agent-"));
  const dataDir = path.join(dir, "web");
  const workspace = path.join(dir, "workspace");
  const provider = new McpInstallProvider();
  const server = await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace,
      maxSteps: 12,
      maxToolCalls: 12,
      maxContextChars: 200_000,
      configPath: null,
      mcp: { servers: [] },
    },
    provider,
    allowBash: false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
    port: 0,
  });
  try {
    const headers = { "content-type": "application/json", cookie: "" };
    await sendTurn(server, headers, "请安装 echoagent 这个 MCP", "ct-mcp-install");
    const first = await waitForTurnCount(server, headers, 1);
    const installTurn = first.turns[0]!;
    assert.equal(installTurn.status, "done");
    assert.equal(installTurn.rounds, 2, "安装轮应有两次 AI 请求：调用 mcp_save + 总结");
    assert.equal(installTurn.tools.length, 1, "整个安装只调用一次 mcp_save，不应再用 bash 查配置/日志");
    assert.equal(installTurn.tools[0]?.name, "mcp_save");
    assert.equal(installTurn.tools[0]?.round, 1, "mcp_save 属于第 1 轮");
    assert.equal(installTurn.tools[0]?.state, "done");
    assert.equal(provider.toolSnapshots[0]?.includes("mcp_save"), true);
    assert.equal(provider.toolSnapshots[0]?.includes("mcp_list"), true);
    assert.equal(provider.toolSnapshots[0]?.includes("mcp_test"), true);
    assert.equal(provider.toolSnapshots[0]?.includes("mcp_control"), true);
    assert.equal(
      provider.toolSnapshots[1]?.includes("mcp.echoagent.echo"),
      false,
      "当前 Turn 的 runtime 不中途替换，新工具下一轮才出现",
    );

    const servers = (await (
      await fetch(server.url + "/api/mcp", { headers })
    ).json()) as {
      servers: Array<{ name: string; enabled: boolean; state: string; tools: Array<{ name: string }> }>;
    };
    const echo = servers.servers.find((entry) => entry.name === "echoagent");
    assert.ok(echo, "MCP 配置应写入 web 配置");
    assert.equal(echo?.enabled, true);
    assert.equal(echo?.state, "connected");
    assert.ok(echo?.tools.some((tool) => tool.name === "mcp.echoagent.echo"));

    // 下一轮对话：runtime 已在上一轮结束后重建，MCP 工具应可见且可调用
    await sendTurn(server, headers, "用刚安装的 MCP 试一下 echo", "ct-mcp-use");
    const second = await waitForTurnCount(server, headers, 2);
    const useTurn = second.turns[1]!;
    assert.ok(
      provider.toolSnapshots.some((names) => names.includes("mcp.echoagent.echo")),
      "下一轮请求应看到新 MCP 工具",
    );
    assert.equal(useTurn.tools[0]?.name, "mcp.echoagent.echo");
    assert.equal(useTurn.tools[0]?.round, 1);
    assert.equal(useTurn.tools[0]?.state, "done");
    assert.match(useTurn.tools[0]?.preview ?? "", /ping/);
    assert.equal(useTurn.rounds, 2);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
