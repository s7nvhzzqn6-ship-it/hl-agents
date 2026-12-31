import { afterEach, describe, it } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  SmartHomeDevice,
  SmartHomeHistorySummary,
  SmartHomeRoom,
  SmartHomeState,
  SmartHomeStateChangedEvent,
} from "@hl/contracts";
import {
  DEFAULT_SMART_HOME_DEVICES,
  DEFAULT_SMART_HOME_LAYOUT,
  MAX_DEVICES,
  MAX_HISTORY,
  MAX_ROOMS,
  ROOM_PALETTE,
  SimulatedBackend,
  checkLayoutInvariants,
  clampDeviceToRoom,
  createDefaultSmartHomeState,
  findRoomAt,
  roomContainsPoint,
  roomsOverlap,
  round2,
  snap,
  smartHomeDeviceSchema,
  zodErrorMessage,
} from "@hl/plugin-smart-home";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-smart-home-history-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function assertLayoutDevicesEqual(actual: SmartHomeState, expected: SmartHomeState): void {
  assert.deepEqual(actual.layout, expected.layout);
  assert.deepEqual(actual.devices, expected.devices);
}

async function freshBackend(
  options: Omit<ConstructorParameters<typeof SimulatedBackend>[0], "dataDir"> = {},
): Promise<{ dataDir: string; backend: SimulatedBackend }> {
  const dataDir = await makeTempDir();
  const backend = new SimulatedBackend({ dataDir, ...options });
  await backend.initialize();
  return { dataDir, backend };
}

async function addRoom1(backend: SimulatedBackend, expectedRevision = 0): Promise<SmartHomeState> {
  const result = await backend.addRoom(
    { name: "书房2", x: 12, z: 0, width: 2, depth: 2, expectedRevision },
    expectedRevision,
  );
  assert.equal(result.ok, true, result.ok ? "" : result.message);
  return result.state;
}

describe("smart-home zod 校验", () => {
  it("拒绝未知字段、越界、非法颜色、空名称、空 patch", async () => {
    const { backend } = await freshBackend();

    const unknownKey = await backend.addDevice({
      roomId: "living",
      type: "plug",
      expectedRevision: 0,
      extra: true,
    } as never);
    assert.equal(unknownKey.ok, false);
    if (!unknownKey.ok) {
      assert.equal(unknownKey.code, "SMART_HOME_INVALID_ARGS");
      assert.match(unknownKey.message, /未识别的字段/);
    }

    const emptyName = await backend.addRoom({
      name: "   ",
      x: 12,
      z: 0,
      width: 1,
      depth: 1,
      expectedRevision: 0,
    });
    assert.equal(emptyName.ok, false);
    if (!emptyName.ok) {
      assert.equal(emptyName.code, "SMART_HOME_INVALID_ARGS");
      assert.match(emptyName.message, /参数校验失败/);
      assert.match(emptyName.message, /名称/);
    }

    const badColor = await backend.addRoom({
      name: "新房间",
      x: 12,
      z: 0,
      width: 1,
      depth: 1,
      color: "red",
      expectedRevision: 0,
    });
    assert.equal(badColor.ok, false);
    if (!badColor.ok) {
      assert.equal(badColor.code, "SMART_HOME_INVALID_ARGS");
      assert.match(badColor.message, /color/);
    }

    const outOfRange = await backend.addRoom({
      name: "越界",
      x: 61,
      z: 0,
      width: 1,
      depth: 1,
      expectedRevision: 0,
    });
    assert.equal(outOfRange.ok, false);
    if (!outOfRange.ok) assert.equal(outOfRange.code, "SMART_HOME_INVALID_ARGS");
    assert.match(outOfRange.ok ? "" : outOfRange.message, /参数校验失败：x/);

    const emptyPatch = await backend.updateDevice("living.ceiling", {} as never, 0);
    assert.equal(emptyPatch.ok, false);
    if (!emptyPatch.ok) {
      assert.equal(emptyPatch.code, "SMART_HOME_INVALID_ARGS");
      assert.match(emptyPatch.message, /至少需要提供/);
    }

    const unknownUpdateKey = await backend.updateDevice(
      "living.ceiling",
      { color: "#000000" } as never,
      0,
    );
    assert.equal(unknownUpdateKey.ok, false);
    if (!unknownUpdateKey.ok) {
      assert.equal(unknownUpdateKey.code, "SMART_HOME_INVALID_ARGS");
      assert.match(unknownUpdateKey.message, /未识别的字段/);
    }

    const missingRevision = await backend.addDevice({
      roomId: "living",
      type: "plug",
    } as never);
    assert.equal(missingRevision.ok, false);
    if (!missingRevision.ok) {
      assert.equal(missingRevision.code, "SMART_HOME_INVALID_ARGS");
      assert.equal(missingRevision.message, "缺少 expectedRevision");
    }

    const parsed = smartHomeDeviceSchema.safeParse({ ...DEFAULT_SMART_HOME_DEVICES[0], extra: 1 });
    assert.equal(parsed.success, false);
    if (!parsed.success) {
      assert.match(zodErrorMessage(parsed.error), /^参数校验失败：/);
    }
  });

  it("布局纯函数：重叠、包含、吸附、边界裁剪", () => {
    const layout = DEFAULT_SMART_HOME_LAYOUT;
    const living = layout.rooms.find((room) => room.id === "living")!;
    const dining = layout.rooms.find((room) => room.id === "dining")!;
    const ghost: SmartHomeRoom = {
      id: "ghost",
      name: "幽灵",
      x: 5,
      z: 4,
      width: 2,
      depth: 2,
    };
    assert.equal(roomsOverlap(living, dining), false);
    assert.equal(roomsOverlap(living, ghost), true);
    assert.equal(roomContainsPoint(living, 6, 4.5), true);
    assert.equal(roomContainsPoint(living, 6.2, 4.5), false);
    assert.equal(findRoomAt(layout.rooms, 1, 1)?.id, "living");
    assert.equal(findRoomAt(layout.rooms, 100, 100), undefined);
    assert.equal(round2(1.2345), 1.23);
    assert.equal(snap(1.26, 0.1), 1.3);

    const clamped = clampDeviceToRoom(living, [10, 9, -5], layout.wallHeight);
    assert.deepEqual(clamped, [5.95, 3.1, 0.05]);
    assert.equal(checkLayoutInvariants(layout, DEFAULT_SMART_HOME_DEVICES).length, 0);
    const brokenLayout = structuredClone(layout);
    brokenLayout.rooms.push({ ...ghost, id: "ghost2" });
    assert.ok(checkLayoutInvariants(brokenLayout, []).length > 0);
  });
});

describe("smart-home 结构编辑", () => {
  it("房间：添加、默认颜色、自动扩展户型、重叠/越界拒绝", async () => {
    const { backend } = await freshBackend();
    const before = await backend.getState();
    const result = await backend.addRoom(
      { name: "书房2", x: 12, z: 0, width: 2.4, depth: 2, expectedRevision: 0 },
      0,
    );
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.room.id, "room-1");
    assert.equal(result.room.name, "书房2");
    assert.equal(result.room.color, ROOM_PALETTE[before.layout.rooms.length % ROOM_PALETTE.length]);
    assert.equal(result.state.layout.width, 14.5); // ceil0.5(14.4)
    assert.equal(result.state.layout.depth, 9);
    assert.equal(result.state.structuralRevision, 1);
    assert.equal(result.state.version, before.version + 1);
    assert.equal(result.state.schemaVersion, 2);

    const overlap = await backend.addRoom(
      { name: "重叠", x: 12.5, z: 0, width: 1, depth: 1, expectedRevision: 1 },
      1,
    );
    assert.equal(overlap.ok, false);
    if (!overlap.ok) {
      assert.equal(overlap.code, "SMART_HOME_ROOM_OVERLAP");
      assert.match(overlap.message, /房间「重叠」与「书房2」重叠/);
    }

    const outOfBounds = await backend.addRoom(
      { name: "越界房间", x: 59, z: 0, width: 2, depth: 1, expectedRevision: 1 },
      1,
    );
    assert.equal(outOfBounds.ok, false);
    if (!outOfBounds.ok) assert.equal(outOfBounds.code, "SMART_HOME_INVALID_PATCH");

    const summary = await backend.getHistory();
    assert.equal(summary.structuralRevision, 1);
    assert.equal(summary.canUndo, true);
    assert.equal(summary.undoLabel, "添加房间「书房2」");
  });

  it("设备：默认值/名称/唯一 id/位置校验/重命名/跨房间/安装方式", async () => {
    const { backend } = await freshBackend();
    await addRoom1(backend, 0);

    const first = await backend.addDevice({ roomId: "room-1", type: "light", expectedRevision: 1 }, 1);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.device.id, "room-1.light-1");
    assert.equal(first.device.name, "书房2灯");
    assert.deepEqual(first.device.worldPosition, [13, 2.55, 1]);
    assert.equal(first.device.mount, "ceiling");
    assert.equal(first.device.type, "light");
    if (first.device.type === "light") {
      assert.equal(first.device.on, false);
      assert.equal(first.device.brightness, 80);
      assert.equal(first.device.colorTempK, 4000);
    }
    assert.equal(first.state.structuralRevision, 2);

    const second = await backend.addDevice(
      { roomId: "room-1", type: "light", expectedRevision: 2 },
      2,
    );
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.device.id, "room-1.light-2");
    assert.equal(second.device.name, "书房2灯 2");

    const floorPlug = await backend.addDevice(
      {
        roomId: "room-1",
        type: "plug",
        name: "  地插  ",
        worldPosition: [13.5, 0.3, 1.5],
        expectedRevision: 3,
      },
      3,
    );
    assert.equal(floorPlug.ok, true);
    if (!floorPlug.ok) return;
    assert.equal(floorPlug.device.id, "room-1.plug-1");
    assert.equal(floorPlug.device.name, "地插");
    assert.equal(floorPlug.device.mount, "floor");
    assert.deepEqual(floorPlug.device.worldPosition, [13.5, 0.3, 1.5]);

    const ac = await backend.addDevice(
      { roomId: "room-1", type: "ac", worldPosition: [13, 1.8, 1], expectedRevision: 4 },
      4,
    );
    assert.equal(ac.ok, true);
    if (!ac.ok) return;
    assert.equal(ac.device.mount, "wall");
    if (ac.device.type === "ac") {
      assert.equal(ac.device.targetTemp, 25);
      assert.equal(ac.device.mode, "cool");
    }

    const curtain = await backend.addDevice(
      { roomId: "room-1", type: "curtain", expectedRevision: 5 },
      5,
    );
    assert.equal(curtain.ok, true);
    if (!curtain.ok) return;
    assert.equal(curtain.device.mount, "wall");
    if (curtain.device.type === "curtain") assert.equal(curtain.device.position, 0);

    const outside = await backend.addDevice(
      { roomId: "room-1", type: "plug", worldPosition: [11.5, 1.5, 1], expectedRevision: 6 },
      6,
    );
    assert.equal(outside.ok, false);
    if (!outside.ok) {
      assert.equal(outside.code, "SMART_HOME_INVALID_PATCH");
      assert.equal(outside.message, "设备位置必须在房间「书房2」内");
    }

    const tooHigh = await backend.addDevice(
      { roomId: "room-1", type: "plug", worldPosition: [13, 5, 1], expectedRevision: 6 },
      6,
    );
    assert.equal(tooHigh.ok, false);
    if (!tooHigh.ok) assert.equal(tooHigh.code, "SMART_HOME_INVALID_PATCH");

    const missingRoom = await backend.addDevice(
      { roomId: "ghost-room", type: "plug", expectedRevision: 6 },
      6,
    );
    assert.equal(missingRoom.ok, false);
    if (!missingRoom.ok) {
      assert.equal(missingRoom.code, "SMART_HOME_ROOM_NOT_FOUND");
      assert.match(missingRoom.message, /未找到房间/);
    }

    // 重命名
    const beforeRename = await backend.getState();
    const renamed = await backend.updateDevice(
      "room-1.light-1",
      { name: "  新名字  " },
      6,
    );
    assert.equal(renamed.ok, true);
    if (!renamed.ok) return;
    assert.equal(renamed.device.name, "新名字");
    assert.equal(renamed.state.structuralRevision, 7);
    const summaryRename = await backend.getHistory();
    assert.equal(summaryRename.undoLabel, "重命名设备「书房2灯」");

    // 仅移动位置（含两位小数取整）
    const moved = await backend.updateDevice(
      "room-1.light-1",
      { worldPosition: [12.5, 2, 1.5] },
      7,
    );
    assert.equal(moved.ok, true);
    if (!moved.ok) return;
    assert.deepEqual(moved.device.worldPosition, [12.5, 2, 1.5]);
    assert.equal(moved.device.mount, "ceiling");
    const summaryMove = await backend.getHistory();
    assert.equal(summaryMove.undoLabel, "移动设备「新名字」");

    // 跨房间移动：自动落到目标房间中心，保留 y
    const movedRoom = await backend.updateDevice("room-1.light-1", { roomId: "dining" }, 8);
    assert.equal(movedRoom.ok, true);
    if (!movedRoom.ok) return;
    assert.equal(movedRoom.device.roomId, "dining");
    assert.deepEqual(movedRoom.device.worldPosition, [7.5, 2, 2.25]);
    assert.equal(movedRoom.state.structuralRevision, 9);
    const summaryCross = await backend.getHistory();
    assert.equal(summaryCross.undoLabel, "调整设备「新名字」");

    // 位置必须在某个房间内；显式 roomId 与位置不匹配拒绝
    const noRoom = await backend.updateDevice(
      "room-1.plug-1",
      { worldPosition: [100, 1, 100] },
      9,
    );
    assert.equal(noRoom.ok, false);
    if (!noRoom.ok) {
      assert.equal(noRoom.code, "SMART_HOME_INVALID_PATCH");
      assert.equal(noRoom.message, "设备位置必须在某个房间内");
    }
    const mismatch = await backend.updateDevice(
      "room-1.plug-1",
      { roomId: "dining", worldPosition: [13.5, 1.5, 1.5] },
      9,
    );
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) {
      assert.equal(mismatch.code, "SMART_HOME_INVALID_PATCH");
      assert.match(mismatch.message, /设备位置必须在房间「餐厅」内/);
    }

    // 安装方式修改
    const mountChanged = await backend.updateDevice("room-1.plug-1", { mount: "wall" }, 9);
    assert.equal(mountChanged.ok, true);
    if (!mountChanged.ok) return;
    assert.equal(mountChanged.device.mount, "wall");
    assert.equal(mountChanged.state.structuralRevision, 10);

    const ghostDevice = await backend.updateDevice("ghost.device", { name: "x" }, 10);
    assert.equal(ghostDevice.ok, false);
    if (!ghostDevice.ok) assert.equal(ghostDevice.code, "SMART_HOME_DEVICE_NOT_FOUND");
    void beforeRename;
  });

  it("设备与房间上限", async () => {
    const dataDir = await makeTempDir();
    const layout = structuredClone(DEFAULT_SMART_HOME_LAYOUT);
    const devices: SmartHomeDevice[] = [];
    for (let i = 0; i < MAX_DEVICES; i += 1) {
      devices.push({
        id: `living.plug-${i + 1}`,
        name: `插座 ${i + 1}`,
        roomId: "living",
        type: "plug",
        worldPosition: [3, 1.5, 2],
        mount: "wall",
        on: false,
      });
    }
    const fullState: SmartHomeState = {
      schemaVersion: 2,
      version: 1,
      structuralRevision: 0,
      layout,
      devices,
      updatedAt: 1000,
    };
    await writeFile(path.join(dataDir, "state.json"), JSON.stringify(fullState), "utf8");
    const backend = new SimulatedBackend({ dataDir });
    await backend.initialize();
    const tooManyDevices = await backend.addDevice(
      { roomId: "living", type: "plug", expectedRevision: 0 },
      0,
    );
    assert.equal(tooManyDevices.ok, false);
    if (!tooManyDevices.ok) assert.equal(tooManyDevices.code, "SMART_HOME_LIMIT_EXCEEDED");

    const roomDir = await makeTempDir();
    const rooms: SmartHomeRoom[] = [];
    for (let i = 0; i < MAX_ROOMS; i += 1) {
      const col = i % 8;
      const row = Math.floor(i / 8);
      rooms.push({
        id: `room-${i + 1}`,
        name: `房间${i + 1}`,
        x: col,
        z: row,
        width: 1,
        depth: 1,
        color: ROOM_PALETTE[i % ROOM_PALETTE.length],
      });
    }
    const fullRooms: SmartHomeState = {
      schemaVersion: 2,
      version: 1,
      structuralRevision: 0,
      layout: { width: 20, depth: 10, wallHeight: 2.8, rooms },
      devices: [],
      updatedAt: 1000,
    };
    await writeFile(path.join(roomDir, "state.json"), JSON.stringify(fullRooms), "utf8");
    const roomBackend = new SimulatedBackend({ dataDir: roomDir });
    await roomBackend.initialize();
    const tooManyRooms = await roomBackend.addRoom(
      { name: "多余房间", x: 10, z: 0, width: 1, depth: 1, expectedRevision: 0 },
      0,
    );
    assert.equal(tooManyRooms.ok, false);
    if (!tooManyRooms.ok) assert.equal(tooManyRooms.code, "SMART_HOME_LIMIT_EXCEEDED");
  });

  it("房间：更新重叠拒绝、尺寸收缩裁剪设备、移动设备跟随、删除非空拒绝与空房间删除", async () => {
    const { backend } = await freshBackend();
    const initial = await backend.getState();
    await addRoom1(backend, 0);
    const withDevice = await backend.addDevice(
      {
        roomId: "room-1",
        type: "plug",
        worldPosition: [13.9, 1.5, 1.9],
        expectedRevision: 1,
      },
      1,
    );
    assert.equal(withDevice.ok, true);

    const overlap = await backend.updateRoom("living", { x: 5 }, 2);
    assert.equal(overlap.ok, false);
    if (!overlap.ok) {
      assert.equal(overlap.code, "SMART_HOME_ROOM_OVERLAP");
      assert.match(overlap.message, /重叠/);
    }
    const outOfBounds = await backend.updateRoom("room-1", { x: 59, width: 2 }, 2);
    assert.equal(outOfBounds.ok, false);
    if (!outOfBounds.ok) assert.equal(outOfBounds.code, "SMART_HOME_INVALID_PATCH");

    // 名称/颜色/尺寸：调整房间
    const renamed = await backend.updateRoom("room-1", { name: "小书房", color: "#112233" }, 2);
    assert.equal(renamed.ok, true);
    if (!renamed.ok) return;
    assert.equal(renamed.room.name, "小书房");
    assert.equal(renamed.room.color, "#112233");
    assert.equal(renamed.state.structuralRevision, 3);
    assert.equal((await backend.getHistory()).undoLabel, "调整房间「书房2」");

    // 收缩尺寸：设备被裁剪进新边界
    const resized = await backend.updateRoom("room-1", { width: 1.2 }, 3);
    assert.equal(resized.ok, true);
    if (!resized.ok) return;
    assert.equal(resized.state.structuralRevision, 4);
    assert.equal((await backend.getHistory()).undoLabel, "调整房间「小书房」");
    const clampedDevice = resized.state.devices.find((device) => device.id === "room-1.plug-1");
    assert.deepEqual(clampedDevice?.worldPosition, [13.15, 1.5, 1.9]);

    // 撤销收缩恢复设备精确位置
    const undoResize = await backend.undo(4);
    assert.equal(undoResize.ok, true);
    if (!undoResize.ok) return;
    assert.equal(undoResize.undoneLabel, "调整房间「小书房」");
    const restored = undoResize.state.devices.find((device) => device.id === "room-1.plug-1");
    assert.deepEqual(restored?.worldPosition, [13.9, 1.5, 1.9]);
    assert.equal(undoResize.state.layout.rooms.find((room) => room.id === "room-1")?.width, 2);
    assert.equal(undoResize.state.structuralRevision, 5);

    // 重做裁剪
    const redoResize = await backend.redo(5);
    assert.equal(redoResize.ok, true);
    if (!redoResize.ok) return;
    assert.equal(redoResize.redoneLabel, "调整房间「小书房」");
    assert.deepEqual(
      redoResize.state.devices.find((device) => device.id === "room-1.plug-1")?.worldPosition,
      [13.15, 1.5, 1.9],
    );

    // 移动房间：设备跟着平移（边界设备被裁剪）
    const beforeMove = redoResize.state;
    const moved = await backend.updateRoom("room-1", { x: 12.5 }, 6);
    assert.equal(moved.ok, true);
    if (!moved.ok) return;
    assert.equal((await backend.getHistory()).undoLabel, "移动房间「小书房」");
    assert.deepEqual(
      moved.state.devices.find((device) => device.id === "room-1.plug-1")?.worldPosition,
      [13.65, 1.5, 1.9],
    );

    // 撤销移动精确恢复（含设备位置与房间坐标）
    const undoMove = await backend.undo(7);
    assert.equal(undoMove.ok, true);
    if (!undoMove.ok) return;
    assert.deepEqual(undoMove.state.layout, beforeMove.layout);
    assert.deepEqual(undoMove.state.devices, beforeMove.devices);
    // 再撤销裁剪 + 重命名，回到添加设备后状态
    const undoResize2 = await backend.undo(8);
    assert.equal(undoResize2.ok, true);
    if (!undoResize2.ok) return;
    const undoRename = await backend.undo(9);
    assert.equal(undoRename.ok, true);
    if (!undoRename.ok) return;
    assert.equal(undoRename.state.layout.rooms.find((room) => room.id === "room-1")?.name, "书房2");
    assert.deepEqual(
      undoRename.state.devices.find((device) => device.id === "room-1.plug-1")?.worldPosition,
      [13.9, 1.5, 1.9],
    );

    // 删除非空房间拒绝
    const notEmpty = await backend.removeRoom("room-1", 10);
    assert.equal(notEmpty.ok, false);
    if (!notEmpty.ok) {
      assert.equal(notEmpty.code, "SMART_HOME_ROOM_NOT_EMPTY");
      assert.match(notEmpty.message, /还有 1 台设备/);
    }

    // 删除空房间 + 撤销/重做恢复户型宽度
    const deleteDevice = await backend.removeDevice("room-1.plug-1", 10);
    assert.equal(deleteDevice.ok, true);
    if (!deleteDevice.ok) return;
    const removeRoom = await backend.removeRoom("room-1", 11);
    assert.equal(removeRoom.ok, true);
    if (!removeRoom.ok) return;
    assert.equal((await backend.getHistory()).undoLabel, "删除房间「书房2」");
    assert.equal(removeRoom.state.layout.width, initial.layout.width);
    assert.deepEqual(removeRoom.state.layout, initial.layout);
    const undoRoom = await backend.undo(12);
    assert.equal(undoRoom.ok, true);
    if (!undoRoom.ok) return;
    assert.equal(undoRoom.state.layout.rooms.some((room) => room.id === "room-1"), true);
    assert.equal(undoRoom.state.layout.width, 14);
    const redoRoom = await backend.redo(13);
    assert.equal(redoRoom.ok, true);
    if (!redoRoom.ok) return;
    assert.deepEqual(redoRoom.state.layout, initial.layout);
  });
});

describe("smart-home 撤销/重做与历史", () => {
  it("逐操作撤销/重做：添加设备、删除设备、重命名、移动、房间操作保持状态一致", async () => {
    const { backend } = await freshBackend();
    const initial = await backend.getState();

    // addDevice
    const add = await backend.addDevice({ roomId: "living", type: "plug", expectedRevision: 0 }, 0);
    assert.equal(add.ok, true);
    if (!add.ok) return;
    const afterAdd = await backend.getState();
    const undoAdd = await backend.undo(1);
    assert.equal(undoAdd.ok, true);
    if (!undoAdd.ok) return;
    assert.equal(undoAdd.undoneLabel, "添加设备「客厅插座」");
    assertLayoutDevicesEqual(undoAdd.state, initial);
    const redoAdd = await backend.redo(2);
    assert.equal(redoAdd.ok, true);
    if (!redoAdd.ok) return;
    assert.equal(redoAdd.redoneLabel, "添加设备「客厅插座」");
    assertLayoutDevicesEqual(redoAdd.state, afterAdd);

    // removeDevice（删除后撤销恢复 id 与完整状态）
    const deviceId = add.device.id;
    const beforeRemove = await backend.getState();
    const remove = await backend.removeDevice(deviceId, 3);
    assert.equal(remove.ok, true);
    if (!remove.ok) return;
    assert.equal(remove.deviceId, deviceId);
    assert.equal((await backend.getHistory()).undoLabel, "删除设备「客厅插座」");
    const undoRemove = await backend.undo(4);
    assert.equal(undoRemove.ok, true);
    if (!undoRemove.ok) return;
    assert.equal(undoRemove.undoneLabel, "删除设备「客厅插座」");
    assertLayoutDevicesEqual(undoRemove.state, beforeRemove);
    assert.equal(
      undoRemove.state.devices.find((device) => device.id === deviceId)?.name,
      "客厅插座",
    );
    const redoRemove = await backend.redo(5);
    assert.equal(redoRemove.ok, true);
    if (!redoRemove.ok) return;
    assert.equal(redoRemove.state.devices.some((device) => device.id === deviceId), false);

    // 多步 LIFO
    const stateBase = await backend.getState();
    const r1 = await backend.updateDevice("living.ceiling", { name: "主灯A" }, 6);
    assert.equal(r1.ok, true);
    const r2 = await backend.updateDevice("living.ceiling", { worldPosition: [2, 2, 2] }, 7);
    assert.equal(r2.ok, true);
    const r3 = await backend.updateRoom("living", { color: "#ABCDEF" }, 8);
    assert.equal(r3.ok, true);
    const undo1 = await backend.undo(9);
    const undo2 = await backend.undo(10);
    const undo3 = await backend.undo(11);
    assert.equal(undo1.ok && undo2.ok && undo3.ok, true);
    if (!undo1.ok || !undo2.ok || !undo3.ok) return;
    assert.equal(undo1.undoneLabel, "调整房间「客厅」");
    assert.equal(undo2.undoneLabel, "移动设备「主灯A」");
    assert.equal(undo3.undoneLabel, "重命名设备「客厅主灯」");
    assertLayoutDevicesEqual(undo3.state, stateBase);
  });

  it("新操作清空 redo；无历史与版本冲突错误码", async () => {
    const { backend } = await freshBackend();
    const nothingUndo = await backend.undo(0);
    assert.equal(nothingUndo.ok, false);
    if (!nothingUndo.ok) assert.equal(nothingUndo.code, "SMART_HOME_NOTHING_TO_UNDO");
    const nothingRedo = await backend.redo(0);
    assert.equal(nothingRedo.ok, false);
    if (!nothingRedo.ok) assert.equal(nothingRedo.code, "SMART_HOME_NOTHING_TO_REDO");

    await backend.addDevice({ roomId: "living", type: "plug", expectedRevision: 0 }, 0);
    await backend.addDevice({ roomId: "living", type: "plug", expectedRevision: 1 }, 1);
    const stale = await backend.addDevice(
      { roomId: "living", type: "plug", expectedRevision: 0 },
      0,
    );
    assert.equal(stale.ok, false);
    if (!stale.ok) {
      assert.equal(stale.code, "SMART_HOME_VERSION_CONFLICT");
      assert.match(stale.message, /当前版本 2/);
    }
    const staleUndo = await backend.undo(1);
    assert.equal(staleUndo.ok, false);
    if (!staleUndo.ok) assert.equal(staleUndo.code, "SMART_HOME_VERSION_CONFLICT");

    const undo = await backend.undo(2);
    assert.equal(undo.ok, true);
    if (!undo.ok) return;
    assert.equal((await backend.getHistory()).canRedo, true);
    const newOp = await backend.updateDevice("living.ceiling", { name: "新灯" }, 3);
    assert.equal(newOp.ok, true);
    if (!newOp.ok) return;
    const history = await backend.getHistory();
    assert.equal(history.canRedo, false);
    assert.equal(history.redoLabel, undefined);
    assert.equal(history.undoLabel, "重命名设备「客厅主灯」");
  });

  it("控制 setDevice 不写入历史、不清空 redo，撤销仍正确", async () => {
    const { backend } = await freshBackend();
    await addRoom1(backend, 0);
    await backend.addDevice({ roomId: "room-1", type: "light", expectedRevision: 1 }, 1);
    const undo = await backend.undo(2);
    assert.equal(undo.ok, true);
    if (!undo.ok) return;
    const stateAfterUndo = await backend.getState();
    const historyBefore = await backend.getHistory();
    assert.equal(historyBefore.canRedo, true);
    assert.equal(historyBefore.redoLabel, "添加设备「书房2灯」");

    const control = await backend.applyPatch("living.ceiling", { brightness: 33 });
    assert.equal(control.ok, true);
    if (!control.ok) return;
    const afterControl = await backend.getState();
    assert.equal(afterControl.structuralRevision, stateAfterUndo.structuralRevision);
    assert.equal(afterControl.version, stateAfterUndo.version + 1);
    const light = afterControl.devices.find((device) => device.id === "living.ceiling");
    assert.equal(light?.type, "light");
    if (light?.type === "light") assert.equal(light.brightness, 33);
    const historyAfterControl = await backend.getHistory();
    assert.equal(historyAfterControl.canRedo, true);
    assert.equal(historyAfterControl.redoLabel, "添加设备「书房2灯」");
    assert.equal(historyAfterControl.undoLabel, "添加房间「书房2」");

    const undo2 = await backend.undo(3);
    assert.equal(undo2.ok, true);
    if (!undo2.ok) return;
    assert.equal(undo2.undoneLabel, "添加房间「书房2」");
    assert.equal(undo2.state.layout.rooms.some((room) => room.id === "room-1"), false);
    const lightAfterUndo = undo2.state.devices.find((device) => device.id === "living.ceiling");
    assert.equal(lightAfterUndo?.type, "light");
    if (lightAfterUndo?.type === "light") assert.equal(lightAfterUndo.brightness, 33);
  });

  it("历史上限 50 与 JSON 持久化", async () => {
    const dataDir = await makeTempDir();
    const backend = new SimulatedBackend({ dataDir });
    await backend.initialize();
    for (let i = 0; i < 55; i += 1) {
      const result = await backend.updateDevice(
        "living.ceiling",
        { name: `灯-${i}` },
        i,
      );
      assert.equal(result.ok, true);
      if (!result.ok) return;
    }
    const historyFile = JSON.parse(await readFile(path.join(dataDir, "history.json"), "utf8")) as {
      schemaVersion: number;
      revision: number;
      undo: Array<{ label: string }>;
      redo: Array<{ label: string }>;
    };
    assert.equal(historyFile.schemaVersion, 1);
    assert.equal(historyFile.revision, 55);
    assert.equal(historyFile.undo.length, MAX_HISTORY);
    assert.equal(historyFile.redo.length, 0);
    assert.equal(historyFile.undo.at(-1)?.label, "重命名设备「灯-53」");

    for (let i = 0; i < MAX_HISTORY; i += 1) {
      const undo = await backend.undo(55 + i);
      assert.equal(undo.ok, true, `undo ${i} failed`);
    }
    const exhausted = await backend.undo(55 + MAX_HISTORY);
    assert.equal(exhausted.ok, false);
    if (!exhausted.ok) assert.equal(exhausted.code, "SMART_HOME_NOTHING_TO_UNDO");
  });

  it("重启后保留编辑与历史，可继续撤销", async () => {
    const dataDir = await makeTempDir();
    const backend = new SimulatedBackend({ dataDir });
    await backend.initialize();
    await addRoom1(backend, 0);
    const added = await backend.addDevice(
      { roomId: "room-1", type: "light", expectedRevision: 1 },
      1,
    );
    assert.equal(added.ok, true);
    const renamed = await backend.updateDevice("room-1.light-1", { name: "持久灯" }, 2);
    assert.equal(renamed.ok, true);
    const beforeReload = await backend.getState();
    const historyBeforeReload = await backend.getHistory();

    const reloaded = new SimulatedBackend({ dataDir });
    await reloaded.initialize();
    const state = await reloaded.getState();
    assertLayoutDevicesEqual(state, beforeReload);
    assert.equal(state.structuralRevision, 3);
    const history = await reloaded.getHistory();
    assert.deepEqual(history, historyBeforeReload);
    assert.equal(history.canUndo, true);
    assert.equal(history.undoLabel, "重命名设备「书房2灯」");
    const undo = await reloaded.undo(3);
    assert.equal(undo.ok, true);
    if (!undo.ok) return;
    assert.equal(undo.undoneLabel, "重命名设备「书房2灯」");
    assert.equal(
      undo.state.devices.find((device) => device.id === "room-1.light-1")?.name,
      "书房2灯",
    );
  });

  it("history revision 与 state.structuralRevision 不一致时丢弃历史", async () => {
    const dataDir = await makeTempDir();
    const backend = new SimulatedBackend({ dataDir });
    await backend.initialize();
    await backend.updateDevice("living.ceiling", { name: "改名" }, 0);
    const stateFile = path.join(dataDir, "state.json");
    const historyFile = path.join(dataDir, "history.json");
    const state = JSON.parse(await readFile(stateFile, "utf8")) as SmartHomeState;
    state.structuralRevision = 99;
    await writeFile(stateFile, JSON.stringify(state), "utf8");

    const reloaded = new SimulatedBackend({ dataDir });
    await reloaded.initialize();
    const history = await reloaded.getHistory();
    assert.equal(history.structuralRevision, 99);
    assert.equal(history.canUndo, false);
    assert.equal(history.canRedo, false);
    const savedHistory = JSON.parse(await readFile(historyFile, "utf8")) as {
      revision: number;
      undo: unknown[];
      redo: unknown[];
    };
    assert.equal(savedHistory.revision, 99);
    assert.deepEqual(savedHistory.undo, []);
    assert.deepEqual(savedHistory.redo, []);
    const undo = await reloaded.undo(99);
    assert.equal(undo.ok, false);
    if (!undo.ok) assert.equal(undo.code, "SMART_HOME_NOTHING_TO_UNDO");

    // 损坏的 history.json 同样丢弃
    await writeFile(historyFile, "{ broken", "utf8");
    const reloaded2 = new SimulatedBackend({ dataDir });
    await reloaded2.initialize();
    const history2 = await reloaded2.getHistory();
    assert.equal(history2.canUndo, false);
    assert.equal(history2.canRedo, false);
  });

  it("state.changed 为轻量事件（无 state 字段），history.changed 同步摘要", async () => {
    const dataDir = await makeTempDir();
    const stateEvents: SmartHomeStateChangedEvent[] = [];
    const historyEvents: SmartHomeHistorySummary[] = [];
    const deviceEvents: SmartHomeDevice[] = [];
    const backend = new SimulatedBackend({
      dataDir,
      onStateChange: (_state, event) => {
        stateEvents.push(event);
      },
      onHistoryChange: (summary) => historyEvents.push(summary),
      onChange: (device) => deviceEvents.push(device),
    });
    await backend.initialize();
    await addRoom1(backend, 0);
    assert.equal(stateEvents.length, 1);
    assert.deepEqual(stateEvents[0], {
      structuralRevision: 1,
      reason: "addRoom",
      entity: { kind: "room", id: "room-1", action: "added" },
    });
    assert.equal("state" in (stateEvents[0] ?? {}), false);
    assert.deepEqual(historyEvents[0], {
      structuralRevision: 1,
      canUndo: true,
      canRedo: false,
      undoLabel: "添加房间「书房2」",
    });

    await backend.applyPatch("living.ceiling", { on: false });
    assert.equal(stateEvents.length, 1);
    assert.equal(historyEvents.length, 1);
    assert.equal(deviceEvents.length, 1);
  });

  it("resetDefault 恢复默认并清空历史", async () => {
    const { backend } = await freshBackend();
    const initial = await backend.getState();
    await addRoom1(backend, 0);
    await backend.addDevice({ roomId: "room-1", type: "light", expectedRevision: 1 }, 1);
    const reset = await backend.resetDefault(2);
    assert.equal(reset.ok, true);
    if (!reset.ok) return;
    assertLayoutDevicesEqual(reset.state, initial);
    assert.equal(reset.state.structuralRevision, 3);
    assert.equal(reset.state.version, initial.version + 3);
    const history = await backend.getHistory();
    assert.equal(history.canUndo, false);
    assert.equal(history.canRedo, false);
  });
});

describe("smart-home 迁移与损坏恢复", () => {
  it("v1 状态迁移：家具绝对坐标 → 房间局部坐标，且重复加载幂等", async () => {
    const dataDir = await makeTempDir();
    const stateFile = path.join(dataDir, "state.json");
    const legacy = createDefaultSmartHomeState();
    delete legacy.schemaVersion;
    delete legacy.structuralRevision;
    for (const room of legacy.layout.rooms) {
      for (const item of room.furniture ?? []) {
        item.x = round2(item.x + room.x);
        item.z = round2(item.z + room.z);
      }
    }
    // 确认迁移前是绝对坐标
    assert.equal(legacy.layout.rooms.find((room) => room.id === "dining")?.furniture?.[0]?.x, 7.5);
    await writeFile(stateFile, JSON.stringify(legacy), "utf8");

    const backend = new SimulatedBackend({ dataDir });
    await backend.initialize();
    const migrated = await backend.getState();
    assert.equal(migrated.schemaVersion, 2);
    assert.equal(migrated.structuralRevision, 0);
    assert.deepEqual(migrated.layout, DEFAULT_SMART_HOME_LAYOUT);
    assert.deepEqual(migrated.devices, DEFAULT_SMART_HOME_DEVICES);
    const saved = JSON.parse(await readFile(stateFile, "utf8")) as SmartHomeState;
    assert.equal(saved.schemaVersion, 2);
    assert.equal(saved.structuralRevision, 0);

    // 第二次加载不重复减房间坐标
    const reloaded = new SimulatedBackend({ dataDir });
    await reloaded.initialize();
    const state2 = await reloaded.getState();
    assert.deepEqual(state2.layout, DEFAULT_SMART_HOME_LAYOUT);
  });

  it("损坏状态备份为 state.corrupt-<timestamp>.json 并重置默认", async () => {
    const dataDir = await makeTempDir();
    const stateFile = path.join(dataDir, "state.json");
    const brokenPayload = "{ not valid json";
    await writeFile(stateFile, brokenPayload, "utf8");
    const logs: string[] = [];
    const backend = new SimulatedBackend({ dataDir, log: (message) => logs.push(message) });
    await backend.initialize();
    const state = await backend.getState();
    assert.equal(state.schemaVersion, 2);
    assert.equal(state.layout.rooms.length, 8);
    assert.equal(state.devices.length, DEFAULT_SMART_HOME_DEVICES.length);

    const files = await readdir(dataDir);
    const backups = files.filter((name) => /^state\.corrupt-\d{8}-\d{6}\.json$/.test(name));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(path.join(dataDir, backups[0]!), "utf8"), brokenPayload);
    assert.ok(logs.some((line) => line.includes("已备份")));

    // 违反不变量的状态（房间重叠）同样备份并重置
    const invalidLayout = createDefaultSmartHomeState();
    invalidLayout.layout.rooms[1]!.x = 5; // 与 living 重叠
    invalidLayout.version = 8;
    await writeFile(stateFile, JSON.stringify(invalidLayout), "utf8");
    const backend2 = new SimulatedBackend({ dataDir, log: () => undefined });
    await backend2.initialize();
    const state2 = await backend2.getState();
    assert.equal(state2.version, 1);
    assert.equal(state2.layout.rooms.length, 8);
    const backups2 = (await readdir(dataDir)).filter((name) =>
      /^state\.corrupt-\d{8}-\d{6}\.json$/.test(name),
    );
    assert.ok(backups2.length >= 1);
  });

  it("合法非默认户型在保存/重新加载后保持不变", async () => {
    const dataDir = await makeTempDir();
    const stateFile = path.join(dataDir, "state.json");
    const custom: SmartHomeState = {
      schemaVersion: 2,
      version: 5,
      structuralRevision: 0,
      layout: {
        width: 20,
        depth: 15,
        wallHeight: 3.2,
        rooms: [
          {
            id: "studio",
            name: "工作室",
            x: 2,
            z: 2,
            width: 8,
            depth: 6,
            color: "#123456",
            furniture: [{ kind: "desk", x: 2, z: 2, width: 1.4, depth: 0.7, height: 0.75 }],
          },
        ],
      },
      devices: [
        {
          id: "studio.light-1",
          name: "工作室灯",
          roomId: "studio",
          type: "light",
          worldPosition: [4, 2.8, 4],
          mount: "ceiling",
          on: true,
          brightness: 65,
          colorTempK: 4500,
        },
      ],
      updatedAt: 123456,
    };
    await writeFile(stateFile, JSON.stringify(custom), "utf8");

    const backend = new SimulatedBackend({ dataDir });
    await backend.initialize();
    const loaded = await backend.getState();
    assert.deepEqual(loaded.layout, custom.layout);
    assert.deepEqual(loaded.devices, custom.devices);
    assert.equal(loaded.version, 5);
    assert.equal(loaded.updatedAt, 123456);
    assert.deepEqual(checkLayoutInvariants(loaded.layout, loaded.devices), []);

    const reloaded = new SimulatedBackend({ dataDir });
    await reloaded.initialize();
    const loaded2 = await reloaded.getState();
    assert.deepEqual(loaded2.layout, custom.layout);
    assert.deepEqual(loaded2.devices, custom.devices);
    void createDefaultSmartHomeState;
  });
});
