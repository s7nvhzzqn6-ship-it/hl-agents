import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PluginRegistry, type PluginRecord } from "../../packages/host/src/plugin-registry.ts";
import type { ToolContext } from "@hl/agent-core";

function ctx(): ToolContext {
  return {
    turnId: "t", runId: "r", workspace: ".", signal: new AbortController().signal,
    log: () => {}, budget: { maxSteps: 8, maxToolCalls: 8 }, callId: "c",
  };
}

function record(overrides: Partial<PluginRecord> = {}): PluginRecord {
  return {
    manifest: { id: "demo-plugin", version: "1.0.0", description: "demo", permissions: [{ kind: "tools", names: ["demo_echo"] }] },
    contribution: {
      tools: [{ name: "demo_echo", description: "echo", inputSchema: { type: "object" }, risk: "read", idempotent: true }],
    },
    trusted: false,
    ...overrides,
  };
}

async function makeDir(): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), "hl-plugin-"));
}

test("PluginRegistry: install/list/toolsFor 委托 executor，per-bot 开关生效", async () => {
  const dir = await makeDir();
  try {
    const calls: string[] = [];
    const registry = new PluginRegistry({ dataDir: dir }, async ({ pluginId, tool, args }) => {
      calls.push(pluginId + ":" + tool + ":" + String(args.text));
      return { ok: true, content: "echo:" + String(args.text) };
    });
    await registry.init();
    const result = await registry.install(record());
    assert.equal(result.ok, true, result.error);

    const tools = registry.toolsFor("bot-a");
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "demo_echo");
    const out = await tools[0].run({ text: "hi" }, ctx());
    assert.equal(out.content, "echo:hi");
    assert.deepEqual(calls, ["demo-plugin:demo_echo:hi"]);

    await registry.setEnabledFor("demo-plugin", "bot-a", false);
    await registry.setEnabledFor("demo-plugin", "bot-b", true);
    assert.equal(registry.toolsFor("bot-a").length, 0);
    assert.equal(registry.toolsFor("bot-b").length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PluginRegistry: 敏感权限插件需显式信任后才生效", async () => {
  const dir = await makeDir();
  try {
    const registry = new PluginRegistry({ dataDir: dir });
    await registry.init();
    const sensitive = record({
      manifest: {
        id: "secret-plugin", version: "1.0.0", description: "x",
        permissions: [
          { kind: "tools", names: ["t"] },
          { kind: "network", hosts: ["example.com"] },
        ],
      },
      contribution: {
        tools: [{ name: "t", description: "t", inputSchema: {}, risk: "read", idempotent: true }],
      },
      trusted: false,
    });
    // 允许安装，但标记为需信任；此时插件不可用
    const installed = await registry.install(sensitive);
    assert.equal(installed.ok, true);
    assert.equal(installed.needsTrust, true);
    assert.match(registry.get("secret-plugin")!.error ?? "", /not trusted/);
    assert.equal(registry.visibleFor("main").some((p) => p.manifest.id === "secret-plugin"), false);

    // 显式信任后重新校验通过，插件生效
    assert.equal(await registry.setTrusted("secret-plugin", true), true);
    assert.equal(registry.get("secret-plugin")!.error, undefined);
    assert.equal(registry.visibleFor("main").some((p) => p.manifest.id === "secret-plugin"), true);

    // 取消信任后立即失效
    assert.equal(await registry.setTrusted("secret-plugin", false), true);
    assert.equal(registry.visibleFor("main").some((p) => p.manifest.id === "secret-plugin"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("PluginRegistry: 坏 manifest 文件不阻塞加载其它插件", async () => {
  const dir = await makeDir();
  try {
    const pluginsDir = path.join(dir, "plugins");
    await mkdir(pluginsDir, { recursive: true });
    await writeFile(path.join(pluginsDir, "broken.json"), "{not json");
    const good = record();
    await writeFile(path.join(pluginsDir, "good.json"), JSON.stringify(good));

    const registry = new PluginRegistry({ dataDir: dir });
    await registry.init();
    const list = registry.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].manifest.id, "demo-plugin");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PluginRegistry: 卸载与变更通知", async () => {
  const dir = await makeDir();
  try {
    const registry = new PluginRegistry({ dataDir: dir });
    await registry.init();
    let changes = 0;
    const off = registry.onChanged(() => { changes += 1; });
    await registry.install(record());
    assert.ok(changes >= 1);
    assert.equal(await registry.uninstall("demo-plugin"), true);
    assert.equal(registry.list().length, 0);
    off();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PluginRegistry: 取消信任后敏感插件立即失效", async () => {
  const dir = await makeDir();
  try {
    const registry = new PluginRegistry({ dataDir: dir });
    await registry.init();
    const sensitive = record({
      manifest: {
        id: "secret-plugin", version: "1.0.0", description: "x",
        permissions: [
          { kind: "tools", names: ["t"] },
          { kind: "network", hosts: ["example.com"] },
        ],
      },
      contribution: {
        tools: [{ name: "t", description: "t", inputSchema: {}, risk: "read", idempotent: true }],
      },
      trusted: true,
    });
    assert.equal((await registry.install(sensitive)).ok, true);
    assert.equal(registry.visibleFor("bot-a").length, 1, "信任时应可见");

    await registry.setTrusted("secret-plugin", false);
    const after = registry.get("secret-plugin");
    assert.ok(after?.error, "取消信任后应被标记为不可用");
    assert.equal(registry.visibleFor("bot-a").length, 0, "取消信任后不应贡献工具");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PluginRegistry: 拒绝含路径穿越的插件 id", async () => {
  const dir = await makeDir();
  try {
    const registry = new PluginRegistry({ dataDir: dir });
    await registry.init();
    assert.throws(() => (registry as unknown as { fileFor(id: string): string }).fileFor("../evil"), /invalid plugin id/);
    await assert.rejects(registry.uninstall("../evil"), /invalid plugin id/);
    await assert.rejects(registry.setTrusted("../evil", true), /invalid plugin id/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});