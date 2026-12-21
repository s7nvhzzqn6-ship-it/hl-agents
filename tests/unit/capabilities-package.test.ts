import assert from "node:assert/strict";
import { test } from "node:test";
import { collectCapabilities, aggregateCapabilities, hostEventForChange } from "@hl/capabilities";
import type { CapabilityInputs } from "@hl/capabilities";

test("capabilities: 空贡献聚合出三条空通道", () => {
  const tools = aggregateCapabilities([]);
  assert.deepEqual(tools, { extra: [], skill: [], connector: [] });
});

test("capabilities: codeOnly 模式跳过所有能力", () => {
  const input = { codeOnly: true } as CapabilityInputs;
  assert.deepEqual(collectCapabilities(input), []);
});

test("capabilities: 能力变更映射为稳定的 HostEvent", () => {
  assert.deepEqual(hostEventForChange({ kind: "mcp", action: "installed" }), { type: "mcp.changed", action: "created" });
  assert.deepEqual(hostEventForChange({ kind: "connector", action: "token" }), { type: "connector.changed", action: "token" });
  assert.deepEqual(hostEventForChange({ kind: "plugin", action: "removed", id: "p1" }), { type: "plugin.changed", id: "p1", action: "removed" });
});
