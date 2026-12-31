import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HttpError } from "@hl/contracts";
import type { ToolContext } from "@hl/agent-core";
import { pluginApi, type PluginRecord } from "@hl/domain-bots";
import { PluginService } from "../../packages/host/src/plugins/service.ts";
import { builtinPluginDescriptors } from "../../packages/host/src/plugins/builtin.ts";

const EXTERNAL_ID = "demo-ext";

async function makeRoot(): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), "hl-plugin-service-"));
}

async function writeExternalPlugin(externalDir: string, id = EXTERNAL_ID): Promise<void> {
  const dir = path.join(externalDir, id);
  await mkdir(path.join(dir, "ui"), { recursive: true });
  const manifest = {
    schemaVersion: 2,
    id,
    name: "Demo External",
    version: "1.0.0",
    description: "demo external plugin",
    icon: "puzzle",
    runtime: { command: "node", args: ["server.mjs"] },
    permissions: [{ kind: "tools", names: ["demo_ext_tool"] }],
    contributes: {
      tools: [
        {
          name: "demo_ext_tool",
          description: "demo tool",
          inputSchema: { type: "object", properties: {} },
          risk: "read",
          idempotent: true,
        },
      ],
      promptSection: "demo_ext_tool 是外置插件示例工具。",
      ui: { mode: "iframe", entry: "ui/index.html", title: "Demo External" },
      uiApi: ["ping", "echo"],
    },
  };
  await writeFile(path.join(dir, "plugin.json"), JSON.stringify(manifest, null, 2));
  await writeFile(path.join(dir, "server.mjs"), "// test stub - never spawned by these tests\n");
  await writeFile(path.join(dir, "ui", "index.html"), "<!doctype html><html><body>demo-ui</body></html>");
}

function legacyRecord(): PluginRecord {
  return {
    manifest: {
      id: "demo-plugin",
      version: "1.0.0",
      description: "demo",
      permissions: [{ kind: "tools", names: ["demo_echo"] }],
    },
    contribution: {
      tools: [
        {
          name: "demo_echo",
          description: "echo",
          inputSchema: { type: "object" },
          risk: "read",
          idempotent: true,
        },
      ],
    },
    trusted: false,
  };
}

test("PluginService: 外置插件扫描、信任、启用与状态持久化", async () => {
  const root = await makeRoot();
  const dataDir = path.join(root, "web");
  const externalDir = path.join(root, "external");
  let service: PluginService | undefined;
  try {
    await writeExternalPlugin(externalDir);
    service = new PluginService({ dataDir, externalPluginsDir: externalDir });
    await service.init();

    const record = service.get(EXTERNAL_ID);
    assert.ok(record);
    assert.equal(record.kind, "external");
    assert.equal(record.trusted, false);
    assert.match(record.error ?? "", /not trusted/);
    assert.equal(record.ui?.mode, "iframe");
    assert.equal(record.ui?.entry, "ui/index.html");
    assert.deepEqual(record.uiApi, ["ping", "echo"]);
    assert.equal(service.visibleFor("bot-a").some((r) => r.manifest.id === EXTERNAL_ID), false);
    assert.equal(service.toolsFor("bot-a").length, 0);

    // 外置目录插件不可通过 API 卸载
    await assert.rejects(
      pluginApi.pluginUninstall.call({ plugins: service }, EXTERNAL_ID),
      (error: unknown) => error instanceof HttpError && error.status === 409,
    );

    assert.equal(await service.setTrusted(EXTERNAL_ID, true), true);
    const trusted = service.get(EXTERNAL_ID);
    assert.equal(trusted?.trusted, true);
    assert.equal(trusted?.error, undefined);
    assert.equal(service.visibleFor("bot-a").some((r) => r.manifest.id === EXTERNAL_ID), true);
    assert.deepEqual(service.toolsFor("bot-a").map((tool) => tool.name), ["demo_ext_tool"]);
    assert.match(service.promptSectionFor("bot-a"), /demo_ext_tool/);

    assert.equal(await service.setEnabledFor(EXTERNAL_ID, "bot-a", true), true);
    assert.equal(service.toolsFor("bot-a").length, 1);
    assert.equal(service.toolsFor("bot-b").length, 0);

    const state = JSON.parse(await readFile(path.join(dataDir, "plugins", "state.json"), "utf8")) as Record<
      string,
      { trusted?: boolean; enabledFor?: string[] }
    >;
    assert.equal(state[EXTERNAL_ID]?.trusted, true);
    assert.deepEqual(state[EXTERNAL_ID]?.enabledFor, ["bot-a"]);

    await service.close();
    service = new PluginService({ dataDir, externalPluginsDir: externalDir });
    await service.init();
    const reloaded = service.get(EXTERNAL_ID);
    assert.equal(reloaded?.trusted, true);
    assert.deepEqual(reloaded?.enabledFor, ["bot-a"]);
    assert.equal(service.visibleFor("bot-a").some((r) => r.manifest.id === EXTERNAL_ID), true);
    assert.equal(service.visibleFor("bot-b").some((r) => r.manifest.id === EXTERNAL_ID), false);
    await service.close();
    service = undefined;
  } finally {
    await service?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("PluginService: 外置插件 runtime.args 越界被标记错误", async () => {
  const root = await makeRoot();
  const dataDir = path.join(root, "web");
  const externalDir = path.join(root, "external");
  let service: PluginService | undefined;
  try {
    const id = "escape-ext";
    const dir = path.join(externalDir, id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "plugin.json"),
      JSON.stringify({
        schemaVersion: 2,
        id,
        version: "1.0.0",
        description: "escape",
        runtime: { command: "node", args: ["../escape.js"] },
        permissions: [{ kind: "tools", names: ["escape_tool"] }],
        contributes: {
          tools: [
            {
              name: "escape_tool",
              description: "t",
              inputSchema: { type: "object" },
              risk: "read",
              idempotent: true,
            },
          ],
        },
      }),
    );
    service = new PluginService({ dataDir, externalPluginsDir: externalDir });
    await service.init();
    const record = service.get(id);
    assert.ok(record);
    assert.match(record.error ?? "", /escapes plugin directory/);
    assert.equal(await service.setTrusted(id, true), true);
    assert.match(service.get(id)?.error ?? "", /escapes plugin directory/);
    assert.equal(service.visibleFor("bot-a").some((r) => r.manifest.id === id), false);
    await service.close();
    service = undefined;
  } finally {
    await service?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("PluginService: 静态 UI 防护与 RPC 白名单", async () => {
  const root = await makeRoot();
  const dataDir = path.join(root, "web");
  const externalDir = path.join(root, "external");
  let service: PluginService | undefined;
  try {
    await writeExternalPlugin(externalDir);
    await writeFile(path.join(root, "secret.txt"), "secret");
    service = new PluginService({ dataDir, externalPluginsDir: externalDir });
    await service.init();

    await assert.rejects(
      service.rpc(EXTERNAL_ID, "ping", {}),
      (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_NOT_TRUSTED",
    );
    await assert.rejects(
      service.rpc("missing-plugin", "ping", {}),
      (error: unknown) => error instanceof HttpError && error.status === 404,
    );

    await service.setTrusted(EXTERNAL_ID, true);

    const index = await service.readUiAsset(EXTERNAL_ID, "index.html");
    assert.ok(index);
    assert.match(index.content.toString("utf8"), /demo-ui/);
    assert.match(index.contentType, /^text\/html/);
    const defaultAsset = await service.readUiAsset(EXTERNAL_ID, "");
    assert.equal(defaultAsset?.content.toString("utf8"), index.content.toString("utf8"));
    assert.equal(await service.readUiAsset(EXTERNAL_ID, "missing.html"), null);

    for (const bad of ["../secret.txt", "..\\secret.txt", "/secret.txt", "nested/../../secret.txt"]) {
      await assert.rejects(
        service.readUiAsset(EXTERNAL_ID, bad),
        (error: unknown) =>
          error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_PATH_FORBIDDEN",
      );
    }

    await assert.rejects(
      service.rpc(EXTERNAL_ID, "notAllowed", {}),
      (error: unknown) =>
        error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_METHOD_NOT_ALLOWED",
    );
    assert.deepEqual(service.logs(EXTERNAL_ID), []);
    assert.throws(
      () => service!.logs("missing-plugin"),
      (error: unknown) => error instanceof HttpError && error.status === 404,
    );
    await service.close();
    service = undefined;
  } finally {
    await service?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("PluginService: 内置 smart-home 注册与插件视图（不启动进程）", async () => {
  const root = await makeRoot();
  const dataDir = path.join(root, "web");
  let service: PluginService | undefined;
  try {
    service = new PluginService({
      dataDir,
      externalPluginsDir: path.join(root, "external"),
    });
    service.registerBuiltins(builtinPluginDescriptors());
    await service.init();

    const record = service.get("smart-home");
    assert.ok(record);
    assert.equal(record.kind, "builtin");
    assert.equal(record.trusted, true);
    assert.equal(record.error, undefined);
    assert.equal(record.manifest.name, "智能家居");
    assert.deepEqual(
      record.contribution.tools.map((tool) => tool.name),
      ["smart_home_list_devices", "smart_home_get_state", "smart_home_control"],
    );

    const views = pluginApi.pluginView.call({ plugins: service });
    const view = views.find((item) => item.id === "smart-home");
    assert.ok(view);
    assert.equal(view.kind, "builtin");
    assert.equal(view.name, "智能家居");
    assert.equal(view.trusted, true);
    assert.equal(view.hasUi, true);
    assert.equal(view.ui?.mode, "component");
    assert.equal(view.status, "stopped");
    assert.deepEqual(view.tools, [
      "smart_home_list_devices",
      "smart_home_get_state",
      "smart_home_control",
    ]);

    // 内置插件不可卸载
    await assert.rejects(
      pluginApi.pluginUninstall.call({ plugins: service }, "smart-home"),
      (error: unknown) => error instanceof HttpError && error.status === 403,
    );
    await service.close();
    service = undefined;
  } finally {
    await service?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("PluginService: 旧版工具级插件安装/执行/卸载兼容", async () => {
  const root = await makeRoot();
  const dataDir = path.join(root, "web");
  const calls: string[] = [];
  let service: PluginService | undefined;
  try {
    service = new PluginService({
      dataDir,
      externalPluginsDir: path.join(root, "external"),
      legacyExecutor: async ({ pluginId, tool, args }) => {
        calls.push(pluginId + ":" + tool + ":" + String(args.text));
        return { ok: true, content: "echo:" + String(args.text) };
      },
    });
    await service.init();

    const installed = await service.install(legacyRecord());
    assert.equal(installed.ok, true, installed.error);
    assert.equal(service.get("demo-plugin")?.kind, "legacy");
    const tools = service.toolsFor("bot-a");
    assert.equal(tools.length, 1);
    assert.equal(tools[0]!.name, "demo_echo");
    const out = await tools[0]!.run({ text: "hi" }, {
      turnId: "t",
      runId: "r",
      workspace: ".",
      signal: new AbortController().signal,
      log: () => {},
      budget: { maxSteps: 8, maxToolCalls: 8 },
      callId: "c",
    });
    assert.equal(out.content, "echo:hi");
    assert.deepEqual(calls, ["demo-plugin:demo_echo:hi"]);

    const views = pluginApi.pluginView.call({ plugins: service });
    const view = views.find((item) => item.id === "demo-plugin");
    assert.equal(view?.kind, "legacy");
    assert.equal(view?.status, "stopped");
    assert.equal(view?.disabled, false);

    await assert.rejects(
      service.setDisabled("demo-plugin", true),
      (error: unknown) => error instanceof HttpError && error.status === 409 && error.code === "PLUGIN_NOT_V2",
    );
    await assert.rejects(
      service.lease("demo-plugin", "acquire"),
      (error: unknown) => error instanceof HttpError && error.status === 409 && error.code === "PLUGIN_NOT_V2",
    );

    assert.equal(await service.uninstall("demo-plugin"), true);
    assert.equal(service.list().length, 0);
    await service.close();
    service = undefined;
  } finally {
    await service?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

function toolContext(): ToolContext {
  return {
    turnId: "t",
    runId: "r",
    workspace: ".",
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "c",
  };
}

test("PluginService: 全局停用持久化、门禁、重新启用与租约/停止/统计", async () => {
  const root = await makeRoot();
  const dataDir = path.join(root, "web");
  const externalDir = path.join(root, "external");
  let service: PluginService | undefined;
  try {
    await writeExternalPlugin(externalDir);
    service = new PluginService({ dataDir, externalPluginsDir: externalDir });
    await service.init();
    await service.setTrusted(EXTERNAL_ID, true);

    const enabledTools = service.toolsFor("bot-a");
    assert.deepEqual(enabledTools.map((tool) => tool.name), ["demo_ext_tool"]);
    assert.match(service.promptSectionFor("bot-a"), /demo_ext_tool/);
    const viewBefore = pluginApi.pluginView.call({ plugins: service }).find((item) => item.id === EXTERNAL_ID);
    assert.equal(viewBefore?.disabled, false);

    assert.equal(await service.setDisabled(EXTERNAL_ID, true), true);
    assert.equal(service.get(EXTERNAL_ID)?.disabled, true);
    assert.equal(service.visibleFor("bot-a").some((r) => r.manifest.id === EXTERNAL_ID), false);
    assert.equal(service.toolsFor("bot-a").length, 0);
    assert.equal(service.promptSectionFor("bot-a"), "");
    const viewDisabled = pluginApi.pluginView.call({ plugins: service }).find((item) => item.id === EXTERNAL_ID);
    assert.equal(viewDisabled?.disabled, true);

    const state = JSON.parse(await readFile(path.join(dataDir, "plugins", "state.json"), "utf8")) as Record<
      string,
      { disabled?: boolean }
    >;
    assert.equal(state[EXTERNAL_ID]?.disabled, true);

    const disabledToolResult = await enabledTools[0]!.run({}, toolContext());
    assert.equal(disabledToolResult.ok, false);
    assert.equal(disabledToolResult.error?.code, "PLUGIN_DISABLED");

    await assert.rejects(
      service.rpc(EXTERNAL_ID, "ping", {}),
      (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_DISABLED",
    );
    await assert.rejects(
      service.restart(EXTERNAL_ID),
      (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_DISABLED",
    );
    await assert.rejects(
      service.lease(EXTERNAL_ID, "acquire"),
      (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_DISABLED",
    );
    await assert.rejects(
      service.readUiAsset(EXTERNAL_ID, "index.html"),
      (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_DISABLED",
    );
    await assert.rejects(
      service.stop(EXTERNAL_ID),
      (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_DISABLED",
    );

    await service.close();
    service = new PluginService({ dataDir, externalPluginsDir: externalDir });
    await service.init();
    assert.equal(service.get(EXTERNAL_ID)?.disabled, true);
    assert.equal(service.visibleFor("bot-a").some((r) => r.manifest.id === EXTERNAL_ID), false);
    assert.equal(service.toolsFor("bot-a").length, 0);
    assert.equal(service.promptSectionFor("bot-a"), "");

    // 重新启用：恢复工具，且仅注册 Supervisor（不立即拉起进程）
    assert.equal(await service.setDisabled(EXTERNAL_ID, false), true);
    assert.equal(service.get(EXTERNAL_ID)?.disabled, false);
    assert.deepEqual(service.toolsFor("bot-a").map((tool) => tool.name), ["demo_ext_tool"]);
    assert.match(service.promptSectionFor("bot-a"), /demo_ext_tool/);
    assert.equal(service.get(EXTERNAL_ID)?.runtime?.status ?? "stopped", "stopped");

    // 租约 acquire / renew / release 与过期错误
    const lease = await service.lease(EXTERNAL_ID, "acquire");
    assert.ok("leaseId" in lease && typeof lease.leaseId === "string");
    assert.ok("ttlMs" in lease && typeof lease.ttlMs === "number" && lease.ttlMs > 0);
    const leaseId = (lease as { leaseId: string }).leaseId;
    assert.deepEqual(await service.lease(EXTERNAL_ID, "renew", leaseId), { ok: true });
    await assert.rejects(
      service.lease(EXTERNAL_ID, "renew", "expired-lease"),
      (error: unknown) => error instanceof HttpError && error.status === 404 && error.code === "PLUGIN_LEASE_EXPIRED",
    );
    assert.deepEqual(await service.lease(EXTERNAL_ID, "release", leaseId), { ok: true });

    // 插件视图门面方法
    const facadeLease = await pluginApi.pluginLease.call({ plugins: service }, EXTERNAL_ID, "acquire");
    assert.ok("leaseId" in facadeLease);
    const facadeViews = await pluginApi.pluginSetGlobalEnabled.call({ plugins: service }, EXTERNAL_ID, false);
    assert.equal(facadeViews.find((item) => item.id === EXTERNAL_ID)?.disabled, true);
    const reenabledViews = await pluginApi.pluginSetGlobalEnabled.call({ plugins: service }, EXTERNAL_ID, true);
    assert.equal(reenabledViews.find((item) => item.id === EXTERNAL_ID)?.disabled, false);

    // 手动停止（未启动进程也应同步为 stopped/manual）与统计刷新
    await service.stop(EXTERNAL_ID);
    const stoppedRecord = service.get(EXTERNAL_ID);
    assert.equal(stoppedRecord?.runtime?.status, "stopped");
    assert.equal(stoppedRecord?.runtime?.stoppedReason, "manual");
    assert.equal(stoppedRecord?.runtime?.pid, undefined);
    await service.refreshStats();
    const refreshed = pluginApi.pluginView.call({ plugins: service }).find((item) => item.id === EXTERNAL_ID);
    assert.equal(refreshed?.status, "stopped");
    assert.equal(refreshed?.stoppedReason, "manual");
    assert.equal(refreshed?.disabled, false);
    assert.equal(typeof refreshed?.idleTimeoutMs, "number");

    const stopViews = await pluginApi.pluginStop.call({ plugins: service }, EXTERNAL_ID);
    assert.equal(stopViews.find((item) => item.id === EXTERNAL_ID)?.status, "stopped");

    await service.close();
    service = undefined;
  } finally {
    await service?.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
