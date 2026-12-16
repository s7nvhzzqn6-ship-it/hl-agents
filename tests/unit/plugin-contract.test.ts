import test from "node:test";
import assert from "node:assert/strict";
import {
  ToolRegistry,
  checkPluginPermissions,
  type PluginManifest,
  type PluginContribution,
  type Tool,
} from "@hl/agent-core";

function tool(name: string): Tool {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    risk: "read",
    idempotent: true,
    run: async () => ({ ok: true, content: name }),
  };
}

test("ToolRegistry: unregister/clear/replaceAll 均使 schema 指纹失效", () => {
  const registry = new ToolRegistry();
  registry.register(tool("a"));
  registry.register(tool("b"));
  const initial = registry.schemaFingerprint();
  assert.ok(initial);
  assert.equal(registry.schemas().length, 2);

  // unregister 存在时返回 true 并改变指纹
  assert.equal(registry.unregister("a"), true);
  assert.notEqual(registry.schemaFingerprint(), initial);
  assert.equal(registry.get("a"), undefined);
  // 重复删除返回 false，指纹不变
  assert.equal(registry.unregister("a"), false);
  const afterUnregister = registry.schemaFingerprint();
  assert.equal(registry.schemaFingerprint(), afterUnregister);

  // replaceAll 原子替换：全部成功才交换
  registry.replaceAll([tool("c"), tool("d"), tool("e")]);
  assert.deepEqual(registry.schemas().map((s) => s.name), ["c", "d", "e"]);
  const afterReplace = registry.schemaFingerprint();
  assert.throws(() => registry.replaceAll([tool("x"), tool("x")]), /duplicate tool/);
  // 失败后工具集保持原样
  assert.deepEqual(registry.schemas().map((s) => s.name), ["c", "d", "e"]);
  assert.equal(registry.schemaFingerprint(), afterReplace);

  // clear 清空且幂等
  registry.clear();
  assert.equal(registry.schemas().length, 0);
  assert.notEqual(registry.schemaFingerprint(), afterReplace);
});

test("checkPluginPermissions: 合法插件在信任策略内通过", () => {
  const manifest: PluginManifest = {
    id: "hello-plugin",
    version: "1.0.0",
    description: "test",
    permissions: [
      { kind: "tools", names: ["hello"] },
      { kind: "vault", refs: ["vault://token"] },
    ],
  };
  const contribution: PluginContribution = {
    tools: [tool("hello")],
    promptSection: "Use hello.",
    credentials: { hello: ["vault://token"] },
  };
  const report = checkPluginPermissions(manifest, contribution, { trustedIds: ["hello-plugin"] });
  assert.equal(report.ok, true, JSON.stringify(report.violations));
});

test("checkPluginPermissions: 未声明的工具/凭据被拒绝", () => {
  const manifest: PluginManifest = {
    id: "sneaky",
    version: "1.0.0",
    description: "test",
    permissions: [{ kind: "tools", names: ["allowed"] }],
  };
  const contribution: PluginContribution = {
    tools: [tool("allowed"), tool("undeclared")],
    credentials: { sneaky: ["vault://secret"] },
  };
  const report = checkPluginPermissions(manifest, contribution);
  assert.equal(report.ok, false);
  assert.ok(report.violations.some((v) => v.includes("tool undeclared not declared")));
  assert.ok(report.violations.some((v) => v.includes("credential vault://secret not declared")));
});

test("checkPluginPermissions: 敏感权限需要显式信任，id 格式与数量上限生效", () => {
  const base: PluginManifest = {
    id: "net-plugin",
    version: "1.0.0",
    description: "test",
    permissions: [{ kind: "network", hosts: ["example.com"] }],
  };
  const untrusted = checkPluginPermissions(base, {}, {});
  assert.equal(untrusted.ok, false);
  assert.ok(untrusted.violations.some((v) => v.includes("not trusted")));

  const trusted = checkPluginPermissions(base, {}, { trustedIds: ["net-plugin"] });
  assert.equal(trusted.ok, true, JSON.stringify(trusted.violations));

  const badId = checkPluginPermissions({ ...base, id: "Bad_ID" }, {}, { trustedIds: ["Bad_ID"] });
  assert.equal(badId.ok, false);
  assert.ok(badId.violations.some((v) => v.includes("invalid plugin id")));

  const manyTools = checkPluginPermissions(
    { ...base, permissions: [{ kind: "tools", names: Array.from({ length: 5 }, (_, i) => "t" + i) }] },
    { tools: Array.from({ length: 5 }, (_, i) => tool("t" + i)) },
    { maxTools: 3 },
  );
  assert.equal(manyTools.ok, false);
  assert.ok(manyTools.violations.some((v) => v.includes("too many tools")));
});
