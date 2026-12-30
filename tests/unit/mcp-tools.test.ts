import { test } from "vitest";
import assert from "node:assert/strict";
import {
  MCP_MANAGEMENT_TOOL_NAMES,
  mcpTools,
  sanitizeMcpToolText,
} from "../../packages/host/src/manager/tools/mcp-tools.ts";

function view(overrides: Record<string, unknown> = {}) {
  return {
    name: "didi",
    transport: "http" as const,
    source: "web" as const,
    enabled: true,
    overridden: false,
    state: "connected" as const,
    tools: [
      { name: "mcp.didi.ride", rawName: "ride", risk: "write" as const },
    ],
    toolCount: 1,
    enabledBots: 1,
    envKeys: [],
    headerKeys: ["Authorization"],
    url: "https://mcp.example.test/mcp-servers?key=super-secret",
    lastError: "connect failed for https://mcp.example.test/mcp-servers?key=super-secret&x=1",
    ...overrides,
  };
}

test("mcp tools: 敏感查询参数不会回显到模型", () => {
  assert.equal(
    sanitizeMcpToolText("https://x.test/mcp?key=secret&token=tok&normal=1"),
    "https://x.test/mcp?key=***&token=***&normal=1",
  );
});

test("mcp tools: 工具列表与 mcp_save 调用参数", async () => {
  const saves: Array<{ input: Record<string, unknown>; options: unknown }> = [];
  const ctx = {
    mcpView: async () => [view()],
    mcpTest: async () => ({
      ok: false,
      tools: [],
      error: "failed https://x.test/mcp?key=abc",
    }),
    mcpAgentSave: async (input: Record<string, unknown>, options?: unknown) => {
      saves.push({ input, options });
      return { servers: [view()], name: "didi", enabled: true, applied: true };
    },
    mcpAgentAction: async () => ({
      servers: [view()],
      action: "enable",
      name: "didi",
      applied: true,
    }),
  };
  const tools = mcpTools.buildMcpTools.call(ctx, "main");
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...MCP_MANAGEMENT_TOOL_NAMES],
  );
  const list = tools.find((tool) => tool.name === "mcp_list")!;
  const listResult = await list.run({}, {} as never);
  assert.equal(listResult.ok, true);
  assert.equal(listResult.content.includes("super-secret"), false);
  assert.match(listResult.content, /mcp\.didi\.ride/);

  const save = tools.find((tool) => tool.name === "mcp_save")!;
  const saveResult = await save.run(
    {
      name: "didi",
      transport: "http",
      url: "https://mcp.example.test/mcp-servers?key=super-secret",
      enabled: true,
    },
    {} as never,
  );
  assert.equal(saveResult.ok, true);
  assert.equal(saveResult.content.includes("super-secret"), false);
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0]?.options, { enabled: true, confirm: false });
  assert.equal(saves[0]?.input.url, "https://mcp.example.test/mcp-servers?key=super-secret");

  const testTool = tools.find((tool) => tool.name === "mcp_test")!;
  const testResult = await testTool.run(
    { name: "didi", transport: "http", url: "https://x.test/mcp?key=abc" },
    {} as never,
  );
  assert.equal(testResult.ok, false);
  assert.equal(testResult.content.includes("?key=abc"), false);
  assert.match(testResult.content, /\?key=\*\*\*/);
});
