import test from "node:test";
import assert from "node:assert/strict";
import { collectCapabilities, aggregateCapabilities } from "../../packages/host/src/manager/capabilities.ts";
import type { CapabilityInputs } from "../../packages/host/src/manager/capabilities.ts";
import type { Tool, ToolContext } from "@hl/agent-core";

function tool(name: string): Tool {
  return {
    name, description: name, inputSchema: { type: "object" }, risk: "read", idempotent: true,
    run: async () => ({ ok: true, content: name }),
  };
}

// 用最小 SkillRegistry / ConnectorPackageDefinition 形状构造输入
function inputs(overrides: Partial<CapabilityInputs> = {}): CapabilityInputs {
  const registry = {
    menuText: (ids: string[]) => "技能：" + ids.join(","),
  } as unknown as CapabilityInputs["skillRegistry"];
  return {
    botId: "main",
    codeOnly: false,
    mcpTools: [tool("mcp_a")],
    skillRegistry: registry,
    effectiveSkills: ["s1"],
    skillAuthor: undefined as unknown as CapabilityInputs["skillAuthor"],
    connectorPackages: [
      { id: "c1", name: "C1", kind: "notify", tools: [{ name: "conn_a", description: "x", inputSchema: {}, risk: "read", idempotent: true }] },
    ] as unknown as CapabilityInputs["connectorPackages"],
    connectorCall: async () => ({ ok: true, content: "" }),
    enabledConnectors: undefined,
    pluginTools: [tool("plug_a")],
    pluginPrompt: "插件提示",
    ...overrides,
  };
}

test("collectCapabilities: 三套能力按正确通道分类", () => {
  const caps = collectCapabilities(inputs());
  assert.equal(caps.length, 4, "mcp/skills/connectors/plugin 四个贡献");
  const mcp = caps.find((c) => c.id === "mcp")!;
  const skills = caps.find((c) => c.id === "skills")!;
  const connectors = caps.find((c) => c.id === "connectors")!;
  const plugin = caps.find((c) => c.id === "plugin")!;
  assert.deepEqual(mcp.tools.extra?.map((t) => t.name), ["mcp_a"]);
  assert.deepEqual(skills.tools.skill?.map((t) => t.name), ["skill_load", "skill_search"]);
  assert.deepEqual(connectors.tools.connector?.map((t) => t.name), ["conn_a"]);
  assert.deepEqual(plugin.tools.extra?.map((t) => t.name), ["plug_a"]);
});

test("collectCapabilities: codeOnly 模式不贡献任何能力", () => {
  assert.equal(collectCapabilities(inputs({ codeOnly: true })).length, 0);
});

test("collectCapabilities: enabledConnectors 过滤 connector 工具与提示词", () => {
  const caps = collectCapabilities(inputs({ enabledConnectors: [] }));
  const connectors = caps.find((c) => c.id === "connectors")!;
  assert.deepEqual(connectors.tools.connector, []);
  assert.equal(connectors.promptSection, "");
});

test("aggregateCapabilities: 按通道合并工具", () => {
  const aggregated = aggregateCapabilities(collectCapabilities(inputs()));
  assert.deepEqual(aggregated.extra.map((t) => t.name), ["mcp_a", "plug_a"]);
  assert.deepEqual(aggregated.skill.map((t) => t.name), ["skill_load", "skill_search"]);
  assert.deepEqual(aggregated.connector.map((t) => t.name), ["conn_a"]);
});

test("collectCapabilities: 指纹随启用集变化", () => {
  const a = collectCapabilities(inputs({ effectiveSkills: ["s1"] }));
  const b = collectCapabilities(inputs({ effectiveSkills: ["s1", "s2"] }));
  assert.notEqual(
    a.find((c) => c.id === "skills")!.fingerprint,
    b.find((c) => c.id === "skills")!.fingerprint,
  );
});

test("collectCapabilities: enabledConnectors 为 null 时不过滤连接器", () => {
  const caps = collectCapabilities(inputs({ enabledConnectors: null }));
  const connectors = caps.find((c) => c.id === "connectors")!;
  assert.deepEqual(connectors.tools.connector?.map((t) => t.name), ["conn_a"]);
});