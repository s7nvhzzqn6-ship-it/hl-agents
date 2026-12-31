import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { checkPluginPermissions, type Tool } from "@hl/agent-core";
import type {
  SmartHomeDevice,
  SmartHomeDeviceChangedEvent,
  SmartHomeLightDevice,
  SmartHomeState,
} from "@hl/contracts";
import {
  PLUGIN_PROTOCOL_VERSION,
  createPluginServer,
  isJsonRpcNotification,
  isJsonRpcResponse,
  isRecord,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type PluginInitializeResult,
  type PluginToolResult,
} from "@hl/plugin-sdk";
import {
  DEFAULT_SMART_HOME_DEVICES,
  DEFAULT_SMART_HOME_LAYOUT,
  SMART_HOME_MANIFEST,
  SMART_HOME_TOOL_NAMES,
  SMART_HOME_UI_API,
  SimulatedBackend,
  createDefaultSmartHomeState,
  createSmartHomePlugin,
  getDeviceWorldPosition,
} from "@hl/plugin-smart-home";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-smart-home-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function dummyTool(name: string): Tool {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    risk: "read",
    idempotent: true,
    run: async () => ({ ok: true, content: name }),
  };
}

function changedDevices(messages: JsonRpcMessage[]): SmartHomeDevice[] {
  const devices: SmartHomeDevice[] = [];
  for (const message of messages) {
    if (!isJsonRpcNotification(message) || message.method !== "event" || !isRecord(message.params)) continue;
    if (message.params.type !== "device.changed") continue;
    const payload = message.params.payload;
    if (isRecord(payload) && isRecord(payload.device)) {
      devices.push(payload.device as unknown as SmartHomeDevice);
    }
  }
  return devices;
}

interface TestHarness {
  request(message: JsonRpcRequest): void;
  waitForResponse(id: number | string): Promise<JsonRpcResponse>;
  waitForEvent(type: string): Promise<JsonRpcNotification>;
  messages(): JsonRpcMessage[];
  stderr(): string;
  close(): Promise<number>;
}

function createHarness(dataDir: string): TestHarness {
  const input = new PassThrough();
  const output = new PassThrough();
  const errorStream = new PassThrough();
  let stderrText = "";
  errorStream.on("data", (chunk: Buffer | string) => {
    stderrText += chunk.toString();
  });

  const allMessages: JsonRpcMessage[] = [];
  let buffer = "";
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of [...listeners]) listener();
  };

  output.on("data", (chunk: Buffer | string) => {
    buffer += chunk.toString();
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        allMessages.push(JSON.parse(line) as JsonRpcMessage);
        notify();
      }
      index = buffer.indexOf("\n");
    }
  });

  let resolveExit: ((code: number) => void) | null = null;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const server = createPluginServer(createSmartHomePlugin(), {
    input,
    output,
    error: errorStream,
    exit: (code) => resolveExit?.(code),
  });

  const waitFor = <T>(predicate: () => T | undefined): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const check = (): void => {
        const value = predicate();
        if (value !== undefined) {
          clearTimeout(timer);
          listeners.delete(check);
          resolve(value);
        }
      };
      timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`timed out waiting for plugin output; stderr=${stderrText}`));
      }, 8_000);
      listeners.add(check);
      check();
    });
  };

  return {
    request(message) {
      input.write(JSON.stringify(message) + "\n");
    },
    waitForResponse(id) {
      return waitFor(() =>
        allMessages.find((message): message is JsonRpcResponse => isJsonRpcResponse(message) && message.id === id),
      );
    },
    waitForEvent(type) {
      return waitFor(() =>
        allMessages.find(
          (message): message is JsonRpcNotification =>
            isJsonRpcNotification(message) &&
            message.method === "event" &&
            isRecord(message.params) &&
            message.params.type === type,
        ),
      );
    },
    messages() {
      return allMessages;
    },
    stderr() {
      return stderrText;
    },
    async close() {
      server.close();
      return exitPromise;
    },
  };
}

function request(id: number, method: string, params?: unknown): JsonRpcRequest {
  return { jsonrpc: "2.0", id, method, params };
}

describe("smart-home manifest", () => {
  it("通过权限校验，工具名与 uiApi 与插件定义一致", () => {
    const manifestTools = SMART_HOME_MANIFEST.contributes?.tools ?? [];
    const report = checkPluginPermissions(
      SMART_HOME_MANIFEST,
      {
        tools: manifestTools.map((definition) => dummyTool(definition.name)),
        promptSection: SMART_HOME_MANIFEST.contributes?.promptSection ?? "",
      },
      { trustedIds: ["smart-home"] },
    );
    assert.equal(report.ok, true, JSON.stringify(report.violations));

    assert.deepEqual(
      manifestTools.map((definition) => definition.name).sort(),
      [...SMART_HOME_TOOL_NAMES].sort(),
    );
    assert.deepEqual([...SMART_HOME_TOOL_NAMES].sort(), [
      "smart_home_control",
      "smart_home_get_state",
      "smart_home_list_devices",
    ]);
    assert.deepEqual(SMART_HOME_MANIFEST.contributes?.uiApi, [...SMART_HOME_UI_API]);
    assert.deepEqual(
      [...SMART_HOME_UI_API],
      [
        "getState",
        "getHistory",
        "setDevice",
        "addDevice",
        "updateDevice",
        "removeDevice",
        "addRoom",
        "updateRoom",
        "removeRoom",
        "undo",
        "redo",
        "resetDefault",
      ],
    );

    const plugin = createSmartHomePlugin();
    assert.deepEqual(Object.keys(plugin.tools ?? {}).sort(), [...SMART_HOME_TOOL_NAMES].sort());
    assert.deepEqual(Object.keys(plugin.ui ?? {}).sort(), [...SMART_HOME_UI_API].sort());
    assert.equal(typeof plugin.onInitialize, "function");
  });
});

describe("smart-home default layout & devices", () => {
  it("8 个房间不重叠且都在 12m × 9m 户型内，家具位于房间内", () => {
    const layout = DEFAULT_SMART_HOME_LAYOUT;
    assert.equal(layout.width, 12);
    assert.equal(layout.depth, 9);
    assert.equal(layout.wallHeight, 2.8);
    assert.equal(layout.rooms.length, 8);

    const expectedRooms: Array<[string, string]> = [
      ["living", "客厅"],
      ["dining", "餐厅"],
      ["master", "主卧"],
      ["second", "次卧"],
      ["study", "书房"],
      ["kitchen", "厨房"],
      ["bath", "卫生间"],
      ["balcony", "阳台"],
    ];
    for (const [id, name] of expectedRooms) {
      const room = layout.rooms.find((candidate) => candidate.id === id);
      assert.ok(room, `missing room ${id}`);
      assert.equal(room.name, name);
    }

    const ids = new Set(layout.rooms.map((room) => room.id));
    assert.equal(ids.size, layout.rooms.length);

    const colors = new Set<string>();
    let totalArea = 0;
    for (const room of layout.rooms) {
      assert.ok(room.width > 0 && room.depth > 0, room.id);
      assert.ok(room.x >= 0 && room.z >= 0, room.id);
      assert.ok(room.x + room.width <= layout.width + 1e-9, room.id);
      assert.ok(room.z + room.depth <= layout.depth + 1e-9, room.id);
      assert.ok(typeof room.color === "string" && room.color.length > 0, room.id);
      colors.add(room.color ?? "");
      totalArea += room.width * room.depth;

      const furniture = room.furniture ?? [];
      assert.ok(furniture.length > 0, `${room.id} 缺少家具`);
      for (const item of furniture) {
        // 家具 x/z 为房间内局部坐标（0..room.width / 0..room.depth）
        assert.ok(item.width > 0 && item.depth > 0, `${room.id}/${item.kind}`);
        assert.ok(item.x - item.width / 2 >= -1e-9, `${room.id}/${item.kind} 越界 x-`);
        assert.ok(item.x + item.width / 2 <= room.width + 1e-9, `${room.id}/${item.kind} 越界 x+`);
        assert.ok(item.z - item.depth / 2 >= -1e-9, `${room.id}/${item.kind} 越界 z-`);
        assert.ok(item.z + item.depth / 2 <= room.depth + 1e-9, `${room.id}/${item.kind} 越界 z+`);
        if (item.height !== undefined) {
          assert.ok(item.height > 0 && item.height <= layout.wallHeight, `${room.id}/${item.kind} 高度异常`);
        }
      }
    }
    assert.equal(colors.size, layout.rooms.length, "房间颜色需互不相同");
    assert.ok(Math.abs(totalArea - layout.width * layout.depth) < 1e-6, "房间总面积应铺满户型");

    for (let i = 0; i < layout.rooms.length; i += 1) {
      for (let j = i + 1; j < layout.rooms.length; j += 1) {
        const a = layout.rooms[i]!;
        const b = layout.rooms[j]!;
        const overlapX = a.x < b.x + b.width - 1e-9 && b.x < a.x + a.width - 1e-9;
        const overlapZ = a.z < b.z + b.depth - 1e-9 && b.z < a.z + a.depth - 1e-9;
        assert.equal(overlapX && overlapZ, false, `房间重叠：${a.id} / ${b.id}`);
      }
    }
  });

  it("设备覆盖全部房间与四种类型，位置在房间边界内", () => {
    const layout = DEFAULT_SMART_HOME_LAYOUT;
    const devices = DEFAULT_SMART_HOME_DEVICES;
    assert.ok(devices.length >= 18, `设备数量过少：${devices.length}`);
    assert.equal(devices.length, createDefaultSmartHomeState().devices.length);

    const roomById = new Map(layout.rooms.map((room) => [room.id, room]));
    const seenIds = new Set<string>();
    const typeCounts: Record<string, number> = { light: 0, plug: 0, ac: 0, curtain: 0 };
    const roomDeviceCounts = new Map<string, number>();

    for (const device of devices) {
      assert.match(device.id, /^[a-z][a-z0-9_.]*$/, `设备 id 格式：${device.id}`);
      assert.equal(seenIds.has(device.id), false, `重复设备 id：${device.id}`);
      seenIds.add(device.id);
      assert.ok(device.name.length > 0, device.id);
      assert.ok(device.type in typeCounts, `未知设备类型：${device.type}`);
      typeCounts[device.type] = (typeCounts[device.type] ?? 0) + 1;
      roomDeviceCounts.set(device.roomId, (roomDeviceCounts.get(device.roomId) ?? 0) + 1);

      const room = roomById.get(device.roomId);
      assert.ok(room, `${device.id} 的 roomId 无效：${device.roomId}`);

      const worldPosition = getDeviceWorldPosition(device);
      assert.ok(worldPosition, `${device.id} 缺少世界坐标`);
      const [x, y, z] = worldPosition;
      const tolerance = 0.25;
      assert.ok(x >= room.x - tolerance && x <= room.x + room.width + tolerance, `${device.id} x 越界`);
      assert.ok(z >= room.z - tolerance && z <= room.z + room.depth + tolerance, `${device.id} z 越界`);
      assert.ok(y >= 0 && y <= layout.wallHeight + tolerance, `${device.id} y 越界`);

      // 所有设备都在 worldPosition 中携带世界坐标；窗帘的 position 是开合度
      assert.deepEqual(worldPosition, device.worldPosition, `${device.id} worldPosition 不一致`);
      if (device.type === "curtain") {
        assert.equal(typeof device.position, "number");
        assert.ok(device.position >= 0 && device.position <= 100, `${device.id} 开合度越界`);
        assert.ok(device.mount === "wall" || device.mount === "ceiling", `${device.id} mount`);
      } else {
        assert.equal("position" in device, false, `${device.id} 非窗帘设备不应有 position 字段`);
      }

      if (device.mount === "ceiling") assert.ok(y >= 2.2, `${device.id} 吸顶安装高度异常`);
      if (device.mount === "floor") assert.ok(y <= 0.6, `${device.id} 落地安装高度异常`);
      if (device.mount === "wall") assert.ok(y >= 1.2 && y <= 2.2, `${device.id} 壁挂安装高度异常`);

      if (device.type === "light") {
        assert.ok(device.brightness >= 0 && device.brightness <= 100, device.id);
        assert.ok(device.colorTempK >= 2700 && device.colorTempK <= 6500, device.id);
      } else if (device.type === "ac") {
        assert.ok(device.targetTemp >= 16 && device.targetTemp <= 30, device.id);
        assert.ok(["cool", "heat", "fan", "auto"].includes(device.mode), device.id);
      }
    }

    assert.ok(typeCounts.light! >= 8, `light 数量：${typeCounts.light}`);
    assert.ok(typeCounts.plug! >= 2, `plug 数量：${typeCounts.plug}`);
    assert.ok(typeCounts.ac! >= 2, `ac 数量：${typeCounts.ac}`);
    assert.ok(typeCounts.curtain! >= 2, `curtain 数量：${typeCounts.curtain}`);
    for (const room of layout.rooms) {
      assert.ok((roomDeviceCounts.get(room.id) ?? 0) >= 1, `${room.id} 没有设备`);
    }

    const onCount = devices.filter((device) => device.on).length;
    const offCount = devices.length - onCount;
    assert.ok(onCount > 0 && offCount > 0, "种子状态应同时包含开/关设备");
  });
});

describe("SimulatedBackend", () => {
  it("筛选与查询：支持房间 id/中文名、类型、开关状态", async () => {
    const dataDir = await makeTempDir();
    const backend = new SimulatedBackend({ dataDir });
    await backend.initialize();

    const state = await backend.getState();
    assert.equal(state.version, 1);
    assert.equal(state.devices.length, DEFAULT_SMART_HOME_DEVICES.length);
    assert.ok(state.updatedAt > 0);

    const byName = await backend.listDevices({ room: "客厅" });
    const byId = await backend.listDevices({ room: "living" });
    assert.equal(byName.length, 6);
    assert.deepEqual(
      byName.map((device) => device.id),
      byId.map((device) => device.id),
    );
    assert.ok(byName.every((device) => device.roomId === "living"));

    const livingLightsOn = await backend.listDevices({ room: "客厅", type: "light", on: true });
    assert.deepEqual(
      livingLightsOn.map((device) => device.id).sort(),
      ["living.ambient", "living.ceiling"],
    );
    const acs = await backend.listDevices({ type: "ac" });
    assert.equal(acs.length, 3);
    assert.ok(acs.every((device) => device.type === "ac"));
    const offDevices = await backend.listDevices({ on: false });
    assert.ok(offDevices.length > 0);
    assert.ok(offDevices.every((device) => !device.on));
    const unknownRoom = await backend.listDevices({ room: "地下室" });
    assert.equal(unknownRoom.length, 0);

    const bedside = await backend.getDevice("master.bedside");
    assert.equal(bedside?.name, "主卧床头灯");
    assert.equal(await backend.getDevice("ghost.device"), undefined);
  });

  it("applyPatch 校验边界：未知字段、类型错误、越界、非有限数、空 patch", async () => {
    const dataDir = await makeTempDir();
    const events: SmartHomeDevice[] = [];
    const backend = new SimulatedBackend({ dataDir, onChange: (device) => events.push(device) });
    await backend.initialize();
    const before = await backend.getState();

    const invalidCases: Array<[string, unknown]> = [
      ["living.ceiling", {}],
      ["living.ceiling", { brightness: 150 }],
      ["living.ceiling", { brightness: -1 }],
      ["living.ceiling", { brightness: Number.NaN }],
      ["living.ceiling", { brightness: Number.POSITIVE_INFINITY }],
      ["living.ceiling", { brightness: "80" }],
      ["living.ceiling", { colorTempK: 2000 }],
      ["living.ceiling", { colorTempK: 7000 }],
      ["living.ceiling", { on: "true" }],
      ["living.ceiling", { targetTemp: 24 }],
      ["living.ceiling", { brightness: 50, unknown: 1 }],
      ["living.tv_plug", { brightness: 50 }],
      ["living.tv_plug", { on: 1 }],
      ["living.ac", { targetTemp: 15 }],
      ["living.ac", { targetTemp: 31 }],
      ["living.ac", { targetTemp: "24" }],
      ["living.ac", { mode: "dry" }],
      ["living.ac", { mode: 1 }],
      ["living.ac", { position: 50 }],
      ["living.curtain", { position: 101 }],
      ["living.curtain", { position: -1 }],
      ["living.curtain", { position: "50" }],
      ["living.curtain", { brightness: 50 }],
      ["living.curtain", null],
      ["living.curtain", "on"],
      ["living.curtain", []],
    ];
    for (const [deviceId, patch] of invalidCases) {
      const result = await backend.applyPatch(deviceId, patch);
      assert.equal(result.ok, false, `${deviceId} ${JSON.stringify(patch)} 应被拒绝`);
      if (!result.ok) {
        assert.equal(result.code, "SMART_HOME_INVALID_PATCH");
        assert.ok(result.message.length > 0);
        assert.match(result.message, /[\u4e00-\u9fff]/, "错误信息应为中文");
      }
    }

    const missing = await backend.applyPatch("ghost.device", { on: true });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.code, "SMART_HOME_DEVICE_NOT_FOUND");
      assert.match(missing.message, /未找到设备/);
    }

    const after = await backend.getState();
    assert.equal(after.version, before.version, "失败的修改不应增加版本号");
    assert.equal(after.updatedAt, before.updatedAt, "失败的修改不应改变 updatedAt");
    assert.deepEqual(after.devices, before.devices);
    assert.equal(events.length, 0, "失败的修改不应触发 onChange");

    const stateFile = JSON.parse(await readFile(path.join(dataDir, "state.json"), "utf8")) as SmartHomeState;
    assert.equal(stateFile.version, 1);
    assert.equal(stateFile.devices.length, 22);
  });

  it("applyPatch 成功：更新字段、版本号、updatedAt、落盘并触发 onChange", async () => {
    const dataDir = await makeTempDir();
    const events: SmartHomeDevice[] = [];
    const backend = new SimulatedBackend({ dataDir, onChange: (device) => events.push(device) });
    await backend.initialize();
    const initial = await backend.getState();

    const lightResult = await backend.applyPatch("living.ceiling", {
      on: false,
      brightness: 35,
      colorTempK: 4500,
    });
    assert.equal(lightResult.ok, true);
    if (lightResult.ok) {
      const device = lightResult.device as SmartHomeLightDevice;
      assert.equal(device.id, "living.ceiling");
      assert.equal(device.on, false);
      assert.equal(device.brightness, 35);
      assert.equal(device.colorTempK, 4500);
    }
    assert.equal(events.length, 1);
    assert.equal(events[0]?.id, "living.ceiling");

    const acResult = await backend.applyPatch("living.ac", { targetTemp: 28, mode: "heat" });
    assert.equal(acResult.ok, true);
    if (acResult.ok) {
      assert.equal(acResult.device.type, "ac");
      if (acResult.device.type === "ac") {
        assert.equal(acResult.device.targetTemp, 28);
        assert.equal(acResult.device.mode, "heat");
      }
    }

    const curtainResult = await backend.applyPatch("balcony.curtain", { on: true, position: 55 });
    assert.equal(curtainResult.ok, true);
    if (curtainResult.ok) {
      assert.equal(curtainResult.device.type, "curtain");
      if (curtainResult.device.type === "curtain") {
        assert.equal(curtainResult.device.position, 55);
        assert.equal(curtainResult.device.on, true);
      }
    }

    // 边界值应被接受
    const edges = await backend.applyPatch("living.ceiling", { brightness: 0, colorTempK: 2700 });
    assert.equal(edges.ok, true);
    const edges2 = await backend.applyPatch("living.ceiling", { brightness: 100, colorTempK: 6500 });
    assert.equal(edges2.ok, true);
    const acEdges = await backend.applyPatch("living.ac", { targetTemp: 16, mode: "auto" });
    assert.equal(acEdges.ok, true);
    const acEdges2 = await backend.applyPatch("living.ac", { targetTemp: 30, mode: "cool" });
    assert.equal(acEdges2.ok, true);
    const curtainEdge = await backend.applyPatch("balcony.curtain", { position: 0 });
    assert.equal(curtainEdge.ok, true);
    const curtainEdge2 = await backend.applyPatch("balcony.curtain", { position: 100 });
    assert.equal(curtainEdge2.ok, true);
    const plugResult = await backend.applyPatch("living.tv_plug", { on: false });
    assert.equal(plugResult.ok, true);

    const state = await backend.getState();
    assert.equal(state.version, initial.version + 10);
    assert.ok(state.updatedAt >= initial.updatedAt);
    assert.equal(events.length, 10);
    assert.equal(events.at(-1)?.id, "living.tv_plug");

    const persisted = JSON.parse(await readFile(path.join(dataDir, "state.json"), "utf8")) as SmartHomeState;
    assert.equal(persisted.version, state.version);
    assert.equal(persisted.devices.find((device) => device.id === "living.ceiling")?.on, false);

    // 重新加载同一数据目录应保留上次状态
    const reloaded = new SimulatedBackend({ dataDir });
    await reloaded.initialize();
    const reloadedState = await reloaded.getState();
    assert.equal(reloadedState.version, state.version);
    const persistedLight = await reloaded.getDevice("living.ceiling");
    assert.equal(persistedLight?.type, "light");
    if (persistedLight?.type === "light") {
      assert.equal(persistedLight.brightness, 100);
      assert.equal(persistedLight.colorTempK, 6500);
    }
    const persistedCurtain = await reloaded.getDevice("balcony.curtain");
    assert.equal(persistedCurtain?.type, "curtain");
    if (persistedCurtain?.type === "curtain") {
      assert.equal(persistedCurtain.position, 100);
    }
  });

  it("缺失/损坏/户型不一致的状态文件会在初始化时回退为默认种子并落盘", async () => {
    const dataDir = await makeTempDir();
    const stateFile = path.join(dataDir, "state.json");

    // 文件缺失：初始化后应生成默认 state.json
    const missingBackend = new SimulatedBackend({ dataDir });
    await missingBackend.initialize();
    const seededText = await readFile(stateFile, "utf8");
    const seeded = JSON.parse(seededText) as SmartHomeState;
    assert.equal(seeded.layout.rooms.length, 8);
    assert.equal(seeded.devices.length, 22);
    assert.equal(seeded.version, 1);

    // 损坏 JSON
    await writeFile(stateFile, "{ not valid json", "utf8");
    const corruptBackend = new SimulatedBackend({ dataDir });
    await corruptBackend.initialize();
    const fromCorrupt = JSON.parse(await readFile(stateFile, "utf8")) as SmartHomeState;
    assert.equal(fromCorrupt.layout.rooms.length, 8);
    assert.equal(fromCorrupt.devices.length, 22);
    assert.equal(fromCorrupt.version, 1);

    // 户型版本不匹配（宽度被改）
    const mismatched = createDefaultSmartHomeState();
    mismatched.version = 9;
    mismatched.layout.width = 10;
    await writeFile(stateFile, JSON.stringify(mismatched), "utf8");
    const mismatchBackend = new SimulatedBackend({ dataDir });
    await mismatchBackend.initialize();
    const fromMismatch = await mismatchBackend.getState();
    assert.equal(fromMismatch.layout.width, 12);
    assert.equal(fromMismatch.version, 1, "户型不一致时应重置为种子状态");
    assert.equal(fromMismatch.devices.length, 22);

    // 合法但非默认（空设备）状态应被保留，而不是重置为默认
    const emptyDevices = { ...createDefaultSmartHomeState(), devices: [], version: 7 } as unknown;
    await writeFile(stateFile, JSON.stringify(emptyDevices), "utf8");
    const emptyDevicesBackend = new SimulatedBackend({ dataDir });
    await emptyDevicesBackend.initialize();
    const fromEmptyDevices = await emptyDevicesBackend.getState();
    assert.equal(fromEmptyDevices.devices.length, 0);
    assert.equal(fromEmptyDevices.version, 7);
    const saved = JSON.parse(await readFile(stateFile, "utf8")) as SmartHomeState;
    assert.equal(saved.devices.length, 0);
    assert.equal(saved.layout.width, 12);
  });
});

describe("smart-home plugin via createPluginServer", () => {
  it("initialize / tools / ui / events / 校验 / 持久化", async () => {
    const dataDir = await makeTempDir();
    const harness = createHarness(dataDir);
    try {
      harness.request(
        request(1, "initialize", {
          protocolVersion: 1,
          pluginId: "smart-home",
          dataDir,
          config: {},
        }),
      );
      const initResponse = await harness.waitForResponse(1);
      assert.equal(initResponse.error, undefined, JSON.stringify(initResponse.error));
      const init = initResponse.result as PluginInitializeResult;
      assert.equal(init.protocolVersion, PLUGIN_PROTOCOL_VERSION);
      assert.deepEqual([...init.tools].sort(), [...SMART_HOME_TOOL_NAMES].sort());
      assert.deepEqual(init.uiApi, [...SMART_HOME_UI_API]);

      // tools/call list_devices
      harness.request(request(2, "tools/call", { name: "smart_home_list_devices", args: {} }));
      const listResult = (await harness.waitForResponse(2)).result as PluginToolResult;
      assert.equal(listResult.ok, true);
      const listPayload = JSON.parse(listResult.content) as {
        count: number;
        devices: Array<Record<string, unknown>>;
      };
      assert.equal(listPayload.count, DEFAULT_SMART_HOME_DEVICES.length);
      assert.equal(listPayload.devices.length, listPayload.count);
      assert.ok(listPayload.devices.every((device) => typeof device.roomName === "string" && device.roomName.length > 0));
      assert.equal((listResult.meta as { devices: unknown[] }).devices.length, listPayload.count);

      // 带筛选的 list_devices
      harness.request(
        request(3, "tools/call", { name: "smart_home_list_devices", args: { room: "客厅", type: "light" } }),
      );
      const filteredResult = (await harness.waitForResponse(3)).result as PluginToolResult;
      assert.equal(filteredResult.ok, true);
      const filteredPayload = JSON.parse(filteredResult.content) as {
        count: number;
        devices: Array<{ roomId: string; type: string }>;
      };
      assert.equal(filteredPayload.count, 3);
      assert.ok(filteredPayload.devices.every((device) => device.roomId === "living" && device.type === "light"));

      // 非法筛选参数
      harness.request(request(4, "tools/call", { name: "smart_home_list_devices", args: { type: "fan" } }));
      const badArgs = (await harness.waitForResponse(4)).result as PluginToolResult;
      assert.equal(badArgs.ok, false);
      assert.equal(badArgs.error?.code, "SMART_HOME_INVALID_ARGS");

      // tools/call control：灯亮度改到 80，成功 + 事件
      harness.request(
        request(5, "tools/call", {
          name: "smart_home_control",
          args: { deviceId: "living.ceiling", brightness: 80 },
        }),
      );
      const controlResult = (await harness.waitForResponse(5)).result as PluginToolResult;
      assert.equal(controlResult.ok, true);
      assert.match(controlResult.content, /已更新「客厅主灯」/);
      assert.match(controlResult.content, /"brightness":80/);
      const controlledDevice = (controlResult.meta as { device: SmartHomeDevice }).device;
      assert.equal(controlledDevice.id, "living.ceiling");
      assert.equal(controlledDevice.type, "light");
      if (controlledDevice.type === "light") assert.equal(controlledDevice.brightness, 80);

      const changedEvent = await harness.waitForEvent("device.changed");
      const eventPayload = (changedEvent.params as { payload: SmartHomeDeviceChangedEvent }).payload;
      assert.equal(eventPayload.device.id, "living.ceiling");
      if (eventPayload.device.type === "light") assert.equal(eventPayload.device.brightness, 80);

      const messagesAfterControl = harness.messages();
      const eventIndex = messagesAfterControl.findIndex(
        (message) => isJsonRpcNotification(message) && message.method === "event" && (message.params as { type?: string })?.type === "device.changed",
      );
      const responseIndex = messagesAfterControl.findIndex(
        (message) => isJsonRpcResponse(message) && message.id === 5,
      );
      assert.ok(eventIndex >= 0 && responseIndex > eventIndex, "device.changed 事件应在工具响应前推送");

      // 嵌套 patch 写法：空调
      harness.request(
        request(6, "tools/call", {
          name: "smart_home_control",
          args: { deviceId: "living.ac", patch: { targetTemp: 22, mode: "fan" } },
        }),
      );
      const acResult = (await harness.waitForResponse(6)).result as PluginToolResult;
      assert.equal(acResult.ok, true);
      const acDevice = (acResult.meta as { device: SmartHomeDevice }).device;
      assert.equal(acDevice.type, "ac");
      if (acDevice.type === "ac") {
        assert.equal(acDevice.targetTemp, 22);
        assert.equal(acDevice.mode, "fan");
      }

      // 非法亮度 150
      harness.request(
        request(7, "tools/call", {
          name: "smart_home_control",
          args: { deviceId: "living.ceiling", brightness: 150 },
        }),
      );
      const invalidBrightness = (await harness.waitForResponse(7)).result as PluginToolResult;
      assert.equal(invalidBrightness.ok, false);
      assert.equal(invalidBrightness.error?.code, "SMART_HOME_INVALID_PATCH");
      assert.equal(invalidBrightness.error?.retryable, false);
      assert.ok(invalidBrightness.error?.message && invalidBrightness.content.includes(invalidBrightness.error.message));
      assert.match(invalidBrightness.content, /brightness/);

      // 插座不支持 brightness 字段
      harness.request(
        request(8, "tools/call", {
          name: "smart_home_control",
          args: { deviceId: "living.tv_plug", brightness: 50 },
        }),
      );
      const wrongFieldForPlug = (await harness.waitForResponse(8)).result as PluginToolResult;
      assert.equal(wrongFieldForPlug.ok, false);
      assert.equal(wrongFieldForPlug.error?.code, "SMART_HOME_INVALID_PATCH");
      assert.match(wrongFieldForPlug.content, /不支持字段/);

      // 空 patch
      harness.request(
        request(9, "tools/call", {
          name: "smart_home_control",
          args: { deviceId: "living.ceiling" },
        }),
      );
      const emptyPatch = (await harness.waitForResponse(9)).result as PluginToolResult;
      assert.equal(emptyPatch.ok, false);
      assert.equal(emptyPatch.error?.code, "SMART_HOME_INVALID_PATCH");

      // 未知设备（工具）
      harness.request(
        request(10, "tools/call", {
          name: "smart_home_control",
          args: { deviceId: "ghost.device", on: true },
        }),
      );
      const unknownToolDevice = (await harness.waitForResponse(10)).result as PluginToolResult;
      assert.equal(unknownToolDevice.ok, false);
      assert.equal(unknownToolDevice.error?.code, "SMART_HOME_DEVICE_NOT_FOUND");

      // get_state 指定未知设备
      harness.request(
        request(11, "tools/call", { name: "smart_home_get_state", args: { deviceId: "ghost.device" } }),
      );
      const getUnknown = (await harness.waitForResponse(11)).result as PluginToolResult;
      assert.equal(getUnknown.ok, false);
      assert.equal(getUnknown.error?.code, "SMART_HOME_DEVICE_NOT_FOUND");

      // get_state 完整状态
      harness.request(request(12, "tools/call", { name: "smart_home_get_state", args: {} }));
      const fullStateResult = (await harness.waitForResponse(12)).result as PluginToolResult;
      assert.equal(fullStateResult.ok, true);
      const fullState = JSON.parse(fullStateResult.content) as SmartHomeState;
      assert.equal(fullState.layout.rooms.length, 8);
      assert.equal(fullState.devices.length, 22);
      assert.equal((fullStateResult.meta as { state: SmartHomeState }).state.version, fullState.version);

      // ui/call getState 反映工具修改
      harness.request(request(13, "ui/call", { method: "getState", params: {} }));
      const uiState = (await harness.waitForResponse(13)).result as SmartHomeState;
      assert.equal(uiState.layout.rooms.length, 8);
      const uiLight = uiState.devices.find((device) => device.id === "living.ceiling");
      assert.equal(uiLight?.type, "light");
      if (uiLight?.type === "light") assert.equal(uiLight.brightness, 80);
      const uiAc = uiState.devices.find((device) => device.id === "living.ac");
      assert.equal(uiAc?.type, "ac");
      if (uiAc?.type === "ac") {
        assert.equal(uiAc.targetTemp, 22);
        assert.equal(uiAc.mode, "fan");
      }
      assert.equal(uiState.version, 3);

      // ui/call setDevice：窗帘开合度
      harness.request(
        request(14, "ui/call", {
          method: "setDevice",
          params: { deviceId: "balcony.curtain", patch: { position: 30 } },
        }),
      );
      const setCurtainResponse = await harness.waitForResponse(14);
      assert.equal(setCurtainResponse.error, undefined, JSON.stringify(setCurtainResponse.error));
      const setCurtainResult = setCurtainResponse.result as { device: SmartHomeDevice };
      assert.equal(setCurtainResult.device.id, "balcony.curtain");
      assert.equal(setCurtainResult.device.type, "curtain");
      if (setCurtainResult.device.type === "curtain") {
        assert.equal(setCurtainResult.device.position, 30);
      }

      const curtainEvents = changedDevices(harness.messages()).filter((device) => device.id === "balcony.curtain");
      assert.equal(curtainEvents.length, 1);
      const curtainEvent = curtainEvents[0];
      assert.equal(curtainEvent?.type, "curtain");
      if (curtainEvent?.type === "curtain") assert.equal(curtainEvent.position, 30);

      // ui/call 未知设备 → JSON-RPC error
      harness.request(
        request(15, "ui/call", {
          method: "setDevice",
          params: { deviceId: "ghost.device", patch: { on: true } },
        }),
      );
      const unknownUiResponse = await harness.waitForResponse(15);
      assert.equal(unknownUiResponse.result, undefined);
      assert.ok(unknownUiResponse.error, "未知设备应返回 JSON-RPC error");
      assert.match(unknownUiResponse.error?.message ?? "", /未找到设备/);

      // ui/call 非法 patch → JSON-RPC error
      harness.request(
        request(16, "ui/call", {
          method: "setDevice",
          params: { deviceId: "living.ceiling", patch: { brightness: 999 } },
        }),
      );
      const invalidUiResponse = await harness.waitForResponse(16);
      assert.equal(invalidUiResponse.result, undefined);
      assert.ok(invalidUiResponse.error);
      assert.match(invalidUiResponse.error?.message ?? "", /brightness/);

      // 校验失败不应产生新事件
      assert.equal(changedDevices(harness.messages()).length, 3);

      // 持久化文件已写入最新状态
      const persisted = JSON.parse(await readFile(path.join(dataDir, "state.json"), "utf8")) as SmartHomeState;
      assert.equal(persisted.version, 4);
      const persistedLight = persisted.devices.find((device) => device.id === "living.ceiling");
      assert.equal(persistedLight?.type, "light");
      if (persistedLight?.type === "light") assert.equal(persistedLight.brightness, 80);
      const persistedCurtain = persisted.devices.find((device) => device.id === "balcony.curtain");
      assert.equal(persistedCurtain?.type, "curtain");
      if (persistedCurtain?.type === "curtain") assert.equal(persistedCurtain.position, 30);
    } finally {
      const exitCode = await harness.close();
      assert.equal(exitCode, 0);
    }

    // 重启插件服务进程（同一 dataDir）：状态应保留
    const restarted = createHarness(dataDir);
    try {
      restarted.request(
        request(1, "initialize", {
          protocolVersion: 1,
          pluginId: "smart-home",
          dataDir,
          config: {},
        }),
      );
      const initResponse = await restarted.waitForResponse(1);
      assert.equal(initResponse.error, undefined, JSON.stringify(initResponse.error));
      assert.deepEqual(
        [...((initResponse.result as PluginInitializeResult).tools)].sort(),
        [...SMART_HOME_TOOL_NAMES].sort(),
      );

      restarted.request(request(2, "ui/call", { method: "getState", params: {} }));
      const state = (await restarted.waitForResponse(2)).result as SmartHomeState;
      assert.equal(state.version, 4);
      assert.equal(state.devices.length, 22);
      const light = state.devices.find((device) => device.id === "living.ceiling");
      assert.equal(light?.type, "light");
      if (light?.type === "light") {
        assert.equal(light.brightness, 80);
        assert.equal(light.on, true);
      }
      const curtain = state.devices.find((device) => device.id === "balcony.curtain");
      assert.equal(curtain?.type, "curtain");
      if (curtain?.type === "curtain") assert.equal(curtain.position, 30);
      const ac = state.devices.find((device) => device.id === "living.ac");
      assert.equal(ac?.type, "ac");
      if (ac?.type === "ac") assert.equal(ac.targetTemp, 22);
    } finally {
      await restarted.close();
    }
  });

  it("ping 返回 JSON 响应", async () => {
    const dataDir = await makeTempDir();
    const harness = createHarness(dataDir);
    try {
      harness.request(request(1, "ping"));
      const response = await harness.waitForResponse(1);
      assert.equal(response.error, undefined);
      const result = response.result as { ok: boolean; ts: number };
      assert.equal(result.ok, true);
      assert.equal(typeof result.ts, "number");
    } finally {
      await harness.close();
    }
  });
});
