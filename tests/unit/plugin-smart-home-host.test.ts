import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HttpError, type HostEvent, type SmartHomeState } from "@hl/contracts";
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

test("smart-home 结构编辑 RPC：房间/设备/撤销重做/控制与领域错误码", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-plugin-home-edit-"));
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

    const initial = (await service.rpc("smart-home", "getState", undefined)) as SmartHomeState;
    assert.equal(initial.structuralRevision, 0);

    // addRoom（扩展户型宽度到 14）
    const addedRoom = (await service.rpc("smart-home", "addRoom", {
      name: "书房2",
      x: 12,
      z: 0,
      width: 2,
      depth: 2,
      expectedRevision: 0,
    })) as { state: SmartHomeState; history: { structuralRevision: number; canUndo: boolean; undoLabel?: string }; room: { id: string; name: string } };
    assert.equal(addedRoom.room.id, "room-1");
    assert.equal(addedRoom.state.layout.width, 14);
    assert.equal(addedRoom.state.structuralRevision, 1);
    assert.equal(addedRoom.history.structuralRevision, 1);
    assert.equal(addedRoom.history.canUndo, true);
    assert.equal(addedRoom.history.undoLabel, "添加房间「书房2」");

    // addDevice
    const addedDevice = (await service.rpc("smart-home", "addDevice", {
      roomId: "room-1",
      type: "light",
      expectedRevision: 1,
    })) as { state: SmartHomeState; history: { undoLabel?: string }; device: { id: string; name: string; worldPosition: number[]; mount: string } };
    assert.equal(addedDevice.device.id, "room-1.light-1");
    assert.equal(addedDevice.device.name, "书房2灯");
    assert.deepEqual(addedDevice.device.worldPosition, [13, 2.55, 1]);
    assert.equal(addedDevice.device.mount, "ceiling");
    assert.equal(addedDevice.state.structuralRevision, 2);
    assert.equal(addedDevice.history.undoLabel, "添加设备「书房2灯」");

    // updateDevice（重命名）
    const renamed = (await service.rpc("smart-home", "updateDevice", {
      deviceId: "room-1.light-1",
      patch: { name: "房间灯" },
      expectedRevision: 2,
    })) as { state: SmartHomeState; history: { undoLabel?: string }; device: { name: string } };
    assert.equal(renamed.device.name, "房间灯");
    assert.equal(renamed.state.structuralRevision, 3);
    assert.equal(renamed.history.undoLabel, "重命名设备「书房2灯」");

    // updateRoom（移动房间，设备跟着平移）
    const movedRoom = (await service.rpc("smart-home", "updateRoom", {
      roomId: "room-1",
      patch: { x: 12.5 },
      expectedRevision: 3,
    })) as { state: SmartHomeState; history: { undoLabel?: string }; room: { x: number } };
    assert.equal(movedRoom.room.x, 12.5);
    assert.equal(movedRoom.state.layout.width, 14.5);
    assert.deepEqual(
      movedRoom.state.devices.find((device) => device.id === "room-1.light-1")?.worldPosition,
      [13.5, 2.55, 1],
    );
    assert.equal(movedRoom.state.structuralRevision, 4);
    assert.equal(movedRoom.history.undoLabel, "移动房间「书房2」");

    // undo ×2
    const undo1 = (await service.rpc("smart-home", "undo", { expectedRevision: 4 })) as {
      state: SmartHomeState;
      history: { canRedo: boolean; redoLabel?: string; canUndo: boolean };
      undoneLabel: string;
    };
    assert.equal(undo1.undoneLabel, "移动房间「书房2」");
    assert.equal(undo1.state.layout.width, 14);
    assert.equal(
      undo1.state.layout.rooms.find((room) => room.id === "room-1")?.x,
      12,
    );
    assert.deepEqual(
      undo1.state.devices.find((device) => device.id === "room-1.light-1")?.worldPosition,
      [13, 2.55, 1],
    );
    assert.equal(undo1.state.structuralRevision, 5);
    assert.equal(undo1.history.canRedo, true);
    assert.equal(undo1.history.redoLabel, "移动房间「书房2」");

    const undo2 = (await service.rpc("smart-home", "undo", { expectedRevision: 5 })) as {
      state: SmartHomeState;
      history: { redoLabel?: string };
      undoneLabel: string;
    };
    assert.equal(undo2.undoneLabel, "重命名设备「书房2灯」");
    assert.equal(
      undo2.state.devices.find((device) => device.id === "room-1.light-1")?.name,
      "书房2灯",
    );
    assert.equal(undo2.state.structuralRevision, 6);
    assert.equal(undo2.history.redoLabel, "重命名设备「书房2灯」");

    // redo
    const redo1 = (await service.rpc("smart-home", "redo", { expectedRevision: 6 })) as {
      state: SmartHomeState;
      history: { redoLabel?: string; undoLabel?: string };
      redoneLabel: string;
    };
    assert.equal(redo1.redoneLabel, "重命名设备「书房2灯」");
    assert.equal(
      redo1.state.devices.find((device) => device.id === "room-1.light-1")?.name,
      "房间灯",
    );
    assert.equal(redo1.state.structuralRevision, 7);
    assert.equal(redo1.history.redoLabel, "移动房间「书房2」");
    assert.equal(redo1.history.undoLabel, "重命名设备「书房2灯」");

    // setDevice 控制：不改 structuralRevision，不清 redo
    const beforeControlEvents = events.length;
    const controlled = (await service.rpc("smart-home", "setDevice", {
      deviceId: "room-1.light-1",
      patch: { brightness: 40 },
    })) as { device: { brightness: number } };
    assert.equal(controlled.device.brightness, 40);
    const historyAfterControl = (await service.rpc("smart-home", "getHistory", undefined)) as {
      structuralRevision: number;
      canRedo: boolean;
      redoLabel?: string;
    };
    assert.equal(historyAfterControl.structuralRevision, 7);
    assert.equal(historyAfterControl.canRedo, true);
    assert.equal(historyAfterControl.redoLabel, "移动房间「书房2」");

    // 控制后 undo 仍正确撤销结构操作，且保留控制字段变化
    const undoAfterControl = (await service.rpc("smart-home", "undo", { expectedRevision: 7 })) as {
      state: SmartHomeState;
      undoneLabel: string;
    };
    assert.equal(undoAfterControl.undoneLabel, "重命名设备「书房2灯」");
    const deviceAfterUndo = undoAfterControl.state.devices.find(
      (device) => device.id === "room-1.light-1",
    );
    assert.equal(deviceAfterUndo?.name, "书房2灯");
    assert.equal(deviceAfterUndo?.type, "light");
    if (deviceAfterUndo?.type === "light") assert.equal(deviceAfterUndo.brightness, 40);

    // 事件断言：state.changed 为轻量事件、history.changed、device.changed
    await waitFor(() =>
      events.some(
        (event) =>
          event.type === "plugin.event" &&
          event.pluginId === "smart-home" &&
          (event.event.type === "state.changed" ||
            event.event.type === "history.changed" ||
            event.event.type === "device.changed"),
      ),
    );
    const pluginEvents = events
      .filter(
        (event): event is Extract<HostEvent, { type: "plugin.event" }> =>
          event.type === "plugin.event" && event.pluginId === "smart-home",
      )
      .map((event) => event.event);
    const stateEvents = pluginEvents.filter((event) => event.type === "state.changed");
    assert.ok(stateEvents.length >= 6);
    for (const event of stateEvents) {
      assert.equal(typeof (event.payload as { structuralRevision?: unknown }).structuralRevision, "number");
      assert.equal("state" in (event.payload as Record<string, unknown>), false, "state.changed 不应携带完整 state");
    }
    assert.ok(
      stateEvents.some(
        (event) =>
          (event.payload as { reason?: string; entity?: { kind?: string; action?: string } }).reason === "addRoom" &&
          (event.payload as { entity?: { kind?: string; action?: string } }).entity?.kind === "room" &&
          (event.payload as { entity?: { action?: string } }).entity?.action === "added",
      ),
    );
    const historyEvents = pluginEvents.filter((event) => event.type === "history.changed");
    assert.ok(historyEvents.length >= 6);
    assert.ok(
      events
        .slice(beforeControlEvents)
        .some(
          (event) =>
            event.type === "plugin.event" &&
            event.pluginId === "smart-home" &&
            event.event.type === "device.changed",
        ),
    );

    // HttpError 映射：409 冲突
    await assert.rejects(
      () =>
        service.rpc("smart-home", "addRoom", {
          name: "冲突房间",
          x: 20,
          z: 0,
          width: 2,
          depth: 2,
          expectedRevision: 0,
        }),
      (error: unknown) =>
        error instanceof HttpError &&
        error.status === 409 &&
        error.code === "SMART_HOME_VERSION_CONFLICT",
    );

    // HttpError 映射：400 参数校验失败
    await assert.rejects(
      () =>
        service.rpc("smart-home", "addRoom", {
          name: "",
          x: 20,
          z: 0,
          width: 2,
          depth: 2,
          expectedRevision: 8,
        }),
      (error: unknown) =>
        error instanceof HttpError &&
        error.status === 400 &&
        error.code === "SMART_HOME_INVALID_ARGS",
    );

    // HttpError 映射：404 设备不存在
    await assert.rejects(
      () =>
        service.rpc("smart-home", "removeDevice", {
          deviceId: "ghost.device",
          expectedRevision: 8,
        }),
      (error: unknown) =>
        error instanceof HttpError &&
        error.status === 404 &&
        error.code === "SMART_HOME_DEVICE_NOT_FOUND",
    );

    await service.close();
  } finally {
    await service.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("smart-home 生命周期：空闲自动停止、冷启动、租约保活、全局停用与手动停止", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-plugin-home-lifecycle-"));
  const service = new PluginService({
    dataDir,
    externalPluginsDir: path.join(dataDir, "external-plugins"),
    supervisorOptions: {
      idleTimeoutMs: 300,
      leaseTtlMs: 200,
      heartbeatIntervalMs: 100,
      heartbeatTimeoutMs: 500,
      killGraceMs: 1000,
    },
  });
  try {
    service.registerBuiltins(builtinPluginDescriptors());
    await service.init();

    const tools = service.toolsFor("bot-a");
    const listTool = tools.find((tool) => tool.name === "smart_home_list_devices")!;
    const listed = await listTool.run({}, toolContext());
    assert.equal(listed.ok, true, listed.content);
    assert.equal(service.get("smart-home")?.runtime?.status, "ready");
    const pid = service.get("smart-home")?.runtime?.pid;
    assert.equal(typeof pid, "number");

    // 空闲自动停止
    await waitFor(() => service.get("smart-home")?.runtime?.status === "stopped", 10_000);
    assert.equal(service.get("smart-home")?.runtime?.stoppedReason, "idle");
    assert.equal(service.get("smart-home")?.runtime?.pid, undefined);
    assert.equal(service.get("smart-home")?.runtime?.rssMb, undefined);
    await waitFor(() => !isProcessAlive(pid!), 5_000);

    // RPC 触发冷启动
    const state = (await service.rpc("smart-home", "getState", undefined)) as SmartHomeState;
    assert.ok(state.devices.length > 0);
    assert.equal(service.get("smart-home")?.runtime?.status, "ready");
    assert.equal(typeof service.get("smart-home")?.runtime?.pid, "number");

    // 租约续约保活超过空闲阈值
    const lease = (await service.lease("smart-home", "acquire")) as { leaseId: string; ttlMs: number };
    assert.equal(typeof lease.leaseId, "string");
    assert.equal(lease.ttlMs, 200);
    const started = Date.now();
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(await service.lease("smart-home", "renew", lease.leaseId), { ok: true });
    }
    assert.ok(Date.now() - started >= 300, "should stay alive beyond idle timeout");
    assert.equal(service.get("smart-home")?.runtime?.status, "ready");

    // 释放租约后按空闲超时停止
    assert.deepEqual(await service.lease("smart-home", "release", lease.leaseId), { ok: true });
    await waitFor(() => service.get("smart-home")?.runtime?.status === "stopped", 10_000);
    assert.equal(service.get("smart-home")?.runtime?.stoppedReason, "idle");

    // 全局停用：隐藏工具/提示词，状态 stopped，RPC 403
    await service.setDisabled("smart-home", true);
    assert.equal(service.toolsFor("bot-a").length, 0);
    assert.equal(service.promptSectionFor("bot-a"), "");
    assert.equal(service.get("smart-home")?.runtime?.status ?? "stopped", "stopped");
    await assert.rejects(
      service.rpc("smart-home", "getState", undefined),
      (error: unknown) => error instanceof HttpError && error.status === 403 && error.code === "PLUGIN_DISABLED",
    );

    // 重新启用：恢复工具，按需启动
    await service.setDisabled("smart-home", false);
    assert.ok(service.toolsFor("bot-a").some((tool) => tool.name === "smart_home_list_devices"));
    await service.rpc("smart-home", "getState", undefined);
    assert.equal(service.get("smart-home")?.runtime?.status, "ready");

    // 手动停止
    await service.stop("smart-home");
    const stopped = service.get("smart-home");
    assert.equal(stopped?.runtime?.status, "stopped");
    assert.equal(stopped?.runtime?.stoppedReason, "manual");
    assert.equal(stopped?.runtime?.pid, undefined);
  } finally {
    await service.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true });
  }
});
