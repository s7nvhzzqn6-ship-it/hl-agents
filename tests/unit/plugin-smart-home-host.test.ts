import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HostEvent, SmartHomeState } from "@hl/contracts";
import type { ToolContext } from "@hl/agent-core";
import { PluginService } from "../../packages/host/src/plugins/service.ts";
import { builtinPluginDescriptors } from "../../packages/host/src/plugins/builtin.ts";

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

async function waitFor(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test("smart-home 内置插件：真实子进程工具调用 → 事件 → RPC → 状态同步 → 关闭清理", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-plugin-home-"));
  const events: HostEvent[] = [];
  const service = new PluginService({
    dataDir,
    externalPluginsDir: path.join(dataDir, "external-plugins"),
    onHostEvent: (event) => events.push(event),
    supervisorOptions: {
      startTimeoutMs: 8_000,
      heartbeatIntervalMs: 2_000,
      heartbeatTimeoutMs: 1_000,
      killGraceMs: 500,
    },
  });
  try {
    service.registerBuiltins(builtinPluginDescriptors());
    await service.init();

    const views = service.list();
    const smartHome = views.find((record) => record.manifest.id === "smart-home");
    assert.ok(smartHome, "smart-home builtin record missing");
    assert.equal(smartHome.kind, "builtin");
    assert.equal(smartHome.trusted, true);
    assert.equal(smartHome.runtime?.status ?? "stopped", "stopped", "插件不应在 init 时启动进程");

    const tools = service.toolsFor("bot-a");
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, ["smart_home_control", "smart_home_get_state", "smart_home_list_devices"]);
    assert.ok(service.promptSectionFor("bot-a").includes("smart_home_"));

    const listTool = tools.find((tool) => tool.name === "smart_home_list_devices")!;
    const listed = await listTool.run({ room: "living" }, toolContext());
    assert.equal(listed.ok, true, listed.content);
    const parsed = JSON.parse(listed.content) as { count: number; devices: Array<{ id: string; roomId: string }> };
    assert.ok(parsed.count > 0);
    assert.ok(parsed.devices.every((device) => device.roomId === "living"));

    const controlTool = tools.find((tool) => tool.name === "smart_home_control")!;
    const controlled = await controlTool.run({ deviceId: "living.ceiling", brightness: 80 }, toolContext());
    assert.equal(controlled.ok, true, controlled.content);

    await waitFor(() => events.some((event) => event.type === "plugin.event" && event.pluginId === "smart-home"));
    const changed = events.find((event) => event.type === "plugin.event" && event.pluginId === "smart-home");
    assert.ok(changed && changed.type === "plugin.event");
    assert.equal(changed.event.type, "device.changed");

    await waitFor(() => events.some((event) => event.type === "plugin.status" && event.status === "ready"));
    const state = (await service.rpc("smart-home", "getState", undefined)) as SmartHomeState;
    const light = state.devices.find((device) => device.id === "living.ceiling");
    assert.ok(light && light.type === "light");
    assert.equal(light.brightness, 80);

    // UI 侧 setDevice 与 AI 工具共用状态，并产生事件
    const beforeEvents = events.length;
    const updated = (await service.rpc("smart-home", "setDevice", {
      deviceId: "living.curtain",
      patch: { position: 35 },
    })) as { device: { position: number } };
    assert.equal(updated.device.position, 35);
    await waitFor(() =>
      events.slice(beforeEvents).some((event) => event.type === "plugin.event" && event.event.type === "device.changed"),
    );

    // 非法调用返回结构化错误，不抛异常
    const invalid = await controlTool.run({ deviceId: "living.ceiling", brightness: 999 }, toolContext());
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error?.code, "SMART_HOME_INVALID_PATCH");

    await assert.rejects(
      () => service.rpc("smart-home", "notDeclared", {}),
      (error: unknown) => (error as { code?: string }).code === "PLUGIN_METHOD_NOT_ALLOWED",
    );

    const logs = service.logs("smart-home");
    assert.ok(Array.isArray(logs));

    await service.close();
    assert.equal(service.list().find((record) => record.manifest.id === "smart-home")?.runtime?.status, "stopped");
  } finally {
    await service.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});
